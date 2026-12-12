import type DatabaseType from 'better-sqlite3';
import type { CostParts } from '../lib/cost.js';
import type { RateBook } from '../lib/rate-book.js';
import { loadRateBook } from '../db/model-rates.js';
import { costOfRow, costPartsOfRow, type CostedRow } from '../db/reprice.js';
import type { UsageIteration } from '../lib/cost.js';
import { eventsVisiblePredicate, hiddenFeatureKeys } from '../dashboard/lib/hidden-projects.js';

// What context size costs in Claude Code. Every call re-sends the whole
// conversation: a cache hit bills it as cache reads, and a miss writes it to
// the cache again at the far higher write rate. Both grow with the context.

/** Prompt-size bands, in tokens (input + cache reads + cache writes). */
export const CONTEXT_BANDS = [
  { label: 'under 50k', below: 50_000 },
  { label: '50k–100k', below: 100_000 },
  { label: '100k–200k', below: 200_000 },
  { label: '200k–400k', below: 400_000 },
  { label: '400k and up', below: Infinity },
] as const;

// Context past this many tokens is what the "carried context" line prices.
export const LONG_CONTEXT_TOKENS = 200_000;

// A rebuild: a call that wrote at least half of a prompt this large to the
// cache, i.e. re-paid for the context rather than reading it.
export const REBUILD = { minPromptTokens: 100_000, minWriteShare: 0.5 } as const;

export type RebuildCause = 'idle_long' | 'idle_short' | 'trimmed' | 'other';

export const REBUILD_CAUSES: Record<RebuildCause, string> = {
  idle_long: 'after over an hour idle, or a resume (1-hour cache expired)',
  idle_short: 'after 5–60 minutes idle (5-minute cache expired)',
  trimmed: 'right after the context was compacted or trimmed',
  other: 'with no pause or trim (model, setting or instruction change)',
};

export type BandStats = {
  label: string;
  calls: number;
  cost: number;
  costPerCall: number;
  avgPromptTokens: number;
  cacheReadCost: number;
};

export type RebuildStats = { cause: RebuildCause; calls: number; cost: number; writeCost: number };

export type ContextSession = {
  sessionId: string;
  title: string | null;
  calls: number;
  cost: number;
  peakPromptTokens: number;
  avgPromptTokens: number;
  cacheReadCost: number;
  rebuilds: number;
  rebuildWriteCost: number;
};

export type ContextCostSummary = {
  days: number;
  calls: number;
  total: number;
  parts: CostParts;
  bands: BandStats[];
  // Cache reads of the tokens past LONG_CONTEXT_TOKENS in each call.
  longContextReadCost: number;
  rebuilds: RebuildStats[];
  sessions: ContextSession[];
};

type Row = CostedRow & {
  session_id: string;
  agent_id: string | null;
  estimated_cost_usd: number;
};

const LOOKBACK_MS = 2 * 3_600_000; // calls before the window, to judge the first gap
const SHORT_TTL_MS = 5 * 60_000;
const LONG_TTL_MS = 60 * 60_000;
const TRIM_SHARE = 0.8; // the prompt shrank to under 80% of the previous call's

const sumParts = (p: CostParts): number =>
  p.input + p.output + p.cacheWrite5m + p.cacheWrite1h + p.cacheRead + p.webSearch;

/** Why a call rewrote its context, judged from the call before it in the same thread. */
export function rebuildCause(
  prev: { timestamp: string; promptTokens: number } | null,
  cur: { timestamp: string; promptTokens: number }
): RebuildCause {
  if (!prev) return 'idle_long';
  const gap = Date.parse(cur.timestamp) - Date.parse(prev.timestamp);
  if (gap > LONG_TTL_MS) return 'idle_long';
  if (gap > SHORT_TTL_MS) return 'idle_short';
  if (cur.promptTokens < prev.promptTokens * TRIM_SHARE) return 'trimmed';
  return 'other';
}

export type RebuildCall = {
  sessionId: string;
  agentId: string | null;
  at: string;
  cause: RebuildCause;
  // What the call cost, and what it would have cost had the context it
  // re-wrote been read from a warm cache.
  costUsd: number;
  warmUsd: number;
};

/**
 * Every rebuild (see REBUILD) since `since`, priced against a warm cache.
 * A warm cache could have served what the thread's previous call sent, so
 * only that much of the write counts as re-paid; the rest is new content.
 * When the previous call is past the lookback (a resume), the whole write
 * counts. A thread's first call ever builds its context, so it isn't one.
 */
