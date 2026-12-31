import { thin, toolAdds, type DayTrail } from './day-trail.js';
import type { ToolKey } from '../client/payload-types.js';
import { TOOL_LABELS } from '../lib/tools.js';
import type { LimitRow, LimitsPageVM } from './limits-page.js';
import type { RailFindings } from './today-rail.js';
import { money } from '../ui/day-trail-svg.js';
import { near } from '../ui/month-trail-svg.js';
import { pastUsualDay, projectionAdds } from '../render/today-head.js';
import { paceVs, readText } from '../render/limits.js';
import { dayTime, resetDay, resets } from '../render/gauge.js';
import { findingFigure } from '../render/finding-row.js';

export { thin };

// The menu-bar glance (review §2.12): one question per row. What did today
// cost and where is it heading, how close is a limit, is a cache about to
// lapse, and the one finding worth a look. The words are written here, by
// the code that writes Today and Limits, so the app only draws them.

export type GlanceGauge = {
  key: 'weekly' | 'session' | 'budget';
  /** "Weekly", "5-hour", "Budget". */
  label: string;
  /** Used, where a steady pace would be now, and the forecast at the end (hatched), 0–100+. */
  pct: number;
  pace: number | null;
  forecast: number | null;
  /** The figure at the row's end: "41%", or "$560" for the budget. */
  figure: string;
  /** "6 points under pace", or the budget's "heading for about $940"; warm when `over`. */
  vsPace: { text: string; over: boolean } | null;
  /** "resets Mon 09:00", "resets at 15:10", "resets Fri 1 Jan"; empty when unknown. */
  resets: string;
  /** A warning under the row: "At this week’s pace it runs out Sun 12:25." */
  warn: string | null;
};

export type Glance = {
  /** Today so far, the trail's own total, so the figure and the sparkline agree. */
  todayUsd: number;
  /** "On pace for about $310. A usual Thursday ends near $220." */
  sentence: string;
  /** For the sparkline: today's running total against a usual same weekday's middle half. */
  trail: {
    nowH: number;
    /** [hour, running total] each quarter hour from midnight, then now. */
    line: Array<[number, number]>;
    /** Running totals at hours 0..24 (25 each). */
    band: { p25: number[]; p75: number[] } | null;
    /** Where today ends if the rest goes the usual way; null when that adds nothing. */
    projection: number | null;
    /** The range today is likely to end in, drawn as a fan; null without a projection. */
    fan: { low: number; high: number } | null;
  };
  /** Each tool with spend today, most first: its row and its line. Empty when
   *  only one has any, which the total already says. */
  tools: Array<{
    key: ToolKey;
    label: string;
    usd: number;
    /** Its share of today, 0–100. */
    share: number;
    line: Array<[number, number]>;
    /** Where it's likely to end today; null when that adds under 5 cents. */
    projection: { usd: number; low: number; high: number } | null;
  }>;
  /** The weekly limit and the 5-hour window; the budget when no limits are read. */
  gauges: GlanceGauge[];
  /** "Limits as of 09:05; the last read failed", when they're stale. */
  limitsNote: string | null;
  /** The finding Today's rail leads with, and how many are open. Null when none is. */
  finding: {
    title: string;
    figure: string | null;
    /** A dashboard path ("/session/…"), for the app to put its own base URL on. */
    path: string;
    /** "3 open", "1 new". */
    aside: string;
  } | null;
};

export function buildGlance(input: {
  trail: DayTrail;
  limits: LimitsPageVM;
  findings: RailFindings;
  now: Date;
}): Glance {
  const { trail, limits: vm, findings, now } = input;
  const gauges: GlanceGauge[] = [];
  if (vm.weekly) gauges.push(limitGauge(vm.weekly, 'Weekly', now));
  if (vm.session) gauges.push(limitGauge(vm.session, '5-hour', now));
  if (gauges.length === 0 && vm.budget) {
    const f = vm.budget.figure;
    gauges.push({
      key: 'budget',
      label: 'Budget',
      pct: f.gauge.pct,
      pace: f.gauge.pace,
      forecast: f.gauge.forecast,
      figure: money(vm.budget.spentUsd),
      vsPace: f.forecast
        ? { text: `heading for about ${near(f.forecast.usd)} of ${money(f.usd)}`, over: f.forecast.usd > f.usd }
        : { text: `of ${money(f.usd)}`, over: false },
      resets: resetDay(f.resetsOn) ? `resets ${resetDay(f.resetsOn)}` : '',
      warn: null,
    });
  }
  const top = findings.items[0];
  const spent = trail.tools.filter((t) => t.totalUsd > 0);
  return {
    todayUsd: trail.totalUsd,
    sentence: glanceSentence(trail),
    trail: {
      nowH: Math.round(trail.nowH * 1000) / 1000,
      line: thin(trail.line, trail.nowH),
      band: trail.band ? { p25: trail.band.p25, p75: trail.band.p75 } : null,
      projection: projectionAdds(trail) ? trail.projection!.usd : null,
      fan: projectionAdds(trail) ? { low: trail.projection!.low, high: trail.projection!.high } : null,
    },
    tools: spent.length < 2 ? [] : spent.map((t) => ({
      key: t.key,
      label: TOOL_LABELS[t.key],
      usd: t.totalUsd,
      share: trail.totalUsd > 0 ? Math.round((t.totalUsd / trail.totalUsd) * 1000) / 10 : 0,
      line: thin(t.line, trail.nowH),
      projection: toolAdds(t) ? t.projection : null,
    })),
    gauges,
    limitsNote: vm.read?.stale && gauges.some((g) => g.key !== 'budget') ? readText(vm) : null,
    finding: top && top.href
      ? {
          title: top.title,
          figure: findingFigure(top)?.text ?? null,
          path: top.href,
          aside: findings.fresh > 0 ? `${findings.fresh} new` : `${findings.active} open`,
        }
      : null,
  };
}

/** Where today is heading, against a usual same weekday, in a sentence or two. */
export function glanceSentence(t: DayTrail): string {
  const end = t.band ? t.band.median[24]! : null;
  const usual = end === null ? null : end < 1 ? `A usual ${t.weekday} spends under $1.` : `A usual ${t.weekday} ends near ${near(end)}.`;
  if (t.projection && projectionAdds(t)) return [`On pace for about ${near(t.projection.usd)}.`, usual].filter(Boolean).join(' ');
  if (pastUsualDay(t)) return `Already past a usual ${t.weekday}${end !== null && end >= 1 ? `, which ends near ${near(end)}` : ''}.`;
  if (t.totalUsd <= 0) return usual ? `Nothing spent yet. ${usual}` : 'Nothing spent yet today.';
  return usual ?? `Not enough ${t.weekday}s in the ledger yet to say what’s usual.`;
}

function limitGauge(r: LimitRow, label: string, now: Date): GlanceGauge {
  const p = paceVs(r);
  return {
    key: r.kind === 'session' ? 'session' : 'weekly',
    label,
    pct: r.gauge.pct,
    pace: r.gauge.pace,
    forecast: r.gauge.forecast,
    figure: `${Math.round(r.gauge.pct)}%`,
    vsPace: p ? { text: p.text, over: p.cls === 'up' } : null,
    resets: resets(r.resetsAt, now) || (r.kind === 'session' ? 'no window open' : ''),
    // Only a run-out is worth a line here, and the line above says when it
    // resets; where the week ends otherwise is on Limits.
    warn: r.kind === 'weekly' && r.forecast?.runsOutAt
      ? `At this week’s pace it runs out ${dayTime(r.forecast.runsOutAt, now)}.`
      : null,
  };
}
