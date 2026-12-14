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
import { _setSettingsDirForTest } from '../src/lib/settings.js';
import { resetConfigCache } from '../src/lib/config.js';
import { seedDemoLedger } from '../src/demo/ledger.js';
import { runRollup } from '../src/commands/rollup.js';
import { buildServer } from '../src/dashboard/server.js';
import { materializeScopedRollup } from '../src/dashboard/data/scoped-rollup.js';
import {
  MAX_WINDOW_DAYS,
  addDays,
  buildCalendar,
  buildSpendHead,
  monthTrail,
  daysBetween,
  localYmd,
  parseSpendRange,
  windowDays,
  windowRange,
  type SpendHeadVM,
  type SpendWindow,
} from '../src/dashboard/data/spend.js';
import { buildSpendBreakdown, priorRange, type SpendBreakdownVM } from '../src/dashboard/data/spend-breakdown.js';
import type { PrStripVM } from '../src/dashboard/data/spend-prs.js';
import { renderSpendBreakdown } from '../src/dashboard/render/spend-breakdown.js';
import { RANGE_FORM_ID, rangeLabel, rangeWords, renderSpendFilters, renderSpendHead, renderSpendTop, shortRange, spendHref } from '../src/dashboard/render/spend.js';

// Custom…: a fixed range of days on Spend, from its address to every part of
// the page. A preset window ends today and moves with it; a range doesn't.

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3') as typeof DatabaseType;

/** Mid-afternoon on 11 December 2026, where the tests run. */
const NOW = new Date(2026, 11, 11, 15, 0, 0);
const TODAY = '2026-12-11';

const range = (from: string, to: string): SpendWindow => ({ kind: 'range', from, to });

describe('a range from its address', () => {
  test('two real days, in order, up to today', () => {
    assert.deepEqual(parseSpendRange('2026-09-01', '2026-09-30', NOW), range('2026-09-01', '2026-09-30'));
    assert.deepEqual(parseSpendRange(TODAY, TODAY, NOW), range(TODAY, TODAY), 'one day, today');
  });

  test('a pair given backwards is turned round', () => {
    assert.deepEqual(parseSpendRange('2026-09-30', '2026-09-01', NOW), range('2026-09-01', '2026-09-30'));
  });

  test('days after today are cut to today; a range starting after today is none', () => {
    assert.deepEqual(parseSpendRange('2026-12-01', '2027-01-15', NOW), range('2026-12-01', TODAY));
    assert.equal(parseSpendRange('2026-12-12', '2026-12-20', NOW), null);
  });

  test('anything but two real days is none', () => {
    const bad: Array<[unknown, unknown]> = [
      ['2026-02-29', '2026-03-05'], // 2026 has no leap day
      ['2026-13-01', '2026-12-01'],
      ['2026-11-31', '2026-12-01'],
      ['2026-9-1', '2026-09-30'],
      ['1999-12-31', '2000-01-31'],
      ['2026-09-01', undefined],
      [undefined, undefined],
      [['2026-09-01'], '2026-09-30'],
      ['2026-09-01T00:00', '2026-09-30'],
    ];
    for (const [a, b] of bad) assert.equal(parseSpendRange(a, b, NOW), null, `${String(a)} → ${String(b)}`);
    assert.deepEqual(parseSpendRange('2024-02-29', '2024-03-01', NOW), range('2024-02-29', '2024-03-01'), 'a real leap day');
  });

  test('past two years, a range keeps its last 730 days', () => {
    const long = parseSpendRange('2023-01-01', '2026-06-30', NOW)!;
    assert.equal(long.kind, 'range');
    assert.equal(windowRange(long, NOW).days, MAX_WINDOW_DAYS);
    assert.deepEqual(long, range(addDays('2026-06-30', -(MAX_WINDOW_DAYS - 1)), '2026-06-30'));
    const exact = parseSpendRange(addDays(TODAY, -(MAX_WINDOW_DAYS - 1)), TODAY, NOW)!;
    assert.equal(windowRange(exact, NOW).days, MAX_WINDOW_DAYS, 'exactly two years is kept whole');
    const over = parseSpendRange(addDays(TODAY, -MAX_WINDOW_DAYS), TODAY, NOW)!;
    assert.deepEqual(windowRange(over, NOW), { from: addDays(TODAY, -(MAX_WINDOW_DAYS - 1)), to: TODAY, days: MAX_WINDOW_DAYS }, 'a day over loses its first day');
  });

  test('its address carries the two days, the source and the tab, and no ?days=', () => {
    assert.equal(spendHref({ window: range('2026-09-01', '2026-09-30') }), '/spend?from=2026-09-01&to=2026-09-30');
    assert.equal(
      spendHref({ window: range('2026-09-01', '2026-09-30'), scope: 'claude', month: '2026-08', by: 'models' }),
      '/spend?from=2026-09-01&to=2026-09-30&source=claude&month=2026-08&by=models'
    );
  });
});

