import type DatabaseType from 'better-sqlite3';
import { aggregateUsageDetail, type UsageDetailRow } from '../lib/feature-aggregate.js';
import {
  eventsVisiblePredicate,
  hiddenFeatureKeys,
  matchesHiddenPattern,
} from '../dashboard/lib/hidden-projects.js';
import { bucketProject } from '../dashboard/lib/project-bucket.js';
import { buildFeatureDetail } from '../dashboard/data/feature.js';
import { costPerPrJson } from '../dashboard/data/pr-receipts.js';
import { buildLimits, HIDDEN_PROJECTS_NAME } from '../commands/limits.js';
import { buildAnomalyList, mutedKindsSafe } from '../commands/anomaly.js';
import type { AnomalyKind } from '../../config/anomaly.js';
import { ESTIMATE_NOTE } from '../lib/output-format.js';
import { median } from '../lib/stats.js';
import { Namer } from './names.js';
import type { ToolDefinition, ToolResult } from './protocol.js';

// The read-only tools `tokentrail mcp` serves. They read the ledger directly
// (no daemon needed), honor settings.hiddenProjects, return pseudonymous
// project/feature/branch names unless called with names: true, and never
// return transcript text: no session titles (a session's title is its first
// prompt), no anomaly reasons (a runaway-agent reason quotes the agent's task).

export type ToolContext = {
  db: DatabaseType.Database;
  salt: string;
  hidden: () => string[];
  now?: () => Date;
};

class ArgError extends Error {}

const NAMES_PROP = {
  type: 'boolean',
  description:
    'Show real project, feature and branch names. Default false: names are stable pseudonyms such as "project-3f2a9c".',
};

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

export const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: 'spend_summary',
    title: 'Spend summary',
    description:
      'Estimated AI coding spend for today (days=1, the default) or the last N days: the total, by source ' +
      '(Claude Code, GitHub Copilot, Codex, Cursor), by project, and by day. Figures are estimates at API list prices.',
    inputSchema: {
      type: 'object',
      properties: {
        days: { type: 'integer', minimum: 1, maximum: 365, description: 'Days to cover, counting today. Default 1 (today).' },
        names: NAMES_PROP,
      },
      additionalProperties: false,
    },
    annotations: { title: 'Spend summary', ...READ_ONLY },
  },
  {
    name: 'top_features',
    title: 'Top features',
    description:
      'The features (branches, PRs, labeled work) that cost the most over the last N days, with their project, ' +
      'sessions and active days. Pass a feature id to feature_detail or explain_cost for more.',
    inputSchema: {
      type: 'object',
      properties: {
        days: { type: 'integer', minimum: 1, maximum: 365, description: 'Days to cover, counting today. Default 30.' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'How many features. Default 10.' },
        names: NAMES_PROP,
      },
      additionalProperties: false,
    },
    annotations: { title: 'Top features', ...READ_ONLY },
  },
  {
    name: 'feature_detail',
    title: 'Feature detail',
    description:
      "One feature's estimated cost over the last N days: status, change against the prior window, daily spend, " +
      'models, costliest sessions, and what shipped (merged PRs and commits, with cost per commit, and a cost per PR ' +
      'stated with its method, price basis and coverage: the median of PRs merged N days ago with no revert seen).',
    inputSchema: {
      type: 'object',
      properties: {
        feature: { type: 'string', minLength: 1, description: 'A feature id from top_features (or a real feature key).' },
        days: { type: 'integer', minimum: 1, maximum: 365, description: 'Days to cover, counting today. Default 30.' },
        names: NAMES_PROP,
      },
      required: ['feature'],
      additionalProperties: false,
    },
    annotations: { title: 'Feature detail', ...READ_ONLY },
  },
  {
    name: 'claude_limits',
    title: 'Claude subscription limits',
    description:
      'The Claude subscription windows (5-hour, weekly, per-model weekly) from the latest stored readings, the ' +
      'plan, each product\'s share of the week, usage credits, a straight-line forecast for the weekly window, any ' +
      'limit alerts, and which projects used it. Percentages are Anthropic\'s; forecasts and dollar figures are ' +
      'estimates.',
    inputSchema: {
      type: 'object',
      properties: { names: NAMES_PROP },
      additionalProperties: false,
    },
    annotations: { title: 'Claude subscription limits', ...READ_ONLY },
  },
  {
    name: 'active_anomalies',
    title: 'Active anomalies',
    description:
      'Anomalies not yet dismissed, snoozed or settled: spike days, features burning faster than usual, hot sessions, ' +
      'and mechanical waste (runaway subagent or Workflow runs, cache rebuilds, retry loops). Each has the estimated amount, how far ' +
      'above its baseline it ran, a severity, where it is in its life (new, raised, reopened or ongoing) and, for ' +
      'mechanical waste, extraUsd: what a mechanical fix would have saved, with the fix.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'How many, newest first. Default 20.' },
        names: NAMES_PROP,
      },
      additionalProperties: false,
    },
    annotations: { title: 'Active anomalies', ...READ_ONLY },
  },
  {
    name: 'explain_cost',
    title: 'Explain a cost',
    description:
      'What was behind the estimated cost of one day or one feature: the sessions, models and features (for a ' +
      'day) or sessions, models and days (for a feature), ranked by cost with each one\'s share. Pass exactly ' +
      'one of date or feature.',
    inputSchema: {
      type: 'object',
      properties: {
        date: { type: 'string', description: 'A local day: YYYY-MM-DD, "today" or "yesterday".' },
        feature: { type: 'string', minLength: 1, description: 'A feature id from top_features (or a real feature key).' },
        days: { type: 'integer', minimum: 1, maximum: 365, description: 'With feature: days to cover, counting today. Default 30.' },
        limit: { type: 'integer', minimum: 1, maximum: 25, description: 'Rows per ranking. Default 5.' },
        names: NAMES_PROP,
      },
      additionalProperties: false,
    },
    annotations: { title: 'Explain a cost', ...READ_ONLY },
  },
];

