import type DatabaseType from 'better-sqlite3';

// Cursor's dollars, which don't come as calls: cursor.com reports them per
// event, and the ledger keeps them by quarter hour (cursor_slot_cost). A day
// last read before those rows existed has only its cursor_daily_cost row.

const SLOT_MS = 15 * 60_000;

/** Each quarter hour with spend in [start, end), and the moment it was over. */
export function cursorSlots(db: DatabaseType.Database, start: string, end: string): Array<{ endMs: number; usd: number }> {
  return (db.prepare(`SELECT at, usd FROM cursor_slot_cost WHERE at >= ? AND at < ? AND usd > 0 ORDER BY at`).all(start, end) as Array<{ at: string; usd: number }>)
    .map((r) => ({ endMs: Date.parse(r.at) + SLOT_MS, usd: r.usd }));
}

/** The first day (as a timestamp) Cursor spend is known by the hour, or null. */
export function firstCursorSlot(db: DatabaseType.Database): string | null {
  return (db.prepare(`SELECT MIN(at) AS at FROM cursor_slot_cost WHERE usd > 0`).get() as { at: string | null }).at;
}

/** Cursor's dollars in [start, end): the quarter hours, plus any day that has only its daily row. */
export function cursorUsd(db: DatabaseType.Database, start: Date, end: Date): number {
  const slots = (db.prepare(`SELECT COALESCE(SUM(usd), 0) AS u FROM cursor_slot_cost WHERE at >= ? AND at < ?`)
    .get(start.toISOString(), end.toISOString()) as { u: number }).u;
  // Daily rows are UTC days, read as local ones like the budget reads them.
  const day = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const days = (db.prepare(
    `SELECT COALESCE(SUM(usd), 0) AS u FROM cursor_daily_cost c
      WHERE date >= ? AND date <= ?
        AND NOT EXISTS (SELECT 1 FROM cursor_slot_cost s WHERE s.at >= c.date AND s.at < c.date || 'U')`,
  ).get(day(start), day(new Date(end.getTime() - 1))) as { u: number }).u;
  return slots + days;
}

/** Cursor's dollars on each local day in [from, to), YYYY-MM-DD: by its quarter hours where it has them. */
export function cursorByDay(db: DatabaseType.Database, from: string, to: string): Array<{ d: string; u: number }> {
  return db.prepare(
    `SELECT d, SUM(u) AS u FROM (
       SELECT date(at, 'localtime') AS d, usd AS u FROM cursor_slot_cost
       UNION ALL
       SELECT date AS d, usd AS u FROM cursor_daily_cost c
        WHERE NOT EXISTS (SELECT 1 FROM cursor_slot_cost s WHERE s.at >= c.date AND s.at < c.date || 'U')
     ) WHERE d >= ? AND d < ? GROUP BY d`,
  ).all(from, to) as Array<{ d: string; u: number }>;
}
