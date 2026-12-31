import { cursorByDay } from './cursor-spend.js';
import type DatabaseType from 'better-sqlite3';
import { SOURCE_VALUES } from '../../lib/feature-aggregate.js';
import type { SourceBudgets } from '../../lib/config.js';
import { localRange, localToday } from '../../lib/local-day.js';
import { addDays, FORECAST_WEEKS, forecastCycle, type MonthForecast } from './spend.js';

// Budget status for the current billing cycle. Null when no budget is
// configured (feature is opt-in). Spend covers ALL sources the user sees as
// their total: usage_events (Claude + Copilot + Codex) + Cursor's per-day rollup — so
// the budget tracks the same blended number as the headline total. It counts
// every project, hidden ones too: hiding a project tidies the pages, but the
// bill still includes it.
//
// Where the cycle is heading is the same forecast Spend gives the month (the
// last FORECAST_WEEKS weeks, weekdays and weekends counted apart), so Today,
// the menu bar, `tokentrail budget` and Spend all name one figure.
export type BudgetStatus = {
  budgetUsd: number;
  cycleStart: string; // YYYY-MM-DD, inclusive
  cycleEnd: string;   // YYYY-MM-DD, exclusive (next cycle start)
  spentUsd: number;   // cycle-to-date
  // Where the cycle is heading: spent so far, plus a usual rest of today and a
  // usual day for each day left. spentUsd when there's too little history to
  // forecast (see projectionReliable).
  projectedUsd: number;
  // The forecast's likely range, one standard deviation either side, never
  // under spentUsd. Null when there's no forecast.
  projectedLowUsd: number | null;
  projectedHighUsd: number | null;
  pctUsed: number;      // spentUsd / budgetUsd * 100
  projectedPct: number; // projectedUsd / budgetUsd * 100
  daysElapsed: number;  // days into the cycle, including today
  daysInCycle: number;
  // False until the ledger holds two weeks of history to forecast from (a new
  // install, or a source only just begun). Then UIs say there's not enough
  // history yet, and `state` goes by actual spend against the budget alone.
  projectionReliable: boolean;
  // Coarse state for UI coloring: ok (<80% projected), warn (80-100%), over (>100%).
  // Without a forecast, derived from actual pctUsed alone.
  state: 'ok' | 'warn' | 'over';
};

export type BudgetSourceKey = 'claude' | 'copilot' | 'codex' | 'cursor';
export type SourceBudgetStatus = BudgetStatus & { key: BudgetSourceKey; label: string };
export type BudgetReport = BudgetStatus & { sources: SourceBudgetStatus[] };

const SOURCE_LABELS: Record<BudgetSourceKey, string> = {
  claude: 'Claude Code', copilot: 'Copilot', codex: 'Codex', cursor: 'Cursor',
};

// Pure: spend + forecast + budget + cycle position → the full status shape.
// Shared by the global budget and every per-source cap so the state logic
// can't diverge.
function computeStatus(
  spentUsd: number, budgetUsd: number, forecast: MonthForecast | null,
  daysElapsed: number, daysInCycle: number, cycleStart: string, cycleEnd: string,
): BudgetStatus {
  const projectedUsd = forecast ? forecast.usd : spentUsd;
  const projectedLowUsd = forecast ? forecast.lowUsd : null;
  const projectedHighUsd = forecast ? forecast.highUsd : null;
  const projectionReliable = forecast !== null;
  if (budgetUsd <= 0) {
    return { budgetUsd: 0, cycleStart, cycleEnd, spentUsd, projectedUsd, projectedLowUsd, projectedHighUsd, pctUsed: 0,
      projectedPct: 0, daysElapsed, daysInCycle, projectionReliable, state: 'ok' };
  }
  const pctUsed = round1((spentUsd / budgetUsd) * 100);
  const projectedPct = round1((projectedUsd / budgetUsd) * 100);
  // With a forecast, either an already-over cycle or one heading over trips the
  // state. Without one, only actual spend counts.
  const state: BudgetStatus['state'] = projectionReliable
    ? (pctUsed >= 100 || projectedPct > 100 ? 'over' : projectedPct >= 80 ? 'warn' : 'ok')
    : (pctUsed >= 100 ? 'over' : pctUsed >= 80 ? 'warn' : 'ok');
  return { budgetUsd, cycleStart, cycleEnd, spentUsd, projectedUsd, projectedLowUsd, projectedHighUsd, pctUsed,
    projectedPct, daysElapsed, daysInCycle, projectionReliable, state };
}

type Series = { daily: Map<string, number>; firstDate: string | null };