describe('a range in days', () => {
  test('both ends count, across a clock change, a leap day and a new year', () => {
    assert.deepEqual(windowRange(range('2026-09-01', '2026-09-30'), NOW), { from: '2026-09-01', to: '2026-09-30', days: 30 });
    assert.equal(windowRange(range('2026-03-01', '2026-03-31'), NOW).days, 31, 'March, whose clocks change in most zones');
    assert.equal(windowRange(range('2024-02-28', '2024-03-01'), NOW).days, 3);
    assert.equal(windowRange(range('2025-12-30', '2026-01-02'), NOW).days, 4);
    assert.equal(windowRange(range(TODAY, TODAY), NOW).days, 1);
    assert.equal(daysBetween('2026-12-11', '2026-12-01'), -10);
  });

  test('the days before a range are the same number of days just before it', () => {
    assert.deepEqual(priorRange(range('2026-09-01', '2026-09-30'), '2026-09-01', '2026-09-30'), { from: '2026-08-02', to: '2026-08-31' });
    assert.deepEqual(priorRange(range(TODAY, TODAY), TODAY, TODAY), { from: '2026-12-10', to: '2026-12-10' });
  });

  test('pages that count back from today: a link reaches the start; a receipt only fits a range that ends today', () => {
    assert.deepEqual(windowDays({ kind: 'days', days: 30 }, NOW), { reach: 30, exact: 30 });
    assert.deepEqual(windowDays({ kind: 'month' }, NOW), { reach: 11, exact: 11 });
    assert.deepEqual(windowDays(range('2026-12-02', TODAY), NOW), { reach: 10, exact: 10 }, 'ends today: receipts fit');
    assert.deepEqual(windowDays(range('2026-09-01', '2026-09-30'), NOW), { reach: 102, exact: null }, 'ends before today: no receipt fits');
    assert.deepEqual(windowDays(range('2023-01-01', '2023-01-31'), NOW), { reach: MAX_WINDOW_DAYS, exact: null }, 'a link reaches two years at most');
  });
});

describe('a range in words', () => {
  test('the long label names another year than this one', () => {
    assert.equal(rangeLabel('2026-09-01', '2026-09-30', '2026'), '1–30 September');
    assert.equal(rangeLabel('2025-09-01', '2025-09-30', '2026'), '1–30 September 2025');
    assert.equal(rangeLabel('2025-11-12', '2025-12-03', '2026'), '12 November – 3 December 2025');
    assert.equal(rangeLabel('2025-12-12', '2026-01-03', '2026'), '12 December 2025 – 3 January 2026');
    assert.equal(rangeLabel('2025-07-04', '2025-07-04', '2026'), '4 July 2025');
    assert.equal(rangeLabel('2025-09-01', '2025-09-30'), '1–30 September', 'without this year, as before');
  });

  test('the button names it short', () => {
    assert.equal(shortRange('2026-11-12', '2026-12-03', '2026'), '12 Nov – 3 Dec');
    assert.equal(shortRange('2026-09-01', '2026-09-30', '2026'), '1–30 Sept');
    assert.equal(shortRange('2026-12-03', '2026-12-03', '2026'), '3 Dec');
    assert.equal(shortRange('2025-12-12', '2026-01-03', '2026'), '12 Dec 2025 – 3 Jan 2026');
    assert.equal(shortRange('2025-11-12', '2025-12-03', '2026'), '12 Nov – 3 Dec 2025');
  });

  test('the masthead says it in a sentence', () => {
    assert.equal(rangeWords('2026-12-03', '2026-12-03', TODAY), 'on 3 December');
    assert.equal(rangeWords(TODAY, TODAY, TODAY), 'today');
    assert.equal(rangeWords('2026-09-01', '2026-09-30', TODAY), 'from 1 to 30 September');
    assert.equal(rangeWords('2025-09-01', '2025-09-30', TODAY), 'from 1 to 30 September 2025');
    assert.equal(rangeWords('2026-11-12', '2026-12-03', TODAY), 'from 12 November to 3 December');
    assert.equal(rangeWords('2026-11-12', TODAY, TODAY), 'from 12 November to today');
    assert.equal(rangeWords('2026-12-01', TODAY, TODAY), 'from 1 December to today');
    assert.equal(rangeWords('2025-12-12', '2026-01-03', TODAY), 'from 12 December 2025 to 3 January 2026');
    assert.equal(rangeWords('2025-12-12', TODAY, TODAY), 'from 12 December 2025 to today');
  });
});

