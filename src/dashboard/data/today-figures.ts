import type DatabaseType from 'better-sqlite3';
import type { ToolKey } from '../client/payload-types.js';
import { TOOL_KEYS } from '../lib/tools.js';
import { cursorUsd } from './cursor-spend.js';
import { eventsVisiblePredicate, hiddenFeatureKeys } from '../lib/hidden-projects.js';
import type { BudgetReport, BudgetStatus } from './budget.js';
import type { ClaudeLimits, LimitWindow } from '../../services/claude-limits.js';

// The figures under Today's masthead. Each one carries its comparison, so no
// number stands alone: this week against last week by the same moment, the
// month against last month by the same day (or the budget, with its
// forecast), and each plan limit against a steady pace through its window.

const HOUR_MS = 3_600_000;

export type Gauge = {
  /** Share used, 0–100. */
  pct: number;
  /** Where a steady pace would be now, 0–100. */
  pace: number | null;
  /** The forecast at the window's end, 0–100+, drawn hatched past `pct`. */
  forecast: number | null;
};

export type TodayFigures = {
  /** Each tool with spend this week or this month (or budget cycle), in the order they're listed everywhere. */
  tools: Array<{ key: ToolKey; weekUsd: number; monthUsd: number }>;
  week: { usd: number; lastWeekUsd: number; weekday: string };
  month: {
    label: string;          // "December", or "This cycle" for a budget that doesn't start on the 1st
    usd: number;
    /** `forecast` is the budget's: Spend's forecast for the month, hidden projects counted; null without enough history. resetsOn: the day the next cycle starts, YYYY-MM-DD. */
    budget: { usd: number; forecast: { usd: number; lowUsd: number; highUsd: number } | null; resetsOn: string; gauge: Gauge } | null;
    lastMonth: { label: string; usd: number } | null;
  };
  weekly: { gauge: Gauge; resetsAt: string | null; stale: boolean; fetchedAt: string | null } | null;
  session: { gauge: Gauge; resetsAt: string | null } | null;
};

const WINDOW_MS = { weekly: 7 * 24 * HOUR_MS, session: 5 * HOUR_MS } as const;