const INSTRUCTIONS =
  'Tokentrail reads a local ledger of Claude Code (and GitHub Copilot / Codex / Cursor) usage priced at API list rates. ' +
  'Every dollar figure is an estimate, not a bill; on a Claude subscription the estimate is not what the user pays. ' +
  'Names are pseudonyms unless a tool is called with names: true. The ledger is as fresh as its last ingest ' +
  '(see lastEventAt in spend_summary).';

export const SERVER_INSTRUCTIONS = INSTRUCTIONS;

// ---------- arguments ----------

function checkKeys(args: Record<string, unknown>, allowed: string[]): void {
  const extra = Object.keys(args).filter((k) => !allowed.includes(k));
  if (extra.length > 0) throw new ArgError(`unknown argument${extra.length === 1 ? '' : 's'}: ${extra.join(', ')}`);
}

function intArg(args: Record<string, unknown>, key: string, def: number, min: number, max: number): number {
  const v = args[key];
  if (v === undefined || v === null) return def;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
    throw new ArgError(`${key} must be a whole number from ${min} to ${max}`);
  }
  return v;
}

function boolArg(args: Record<string, unknown>, key: string): boolean {
  const v = args[key];
  if (v === undefined || v === null) return false;
  if (typeof v !== 'boolean') throw new ArgError(`${key} must be true or false`);
  return v;
}

function strArg(args: Record<string, unknown>, key: string): string | null {
  const v = args[key];
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string' || v.trim() === '') throw new ArgError(`${key} must be a non-empty string`);
  return v.trim();
}

// ---------- dates ----------

const pad2 = (n: number): string => String(n).padStart(2, '0');
const localDate = (d: Date): string => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const shiftDays = (day: string, n: number): string => {
  const [y, m, d] = day.split('-').map((s) => Number.parseInt(s, 10)) as [number, number, number];
  return localDate(new Date(y, m - 1, d + n));
};

// ---------- shared reads ----------

const usd = (n: number): number => Math.round(n * 10_000) / 10_000;
const share = (part: number, total: number): number => (total > 0 ? Math.round((part / total) * 1000) / 1000 : 0);
const shortId = (sessionId: string): string => sessionId.slice(0, 8);

export type VisibleRow = UsageDetailRow & { projectKey: string; projectName: string };

