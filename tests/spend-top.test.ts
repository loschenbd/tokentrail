import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type DatabaseType from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { runMigrations } from '../src/db/migrations.js';
import { _setDbForTest } from '../src/db/db.js';
import { _setSettingsDirForTest, readSettings, writeSettings } from '../src/lib/settings.js';
import { buildBudget } from '../src/dashboard/data/budget.js';
import { nearRange } from '../src/dashboard/ui/month-trail-svg.js';
import { resetConfigCache } from '../src/lib/config.js';
import { DEMO_HIDDEN_PATTERN, seedDemoFindingStates, seedDemoLedger } from '../src/demo/ledger.js';
import { runRollup } from '../src/commands/rollup.js';
import { buildServer } from '../src/dashboard/server.js';
import { buildOverview } from '../src/dashboard/data/overview.js';
import { materializeScopedRollup } from '../src/dashboard/data/scoped-rollup.js';
import {
  addDays,
  buildCalendar,
  buildSpendHead,
  forecastMonth,
  localYmd,
  niceStep,
  parseCalendarMonth,
  parseSpendWindow,
  weekdayOf,
  windowRange,
  type CalendarVM,
  type SpendHeadVM,
} from '../src/dashboard/data/spend.js';
import { dollars, near, rangeLabel, renderCalendar, renderSpendFilters, renderSpendHead, spendHref } from '../src/dashboard/render/spend.js';
import { renderLedgerEmpty } from '../src/dashboard/render/ledger-empty.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3') as typeof DatabaseType;

// Local times, so the calendar day is the same in every time zone the
// suite runs in. Friday 11 December 2026, mid-afternoon.
const NOW = new Date(2026, 11, 11, 15, 0);
const at = (y: number, m: number, d: number) => new Date(y, m - 1, d, 12, 0).toISOString();

function ledgerDb(): DatabaseType.Database {
  const db = new Database(':memory:');
  runMigrations(db);
  return db;
}

let rollupId = 0;
function spend(db: DatabaseType.Database, date: string, usd: number, o: { key?: string; repo?: string } = {}): void {
  db.prepare(
    `INSERT INTO feature_rollups (id, date, feature_key, feature_name, repo, total_cost_usd, sessions_count)
     VALUES (?, ?, ?, ?, ?, ?, 1)`
  ).run(`r${++rollupId}`, date, o.key ?? 'fernwood/atlas::saved-searches', 'Saved searches', o.repo ?? 'fernwood/atlas', usd);
}

function merged(db: DatabaseType.Database, session: string, repo: string, n: number, when: string | null): void {
  db.prepare(
    `INSERT INTO session_prs (session_id, repo, pr_number, pr_title, pr_url, pr_state, head_branch, merged_at)
     VALUES (?, ?, ?, 't', 'u', ?, 'feat/x', ?)`
  ).run(session, repo, n, when ? 'merged' : 'open', when);
}

// ── Windows and dates ─────────────────────────────────────────────────────────

describe('windows and dates', () => {
  test('?days= is a number of days up to 730, or month; anything else falls back', () => {
    assert.deepEqual(parseSpendWindow('month', 30), { kind: 'month' });
    assert.deepEqual(parseSpendWindow('14', 30), { kind: 'days', days: 14 });
    for (const bad of ['0', '-3', '731', 'week', undefined, ['7']]) assert.deepEqual(parseSpendWindow(bad, 30), { kind: 'days', days: 30 }, String(bad));
  });

  test('?month= is a real month, not after this one', () => {
    assert.equal(parseCalendarMonth('2026-11', NOW), '2026-11');
    assert.equal(parseCalendarMonth('2026-12', NOW), '2026-12');
    for (const bad of ['2027-01', '2026-13', '2026-1', '26-11', 'november', 7]) assert.equal(parseCalendarMonth(bad, NOW), null, String(bad));
  });

  test('a window ends today and counts today', () => {
    assert.deepEqual(windowRange({ kind: 'days', days: 30 }, NOW), { from: '2026-11-12', to: '2026-12-11', days: 30 });
    assert.deepEqual(windowRange({ kind: 'days', days: 1 }, NOW), { from: '2026-12-11', to: '2026-12-11', days: 1 });
    assert.deepEqual(windowRange({ kind: 'month' }, NOW), { from: '2026-12-01', to: '2026-12-11', days: 11 });
  });

  test('calendar arithmetic crosses months and years, Monday first', () => {
    assert.equal(localYmd(NOW), '2026-12-11');
    assert.equal(addDays('2026-12-31', 1), '2027-01-01');
    assert.equal(addDays('2026-03-01', -1), '2026-02-28');
    assert.equal(weekdayOf('2026-12-11'), 4); // Friday
    assert.equal(weekdayOf('2026-12-07'), 0); // Monday
    assert.equal(weekdayOf('2026-12-13'), 6); // Sunday
  });

  test('a step of shade is a round number that fits the busiest day in five', () => {
    assert.equal(niceStep(50.2), 60);
    assert.equal(niceStep(20), 20);
    assert.equal(niceStep(21), 25);
    assert.equal(niceStep(310), 400);
    assert.equal(niceStep(0.4), 1, 'never a step under a dollar');
    assert.equal(niceStep(0), 1);
  });
});

// ── The forecast ──────────────────────────────────────────────────────────────

