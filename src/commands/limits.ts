import type DatabaseType from 'better-sqlite3';
import { getDb } from '../db/db.js';
import { hiddenProjectPatterns, matchesHiddenPattern } from '../dashboard/lib/hidden-projects.js';
import { latestExtras, latestReadings, readingsSince, SHARE_PREFIX, type LimitReading } from '../services/limit-readings.js';
import type { LimitWindow, UsageCredits } from '../services/claude-limits.js';
import { limitAlerts } from '../services/limit-alerts.js';
import { claudeCodeCostSince, weeklyForecast, type PaceProjection } from '../services/limit-forecast.js';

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

type ProjectCost = { name: string; cost: number };

// Claude Code spend since `sinceIso` by project (repo, else folder name).
function projectCosts(db: DatabaseType.Database, sinceIso: string): ProjectCost[] {
  const rows = db
    .prepare(
      `SELECT repo, project_dir AS dir, SUM(estimated_cost_usd) AS cost FROM usage_events
       WHERE source = 'jsonl' AND timestamp >= ? GROUP BY repo, project_dir`
    )
    .all(sinceIso) as Array<{ repo: string | null; dir: string | null; cost: number }>;
  let hidden: string[] = [];
  try { hidden = hiddenProjectPatterns(); } catch { /* unreadable settings.json: hide nothing */ }
  const by = new Map<string, number>();
  for (const r of rows) {
    const entries = (r.repo ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    const repo = entries.find((s) => !s.startsWith('local/')) ?? entries[0];
    const name = matchesHiddenPattern(hidden, r.repo, r.dir)
      ? '(hidden projects)'
      : (repo ?? r.dir ?? '').split('/').filter(Boolean).pop() || '(no project)';
    by.set(name, (by.get(name) ?? 0) + r.cost);
  }
  return [...by.entries()].map(([name, cost]) => ({ name, cost })).sort((a, b) => b.cost - a.cost);
}

/**
 * `tokentrail limits`: the Claude subscription windows from the daemon's
 * latest reading, where the weekly one is heading, and which projects used it.
 */
export function runLimits(opts: { top?: number } = {}): void {
  const db = getDb();
  const now = Date.now();
  const latest = latestReadings(db);
  if (latest.length === 0) {
    console.log('No subscription readings yet. The dashboard daemon records them every few minutes');
    console.log('while Claude Code is logged in with a Claude subscription (not an API key).');
    return;
  }
  const newest = Math.max(...latest.map((r) => Date.parse(r.fetchedAt)));
  const current = latest.filter((r) => newest - Date.parse(r.fetchedAt) <= GONE_MS);
  const windows = current.filter((r) => !r.window.startsWith(SHARE_PREFIX));
  const extras = latestExtras(db);
  const plan = extras?.plan ? ` (${extras.plan})` : '';
  console.log(`Claude subscription limits${plan}, from the daemon's readings (latest change ${span(now - newest)} ago).`);
  console.log('');
  const label = (r: LimitReading): string =>
    r.window === 'session' ? '5-hour' : r.window === 'weekly' ? 'Weekly' : `${r.window.slice('model:'.length)} weekly`;
  const order = (r: LimitReading): number => (r.window === 'session' ? 0 : r.window === 'weekly' ? 1 : 2);
  if (!windows.some((r) => r.window === 'session') && extras?.plan === 'Ultra') {
    console.log(`  ${'5-hour'.padEnd(16)}  none on Ultra`);
  }
  for (const r of [...windows].sort((a, b) => order(a) - order(b))) {
    const reset = r.resetsAt ? Date.parse(r.resetsAt) : NaN;
    if (Number.isFinite(reset) && reset <= now) {
      console.log(`  ${label(r).padEnd(16)}  new window since the last reading`);
      continue;
    }
    const resets = r.resetsAt
      ? r.window === 'session' ? `resets in ${span(reset - now)}` : `resets ${when(r.resetsAt)}`
      : '';
    console.log(`  ${label(r).padEnd(16)}${`${Math.round(r.pct)}%`.padStart(5)}   ${resets}`.trimEnd());
  }

  const weekly = windows.find((r) => r.window === 'weekly');
  const live = !!weekly?.resetsAt && Date.parse(weekly.resetsAt) > now;
  // Shares belong to the week they were read in.
  const shares = live
    ? current
        .filter((r) => r.window.startsWith(SHARE_PREFIX) && r.resetsAt === weekly!.resetsAt)
        .map((r) => ({ key: r.window.slice(SHARE_PREFIX.length), pct: r.pct }))
        .sort((a, b) => b.pct - a.pct)
    : [];
  const shareLabel = (key: string): string =>
    extras?.breakdown?.find((s) => s.key === key)?.label ?? key.replace(/_/g, ' ');
  if (shares.length > 0) {
    const shown = shares.filter((s) => s.pct >= 0.5);
    console.log(`  ${'By product'.padEnd(16)}  ${shown.map((s) => `${shareLabel(s.key)} ${Math.round(s.pct)}%`).join(' · ')}`);
  }
  if (extras?.credits) console.log(creditsLine(extras.credits));

  if (!live) return;
  const start = new Date(Date.parse(weekly!.resetsAt!) - 7 * 86_400_000).toISOString();
  const windowCost = claudeCodeCostSince(db, start);
  const f = weeklyForecast({
    now,
    weekly: weekly!,
    readings: readingsSince(db, 'weekly', start),
    windowCostUsd: windowCost,
    claudeCodeShare: shares.find((s) => s.key === 'claude_code')?.pct ?? null,
  });
  if (!f) return;

  console.log('');
  console.log('Weekly forecast (estimated: a straight line from the pace so far).');
  if (f.week) console.log(paceLine("This week's pace", f.week, f.resetsAt));
  else console.log('  The window opened under six hours ago, too soon for a pace.');
  if (f.recent) console.log(paceLine("Last day's pace", f.recent, f.resetsAt));

  // Everything the alert rules would raise now, whatever settings.json turns
  // on for notifications; the weekly run-out is already in the lines above.
  const asWindow = (r: LimitReading, name: string): LimitWindow => ({ label: name, pct: r.pct, resetsAt: r.resetsAt, severity: null });
  const session = windows.find((r) => r.window === 'session');
  const alerts = limitAlerts({
    limits: {
      plan: extras?.plan ?? null,
      session: session?.resetsAt && Date.parse(session.resetsAt) > now ? asWindow(session, '5-hour') : null,
      weekly: asWindow(weekly!, 'Weekly'),
      models: windows.filter((r) => r.window.startsWith('model:')).map((r) => asWindow(r, r.window.slice('model:'.length))),
      credits: null,
      breakdown: null,
      fetchedAt: new Date(newest).toISOString(),
      stale: false,
      note: null,
      forecast: f,
    },
    now,
    settings: { runOut: true, useItOrLoseIt: true, reset: true },
    sessionReadings: readingsSince(db, 'session', new Date(now - 6 * 3_600_000).toISOString()),
    weeklyReadings: readingsSince(db, 'weekly', new Date(now - 8 * 86_400_000).toISOString()),
  }).filter((a) => !(a.kind === 'run_out' && a.window === 'weekly'));
  for (const a of alerts) console.log(`  ${a.title}. ${a.body}`);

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

  const projects = projectCosts(db, start);
  if (projects.length === 0 || windowCost <= 0) return;
  const top = Math.max(1, opts.top ?? 6);
  const shown = projects.slice(0, top);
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