function head(over: Partial<SpendHeadVM> = {}): SpendHeadVM {
  return {
    window: range('2026-09-01', '2026-09-30'),
    from: '2026-09-01',
    to: '2026-09-30',
    scope: 'all',
    hasData: true,
    firstDate: '2026-06-02',
    today: TODAY,
    totalUsd: 436,
    top: { key: 'repo:fernwood/atlas', name: 'atlas', share: 0.6 },
    merged: 3,
    month: { month: '2026-12', spentUsd: 517, forecast: { usd: 910, lowUsd: 750, highUsd: 1100, historyDays: 56 }, budgetUsd: null },
    ...over,
  };
}

describe('the masthead over a range', () => {
  test('its days in the sentence, while the forecast stays on this month', () => {
    const out = renderSpendHead(head(), 102).value;
    assert.match(out, /<p class="meta">1–30 September <span class="est">estimated<\/span><\/p>/);
    assert.match(out, /<h1>\$436 from 1 to 30 September\. At your usual pace December ends near \$910\.<\/h1>/);
    assert.match(out, /href="\/project\/repo%3Afernwood%2Fatlas\?days=102"/, 'the project link reaches back to the range');
    const past = renderSpendHead(head({ window: range('2025-09-01', '2025-09-30'), from: '2025-09-01', to: '2025-09-30' }), 730).value;
    assert.match(past, /<p class="meta">1–30 September 2025 /);
    assert.match(past, /<h1>\$436 from 1 to 30 September 2025\./);
  });

  test('its total counts only its days; the month and the forecast are the same as any window’s', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    const insert = db.prepare(
      `INSERT INTO feature_rollups (id, date, feature_key, feature_name, repo, total_cost_usd, sessions_count)
       VALUES (?, ?, 'fernwood/atlas::saved-searches', 'Saved searches', 'fernwood/atlas', ?, 1)`
    );
    // A dollar a day from 1 August to today, and $100 on the range's first and last days.
    for (let d = '2026-08-01'; d <= TODAY; d = addDays(d, 1)) insert.run(`r-${d}`, d, d === '2026-09-01' || d === '2026-09-30' ? 100 : 1);
    db.prepare(
      `INSERT INTO session_prs (session_id, repo, pr_number, pr_title, pr_url, pr_state, head_branch, merged_at) VALUES
         ('s1', 'fernwood/atlas', 1, 't', 'u', 'merged', 'feat/a', '2026-09-15T12:00:00'),
         ('s1', 'fernwood/atlas', 2, 't', 'u', 'merged', 'feat/a', '2026-10-15T12:00:00')`
    ).run();
    const r = buildSpendHead(db, { window: range('2026-09-01', '2026-09-30'), now: NOW });
    assert.equal(r.totalUsd, 228, '28 days at $1 and two at $100');
    assert.equal(r.merged, 1, 'only the PR merged in the range');
    assert.equal(r.today, TODAY);
    assert.equal(r.firstDate, '2026-08-01');
    const preset = buildSpendHead(db, { window: { kind: 'days', days: 30 }, now: NOW });
    assert.deepEqual(r.month, preset.month, "December's spend and forecast don't depend on the window");
    assert.equal(r.month.month, '2026-12');
    db.close();
  });
});

