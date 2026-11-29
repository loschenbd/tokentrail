import type DatabaseType from 'better-sqlite3';
import type { ClaudeLimits, LimitWindow } from './claude-limits.js';

// Readings of the Claude subscription windows, kept so the weekly forecast
// can measure the pace. A window gets a row when its percentage or reset
// changes, and at least hourly otherwise.

export type LimitReading = { window: string; fetchedAt: string; pct: number; resetsAt: string | null };

const KEEP_HOURLY_MS = 60 * 60_000;
const KEEP_DAYS = 60;

function windowsOf(l: ClaudeLimits): Array<[string, LimitWindow]> {
  const out: Array<[string, LimitWindow]> = [];
  if (l.session) out.push(['session', l.session]);
  if (l.weekly) out.push(['weekly', l.weekly]);
  for (const m of l.models) out.push([`model:${m.label}`, m]);
  return out;
}

/** Stores a fresh reading. Never throws: the readings only feed the forecast. */
export function recordLimitReadings(db: DatabaseType.Database, l: ClaudeLimits): void {
  if (l.stale || !l.fetchedAt) return;
  try {
    const last = db.prepare(
      `SELECT fetched_at AS fetchedAt, pct, resets_at AS resetsAt FROM limit_readings
       WHERE window = ? ORDER BY fetched_at DESC LIMIT 1`
    );
    const insert = db.prepare(
      `INSERT OR IGNORE INTO limit_readings (window, fetched_at, pct, resets_at) VALUES (?, ?, ?, ?)`
    );
    const at = Date.parse(l.fetchedAt);
    db.transaction(() => {
      for (const [window, w] of windowsOf(l)) {
        const prev = last.get(window) as { fetchedAt: string; pct: number; resetsAt: string | null } | undefined;
        const changed = !prev || prev.pct !== w.pct || prev.resetsAt !== w.resetsAt;
        if (changed || at - Date.parse(prev.fetchedAt) >= KEEP_HOURLY_MS) {
          insert.run(window, l.fetchedAt, w.pct, w.resetsAt);
        }
      }
      db.prepare(`DELETE FROM limit_readings WHERE fetched_at < ?`).run(
        new Date(at - KEEP_DAYS * 86_400_000).toISOString()
      );
    })();
  } catch {
    // A locked or older database: the forecast falls back to the week's pace.
  }
}

/** A window's readings since `sinceIso`, oldest first. */
export function readingsSince(db: DatabaseType.Database, window: string, sinceIso: string): LimitReading[] {
  return db
    .prepare(
      `SELECT window, fetched_at AS fetchedAt, pct, resets_at AS resetsAt FROM limit_readings
       WHERE window = ? AND fetched_at >= ? ORDER BY fetched_at`
    )
    .all(window, sinceIso) as LimitReading[];
}

/** The newest reading of every window, for when the daemon isn't asked directly. */
export function latestReadings(db: DatabaseType.Database): LimitReading[] {
  return db
    .prepare(
      `SELECT r.window, r.fetched_at AS fetchedAt, r.pct, r.resets_at AS resetsAt FROM limit_readings r
       JOIN (SELECT window, MAX(fetched_at) AS at FROM limit_readings GROUP BY window) m
         ON m.window = r.window AND m.at = r.fetched_at
       ORDER BY r.window`
    )
    .all() as LimitReading[];
}
