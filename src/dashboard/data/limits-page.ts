import type { ClaudeLimits, LimitWindow, ProductShare, UsageCredits } from '../../services/claude-limits.js';
import type { WeeklyForecast } from '../../services/limit-forecast.js';
import type { BudgetReport, BudgetStatus } from './budget.js';
import { budgetFigure, limitGauge, type Gauge, type TodayFigures } from './today-figures.js';

// The Limits page's figures: each plan limit as a gauge with a steady-pace
// tick (the weekly one also hatched out to where this week's pace ends it),
// the budget and any per-source budgets with their forecast, and what came
// with the limits (usage credits, each product's share of the week).

const HOUR_MS = 3_600_000;
const WEEK_MS = 7 * 24 * HOUR_MS;
const SESSION_MS = 5 * HOUR_MS;

export type LimitRow = {
  kind: 'weekly' | 'session' | 'model';
  /** "Weekly limit", "5-hour window", or a model's weekly cap by the model's name ("Fable"). */
  name: string;
  gauge: Gauge;
  resetsAt: string | null;
  /** Weekly only: where the window ends at the pace since it opened, and at the last day's; when each runs out, if before the reset. */
  forecast: {
    pct: number;
    runsOutAt: string | null;
    recentPct: number | null;
    recentRunsOutAt: string | null;
  } | null;
};

export type BudgetRow = {
  /** "December budget", "This cycle’s budget", "Cursor budget". */
  name: string;
  spentUsd: number;
  figure: NonNullable<TodayFigures['month']['budget']>;
};

export type LimitsPageVM = {
  now: Date;
  /** Null when no limits are read: turned off, signed out, or never fetched. */
  read: { plan: string | null; fetchedAt: string | null; stale: boolean; note: string | null } | null;
  weekly: LimitRow | null;
  session: LimitRow | null;
  /** Per-model weekly caps. */
  models: LimitRow[];
  breakdown: ProductShare[] | null;
  credits: UsageCredits | null;
  /** What a point of the weekly limit bought this week, at API prices; null until there's enough use to divide by. */
  usdPerPoint: number | null;
  /** True when usdPerPoint divides by the whole week (no product breakdown), so it reads low. */
  usdPerPointWholeWeek: boolean;
  budget: BudgetRow | null;
  sources: BudgetRow[];
};

export function buildLimitsPage(opts: {
  now?: Date;
  limits?: (ClaudeLimits & { forecast?: WeeklyForecast | null }) | null;
  budget?: BudgetReport | null;
}): LimitsPageVM {
  const now = opts.now ?? new Date();
  const l = opts.limits ?? null;
  const read = l && (l.weekly || l.session || l.models.length > 0)
    ? { plan: l.plan, fetchedAt: l.fetchedAt, stale: l.stale, note: l.note }
    : null;
  const forecast = l?.forecast ?? null;
  const weekly = read && l?.weekly ? weeklyRow(l.weekly, forecast, now) : null;
  const session = read && l?.session ? row('session', '5-hour window', l.session, SESSION_MS, now) : null;
  const models = read ? (l?.models ?? []).map((m) => row('model', m.label, m, WEEK_MS, now)) : [];

  const b = opts.budget ?? null;
  const budget = b && b.budgetUsd > 0
    ? { name: `${b.cycleStart.endsWith('-01') ? monthName(now) : 'This cycle’s'} budget`, spentUsd: round2(b.spentUsd), figure: budgetFigure(b, now) }
    : null;
  const sources = (b?.sources ?? [])
    .filter((s) => s.budgetUsd > 0)
    .map((s) => sourceRow(`${s.label} budget`, s, now));

  return {
    now,
    read,
    weekly,
    session,
    models,
    breakdown: read ? l?.breakdown ?? null : null,
    credits: read ? l?.credits ?? null : null,
    usdPerPoint: forecast?.usdPerPct ?? null,
    usdPerPointWholeWeek: forecast !== null && forecast.usdPerPct !== null && forecast.claudeCodePct === null,
    budget,
    sources,
  };
}

function row(kind: LimitRow['kind'], name: string, w: LimitWindow, windowMs: number, now: Date): LimitRow {
  return { kind, name, gauge: limitGauge(w, windowMs, now), resetsAt: w.resetsAt, forecast: null };
}

function weeklyRow(w: LimitWindow, f: WeeklyForecast | null, now: Date): LimitRow {
  const r = row('weekly', 'Weekly limit', w, WEEK_MS, now);
  // withWeeklyForecast reads the forecast from this same window; it has no
  // week's pace in the window's first six hours.
  const week = f?.week ?? null;
  if (!week) return r;
  const recent = f!.recent;
  return {
    ...r,
    gauge: { ...r.gauge, forecast: Math.max(r.gauge.pct, round1(week.projectedPct)) },
    forecast: {
      pct: round1(week.projectedPct),
      runsOutAt: week.runsOutAt,
      recentPct: recent ? round1(recent.projectedPct) : null,
      recentRunsOutAt: recent?.runsOutAt ?? null,
    },
  };
}

function sourceRow(name: string, s: BudgetStatus, now: Date): BudgetRow {
  return { name, spentUsd: round2(s.spentUsd), figure: budgetFigure(s, now) };
}

function monthName(now: Date): string {
  return now.toLocaleDateString('en-US', { month: 'long' });
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
