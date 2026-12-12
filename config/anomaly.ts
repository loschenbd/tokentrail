// Anomaly detection thresholds. Tunable without touching detection logic.
// Multipliers are ratios over the relevant baseline (trailing median / prior
// 7-day total). Floors are absolute USD; nothing under the floor is flagged
// no matter the multiplier, so $4 → $9 doesn't become an "anomaly".

export const ANOMALY = {
  spikeDay: {
    multiplier: 2.0,    // day total ≥ 2× trailing 7-day median
    floorUsd: 20,       // and ≥ $20 absolute
    windowDays: 7,      // size of the trailing median window
  },
  burningFeature: {
    multiplier: 1.5,    // 7-day total ≥ 1.5× prior 7-day total
    floorUsd: 50,
  },
  hotSession: {
    multiplier: 3.0,    // session ≥ 3× trailing 30-day p90 session cost
    floorUsd: 25,
    windowDays: 30,
  },
  // A subagent or Workflow run far costlier than the user's typical big run
  // of the same kind (subagents and Workflows each get their own baseline,
  // since a Workflow is many agents).
  runawayAgent: {
    multiplier: 3.0,    // run ≥ 3× trailing 30-day p90 run cost
    floorUsd: 10,
    minRuns: 5,         // fewer runs than this make no baseline
    windowDays: 30,     // the runs compared
  },
  // Calls that re-wrote a large context to the cache instead of reading it
  // (services/context-costs.ts REBUILD), priced as the extra over a warm
  // cache. Compaction's rewrite is left out: it shrinks the context on purpose.
  cacheRebuild: {
    floorUsd: 5,        // ≥ $5 extra over the window
    minRebuilds: 3,     // and at least this many rebuilds
    windowDays: 7,
  },
  // Turns in a row, in one thread, whose tool calls all failed
  // (services/retry-loops.ts), priced as every turn after the first: the
  // first attempt and its error are worth having, calling again into the
  // same failure is not.
  retryLoop: {
    floorUsd: 5,        // ≥ $5 of retries over the window
    minFailedTurns: 3,  // a run this long is a loop; one retry is ordinary
    windowDays: 7,
  },
} as const;

// How much an anomaly matters, from the dollars at stake: the extra a
// mechanical fix would have saved, or how far spend ran over its baseline.
// A tier needs both its floor and its share of a typical week's spend, so a
// heavy user isn't told about every $10.
export const SEVERITY = {
  high: { floorUsd: 50, shareOfWeek: 0.1 },
  medium: { floorUsd: 10, shareOfWeek: 0.03 },
} as const;
export type Severity = 'low' | 'medium' | 'high';
export const SEVERITY_RANK: Record<Severity, number> = { low: 0, medium: 1, high: 2 };

// What the menu bar counts: medium or high, dated within this many days, or
// raised or reopened within them. Older ones stay on the Worth a look page.
export const CURRENT_DAYS = 7;

// Settled anomalies are cleared this long after they settle, unless dismissed.
export const SETTLED_KEEP_DAYS = 30;

// meter_drift's thresholds live with the audit (src/services/meter-audit.ts DRIFT).
export type AnomalyKind =
  | 'spike_day' | 'burning_feature' | 'hot_session' | 'runaway_agent' | 'meter_drift' | 'cache_rebuild' | 'retry_loop';

export const ANOMALY_KINDS: readonly AnomalyKind[] = [
  'spike_day', 'burning_feature', 'hot_session', 'runaway_agent', 'meter_drift', 'cache_rebuild', 'retry_loop',
];

// How actionable a finding is, which is how the Findings page groups them:
// - fix: something keeps failing and costs money each time; a change today
//   stops it (a permission, a path, a site that refuses fetches).
// - habit: a way of working that costs money again and again: pauses past the
//   cache lifetime, settings changed mid-session, briefs that let an agent run
//   far past its usual.
// - fyi: spend moved. Nothing is broken, and it may be work worth doing.
export type FindingGroup = 'fix' | 'habit' | 'fyi';
export const FINDING_GROUPS: readonly FindingGroup[] = ['fix', 'habit', 'fyi'];
export const FINDING_GROUP: Record<AnomalyKind, FindingGroup> = {
  retry_loop: 'fix',
  cache_rebuild: 'habit',
  runaway_agent: 'habit',
  spike_day: 'fyi',
  burning_feature: 'fyi',
  hot_session: 'fyi',
  meter_drift: 'fyi',
};

// Kinds that describe a trailing window rather than one day: one row per
// kind and scope, moved forward with the window instead of a row per date.
export const ROLLING_KINDS: ReadonlySet<string> = new Set<AnomalyKind>(['burning_feature', 'cache_rebuild', 'retry_loop']);

// Used for tie-breaking when multiple anomalies match a rollup row and we
// need to pick one reason string for Notion's `Anomaly reason` column.
export const ANOMALY_KIND_PRIORITY: Record<AnomalyKind, number> = {
  spike_day: 3,
  burning_feature: 2,
  hot_session: 1,
  runaway_agent: 0,
  meter_drift: -1,
  cache_rebuild: -2,
  retry_loop: -3,
};