describe('forecastMonth', () => {
  // Eight weeks of history: $10 on a weekday, $2 at the weekend.
  function steady(today: string, days = 56, weekday = 10, weekend = 2): Map<string, number> {
    const m = new Map<string, number>();
    for (let i = 1; i <= days; i++) {
      const d = addDays(today, -i);
      m.set(d, weekdayOf(d) < 5 ? weekday : weekend);
    }
    return m;
  }

  test('spent so far, the rest of a usual today, and a usual day of its kind for each day left', () => {
    const daily = steady('2026-12-11');
    daily.set('2026-12-11', 4); // a quiet morning so far
    const f = forecastMonth(daily, '2026-12-11', '2026-01-01')!;
    // 1–10 December: 8 weekdays and 2 weekend days (84), then today's 4 → 88.
    // Today tops up to a usual weekday (+6). Left: 14 weekdays and 6 weekend days (152).
    assert.equal(f.usd, 246);
    assert.equal(f.historyDays, 56);
    // No spread in the history, so no range either side.
    assert.equal(f.lowUsd, 246);
    assert.equal(f.highUsd, 246);
  });

  test('a busy today stands as it is; it is never pulled down to the usual', () => {
    const daily = steady('2026-12-11');
    daily.set('2026-12-11', 70);
    const f = forecastMonth(daily, '2026-12-11', '2026-01-01')!;
    assert.equal(f.usd, 84 + 70 + 152);
  });

  test('the range is one standard deviation of the sum, and never under what is spent', () => {
    const daily = steady('2026-12-11');
    // Alternate weekdays between $5 and $15: same mean, real spread.
    let flip = false;
    for (const [d] of daily) if (weekdayOf(d) < 5) daily.set(d, (flip = !flip) ? 5 : 15);
    const f = forecastMonth(daily, '2026-12-11', '2026-01-01')!;
    assert.ok(f.lowUsd < f.usd && f.usd < f.highUsd, JSON.stringify(f));
    assert.ok(Math.abs(f.usd - f.lowUsd - (f.highUsd - f.usd)) < 0.02, 'symmetric when the low end is clear of the spent floor');
    let spent = 0;
    for (let d = '2026-12-01'; d <= '2026-12-11'; d = addDays(d, 1)) spent += daily.get(d) ?? 0;
    const wide = forecastMonth(new Map([...daily].map(([d, v]) => [d, weekdayOf(d) < 5 ? v * 20 - 190 : v])), '2026-12-11', '2026-01-01')!;
    assert.ok(wide.lowUsd >= spent, 'low end floored at what is spent');
  });

  test('days before the first spend are not history: too little of it, no forecast', () => {
    const daily = steady('2026-12-11', 13);
    assert.equal(forecastMonth(daily, '2026-12-11', addDays('2026-12-11', -13)), null);
    assert.equal(forecastMonth(new Map(), '2026-12-11', null), null);
    const three = forecastMonth(steady('2026-12-11', 21), '2026-12-11', addDays('2026-12-11', -21))!;
    assert.equal(three.historyDays, 21, 'counts only the days since the first spend');
  });
});

// ── The masthead's figures ────────────────────────────────────────────────────

describe('buildSpendHead', () => {
  let db: DatabaseType.Database;
  before(() => {
    db = ledgerDb();
    spend(db, '2026-11-12', 7);
    spend(db, '2026-11-11', 1000); // the day before a 30-day window
    spend(db, '2026-12-01', 25);
    spend(db, '2026-12-06', 200);
    spend(db, '2026-12-06', 51, { key: 'fernwood/lanterns::sync', repo: 'fernwood/lanterns' });
    merged(db, 's1', 'fernwood/atlas', 412, at(2026, 12, 2));
    merged(db, 's2', 'fernwood/atlas', 412, at(2026, 12, 3)); // one PR, two sessions: once, on its first merge day
    merged(db, 's3', 'fernwood/atlas', 377, at(2026, 10, 28)); // outside the window
    merged(db, 's4', 'fernwood/atlas', 418, null); // still open
    merged(db, 's5', 'fernwood/lanterns', 88, at(2026, 12, 9));
  });

  test('the window total, both its ends included', () => {
    const head = buildSpendHead(db, { window: { kind: 'days', days: 30 }, now: NOW });
    assert.equal(head.from, '2026-11-12');
    assert.equal(head.totalUsd, 7 + 25 + 251);
    assert.equal(head.hasData, true);
    const month = buildSpendHead(db, { window: { kind: 'month' }, now: NOW });
    assert.equal(month.totalUsd, 276);
    assert.equal(month.month.spentUsd, 276);
  });

  test('merged PRs in the window, each once, open ones not at all', () => {
    assert.equal(buildSpendHead(db, { window: { kind: 'days', days: 30 }, now: NOW }).merged, 2);
    assert.equal(buildSpendHead(db, { window: { kind: 'days', days: 90 }, now: NOW }).merged, 3);
  });

  test('a hidden repo leaves the total and the merges', () => {
    // Patterns arrive normalised, as hiddenProjectPatterns() gives them.
    const head = buildSpendHead(db, { window: { kind: 'days', days: 30 }, now: NOW, hidden: ['lanterns'] });
    assert.equal(head.totalUsd, 7 + 25 + 200);
    assert.equal(head.merged, 1);
  });

  test('the top project is the first real one the rows list, as a share of the total', () => {
    const projects = [
      { key: '__unattributed__', name: 'Unattributed', totalUsd: 900 },
      { key: 'fernwood/atlas', name: 'atlas', totalUsd: 232 },
      { key: 'fernwood/lanterns', name: 'lanterns', totalUsd: 51 },
    ];
    const head = buildSpendHead(db, { window: { kind: 'days', days: 30 }, now: NOW, projects });
    assert.equal(head.top?.key, 'fernwood/atlas');
    assert.ok(Math.abs(head.top!.share - 232 / 283) < 1e-9);
  });

  test('a budget of zero is no budget', () => {
    assert.equal(buildSpendHead(db, { window: { kind: 'month' }, now: NOW, budgetUsd: 0 }).month.budgetUsd, null);
    assert.equal(buildSpendHead(db, { window: { kind: 'month' }, now: NOW, budgetUsd: 600 }).month.budgetUsd, 600);
  });

  test("the budget's own count rides along with the budget, its forecast only when it has one", () => {
    const at = (budgetUsd: number, projectionReliable: boolean) =>
      buildSpendHead(db, { window: { kind: 'month' }, now: NOW, budgetUsd, budget: { spentUsd: 560, projectedUsd: 938, projectionReliable } }).month.budgetCount;
    assert.deepEqual(at(600, true), { spentUsd: 560, forecastUsd: 938 });
    assert.deepEqual(at(600, false), { spentUsd: 560, forecastUsd: null });
    assert.equal(at(0, true), null);
  });

  test('an empty ledger says so, and has nothing to forecast', () => {
    const head = buildSpendHead(ledgerDb(), { window: { kind: 'days', days: 30 }, now: NOW });
    assert.equal(head.hasData, false);
    assert.equal(head.totalUsd, 0);
    assert.equal(head.month.forecast, null);
  });
});

