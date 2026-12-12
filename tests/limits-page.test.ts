// The Limits page: each plan limit as a gauge with a steady-pace tick (the
// weekly one hatched out to where this week's pace ends it), the budget and
// per-source budgets with their forecast, then plan fit and the meter audit.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import type DatabaseType from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { _setDbForTest } from '../src/db/db.js';
import { buildServer } from '../src/dashboard/server.js';
import { buildLimitsPage, type LimitsPageVM } from '../src/dashboard/data/limits-page.js';
import { headline, readText, renderLimits } from '../src/dashboard/render/limits.js';
import type { ClaudeLimits } from '../src/services/claude-limits.js';
import type { WeeklyForecast } from '../src/services/limit-forecast.js';
import type { BudgetReport, BudgetStatus } from '../src/dashboard/data/budget.js';
import type { MeterAudit } from '../src/services/meter-audit.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3') as typeof DatabaseType;

// Saturday 12 December, 11:30 local: the weekly window opened Monday 02:00.
const NOW = new Date(2026, 11, 12, 11, 30);
const at = (d: number, h: number, m = 0) => new Date(2026, 11, d, h, m).toISOString();
const WEEKLY_RESET = at(14, 2);

const limits = (over: Partial<ClaudeLimits> = {}): ClaudeLimits & { forecast?: WeeklyForecast | null } => ({
  plan: 'Max',
  session: { label: 'Current session', pct: 38, resetsAt: at(12, 13, 42), severity: 'normal' },
  weekly: { label: 'Weekly · all models', pct: 84, resetsAt: WEEKLY_RESET, severity: 'warning' },
  models: [{ label: 'Fable', pct: 25, resetsAt: WEEKLY_RESET, severity: 'normal' }],
  credits: { enabled: true, usedUsd: 0, limitUsd: 50, pct: 0, currency: 'USD', disabledReason: null },
  breakdown: [{ key: 'claude_code', label: 'Claude Code', pct: 86 }, { key: 'chat', label: 'Chat', pct: 14 }, { key: 'other', label: 'Other', pct: 0.2 }],
  fetchedAt: at(12, 11, 28),
  stale: false,
  note: null,
  ...over,
});
const forecast = (over: Partial<WeeklyForecast> = {}): WeeklyForecast => ({
  windowStart: at(7, 2), resetsAt: WEEKLY_RESET, pct: 84,
  week: { pctPerDay: 15.6, projectedPct: 104.64, runsOutAt: at(13, 12, 25) },
  recent: { pctPerDay: 20, projectedPct: 113.2, runsOutAt: at(13, 18, 49) },
  windowCostUsd: 420, usdPerPct: 5.83, claudeCodePct: 72,
  ...over,
});
const status = (over: Partial<BudgetStatus> = {}): BudgetStatus => ({
  budgetUsd: 600, cycleStart: '2026-12-01', cycleEnd: '2027-01-01', spentUsd: 560.4,
  projectedUsd: 940, projectedLowUsd: 780, projectedHighUsd: 1100, pctUsed: 93.4, projectedPct: 156.7,
  daysElapsed: 12, daysInCycle: 31, projectionReliable: true, state: 'over', ...over,
});
const budget = (over: Partial<BudgetReport> = {}): BudgetReport => ({
  ...status(),
  sources: [
    { ...status({ budgetUsd: 40, spentUsd: 5.08, pctUsed: 12.7, projectedPct: 0, projectionReliable: false, state: 'ok' }), key: 'copilot', label: 'Copilot' },
    { ...status({ budgetUsd: 0 }), key: 'cursor', label: 'Cursor' },
  ],
  ...over,
});
const NO_AUDIT: MeterAudit = { weeks: [], comparison: null } as unknown as MeterAudit;
const page = (vm: LimitsPageVM) => renderLimits(vm, { planFit: null, audit: NO_AUDIT });
const text = (s: string) => s.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
const card = (html: string, id: string) => html.match(new RegExp(`<section[^>]*aria-labelledby="${id}"[\\s\\S]*?</section>`))?.[0] ?? '';

