import type DatabaseType from 'better-sqlite3';
import { hiddenFeatureKeys, repoVisiblePredicate, rollupVisiblePredicate } from '../lib/hidden-projects.js';
import type { SourceScope } from './scoped-rollup.js';

// The top of Spend: the window's total, where the month is heading, and the
// month as a calendar ledger. Everything here reads the same rollup table as
// the rest of the page (every source, or one) with hidden projects left out,
// so its figures agree with the charts and rows below.

/**
 * A window of days. `days` and `month` end today and move with it; a `range`
 * is fixed dates (Custom…), so a link to one shows the same days tomorrow.
 */
export type SpendWindow = { kind: 'days'; days: number } | { kind: 'month' } | { kind: 'range'; from: string; to: string };

/** The windows the filter row offers, besides "This month". */
export const WINDOW_PRESETS = [7, 30, 90, 365] as const;

/** The longest window, in days: two years. */
export const MAX_WINDOW_DAYS = 730;

/** `?days=` → a window: a number of days up to 730, or `month`. */
export function parseSpendWindow(raw: unknown, fallbackDays: number): SpendWindow {
  if (raw === 'month') return { kind: 'month' };
  const n = typeof raw === 'string' ? Number.parseInt(raw, 10) : Number.NaN;
  return { kind: 'days', days: Number.isFinite(n) && n > 0 && n <= MAX_WINDOW_DAYS ? n : fallbackDays };
}

/**
 * `?from=YYYY-MM-DD&to=YYYY-MM-DD` → a fixed range, or null when either day
 * isn't a real date or the range starts after today. A pair given backwards
 * is turned round, days after today are cut to today, and a range longer
 * than two years keeps its last 730 days.
 */
export function parseSpendRange(fromRaw: unknown, toRaw: unknown, now: Date): SpendWindow | null {
  const a = realYmd(fromRaw);
  const b = realYmd(toRaw);
  if (!a || !b) return null;
  const today = localYmd(now);
  const from = a <= b ? a : b;
  let to = a <= b ? b : a;
  if (from > today) return null;
  if (to > today) to = today;
  return { kind: 'range', from: daysBetween(from, to) >= MAX_WINDOW_DAYS ? addDays(to, -(MAX_WINDOW_DAYS - 1)) : from, to };
}

function realYmd(raw: unknown): string | null {
  if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  const [y, m, d] = parts(raw);
  const t = new Date(Date.UTC(y, m - 1, d));
  return y >= 2000 && t.getUTCMonth() === m - 1 && t.getUTCDate() === d ? raw : null;
}

/** `?month=YYYY-MM` → that month, if it's a real one and not after `now`'s. */
export function parseCalendarMonth(raw: unknown, now: Date): string | null {
  if (typeof raw !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(raw)) return null;
  return raw <= localYmd(now).slice(0, 7) ? raw : null;
}

// --- Local calendar dates, as YYYY-MM-DD ---------------------------------------

/** A Date's calendar day where this server is, which is where the rollup dates are. */
export function localYmd(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function parts(ymd: string): [number, number, number] {
  return [Number(ymd.slice(0, 4)), Number(ymd.slice(5, 7)), Number(ymd.slice(8, 10))];
}

/** A day n days on (or back), by the calendar, never by hours. */
export function addDays(ymd: string, n: number): string {
  const [y, m, d] = parts(ymd);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return t.toISOString().slice(0, 10);
}

/** Whole days from `a` to `b`: 0 for the same day, negative when `b` is earlier. */
export function daysBetween(a: string, b: string): number {
  const [ay, am, ad] = parts(a);
  const [by, bm, bd] = parts(b);
  return Math.round((Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad)) / 86_400_000);
}