describe('a range in another year, on the page', () => {
  // September 2025, seen in December 2026: every label that names the range or its month says 2025.
  const from = '2025-09-01';
  const to = '2025-09-30';

  test('the calendar, its trail and the PR strip name the year', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    const calendar = buildCalendar(db, { month: '2025-09', now: NOW });
    const prs = { from, to, anyPrs: true, prs: [], cost: { prsCounted: 0, prsSettling: 0, medianUsd: null } } as unknown as PrStripVM;
    const out = renderSpendTop({
      head: head({ window: range(from, to), from, to }),
      calendar,
      trail: monthTrail(calendar, { forecast: null, budgetUsd: null }),
      prs,
      scopes: ['all'],
      month: null,
      days: 730,
    }).value;
    assert.match(out, /<h2 class="label" id="cal-h">September 2025, day by day<\/h2>/);
    assert.match(out, /<h2 class="label" id="mt-h">September 2025’s trail<\/h2>/);
    assert.match(out, /No PRs merged 1–30 September 2025\./);
    db.close();
  });

  test('the breakdown names it too', () => {
    const vm: SpendBreakdownVM = { from, to, days: [], today: to, thisYear: '2026', built: null, prior: null, colors: {}, slots: {} };
    const prs = { from, to, anyPrs: false, prs: [], cost: {} } as unknown as PrStripVM;
    const out = renderSpendBreakdown({ vm, by: 'projects', window: range(from, to), scope: 'cursor', month: null, receiptDays: null, prs }).value;
    assert.match(out, /<span class="built-aside">1–30 September 2025<\/span>/);
  });
});

const DAYS = { today: TODAY, firstDate: '2026-06-02' };