// ── The calendar ──────────────────────────────────────────────────────────────

describe('buildCalendar', () => {
  let db: DatabaseType.Database;
  let cal: CalendarVM;
  before(() => {
    db = ledgerDb();
    // The week before: Monday 30 November to Friday 4 December, $70.
    for (const [d, usd] of [['2026-11-30', 10], ['2026-12-01', 25], ['2026-12-02', 13], ['2026-12-03', 22]] as const) spend(db, d, usd);
    spend(db, '2026-12-06', 200);
    spend(db, '2026-12-06', 51, { key: 'fernwood/lanterns::sync', repo: 'fernwood/lanterns' });
    // This week, Monday to today: $174.
    for (const [d, usd] of [['2026-12-07', 18], ['2026-12-08', 44], ['2026-12-09', 29], ['2026-12-10', 52], ['2026-12-11', 31]] as const) spend(db, d, usd);
    merged(db, 's1', 'fernwood/atlas', 412, at(2026, 12, 2));
    merged(db, 's2', 'fernwood/atlas', 412, at(2026, 12, 2));
    merged(db, 's3', 'fernwood/atlas', 420, at(2026, 12, 6));
    merged(db, 's4', 'fernwood/lanterns', 91, at(2026, 12, 6));
    merged(db, 's5', 'fernwood/atlas', 418, null);
    cal = buildCalendar(db, { month: '2026-12', now: NOW });
  });

  test('weeks run Monday to Sunday; days of other months are blank', () => {
    assert.equal(cal.weeks.length, 5);
    assert.equal(cal.weeks[0]!.days[0], null, 'Monday 30 November');
    assert.equal(cal.weeks[0]!.days[1]!.date, '2026-12-01');
    assert.equal(cal.weeks[4]!.days[3]!.date, '2026-12-31');
    assert.equal(cal.weeks[4]!.days[4], null);
  });

  test('each day: its spend, a shade by steps that fit the busiest day, merges, today', () => {
    const day = (d: number) => cal.weeks.flatMap((w) => w.days).find((x) => x?.day === d)!;
    assert.equal(cal.step, 60, '$251 in five steps');
    assert.deepEqual([day(1).usd, day(1).level], [25, 1]);
    assert.deepEqual([day(6).usd, day(6).level], [251, 5]);
    assert.deepEqual([day(4).usd, day(4).level], [0, 0], 'a day with nothing spent');
    assert.deepEqual([day(12).usd, day(12).level], [null, 0], 'a day still to come');
    assert.equal(day(2).merged, 1, 'one PR, merged from two sessions');
    assert.equal(day(6).merged, 2);
    assert.deepEqual(cal.weeks.flatMap((w) => w.days).filter((d) => d?.today).map((d) => d!.date), ['2026-12-11']);
    assert.equal(cal.totalUsd, 25 + 13 + 22 + 251 + 174);
    assert.equal(cal.merged, 3);
  });

  test('each week: its total and merges; the week under way against the same days before', () => {
    assert.deepEqual([cal.weeks[0]!.usd, cal.weeks[0]!.merged, cal.weeks[0]!.soFar], [311, 3, null]);
    const now = cal.weeks[1]!;
    assert.equal(now.usd, 174);
    assert.deepEqual(now.soFar, { throughWeekday: 4, lastWeekUsd: 70 });
    assert.deepEqual(cal.weeks.map((w) => w.started), [true, true, false, false, false]);
  });

  test('a week that began last month compares only the days it shows', () => {
    // Today is Tuesday 1 December: the row shows Tuesday alone.
    const cal1 = buildCalendar(db, { month: '2026-12', now: new Date(2026, 11, 1, 15) });
    assert.deepEqual(cal1.weeks[0]!.soFar, { throughWeekday: 1, lastWeekUsd: 0 });
  });

  test('months either side: back while the ledger reaches, forward until this one', () => {
    assert.deepEqual([cal.prev, cal.next, cal.current], ['2026-11', null, true]);
    const nov = buildCalendar(db, { month: '2026-11', now: NOW });
    assert.deepEqual([nov.prev, nov.next, nov.current], [null, '2026-12', false]);
    assert.ok(nov.weeks.every((w) => w.soFar === null), 'no week under way in a past month');
  });

  test('a hidden repo leaves the days and the merges', () => {
    const c = buildCalendar(db, { month: '2026-12', now: NOW, hidden: ['lanterns'] });
    const six = c.weeks[0]!.days[6]!;
    assert.deepEqual([six.usd, six.merged], [200, 1]);
  });
});

