// Shapes of the JSON the server inlines into pages for the client bundles
// (<script type="application/json">). Types only, no imports: the renderers
// annotate their payloads with these and the client scripts read them, so a
// change on one side that the other doesn't expect fails the typecheck.

/** The session page's trail (render/session-trail.ts → client/session-trail.ts). */
export type SessionTrailPayload = {
  mode: 'call' | 'minute';
  /** Real epoch ms of the trail's first instant. */
  start: number;
  /** The server's time zone, so the chart's clock agrees with the receipt. */
  tz: string;
  /** [compressed ms, real epoch ms] corners; linear between them. */
  knots: Array<[number, number]>;
  gaps: Array<{ at: number; width: number; ms: number; from: string; to: string; label: string }>;
  /** [real ms from start, compressed ms from start, main $, subagents $, calls] */
  points: Array<[number, number, number, number, number]>;
  rebuilds: Array<{ t: number; c: number; text: string; thread: string }>;
  agents: SessionTrailRun[];
  workflows: Array<SessionTrailRun & { agents: number }>;
  commits: Array<{ t: number; c: number; sha: string; subject: string }>;
  prs: Array<{ t: number; c: number; number: number; title: string; url: string | null }>;
};

export type SessionTrailRun = {
  id: string;
  label: string;
  t0: number;
  t1: number;
  c0: number;
  c1: number;
  calls: number;
  usd: number;
};

/** The Overview's stacked trend chart (render/overview.ts #trend-data). */
export type TrendPayload = {
  days: Array<{
    date: string;
    total: number;
    /** projectKey -> $ that day */
    bands: Record<string, number>;
    /** projectKey -> featureKey (or "__unattributed__") -> $ that day */
    featureBands?: Record<string, Record<string, number>>;
  }>;
  projects: Array<{ key: string; name: string; color: string; clickable: boolean; stackPosition: number }>;
  /** Canonical light colours by project key (see canonicalProjectColors). */
  projectColors?: Record<string, string>;
  unattributed: {
    totalUsd: number;
    pctOfTrail: number;
    sparkline: Array<{ date: string; usd: number }>;
    topProjects: Array<{ key: string; name: string; color: string; unattributedUsd: number; projectTotalUsd: number }>;
  } | null;
};

/** Burn-path sub-bars (#burn-paths-data on Overview and Today). */
export type BurnPathsPayload = Array<{
  projectKey: string;
  features: Array<{ key: string; name: string; color: string; totalUsd: number }>;
}>;

/** Today's hour strip tooltips (#hour-burn-data); hours with spend only. */
export type HourBurnPayload = Array<{
  hour: number;
  usd: number;
  projects: Array<{ name: string; usd: number; color: string }>;
}>;

/** A PR merged today, as a ◆ on Today's trail. Hours are local, since midnight. */
export type TrailMerge = { h: number; usd: number; repo: string; number: number; title: string | null };

/** A cache rebuilt today, as a ○ on the line. `usd` is the running total then; `costUsd` what the call cost. */
export type TrailRebuildMark = {
  h: number;
  usd: number;
  costUsd: number;
  cause: 'idle_long' | 'idle_short' | 'trimmed' | 'other';
  sessionId: string;
};

/** Today's trail (#day-trail-data): drawn by ui/day-trail-svg on the server and again in the browser. */
export type DayTrailPayload = {
  nowH: number;
  totalUsd: number;
  line: Array<[number, number]>;
  band: { days: number; p25: number[]; median: number[]; p75: number[] } | null;
  projection: { usd: number; low: number; high: number } | null;
  merges: TrailMerge[];
  rebuilds: TrailRebuildMark[];
  /** The chart's takeaway, for screen readers. */
  label: string;
};

/** The session page's turn chart (#turn-chart-data): drawn by ui/turn-chart-svg on the server and again in the browser. */
export type TurnChartPayload = {
  /** Every turn's cost added up: where the running total ends. */
  totalUsd: number;
  turns: TurnChartTurn[];
  /** Subagent and Workflow runs, from their first turn to their last (positions in `turns`). */
  runs: Array<{ from: number; to: number; label: string; calls: number; usd: number }>;
  /** PRs merged, at the turn they followed (a position in `turns`). */
  merges: Array<{ at: number; number: number; title: string }>;
  /** A turn's calls: this link with ?turn= set to its number. */
  callsHref: string;
  /** The chart's takeaway, for screen readers. */
  label: string;
};

export type TurnChartTurn = {
  /** The turn's number; 0 for calls before the first prompt on record. */
  n: number;
  /** When it began, as "12:08" on the server's clock. */
  clock: string;
  usd: number;
  /** The running total once it ended. */
  after: number;
  /** Its cost by kind: cache reads, cache writes, output, fresh input, web searches… */
  k: [number, number, number, number, number];
  /** …and of calls the rate card doesn't split. */
  u: number;
  calls: number;
  /** The idle time before it, when past the 5-minute cache: "48 min". */
  idle: string | null;
  /** The cache written again in it; `lapsed` when an idle gap let the cache expire. */
  rebuild: { lapsed: boolean; why: string; tokens: number; usd: number } | null;
  commits: number;
  /** What its subagents and Workflows cost. */
  agentsUsd: number;
  /** The start of what was asked; null for an image with no text, or turn 0. */
  ask: string | null;
};

/** A feature page's cost and activity chart (#feature-activity-data). */
export type FeatureActivityPayload = {
  activeDays?: number;
  dailySeries: Array<{ date: string; total: number }>;
  events: Array<{ date: string; type: 'commit' | 'pr' | 'release' | string; label: string }>;
};
