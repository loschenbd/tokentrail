import type DatabaseType from 'better-sqlite3';
import { REBUILD, rebuildCause } from '../../services/context-costs.js';
import { eventsVisiblePredicate, hiddenFeatureKeys, repoVisiblePredicate } from '../lib/hidden-projects.js';
import type { TrailMerge, TrailRebuildMark } from '../client/payload-types.js';
import { localDay } from '../../lib/local-day.js';

export type { TrailMerge, TrailRebuildMark };

// Today's trail: the running total of today's estimated spend, read from the
// calls themselves, against the band a usual same weekday falls in (the
// middle half of the last eight), with a projection to midnight and the
// day's waypoints: PRs merged and caches rebuilt.
//
// Hours are local, as fractions since midnight (14.5 is 14:30). The band and
// the projection are null until the ledger holds BAND_MIN_DAYS of the same
// weekday, so a new install never shows a "usual" built from one day.

const HOUR_MS = 3_600_000;
export const BAND_WEEKS = 8;
export const BAND_MIN_DAYS = 3;
/** The running total is drawn from one point per this many hours. */
const LINE_STEP_H = 5 / 60;

export type DayTrail = {
  date: string;          // YYYY-MM-DD, local
  weekday: string;       // "Thursday"
  nowH: number;
  totalUsd: number;
  /** [hour, running total], from midnight to now. */
  line: Array<[number, number]>;
  /** Running totals at each hour 0..24 (25 values) across the band's days. */
  band: { days: number; p25: number[]; median: number[]; p75: number[] } | null;
  usualByNow: { low: number; high: number } | null;
  /** Today so far plus what a usual same weekday adds from now to midnight. */
  projection: { usd: number; low: number; high: number } | null;
  merges: TrailMerge[];
  rebuilds: TrailRebuildMark[];
};

type EventRow = {
  ts: string;
  usd: number;
  sessionId: string;
  thread: string;
  promptTokens: number;
  writeTokens: number;
};

export function buildDayTrail(
  db: DatabaseType.Database,
  // marks false: no merges or rebuilds, for the menu bar's poll, which draws
  // neither. The rebuild check reads each of today's sessions' history.
  opts: { now?: Date; hidden?: string[]; marks?: boolean } = {},
): DayTrail {
  const now = opts.now ?? new Date();
  const hidden = opts.hidden ?? [];
  const hiddenKeys = hiddenFeatureKeys(db, hidden);
  const visible = eventsVisiblePredicate(hidden, hiddenKeys);
  const dayStart = localMidnight(now, 0);
  const dayEnd = localMidnight(now, 1);
  const startIso = dayStart.toISOString();
  const endIso = dayEnd.toISOString();
  const nowH = (now.getTime() - dayStart.getTime()) / HOUR_MS;
  const hourOf = (iso: string) => (Date.parse(iso) - dayStart.getTime()) / HOUR_MS;

  const rows = db
    .prepare(
      `SELECT timestamp AS ts, estimated_cost_usd AS usd, session_id AS sessionId,
              COALESCE(agent_id, '') AS thread,
              input_tokens + cache_read_tokens + cache_write_tokens AS promptTokens,
              cache_write_tokens AS writeTokens
         FROM usage_events
        WHERE timestamp >= ? AND timestamp < ? AND ${visible}
        ORDER BY timestamp, id`,
    )
    .all(startIso, endIso) as EventRow[];

  // The running total, one step per few minutes: flat while nothing is
  // spent, then up, so a quiet morning never reads as a slow climb.
  const line: Array<[number, number]> = [[0, 0]];
  let total = 0;
  for (const r of rows) {
    const h = hourOf(r.ts);
    const before = total;
    total += r.usd;
    const last = line[line.length - 1]!;
    if (line.length > 1 && h - last[0] < LINE_STEP_H) {
      last[1] = total;
      continue;
    }
    if (h > last[0]) line.push([h, before]);
    line.push([h, total]);
  }
  if (line[line.length - 1]![0] < nowH) line.push([nowH, total]);
  const at = (h: number) => runningAt(line, h);
  const marks = opts.marks !== false;

  // Caches rebuilt today, judged per thread the way the session page and
  // `tokentrail context` judge them. A thread's first call of a session
  // isn't one: there was no cache to lose.
  const prior = !marks ? [] : db
    .prepare(
      `WITH today AS (SELECT DISTINCT session_id FROM usage_events WHERE timestamp >= ? AND timestamp < ? AND ${visible})
       SELECT ue.session_id AS sessionId, COALESCE(ue.agent_id, '') AS thread, MAX(ue.timestamp) AS ts,
              ue.input_tokens + ue.cache_read_tokens + ue.cache_write_tokens AS promptTokens
         FROM usage_events ue JOIN today t ON t.session_id = ue.session_id
        WHERE ue.timestamp < ?
        GROUP BY ue.session_id, thread`,
    )
    .all(startIso, endIso, startIso) as Array<{ sessionId: string; thread: string; ts: string; promptTokens: number }>;
  const prev = new Map<string, { timestamp: string; promptTokens: number }>();
  for (const p of prior) prev.set(`${p.sessionId}\u0000${p.thread}`, { timestamp: p.ts, promptTokens: p.promptTokens });
  const rebuilds: TrailRebuildMark[] = [];
  for (const r of marks ? rows : []) {
    const key = `${r.sessionId}\u0000${r.thread}`;
    const before = prev.get(key) ?? null;
    prev.set(key, { timestamp: r.ts, promptTokens: r.promptTokens });
    if (!before) continue;
    if (r.promptTokens < REBUILD.minPromptTokens || r.writeTokens < r.promptTokens * REBUILD.minWriteShare) continue;
    const h = hourOf(r.ts);
    rebuilds.push({
      h,
      usd: round2(at(h)),
      costUsd: round2(r.usd),
      cause: rebuildCause(before, { timestamp: r.ts, promptTokens: r.promptTokens }),
      sessionId: r.sessionId,
    });
  }

  // PRs merged today, whichever session they came from.
  const merges = (!marks ? [] : db
    .prepare(
      `SELECT repo, pr_number AS number, MAX(pr_title) AS title, MIN(merged_at) AS mergedAt
         FROM session_prs
        WHERE merged_at >= ? AND merged_at < ? AND ${repoVisiblePredicate(hidden, 'repo')}
        GROUP BY repo, pr_number
        ORDER BY mergedAt`,
    )
    .all(startIso, endIso) as Array<{ repo: string; number: number; title: string | null; mergedAt: string }>)
    .map((m) => {
      const h = Math.min(hourOf(m.mergedAt), nowH);
      return { h, usd: round2(at(h)), repo: m.repo, number: m.number, title: m.title };
    });

  const band = usualBand(db, now, visible);
  const usualByNow = band
    ? { low: round2(atHour(band.p25, nowH)), high: round2(atHour(band.p75, nowH)) }
    : null;
  const projection = band ? project(band.days, total, nowH) : null;

  return {
    date: localDate(now),
    weekday: now.toLocaleDateString('en-US', { weekday: 'long' }),
    nowH,
    totalUsd: round2(total),
    line: line.map(([h, v]) => [round3(h), round2(v)]),
    band: band ? { days: band.days.length, p25: band.p25, median: band.median, p75: band.p75 } : null,
    usualByNow,
    projection,
    merges,
    rebuilds,
  };
}