// ── Rendering ─────────────────────────────────────────────────────────────────

function head(over: Partial<SpendHeadVM> = {}, month: Partial<SpendHeadVM['month']> = {}): SpendHeadVM {
  return {
    window: { kind: 'month' },
    from: '2026-12-01',
    to: '2026-12-11',
    scope: 'all',
    hasData: true,
    firstDate: '2026-10-15',
    today: '2026-12-11',
    totalUsd: 1979,
    top: { key: 'fernwood/atlas', name: 'atlas', share: 0.56 },
    merged: 9,
    ...over,
    month: { month: '2026-12', spentUsd: 1979, forecast: { usd: 5480, lowUsd: 5050, highUsd: 5930, historyDays: 56 }, budgetUsd: 6000, ...month },
  };
}

describe('renderSpendHead', () => {
  test('the month so far, where it is heading against the budget, and how the forecast is made', () => {
    const out = renderSpendHead(head(), 11).value;
    assert.match(out, /<p class="meta">1–11 December <span class="est">estimated<\/span><\/p>/);
    assert.match(out, /<h1>\$1,979 in December so far\. At your usual pace the month ends near \$5,500, just inside the \$6,000 budget\.<\/h1>/);
    assert.match(out, /<a href="\/project\/fernwood%2Fatlas\?days=11">atlas<\/a> took more than half\. 9 PRs merged\./);
    assert.match(out, /counts weekdays and weekends apart, from the last 8 weeks: likely \$5,100 to \$5,900\./);
  });

  test('a window of days names the month it forecasts', () => {
    const out = renderSpendHead(head({ window: { kind: 'days', days: 30 }, from: '2026-11-12', totalUsd: 3200 }, { budgetUsd: null }), 30).value;
    assert.match(out, /12 November – 11 December/);
    assert.match(out, /<h1>\$3,200 in the last 30 days\. At your usual pace December ends near \$5,500\.<\/h1>/);
  });

  test('the budget, in four words: inside, just inside, over, already past', () => {
    const h1 = (spent: number, f: number) => renderSpendHead(head({}, { spentUsd: spent, forecast: { usd: f, lowUsd: f, highUsd: f, historyDays: 56 } }), 11).value;
    assert.match(h1(1000, 4000), /, inside the \$6,000 budget\./);
    assert.match(h1(1000, 5700), /, just inside the \$6,000 budget\./);
    assert.match(h1(1000, 6100), /, over the \$6,000 budget\./);
    assert.match(h1(6200, 9000), /, already past the \$6,000 budget\./);
  });

  test('the budget is weighed on its own count, hidden projects in, and the sentence says so when they move the figure', () => {
    const h1 = (budgetCount: { spentUsd: number; forecastUsd: number | null }, month: object = {}) =>
      renderSpendHead(head({}, { budgetCount, ...month }), 11).value.match(/<h1>(.*?)<\/h1>/)![1]!;
    // Hidden projects that round away: one sentence, as before.
    assert.equal(h1({ spentUsd: 1979.4, forecastUsd: 5482 }), '$1,979 in December so far. At your usual pace the month ends near $5,500, just inside the $6,000 budget.');
    // Hidden projects that carry the month over: the page's figure, then the budget's.
    assert.equal(
      h1({ spentUsd: 2150, forecastUsd: 6230 }),
      '$1,979 in December so far. At your usual pace the month ends near $5,500, or $6,200 counting hidden projects, over the $6,000 budget.'
    );
    // The clause is the budget's: past it already on its count, inside it on the page's.
    assert.match(h1({ spentUsd: 6100, forecastUsd: 9000 }), /, or \$9,000 counting hidden projects, already past the \$6,000 budget\.$/);
    // No forecast on the budget's count (a source only just begun): the share it has used, hidden projects named.
    assert.equal(h1({ spentUsd: 2150, forecastUsd: null }), '$1,979 in December so far. At your usual pace the month ends near $5,500. December has used 36% of the $6,000 budget, counting hidden projects.');
    assert.equal(h1({ spentUsd: 2150, forecastUsd: null }, { forecast: null }), '$1,979 in December so far. December has used 36% of the $6,000 budget, counting hidden projects.');
    // Without a budget, its count is never mentioned.
    assert.equal(h1({ spentUsd: 2150, forecastUsd: 6230 }, { budgetUsd: null }), '$1,979 in December so far. At your usual pace the month ends near $5,500.');
  });

  test('no forecast yet: say so, and give the budget used instead', () => {
    const out = renderSpendHead(head({}, { forecast: null, spentUsd: 1500 }), 11).value;
    assert.match(out, /<h1>\$1,979 in December so far\. December has used 25% of the \$6,000 budget\.<\/h1>/);
    assert.match(out, /Too little history yet to forecast the month\./);
    assert.doesNotMatch(renderSpendHead(head({}, { forecast: null, budgetUsd: null }), 11).value, /budget/);
  });

  test('a newer ledger says how many days the forecast stands on', () => {
    const out = renderSpendHead(head({}, { forecast: { usd: 500, lowUsd: 450, highUsd: 560, historyDays: 20 } }), 11).value;
    assert.match(out, /from the 20 days so far: likely \$450 to \$560\./);
  });

  test('the top project, by its share; one PR; a source in the meta line', () => {
    assert.match(renderSpendHead(head({ top: { key: 'k', name: 'atlas', share: 0.31 } }), 7).value, /atlas<\/a> took the most, 31%\./);
    assert.match(renderSpendHead(head({ top: { key: 'k', name: 'atlas', share: 1 } }), 7).value, /atlas<\/a> took all of it\./);
    assert.match(renderSpendHead(head({ merged: 1 }), 7).value, /1 PR merged\./);
    assert.match(renderSpendHead(head({ merged: 0, top: null }), 7).value, /<p class="deck">No PRs merged\./);
    assert.match(renderSpendHead(head({ scope: 'copilot' }), 7).value, /1–11 December · Copilot <span class="est">/);
  });

  test('a project name is text, never markup', () => {
    assert.match(renderSpendHead(head({ top: { key: 'a', name: '<b>x</b>', share: 0.4 } }), 7).value, /&lt;b&gt;x&lt;\/b&gt;/);
  });

  test('rough figures round to the dollar, the ten, then the hundred', () => {
    assert.deepEqual([near(47.4), near(434), near(5480), near(12_345)], ['$47', '$430', '$5,500', '$12,300']);
  });

  test('ranges name each month once, and the year only when it changes', () => {
    assert.equal(rangeLabel('2026-12-11', '2026-12-11'), '11 December');
    assert.equal(rangeLabel('2026-12-01', '2026-12-11'), '1–11 December');
    assert.equal(rangeLabel('2026-11-12', '2026-12-11'), '12 November – 11 December');
    assert.equal(rangeLabel('2025-12-12', '2026-12-11'), '12 December 2025 – 11 December 2026');
  });
});

