import type DatabaseType from 'better-sqlite3';
import { REBUILD, rebuildCause, type RebuildCause } from '../../services/context-costs.js';
import { idleText } from '../ui/idle-text.js';

// The session page's trail: cost over the session's own time, with long idle
// stretches collapsed so a session resumed the next morning doesn't shrink its
// working hours to slivers. The receipt below it carries the line items.

/** Idle stretches longer than this collapse to a narrow mark. */
export const IDLE_COLLAPSE_MS = 2 * 3_600_000;
/** Up to this many calls, each one is a bar; past it, calls are summed by minute. */
export const PER_CALL_LIMIT = 600;

const MINUTE = 60_000;

export type TrailGap = {
  /** Where the mark starts, in compressed ms from the trail's start. */
  at: number;
  /** The mark's width, in compressed ms. */
  width: number;
  from: string;
  to: string;
  /** The real length of the gap. */
  ms: number;
};

export type Timeline = {
  /** Real ms of the first instant on the trail. */
  start: number;
  gaps: TrailGap[];
  /** [compressed ms, real epoch ms] corners: linear between them, so the page can map either way. */
  knots: Array<[number, number]>;
  toCompressed: (ms: number) => number;
};

/**
 * Collapse every gap over IDLE_COLLAPSE_MS between consecutive instants to a
 * narrow mark. The mark's width scales with the active time (4% of it, between
 * 2 and 20 minutes), so it reads as a break in a short session and a long one.
 */
export function compressTimeline(times: readonly number[]): Timeline {
  const sorted = [...new Set(times)].sort((a, b) => a - b);
  const start = sorted[0] ?? 0;
  const raw: Array<{ from: number; to: number }> = [];
  let active = 0;
  for (let i = 1; i < sorted.length; i++) {
    const d = sorted[i]! - sorted[i - 1]!;
    if (d > IDLE_COLLAPSE_MS) raw.push({ from: sorted[i - 1]!, to: sorted[i]! });
    else active += d;
  }
  // Whole milliseconds, so positions computed two ways agree exactly.
  const width = Math.round(Math.min(20 * MINUTE, Math.max(2 * MINUTE, active * 0.04)));

  const gaps: TrailGap[] = [];
  let removed = 0; // real ms taken out by the gaps so far, net of their marks
  for (const g of raw) {
    const at = g.from - start - removed;
    gaps.push({ at, width, from: new Date(g.from).toISOString(), to: new Date(g.to).toISOString(), ms: g.to - g.from });
    removed += g.to - g.from - width;
  }

  const toCompressed = (ms: number): number => {
    let c = ms - start;
    for (let i = 0; i < raw.length; i++) {
      const g = raw[i]!;
      const gap = gaps[i]!;
      if (ms >= g.to) c -= gap.ms - gap.width;
      else if (ms > g.from) return gap.at + ((ms - g.from) / gap.ms) * gap.width;
      else break;
    }
    return c;
  };

  const knots: Array<[number, number]> = [[0, start]];
  raw.forEach((g, i) => {
    const gap = gaps[i]!;
    knots.push([gap.at, g.from], [gap.at + gap.width, g.to]);
  });
  const last = sorted[sorted.length - 1] ?? start;
  if (last > (knots[knots.length - 1]![1])) knots.push([toCompressed(last), last]);
  return { start, gaps, knots, toCompressed };
}

export type TrailPoint = {
  /** Real ms from the trail's start. */
  t: number;
  /** Compressed ms from the trail's start. */
  c: number;
  main: number;
  agents: number;
  calls: number;
};

export type TrailRebuild = {
  t: number;
  c: number;
  at: string;
  thread: string;
  cause: RebuildCause | 'first';
  gapMs: number | null;
  tokens: number;
  usd: number;
  text: string;
};

export type TrailRun = { id: string; label: string; t0: number; t1: number; c0: number; c1: number; calls: number; usd: number };

export type SessionTrail = {
  sessionId: string;
  mode: 'call' | 'minute';
  calls: number;
  usd: number;
  start: number;
  first: string;
  last: string;
  gaps: TrailGap[];
  knots: Array<[number, number]>;
  points: TrailPoint[];
  rebuilds: TrailRebuild[];
  agents: TrailRun[];
  workflows: Array<TrailRun & { agents: number }>;
  commits: Array<{ sha: string; subject: string | null; at: string; t: number; c: number }>;
  prs: Array<{ repo: string; number: number; title: string | null; url: string | null; at: string; t: number; c: number }>;
  openPrs: Array<{ repo: string; number: number; title: string | null; url: string | null; state: string | null }>;
};

