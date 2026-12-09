import type DatabaseType from 'better-sqlite3';
import { matchesHiddenPattern } from '../dashboard/lib/hidden-projects.js';
import { latestExtras, latestReadings, readingsSince, SHARE_PREFIX, type LimitReading } from '../services/limit-readings.js';
import type { LimitWindow, UsageCredits } from '../services/claude-limits.js';
import { limitAlerts, type LimitAlert } from '../services/limit-alerts.js';
import { claudeCodeCostSince, weeklyForecast, type PaceProjection, type WeeklyForecast } from '../services/limit-forecast.js';
import {
  envelope,
  openDbFor,
  patternsFor,
  printCsv,
  printJson,
  round4,
  toCsv,
  type OutputFormat,
} from '../lib/output-format.js';

const usd = (n: number): string =>
  `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const when = (iso: string): string =>
  new Date(iso).toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit' });

function span(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

function paceLine(label: string, p: PaceProjection, resetsAt: string): string {
  const pace = `${p.pctPerDay.toFixed(1)}% a day`;
  const outcome = p.runsOutAt
    ? `runs out ${when(p.runsOutAt)}, ${span(Date.parse(resetsAt) - Date.parse(p.runsOutAt))} before the reset`
    : `about ${Math.round(p.projectedPct)}% by the reset`;
  return `  ${label.padEnd(18)}${pace.padStart(13)}  →  ${outcome}`;
}

// A window missing from the latest responses keeps its last row for 60 days
// (an Ultra account's old 5-hour window, a retired per-model cap). Anything
// this much older than the newest reading isn't in the responses any more.
const GONE_MS = 2 * 60 * 60_000;

function creditsLine(c: UsageCredits): string {
  const money = (n: number): string => (c.currency === 'USD' ? usd(n) : `${n.toFixed(2)} ${c.currency}`);
  const spent = c.limitUsd !== null ? `${money(c.usedUsd)} of ${money(c.limitUsd)}` : money(c.usedUsd);
  const state = c.enabled ? '' : ` (off${c.disabledReason ? `: ${c.disabledReason.replace(/_/g, ' ')}` : ''})`;
  return `  Usage credits     ${spent} this month${state}`;
}

export const HIDDEN_PROJECTS_NAME = '(hidden projects)';

export type ProjectCost = {
  // Stable identity: the repo slug, else the project folder; '' for hidden or none.
  key: string;
  name: string;
  cost: number;
  hidden: boolean;
};

// Claude Code spend since `sinceIso` by project (repo, else folder name).
export function projectCosts(db: DatabaseType.Database, sinceIso: string, hidden: string[]): ProjectCost[] {
  const rows = db
    .prepare(
      `SELECT repo, project_dir AS dir, SUM(estimated_cost_usd) AS cost FROM usage_events
       WHERE source = 'jsonl' AND timestamp >= ? GROUP BY repo, project_dir`
    )
    .all(sinceIso) as Array<{ repo: string | null; dir: string | null; cost: number }>;
  const by = new Map<string, ProjectCost>();
  for (const r of rows) {
    const entries = (r.repo ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    const repo = entries.find((s) => !s.startsWith('local/')) ?? entries[0];
    const isHidden = matchesHiddenPattern(hidden, r.repo, r.dir);
    const name = isHidden
      ? HIDDEN_PROJECTS_NAME
      : (repo ?? r.dir ?? '').split('/').filter(Boolean).pop() || '(no project)';
    const key = isHidden ? '' : repo ?? r.dir ?? '';
    const cur = by.get(name);
    if (cur) cur.cost += r.cost;
    else by.set(name, { key, name, cost: r.cost, hidden: isHidden });
  }
  return [...by.values()].sort((a, b) => b.cost - a.cost);
}

export type LimitWindowView = {
  window: string;
  label: string;
  pct: number;
  resetsAt: string | null;
  fetchedAt: string;
  // The reset passed since this reading: a new window has opened.
  newWindow: boolean;
};

export type LimitsReport = {
  // The plan Anthropic's usage response named, when the daemon stored it.
  plan: string | null;
  windows: LimitWindowView[];
  latestReadingAt: string | null;
  // Each product's share of this week's usage (Claude Code, claude.ai, ...),
  // largest first; empty outside a live week.
  shares: Array<{ key: string; label: string; pct: number }>;
  credits: UsageCredits | null;
  forecast: WeeklyForecast | null;
  // What the alert rules would raise now, whatever settings.json turns on
  // for notifications. The weekly run-out is left out: the forecast has it.
  alerts: LimitAlert[];
  // Estimated Claude Code spend in the current weekly window.
  windowCostUsd: number | null;
  projects: Array<ProjectCost & { share: number; points: number | null }>;
};

const windowLabel = (r: LimitReading): string =>
  r.window === 'session' ? '5-hour' : r.window === 'weekly' ? 'Weekly' : `${r.window.slice('model:'.length)} weekly`;
const windowOrder = (r: LimitReading): number => (r.window === 'session' ? 0 : r.window === 'weekly' ? 1 : 2);

/** The subscription windows from stored readings, the weekly forecast, and project shares. */
export function buildLimits(
  db: DatabaseType.Database,
  opts: { now?: number; hidden?: string[] } = {}
): LimitsReport {
  const now = opts.now ?? Date.now();
  const latest = latestReadings(db);
  const newest = latest.length > 0 ? Math.max(...latest.map((r) => Date.parse(r.fetchedAt))) : 0;
  const current = latest.filter((r) => newest - Date.parse(r.fetchedAt) <= GONE_MS);
  const extras = latestExtras(db);
  const plan = extras?.plan ?? null;
  const windows = current
    .filter((r) => !r.window.startsWith(SHARE_PREFIX))
    .sort((a, b) => windowOrder(a) - windowOrder(b))
    .map((r) => {
      const reset = r.resetsAt ? Date.parse(r.resetsAt) : NaN;
      return {
        window: r.window,
        label: windowLabel(r),
        pct: r.pct,
        resetsAt: r.resetsAt,
        fetchedAt: r.fetchedAt,
        newWindow: Number.isFinite(reset) && reset <= now,
      };
    });
  const latestReadingAt = latest.length > 0 ? new Date(newest).toISOString() : null;
  const credits = extras?.credits ?? null;
  const empty: LimitsReport = {
    plan, windows, latestReadingAt, shares: [], credits, forecast: null, alerts: [], windowCostUsd: null, projects: [],
  };

  const weekly = current.find((r) => r.window === 'weekly');
  if (!weekly?.resetsAt || Date.parse(weekly.resetsAt) <= now) return empty;
  // Shares belong to the week they were read in.
  const shareLabel = (key: string): string =>
    extras?.breakdown?.find((s) => s.key === key)?.label ?? key.replace(/_/g, ' ');
  const shares = current
    .filter((r) => r.window.startsWith(SHARE_PREFIX) && r.resetsAt === weekly.resetsAt)
    .map((r) => {
      const key = r.window.slice(SHARE_PREFIX.length);
      return { key, label: shareLabel(key), pct: r.pct };
    })
    .sort((a, b) => b.pct - a.pct);
  const start = new Date(Date.parse(weekly.resetsAt) - 7 * 86_400_000).toISOString();
  const windowCost = claudeCodeCostSince(db, start);
  const forecast = weeklyForecast({
    now,
    weekly,
    readings: readingsSince(db, 'weekly', start),
    windowCostUsd: windowCost,
    claudeCodeShare: shares.find((s) => s.key === 'claude_code')?.pct ?? null,
  });
  if (!forecast) return { ...empty, shares, windowCostUsd: windowCost };

  const asWindow = (r: LimitReading, name: string): LimitWindow => ({ label: name, pct: r.pct, resetsAt: r.resetsAt, severity: null });
  const session = current.find((r) => r.window === 'session');
  const alerts = limitAlerts({
    limits: {
      plan,
      session: session?.resetsAt && Date.parse(session.resetsAt) > now ? asWindow(session, '5-hour') : null,
      weekly: asWindow(weekly, 'Weekly'),
      models: windows.filter((r) => r.window.startsWith('model:')).map((r) => ({
        label: r.window.slice('model:'.length), pct: r.pct, resetsAt: r.resetsAt, severity: null,
      })),
      credits: null,
      breakdown: null,
      fetchedAt: new Date(newest).toISOString(),
      stale: false,
      note: null,
      forecast,
    },
    now,
    settings: { runOut: true, useItOrLoseIt: true, reset: true },
    sessionReadings: readingsSince(db, 'session', new Date(now - 6 * 3_600_000).toISOString()),
    weeklyReadings: readingsSince(db, 'weekly', new Date(now - 8 * 86_400_000).toISOString()),
  }).filter((a) => !(a.kind === 'run_out' && a.window === 'weekly'));

  // Points of the week: Claude Code's own share when Anthropic reported it.
  const points = forecast.claudeCodePct ?? forecast.pct;
  const projects =
    windowCost > 0
      ? projectCosts(db, start, opts.hidden ?? []).map((p) => {
          const share = p.cost / windowCost;
          return { ...p, share, points: share * points };
        })
      : [];
  return { plan, windows, latestReadingAt, shares, credits, forecast, alerts, windowCostUsd: windowCost, projects };
}

/**
 * `tokentrail limits`: the Claude subscription windows from the daemon's
 * latest reading, where the weekly one is heading, and which projects used it.
 */
export function runLimits(opts: { top?: number; format?: OutputFormat } = {}): void {
  const format = opts.format ?? 'text';
  const db = openDbFor(format);
  const now = Date.now();
  // The text view has always folded hidden projects into one line.
  const hidden = patternsFor(format, true);
  const report = buildLimits(db, { now, hidden });
  const top = Math.max(1, opts.top ?? 6);

  if (format === 'json') {
    printJson(
      envelope(
        'limits',
        {
          command: 'limits',
          source: 'stored readings (the dashboard daemon records them every few minutes)',
          plan: report.plan,
          windows: report.windows,
          latestReadingAt: report.latestReadingAt,
          shares: report.shares,
          credits: report.credits,
          forecast: report.forecast,
          alerts: report.alerts.map((a) => ({ kind: a.kind, window: a.window, title: a.title, body: a.body })),
          windowCostUsd: report.windowCostUsd === null ? null : round4(report.windowCostUsd),
          projects: report.projects.map((p) => ({
            key: p.key,
            name: p.name,
            costUsd: round4(p.cost),
            share: round4(p.share),
            points: p.points === null ? null : Math.round(p.points * 10) / 10,
          })),
        },
        { hiddenPatterns: hidden.length }
      )
    );
    return;
  }
  if (format === 'csv') {
    printCsv(
      toCsv(
        '# tokentrail limits · Claude subscription windows from stored readings · percentages are Anthropic\'s; forecasts and costs are estimated',
        [
          { header: 'window', value: (r: LimitWindowView) => r.window },
          { header: 'label', value: (r) => r.label },
          { header: 'pct', value: (r) => r.pct },
          { header: 'resets_at', value: (r) => r.resetsAt },
          { header: 'fetched_at', value: (r) => r.fetchedAt },
          { header: 'new_window', value: (r) => r.newWindow },
        ],
        report.windows
      )
    );
    return;
  }
  renderLimits(report, now, top);
}

function renderLimits(report: LimitsReport, now: number, top: number): void {
  if (report.windows.length === 0 || !report.latestReadingAt) {
    console.log('No subscription readings yet. The dashboard daemon records them every few minutes');
    console.log('while Claude Code is logged in with a Claude subscription (not an API key).');
    return;
  }
  const plan = report.plan ? ` (${report.plan})` : '';
  console.log(
    `Claude subscription limits${plan}, from the daemon's readings (latest change ${span(now - Date.parse(report.latestReadingAt))} ago).`
  );
  console.log('');
  if (!report.windows.some((r) => r.window === 'session') && report.plan === 'Ultra') {
    console.log(`  ${'5-hour'.padEnd(16)}  none on Ultra`);
  }
  for (const r of report.windows) {
    if (r.newWindow) {
      console.log(`  ${r.label.padEnd(16)}  new window since the last reading`);
      continue;
    }
    const resets = r.resetsAt
      ? r.window === 'session' ? `resets in ${span(Date.parse(r.resetsAt) - now)}` : `resets ${when(r.resetsAt)}`
      : '';
    console.log(`  ${r.label.padEnd(16)}${`${Math.round(r.pct)}%`.padStart(5)}   ${resets}`.trimEnd());
  }

  if (report.shares.length > 0) {
    const shown = report.shares.filter((s) => s.pct >= 0.5);
    console.log(`  ${'By product'.padEnd(16)}  ${shown.map((s) => `${s.label} ${Math.round(s.pct)}%`).join(' · ')}`);
  }
  if (report.credits) console.log(creditsLine(report.credits));

  const f = report.forecast;
  if (!f) return;
  const windowCost = report.windowCostUsd ?? 0;

  console.log('');
  console.log('Weekly forecast (estimated: a straight line from the pace so far).');
  if (f.week) console.log(paceLine("This week's pace", f.week, f.resetsAt));
  else console.log('  The window opened under six hours ago, too soon for a pace.');
  if (f.recent) console.log(paceLine("Last day's pace", f.recent, f.resetsAt));
  for (const a of report.alerts) console.log(`  ${a.title}. ${a.body}`);

  if (f.usdPerPct !== null) {
    console.log('');
    console.log(
      `  This window so far: ${usd(windowCost)} of Claude Code use at API prices, about ${usd(f.usdPerPct)} per 1% of the limit.`
    );
    if (f.claudeCodePct !== null) {
      console.log(`  That's per point Claude Code used: ${f.claudeCodePct.toFixed(1)} of the week's ${Math.round(f.pct)}, by Anthropic's product breakdown.`);
    } else {
      console.log('  The limit also counts claude.ai use, so each point may cover less Claude Code than that.');
    }
  }

  const projects = report.projects;
  if (projects.length === 0 || windowCost <= 0) return;
  const shown: Array<{ name: string; cost: number }> = projects.slice(0, top);
  const rest = projects.slice(top).reduce((a, p) => a + p.cost, 0);
  if (rest > 0) shown.push({ name: `${projects.length - top} more`, cost: rest });
  console.log('');
  console.log("This window's Claude Code use by project (share of estimated cost, and the points of the");
  console.log('weekly limit that share would be if the limit tracked estimated cost):');
  const width = Math.max(...shown.map((p) => p.name.length)) + 2;
  for (const p of shown) {
    const share = p.cost / windowCost;
    console.log(
      `  ${p.name.padEnd(width)}${`${Math.round(share * 100)}%`.padStart(5)}${usd(p.cost).padStart(12)}   ≈ ${(share * (f.claudeCodePct ?? f.pct)).toFixed(1)} points`
    );
  }
}