export function rebuildCalls(
  db: DatabaseType.Database,
  opts: { since: Date; now?: Date; book?: RateBook; hidden?: string[] }
): RebuildCall[] {
  const book = opts.book ?? loadRateBook(db);
  const sinceMs = opts.since.getTime();
  const since = opts.since.toISOString();
  const until = (opts.now ?? new Date()).toISOString();
  const hidden = opts.hidden ?? [];
  const visible = hidden.length > 0 ? eventsVisiblePredicate(hidden, hiddenFeatureKeys(db, hidden)) : '1=1';
  // Only the columns the walk needs: turning a week of 16-column rows into JS
  // objects cost more than everything else here. The rebuilds it finds are
  // read in full afterwards, to price them.
  const rows = db
    .prepare(
      `SELECT id, session_id, agent_id, timestamp, input_tokens, cache_read_tokens, cache_write_tokens
       FROM usage_events
       WHERE source = 'jsonl' AND timestamp >= ? AND timestamp <= ? AND ${visible}
       ORDER BY session_id, COALESCE(agent_id, ''), timestamp`
    )
    .all(new Date(sinceMs - LOOKBACK_MS).toISOString(), until) as WalkRow[];
  const earlier = db.prepare(
    `SELECT 1 FROM usage_events
     WHERE source = 'jsonl' AND session_id = ? AND COALESCE(agent_id, '') = ? AND timestamp < ? LIMIT 1`
  );

  const found: Array<{ row: WalkRow; cause: RebuildCause; repaid: number }> = [];
  let prev: { thread: string; timestamp: string; promptTokens: number } | null = null;
  for (const row of rows) {
    const thread = `${row.session_id}\u0000${row.agent_id ?? ''}`;
    const promptTokens = row.input_tokens + row.cache_read_tokens + row.cache_write_tokens;
    const before = prev?.thread === thread ? prev : null;
    prev = { thread, timestamp: row.timestamp, promptTokens };
    if (row.timestamp < since) continue;
    if (promptTokens < REBUILD.minPromptTokens || row.cache_write_tokens < promptTokens * REBUILD.minWriteShare) continue;
    if (!before && !earlier.get(row.session_id, row.agent_id ?? '', row.timestamp)) continue;
    const servable = before ? Math.min(before.promptTokens, row.cache_read_tokens + row.cache_write_tokens) : promptTokens;
    const repaid = Math.min(row.cache_write_tokens, Math.max(0, servable - row.cache_read_tokens));
    if (repaid <= 0) continue;
    found.push({ row, cause: rebuildCause(before, { timestamp: row.timestamp, promptTokens }), repaid });
  }
  if (found.length === 0) return [];

  const priced = new Map(
    (db
      .prepare(
        `SELECT id, timestamp, model, input_tokens, output_tokens, cache_write_tokens, cache_write_1h_tokens,
                cache_read_tokens, speed, inference_geo, web_search_requests, refusal_category, iterations_json
         FROM usage_events WHERE id IN (SELECT value FROM json_each(?))`
      )
      .all(JSON.stringify(found.map((f) => f.row.id))) as Array<CostedRow & { id: string }>).map((r) => [r.id, r])
  );
  return found.map(({ row, cause, repaid }) => {
    const full = priced.get(row.id)!;
    return {
      sessionId: row.session_id,
      agentId: row.agent_id,
      at: row.timestamp,
      cause,
      costUsd: costOfRow(full, book),
      warmUsd: costOfRow(warmed(full, repaid), book),
    };
  });
}

type WalkRow = {
  id: string;
  session_id: string;
  agent_id: string | null;
  timestamp: string;
  input_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
};

// The row as it would have been had `tokens` of its cache writes been reads,
// taken from each cache lifetime in proportion. With per-attempt iterations,
// the attempt that wrote the most carries the change.
function warmed(row: CostedRow, tokens: number): CostedRow {
  const shift = (read: number, write: number, write1h: number) => {
    const n = Math.min(tokens, write);
    const n1h = write > 0 ? Math.round((n * write1h) / write) : 0;
    return { read: read + n, write: write - n, write1h: write1h - n1h };
  };
  const s = shift(row.cache_read_tokens, row.cache_write_tokens, row.cache_write_1h_tokens);
  let iterations = row.iterations_json;
  if (iterations) {
    const its = JSON.parse(iterations) as UsageIteration[];
    const i = its.reduce((best, it, j) => (it.cacheWriteTokens > its[best]!.cacheWriteTokens ? j : best), 0);
    const it = its[i];
    if (it) {
      const t = shift(it.cacheReadTokens, it.cacheWriteTokens, it.cacheWrite1hTokens ?? 0);
      its[i] = { ...it, cacheReadTokens: t.read, cacheWriteTokens: t.write, cacheWrite1hTokens: t.write1h };
      iterations = JSON.stringify(its);
    }
  }
  return { ...row, cache_read_tokens: s.read, cache_write_tokens: s.write, cache_write_1h_tokens: s.write1h, iterations_json: iterations };
}

/**
 * Claude Code spend over the last `days` days, by how much context each call
 * carried. `hidden` (settings.hiddenProjects patterns) leaves those projects out.
 */