describe('the Custom… form', () => {
  const windowGroup = (out: string) => out.slice(out.indexOf('id="spend-window"'), out.indexOf('</div>', out.indexOf('id="spend-window"')));

  test('beside the presets, Custom… opens the form and is not selected', () => {
    const out = renderSpendFilters({ window: { kind: 'days', days: 30 }, scope: 'all', scopes: ['all'], from: '2026-11-12', to: TODAY, ...DAYS }).value;
    const group = windowGroup(out);
    assert.match(group, new RegExp(`<button type="button" class="seg-custom" popovertarget="${RANGE_FORM_ID}">Custom…</button>`));
    assert.equal(group.match(/aria-current/g)?.length, 1, 'only 30 days is selected');
    assert.match(out, new RegExp(`<div class="range-pop" id="${RANGE_FORM_ID}" popover role="dialog" aria-labelledby="spend-range-h">`));
    assert.match(out, /<p class="range-h" id="spend-range-h">Custom range<\/p>/);
  });

  test('over a range, the button names it and is the one selected', () => {
    const out = renderSpendFilters({ window: range('2026-09-01', '2026-09-30'), scope: 'all', scopes: ['all'], from: '2026-09-01', to: '2026-09-30', ...DAYS }).value;
    const group = windowGroup(out);
    assert.match(group, /<button type="button" class="seg-custom" popovertarget="spend-range" aria-current="true"><span class="sr-only">Custom range, <\/span>1–30 Sept<\/button>/);
    assert.equal(group.match(/aria-current/g)?.length, 1, 'no preset is selected');
    assert.match(group, /<a href="\/spend\?days=30">30 days<\/a>/, 'a preset leaves the range');
  });

  test('the form starts on the window shown, ends today at the latest, and asks for both days', () => {
    const out = renderSpendFilters({ window: { kind: 'days', days: 30 }, scope: 'all', scopes: ['all'], from: '2026-11-12', to: TODAY, ...DAYS }).value;
    assert.match(out, /<form method="get" action="\/spend">/);
    assert.match(out, /<label class="range-field"><span>From<\/span><input type="date" name="from" value="2026-11-12" max="2026-12-11" required autofocus><\/label>/);
    assert.match(out, /<label class="range-field"><span>To<\/span><input type="date" name="to" value="2026-12-11" max="2026-12-11" required><\/label>/);
    assert.match(out, /<button type="submit" class="range-go">Show these days<\/button>/);
    assert.match(out, /<button type="button" class="range-cancel" popovertarget="spend-range" popovertargetaction="hide">Cancel<\/button>/);
    assert.match(out, /The ledger starts on 2 June\./);
    assert.equal(out.match(/autofocus/g)?.length, 1, 'only From takes focus when the form opens');
  });

  test('it keeps the source and the tab, never the month or ?days=', () => {
    const scoped = renderSpendFilters({ window: { kind: 'month' }, scope: 'claude', scopes: ['all', 'claude'], month: '2026-10', by: 'features', from: '2026-12-01', to: TODAY, ...DAYS }).value;
    const form = scoped.slice(scoped.indexOf('<form'), scoped.indexOf('</form>'));
    assert.match(form, /<input type="hidden" name="source" value="claude">/);
    assert.match(form, /<input type="hidden" name="by" value="features">/);
    assert.doesNotMatch(form, /name="month"|name="days"/);
    const plain = renderSpendFilters({ window: { kind: 'month' }, scope: 'all', scopes: ['all'], by: 'projects', from: '2026-12-01', to: TODAY, ...DAYS }).value;
    assert.doesNotMatch(plain.slice(plain.indexOf('<form'), plain.indexOf('</form>')), /type="hidden"/, 'the defaults stay out');
  });

  test('the stylesheet: Custom… dresses like its neighbours; two rows of three on a phone; it anchors only where it can', () => {
    const css = readFileSync(new URL('../src/dashboard/static/dashboard.css', import.meta.url), 'utf8');
    assert.match(css, /^\.seg a, \.seg button \{\n  display: inline-flex;/m, 'the button takes the links’ shape');
    assert.match(css, /\.seg a\[aria-current="true"\], \.seg button\[aria-current="true"\] \{/, 'and their selected look');
    // The phone block that stacks the filter row.
    const phone = css.slice(css.lastIndexOf('@media (max-width: 700px)', css.indexOf('.spend-filters { flex-direction: column')));
    const block = phone.slice(0, phone.indexOf('\n}\n'));
    assert.match(block, /\.spend-filters \{ flex-direction: column/);
    assert.match(block, /\.seg-window \.seg \{ grid-auto-flow: row; grid-template-columns: repeat\(3, minmax\(0, 1fr\)\); \}/);
    assert.match(block, /\.seg a, \.seg button \{[^}]*min-height: 44px/, 'phone targets stay 44px tall');
    const anchored = css.slice(css.indexOf('@supports (position-area: bottom)'));
    assert.ok(css.includes('@supports (position-area: bottom)'), 'anchoring is behind a support check');
    assert.match(anchored.slice(0, anchored.indexOf('\n}\n')), /@media \(min-width: 701px\)[\s\S]*position-anchor: --spend-range/, 'and only on a wide screen');
    assert.match(css, /\.range-field input \{[^}]*min-height: 44px/);
  });

  test('a ledger in another year is named with it', () => {
    const out = renderSpendFilters({ window: { kind: 'days', days: 30 }, scope: 'all', scopes: ['all'], from: '2026-11-12', to: TODAY, today: TODAY, firstDate: '2025-03-09' }).value;
    assert.match(out, /The ledger starts on 9 March 2025\./);
  });
});

describe('a range on the demo ledger', () => {
  let app: FastifyInstance;
  let dir: string;
  let db: DatabaseType.Database;
  const env = process.env.TOKENTRAIL_CONFIG;
  const now = new Date();
  const today = localYmd(now);
  // The demo's sessions run back about eight weeks from today. The past
  // range ends on last month's last day, so its calendar month is never this one.
  const lastMonthEnd = addDays(`${today.slice(0, 7)}-01`, -1);
  const past = range(addDays(lastMonthEnd, -20), lastMonthEnd);
  const toToday = range(addDays(today, -9), today);

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'tt-spend-range-'));
    _setSettingsDirForTest(dir);
    process.env.TOKENTRAIL_CONFIG = join(dir, 'config.json');
    writeFileSync(join(dir, 'config.json'), JSON.stringify({}));
    resetConfigCache();
    db = new Database(':memory:');
    runMigrations(db);
    seedDemoLedger(db, { now });
    _setDbForTest(db);
    const log = console.log;
    console.log = () => {};
    try {
      await runRollup({ cluster: false });
    } finally {
      console.log = log;
    }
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
  const href = (w: SpendWindow) => (w.kind === 'range' ? `/spend?from=${w.from}&to=${w.to}` : '');
  const breakdown = (page: string) => {
    const start = page.indexOf('id="breakdown"');
    assert.ok(start >= 0, 'the page has a breakdown');
    return page.slice(start, page.indexOf('</section>', start));
  };

  test('the breakdown adds up to the masthead over a range, in every source', () => {
    for (const scope of ['all', 'claude', 'copilot'] as const) {
      const rollupTable = materializeScopedRollup(db, scope);
      for (const window of [past, toToday, range(addDays(today, -3), addDays(today, -3))]) {
        const r = windowRange(window, now);
        const h = buildSpendHead(db, { window, now, rollupTable, scope });
        const b = buildSpendBreakdown(db, { window, from: r.from, to: r.to, scope, rollupTable, now }).built!;
        const what = `${scope} ${r.from}…${r.to}`;
        const daily = db.prepare(`SELECT SUM(total_cost_usd) AS usd, COUNT(*) AS rows FROM ${rollupTable} WHERE date >= ? AND date <= ?`).get(r.from, r.to) as { usd: number | null; rows: number };
        // The masthead adds the rollup's rows, each rounded to the cent; the
        // breakdown adds the calls, then rounds once. They can part by half a
        // cent a row, and half a cent more for the breakdown's own rounding.
        const bound = (daily.rows + 1) * 0.005 + 1e-9;        assert.ok(Math.abs(b.totalUsd - h.totalUsd) <= bound, `${what}: breakdown ${b.totalUsd} vs masthead ${h.totalUsd}, over ${daily.rows} rows`);
        for (const p of b.projects) assert.ok(Object.keys(p.byDay).every((d) => d >= r.from && d <= r.to), `${what}: ${p.name} spends inside the range`);
        assert.ok(Math.abs((daily.usd ?? 0) - h.totalUsd) <= 0.02, `${what}: the masthead is the rollup's days ${daily.usd} vs ${h.totalUsd}`);
      }
    }
    const pastHead = buildSpendHead(db, { window: past, now, rollupTable: 'feature_rollups' });
    assert.ok(pastHead.totalUsd > 0, 'the demo spends in the past range');
  });

  test('a past range: its days on top, its last month on the calendar, its PRs, and no receipts', async () => {
    const page = await get(href(past));
    const r = windowRange(past, now);
    const label = rangeLabel(r.from, r.to, today.slice(0, 4));
    assert.match(page, new RegExp(`<p class="meta">${label} <span class="est">`));
    assert.match(page, /<h1>\$[\d,.]+ from /);
    const month = new Date(`${r.to}T12:00:00Z`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
    assert.match(page, new RegExp(`What each day of ${month} cost`), 'the calendar opens on the month the range ends in');
    assert.match(page, new RegExp(`PRs merged ${label}, estimated`));
    assert.match(page, /class="seg-custom" popovertarget="spend-range" aria-current="true"/);
    assert.doesNotMatch(breakdown(page), /\/receipt\//, 'no receipt shows days that end before today');
    const reach = daysBetween(r.from, today) + 1;
    assert.match(page, new RegExp(`/project/[^"]+\\?days=${reach}"`), 'the lead project links back far enough');
    assert.match(page, new RegExp(`name="from" value="${r.from}"`), 'Custom… starts on the range');
  });

  test('a range that ends today opens receipts for exactly its days', async () => {
    const page = breakdown(await get(href(toToday)));
    assert.match(page, /href="\/receipt\/project\/[^"?]+\?days=10"/);
    const features = breakdown(await get(`${href(toToday)}&by=features`));
    assert.match(features, /href="\/receipt\/feature\/[^"?]+\?days=10"/);
  });

  test('every link on the page keeps the range', async () => {
    const page = await get(`${href(past)}&by=models`);
    const keep = `from=${past.kind === 'range' ? past.from : ''}&amp;to=${past.kind === 'range' ? past.to : ''}`;
    const top = page.slice(page.indexOf('class="spend-filters"'), page.indexOf('id="breakdown"'));
    assert.match(top, new RegExp(`href="/spend\\?${keep}&amp;source=claude&amp;by=models"`), 'the source links');
    assert.match(top, new RegExp(`href="/spend\\?${keep}&amp;month=\\d{4}-\\d{2}&amp;by=models#calendar"`), 'the calendar months');
    assert.match(breakdown(page), new RegExp(`href="/spend\\?${keep}&amp;by=features#breakdown"`), 'the tabs');
    assert.match(top, /href="\/spend\?days=30&amp;by=models"/, 'a preset leaves the range');
  });

  test('a range wins over ?days=; a broken one falls back to it', async () => {
    const both = await get(`/spend?days=7&from=${addDays(today, -40)}&to=${addDays(today, -20)}`);
    assert.match(both, /class="seg-custom" popovertarget="spend-range" aria-current="true"/);
    const broken = await get(`/spend?days=7&from=${addDays(today, -40)}&to=someday`);
    assert.match(broken, /<a href="\/spend\?days=7" aria-current="true">7 days<\/a>/);
    assert.match(broken, />Custom…<\/button>/);
  });
});
