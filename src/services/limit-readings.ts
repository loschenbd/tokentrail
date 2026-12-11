import type DatabaseType from 'better-sqlite3';
import type { ClaudeLimits, LimitWindow, ProductShare, UsageCredits } from './claude-limits.js';

// Readings of the Claude subscription windows, kept so the weekly forecast
// can measure the pace. A window gets a row when its percentage or reset
// changes, and at least hourly otherwise.
//
// Windows: 'session', 'weekly', 'model:<name>', and 'share:<product>' (that
// product's share of the week's usage, carrying the weekly reset). The plan
// and usage credits aren't a time series; the latest are kept in app_meta.

export type LimitReading = { window: string; fetchedAt: string; pct: number; resetsAt: string | null };

const KEEP_HOURLY_MS = 60 * 60_000;
const KEEP_DAYS = 60;

function windowsOf(l: ClaudeLimits): Array<[string, LimitWindow]> {
  const out: Array<[string, LimitWindow]> = [];
  if (l.session) out.push(['session', l.session]);
  if (l.weekly) out.push(['weekly', l.weekly]);
  for (const m of l.models) out.push([`model:${m.label}`, m]);
  if (l.weekly) {
    for (const s of l.breakdown ?? []) {
      out.push([`share:${s.key}`, { label: s.label, pct: s.pct, resetsAt: l.weekly.resetsAt, severity: null }]);
    }
  }
  return out;
}

export const SHARE_PREFIX = 'share:';

/** A weekly window's reset rounded to the hour: resets_at wobbles by seconds between readings. */
export function weekKey(resetsAt: string): string {
  return new Date(Math.round(Date.parse(resetsAt) / 3_600_000) * 3_600_000).toISOString();
}

const UPSERT_WEEK = `
  INSERT INTO limit_weeks (week_key, resets_at, pct, claude_code_share, updated_at)
  VALUES (@key, @resetsAt, @pct, @share, @at)
  ON CONFLICT(week_key) DO UPDATE SET
    resets_at = excluded.resets_at,
    pct = MAX(limit_weeks.pct, excluded.pct),
    claude_code_share = CASE WHEN excluded.updated_at >= limit_weeks.updated_at
                             THEN COALESCE(excluded.claude_code_share, limit_weeks.claude_code_share)
                             ELSE COALESCE(limit_weeks.claude_code_share, excluded.claude_code_share) END,
    updated_at = MAX(limit_weeks.updated_at, excluded.updated_at)`;

/**
 * Fills limit_weeks from the readings still on hand. Idempotent; runs with
 * the migrations so weeks recorded before limit_weeks existed survive the
 * readings' 60-day cleanup.
 */
export function backfillLimitWeeks(db: DatabaseType.Database): void {
  const weekly = db
    .prepare(`SELECT fetched_at AS fetchedAt, pct, resets_at AS resetsAt FROM limit_readings
              WHERE window = 'weekly' AND resets_at IS NOT NULL ORDER BY fetched_at`)
    .all() as Array<{ fetchedAt: string; pct: number; resetsAt: string }>;
  if (weekly.length === 0) return;
  const shares = new Map<string, { at: string; pct: number }>();
  for (const r of db
    .prepare(`SELECT fetched_at AS fetchedAt, pct, resets_at AS resetsAt FROM limit_readings
              WHERE window = 'share:claude_code' AND resets_at IS NOT NULL ORDER BY fetched_at`)
    .all() as Array<{ fetchedAt: string; pct: number; resetsAt: string }>) {
    shares.set(weekKey(r.resetsAt), { at: r.fetchedAt, pct: r.pct });
  }
  const upsert = db.prepare(UPSERT_WEEK);
  db.transaction(() => {
    for (const r of weekly) {
      const key = weekKey(r.resetsAt);
      upsert.run({ key, resetsAt: r.resetsAt, pct: r.pct, share: shares.get(key)?.pct ?? null, at: r.fetchedAt });
    }
  })();
}
const EXTRAS_KEY = 'claude_limits_extras';

/** What the latest fresh reading said besides the windows. */
export type LimitExtras = {
  fetchedAt: string;
  plan: string | null;
  credits: UsageCredits | null;
  breakdown: ProductShare[] | null;
};