/** 0 for Monday through 6 for Sunday. */
export function weekdayOf(ymd: string): number {
  const [y, m, d] = parts(ymd);
  return (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7;
}

function daysInMonth(month: string): number {
  const [y, m] = parts(`${month}-01`);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

function monthOffset(month: string, n: number): string {
  const [y, m] = parts(`${month}-01`);
  return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7);
}

/** The first and last day a window covers, and how many days that is. */
export function windowRange(w: SpendWindow, now: Date): { from: string; to: string; days: number } {
  if (w.kind === 'range') return { from: w.from, to: w.to, days: daysBetween(w.from, w.to) + 1 };
  const to = localYmd(now);
  if (w.kind === 'month') return { from: `${to.slice(0, 7)}-01`, to, days: Number(to.slice(8, 10)) };
  return { from: addDays(to, -(w.days - 1)), to, days: w.days };
}

/**
 * How pages that only take a number of days ending today (a project, a
 * receipt) can show a window. `reach` is the days back to the window's
 * start, so a link covers it; `exact` is set only when the window ends
 * today, so those days are exactly the window's.
 */
export function windowDays(w: SpendWindow, now: Date): { reach: number; exact: number | null } {
  const { from, to, days } = windowRange(w, now);
  const today = localYmd(now);
  return { reach: Math.min(MAX_WINDOW_DAYS, daysBetween(from, today) + 1), exact: to === today ? days : null };
}

// --- Reading the rollup --------------------------------------------------------

type Source = { db: DatabaseType.Database; rollupTable: string; hidden: string[] };

function reader({ db, rollupTable, hidden }: Source) {
  // The table name comes from our own whitelist (feature_rollups or the
  // scoped temp table), never from a request; guard it all the same.
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(rollupTable)) throw new Error(`bad rollup table: ${rollupTable}`);
  const visible = rollupVisiblePredicate(hiddenFeatureKeys(db, hidden));
  return {
    /** Spend on each day from `from` to `to`, both included; days with none are absent. */
    daily(from: string, to: string): Map<string, number> {
      const rows = db
        .prepare(`SELECT date, SUM(total_cost_usd) AS usd FROM ${rollupTable} WHERE date >= ? AND date <= ? AND ${visible} GROUP BY date`)
        .all(from, to) as { date: string; usd: number }[];
      return new Map(rows.map((r) => [r.date, r.usd]));
    },
    /** The first day the ledger holds any visible spend. */
    firstDate(): string | null {
      return (db.prepare(`SELECT MIN(date) AS d FROM ${rollupTable} WHERE ${visible}`).get() as { d: string | null }).d;
    },
  };
}

/** PRs merged on each day from `from` to `to`, one count per PR, by the day it merged here. */
function mergesByDay(db: DatabaseType.Database, hidden: string[], from: string, to: string): Map<string, number> {
  const rows = db
    .prepare(
      `SELECT d, COUNT(*) AS n FROM (
         SELECT date(MIN(merged_at), 'localtime') AS d FROM session_prs
          WHERE merged_at IS NOT NULL AND ${repoVisiblePredicate(hidden)}
          GROUP BY repo, pr_number
       ) WHERE d >= ? AND d <= ? GROUP BY d`
    )
    .all(from, to) as { d: string; n: number }[];
  return new Map(rows.map((r) => [r.d, r.n]));
}

// --- Where the month is heading ------------------------------------------------

/** How many weeks back the forecast looks for a usual day. */
export const FORECAST_WEEKS = 8;
/** Fewer days of history than this, and there is no forecast. */
export const FORECAST_MIN_DAYS = 14;

export type MonthForecast = {
  /** The month's likely total: spent so far, plus a usual rest of today and a usual day for each day left. */
  usd: number;
  /** One standard deviation either side; never under what's already spent. */
  lowUsd: number;
  highUsd: number;
  /** Days of history the usual days come from: FORECAST_WEEKS * 7, or fewer for a newer ledger. */
  historyDays: number;
};

/** Where the calendar month containing `today` is heading: forecastCycle over the month. */
export function forecastMonth(daily: ReadonlyMap<string, number>, today: string, firstDate: string | null): MonthForecast | null {
  const month = today.slice(0, 7);
  return forecastCycle(daily, today, firstDate, { start: `${month}-01`, end: `${monthOffset(month, 1)}-01` });
}

/**
 * Where the cycle containing `today` is heading: a calendar month, or a
 * budget's month from its reset day (`end` is the next cycle's first day).
 * Each day left counts at the mean of the same kind of day (weekday, or
 * Saturday and Sunday) over the last FORECAST_WEEKS weeks, and today at
 * least at its usual, so a quiet morning isn't read as a quiet day. The range
 * is one standard deviation of that sum, the days taken as independent. Days
 * before the ledger's first spend aren't history: a new install has none, so
 * it gets no forecast.
 */
