import type DatabaseType from 'better-sqlite3';
import type { CostParts } from '../lib/cost.js';
import type { RateBook } from '../lib/rate-book.js';
import { loadRateBook } from '../db/model-rates.js';
import { costPartsOfRow, type CostedRow } from '../db/reprice.js';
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