/** Usage rows in [from, to] (local days) with hidden projects removed and the project attached. */
export function visibleUsage(
  db: DatabaseType.Database,
  hidden: string[],
  opts: { from: string; to: string; bySession?: boolean }
): VisibleRow[] {
  const keys = hiddenFeatureKeys(db, hidden);
  const keySet = new Set(keys);
  const rows = aggregateUsageDetail(db, {
    fromDate: opts.from,
    toDate: opts.to,
    bySession: opts.bySession,
    visibleSql: eventsVisiblePredicate(hidden, keys, 'e'),
  });
  const out: VisibleRow[] = [];
  for (const r of rows) {
    const repo = [...r.repos].sort().join(',');
    const p = bucketProject({ featureKey: r.featureKey, featureName: r.featureName, repo: repo || null });
    if (keySet.has(r.featureKey) || matchesHiddenPattern(hidden, p.projectKey, p.projectName, r.featureKey, r.featureName)) {
      continue;
    }
    out.push({ ...r, projectKey: p.projectKey, projectName: p.projectName });
  }
  return out;
}

type Tally = { usd: number; sessions: Set<string>; days: Set<string> };
function tally<K>(rows: VisibleRow[], keyOf: (r: VisibleRow) => K): Map<K, Tally> {
  const m = new Map<K, Tally>();
  for (const r of rows) {
    const k = keyOf(r);
    let t = m.get(k);
    if (!t) {
      t = { usd: 0, sessions: new Set(), days: new Set() };
      m.set(k, t);
    }
    t.usd += r.cost;
    for (const s of r.sessionIds) t.sessions.add(s);
    t.days.add(r.date);
  }
  return m;
}

const byUsd = <K>(m: Map<K, Tally>): Array<[K, Tally]> => [...m.entries()].sort((a, b) => b[1].usd - a[1].usd);

function sourceLabel(source: string): string {
  if (source === 'jsonl' || source === 'hook') return 'claude';
  return source;
}

/** Resolve a feature id or key to its real key, among visible features. */
function resolveFeature(db: DatabaseType.Database, namer: Namer, hidden: string[], ref: string): { key: string; name: string; repo: string | null } | null {
  const hiddenKeys = new Set(hiddenFeatureKeys(db, hidden));
  const rows = db
    .prepare(`SELECT feature_key AS key, MAX(feature_name) AS name, MAX(repo) AS repo FROM feature_rollups GROUP BY feature_key`)
    .all() as Array<{ key: string; name: string; repo: string | null }>;
  for (const r of rows) {
    if (hiddenKeys.has(r.key)) continue;
    if (namer.matchesFeature(r.key, ref)) return r;
  }
  return null;
}

function featureNames(db: DatabaseType.Database): Map<string, { name: string; repo: string | null }> {
  const rows = db
    .prepare(`SELECT feature_key AS key, MAX(feature_name) AS name, MAX(repo) AS repo FROM feature_rollups GROUP BY feature_key`)
    .all() as Array<{ key: string; name: string; repo: string | null }>;
  return new Map(rows.map((r) => [r.key, { name: r.name, repo: r.repo }]));
}

// ---------- tools ----------

function spendSummary(ctx: ToolContext, namer: Namer, hidden: string[], args: Record<string, unknown>) {
  checkKeys(args, ['days', 'names']);
  const days = intArg(args, 'days', 1, 1, 365);
  const today = localDate(ctx.now?.() ?? new Date());
  const from = shiftDays(today, -(days - 1));
  const rows = visibleUsage(ctx.db, hidden, { from, to: today });

  const sources = tally(rows, (r) => sourceLabel(r.source));
  const cursorUsd = (ctx.db
    .prepare(`SELECT COALESCE(SUM(usd), 0) AS u FROM cursor_daily_cost WHERE date >= ? AND date <= ?`)
    .get(from, today) as { u: number }).u;
  const ledgerUsd = rows.reduce((a, r) => a + r.cost, 0);
  const bySource = byUsd(sources).map(([source, t]) => ({
    source,
    label: source === 'claude' ? 'Claude Code' : source === 'copilot' ? 'GitHub Copilot' : source === 'codex' ? 'Codex' : source,
    usd: usd(t.usd),
    sessions: t.sessions.size,
  }));
  if (cursorUsd > 0) {
    bySource.push({ source: 'cursor', label: 'Cursor (account-wide, not split by project)', usd: usd(cursorUsd), sessions: 0 });
  }

  const projects = new Map<string, { name: string; t: Tally; features: Set<string> }>();
  for (const r of rows) {
    let p = projects.get(r.projectKey);
    if (!p) {
      p = { name: r.projectName, t: { usd: 0, sessions: new Set(), days: new Set() }, features: new Set() };
      projects.set(r.projectKey, p);
    }
    p.t.usd += r.cost;
    for (const s of r.sessionIds) p.t.sessions.add(s);
    p.features.add(r.featureKey);
  }
  const byProject = [...projects.entries()]
    .sort((a, b) => b[1].t.usd - a[1].t.usd)
    .map(([key, p]) => ({
      project: namer.project(key, p.name),
      usd: usd(p.t.usd),
      share: share(p.t.usd, ledgerUsd),
      sessions: p.t.sessions.size,
      features: p.features.size,
    }));

  const dayTotals = tally(rows, (r) => r.date);
  const byDay: Array<{ date: string; usd: number }> = [];
  for (let d = from; d <= today; d = shiftDays(d, 1)) byDay.push({ date: d, usd: usd(dayTotals.get(d)?.usd ?? 0) });

  const lastEventAt = (ctx.db.prepare(`SELECT MAX(timestamp) AS t FROM usage_events`).get() as { t: string | null }).t;
  return {
    window: { days, from, to: today },
    totalUsd: usd(ledgerUsd + cursorUsd),
    bySource,
    byProject,
    projectsCover: 'Claude Code, GitHub Copilot and Codex usage; Cursor spend is account-wide.',
    ...(days > 1 ? { byDay } : {}),
    lastEventAt,
  };
}

