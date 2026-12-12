import {
  ANOMALY,
  ANOMALY_KIND_PRIORITY,
  CURRENT_DAYS,
  SEVERITY,
  type AnomalyKind,
  type Severity,
} from '../../config/anomaly.js';
import { median, percentile, percentileExcluding } from '../lib/stats.js';
import type { AgentRun } from './agent-costs.js';
import type { RebuildCall, RebuildCause } from './context-costs.js';
import type { MeterComparison } from './meter-audit.js';
import type { RetryLoop } from './retry-loops.js';

export type DailyTotal = { date: string; total: number };
export type FeatureWeekly = { featureKey: string; priorWeek: number; thisWeek: number };
export type SessionRow = {
  sessionId: string;
  date: string;
  cost: number;
  branch: string | null;
  hasOverride: boolean;
};

export type AnomalyInput = {
  dailyTotals: DailyTotal[];           // chronological, one row per date
  featureWeekly: FeatureWeekly[];      // one row per active feature
  sessions: SessionRow[];              // 30-day window
  labeledWorkUnitBranches: Set<string>;
  agentRuns?: AgentRun[];              // 30-day window
  meter?: MeterComparison | null;      // latest closed week vs the weeks before
  rebuilds?: RebuildCall[];            // ANOMALY.cacheRebuild.windowDays window
  retryLoops?: RetryLoop[];            // ANOMALY.retryLoop.windowDays window
  today?: string;                      // local date the rolling windows end on
};

export type DetectedAnomaly = {
  kind: AnomalyKind;
  date: string;
  feature_key: string | null;
  session_id: string | null;
  amount: number;
  baseline: number;
  multiplier: number;
  reason: string;
  // The dollars severity is judged on (see severityOf).
  impact_usd: number;
  // Mechanical waste only: what a mechanical fix would have saved. Null for
  // spend changes, which may be work worth doing.
  extra_usd: number | null;
  // The sessions and counts behind it, stored as JSON.
  evidence: Record<string, unknown> | null;
};

export function detectAnomalies(input: AnomalyInput): DetectedAnomaly[] {
  const out: DetectedAnomaly[] = [];
  out.push(...detectSpikeDays(input.dailyTotals));
  out.push(...detectBurningFeatures(input.featureWeekly));
  out.push(...detectHotSessions(input.sessions, input.labeledWorkUnitBranches));
  out.push(...detectRunawayAgents(input.agentRuns ?? []));
  out.push(...detectMeterDrift(input.meter ?? null));
  out.push(...detectCacheRebuilds(input.rebuilds ?? [], input.today ?? isoTodayUtc()));
  out.push(...detectRetryLoops(input.retryLoops ?? [], input.today ?? isoTodayUtc()));
  return out;
}

/** low, medium or high: a tier needs its dollar floor and its share of a typical week. */
export function severityOf(impactUsd: number, weeklySpendUsd: number): Severity {
  const clears = (t: { floorUsd: number; shareOfWeek: number }) =>
    impactUsd >= Math.max(t.floorUsd, t.shareOfWeek * weeklySpendUsd);
  if (clears(SEVERITY.high)) return 'high';
  if (clears(SEVERITY.medium)) return 'medium';
  return 'low';
}

export type AnomalyState = 'reopened' | 'raised' | 'new' | 'ongoing' | 'settled';

type LifecycleRow = {
  date: string;
  first_seen_at: string | null;
  raised_at: string | null;
  reopened_at: string | null;
  resolved_at: string | null;
};

/** Where an anomaly is in its life, as of `now`; the most recent change wins. */
export function anomalyState(row: LifecycleRow, now: Date = new Date()): AnomalyState {
  if (row.resolved_at) return 'settled';
  const recent = (iso: string | null) => iso !== null && now.getTime() - Date.parse(iso) < CURRENT_DAYS * 86_400_000;
  if (recent(row.reopened_at)) return 'reopened';
  if (recent(row.raised_at)) return 'raised';
  if (recent(row.first_seen_at) && recent(`${row.date}T23:59:59`)) return 'new';
  return 'ongoing';
}

// What a cache rebuild's main cause was, in words.
export const REBUILD_WHEN: Record<Exclude<RebuildCause, 'trimmed'>, string> = {
  idle_short: 'after 5–60 minutes idle',
  idle_long: 'after over an hour idle, or a resume',
  other: 'with no pause, after a model or setting change',
};

