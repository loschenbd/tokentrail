import type DatabaseType from 'better-sqlite3';
import { getDb } from '../db/db.js';
import { hiddenFeatureKeys, shownAnomalyPredicate } from '../dashboard/lib/hidden-projects.js';
import {
  envelope,
  openDbFor,
  patternsFor,
  printCsv,
  printJson,
  round4,
  toCsv,
  type OutputFormat,
  printHiddenNote,
} from '../lib/output-format.js';

export function dismissAnomaly(id: number): void {
  const db = getDb();
  const result = db
    .prepare(`UPDATE anomalies SET dismissed_at = datetime('now') WHERE id = ? AND dismissed_at IS NULL`)
    .run(id);
  if (result.changes === 0) {
    console.error(`No active anomaly with id ${id}.`);
    process.exitCode = 1;
    return;
  }
  console.log(`Dismissed anomaly ${id}.`);
}

export function restoreAnomaly(id: number): void {
  const db = getDb();
  const result = db
    .prepare(`UPDATE anomalies SET dismissed_at = NULL WHERE id = ? AND dismissed_at IS NOT NULL`)
    .run(id);
  if (result.changes === 0) {
    console.error(`No dismissed anomaly with id ${id}.`);
    process.exitCode = 1;
    return;
  }
  console.log(`Restored anomaly ${id}.`);
}

export type AnomalyRow = {
  id: number;
  kind: string;
  date: string;
  featureKey: string | null;
  sessionId: string | null;
  amount: number;
  baseline: number;
  multiplier: number;
  reason: string;
};

/** Active (undismissed) anomalies, newest first; `hidden` drops hidden projects' rows. */
export function buildAnomalyList(db: DatabaseType.Database, hidden: string[] = []): AnomalyRow[] {
  const where = shownAnomalyPredicate(hidden.length > 0 ? hiddenFeatureKeys(db, hidden) : []);
  return db
    .prepare(`
      SELECT id, kind, date, feature_key AS featureKey, session_id AS sessionId,
             amount, baseline, multiplier, reason
      FROM anomalies
      WHERE ${where}
      ORDER BY date DESC, multiplier DESC
    `)
    .all() as AnomalyRow[];
}

export function listAnomalies(format: OutputFormat = 'text'): void {
  const db = openDbFor(format);
  const hidden = patternsFor(format);
  const rows = buildAnomalyList(db, hidden);
  // An infinite multiplier (a feature new this period) has no JSON number.
  const mult = (m: number): number | null => (Number.isFinite(m) ? Math.round(m * 100) / 100 : null);

  if (format === 'json') {
    printJson(
      envelope(
        'anomalies',
        {
          command: 'anomaly list',
          anomalies: rows.map((r) => ({
            ...r,
            amount: round4(r.amount),
            baseline: round4(r.baseline),
            multiplier: mult(r.multiplier),
          })),
        },
        { hiddenPatterns: hidden.length }
      )
    );
    return;
  }
  if (format === 'csv') {
    printCsv(
      toCsv(
        '# tokentrail anomaly list · active anomalies · amounts are estimated',
        [
          { header: 'id', value: (r: AnomalyRow) => r.id },
          { header: 'kind', value: (r) => r.kind },
          { header: 'date', value: (r) => r.date },
          { header: 'feature_key', value: (r) => r.featureKey },
          { header: 'session_id', value: (r) => r.sessionId },
          { header: 'amount_usd', value: (r) => round4(r.amount) },
          { header: 'baseline_usd', value: (r) => round4(r.baseline) },
          { header: 'multiplier', value: (r) => mult(r.multiplier) },
          { header: 'reason', value: (r) => r.reason },
        ],
        rows
      )
    );
    return;
  }
  if (rows.length === 0) console.log('No active anomalies.');
  for (const r of rows) {
    console.log(`#${r.id}  [${r.kind}]  ${r.date}  ${r.reason}`);
  }
  printHiddenNote(hidden.length);
}
