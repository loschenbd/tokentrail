import type DatabaseType from 'better-sqlite3';
import { loadRateBook } from '../db/model-rates.js';
import { canonicalModelId, type RateBook } from './rate-book.js';
import { canonicalOpenAiId, openAiRates } from './openai-rates.js';
import { readGithubHealth, readNotionSync, readPrLookup } from './enrichment-state.js';
import { upgradeReadings } from './upgrade-check.js';
import { packageVersion } from './version.js';
import type { LedgerReadings, UnpricedModel } from '../dashboard/lib/trail-health.js';

// The part of trail health the ledger holds: what the last PR lookup and
// Notion sync recorded, and which models are priced by a guess. Read by the
// daemon for the header dot and the status file, and by `tokentrail doctor`
// when no daemon is writing one.

const WINDOW_MS = 30 * 24 * 60 * 60_000;

/**
 * Claude Code and Codex models used in the last 30 days that have no rate of their
 * own today, so their calls borrow the nearest model's: most calls first.
 * Not Cursor's or Copilot's: they report their cost.
 */
export function unpricedModels(db: DatabaseType.Database, now: number, book: RateBook = loadRateBook(db)): UnpricedModel[] {
  const rows = db
    .prepare(
      `SELECT model, source, COUNT(*) AS calls FROM usage_events
        WHERE source IN ('jsonl', 'codex') AND timestamp >= ?
        GROUP BY model, source`
    )
    .all(new Date(now - WINDOW_MS).toISOString()) as Array<{ model: string; source: string; calls: number }>;
  const openai = openAiRates(null);
  const byModel = new Map<string, UnpricedModel>();
  for (const r of rows) {
    const codex = r.source === 'codex';
    const resolved = (codex ? openai : book).resolve(r.model, null);
    if (resolved.match !== 'family' && resolved.match !== 'unknown') continue;
    const model = codex ? canonicalOpenAiId(r.model) : canonicalModelId(r.model);
    const seen = byModel.get(model);
    if (seen) seen.calls += r.calls;
    else byModel.set(model, { model, calls: r.calls, pricedAs: resolved.pricedAs, ...(codex ? { openai: true } : {}) });
  }
  return [...byModel.values()].sort((a, b) => b.calls - a.calls || a.model.localeCompare(b.model));
}

export function ledgerReadings(db: DatabaseType.Database, now: number): LedgerReadings {
  return {
    prLookup: readPrLookup(db),
    github: readGithubHealth(db),
    notion: readNotionSync(db),
    unpriced: unpricedModels(db, now),
    upgrade: upgradeReadings(db, packageVersion()),
  };
}