type Row = {
  timestamp: string;
  usd: number;
  agent_id: string | null;
  agent_type: string | null;
  workflow_id: string | null;
  input_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
};

/** "12 min", "3 h", "3 h 10 min", "2 days 4 h". */
export { idleText };

const usdText = (n: number): string => `$${n.toFixed(2)}`;
const tokText = (n: number): string => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

function rebuildText(cause: TrailRebuild['cause'], gapMs: number | null, tokens: number, usd: number): string {
  const what = `rewrote ${tokText(tokens)} tokens to the cache · ${usdText(usd)} call`;
  switch (cause) {
    case 'first':
      return `first call of this thread, or a resume → ${what}`;
    case 'idle_long':
      return `idle ${idleText(gapMs ?? 0)} → 1-hour cache expired → ${what}`;
    case 'idle_short':
      return `idle ${idleText(gapMs ?? 0)} → 5-minute cache expired → ${what}`;
    case 'trimmed':
      return `context compacted or trimmed → ${what}`;
    default:
      return `no pause or trim (a model, setting or instruction change) → ${what}`;
  }
}

export type RebuildRow = Pick<Row, 'timestamp' | 'agent_id' | 'input_tokens' | 'cache_read_tokens' | 'cache_write_tokens'>;

/**
 * The calls that wrote most of their prompt to the cache again, in time
 * order, each judged against the call before it on the same thread (the
 * main thread, or one subagent): `first` when there was none.
 */
export function rebuildsOf(rows: readonly RebuildRow[]): Array<{ index: number; cause: TrailRebuild['cause']; gapMs: number | null }> {
  const judge = rebuildJudge();
  const out: Array<{ index: number; cause: TrailRebuild['cause']; gapMs: number | null }> = [];
  rows.forEach((r, i) => {
    const rebuilt = judge(r);
    if (rebuilt) out.push({ index: i, ...rebuilt });
  });
  return out;
}

/**
 * `rebuildsOf` one call at a time, for a walk that keeps no rows: give it
 * each call in time order, and it says whether that call rebuilt and why.
 */
export function rebuildJudge(): (r: RebuildRow) => { cause: TrailRebuild['cause']; gapMs: number | null } | null {
  const prev = new Map<string, { timestamp: string; promptTokens: number }>();
  return (r) => {
    const thread = r.agent_id ?? '';
    const promptTokens = r.input_tokens + r.cache_read_tokens + r.cache_write_tokens;
    const before = prev.get(thread) ?? null;
    prev.set(thread, { timestamp: r.timestamp, promptTokens });
    if (promptTokens < REBUILD.minPromptTokens || r.cache_write_tokens < promptTokens * REBUILD.minWriteShare) return null;
    return {
      cause: before ? rebuildCause(before, { timestamp: r.timestamp, promptTokens }) : 'first',
      gapMs: before ? Date.parse(r.timestamp) - Date.parse(before.timestamp) : null,
    };
  };
}

/** A session's call times in order, as the walk of its calls will meet them. */
export function sessionCallTimes(db: DatabaseType.Database, sessionId: string): number[] {
  return (db.prepare(`SELECT timestamp FROM usage_events WHERE session_id = ? ORDER BY timestamp, id`).pluck().all(sessionId) as string[]).map((t) =>
    Date.parse(t)
  );
}

export function buildSessionTrail(db: DatabaseType.Database, sessionId: string): SessionTrail | null {
  // Both reads see one snapshot, so the walk meets the calls the times came from.
  return db.transaction(() => sessionTrail(db, sessionId))();
}