// Spend on each local day from `from` up to `to` (exclusive), and the first
// day the source holds any, for one source or all of them. Calls are sorted
// into the local day they were made on, like every other day in the app
// (rollups, the calendar, Today), Cursor's quarter hours too. The
// sources map to spend the same way as the per-harness overview
// (SOURCE_VALUES for usage_events; cursor-spend.ts for Cursor).
function spendSeries(db: DatabaseType.Database, key: BudgetSourceKey | 'all', from: string, to: string): Series {
  const daily = new Map<string, number>();
  const add = (d: string, u: number) => daily.set(d, (daily.get(d) ?? 0) + u);
  const firsts: string[] = [];
  if (key !== 'cursor') {
    const vals = key === 'all' ? [] : SOURCE_VALUES[key];   // fixed whitelist, no injection
    const inSource = vals.length ? `source IN (${vals.map(() => '?').join(',')})` : null;
    // A range on the timestamp index, not a filter on the local date (see local-day.ts).
    const { start, end } = localRange(from, to);
    const rows = db.prepare(
      `SELECT date(timestamp, 'localtime') AS d, SUM(estimated_cost_usd) AS u FROM usage_events
        WHERE timestamp >= ? AND timestamp < ? ${inSource ? `AND ${inSource}` : ''} GROUP BY d`
    ).all(start, end, ...vals) as { d: string; u: number }[];
    for (const r of rows) add(r.d, r.u);
    const first = (db.prepare(
      `SELECT date(MIN(timestamp), 'localtime') AS d FROM usage_events ${inSource ? `WHERE ${inSource}` : ''}`
    ).get(...vals) as { d: string | null }).d;
    if (first) firsts.push(first);
  }
  if (key === 'cursor' || key === 'all') {
    for (const r of cursorByDay(db, from, to)) add(r.d, r.u);
    const first = (db.prepare(`SELECT MIN(date) AS d FROM cursor_daily_cost WHERE usd > 0`).get() as { d: string | null }).d;
    if (first) firsts.push(first);
    const slot = (db.prepare(`SELECT date(MIN(at), 'localtime') AS d FROM cursor_slot_cost WHERE usd > 0`).get() as { d: string | null }).d;
    if (slot) firsts.push(slot);
  }
  return { daily, firstDate: firsts.length ? firsts.sort()[0]! : null };
}

export function buildBudget(
  db: DatabaseType.Database,
  // `today` (YYYY-MM-DD) is injectable for deterministic tests; production
  // leaves it undefined and we take the local day.
  opts: { budgetUsd: number | null; cycleStartDay: number; sourceBudgets?: SourceBudgets; today?: string }
): BudgetReport | null {
  const sb: SourceBudgets = opts.sourceBudgets ?? { claude: null, copilot: null, codex: null, cursor: null };
  const hasGlobal = !!opts.budgetUsd && opts.budgetUsd > 0;
  const configuredSources = (Object.keys(sb) as BudgetSourceKey[]).filter((k) => sb[k] && sb[k]! > 0);
  if (!hasGlobal && configuredSources.length === 0) return null;

  // Use the app's localtime "today" so the cycle lines up with the rest of the UI.
  const today = opts.today ?? localToday();
  const { cycleStart, cycleEnd, daysElapsed, daysInCycle } = cycleBounds(today, opts.cycleStartDay);
  // The forecast's history, and the whole cycle: the cycle starts at most a
  // month back, well inside the history, but take the earlier all the same.
  const historyFrom = addDays(today, -FORECAST_WEEKS * 7);
  const from = historyFrom < cycleStart ? historyFrom : cycleStart;

  const status = (key: BudgetSourceKey | 'all', budgetUsd: number): BudgetStatus => {
    const { daily, firstDate } = spendSeries(db, key, from, cycleEnd);
    let spent = 0;
    for (const [d, u] of daily) if (d >= cycleStart && d < cycleEnd) spent += u;
    const forecast = forecastCycle(daily, today, firstDate, { start: cycleStart, end: cycleEnd });
    return computeStatus(round2(spent), budgetUsd, forecast, daysElapsed, daysInCycle, cycleStart, cycleEnd);
  };

  // When there's no global budget we still return a report (for the source
  // caps); budgetUsd 0 signals "no global bar" to every UI.
  const global = status('all', hasGlobal ? opts.budgetUsd! : 0);
  const sources: SourceBudgetStatus[] = configuredSources.map((key) => ({ ...status(key, sb[key]!), key, label: SOURCE_LABELS[key] }));
  return { ...global, sources };
}

// Pure date math on a YYYY-MM-DD string. cycleStartDay is 1-28. The cycle is
// the [start, start+1 month) window containing `today`. Exported for tests.
export function cycleBounds(
  today: string,
  cycleStartDay: number
): { cycleStart: string; cycleEnd: string; daysElapsed: number; daysInCycle: number } {
  const day = Math.min(28, Math.max(1, Math.trunc(cycleStartDay)));
  const [y, m, d] = today.split('-').map((n) => parseInt(n, 10)) as [number, number, number];

  // Cycle start month/year: this month if we're at/after the reset day, else last month.
  let sy = y;
  let sm = m; // 1-12
  if (d < day) {
    sm -= 1;
    if (sm === 0) { sm = 12; sy -= 1; }
  }
  const cycleStart = ymd(sy, sm, day);

  let ey = sy;
  let em = sm + 1;
  if (em === 13) { em = 1; ey += 1; }
  const cycleEnd = ymd(ey, em, day);

  const daysInCycle = daysBetween(cycleStart, cycleEnd);
  const daysElapsed = daysBetween(cycleStart, today) + 1; // inclusive of today
  return { cycleStart, cycleEnd, daysElapsed, daysInCycle };
}

function ymd(y: number, m: number, d: number): string {
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

// Whole days from a→b (b assumed >= a). UTC midnight avoids DST off-by-one.
function daysBetween(a: string, b: string): number {
  const [ay, am, ad] = a.split('-').map(Number) as [number, number, number];
  const [by, bm, bd] = b.split('-').map(Number) as [number, number, number];
  const ms = Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad);
  return Math.round(ms / 86_400_000);
}

function round2(n: number): number { return Math.round(n * 100) / 100; }
function round1(n: number): number { return Math.round(n * 10) / 10; }
