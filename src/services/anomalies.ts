import { ANOMALY, ANOMALY_KIND_PRIORITY, type AnomalyKind } from '../../config/anomaly.js';
import { median, percentile, percentileExcluding } from '../lib/stats.js';
import type { AgentRun } from './agent-costs.js';
import type { MeterComparison } from './meter-audit.js';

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
};

export function detectAnomalies(input: AnomalyInput): DetectedAnomaly[] {
  const out: DetectedAnomaly[] = [];
  out.push(...detectSpikeDays(input.dailyTotals));
  out.push(...detectBurningFeatures(input.featureWeekly));
  out.push(...detectHotSessions(input.sessions, input.labeledWorkUnitBranches));
  out.push(...detectRunawayAgents(input.agentRuns ?? []));
  out.push(...detectMeterDrift(input.meter ?? null));
  return out;
}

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
    return {
      kind: 'runaway_agent' as const,
      date: run.date,
      feature_key: null,
      session_id: run.sessionId,
      amount: run.cost,
      baseline,
      multiplier: mult,
      reason: `${what} · $${Math.round(run.cost)}, ${mult.toFixed(1)}× a typical big run${more}.`,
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
