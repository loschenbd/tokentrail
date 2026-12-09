import type DatabaseType from 'better-sqlite3';
import type { PlanSpec } from '../../config/plans.js';
import { getConfig } from '../lib/config.js';
import { latestExtras } from './limit-readings.js';
import { claudeCodeCostSince } from './limit-forecast.js';
import { meterAudit } from './meter-audit.js';

// The plan-fit verdict: is the Claude plan the right size, judged only from
// your own headroom. It compares what Claude Code's use would cost at API
// list prices with the plan's price, and the weekly peaks with what a
// neighbouring plan's (notional) limit would allow. Anthropic publishes
// neither the limits nor the token weights, so the hint stays cautious: it
// says "would likely have", never promises a saving, and every figure is an
// estimate.

export type PlanFitVerdict =
  | 'no_plan'          // no subscription read yet
  | 'unknown_plan'     // the plan has no price in config
  | 'not_enough_data'  // fewer than two finished weeks
  | 'at_limit'         // hit the weekly limit in 2 of the last 4 finished weeks
  | 'smaller_may_fit'  // every week would have fit a smaller plan with room to spare
  | 'api_cheaper'      // API list prices would have cost less than the plan
  | 'fits';

export type PlanFitWeek = { resetsAt: string; pct: number; costUsd: number; closed: boolean };

export type PlanFit = {
  estimated: true;
  planName: string | null;      // as Claude Code's login reports it
  plan: PlanSpec | null;        // its entry in config
  windowDays: number;
  apiEquivalentUsd: number;     // Claude Code over windowDays, at API list prices
  valueMultiple: number | null; // apiEquivalentUsd over the plan's monthly price
  weeks: PlanFitWeek[];         // newest first; the open week has closed: false
  closedWeeks: number;
  busiestPct: number | null;    // every week shown, the open one included
  medianPct: number | null;     // finished weeks
  weeksOver90: number;
  weeksAtLimit: number;
  claudeCodeShare: number | null; // Claude Code's share of the latest week
  smaller: { plan: PlanSpec; busiestPct: number } | null; // the busiest week on its notional limit
  larger: PlanSpec | null;
  verdict: PlanFitVerdict;
  summary: string;
  caveats: string[];
};

const WINDOW_DAYS = 30;
const AT_LIMIT_PCT = 99.5;
const NEAR_PCT = 90;
const FIT_CEILING_PCT = 80;     // a smaller plan "fits" only with this much room
const MIN_WEEKS = 2;
const MIN_WEEKS_FOR_SMALLER = 4;
const RECENT_WEEKS = 4;

// Readings stored before the 2026-10-30 rename say "Max 20x" / "Max 5x".
const LEGACY_NAMES: Record<string, string> = { 'max 20x': 'ultra', 'max 5x': 'max' };

export function findPlan(name: string | null, plans: PlanSpec[]): PlanSpec | null {
  if (!name) return null;
  const key = name.trim().toLowerCase();
  const want = LEGACY_NAMES[key] ?? key;
  return plans.find((p) => p.name.toLowerCase() === want) ?? null;
}

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

function money(n: number): string {
  return n >= 100 ? `$${Math.round(n).toLocaleString('en-US')}` : `$${n.toFixed(2)}`;
}

function times(n: number): string {
  return `${n >= 10 ? Math.round(n) : n.toFixed(1)}×`;
}

const pct = (n: number): string => `${Math.round(n)}%`;

