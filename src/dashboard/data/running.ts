import type DatabaseType from 'better-sqlite3';
import { matchesHiddenPattern } from '../lib/hidden-projects.js';
import { sessionFeature } from './session-feature.js';
import { lapseUsd } from './statusline.js';

// "Running now": Claude Code sessions with a call in the last half hour, or
// whose prompt cache is still warm. For each, what it has cost, its last hour,
// and how long its cache has left: the price of the next call goes up when
// the cache lapses, because the whole prompt is written again.
//
// The cache's expiry isn't in the transcript. Unless Claude Code's statusline
// reported it (POST /api/statusline, kept in memory), it's inferred: the TTL
// from the session's recent cache writes (any 1-hour write → 1 hour, else 5
// minutes), counted from its last main-thread call, since a call that reads
// the cache restarts its clock. Subagents keep caches of their own.

/** A session quiet this long, with a cold cache, isn't running. */
export const RUNNING_IDLE_MS = 30 * 60_000;
/** The longest a cache can stay warm: nothing older can be running. */
const LOOKBACK_MS = 3_600_000;
const TTL_MS = { '5m': 5 * 60_000, '1h': 3_600_000 } as const;
const MAX_SHOWN = 8;

export type CacheTtl = '5m' | '1h';

/** What Claude Code's statusline last said about a session's cache. */
export type CacheReport = {
  receivedAt: number;
  ttl: CacheTtl | null;
  warm: boolean;
  expiresAt: string | null;
  recacheTokens: number | null;
};

export type RunningSession = {
  sessionId: string;
  title: string | null;
  href: string;
  feature: { key: string; name: string; href: string } | null;
  usd: number;
  lastHourUsd: number;
  calls: number;
  lastCallAt: string;
  cache: {
    ttl: CacheTtl;
    expiresAt: string;
    msLeft: number;
    warm: boolean;
    /** The prompt the next call would write again if the cache lapses. */
    tokens: number;
    /** Writing it again, less reading it. Null when the model has no rate. */
    rebuildUsd: number | null;
    /** 'reported': Claude Code's statusline said so. 'inferred': from the ledger. */
    basis: 'inferred' | 'reported';
    /** When the inferred clock started: the last main-thread call. */
    from: string;
  };
};

type SessionRow = {
  sessionId: string;
  lastAt: string;
  calls: number;
  usd: number;
  lastHourUsd: number;
  title: string | null;
};

export function buildRunning(
  db: DatabaseType.Database,
  opts: { now: number; hidden: string[]; baseUrl: string; reports?: ReadonlyMap<string, CacheReport> }
): RunningSession[] {
  const { now } = opts;
  const iso = (ms: number) => new Date(ms).toISOString();
  // Subagent and Workflow events carry the parent's session_id. Copilot
  // sessions come from another store, with no prompt cache to count down.
  // The recent rows come by the timestamp index and are deduped here: a
  // DISTINCT in SQL sends the planner down the session index instead, over
  // the whole table.
  const ids = new Set(
    db
      .prepare(`SELECT session_id FROM usage_events WHERE timestamp >= ? AND source = 'jsonl'`)
      .pluck()
      .all(iso(now - LOOKBACK_MS)) as string[]
  );
  const stats = db.prepare(
    `SELECT e.session_id AS sessionId, MAX(e.timestamp) AS lastAt, COUNT(*) AS calls,
            COALESCE(SUM(e.estimated_cost_usd), 0) AS usd,
            COALESCE(SUM(CASE WHEN e.timestamp >= @hour THEN e.estimated_cost_usd END), 0) AS lastHourUsd,
            (SELECT title FROM sessions WHERE session_id = @id) AS title
       FROM usage_events e
      WHERE e.session_id = @id`
  );
  const hour = iso(now - 3_600_000);
  const rows = [...ids]
    .map((id) => stats.get({ id, hour }) as SessionRow)
    .sort((a, b) => (a.lastAt < b.lastAt ? 1 : a.lastAt > b.lastAt ? -1 : 0));

  const mainLast = db.prepare(
    `SELECT timestamp, model, repo, project_dir AS dir,
            input_tokens + cache_read_tokens + cache_write_tokens AS prompt
       FROM usage_events WHERE session_id = ? AND (agent_id IS NULL OR ?) ORDER BY timestamp DESC LIMIT 1`
  );
  const recentWrites = db.prepare(
    `SELECT cache_write_1h_tokens AS h FROM usage_events
      WHERE session_id = ? AND agent_id IS NULL AND cache_write_tokens > 0
      ORDER BY timestamp DESC LIMIT 5`
  );

  const out: RunningSession[] = [];
  for (const r of rows) {
    // The main thread's cache is the one a lapse makes you pay for; a session
    // that has only subagent calls so far falls back to its latest call.
    const last = (mainLast.get(r.sessionId, 0) ?? mainLast.get(r.sessionId, 1)) as
      | { timestamp: string; model: string | null; repo: string | null; dir: string | null; prompt: number }
      | undefined;
    if (!last) continue;
    const feature = sessionFeature(db, r.sessionId);
    if (matchesHiddenPattern(opts.hidden, last.repo, last.dir, feature?.key, feature?.name)) continue;

    const writes = recentWrites.all(r.sessionId) as Array<{ h: number }>;
    let ttl: CacheTtl = writes.some((w) => w.h > 0) ? '1h' : '5m';
    const lastMs = Date.parse(last.timestamp);
    let expiresMs = lastMs + TTL_MS[ttl];
    let tokens = last.prompt;
    let basis: 'inferred' | 'reported' = 'inferred';
    let reportedWarm = true;

    // A statusline report made after the last call knows better.
    const rep = opts.reports?.get(r.sessionId);
    if (rep && rep.receivedAt >= lastMs && rep.expiresAt) {
      basis = 'reported';
      if (rep.ttl) ttl = rep.ttl;
      expiresMs = Date.parse(rep.expiresAt);
      if (rep.recacheTokens !== null && rep.recacheTokens > 0) tokens = rep.recacheTokens;
      reportedWarm = rep.warm;
    }
    const warm = reportedWarm && expiresMs > now;
    const idle = now - Date.parse(r.lastAt);
    if (idle > RUNNING_IDLE_MS && !warm) continue;

    out.push({
      sessionId: r.sessionId,
      title: r.title,
      href: `${opts.baseUrl}/session/${encodeURIComponent(r.sessionId)}`,
      feature: feature ? { ...feature, href: `${opts.baseUrl}/feature/${encodeURIComponent(feature.key)}` } : null,
      usd: r.usd,
      lastHourUsd: r.lastHourUsd,
      calls: r.calls,
      lastCallAt: r.lastAt,
      cache: {
        ttl,
        expiresAt: iso(expiresMs),
        msLeft: warm ? Math.max(0, expiresMs - now) : 0,
        warm,
        tokens,
        rebuildUsd: lapseUsd(last.model, tokens, ttl),
        basis,
        from: last.timestamp,
      },
    });
    if (out.length >= MAX_SHOWN) break;
  }
  return out;
}

/** Keep a statusline report, dropping any too old to matter. */
export function observeCacheReport(
  reports: Map<string, CacheReport>,
  sessionId: string,
  cache: { ttl: CacheTtl | null; warm: boolean; expiresAt: string | null; recacheTokens: number | null },
  now: number
): void {
  reports.set(sessionId, { receivedAt: now, ...cache });
  for (const [id, r] of reports) if (now - r.receivedAt > 2 * LOOKBACK_MS) reports.delete(id);
}