function topFeatures(ctx: ToolContext, namer: Namer, hidden: string[], args: Record<string, unknown>) {
  checkKeys(args, ['days', 'limit', 'names']);
  const days = intArg(args, 'days', 30, 1, 365);
  const limit = intArg(args, 'limit', 10, 1, 50);
  const today = localDate(ctx.now?.() ?? new Date());
  const from = shiftDays(today, -(days - 1));
  const rows = visibleUsage(ctx.db, hidden, { from, to: today });
  const total = rows.reduce((a, r) => a + r.cost, 0);
  const meta = new Map<string, { name: string; projectKey: string; projectName: string }>();
  for (const r of rows) {
    if (!meta.has(r.featureKey)) meta.set(r.featureKey, { name: r.featureName, projectKey: r.projectKey, projectName: r.projectName });
  }
  const models = new Map<string, Map<string, number>>();
  for (const r of rows) {
    const m = models.get(r.featureKey) ?? new Map<string, number>();
    m.set(r.model, (m.get(r.model) ?? 0) + r.cost);
    models.set(r.featureKey, m);
  }
  const ranked = byUsd(tally(rows, (r) => r.featureKey));
  return {
    window: { days, from, to: today },
    totalUsd: usd(total),
    featureCount: ranked.length,
    features: ranked.slice(0, limit).map(([key, t]) => {
      const m = meta.get(key)!;
      const f = namer.feature(key, m.name);
      const topModel = [...(models.get(key) ?? new Map<string, number>()).entries()].sort((a, b) => b[1] - a[1])[0];
      return {
        feature: f.id,
        name: f.name,
        project: namer.project(m.projectKey, m.projectName),
        usd: usd(t.usd),
        share: share(t.usd, total),
        sessions: t.sessions.size,
        activeDays: t.days.size,
        topModel: topModel ? topModel[0] : null,
      };
    }),
  };
}

