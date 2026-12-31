import type Database from 'better-sqlite3';
import { estimateCostParts, estimateCostUsd, type CostInputs, type CostParts, type UsageIteration } from '../lib/cost.js';
import type { RateBook } from '../lib/rate-book.js';
import { openAiFingerprint, openAiRates } from '../lib/openai-rates.js';
import { loadRateBook } from './model-rates.js';

const FINGERPRINT_KEY = 'rate_card_fingerprint';
// Set whenever repricing moved a stored cost, and whenever a rollup run
// finishes. The dashboard's freshen loop rebuilds rollups when the first is
// newer, which no new-events check would notice. Both are full ISO times.
export const COSTS_CHANGED_KEY = 'costs_changed_at';
export const ROLLUP_BUILT_KEY = 'rollup_built_at';

type PricedRow = {
  id: string;
  timestamp: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_write_tokens: number;
  cache_write_1h_tokens: number;
  cache_read_tokens: number;
  speed: string | null;
  inference_geo: string | null;
  web_search_requests: number;
  refusal_category: string | null;
  iterations_json: string | null;
  estimated_cost_usd: number;
};

// `source` matters for Codex rows alone, which price at OpenAI's rates; a
// read that can return them must select it.
export type CostedRow = Omit<PricedRow, 'id' | 'estimated_cost_usd'> & { source?: string };

export function costOfRow(row: CostedRow, book: RateBook): number {
  return estimateCostUsd(costInputsOfRow(row), row.source === 'codex' ? openAiRates(row.speed) : book);
}

/** costOfRow split into what each kind of token cost. */
export function costPartsOfRow(row: CostedRow, book: RateBook): CostParts {
  return estimateCostParts(costInputsOfRow(row), row.source === 'codex' ? openAiRates(row.speed) : book);
}

function costInputsOfRow(row: CostedRow): CostInputs {
  return {
      model: row.model,
      timestamp: row.timestamp,
      inputTokens: row.input_tokens,
      outputTokens: row.output_tokens,
      cacheWriteTokens: row.cache_write_tokens,
      cacheWrite1hTokens: row.cache_write_1h_tokens,
      cacheReadTokens: row.cache_read_tokens,
      // A Codex row's service tier is in its rates already (openAiRates).
      speed: row.source === 'codex' ? null : row.speed,
      inferenceGeo: row.inference_geo,
      webSearchRequests: row.web_search_requests,
      refusalCategory: row.refusal_category,
      iterations: row.iterations_json ? (JSON.parse(row.iterations_json) as UsageIteration[]) : null,
  };
}

const SELECT_COLUMNS = `SELECT id, timestamp, model, input_tokens, output_tokens, cache_write_tokens,
            cache_write_1h_tokens, cache_read_tokens, speed, inference_geo,
            web_search_requests, refusal_category, iterations_json, estimated_cost_usd
     FROM usage_events`;
const SELECT_PRICED = `${SELECT_COLUMNS} WHERE source = 'jsonl'`;
// Highest rowid a reprice has covered at the current fingerprint. Rows above
// it were inserted since, possibly by another tokentrail version sharing the
// database (the old daemon during a brew upgrade) at another rate card.
const WATERMARK_KEY = 'reprice_rowid_watermark';

