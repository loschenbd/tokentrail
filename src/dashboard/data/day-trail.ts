import type DatabaseType from 'better-sqlite3';
import { REBUILD, rebuildCause } from '../../services/context-costs.js';
import { eventsVisiblePredicate, hiddenFeatureKeys, repoVisiblePredicate } from '../lib/hidden-projects.js';
import type { ToolKey, TrailMerge, TrailRebuildMark } from '../client/payload-types.js';
import { TOOL_KEYS } from '../lib/tools.js';
import { cursorSlots, firstCursorSlot } from './cursor-spend.js';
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
//
// The total covers every tool: the ledger's calls, and Cursor's dollars,
// which come by quarter hour (cursor-spend.ts). Each tool also has a trail of
// its own, with a band and a projection once it has that much history itself.

const HOUR_MS = 3_600_000;
export const BAND_WEEKS = 8;
export const BAND_MIN_DAYS = 3;
/** The running total is drawn from one point per this many hours. */
const LINE_STEP_H = 5 / 60;

type Band = { days: number; p25: number[]; median: number[]; p75: number[] };
type Projection = { usd: number; low: number; high: number };

/** One tool's share of the day: the same shapes as the whole day's. */
export type ToolTrail = {
  key: ToolKey;
  totalUsd: number;
  line: Array<[number, number]>;
  band: Band | null;
  projection: Projection | null;
};

export type DayTrail = {
  date: string;          // YYYY-MM-DD, local
  weekday: string;       // "Thursday"
  nowH: number;
  totalUsd: number;
  /** [hour, running total], from midnight to now. */
  line: Array<[number, number]>;
  /** Running totals at each hour 0..24 (25 values) across the band's days. */
  band: Band | null;
  usualByNow: { low: number; high: number } | null;
  /** Today so far plus what a usual same weekday adds from now to midnight. */
  projection: Projection | null;
  merges: TrailMerge[];
  rebuilds: TrailRebuildMark[];
  /** Every tool with spend today or a usual day of its own, most spent today first. */
  tools: ToolTrail[];
};

type EventRow = {
  ts: string;
  usd: number;
  source: string;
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
      `SELECT timestamp AS ts, estimated_cost_usd AS usd, source, session_id AS sessionId,
              COALESCE(agent_id, '') AS thread,
              input_tokens + cache_read_tokens + cache_write_tokens AS promptTokens,
              cache_write_tokens AS writeTokens
         FROM usage_events
        WHERE timestamp >= ? AND timestamp < ? AND ${visible}
        ORDER BY timestamp, id`,
    )
    .all(startIso, endIso) as EventRow[];

  // A quarter hour of Cursor's lands when it's over, or now if it isn't yet.
  const spends: Spend[] = rows.map((r) => ({ h: hourOf(r.ts), usd: r.usd, tool: toolOf(r.source) }));
  const slots = cursorSlots(db, startIso, endIso);
  for (const s of slots) spends.push({ h: Math.min((s.endMs - dayStart.getTime()) / HOUR_MS, nowH), usd: s.usd, tool: 'cursor' });
  if (slots.length > 0) spends.sort((a, b) => a.h - b.h);
  const { line, total } = runningLine(spends, nowH);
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

  const usual = usualDays(db, now, visible);
  const band = usual.all && bandOf(usual.all);
  const usualByNow = band
    ? { low: round2(atHour(band.p25, nowH)), high: round2(atHour(band.p75, nowH)) }
    : null;
  const projection = usual.all && project(usual.all, total, nowH);

  const tools: ToolTrail[] = [];
  for (const key of TOOL_KEYS) {
    const own = runningLine(spends.filter((s) => s.tool === key), nowH);
    const days = usual[key];
    if (own.total <= 0 && !days?.some((d) => d[24]! > 0)) continue;
    tools.push({
      key,
      totalUsd: round2(own.total),
      line: roundLine(own.line),
      band: days && bandOf(days),
      projection: days && project(days, own.total, nowH),
    });
  }
  tools.sort((a, b) => b.totalUsd - a.totalUsd);

  return {
    date: localDate(now),
    weekday: now.toLocaleDateString('en-US', { weekday: 'long' }),
    nowH,
    totalUsd: round2(total),
    line: roundLine(line),
    band,
    usualByNow,
    projection,
    merges,
    rebuilds,
    tools,
  };
}

type Spend = { h: number; usd: number; tool: ToolKey };

/** Codex and Copilot calls say so; every other source is Claude Code's. */
function toolOf(source: string): ToolKey {
  return source === 'codex' || source === 'copilot' ? source : 'claude';
}

/** The running total, one step per few minutes: flat while nothing is spent,
 *  then up, so a quiet morning never reads as a slow climb. */
function runningLine(spends: readonly Spend[], nowH: number): { line: Array<[number, number]>; total: number } {
  const line: Array<[number, number]> = [[0, 0]];
  let total = 0;
  for (const { h, usd } of spends) {
    const before = total;
    total += usd;
    const last = line[line.length - 1]!;
    if (line.length > 1 && h - last[0] < LINE_STEP_H) {
      last[1] = total;
      continue;
    }
    if (h > last[0]) line.push([h, before]);
    line.push([h, total]);
  }
  if (line[line.length - 1]![0] < nowH) line.push([nowH, total]);
  return { line, total };
}

const roundLine = (line: Array<[number, number]>) => line.map(([h, v]): [number, number] => [round3(h), round2(v)]);