function featureDetail(ctx: ToolContext, namer: Namer, hidden: string[], args: Record<string, unknown>) {
  checkKeys(args, ['feature', 'days', 'names']);
  const ref = strArg(args, 'feature');
  if (!ref) throw new ArgError('feature is required (an id from top_features)');
  const days = intArg(args, 'days', 30, 1, 365);
  const found = resolveFeature(ctx.db, namer, hidden, ref);
  if (!found) throw new ArgError(`no feature matches "${ref}"; use an id from top_features`);
  const vm = buildFeatureDetail(ctx.db, { featureKey: found.key, days, now: ctx.now?.() });
  const f = namer.feature(found.key, found.name);
  const project = bucketProject({ featureKey: found.key, featureName: found.name, repo: found.repo });
  const base = {
    feature: f.id,
    name: f.name,
    project: namer.project(project.projectKey, project.projectName),
    window: { days },
  };
  if (!vm || vm.totalUsd === 0) return { ...base, totalUsd: 0, message: `No spend on this feature in the last ${days} days.` };

  const today = localDate(ctx.now?.() ?? new Date());
  const rows = visibleUsage(ctx.db, hidden, { from: shiftDays(today, -(days - 1)), to: today }).filter((r) => r.featureKey === found.key);
  const modelTotal = rows.reduce((a, r) => a + r.cost, 0);
  const byModel = byUsd(tally(rows, (r) => r.model)).map(([model, t]) => ({ model, usd: usd(t.usd), share: share(t.usd, modelTotal) }));

  const merged = vm.events.filter((e) => e.type === 'pr');
  return {
    ...base,
    totalUsd: usd(vm.totalUsd),
    status: vm.status,
    changeVsPriorWindowPct: vm.deltaPct,
    sessionCount: vm.sessionCount,
    activeDays: vm.activeDays,
    branches: vm.branches.map((b) => namer.branch(b)),
    shipped: {
      mergedPrs: vm.mergedPrCount,
      commits: vm.commitCount,
      releases: vm.releaseCount,
      costPerPr: vm.costPerPr && !vm.knowledge.prs ? costPerPrJson(vm.costPerPr) : null,
      usdPerCommit: vm.costPerCommit,
      // PR titles are repository data, shown only with names: true.
      ...(namer.reveal ? { mergedPrTitles: merged.map((e) => e.label) } : {}),
    },
    daily: vm.dailySeries.map((d) => ({ date: d.date, usd: usd(d.total), commits: d.commits, mergedPrs: d.prs })),
    byModel,
    topSessions: vm.sessions.slice(0, 5).map((s) => ({
      session: shortId(s.sessionId),
      date: s.date,
      usd: usd(s.cost),
      commits: s.commits.length,
      prs: s.prs.length,
    })),
    sessionCostNote: "A session's cost is scaled to its share of this feature when it also touched other work.",
  };
}

function claudeLimits(ctx: ToolContext, namer: Namer, hidden: string[], args: Record<string, unknown>) {
  checkKeys(args, ['names']);
  const now = (ctx.now?.() ?? new Date()).getTime();
  const r = buildLimits(ctx.db, { now, hidden });
  if (r.windows.length === 0) {
    return {
      windows: [],
      message:
        'No subscription readings yet. The Tokentrail dashboard daemon records them every few minutes while Claude Code ' +
        'is logged in with a Claude subscription (not an API key).',
    };
  }
  const identity = (key: string): string => {
    if (key.startsWith('local/')) return `local:${key.slice('local/'.length)}`;
    if (/^[^/\s]+\/[^/\s]+$/.test(key)) return `repo:${key}`;
    return `dir:${key}`;
  };
  return {
    source: 'stored readings',
    plan: r.plan,
    latestReadingAt: r.latestReadingAt,
    // Ultra has no 5-hour window.
    noSessionWindow: !r.windows.some((w) => w.window === 'session') && r.plan === 'Ultra',
    windows: r.windows.map((w) => ({
      window: w.window,
      label: w.label,
      pct: w.pct,
      resetsAt: w.resetsAt,
      readAt: w.fetchedAt,
      newWindowSinceReading: w.newWindow,
    })),
    productShares: r.shares.map((sh) => ({ product: sh.label, pct: sh.pct })),
    usageCredits: r.credits
      ? {
          enabled: r.credits.enabled,
          used: r.credits.usedUsd,
          limit: r.credits.limitUsd,
          currency: r.credits.currency,
          disabledReason: r.credits.disabledReason,
        }
      : null,
    alerts: r.alerts.map((a) => ({ kind: a.kind, window: a.window, title: a.title, detail: a.body })),
    weeklyForecast: r.forecast
      ? {
          method: 'straight line from the pace so far (estimate)',
          windowStart: r.forecast.windowStart,
          resetsAt: r.forecast.resetsAt,
          pct: r.forecast.pct,
          thisWeeksPace: r.forecast.week,
          lastDaysPace: r.forecast.recent,
          windowClaudeCodeUsd: r.forecast.windowCostUsd === null ? null : usd(r.forecast.windowCostUsd),
          usdPerPercentPoint: r.forecast.usdPerPct === null ? null : usd(r.forecast.usdPerPct),
          claudeCodePoints: r.forecast.claudeCodePct,
          caveat:
            r.forecast.claudeCodePct !== null
              ? "Dollars per point are per point Claude Code used, by Anthropic's product breakdown."
              : 'The limit also counts claude.ai use, so each point may cover less Claude Code than the dollar figure suggests.',
        }
      : null,
    projects: r.projects.map((p) => ({
      project: p.hidden ? HIDDEN_PROJECTS_NAME : namer.project(identity(p.key), p.name),
      usd: usd(p.cost),
      share: share(p.cost, r.windowCostUsd ?? 0),
      approxPoints: p.points === null ? null : Math.round(p.points * 10) / 10,
    })),
  };
}