/** A plain fix for a mechanical-waste finding, or null for a spend change. */
export function fixFor(kind: string, evidence: Record<string, unknown> | null): string | null {
  if (kind === 'cache_rebuild') {
    return evidence?.mainCause === 'other'
      ? 'Changing model or settings mid-session re-writes the cache; change them at the start of a session.'
      : 'A pause past the cache lifetime re-sends the whole context at the write rate. Compact before a long break, or start fresh when the old context is not needed.';
  }
  if (kind === 'runaway_agent') {
    return 'Open the session to see what the run did; a narrower brief keeps a run in bounds.';
  }
  if (kind === 'retry_loop') {
    return 'Open the session to read the error. Fixing its cause (a permission, a path, a site that refuses fetches), or telling the agent when to stop, ends a loop sooner.';
  }
  return null;
}

// Runs of failed tool calls over the window: one finding, priced as the
// turns after each run's first attempt.
export function detectRetryLoops(loops: RetryLoop[], today: string): DetectedAnomaly[] {
  const { floorUsd, windowDays } = ANOMALY.retryLoop;
  const extra = loops.reduce((s, l) => s + l.extraUsd, 0);
  if (extra < floorUsd) return [];
  const first = loops.reduce((s, l) => s + l.firstUsd, 0);

  const bySession = new Map<string, { sessionId: string; loops: number; extraUsd: number }>();
  for (const l of loops) {
    const s = bySession.get(l.sessionId) ?? { sessionId: l.sessionId, loops: 0, extraUsd: 0 };
    s.loops++;
    s.extraUsd += l.extraUsd;
    bySession.set(l.sessionId, s);
  }
  const sessions = [...bySession.values()].sort((a, b) => b.extraUsd - a.extraUsd);
  const longest = [...loops].sort((a, b) => b.failedTurns - a.failedTurns || b.extraUsd - a.extraUsd)[0]!;
  const tool = toolLabel(longest.tool);
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const calls = longest.tools === 1
    ? `${longest.failedTurns} failed ${tool} calls in a row`
    : `${longest.failedTurns} failed calls in a row, mostly ${tool}`;
  const unchanged = longest.unchanged > 0 ? `, ${longest.unchanged} of them the same call unchanged` : '';
  return [{
    kind: 'retry_loop',
    date: today,
    feature_key: null,
    session_id: null,
    amount: extra,
    baseline: first,
    multiplier: first > 0 ? (extra + first) / first : 9999,
    impact_usd: extra,
    extra_usd: extra,
    evidence: {
      windowDays,
      loops: loops.length,
      retries: loops.reduce((s, l) => s + l.failedTurns - 1, 0),
      longest: { sessionId: longest.sessionId, agentId: longest.agentId, failedTurns: longest.failedTurns, tool: longest.tool, tools: longest.tools, unchanged: longest.unchanged },
      sessions: sessions.slice(0, 5).map((s) => ({ ...s, extraUsd: round2(s.extraUsd) })),
    },
    reason: `${plural(loops.length, 'retry loop')} in ${plural(sessions.length, 'session')} over ${windowDays} days: `
      + `~$${extra.toFixed(2)} went to calls that failed again. The longest was ${calls}${unchanged}.`,
  }];
}

// An MCP tool by its own name (mcp__server__tool → tool).
export function toolLabel(name: string): string {
  return name.startsWith('mcp__') ? name.slice(name.lastIndexOf('__') + 2) : name;
}