/**
 * The last BAND_WEEKS same weekdays, each as running totals at hours 0..24:
 * for every tool together, and for each alone. A day before a tool's first
 * spend isn't counted; a day after it with none counts as $0, since a quiet
 * Thursday is still a Thursday. Null under BAND_MIN_DAYS of them.
 */
function usualDays(db: DatabaseType.Database, now: Date, visible: string): Record<ToolKey | 'all', number[][] | null> {
  const dates: string[] = [];
  for (let k = 1; k <= BAND_WEEKS; k++) dates.push(localDate(localMidnight(now, -7 * k)));
  const since = (iso: string | null) => (iso ? dates.filter((d) => d >= localDate(new Date(iso))) : []);
  // The sources are spelled out, not bound: that's what lets idx_usage_events_codex
  // and _copilot answer (sources.ts).
  const firstCall = (where = '') => (db.prepare(`SELECT MIN(timestamp) AS ts FROM usage_events ${where}`).get() as { ts: string | null }).ts;
  const calls = firstCall();
  const cursor = firstCursorSlot(db);
  const days = {
    calls: since(calls),
    codex: since(calls && firstCall(`WHERE source = 'codex'`)),
    copilot: since(calls && firstCall(`WHERE source = 'copilot'`)),
    cursor: since(cursor),
  };

  // Only the band's own days: the weeks between them are six times as many calls.
  // With nothing hidden, idx_usage_events_timestamp_cost answers this from the
  // index alone; another column here would send it back to the calls' rows.
  // That index holds only calls that cost something, so the read says so: a
  // free call adds nothing to an hour's sum.
  const hoursOf = (where: string) => {
    const read = db.prepare(
      `SELECT CAST(strftime('%H', timestamp, 'localtime') AS INTEGER) AS h, SUM(estimated_cost_usd) AS usd
         FROM usage_events
        WHERE timestamp >= ? AND timestamp < ? AND estimated_cost_usd > 0 AND ${where}${visible}
        GROUP BY h`,
    );
    return (d: string): number[] => {
      const hours = new Array<number>(24).fill(0);
      const { start, end } = localDay(d);
      for (const r of read.all(start, end) as Array<{ h: number; usd: number }>) {
        if (r.h >= 0 && r.h < 24) hours[r.h]! += r.usd;
      }
      return hours;
    };
  };
  const cursorHours = (d: string): number[] => {
    const hours = new Array<number>(24).fill(0);
    const { start, end } = localDay(d);
    const t0 = Date.parse(start);
    // The hour its quarter fell in: one that ends on the hour belongs to the hour before.
    for (const s of cursorSlots(db, start, end)) hours[Math.min(23, Math.max(0, Math.ceil((s.endMs - t0) / HOUR_MS) - 1))]! += s.usd;
    return hours;
  };
  const read = (ds: string[], of: (d: string) => number[]) => new Map(ds.map((d) => [d, of(d)]));
  const by = {
    calls: read(days.calls, hoursOf('')),
    codex: read(days.codex, hoursOf(`source = 'codex' AND `)),
    copilot: read(days.copilot, hoursOf(`source = 'copilot' AND `)),
    cursor: read(days.cursor, cursorHours),
  };

  const running = (ds: string[], usd: (d: string, h: number) => number): number[][] | null => ds.length < BAND_MIN_DAYS ? null : ds.map((d) => {
    const cum = [0];
    for (let h = 0; h < 24; h++) cum.push(cum[h]! + usd(d, h));
    return cum; // 25 values
  });
  const at = (k: keyof typeof by) => (d: string, h: number) => by[k].get(d)?.[h] ?? 0;
  const claude = (d: string, h: number) => Math.max(0, at('calls')(d, h) - at('codex')(d, h) - at('copilot')(d, h));
  return {
    all: running(days.calls.length >= days.cursor.length ? days.calls : days.cursor, (d, h) => at('calls')(d, h) + at('cursor')(d, h)),
    claude: running(days.calls, claude),
    codex: running(days.codex, at('codex')),
    cursor: running(days.cursor, at('cursor')),
    copilot: running(days.copilot, at('copilot')),
  };
}

/** The middle half of these days, hour by hour. */
function bandOf(days: number[][]): Band {
  const at = (q: number) => Array.from({ length: 25 }, (_, i) => round2(quantile(days.map((c) => c[i]!), q)));
  return { days: days.length, p25: at(0.25), median: at(0.5), p75: at(0.75) };
}

/** Today so far, plus what each usual day still added after this hour. */
function project(days: number[][], total: number, nowH: number): Projection {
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

/** How often a drawn line is sampled, in hours: the chart's own half hours are among these. */
const THIN_STEP_H = 0.25;

/** The running total each quarter hour from midnight, then now: at most 97
 *  points whatever the day held, so the payload stays small. */
export function thin(line: ReadonlyArray<readonly [number, number]>, nowH: number): Array<[number, number]> {
  const at = (h: number) => {
    let v = 0;
    for (const [x, y] of line) {
      if (x > h) break;
      v = y;
    }
    return v;
  };
  const out: Array<[number, number]> = [];
  for (let h = 0; h < nowH; h += THIN_STEP_H) out.push([h, round2(at(h))]);
  out.push([Math.round(nowH * 1000) / 1000, round2(at(nowH))]);
  return out;
}

/** A tool's projection worth drawing adds at least five cents: a dollar, the day's own bar, would hide most of a small tool's. */
export function toolAdds(t: Pick<ToolTrail, 'projection' | 'totalUsd'>): boolean {
  return t.projection !== null && t.projection.high - t.totalUsd >= 0.05;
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