export function forecastCycle(
  daily: ReadonlyMap<string, number>,
  today: string,
  firstDate: string | null,
  cycle: { start: string; end: string }
): MonthForecast | null {
  if (!firstDate) return null;
  const kinds = { weekday: [] as number[], weekend: [] as number[] };
  for (let i = 1; i <= FORECAST_WEEKS * 7; i++) {
    const d = addDays(today, -i);
    if (d < firstDate) break;
    kinds[weekdayOf(d) < 5 ? 'weekday' : 'weekend'].push(daily.get(d) ?? 0);
  }
  if (kinds.weekday.length + kinds.weekend.length < FORECAST_MIN_DAYS || kinds.weekday.length < 5 || kinds.weekend.length < 2) return null;
  const stats = (xs: number[]) => {
    const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
    const variance = xs.reduce((a, b) => a + (b - mean) ** 2, 0) / (xs.length - 1);
    return { mean, variance };
  };
  const usual = { weekday: stats(kinds.weekday), weekend: stats(kinds.weekend) };
  const kindOf = (d: string) => usual[weekdayOf(d) < 5 ? 'weekday' : 'weekend'];

  let spent = 0;
  for (let d = cycle.start; d <= today; d = addDays(d, 1)) spent += daily.get(d) ?? 0;
  const restOfToday = Math.max(0, kindOf(today).mean - (daily.get(today) ?? 0));
  let ahead = 0;
  let variance = 0;
  for (let d = addDays(today, 1); d < cycle.end; d = addDays(d, 1)) {
    ahead += kindOf(d).mean;
    variance += kindOf(d).variance;
  }
  const usd = spent + restOfToday + ahead;
  const sd = Math.sqrt(variance);
  return {
    usd: round2(usd),
    lowUsd: round2(Math.max(spent, usd - sd)),
    highUsd: round2(usd + sd),
    historyDays: kinds.weekday.length + kinds.weekend.length,
  };
}

/**
 * Where this calendar month is heading, as Spend's masthead forecasts it (null
 * on thin history), and the ledger's first day (null for an empty ledger): for
 * Today's month figure.
 */
export function monthOutlook(db: DatabaseType.Database, o: { now: Date; hidden?: string[] }): { forecast: MonthForecast | null; firstDate: string | null } {
  const read = reader({ db, rollupTable: 'feature_rollups', hidden: o.hidden ?? [] });
  const today = localYmd(o.now);
  const firstDate = read.firstDate();
  return { forecast: forecastMonth(read.daily(addDays(today, -FORECAST_WEEKS * 7), today), today, firstDate), firstDate };
}

// --- The masthead ----------------------------------------------------------------

export type SpendHeadVM = {
  window: SpendWindow;
  from: string;
  to: string;
  scope: SourceScope;
  /** False until the ledger holds any visible spend, in any window. */
  hasData: boolean;
  /** The ledger's first day with visible spend, for the range picker's earliest day. */
  firstDate: string | null;
  /** Today, where this server is. A custom range can end before it. */
  today: string;
  totalUsd: number;
  /** The project that took the most of the window, and its share. Buckets that aren't projects don't count. */
  top: { key: string; name: string; share: number } | null;
  /** PRs merged in the window. */
  merged: number;
  month: {
    /** YYYY-MM */
    month: string;
    spentUsd: number;
    forecast: MonthForecast | null;
    /** A monthly budget, when the budget's cycle is the calendar month. */
    budgetUsd: number | null;
    /**
     * The budget's own count of the month, with it: every project, hidden
     * ones too, since the bill includes them. The page's figures leave hidden
     * projects out, so the two differ by what they spent.
     */
    budgetCount?: { spentUsd: number; forecastUsd: number | null } | null;
  };
};