function sessionTrail(db: DatabaseType.Database, sessionId: string): SessionTrail | null {
  // The call times first, to lay out the time axis; then the calls, walked one
  // at a time: a long session is tens of thousands of them. An open walk stops
  // the connection writing, so it opens in the loop below, which closes it.
  const callMs = sessionCallTimes(db, sessionId);
  if (callMs.length === 0) return null;

  const commitRows = db
    .prepare(`SELECT commit_sha AS sha, subject, authored_at AS at FROM session_commits WHERE session_id = ? AND authored_at IS NOT NULL ORDER BY authored_at`)
    .all(sessionId) as Array<{ sha: string; subject: string | null; at: string }>;
  const prRows = db
    .prepare(`SELECT repo, pr_number AS number, pr_title AS title, pr_url AS url, pr_state AS state, merged_at AS at FROM session_prs WHERE session_id = ? ORDER BY merged_at, pr_number`)
    .all(sessionId) as Array<{ repo: string; number: number; title: string | null; url: string | null; state: string | null; at: string | null }>;

  // Commits and merges belong on the trail too: a merge days later becomes a
  // collapsed gap and a mark, not an empty chart.
  const tl = compressTimeline([
    ...callMs,
    ...commitRows.map((c) => Date.parse(c.at)),
    ...prRows.filter((p) => p.at).map((p) => Date.parse(p.at!)),
  ]);
  const rel = (ms: number) => ms - tl.start;

  // Bars: one per call, or one per minute for long sessions.
  const mode: SessionTrail['mode'] = callMs.length > PER_CALL_LIMIT ? 'minute' : 'call';
  const points: TrailPoint[] = [];
  let usd = 0;
  let bucket: TrailPoint | null = null;
  let bucketKey = -1;
  // Cache rebuilds, judged per thread the way `tokentrail context` judges them.
  const judge = rebuildJudge();
  const rebuilds: TrailRebuild[] = [];
  // Lanes: each subagent's run, and each Workflow run as one bar.
  const runs = new Map<string, TrailRun & { workflow: string | null; agentIds: Set<string> }>();
  let first = '';
  let last = '';
  let calls = 0;
  const walk = db.prepare(
    `SELECT timestamp, estimated_cost_usd AS usd, agent_id, agent_type, workflow_id,
            input_tokens, cache_read_tokens, cache_write_tokens
       FROM usage_events WHERE session_id = ? ORDER BY timestamp, id`
  );
  for (const r of walk.iterate(sessionId) as IterableIterator<Row>) {
    const i = calls++;
    if (i === 0) first = r.timestamp;
    last = r.timestamp;
    const ms = Date.parse(r.timestamp);
    usd += r.usd;
    const key = mode === 'minute' ? Math.floor(ms / MINUTE) : i;
    if (!bucket || key !== bucketKey) {
      bucket = { t: rel(ms), c: tl.toCompressed(ms), main: 0, agents: 0, calls: 0 };
      bucketKey = key;
      points.push(bucket);
    }
    if (r.agent_id) bucket.agents += r.usd;
    else bucket.main += r.usd;
    bucket.calls++;

    const rebuilt = judge(r);
    if (rebuilt) {
      const { cause, gapMs } = rebuilt;
      rebuilds.push({
        t: rel(ms),
        c: tl.toCompressed(ms),
        at: r.timestamp,
        thread: r.agent_id ? (r.agent_type ?? 'subagent') : 'main thread',
        cause,
        gapMs,
        tokens: r.cache_write_tokens,
        usd: r.usd,
        text: rebuildText(cause, gapMs, r.cache_write_tokens, r.usd),
      });
    }

    if (!r.agent_id) continue;
    const runKey = r.workflow_id ? `wf:${r.workflow_id}` : `ag:${r.agent_id}`;
    let run = runs.get(runKey);
    if (!run) {
      run = {
        id: r.workflow_id ?? r.agent_id,
        label: r.workflow_id ? 'Workflow' : (r.agent_type ?? 'Subagent'),
        t0: rel(ms), t1: rel(ms), c0: tl.toCompressed(ms), c1: tl.toCompressed(ms),
        calls: 0, usd: 0, workflow: r.workflow_id, agentIds: new Set(),
      };
      runs.set(runKey, run);
    }
    run.t1 = rel(ms);
    run.c1 = tl.toCompressed(ms);
    run.calls++;
    run.usd += r.usd;
    run.agentIds.add(r.agent_id);
  }
  const strip = ({ workflow: _w, agentIds: _a, ...run }: TrailRun & { workflow: string | null; agentIds: Set<string> }): TrailRun => run;
  const allRuns = [...runs.values()];

  const at = (iso: string) => ({ t: rel(Date.parse(iso)), c: tl.toCompressed(Date.parse(iso)) });
  return {
    sessionId,
    mode,
    calls,
    usd,
    start: tl.start,
    first,
    last,
    gaps: tl.gaps,
    knots: tl.knots,
    points,
    rebuilds,
    agents: allRuns.filter((r) => !r.workflow).map(strip),
    workflows: allRuns.filter((r) => r.workflow).map((r) => ({ ...strip(r), agents: r.agentIds.size })),
    commits: commitRows.map((c) => ({ sha: c.sha, subject: c.subject, at: c.at, ...at(c.at) })),
    prs: prRows.filter((p) => p.at).map((p) => ({ repo: p.repo, number: p.number, title: p.title, url: p.url, at: p.at!, ...at(p.at!) })),
    openPrs: prRows.filter((p) => !p.at).map((p) => ({ repo: p.repo, number: p.number, title: p.title, url: p.url, state: p.state })),
  };
}
