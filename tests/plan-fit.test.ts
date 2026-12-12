import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { findPlan, planFit } from '../src/services/plan-fit.js';
import { normalizePlans } from '../src/lib/config.js';
import { DEFAULT_PLANS } from '../config/plans.js';
import { renderPlanFit } from '../src/commands/plan.js';
import { renderPlanFitCard } from '../src/dashboard/render/meter.js';
import { renderLimits } from '../src/dashboard/render/limits.js';
import { buildLimitsPage } from '../src/dashboard/data/limits-page.js';
import { meterAudit } from '../src/services/meter-audit.js';

const NOW = Date.parse('2026-12-09T12:00:00Z');
const DAY = 86_400_000;

// Weeks newest first: the first is the open week (resets in two days), the
// rest finished a week apart. All figures are made up.
function seed(opts: { plan?: string | null; weeks: number[]; spendUsd?: number }) {
  const db = new Database(':memory:');
  runMigrations(db);
  if (opts.plan !== null) {
    db.prepare(`INSERT INTO app_meta (key, value) VALUES ('claude_limits_extras', ?)`).run(
      JSON.stringify({ fetchedAt: new Date(NOW).toISOString(), plan: opts.plan ?? 'Max', credits: null, breakdown: null }),
    );
  }
  const week = db.prepare(
    `INSERT INTO limit_weeks (week_key, resets_at, pct, claude_code_share, updated_at) VALUES (?, ?, ?, NULL, ?)`,
  );
  opts.weeks.forEach((pct, i) => {
    const reset = new Date(NOW + 2 * DAY - i * 7 * DAY).toISOString();
    week.run(reset, reset, pct, reset);
  });
  if (opts.spendUsd) {
    db.prepare(
      `INSERT INTO usage_events (id, session_id, timestamp, model, estimated_cost_usd, source) VALUES ('e1', 's', ?, 'claude-opus-5-5', ?, 'jsonl')`,
    ).run(new Date(NOW - 3 * DAY).toISOString(), opts.spendUsd);
  }
  return db;
}

const fit = (o: Parameters<typeof seed>[0], configuredPlan: string | null = null) =>
  planFit(seed(o), { now: NOW, plans: DEFAULT_PLANS, configuredPlan });