type WindowReading = { pct: number; resetsAt: string | null };

// Inserts the windows that changed (or went an hour unrecorded), keeps the
// week's peak in limit_weeks, and prunes old readings. Caller holds the
// transaction.
function storeWindows(
  db: DatabaseType.Database,
  windows: Array<[string, WindowReading]>,
  fetchedAt: string,
  week: { pct: number; resetsAt: string; claudeCodeShare: number | null } | null,
): void {
  const last = db.prepare(
    `SELECT fetched_at AS fetchedAt, pct, resets_at AS resetsAt FROM limit_readings
     WHERE window = ? ORDER BY fetched_at DESC LIMIT 1`
  );
  const insert = db.prepare(
    `INSERT OR IGNORE INTO limit_readings (window, fetched_at, pct, resets_at) VALUES (?, ?, ?, ?)`
  );
  const at = Date.parse(fetchedAt);
  for (const [window, w] of windows) {
    const prev = last.get(window) as { fetchedAt: string; pct: number; resetsAt: string | null } | undefined;
    // Never write behind a newer reading: the two sources can arrive out of order.
    if (prev && Date.parse(prev.fetchedAt) >= at) continue;
    const changed = !prev || prev.pct !== w.pct || prev.resetsAt !== w.resetsAt;
    if (changed || at - Date.parse(prev.fetchedAt) >= KEEP_HOURLY_MS) {
      insert.run(window, fetchedAt, w.pct, w.resetsAt);
    }
  }
  if (week) {
    db.prepare(UPSERT_WEEK).run({
      key: weekKey(week.resetsAt), resetsAt: week.resetsAt, pct: week.pct, share: week.claudeCodeShare, at: fetchedAt,
    });
  }
  db.prepare(`DELETE FROM limit_readings WHERE fetched_at < ?`).run(
    new Date(at - KEEP_DAYS * 86_400_000).toISOString()
  );
}

/** Stores a fresh reading. Never throws: the readings only feed the forecast. */
export function recordLimitReadings(db: DatabaseType.Database, l: ClaudeLimits): void {
  if (l.stale || !l.fetchedAt) return;
  try {
    db.transaction(() => {
      storeWindows(db, windowsOf(l), l.fetchedAt!, l.weekly?.resetsAt
        ? { pct: l.weekly.pct, resetsAt: l.weekly.resetsAt, claudeCodeShare: l.breakdown?.find((s) => s.key === 'claude_code')?.pct ?? null }
        : null);
      const extras: LimitExtras = { fetchedAt: l.fetchedAt!, plan: l.plan, credits: l.credits ?? null, breakdown: l.breakdown ?? null };
      db.prepare(
        `INSERT INTO app_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      ).run(EXTRAS_KEY, JSON.stringify(extras));
    })();
  } catch {
    // A locked or older database: the forecast falls back to the week's pace.
  }
}

/**
 * Stores the 5-hour and weekly windows Claude Code hands its statusline.
 * Only those two: the plan, credits, product shares and model caps still
 * come from the usage endpoint. Never throws.
 */
export function recordWindowReadings(
  db: DatabaseType.Database,
  r: { session: WindowReading | null; weekly: WindowReading | null },
  fetchedAt: string,
): void {
  const windows: Array<[string, WindowReading]> = [];
  if (r.session) windows.push(['session', r.session]);
  if (r.weekly) windows.push(['weekly', r.weekly]);
  if (windows.length === 0) return;
  try {
    db.transaction(() => {
      storeWindows(db, windows, fetchedAt, r.weekly?.resetsAt
        ? { pct: r.weekly.pct, resetsAt: r.weekly.resetsAt, claudeCodeShare: null }
        : null);
    })();
  } catch {
    // As above.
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

/** The plan, usage credits and product shares from the latest fresh reading. */
export function latestExtras(db: DatabaseType.Database): LimitExtras | null {
  try {
    const row = db.prepare(`SELECT value FROM app_meta WHERE key = ?`).get(EXTRAS_KEY) as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as LimitExtras) : null;
  } catch {
    return null;
  }
}
