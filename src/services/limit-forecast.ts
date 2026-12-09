import type DatabaseType from 'better-sqlite3';
import type { ClaudeLimits } from './claude-limits.js';
import { readingsSince, type LimitReading } from './limit-readings.js';

// Where the weekly limit is heading, from the pace so far. Two paces: the
// average since the window opened, which is steady, and the last day's,
// which notices a busy stretch sooner. Both are straight-line projections:
// estimates, not Anthropic's numbers.

const HOUR = 3_600_000;
const WEEK = 7 * 24 * HOUR;
const MIN_ELAPSED_MS = 6 * HOUR;    // a week's pace from less than this is noise
const RECENT_MS = 24 * HOUR;
const RECENT_MIN_MS = 20 * HOUR;    // the "last day" reading may be this recent at most
const SAME_WINDOW_MS = HOUR;        // resets_at wobbles by seconds between readings
const MIN_PCT_FOR_USD = 5;

export type PaceProjection = {
  pctPerDay: number;
  // Where the window ends at this pace (may pass 100).
  projectedPct: number;
  // When it reaches 100% at this pace, if before the reset.
  runsOutAt: string | null;
};

export type WeeklyForecast = {
  windowStart: string;
  resetsAt: string;
  pct: number;
  // Since the window opened; null in its first six hours.
  week: PaceProjection | null;
  // Over about the last day; null until a reading that old exists.
  recent: PaceProjection | null;
  // Estimated API-priced Claude Code spend in this window, and per point
  // of the limit Claude Code used.
  windowCostUsd: number | null;
  usdPerPct: number | null;
  // Points of the weekly limit Claude Code used, from Anthropic's product
  // breakdown. Null when the response had none; usdPerPct then divides by
  // the whole week, which also counts claude.ai, and is a lower bound.
  claudeCodePct: number | null;
};

function project(pct: number, perHour: number, now: number, reset: number): PaceProjection {
  const projectedPct = pct + perHour * Math.max(0, (reset - now) / HOUR);
  let runsOutAt: string | null = null;
  if (pct >= 100) runsOutAt = new Date(now).toISOString();
  else if (perHour > 0 && projectedPct > 100) runsOutAt = new Date(now + ((100 - pct) / perHour) * HOUR).toISOString();
  return { pctPerDay: perHour * 24, projectedPct, runsOutAt };
}

export function weeklyForecast(input: {
  now: number;
  weekly: { pct: number; resetsAt: string | null } | null;
  // The weekly window's readings, oldest first (any window; others are skipped).
  readings: LimitReading[];
  windowCostUsd?: number | null;
  // Claude Code's share of the week's usage, 0–100, when known.
  claudeCodeShare?: number | null;
}): WeeklyForecast | null {
  const { now, weekly } = input;
  if (!weekly?.resetsAt) return null;
  const reset = Date.parse(weekly.resetsAt);
  if (!Number.isFinite(reset) || reset <= now) return null;
  const start = reset - WEEK;
  const elapsed = now - start;

  const week = elapsed >= MIN_ELAPSED_MS ? project(weekly.pct, weekly.pct / (elapsed / HOUR), now, reset) : null;

  let recent: PaceProjection | null = null;
  const target = now - RECENT_MS;
  let best: LimitReading | null = null;
  for (const r of input.readings) {
    if (!r.resetsAt || Math.abs(Date.parse(r.resetsAt) - reset) > SAME_WINDOW_MS) continue;
    const t = Date.parse(r.fetchedAt);
    if (now - t < RECENT_MIN_MS) continue;
    if (!best || Math.abs(t - target) < Math.abs(Date.parse(best.fetchedAt) - target)) best = r;
  }
  if (best) {
    const hours = (now - Date.parse(best.fetchedAt)) / HOUR;
    recent = project(weekly.pct, Math.max(0, weekly.pct - best.pct) / hours, now, reset);
  }

  const cost = input.windowCostUsd ?? null;
  const share = input.claudeCodeShare ?? null;
  const claudeCodePct = share !== null ? (weekly.pct * share) / 100 : null;
  const points = claudeCodePct ?? weekly.pct;
  return {
    windowStart: new Date(start).toISOString(),
    resetsAt: new Date(reset).toISOString(),
    pct: weekly.pct,
    week,
    recent,
    windowCostUsd: cost,
    usdPerPct: cost !== null && points >= MIN_PCT_FOR_USD ? cost / points : null,
    claudeCodePct,
  };
}

/** Estimated Claude Code spend since `sinceIso`. */
export function claudeCodeCostSince(db: DatabaseType.Database, sinceIso: string): number {
  return (
    db
      .prepare(`SELECT COALESCE(SUM(estimated_cost_usd), 0) AS c FROM usage_events WHERE source = 'jsonl' AND timestamp >= ?`)
      .get(sinceIso) as { c: number }
  ).c;
}

export type LimitsWithForecast = ClaudeLimits & { forecast: WeeklyForecast | null };

/** The limits with a weekly forecast from the stored readings. Never throws. */
export function withWeeklyForecast(db: DatabaseType.Database, limits: ClaudeLimits, now: number): LimitsWithForecast {
  try {
    const reset = limits.weekly?.resetsAt ? Date.parse(limits.weekly.resetsAt) : NaN;
    if (!Number.isFinite(reset)) return { ...limits, forecast: null };
    const start = new Date(reset - WEEK).toISOString();
    const forecast = weeklyForecast({
      now,
      weekly: limits.weekly,
      readings: readingsSince(db, 'weekly', start),
      windowCostUsd: claudeCodeCostSince(db, start),
      claudeCodeShare: limits.breakdown?.find((s) => s.key === 'claude_code')?.pct ?? null,
    });
    return { ...limits, forecast };
  } catch {
    return { ...limits, forecast: null };
  }
}