/**
 * The last BAND_WEEKS same weekdays, each as running totals at hours 0..24.
 * A day before the ledger's first call isn't counted; a day after it with no
 * spend counts as $0, since a quiet Thursday is still a Thursday.
 */
function usualBand(db: DatabaseType.Database, now: Date, visible: string) {
  const first = (db.prepare(`SELECT MIN(timestamp) AS ts FROM usage_events`).get() as { ts: string | null }).ts;
  if (!first) return null;
  const firstDate = localDate(new Date(first));
  const dates: string[] = [];
  for (let k = 1; k <= BAND_WEEKS; k++) {
    const d = localDate(localMidnight(now, -7 * k));
    if (d >= firstDate) dates.push(d);
  }
  if (dates.length < BAND_MIN_DAYS) return null;
  // Only the band's own days: the weeks between them are six times as many calls.
  // With nothing hidden, idx_usage_events_timestamp_cost answers this from the
  // index alone; another column here would send it back to the calls' rows.
  // That index holds only calls that cost something, so the read says so: a
  // free call adds nothing to an hour's sum.
  const byHour = db.prepare(
    `SELECT CAST(strftime('%H', timestamp, 'localtime') AS INTEGER) AS h, SUM(estimated_cost_usd) AS usd
       FROM usage_events
      WHERE timestamp >= ? AND timestamp < ? AND estimated_cost_usd > 0 AND ${visible}
      GROUP BY h`,
  );
  const perDay = new Map(dates.map((d) => [d, new Array<number>(24).fill(0)]));
  for (const [d, hours] of perDay) {
    const { start, end } = localDay(d);
    for (const r of byHour.all(start, end) as Array<{ h: number; usd: number }>) {
      if (r.h >= 0 && r.h < 24) hours[r.h]! += r.usd;
    }
  }
  const days = [...perDay.values()].map((hours) => {
    const cum = [0];
    for (const v of hours) cum.push(cum[cum.length - 1]! + v);
    return cum; // 25 values
  });
  const col = (i: number) => days.map((c) => c[i]!);
  const p25: number[] = [];
  const median: number[] = [];
  const p75: number[] = [];
  for (let i = 0; i <= 24; i++) {
    p25.push(round2(quantile(col(i), 0.25)));
    median.push(round2(quantile(col(i), 0.5)));
    p75.push(round2(quantile(col(i), 0.75)));
  }
  return { days, p25, median, p75 };
}

/** Today so far, plus what each usual day still added after this hour. */
function project(days: number[][], total: number, nowH: number) {
  const rest = days.map((c) => Math.max(0, c[24]! - atHour(c, nowH)));
  return {
    usd: round2(total + quantile(rest, 0.5)),
    low: round2(total + quantile(rest, 0.25)),
    high: round2(total + quantile(rest, 0.75)),
  };
}

/** A running total at hour h, from hourly values 0..24, straight between hours. */
export function atHour(cum: number[], h: number): number {
  if (h <= 0) return cum[0] ?? 0;
  if (h >= 24) return cum[24] ?? 0;
  const i = Math.floor(h);
  return cum[i]! + (cum[i + 1]! - cum[i]!) * (h - i);
}

/** The running total at hour h on today's line: the last point at or before it. */
function runningAt(line: Array<[number, number]>, h: number): number {
  let v = 0;
  for (const [x, y] of line) {
    if (x > h) break;
    v = y;
  }
  return v;
}

export function quantile(values: number[], q: number): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo]! + (s[hi]! - s[lo]!) * (pos - lo);
}

function localMidnight(d: Date, addDays: number): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + addDays);
}

function localDate(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}
