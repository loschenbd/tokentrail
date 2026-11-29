import type Database from 'better-sqlite3';
import { BUNDLED_RATES, type RateEntry, type RateSource } from '../../config/pricing.js';
import { RateBook } from '../lib/rate-book.js';

type Row = {
  model: string;
  prompt_over: number;
  effective_from: string;
  source: RateSource;
  label: string;
  input: number;
  output: number;
  cache_write_5m: number;
  cache_write_1h: number;
  cache_read: number;
  fast_input: number | null;
  fast_output: number | null;
};

export function storedRates(db: Database.Database): RateEntry[] {
  const rows = db.prepare('SELECT * FROM model_rates').all() as Row[];
  return rows.map((r) => ({
    model: r.model,
    promptOver: r.prompt_over,
    effectiveFrom: r.effective_from === '' ? null : r.effective_from,
    source: r.source,
    label: r.label,
    input: r.input,
    output: r.output,
    cacheWrite5m: r.cache_write_5m,
    cacheWrite1h: r.cache_write_1h,
    cacheRead: r.cache_read,
    fastInput: r.fast_input,
    fastOutput: r.fast_output,
  }));
}

/** Bundled rates plus everything stored in model_rates. */
export function loadRateBook(db: Database.Database): RateBook {
  return new RateBook([...BUNDLED_RATES, ...storedRates(db)]);
}

/** Insert or replace one stored rate (same model, tier, date and source). */
export function saveRate(db: Database.Database, e: RateEntry): void {
  if (e.source === 'bundled') throw new Error('bundled rates live in config/pricing.ts');
  db.prepare(
    `INSERT INTO model_rates (model, prompt_over, effective_from, source, label, input, output,
       cache_write_5m, cache_write_1h, cache_read, fast_input, fast_output, recorded_at)
     VALUES (@model, @prompt_over, @effective_from, @source, @label, @input, @output,
       @cache_write_5m, @cache_write_1h, @cache_read, @fast_input, @fast_output, datetime('now'))
     ON CONFLICT(model, prompt_over, effective_from, source) DO UPDATE SET
       label = excluded.label, input = excluded.input, output = excluded.output,
       cache_write_5m = excluded.cache_write_5m, cache_write_1h = excluded.cache_write_1h,
       cache_read = excluded.cache_read, fast_input = excluded.fast_input,
       fast_output = excluded.fast_output, recorded_at = excluded.recorded_at`
  ).run({
    model: e.model,
    prompt_over: e.promptOver,
    effective_from: e.effectiveFrom ?? '',
    source: e.source,
    label: e.label,
    input: e.input,
    output: e.output,
    cache_write_5m: e.cacheWrite5m,
    cache_write_1h: e.cacheWrite1h,
    cache_read: e.cacheRead,
    fast_input: e.fastInput,
    fast_output: e.fastOutput,
  });
}
