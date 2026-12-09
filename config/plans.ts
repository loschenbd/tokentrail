// Claude subscription plans, for the plan-fit verdict.
//
// Prices are list prices in USD a month. `weeklyScale` is each plan's weekly
// limit relative to Pro's. Anthropic doesn't publish the limits, and the
// multipliers have moved more than once, so these are the plans' own names
// (Max was "Max 5x", Ultra was "Max 20x" until 2026-10-30), not
// measurements. A larger Ultra multiplier makes a smaller plan look harder
// to fit, which keeps the "a smaller plan would likely do" hint cautious.
//
// Override or add plans in config.json:
//   "plans": [{ "name": "Ultra", "usdPerMonth": 200, "weeklyScale": 10 }]

export type PlanSpec = {
  name: string;
  usdPerMonth: number;
  weeklyScale: number;
};

export const DEFAULT_PLANS: PlanSpec[] = [
  { name: 'Pro', usdPerMonth: 20, weeklyScale: 1 },
  { name: 'Max', usdPerMonth: 100, weeklyScale: 5 },
  { name: 'Ultra', usdPerMonth: 200, weeklyScale: 20 },
];