export function buildSpendHead(
  db: DatabaseType.Database,
  o: {
    window: SpendWindow;
    now: Date;
    rollupTable?: string;
    hidden?: string[];
    scope?: SourceScope;
    budgetUsd?: number | null;
    /** The budget's status for the month, from buildBudget: its spend and forecast count hidden projects. */
    budget?: { spentUsd: number; projectedUsd: number; projectionReliable: boolean } | null;
    /** The window's projects, most spent first, as the rows below list them. */
    projects?: ReadonlyArray<{ key: string; name: string; totalUsd: number }>;
  }
): SpendHeadVM {
  const hidden = o.hidden ?? [];
  const read = reader({ db, rollupTable: o.rollupTable ?? 'feature_rollups', hidden });
  const { from, to } = windowRange(o.window, o.now);
  // The month and its forecast are always this month's, even when a custom
  // range ends earlier, so read from the earlier of the two starts to today.
  const today = localYmd(o.now);
  const month = today.slice(0, 7);
  const historyFrom = addDays(today, -FORECAST_WEEKS * 7);
  const daily = read.daily(historyFrom < from ? historyFrom : from, today);
  let totalUsd = 0;
  let spentUsd = 0;
  for (const [d, usd] of daily) {
    if (d >= from && d <= to) totalUsd += usd;
    if (d >= `${month}-01`) spentUsd += usd;
  }
  const lead = (o.projects ?? []).find((p) => !p.key.startsWith('__') && p.totalUsd > 0);
  let merged = 0;
  for (const n of mergesByDay(db, hidden, from, to).values()) merged += n;
  const firstDate = read.firstDate();
  const budgetUsd = o.budgetUsd && o.budgetUsd > 0 ? o.budgetUsd : null;
  return {
    window: o.window,
    from,
    to,
    scope: o.scope ?? 'all',
    hasData: firstDate !== null,
    firstDate,
    today,
    totalUsd: round2(totalUsd),
    top: lead && totalUsd > 0 ? { key: lead.key, name: lead.name, share: Math.min(1, lead.totalUsd / totalUsd) } : null,
    merged,
    month: {
      month,
      spentUsd: round2(spentUsd),
      forecast: forecastMonth(daily, today, firstDate),
      budgetUsd: budgetUsd,
      budgetCount: budgetUsd && o.budget ? { spentUsd: o.budget.spentUsd, forecastUsd: o.budget.projectionReliable ? o.budget.projectedUsd : null } : null,
    },
  };
}

// --- The calendar ledger ---------------------------------------------------------

export type CalendarDay = {
  date: string;
  /** Day of the month. */
  day: number;
  /** Null for a day still to come. */
  usd: number | null;
  /** 0 for nothing spent, then 1–5 by steps of `step` dollars. */
  level: number;
  merged: number;
  today: boolean;
};

export type CalendarWeek = {
  /** Monday to Sunday; null where the day belongs to another month. */
  days: Array<CalendarDay | null>;
  /** False for a week still to come: it has no total yet. */
  started: boolean;
  usd: number;
  merged: number;
  /** The week under way: its days so far against the same days a week before. */
  soFar: { throughWeekday: number; lastWeekUsd: number } | null;
};

export type CalendarVM = {
  /** YYYY-MM */
  month: string;
  /** The month before, when the ledger reaches back to it; the month after, unless this is the current one. */
  prev: string | null;
  next: string | null;
  current: boolean;
  /** Dollars per step of shade, a round number fitting the month's busiest day in five steps. */
  step: number;
  totalUsd: number;
  merged: number;
  weeks: CalendarWeek[];
};

/**
 * The smallest round step at or over `x`: 1, 1.5, 2, 2.5, 3, 4, 5, 6 or 8
 * times a power of ten. Fine enough that a month's busiest day lands in the
 * top shade or the one under it, so the ramp is used, not just its pale end.
 */
export function niceStep(x: number): number {
  if (!(x > 0)) return 1;
  const p = 10 ** Math.floor(Math.log10(x));
  for (const m of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * p >= x - 1e-9) return Math.max(1, m * p);
  return 10 * p;
}

export const CALENDAR_LEVELS = 5;