export function contextCostSummary(
  db: DatabaseType.Database,
  opts: { days: number; top: number; now?: Date; book?: RateBook; hidden?: string[] }
): ContextCostSummary {
  const now = opts.now ?? new Date();
  const sinceMs = now.getTime() - opts.days * 86_400_000;
  const since = new Date(sinceMs).toISOString();
  const book = opts.book ?? loadRateBook(db);
  const hidden = opts.hidden ?? [];
  const visible = hidden.length > 0 ? eventsVisiblePredicate(hidden, hiddenFeatureKeys(db, hidden)) : '1=1';
  const rows = db
    .prepare(
      `SELECT session_id, agent_id, timestamp, model, input_tokens, output_tokens, cache_write_tokens,
              cache_write_1h_tokens, cache_read_tokens, speed, inference_geo, web_search_requests,
              refusal_category, iterations_json, estimated_cost_usd
       FROM usage_events
       WHERE source = 'jsonl' AND timestamp >= ? AND ${visible}
       ORDER BY session_id, COALESCE(agent_id, ''), timestamp`
    )
    .all(new Date(sinceMs - LOOKBACK_MS).toISOString()) as Row[];

  const parts: CostParts = { input: 0, output: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, webSearch: 0 };
  const bands = CONTEXT_BANDS.map((b) => ({ label: b.label, calls: 0, cost: 0, promptTokens: 0, cacheReadCost: 0 }));
  const rebuilds = new Map<RebuildCause, RebuildStats>();
  const sessions = new Map<string, ContextSession & { promptTokens: number }>();
  let calls = 0;
  let total = 0;
  let longContextReadCost = 0;
  let prev: { thread: string; timestamp: string; promptTokens: number } | null = null;

  for (const row of rows) {
    const thread = `${row.session_id}\u0000${row.agent_id ?? ''}`;
    const promptTokens = row.input_tokens + row.cache_read_tokens + row.cache_write_tokens;
    const before = prev?.thread === thread ? prev : null;
    prev = { thread, timestamp: row.timestamp, promptTokens };
    if (row.timestamp < since) continue;

    const p = costPartsOfRow(row, book);
    const cost = sumParts(p);
    calls++;
    total += cost;
    for (const k of Object.keys(parts) as Array<keyof CostParts>) parts[k] += p[k];

    const band = bands[CONTEXT_BANDS.findIndex((b) => promptTokens < b.below)]!;
    band.calls++;
    band.cost += cost;
    band.promptTokens += promptTokens;
    band.cacheReadCost += p.cacheRead;
    if (row.cache_read_tokens > LONG_CONTEXT_TOKENS) {
      longContextReadCost += p.cacheRead * ((row.cache_read_tokens - LONG_CONTEXT_TOKENS) / row.cache_read_tokens);
    }

    let s = sessions.get(row.session_id);
    if (!s) {
      s = { sessionId: row.session_id, title: null, calls: 0, cost: 0, peakPromptTokens: 0, avgPromptTokens: 0,
        cacheReadCost: 0, rebuilds: 0, rebuildWriteCost: 0, promptTokens: 0 };
      sessions.set(row.session_id, s);
    }
    s.calls++;
    s.cost += cost;
    s.promptTokens += promptTokens;
    s.peakPromptTokens = Math.max(s.peakPromptTokens, promptTokens);
    s.cacheReadCost += p.cacheRead;

    if (promptTokens >= REBUILD.minPromptTokens && row.cache_write_tokens >= promptTokens * REBUILD.minWriteShare) {
      const cause = rebuildCause(before, { timestamp: row.timestamp, promptTokens });
      const r = rebuilds.get(cause) ?? { cause, calls: 0, cost: 0, writeCost: 0 };
      r.calls++;
      r.cost += cost;
      r.writeCost += p.cacheWrite5m + p.cacheWrite1h;
      rebuilds.set(cause, r);
      s.rebuilds++;
      s.rebuildWriteCost += p.cacheWrite5m + p.cacheWrite1h;
    }
  }

  const titles = db.prepare('SELECT title FROM sessions WHERE session_id = ?');
  // Ranked by what context cost them: reading it, plus re-writing it.
  const top = [...sessions.values()]
    .sort((a, b) => b.cacheReadCost + b.rebuildWriteCost - (a.cacheReadCost + a.rebuildWriteCost))
    .slice(0, opts.top)
    .map(({ promptTokens, ...s }) => ({
      ...s,
      avgPromptTokens: s.calls > 0 ? promptTokens / s.calls : 0,
      title: (titles.get(s.sessionId) as { title: string | null } | undefined)?.title ?? null,
    }));

  return {
    days: opts.days,
    calls,
    total,
    parts,
    bands: bands.map((b) => ({
      label: b.label,
      calls: b.calls,
      cost: b.cost,
      costPerCall: b.calls > 0 ? b.cost / b.calls : 0,
      avgPromptTokens: b.calls > 0 ? b.promptTokens / b.calls : 0,
      cacheReadCost: b.cacheReadCost,
    })),
    longContextReadCost,
    rebuilds: (Object.keys(REBUILD_CAUSES) as RebuildCause[]).map(
      (cause) => rebuilds.get(cause) ?? { cause, calls: 0, cost: 0, writeCost: 0 }
    ),
    sessions: top,
  };
}