export function buildTodayFigures(
  db: DatabaseType.Database,
  opts: { now?: Date; hidden?: string[]; budget?: BudgetReport | null; limits?: ClaudeLimits | null } = {},
): TodayFigures {
  const now = opts.now ?? new Date();
  const hidden = opts.hidden ?? [];
  const visible = eventsVisiblePredicate(hidden, hiddenFeatureKeys(db, hidden));
  const calls = (from: Date, to: Date, where: string): number =>
    (db
      .prepare(`SELECT COALESCE(SUM(estimated_cost_usd), 0) AS usd FROM usage_events WHERE timestamp >= ? AND timestamp < ? AND ${where}`)
      .get(from.toISOString(), to.toISOString()) as { usd: number }).usd;
  const sum = (from: Date, to: Date): number => round2(calls(from, to, visible) + cursorUsd(db, from, to));
  // Codex's and Copilot's are spelled out, so their own indexes answer
  // (sources.ts); Claude Code's is what's left of the calls.
  const byTool = (from: Date, to: Date, where: string): Record<ToolKey, number> => {
    const codex = calls(from, to, `source = 'codex' AND ${where}`);
    const copilot = calls(from, to, `source = 'copilot' AND ${where}`);
    return { claude: Math.max(0, calls(from, to, where) - codex - copilot), codex, copilot, cursor: cursorUsd(db, from, to) };
  };

  // Weeks start on Monday. Last week is read to the same moment.
  const mondayOffset = (now.getDay() + 6) % 7;
  const weekStart = new Date(now.getFullYear(), now.getMonth(), now.getDate() - mondayOffset);
  const week = {
    usd: sum(weekStart, now),
    lastWeekUsd: sum(shiftDays(weekStart, -7), shiftDays(now, -7)),
    weekday: now.toLocaleDateString('en-US', { weekday: 'long' }),
  };

  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
  const monthLabel = now.toLocaleDateString('en-US', { month: 'long' });
  const b = opts.budget ?? null;
  let month: TodayFigures['month'];
  let monthTools: Record<ToolKey, number>;
  if (b && b.budgetUsd > 0) {
    // The budget's own cycle and spend, so this agrees with Settings and the menu bar.
    month = {
      label: b.cycleStart.endsWith('-01') ? monthLabel : 'This cycle',
      usd: round2(b.spentUsd),
      budget: budgetFigure(b, now),
      lastMonth: null,
    };
    // A budget counts hidden projects too, so its tools do: they add up to it.
    monthTools = byTool(new Date(`${b.cycleStart}T00:00:00`), new Date(`${b.cycleEnd}T00:00:00`), '1=1');
  } else {
    const prevStart = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const prevEnd = monthStart;
    const sameMoment = new Date(Math.min(prevStart.getTime() + (now.getTime() - monthStart.getTime()), prevEnd.getTime()));
    month = {
      label: monthLabel,
      usd: sum(monthStart, now),
      budget: null,
      lastMonth: { label: prevStart.toLocaleDateString('en-US', { month: 'long' }), usd: sum(prevStart, sameMoment) },
    };
    monthTools = byTool(monthStart, now, visible);
  }

  const limits = opts.limits ?? null;
  const weekly = limits?.weekly
    ? { gauge: limitGauge(limits.weekly, WINDOW_MS.weekly, now), resetsAt: limits.weekly.resetsAt, stale: limits.stale, fetchedAt: limits.fetchedAt }
    : null;
  const session = limits?.session ? { gauge: limitGauge(limits.session, WINDOW_MS.session, now), resetsAt: limits.session.resetsAt } : null;

  const weekTools = byTool(weekStart, now, visible);
  const tools = TOOL_KEYS
    .map((key) => ({ key, weekUsd: round2(weekTools[key]), monthUsd: round2(monthTools[key]) }))
    .filter((t) => t.weekUsd > 0 || t.monthUsd > 0);

  return { tools, week, month, weekly, session };
}

/** A budget (overall or one source's) as a gauge: spend so far, a steady pace through the cycle, and the forecast. */
export function budgetFigure(b: BudgetStatus, now: Date): NonNullable<TodayFigures['month']['budget']> {
  const elapsed = b.daysInCycle > 0 ? ((b.daysElapsed - 1 + dayFraction(now)) / b.daysInCycle) * 100 : null;
  return {
    usd: b.budgetUsd,
    forecast: b.projectionReliable
      ? { usd: b.projectedUsd, lowUsd: b.projectedLowUsd ?? b.projectedUsd, highUsd: b.projectedHighUsd ?? b.projectedUsd }
      : null,
    resetsOn: b.cycleEnd,
    gauge: {
      pct: clampPct(b.pctUsed),
      pace: elapsed === null ? null : clampPct(elapsed),
      forecast: b.projectionReliable ? Math.max(b.pctUsed, b.projectedPct) : null,
    },
  };
}

/** A plan limit as a gauge: use so far, and where a steady pace through the window would be now. */
export function limitGauge(w: LimitWindow, windowMs: number, now: Date): Gauge {
  let pace: number | null = null;
  if (w.resetsAt) {
    const left = Date.parse(w.resetsAt) - now.getTime();
    if (Number.isFinite(left) && left >= 0 && left <= windowMs) pace = clampPct(((windowMs - left) / windowMs) * 100);
  }
  return { pct: clampPct(w.pct), pace, forecast: null };
}

function dayFraction(now: Date): number {
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  return (now.getTime() - midnight) / (24 * HOUR_MS);
}

function shiftDays(d: Date, days: number): Date {
  const out = new Date(d);
  out.setDate(out.getDate() + days);
  return out;
}

function clampPct(n: number): number {
  return Math.max(0, Math.min(100, Math.round(n * 10) / 10));
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