function setMeta(db: Database.Database, key: string, value: string): void {
  db.prepare(
    `INSERT INTO app_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).run(key, value);
}

export function markCostsChanged(db: Database.Database): void {
  setMeta(db, COSTS_CHANGED_KEY, new Date().toISOString());
}

/**
 * Reprices one stored event by id; true when its cost changed. Prepared
 * once, for callers that reprice rows inside their own transaction.
 */
export function rowRepricer(db: Database.Database, book: RateBook): (id: string) => boolean {
  const select = db.prepare(`${SELECT_PRICED} AND id = ?`);
  const update = db.prepare('UPDATE usage_events SET estimated_cost_usd = ? WHERE id = ?');
  return (id) => {
    const row = select.get(id) as PricedRow | undefined;
    if (!row) return false;
    const cost = costOfRow(row, book);
    if (cost === row.estimated_cost_usd) return false;
    update.run(cost, id);
    return true;
  };
}

/**
 * Recompute estimated_cost_usd for stored Claude Code (source = 'jsonl')
 * events from their token columns and the current rate book. Ingest prices
 * an event once, when it is inserted, so without this a rate change would
 * only reach new events.
 *
 * Reprices every row when the book's fingerprint differs from the one
 * recorded in app_meta (or with `force`); otherwise only rows inserted
 * since the last run. `ids` limits it to those events. Copilot rows keep
 * their own costs. Returns how many rows changed.
 */
export function repriceUsageEvents(
  db: Database.Database,
  opts: { force?: boolean; ids?: readonly string[]; book?: RateBook } = {}
): number {
  const book = opts.book ?? loadRateBook(db);
  const fingerprint = book.fingerprint();
  const meta = db.prepare('SELECT value FROM app_meta WHERE key = ?');
  const update = db.prepare('UPDATE usage_events SET estimated_cost_usd = ? WHERE id = ?');

  let changed = 0;
  const reprice = (row: PricedRow): void => {
    const cost = costOfRow(row, book);
    if (cost === row.estimated_cost_usd) return;
    update.run(cost, row.id);
    changed++;
  };

  db.transaction(() => {
    if (opts.ids) {
      const repriceRow = rowRepricer(db, book);
      for (const id of opts.ids) if (repriceRow(id)) changed++;
    } else {
      const maxRowid = (db.prepare('SELECT COALESCE(MAX(rowid), 0) AS n FROM usage_events').get() as { n: number }).n;
      const same = !opts.force && (meta.get(FINGERPRINT_KEY) as { value: string } | undefined)?.value === fingerprint;
      const from = same ? Number((meta.get(WATERMARK_KEY) as { value: string } | undefined)?.value ?? 0) : 0;
      if (same && from >= maxRowid) return;
      // .all(), not .iterate(): better-sqlite3 refuses writes on a
      // connection while one of its read cursors is open.
      for (const row of db.prepare(`${SELECT_PRICED} AND rowid > ?`).all(from) as PricedRow[]) reprice(row);
      setMeta(db, FINGERPRINT_KEY, fingerprint);
      setMeta(db, WATERMARK_KEY, String(maxRowid));
    }
    if (changed > 0) markCostsChanged(db);
  })();
  return changed;
}

const OPENAI_FINGERPRINT_KEY = 'openai_rate_fingerprint';

/**
 * The same for Codex rows, at OpenAI's rates. Its own fingerprint, so an
 * OpenAI price change doesn't reprice every Claude row, and an older version
 * sharing the database doesn't see a changed one and reprice in turn.
 */
export function repriceCodexEvents(db: Database.Database): number {
  const fingerprint = openAiFingerprint();
  const known = db.prepare('SELECT value FROM app_meta WHERE key = ?').get(OPENAI_FINGERPRINT_KEY) as { value: string } | undefined;
  if (known?.value === fingerprint) return 0;
  const book = loadRateBook(db);
  const update = db.prepare('UPDATE usage_events SET estimated_cost_usd = ? WHERE id = ?');
  let changed = 0;
  db.transaction(() => {
    const rows = db.prepare(`${SELECT_COLUMNS} WHERE source = 'codex'`).all() as PricedRow[];
    for (const row of rows) {
      const cost = costOfRow({ ...row, source: 'codex' }, book);
      if (cost === row.estimated_cost_usd) continue;
      update.run(cost, row.id);
      changed++;
    }
    setMeta(db, OPENAI_FINGERPRINT_KEY, fingerprint);
    if (changed > 0) markCostsChanged(db);
  })();
  return changed;
}