export function buildCalendar(
  db: DatabaseType.Database,
  o: { month: string; now: Date; rollupTable?: string; hidden?: string[] }
): CalendarVM {
  const hidden = o.hidden ?? [];
  const read = reader({ db, rollupTable: o.rollupTable ?? 'feature_rollups', hidden });
  const today = localYmd(o.now);
  const first = `${o.month}-01`;
  const last = `${o.month}-${String(daysInMonth(o.month)).padStart(2, '0')}`;
  // A week back too, for the week under way's comparison.
  const daily = read.daily(addDays(first, -7), last);
  const merges = mergesByDay(db, hidden, first, last);

  const days: CalendarDay[] = [];
  for (let d = first; d <= last; d = addDays(d, 1)) {
    days.push({ date: d, day: Number(d.slice(8)), usd: d > today ? null : round2(daily.get(d) ?? 0), level: 0, merged: merges.get(d) ?? 0, today: d === today });
  }
  const maxUsd = Math.max(0, ...days.map((d) => d.usd ?? 0));
  const step = niceStep(maxUsd / CALENDAR_LEVELS);
  for (const d of days) if (d.usd && d.usd > 0) d.level = Math.min(CALENDAR_LEVELS, Math.max(1, Math.ceil(d.usd / step - 1e-9)));

  const weeks: CalendarWeek[] = [];
  let row: Array<CalendarDay | null> = Array.from({ length: weekdayOf(first) }, () => null);
  const close = () => {
    while (row.length < 7) row.push(null);
    const shown = row.filter((d): d is CalendarDay => d !== null);
    const usd = round2(shown.reduce((a, d) => a + (d.usd ?? 0), 0));
    const t = shown.find((d) => d.today);
    // The week under way, against the same days of the week before: only
    // the days this row shows, so a week that began last month compares
    // like with like.
    const soFar = t
      ? {
          throughWeekday: weekdayOf(t.date),
          lastWeekUsd: round2(shown.filter((d) => d.date <= t.date).reduce((a, d) => a + (daily.get(addDays(d.date, -7)) ?? 0), 0)),
        }
      : null;
    weeks.push({ days: row, started: shown.some((d) => d.usd !== null), usd, merged: shown.reduce((a, d) => a + d.merged, 0), soFar });
    row = [];
  };
  for (const d of days) {
    row.push(d);
    if (row.length === 7) close();
  }
  if (row.length > 0) close();

  const firstData = read.firstDate();
  const current = o.month === today.slice(0, 7);
  return {
    month: o.month,
    prev: firstData && firstData < first ? monthOffset(o.month, -1) : null,
    next: current ? null : monthOffset(o.month, 1),
    current,
    step,
    totalUsd: round2(days.reduce((a, d) => a + (d.usd ?? 0), 0)),
    merged: days.reduce((a, d) => a + d.merged, 0),
    weeks,
  };
}

// --- The month's trail -----------------------------------------------------------

export type MonthTrailVM = {
  /** YYYY-MM */
  month: string;
  /** Days in the month. */
  days: number;
  /** [day of the month, running total at its end], from [0, 0], through today or the month's last day. */
  line: Array<[number, number]>;
  totalUsd: number;
  /** Today's day of the month, when the month is the current one. */
  today: number | null;
  /** Where the month is heading: only the current month has one. */
  forecast: MonthForecast | null;
  budgetUsd: number | null;
};

/** The calendar's month as a running total, with the masthead's forecast when the month is under way. */
export function monthTrail(cal: CalendarVM, o: { forecast: MonthForecast | null; budgetUsd: number | null }): MonthTrailVM {
  const line: Array<[number, number]> = [[0, 0]];
  let cum = 0;
  let today: number | null = null;
  let days = 0;
  for (const w of cal.weeks) {
    for (const d of w.days) {
      if (!d) continue;
      days = Math.max(days, d.day);
      if (d.usd === null) continue;
      cum += d.usd;
      line.push([d.day, round2(cum)]);
      if (d.today) today = d.day;
    }
  }
  return {
    month: cal.month,
    days,
    line,
    totalUsd: round2(cum),
    today,
    forecast: cal.current && today !== null ? o.forecast : null,
    budgetUsd: o.budgetUsd && o.budgetUsd > 0 ? o.budgetUsd : null,
  };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