function activeAnomalies(ctx: ToolContext, namer: Namer, hidden: string[], args: Record<string, unknown>) {
  checkKeys(args, ['limit', 'names']);
  const limit = intArg(args, 'limit', 20, 1, 100);
  const rows = buildAnomalyList(ctx.db, hidden, { muted: mutedKindsSafe(), now: ctx.now?.() });
  const names = featureNames(ctx.db);
  // Every kind needs a meaning: a new kind fails the type-check until it has one.
  const what: Record<AnomalyKind, string> = {
    spike_day: "a day's total ran well above the prior week's typical day",
    burning_feature: 'a feature is spending much faster this week than last',
    hot_session: 'one session crossed the cost threshold',
    runaway_agent: 'one subagent or Workflow run cost several times a typical big run',
    meter_drift: 'a point of the weekly limit bought less Claude Code use than in the weeks before',
    cache_rebuild: 'calls re-wrote a large context to the cache instead of reading it, over the last 7 days',
    retry_loop: 'tool calls kept failing and the agent kept calling again, over the last 7 days',
  };
  return {
    activeCount: rows.length,
    anomalies: rows.slice(0, limit).map((r) => {
      const f = r.featureKey ? namer.feature(r.featureKey, names.get(r.featureKey)?.name ?? r.featureKey) : null;
      return {
        id: r.id,
        kind: r.kind,
        meaning: what[r.kind as AnomalyKind] ?? r.kind,
        date: r.date,
        usd: usd(r.amount),
        baselineUsd: usd(r.baseline),
        multiplier: Number.isFinite(r.multiplier) ? Math.round(r.multiplier * 10) / 10 : null,
        severity: r.severity,
        state: r.state,
        extraUsd: r.extraUsd === null ? null : usd(r.extraUsd),
        fix: r.fix,
        muted: r.muted,
        feature: f ? f.id : null,
        session: r.sessionId ? shortId(r.sessionId) : null,
      };
    }),
  };
}

function rankSessions(rows: VisibleRow[], total: number, limit: number, namer: Namer, withFeature: boolean) {
  const per = new Map<string, { usd: number; models: Map<string, number>; features: Map<string, { name: string; usd: number }>; days: Set<string> }>();
  for (const r of rows) {
    if (!r.sessionId) continue;
    let s = per.get(r.sessionId);
    if (!s) {
      s = { usd: 0, models: new Map(), features: new Map(), days: new Set() };
      per.set(r.sessionId, s);
    }
    s.usd += r.cost;
    s.models.set(r.model, (s.models.get(r.model) ?? 0) + r.cost);
    const f = s.features.get(r.featureKey) ?? { name: r.featureName, usd: 0 };
    f.usd += r.cost;
    s.features.set(r.featureKey, f);
    s.days.add(r.date);
  }
  return [...per.entries()]
    .sort((a, b) => b[1].usd - a[1].usd)
    .slice(0, limit)
    .map(([id, s]) => {
      const models = [...s.models.entries()].sort((a, b) => b[1] - a[1]).map(([m]) => m);
      const top = [...s.features.entries()].sort((a, b) => b[1].usd - a[1].usd)[0];
      return {
        session: shortId(id),
        usd: usd(s.usd),
        share: share(s.usd, total),
        models,
        days: [...s.days].sort(),
        ...(withFeature && top ? { feature: namer.feature(top[0], top[1].name).id } : {}),
      };
    });
}