/** The filter row's days around a window: the window's own, with today and the ledger's first day. */
const DAYS = { from: '2026-12-01', to: '2026-12-11', today: '2026-12-11', firstDate: '2026-10-15' };

describe('renderSpendFilters', () => {
  test('window and source as links; the current one marked; each keeps the other and the month', () => {
    const out = renderSpendFilters({ window: { kind: 'month' }, scope: 'claude', scopes: ['all', 'claude', 'copilot'], month: '2026-11', ...DAYS }).value;
    assert.match(out, /<a href="\/spend\?days=7&amp;source=claude&amp;month=2026-11">7 days<\/a>/);
    assert.match(out, /<a href="\/spend\?days=month&amp;source=claude&amp;month=2026-11" aria-current="true">This month<\/a>/);
    assert.match(out, /<a href="\/spend\?days=month&amp;month=2026-11">All<\/a>/);
    assert.match(out, /<a href="\/spend\?days=month&amp;source=claude&amp;month=2026-11" aria-current="true">Claude Code<\/a>/);
    assert.equal(out.match(/aria-current/g)!.length, 2, 'one window and one source');
    assert.match(out, /role="group" aria-labelledby="spend-window"><span class="seg-label" id="spend-window">Window<\/span>/);
  });

  test('a window the row does not offer shows as its own, selected', () => {
    const out = renderSpendFilters({ window: { kind: 'days', days: 14 }, scope: 'all', scopes: ['all'], ...DAYS }).value;
    assert.match(out, /<a href="\/spend\?days=14" aria-current="true">14 days<\/a>/);
    assert.doesNotMatch(out, /Source/, 'one source: nothing to pick');
  });

  test('a Spend address carries what it needs and no more', () => {
    assert.equal(spendHref({ window: { kind: 'days', days: 30 } }), '/spend?days=30');
    assert.equal(spendHref({ window: { kind: 'month' }, scope: 'all', month: null }), '/spend?days=month');
    assert.equal(spendHref({ window: { kind: 'days', days: 7 }, scope: 'cursor', month: '2026-10' }), '/spend?days=7&source=cursor&month=2026-10');
  });
});