export function planFit(
  db: DatabaseType.Database,
  opts: { now?: number; weeks?: number; plans?: PlanSpec[]; configuredPlan?: string | null } = {},
): PlanFit {
  const now = opts.now ?? Date.now();
  const cfg = opts.plans && opts.configuredPlan !== undefined ? null : getConfig();
  const plans = opts.plans ?? cfg!.plans;
  // The login's plan wins; config's claudePlan covers a login not read yet.
  const planName = latestExtras(db)?.plan ?? (opts.configuredPlan !== undefined ? opts.configuredPlan : cfg!.claudePlan);
  const plan = findPlan(planName, plans);

  const apiEquivalentUsd = claudeCodeCostSince(db, new Date(now - WINDOW_DAYS * 86_400_000).toISOString());
  const valueMultiple = plan ? apiEquivalentUsd / plan.usdPerMonth : null;

  const audit = meterAudit(db, { now, weeks: opts.weeks ?? 8 });
  const weeks: PlanFitWeek[] = audit.weeks.map((w) => ({ resetsAt: w.resetsAt, pct: w.pct, costUsd: w.costUsd, closed: w.closed }));
  const closed = weeks.filter((w) => w.closed);
  const busiestPct = weeks.length ? Math.max(...weeks.map((w) => w.pct)) : null;
  const medianPct = median(closed.map((w) => w.pct));
  const weeksOver90 = weeks.filter((w) => w.pct >= NEAR_PCT).length;
  const weeksAtLimit = weeks.filter((w) => w.pct >= AT_LIMIT_PCT).length;
  // An open week that already hit the limit counts: it can't come back down.
  const recentAtLimit = [...weeks.filter((w) => !w.closed && w.pct >= AT_LIMIT_PCT), ...closed.slice(0, RECENT_WEEKS)]
    .filter((w) => w.pct >= AT_LIMIT_PCT).length;
  const claudeCodeShare = audit.weeks[0]?.claudeCodeShare ?? null;

  const idx = plan ? plans.indexOf(plan) : -1;
  const smallerPlan = idx > 0 ? plans[idx - 1]! : null;
  const larger = idx >= 0 && idx < plans.length - 1 ? plans[idx + 1]! : null;
  const smaller = plan && smallerPlan && busiestPct !== null
    ? { plan: smallerPlan, busiestPct: busiestPct * (plan.weeklyScale / smallerPlan.weeklyScale) }
    : null;

  const value = `Claude Code's last ${WINDOW_DAYS} days come to about ${money(apiEquivalentUsd)} at API prices`;
  let verdict: PlanFitVerdict;
  let summary: string;
  if (!planName) {
    verdict = 'no_plan';
    summary = `No Claude subscription read yet: the daemon reads it from Claude Code's login when it checks your limits `
      + `(or set "claudePlan" in config). ${value}.`;
  } else if (!plan) {
    verdict = 'unknown_plan';
    summary = `Your plan, ${planName}, has no price in config; add it under "plans" to compare. ${value}.`;
  } else if (closed.length < MIN_WEEKS) {
    verdict = 'not_enough_data';
    summary = `The verdict needs ${MIN_WEEKS} finished weeks of limit readings; Tokentrail has ${closed.length}. `
      + (busiestPct !== null ? `So far the busiest week used ${pct(busiestPct)} of the limit. ` : '')
      + `${value}, ${times(valueMultiple!)} the plan's ${money(plan.usdPerMonth)}.`;
  } else if (recentAtLimit >= 2) {
    verdict = 'at_limit';
    const n = Math.min(RECENT_WEEKS, closed.length);
    summary = `You reached the weekly limit in ${recentAtLimit} of the last ${n} weeks.`
      + (larger
        ? ` ${larger.name} (${money(larger.usdPerMonth)} a month, a weekly limit notionally ${times(larger.weeklyScale / plan.weeklyScale)} as large) or usage credits would cover those weeks.`
        : ` On ${plan.name}, usage credits are the way past it.`);
  } else if (smaller && closed.length >= MIN_WEEKS_FOR_SMALLER && smaller.busiestPct <= FIT_CEILING_PCT) {
    verdict = 'smaller_may_fit';
    summary = `Your busiest of the last ${weeks.length} weeks used ${pct(busiestPct!)} of the limit. `
      + `On ${smaller.plan.name}'s notional limit that is about ${pct(smaller.busiestPct)}, so ${smaller.plan.name} `
      + `would likely have covered every week, for ${money(plan.usdPerMonth - smaller.plan.usdPerMonth)} less a month.`;
  } else if (apiEquivalentUsd < plan.usdPerMonth) {
    verdict = 'api_cheaper';
    summary = `${value}, less than ${plan.name}'s ${money(plan.usdPerMonth)}. Paying API prices would have cost less, `
      + `if Claude Code is all you use the plan for`
      + (claudeCodeShare !== null ? ` (it was ${pct(claudeCodeShare)} of this week's use).` : '.');
  } else {
    verdict = 'fits';
    summary = `${plan.name} fits: your busiest of the last ${weeks.length} weeks used ${pct(busiestPct!)} of the limit, `
      + `and ${value}, ${times(valueMultiple!)} the ${money(plan.usdPerMonth)} price.`;
  }

  const scales = plans.map((p) => `${p.name} ${p.weeklyScale}×`).join(', ');
  const caveats = [
    'Estimated: API list prices for the same tokens, not a bill anyone sends.',
    'Claude Code on this Mac only; the plan also covers claude.ai and other devices.',
    `Plan limits are unpublished; neighbouring plans are compared with the multipliers in config (${scales}).`,
  ];

  return {
    estimated: true,
    planName,
    plan,
    windowDays: WINDOW_DAYS,
    apiEquivalentUsd,
    valueMultiple,
    weeks,
    closedWeeks: closed.length,
    busiestPct,
    medianPct,
    weeksOver90,
    weeksAtLimit,
    claudeCodeShare,
    smaller,
    larger,
    verdict,
    summary,
    caveats,
  };
}