describe('buildLimitsPage', () => {
  test('each limit as a gauge: use, a steady pace through its window, and for the weekly one where this week’s pace ends it', () => {
    const vm = buildLimitsPage({ now: NOW, limits: { ...limits(), forecast: forecast() } });
    // 129.5 of the week's 168 hours have gone.
    assert.deepEqual(vm.weekly!.gauge, { pct: 84, pace: 77.1, forecast: 104.6 });
    assert.deepEqual(vm.weekly!.forecast, { pct: 104.6, runsOutAt: at(13, 12, 25), recentPct: 113.2, recentRunsOutAt: at(13, 18, 49) });
    // 2.8 of the window's 5 hours.
    assert.deepEqual(vm.session!.gauge, { pct: 38, pace: 56, forecast: null });
    assert.deepEqual(vm.models.map((m) => [m.kind, m.name, m.gauge.pace]), [['model', 'Fable', 77.1]]);
    assert.deepEqual(vm.read, { plan: 'Max', fetchedAt: at(12, 11, 28), stale: false, note: null });
    assert.equal(vm.usdPerPoint, 5.83);
    assert.equal(vm.usdPerPointWholeWeek, false);
  });

  test('no forecast in the week’s first hours; a cost per point from the whole week says so', () => {
    const vm = buildLimitsPage({ now: NOW, limits: { ...limits(), forecast: forecast({ week: null, claudeCodePct: null }) } });
    assert.equal(vm.weekly!.forecast, null);
    assert.equal(vm.weekly!.gauge.forecast, null);
    assert.equal(vm.usdPerPointWholeWeek, true);
  });

  test('nothing read: no rows, and nothing that came with them', () => {
    for (const l of [null, limits({ session: null, weekly: null, models: [] })]) {
      const vm = buildLimitsPage({ now: NOW, limits: l });
      assert.deepEqual([vm.read, vm.weekly, vm.session, vm.models, vm.breakdown, vm.credits], [null, null, null, [], null, null]);
    }
  });

  test('the budget by its month or cycle, and each source that has one', () => {
    const vm = buildLimitsPage({ now: NOW, budget: budget() });
    assert.equal(vm.budget!.name, 'December budget');
    assert.equal(vm.budget!.spentUsd, 560.4);
    assert.deepEqual(vm.budget!.figure.gauge, { pct: 93.4, pace: 37, forecast: 156.7 });
    assert.deepEqual(vm.sources.map((s) => [s.name, s.figure.forecast]), [['Copilot budget', null]]);
    assert.equal(buildLimitsPage({ now: NOW, budget: budget({ cycleStart: '2026-11-15' }) }).budget!.name, 'This cycle’s budget');
    assert.equal(buildLimitsPage({ now: NOW, budget: budget({ budgetUsd: 0, sources: [] }) }).budget, null);
  });
});