describe('renderCalendar', () => {
  let db: DatabaseType.Database;
  before(() => {
    db = ledgerDb();
    for (const [d, usd] of [['2026-11-30', 10], ['2026-12-01', 25], ['2026-12-02', 13], ['2026-12-03', 22], ['2026-12-06', 1251.4], ['2026-12-07', 18], ['2026-12-11', 0.3]] as const) spend(db, d, usd);
    merged(db, 's1', 'fernwood/atlas', 412, at(2026, 12, 2));
    for (let n = 1; n <= 4; n++) merged(db, `m${n}`, 'fernwood/atlas', 500 + n, at(2026, 12, 6));
  });
  const render = (month = '2026-12', now = NOW) =>
    renderCalendar(buildCalendar(db, { month, now }), { window: { kind: 'days', days: 30 }, scope: 'all', thisYear: '2026' }).value;

  test('a table with a heading per weekday, and a row per week', () => {
    const out = render();
    assert.match(out, /<section class="card cal-card" id="calendar" aria-labelledby="cal-h">/);
    assert.match(out, /<h2 class="label" id="cal-h">December, day by day<\/h2>/);
    assert.match(out, /<th role="columnheader" scope="col"><abbr title="Monday">Mon<\/abbr><\/th>/);
    assert.match(out, /<caption class="sr-only">What each day of December 2026 cost, and each week, estimated<\/caption>/);
    assert.equal(out.match(/<tr role="row">/g)!.length, 6, 'the heading row and five weeks');
  });

  test('a day: its shade, whole dollars, its merges said aloud, today marked', () => {
    const out = render();
    // Each day so far also carries its tip and link (tests/spend-chart-tips.test.ts reads them).
    assert.match(out, /<td role="cell" class="cal-day" data-level="1" data-tip="[^"]+" data-href="[^"]+"><span class="cal-n">1<\/span><b>\$25<\/b><\/td>/);
    assert.match(out, /<span class="cal-n">2<\/span><span class="cal-m" aria-hidden="true">◆<\/span><b>\$13<\/b><span class="sr-only">, 1 PR merged<\/span>/);
    assert.match(out, /<span class="cal-m" aria-hidden="true">◆4<\/span><b><span class="cal-full">\$1,251<\/span><span class="cal-short" aria-hidden="true">\$1\.3k<\/span><\/b><span class="sr-only">, 4 PRs merged<\/span>/);
    assert.match(out, /<td role="cell" class="cal-day" data-level="1" aria-current="date" data-tip="[^"]+" data-href="[^"]+"><span class="cal-n">11<\/span><b>&lt;\$1<\/b><span class="sr-only">, today<\/span><\/td>/);
    assert.match(out, /<span class="cal-n">4<\/span><b><span aria-hidden="true">—<\/span><span class="sr-only">nothing spent<\/span><\/b>/);
    assert.match(out, /<td role="cell" class="cal-day cal-ahead"><span class="cal-n">12<\/span><\/td>/, 'a day to come: no shade, no figure');
  });

  test('a week: its total, merges, and the week under way against last week', () => {
    const out = render();
    assert.match(out, /<td role="cell" class="cal-wk"><span class="cal-wk-l" aria-hidden="true">Week<\/span><b>\$1,311<\/b><span><span aria-hidden="true">◆<\/span> 5 merged<\/span><\/td>/);
    // This week to Friday: $18.30 against $70 the same days before.
    assert.match(out, /<b>\$18<\/b><span><span class="down">−74%<\/span> on last week by Fri<\/span><\/td>/);
    assert.match(out, /<td role="cell" class="cal-wk cal-wk-ahead"><\/td>/, 'a week to come has no total');
  });

  test('a small last week is given as a figure, not a percentage', () => {
    const out = render('2026-12', new Date(2026, 11, 1, 15));
    assert.match(out, /<span>\$0 last week by Tue<\/span>/);
  });

  test('the months either side, kept on the same window, back to the calendar', () => {
    const out = render();
    assert.match(out, /<nav class="cal-nav" aria-label="Months"><a href="\/spend\?days=30&amp;month=2026-11#calendar" rel="prev">‹ November<\/a><\/nav>/);
    const nov = render('2026-11');
    assert.match(nov, /rel="next">December ›<\/a>/);
    assert.doesNotMatch(nov, /rel="prev"/, 'nothing before the ledger begins');
  });

  test('the legend names its step; another year names its year', () => {
    assert.match(render(), /<p class="cal-legend"><span>less<\/span>(<i data-level="\d"><\/i>){5}<span>more · steps of \$300<\/span><\/p>/);
    const last = renderCalendar(buildCalendar(db, { month: '2025-12', now: NOW }), { window: { kind: 'month' }, scope: 'all', thisYear: '2026' }).value;
    assert.match(last, /December 2025, day by day/);
  });

  test('every class the top of Spend draws has a rule in the stylesheet', () => {
    const css = readFileSync(new URL('../src/dashboard/static/dashboard.css', import.meta.url), 'utf8');
    const html = [
      render(),
      render('2026-11'),
      renderSpendHead(head({ scope: 'claude' }), 11).value,
      renderSpendHead(head({}, { forecast: null }), 11).value,
      renderSpendFilters({ window: { kind: 'days', days: 14 }, scope: 'all', scopes: ['all', 'claude'], ...DAYS }).value,
      renderSpendFilters({ window: { kind: 'range', from: '2026-09-01', to: '2026-09-30' }, scope: 'claude', scopes: ['all', 'claude'], by: 'models', ...DAYS }).value,
    ].join('');
    const classes = new Set([...html.matchAll(/class="([^"]+)"/g)].flatMap((m) => m[1]!.split(/\s+/)));
    // A day of another month is an empty cell: nothing to style.
    const styledElsewhere = new Set(['cal-out']);
    const missing = [...classes].filter((c) => !styledElsewhere.has(c) && !new RegExp(`\\.${c.replace(/[-]/g, '\\-')}(?![\\w-])`).test(css));
    assert.deepEqual(missing, []);
    for (const c of ['cal-day', 'cal-wk-ahead', 'cal-short', 'seg']) assert.ok(classes.has(c), `${c} not drawn, so not checked`);
  });

  test('whole dollars: cents never show, a few cents read as under a dollar', () => {
    assert.deepEqual([dollars(0), dollars(0.3), dollars(8.95), dollars(1251.4)], ['$0', '<$1', '$9', '$1,251']);
  });
});

describe('renderLedgerEmpty', () => {
  test('an empty ledger gets the onboarding', () => {
    assert.match(renderLedgerEmpty(), /Don't see your trail\?/);
    assert.match(renderLedgerEmpty(), /class="card empty-state"/);
  });
});

// ── The route ─────────────────────────────────────────────────────────────────

describe('GET /spend', () => {
  let app: FastifyInstance;
  let dir: string;
  let db: DatabaseType.Database;
  const env = process.env.TOKENTRAIL_CONFIG;

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'tt-spend-top-'));
    _setSettingsDirForTest(dir);
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ monthlyBudgetUsd: 600 }));
    process.env.TOKENTRAIL_CONFIG = join(dir, 'config.json');
    resetConfigCache();
    db = new Database(':memory:');
    runMigrations(db);
    seedDemoLedger(db, { now: new Date() });
    _setDbForTest(db);
    const log = console.log;
    console.log = () => {};
    try {
      await runRollup({ cluster: false });
    } finally {
      console.log = log;
    }
    seedDemoFindingStates(db);
    app = buildServer({ defaultDays: 30, authToken: null, freshen: false, limits: async () => null });
  });

  after(async () => {
    await app.close();
    _setDbForTest(null);
    _setSettingsDirForTest(null);
    if (env === undefined) delete process.env.TOKENTRAIL_CONFIG;
    else process.env.TOKENTRAIL_CONFIG = env;
    resetConfigCache();
    rmSync(dir, { recursive: true, force: true });
  });

  const get = async (url: string) => {
    const res = await app.inject({ url });
    assert.equal(res.statusCode, 200, url);
    return res.body;
  };

  test('the masthead, then the filters, then the calendar, then the breakdown', async () => {
    const page = await get('/spend');
    const order = ['class="mast spend-mast"', 'class="spend-filters"', 'id="calendar"', 'id="breakdown"'].map((s) => page.indexOf(s));
    assert.ok(order.every((i) => i > 0), JSON.stringify(order));
    assert.deepEqual([...order].sort((a, b) => a - b), order);
    assert.doesNotMatch(page, /hero-card|Trail so far|name="days"|page-filters/, 'the old total card and the shell selects are gone');
    assert.match(page, /<span class="est">estimated<\/span>/);
  });

  test('the masthead total is the same window as the rows below it', async () => {
    for (const days of [7, 30]) {
      const page = await get(`/spend?days=${days}`);
      const total = buildOverview({ db, days }).totalUsd;
      const shown = `$${Math.round(total).toLocaleString('en-US')} in the last ${days} days.`;
      assert.ok(page.includes(`<h1>${shown}`), `${days}: ${shown}`);
    }
  });

  test('a source scopes the masthead total too, as it does the rows', async () => {
    const page = await get('/spend?days=30&source=claude');
    const claude = buildOverview({ db, days: 30, rollupTable: materializeScopedRollup(db, 'claude') }).totalUsd;
    const all = buildOverview({ db, days: 30 }).totalUsd;
    assert.notEqual(Math.round(claude), Math.round(all), 'the demo has spend outside Claude Code, or this proves nothing');
    assert.ok(page.includes(`<h1>$${Math.round(claude).toLocaleString('en-US')} in the last 30 days.`));
  });

  test('This month is a window of its own, with the budget', async () => {
    const page = await get('/spend?days=month');
    assert.match(page, /<a href="\/spend\?days=month" aria-current="true">This month<\/a>/);
    assert.match(page, /<h1>\$[\d,]+ in [A-Z][a-z]+ so far\./);
    assert.match(page, /\$600 budget/);
  });

  test('Today, the menu bar and Spend name one forecast for the month, hidden projects in', async () => {
    const budget = buildBudget(db, { budgetUsd: 600, cycleStartDay: 1 })!;
    assert.ok(budget.projectionReliable, 'the demo has eight weeks of history');
    // Dated to the cycle's last day: with a cycle from the 1st, the month's.
    const now = new Date();
    const by = new Date(now.getFullYear(), now.getMonth() + 1, 0).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
    const said = `heading for about ${near(budget.projectedUsd)} by ${by}, likely ${nearRange(budget.projectedLowUsd!, budget.projectedHighUsd!)}`;
    assert.ok((await get('/')).includes(said), `Today: ${said}`);
    // The menu bar draws its budget bar from /api/today.
    const api = JSON.parse(await get('/api/today')) as { budget: { projectedUsd: number; projectedLowUsd: number; projectedHighUsd: number } };
    assert.deepEqual([api.budget.projectedUsd, api.budget.projectedLowUsd, api.budget.projectedHighUsd], [budget.projectedUsd, budget.projectedLowUsd, budget.projectedHighUsd]);
    // Spend reads its own count of the ledger, the rollup, and with nothing hidden comes to the same figure.
    const spend = buildSpendHead(db, { window: { kind: 'month' }, now: new Date() }).month.forecast!;
    assert.ok(Math.abs(spend.usd - budget.projectedUsd) < 0.5, `Spend ${spend.usd}, the budget ${budget.projectedUsd}`);
    // Hide a project: Spend's own figure leaves it out, and the budget's, which
    // still counts it, is the one weighed against the budget: the total's, or a
    // source's own cap when the page is scoped to that source.
    const h1Of = async (url: string) => (await get(url)).match(/<h1>(.*?)<\/h1>/)![1]!;
    const weighed = (visibleUsd: number, b: { spentUsd: number; projectedUsd: number }, cap: number) => {
      const clause = b.spentUsd >= cap ? 'already past' : b.projectedUsd > cap ? 'over' : b.projectedUsd > cap * 0.9 ? 'just inside' : 'inside';
      const lead = near(visibleUsd) === near(b.projectedUsd) ? `ends near ${near(b.projectedUsd)}, ` : `ends near ${near(visibleUsd)}, or ${near(b.projectedUsd)} counting hidden projects, `;
      return `${lead}${clause} the $${cap} budget.`;
    };
    const settings = readSettings();
    writeSettings({ ...settings, hiddenProjects: [DEMO_HIDDEN_PATTERN] });
    try {
      const h1 = await h1Of('/spend?days=month');
      const visible = buildSpendHead(db, { window: { kind: 'month' }, now: new Date(), hidden: [DEMO_HIDDEN_PATTERN] }).month.forecast!;
      assert.ok(visible.usd < budget.projectedUsd, 'the hidden project has spent in the last 8 weeks, or this proves nothing');
      assert.ok(h1.includes(`ends near ${near(visible.usd)}`), h1);
      assert.ok(h1.includes(weighed(visible.usd, budget, 600)), h1);
      assert.ok((await get('/')).includes(said), 'Today still counts the hidden project');

      writeFileSync(join(dir, 'config.json'), JSON.stringify({ monthlyBudgetUsd: 600, sourceBudgets: { claude: 400 } }));
      resetConfigCache();
      const claude = buildBudget(db, { budgetUsd: 600, cycleStartDay: 1, sourceBudgets: { claude: 400, copilot: null, cursor: null } })!.sources[0]!;
      assert.ok(Math.round(claude.projectedUsd) !== Math.round(budget.projectedUsd), 'the demo spends outside Claude Code, or this proves nothing');
      const claudeVisible = buildSpendHead(db, { window: { kind: 'month' }, now: new Date(), hidden: [DEMO_HIDDEN_PATTERN], rollupTable: materializeScopedRollup(db, 'claude') }).month.forecast!;
      const scoped = await h1Of('/spend?days=month&source=claude');
      assert.ok(scoped.includes(weighed(claudeVisible.usd, claude, 400)), scoped);
    } finally {
      writeSettings(settings);
      writeFileSync(join(dir, 'config.json'), JSON.stringify({ monthlyBudgetUsd: 600 }));
      resetConfigCache();
    }
  });

  test('the budget joins the sentence only when its cycle is the calendar month; a source has its own', async () => {
    const config = (o: object) => {
      writeFileSync(join(dir, 'config.json'), JSON.stringify(o));
      resetConfigCache();
    };
    try {
      config({ monthlyBudgetUsd: 600, budgetCycleStartDay: 15 });
      assert.doesNotMatch(await get('/spend?days=month'), /budget\./, 'a cycle from the 15th is not this month');
      config({ sourceBudgets: { claude: 400 } });
      assert.match(await get('/spend?days=month&source=claude'), /\$400 budget/);
      assert.doesNotMatch(await get('/spend?days=month'), /budget\./, 'no budget for every source together');
    } finally {
      config({ monthlyBudgetUsd: 600 });
    }
  });

  test('a source scopes the page and stays on every filter link', async () => {
    const page = await get('/spend?source=claude&days=7');
    assert.match(page, /· Claude Code <span class="est">/);
    assert.match(page, /<a href="\/spend\?days=7&amp;source=claude" aria-current="true">Claude Code<\/a>/);
    assert.match(page, /<a href="\/spend\?days=30&amp;source=claude">30 days<\/a>/);
  });

  test('another month on the calendar; a month to come falls back to this one', async () => {
    const now = new Date();
    const back = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const prev = localYmd(back).slice(0, 7);
    const page = await get(`/spend?month=${prev}`);
    assert.match(page, new RegExp(`<h2 class="label" id="cal-h">${back.toLocaleDateString('en-GB', { month: 'long' })}(?: \\d{4})?, day by day</h2>`));
    assert.match(page, new RegExp(`<a href="/spend\\?days=30&amp;month=${prev}" aria-current="true">30 days</a>`), 'the filters keep the month');
    const ahead = await get('/spend?month=2999-01');
    assert.match(ahead, new RegExp(`id="cal-h">${now.toLocaleDateString('en-GB', { month: 'long' })}, day by day`));
  });

  test('an empty ledger is onboarding, with no masthead to show', async () => {
    _setDbForTest(ledgerDb());
    try {
      const page = await get('/spend');
      assert.match(page, /Don't see your trail\?/);
      assert.doesNotMatch(page, /spend-mast|id="calendar"/);
    } finally {
      _setDbForTest(db);
    }
  });

  test('a quiet window of a real ledger is $0, not onboarding', async () => {
    const quiet = ledgerDb();
    spend(quiet, addDays(localYmd(new Date()), -40), 12);
    _setDbForTest(quiet);
    try {
      const page = await get('/spend?days=7');
      assert.match(page, /<h1>\$0 in the last 7 days\./);
      assert.doesNotMatch(page, /Don't see your trail\?/);
    } finally {
      _setDbForTest(db);
    }
  });
});