// Calls that re-wrote a large context instead of reading it, over the
// window: one finding, priced as the extra over a warm cache. Compaction is
// left out (it rewrites a smaller context on purpose).
export function detectCacheRebuilds(calls: RebuildCall[], today: string): DetectedAnomaly[] {
  const { floorUsd, minRebuilds, windowDays } = ANOMALY.cacheRebuild;
  const counted = calls.filter((c) => c.cause !== 'trimmed');
  const extra = counted.reduce((s, c) => s + (c.costUsd - c.warmUsd), 0);
  const warm = counted.reduce((s, c) => s + c.warmUsd, 0);
  if (counted.length < minRebuilds || extra < floorUsd) return [];

  const bySession = new Map<string, { sessionId: string; rebuilds: number; extraUsd: number }>();
  const byCause = new Map<string, { rebuilds: number; extraUsd: number }>();
  for (const c of counted) {
    const s = bySession.get(c.sessionId) ?? { sessionId: c.sessionId, rebuilds: 0, extraUsd: 0 };
    s.rebuilds++;
    s.extraUsd += c.costUsd - c.warmUsd;
    bySession.set(c.sessionId, s);
    const k = byCause.get(c.cause) ?? { rebuilds: 0, extraUsd: 0 };
    k.rebuilds++;
    k.extraUsd += c.costUsd - c.warmUsd;
    byCause.set(c.cause, k);
  }
  const mainCause = [...byCause.entries()].sort((a, b) => b[1].extraUsd - a[1].extraUsd)[0]![0] as Exclude<RebuildCause, 'trimmed'>;
  const sessions = [...bySession.values()].sort((a, b) => b.extraUsd - a.extraUsd);
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
  return [{
    kind: 'cache_rebuild',
    date: today,
    feature_key: null,
    session_id: null,
    amount: extra,
    baseline: warm,
    multiplier: warm > 0 ? (extra + warm) / warm : 9999,
    impact_usd: extra,
    extra_usd: extra,
    evidence: {
      windowDays,
      rebuilds: counted.length,
      mainCause,
      byCause: Object.fromEntries([...byCause.entries()].map(([k, v]) => [k, { rebuilds: v.rebuilds, extraUsd: round2(v.extraUsd) }])),
      sessions: sessions.slice(0, 5).map((s) => ({ ...s, extraUsd: round2(s.extraUsd) })),
    },
    reason: `${plural(counted.length, 'cache rebuild')} in ${plural(sessions.length, 'session')} over ${windowDays} days cost `
      + `~$${extra.toFixed(2)} more than a warm cache would have; most came ${REBUILD_WHEN[mainCause]}.`,
  }];
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

// A closed week whose points bought markedly less Claude Code use than the
// weeks before. Worded as a correlation: Anthropic doesn't publish how it
// weighs tokens, and the model mix or cache behaviour may explain it.
function detectMeterDrift(c: MeterComparison | null): DetectedAnomaly[] {
  if (!c?.drift) return [];
  const usd = (n: number) => `$${n.toFixed(2)}`;
  const day = new Date(c.week.resetsAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  return [{
    kind: 'meter_drift',
    date: c.week.resetsAt.slice(0, 10),
    feature_key: null,
    session_id: null,
    amount: c.week.usdPerPoint!,
    baseline: c.baselineUsdPerPoint,
    multiplier: c.baselineUsdPerPoint / c.week.usdPerPoint!,
    // A rate, not dollars at stake: it stays low, and the meter page has it.
    impact_usd: 0,
    extra_usd: null,
    evidence: null,
    reason: `A point of the weekly limit bought ${usd(c.week.usdPerPoint!)} of Claude Code use in the week to ${day}, `
      + `${Math.round(-c.change * 100)}% less than the ${c.baselineWeeks} weeks before (${usd(c.baselineUsdPerPoint)}). `
      + 'Estimated; see `tokentrail meter` for the model mix and cache split.',
  }];
}

// Each run is compared with the p90 of the OTHER runs of its kind: with a
// dozen Workflow runs, a big one included in its own baseline pulls the
// p90 up far enough to hide itself. One anomaly per session and day at
// most (the anomalies table keys on them): the costliest flagged run,
// noting how many others were flagged with it.
function detectRunawayAgents(runs: AgentRun[]): DetectedAnomaly[] {
  const { multiplier: minMult, floorUsd, minRuns } = ANOMALY.runawayAgent;
  const flagged = new Map<string, { run: AgentRun; baseline: number; mult: number; others: number }>();
  for (const kind of ['subagent', 'workflow'] as const) {
    const ofKind = runs.filter((r) => r.kind === kind).sort((a, b) => a.cost - b.cost);
    if (ofKind.length < minRuns) continue;
    const costs = ofKind.map((r) => r.cost);
    for (const [i, run] of ofKind.entries()) {
      if (run.cost < floorUsd) continue;
      const baseline = percentileExcluding(costs, i, 0.9);
      if (baseline <= 0) continue;
      const mult = run.cost / baseline;
      if (mult < minMult) continue;
      const key = `${run.sessionId}|${run.date}`;
      const prev = flagged.get(key);
      if (!prev) flagged.set(key, { run, baseline, mult, others: 0 });
      else if (run.cost > prev.run.cost) flagged.set(key, { run, baseline, mult, others: prev.others + 1 });
      else prev.others++;
    }
  }
  return [...flagged.values()].map(({ run, baseline, mult, others }) => {
    const what =
      run.kind === 'workflow'
        ? `Workflow ${run.id} (${run.agents} agent${run.agents === 1 ? '' : 's'})`
        : `${run.agentType ?? 'Subagent'} "${run.description ?? run.id.slice(0, 8)}"`;
    const more = others > 0 ? ` +${others} more` : '';
    const extra = run.cost - baseline;
    return {
      kind: 'runaway_agent' as const,
      date: run.date,
      feature_key: null,
      session_id: run.sessionId,
      amount: run.cost,
      baseline,
      multiplier: mult,
      impact_usd: extra,
      extra_usd: extra,
      // The type and brief name the run on the Findings page.
      evidence: {
        runId: run.id, runKind: run.kind, agents: run.agents, othersFlagged: others,
        agentType: run.agentType ?? null, description: run.description ?? null,
      },
      reason: `${what} · $${Math.round(run.cost)}, ~$${Math.round(extra)} above a typical big run (${mult.toFixed(1)}×)${more}.`,
    };
  });
}

function detectSpikeDays(daily: DailyTotal[]): DetectedAnomaly[] {
  const { multiplier: minMult, floorUsd, windowDays } = ANOMALY.spikeDay;
  const sorted = [...daily].sort((a, b) => a.date.localeCompare(b.date));
  const out: DetectedAnomaly[] = [];
  for (let i = windowDays; i < sorted.length; i++) {
    const day = sorted[i];
    if (day == null) continue;
    if (day.total < floorUsd) continue;
    const window = sorted.slice(i - windowDays, i).map((d) => d.total);
    const baseline = median(window);
    if (baseline <= 0) continue;
    const mult = day.total / baseline;
    if (mult < minMult) continue;
    out.push({
      kind: 'spike_day',
      date: day.date,
      feature_key: null,
      session_id: null,
      amount: day.total,
      baseline,
      multiplier: mult,
      impact_usd: day.total - baseline,
      extra_usd: null,
      evidence: null,
      reason: `$${Math.round(day.total)} — ${mult.toFixed(1)}× the prior week's typical day.`,
    });
  }
  return out;
}

function detectBurningFeatures(rows: FeatureWeekly[]): DetectedAnomaly[] {
  const { multiplier: minMult, floorUsd } = ANOMALY.burningFeature;
  const out: DetectedAnomaly[] = [];
  for (const r of rows) {
    if (r.thisWeek < floorUsd) continue;
    const mult = r.priorWeek === 0 ? Number.POSITIVE_INFINITY : r.thisWeek / r.priorWeek;
    if (mult < minMult) continue;
    out.push({
      kind: 'burning_feature',
      date: isoTodayUtc(),
      feature_key: r.featureKey,
      session_id: null,
      amount: r.thisWeek,
      baseline: r.priorWeek,
      multiplier: mult,
      impact_usd: r.thisWeek - r.priorWeek,
      extra_usd: null,
      evidence: null,
      reason: r.priorWeek === 0
        ? `${r.featureKey} — $${Math.round(r.thisWeek)} this week (new this period).`
        : `${r.featureKey} — $${Math.round(r.thisWeek)} this week, up from $${Math.round(r.priorWeek)}.`,
    });
  }
  return out;
}

function detectHotSessions(
  sessions: SessionRow[],
  labeledBranches: Set<string>
): DetectedAnomaly[] {
  const { multiplier: minMult, floorUsd } = ANOMALY.hotSession;
  const costs = sessions.map((s) => s.cost).filter((c) => c > 0);
  // p90 instead of median: at high overall spend the median gets pulled
  // down by a long tail of small sessions, so the 3× threshold fires on
  // routine work. p90 reflects the size of the user's typical BIG session,
  // which is the right yardstick for "is this one anomalously large?".
  const baseline = percentile(costs, 0.9);
  if (baseline <= 0) return [];
  const out: DetectedAnomaly[] = [];
  for (const s of sessions) {
    if (s.cost < floorUsd) continue;
    const mult = s.cost / baseline;
    if (mult < minMult) continue;
    // Suppression: skip if user has explicitly labeled this work.
    if (s.hasOverride) continue;
    if (s.branch && labeledBranches.has(s.branch)) continue;
    const idShort = s.sessionId.slice(0, 8);
    out.push({
      kind: 'hot_session',
      date: s.date,
      feature_key: null,
      session_id: s.sessionId,
      amount: s.cost,
      baseline,
      multiplier: mult,
      impact_usd: s.cost - baseline,
      extra_usd: null,
      evidence: null,
      reason: `\`${idShort}…\` · $${Math.round(s.cost)} in one session.`,
    });
  }
  return out;
}

function isoTodayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

// Tie-breaker used by Notion sync to pick a single reason per rollup row.
export function chooseTopAnomaly(
  candidates: DetectedAnomaly[]
): DetectedAnomaly | null {
  if (candidates.length === 0) return null;
  const sorted = [...candidates].sort((a, b) => {
    if (b.multiplier !== a.multiplier) return b.multiplier - a.multiplier;
    return ANOMALY_KIND_PRIORITY[b.kind] - ANOMALY_KIND_PRIORITY[a.kind];
  });
  return sorted[0] ?? null;
}