describe('planFit', () => {
  test('without a subscription read, it says so and still prices the month', () => {
    const f = fit({ plan: null, weeks: [], spendUsd: 42 });
    assert.equal(f.verdict, 'no_plan');
    assert.equal(f.apiEquivalentUsd, 42);
    assert.equal(f.valueMultiple, null);
    assert.match(f.summary, /\$42\.00 at API prices/);
    assert.match(f.summary, /set "claudePlan" in config/);
  });

  test("config's claudePlan stands in until the login is read; the login wins after", () => {
    assert.equal(fit({ plan: null, weeks: [40, 80, 70, 65, 55], spendUsd: 500 }, 'Max').verdict, 'fits');
    assert.equal(fit({ plan: 'Ultra', weeks: [40, 80, 70, 65, 55], spendUsd: 500 }, 'Max').plan?.name, 'Ultra');
  });

  test('a plan with no price in config asks for one', () => {
    const f = fit({ plan: 'Team', weeks: [40, 50, 60] });
    assert.equal(f.verdict, 'unknown_plan');
    assert.match(f.summary, /Team, has no price in config/);
  });

  test('needs two finished weeks', () => {
    const f = fit({ weeks: [30, 55], spendUsd: 150 });
    assert.equal(f.verdict, 'not_enough_data');
    assert.equal(f.closedWeeks, 1);
    assert.match(f.summary, /Tokentrail has 1/);
    assert.match(f.summary, /1\.5× the plan's \$100\./);
  });

  test('hitting the limit in two of the last four weeks points up, or to usage credits on the top plan', () => {
    const max = fit({ plan: 'Max', weeks: [40, 100, 100, 70, 60], spendUsd: 400 });
    assert.equal(max.verdict, 'at_limit');
    assert.equal(max.weeksAtLimit, 2);
    assert.match(max.summary, /reached the weekly limit in 2 of the last 4 weeks/);
    assert.match(max.summary, /Ultra \(\$200 a month, a weekly limit notionally 4\.0× as large\) or usage credits/);

    const ultra = fit({ plan: 'Ultra', weeks: [100, 100, 40], spendUsd: 900 });
    assert.equal(ultra.verdict, 'at_limit', 'an open week already at the limit counts');
    assert.match(ultra.summary, /On Ultra, usage credits are the way past it/);
  });

  test('a smaller plan only when every week, the open one too, would have fit it with room to spare', () => {
    const roomy = fit({ plan: 'Ultra', weeks: [10, 18, 12, 15, 9], spendUsd: 800 });
    assert.equal(roomy.verdict, 'smaller_may_fit');
    assert.equal(roomy.smaller?.plan.name, 'Max');
    assert.equal(Math.round(roomy.smaller!.busiestPct), 72);
    assert.match(roomy.summary, /On Max's notional limit that is about 72%, so Max would likely have covered every week, for \$100 less a month/);

    assert.notEqual(fit({ plan: 'Ultra', weeks: [10, 22, 12, 15, 9], spendUsd: 800 }).verdict, 'smaller_may_fit', '22% × 4 = 88%: too close');
    assert.notEqual(fit({ plan: 'Ultra', weeks: [23, 12, 12, 15, 9], spendUsd: 800 }).verdict, 'smaller_may_fit', 'the open week counts');
    assert.notEqual(fit({ plan: 'Ultra', weeks: [10, 12, 15, 9], spendUsd: 800 }).verdict, 'smaller_may_fit', 'four finished weeks needed');
  });

  test('when API prices would have cost less than the plan, says so with the condition', () => {
    const f = fit({ plan: 'Max', weeks: [40, 50, 60, 45, 55], spendUsd: 50 });
    assert.equal(f.verdict, 'api_cheaper');
    assert.match(f.summary, /\$50\.00 at API prices, less than Max's \$100\. Paying API prices would have cost less, if Claude Code is all you use the plan for\./);
  });

  test('otherwise the plan fits, with the value multiple', () => {
    const f = fit({ plan: 'Max', weeks: [40, 80, 70, 65, 55], spendUsd: 500 });
    assert.equal(f.verdict, 'fits');
    assert.equal(f.valueMultiple, 5);
    assert.equal(f.busiestPct, 80);
    assert.equal(f.medianPct, 67.5);
    assert.match(f.summary, /^Max fits: your busiest of the last 5 weeks used 80% of the limit, and Claude Code's last 30 days come to about \$500 at API prices, 5\.0× the \$100 price\.$/);
    assert.equal(f.estimated, true);
    assert.equal(f.caveats.length, 3);
  });

  test('readings from before the rename still find their plan', () => {
    assert.equal(findPlan('Max 20x', DEFAULT_PLANS)?.name, 'Ultra');
    assert.equal(findPlan('max 5x', DEFAULT_PLANS)?.name, 'Max');
    assert.equal(findPlan('ULTRA', DEFAULT_PLANS)?.name, 'Ultra');
    assert.equal(findPlan(null, DEFAULT_PLANS), null);
  });
});

describe('plans in config', () => {
  test('entries replace same-named defaults, add new ones, skip junk, sort by weekly limit', () => {
    const plans = normalizePlans([
      { name: 'ultra', usdPerMonth: 200, weeklyScale: 10 },
      { name: 'Team', usdPerMonth: 150, weeklyScale: 7 },
      { name: 'Broken', usdPerMonth: -1, weeklyScale: 3 },
      'nonsense',
    ]);
    assert.deepEqual(plans.map((p) => `${p.name}:${p.weeklyScale}`), ['Pro:1', 'Max:5', 'Team:7', 'ultra:10']);
    assert.deepEqual(normalizePlans(undefined), DEFAULT_PLANS);
  });
});

describe('plan-fit output', () => {
  test('the CLI says estimated and gives the summary and caveats', () => {
    const text = renderPlanFit(fit({ plan: 'Max', weeks: [40, 80, 70, 65, 55], spendUsd: 500 }));
    assert.match(text, /^Plan fit \(estimated\)/);
    assert.match(text, /Max · \$100\.00 a month/);
    assert.match(text, /busiest 80%, median 68% of finished weeks, 0 over 90%, 0 at the limit/);
    assert.match(text, /- Plan limits are unpublished/);
  });

  test('the dashboard card escapes what it prints and comes before the meter audit on Limits', () => {
    const db = seed({ plan: '<b>Odd</b>', weeks: [40, 50, 60] });
    const f = planFit(db, { now: NOW, plans: DEFAULT_PLANS, configuredPlan: null });
    const card = renderPlanFitCard(f);
    assert.equal(card.includes('<b>Odd</b>'), false);
    assert.match(card, /&lt;b&gt;Odd&lt;\/b&gt;/);
    const vm = buildLimitsPage({ now: new Date(NOW) });
    const page = renderLimits(vm, { planFit: f, audit: meterAudit(db, { now: NOW }) });
    assert.ok(page.indexOf('id="fit-h">Plan fit') < page.indexOf('id="audit-h">Meter audit'));
    assert.match(renderLimits(vm, { planFit: f, audit: meterAudit(seed({ weeks: [] }), { now: NOW }) }), /Plan fit/);
  });
});