function explainCost(ctx: ToolContext, namer: Namer, hidden: string[], args: Record<string, unknown>) {
  checkKeys(args, ['date', 'feature', 'days', 'limit', 'names']);
  const dateArg = strArg(args, 'date');
  const featureArg = strArg(args, 'feature');
  const limit = intArg(args, 'limit', 5, 1, 25);
  if ((dateArg === null) === (featureArg === null)) throw new ArgError('pass exactly one of date or feature');
  const today = localDate(ctx.now?.() ?? new Date());

  if (dateArg !== null) {
    if (args.days !== undefined) throw new ArgError('days applies only with feature');
    const date =
      dateArg === 'today' ? today : dateArg === 'yesterday' ? shiftDays(today, -1) : dateArg;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || shiftDays(date, 0) !== date) {
      throw new ArgError('date must be YYYY-MM-DD, "today" or "yesterday"');
    }
    const rows = visibleUsage(ctx.db, hidden, { from: date, to: date, bySession: true });
    const total = rows.reduce((a, r) => a + r.cost, 0);
    const prior = visibleUsage(ctx.db, hidden, { from: shiftDays(date, -7), to: shiftDays(date, -1) });
    const priorDays = tally(prior, (r) => r.date);
    const priorTotals: number[] = [];
    for (let i = 7; i >= 1; i--) priorTotals.push(priorDays.get(shiftDays(date, -i))?.usd ?? 0);
    const typical = median(priorTotals);
    const featureMeta = new Map(rows.map((r) => [r.featureKey, r]));
    return {
      date,
      totalUsd: usd(total),
      priorWeekMedianDayUsd: usd(typical),
      vsTypicalDay: typical > 0 ? Math.round((total / typical) * 10) / 10 : null,
      bySession: rankSessions(rows, total, limit, namer, true),
      byModel: byUsd(tally(rows, (r) => r.model)).slice(0, limit).map(([model, t]) => ({
        model, usd: usd(t.usd), share: share(t.usd, total), sessions: t.sessions.size,
      })),
      byFeature: byUsd(tally(rows, (r) => r.featureKey)).slice(0, limit).map(([key, t]) => {
        const r = featureMeta.get(key)!;
        const f = namer.feature(key, r.featureName);
        return {
          feature: f.id,
          name: f.name,
          project: namer.project(r.projectKey, r.projectName),
          usd: usd(t.usd),
          share: share(t.usd, total),
          sessions: t.sessions.size,
        };
      }),
      bySource: byUsd(tally(rows, (r) => sourceLabel(r.source))).map(([source, t]) => ({ source, usd: usd(t.usd), share: share(t.usd, total) })),
    };
  }

  const days = intArg(args, 'days', 30, 1, 365);
  const found = resolveFeature(ctx.db, namer, hidden, featureArg!);
  if (!found) throw new ArgError(`no feature matches "${featureArg}"; use an id from top_features`);
  const from = shiftDays(today, -(days - 1));
  const rows = visibleUsage(ctx.db, hidden, { from, to: today, bySession: true }).filter((r) => r.featureKey === found.key);
  const total = rows.reduce((a, r) => a + r.cost, 0);
  const f = namer.feature(found.key, found.name);
  return {
    feature: f.id,
    name: f.name,
    window: { days, from, to: today },
    totalUsd: usd(total),
    bySession: rankSessions(rows, total, limit, namer, false),
    byModel: byUsd(tally(rows, (r) => r.model)).slice(0, limit).map(([model, t]) => ({
      model, usd: usd(t.usd), share: share(t.usd, total), sessions: t.sessions.size,
    })),
    byDay: byUsd(tally(rows, (r) => r.date)).slice(0, limit).map(([date, t]) => ({
      date, usd: usd(t.usd), share: share(t.usd, total), sessions: t.sessions.size,
    })),
  };
}

const HANDLERS: Record<string, (ctx: ToolContext, namer: Namer, hidden: string[], args: Record<string, unknown>) => Record<string, unknown>> = {
  spend_summary: spendSummary,
  top_features: topFeatures,
  feature_detail: featureDetail,
  claude_limits: claudeLimits,
  active_anomalies: activeAnomalies,
  explain_cost: explainCost,
};

/** Run one tool. Argument problems come back as a tool error the model can correct. */
export function callTool(ctx: ToolContext, name: string, args: Record<string, unknown>): ToolResult {
  const handler = HANDLERS[name];
  if (!handler) throw new Error(`Unknown tool: ${name}`);
  let reveal: boolean;
  let body: Record<string, unknown>;
  try {
    reveal = boolArg(args, 'names');
    const hidden = ctx.hidden();
    body = handler(ctx, new Namer(ctx.salt, reveal), hidden, args);
  } catch (err) {
    if (err instanceof ArgError) {
      return { content: [{ type: 'text', text: `Invalid arguments for ${name}: ${err.message}.` }], isError: true };
    }
    throw err;
  }
  const result = {
    tool: name,
    estimated: true,
    note: ESTIMATE_NOTE,
    names: reveal ? 'real' : 'pseudonymous',
    ...body,
  };
  return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
}