describe('renderLimits', () => {
  const full = () => buildLimitsPage({ now: NOW, limits: { ...limits(), forecast: forecast() }, budget: budget() });

  test('the page in a sentence: the weekly limit against a steady pace', () => {
    const vm = full();
    assert.equal(headline(vm), '84% of the weekly limit used, 7 points over a steady pace.');
    const under = buildLimitsPage({ now: NOW, limits: limits({ weekly: { label: 'w', pct: 60, resetsAt: WEEKLY_RESET, severity: null } }) });
    assert.equal(headline(under), '60% of the weekly limit used, 17 points under a steady pace.');
    const level = buildLimitsPage({ now: NOW, limits: limits({ weekly: { label: 'w', pct: 77, resetsAt: WEEKLY_RESET, severity: null } }) });
    assert.equal(headline(level), '77% of the weekly limit used, right on a steady pace.');
    const noReset = buildLimitsPage({ now: NOW, limits: limits({ weekly: { label: 'w', pct: 40, resetsAt: null, severity: null } }) });
    assert.equal(headline(noReset), '40% of the weekly limit used.');
    assert.equal(headline(buildLimitsPage({ now: NOW, limits: limits({ weekly: null }) })), '38% of the 5-hour window used.');
    assert.equal(headline(buildLimitsPage({ now: NOW, limits: limits({ weekly: null, session: null }) })), '25% of the Fable weekly cap used.');
    assert.equal(headline(buildLimitsPage({ now: NOW, budget: budget() })), '$560 of the $600 December budget spent, heading for about $940.');
    assert.equal(headline(buildLimitsPage({ now: NOW, budget: budget({ cycleStart: '2026-11-15', projectionReliable: false }) })), '$560 of this cycle’s $600 budget spent.');
    assert.equal(headline(buildLimitsPage({ now: NOW })), 'No plan limits or budget yet.');
  });

  test('the deck: where the week is heading, the 5-hour window, the budget', () => {
    const deck = (vm: LimitsPageVM) => text(page(vm).match(/<p class="deck">([\s\S]*?)<\/p>/)![1]!).trim();
    assert.equal(deck(full()),
      'At this week’s pace it runs out Sun 12:25, before it resets Mon 02:00. The 5-hour window is at 38% and resets at 13:42. December budget: $560 of $600, heading for about $940.');
    const calm = buildLimitsPage({ now: NOW, limits: { ...limits(), forecast: forecast({ week: { pctPerDay: 10, projectedPct: 91.6, runsOutAt: null } }) } });
    assert.match(deck(calm), /^At this week’s pace it ends the week near 92%\./);
    // Not read: how to turn them on, and where a budget is set.
    const none = page(buildLimitsPage({ now: NOW }));
    assert.match(none, /Plan limits aren’t being read\. <code>tokentrail network claude-limits on<\/code> turns them on/);
    assert.match(none, /A monthly budget is set in <a href="\/settings#budget">Settings<\/a>\./);
  });

  test('when the limits were read, or that the last read failed', () => {
    assert.equal(readText(full()), 'Limits read at 11:28');
    assert.equal(readText(buildLimitsPage({ now: NOW, limits: limits({ stale: true, fetchedAt: at(11, 21, 5) }) })), 'Limits as of 11 Dec, 21:05; the last read failed');
    assert.equal(readText(buildLimitsPage({ now: NOW })), 'Limits not read');
  });

  test('a row per limit: the figure, the gauge, the pace and the reset kept on one line, and the week ahead', () => {
    const lim = card(page(full()), 'lim-h');
    assert.match(lim, /<h2 id="lim-h">Plan limits<\/h2><span class="lim-sum">Max plan<\/span>/);
    assert.match(text(lim), /Weekly limit 84 % 7 points over pace · resets Mon 02:00 At this week’s pace: out Sun 12:25; at the last day’s: out Sun 18:49\./);
    assert.match(lim, /<span class="nw up">7 points over pace<\/span> · <span class="nw">resets Mon 02:00<\/span>/);
    assert.match(text(lim), /5-hour window 38 % 18 points under pace · resets at 13:42/);
    assert.match(text(lim), /Fable weekly cap 25 % 52 points under pace · resets Mon 02:00/);
    // The weekly gauge's hatching goes to the forecast, and turns warm past 100%.
    assert.match(lim, /<div class="gauge hot" style="--p:84%;--pace:77.1%;--f:100%"/);
    assert.match(lim, /aria-label="84% of the weekly limit used; a steady pace would be at 77%"/);
    // Its tip names the hatching.
    assert.match(lim, /by the reset at this week’s pace: the hatching/);
  });

  test('what came with the limits: the week’s split, usage credits, what a point bought', () => {
    const foot = text(card(page(full()), 'lim-h').match(/<div class="lim-foot">[\s\S]*<\/div>/)![0]);
    assert.match(foot, /Of this week’s use: Claude Code 86% , Chat 14% \./);
    assert.doesNotMatch(foot, /Other/);
    assert.match(foot, /Usage credits, the spend past the plan’s limits: \$0\.00 of \$50\.00 this month\./);
    assert.match(foot, /A point of the weekly limit has bought about \$5\.83 of Claude Code use this week, at API prices\. The meter audit compares weeks\./);
    const off = buildLimitsPage({ now: NOW, limits: limits({ credits: { enabled: false, usedUsd: 0, limitUsd: null, pct: null, currency: 'USD', disabledReason: 'out_of_credits' } }) });
    assert.match(text(page(off)), /Usage credits, the spend past the plan’s limits, are off \(out of credits\)\./);
    const whole = buildLimitsPage({ now: NOW, limits: { ...limits(), forecast: forecast({ claudeCodePct: null }) } });
    assert.match(text(page(whole)), /It divides by the whole week’s use, claude\.ai included, so it reads low/);
  });

  test('the budget card: each budget against a steady pace with its forecast, or where to set one', () => {
    const bud = card(page(full()), 'bud-h');
    assert.match(text(bud), /December budget \$560 of \$600 heading for about \$940, likely \$780–1,100 · resets Fri 1 Jan/);
    assert.match(bud, /<span class="up">heading for about \$940/);
    assert.match(text(bud), /Copilot budget \$5\.08 of \$40 not enough history yet to forecast · resets Fri 1 Jan/);
    assert.doesNotMatch(bud, /Cursor/);
    const none = card(page(buildLimitsPage({ now: NOW })), 'bud-h');
    assert.match(none, /No monthly budget is set\. <a href="\/settings#budget">Set one in Settings<\/a>/);
  });

  test('limits, budget, plan fit, then the audit; what came from outside is escaped', () => {
    const html = page(buildLimitsPage({ now: NOW, limits: limits({ plan: '<b>Odd</b>', models: [{ label: '<i>m</i>', pct: 1, resetsAt: null, severity: null }] }) }));
    const order = ['id="lim-h"', 'id="bud-h"', 'id="audit-h"'].map((s) => html.indexOf(s));
    assert.deepEqual([...order].sort((a, b) => a - b), order);
    assert.ok(order.every((i) => i > 0));
    assert.doesNotMatch(html, /<b>Odd<\/b>|<i>m<\/i>/);
    assert.match(html, /&lt;b&gt;Odd&lt;\/b&gt; plan/);
  });
});

describe('GET /limits', () => {
  test('draws the gauges from the limits it reads, and still draws the page when they can’t be read', async () => {
    const db = new Database(':memory:');
    runMigrations(db);
    _setDbForTest(db);
    try {
      for (const [source, expect] of [
        [async () => limits(), /Weekly limit/],
        [async () => null, /Plan limits aren’t being read/],
        [async () => { throw new Error('offline'); }, /Plan limits aren’t being read/],
      ] as const) {
        const app = buildServer({ defaultDays: 30, authToken: null, freshen: false, limits: source as () => Promise<ClaudeLimits | null> });
        try {
          const res = await app.inject({ url: '/limits' });
          assert.equal(res.statusCode, 200);
          assert.match(res.body, expect);
          assert.match(res.body, /id="audit-h">Meter audit/);
        } finally {
          await app.close();
        }
      }
    } finally {
      _setDbForTest(null);
    }
  });
});
