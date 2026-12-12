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
import { median } from '../src/lib/stats.js';
import { seedDemoFindingStates, seedDemoLedger } from '../src/demo/ledger.js';
import { runRollup } from '../src/commands/rollup.js';
import { buildServer } from '../src/dashboard/server.js';
import type { CostPerPr } from '../src/dashboard/data/pr-receipts.js';
import { buildPrReceipt } from '../src/dashboard/data/receipt.js';
import { buildPrStrip, type PrStripVM, type StripPr } from '../src/dashboard/data/spend-prs.js';
import { buildCalendar, buildSpendHead, localYmd, monthTrail, windowRange, type MonthTrailVM, type SpendWindow } from '../src/dashboard/data/spend.js';
import { mergedSentence, monthTrailLabel, renderMonthTrail, renderPrStrip, stripScale } from '../src/dashboard/render/spend.js';
import { monthTrailSvg, nearRange } from '../src/dashboard/ui/month-trail-svg.js';
import { cubics, yAt } from './fixtures/svg-curve.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3') as typeof DatabaseType;

// Friday 11 December 2026, mid-afternoon, local.
const NOW = new Date(2026, 11, 11, 15, 0);
const FORECAST = { usd: 905, lowUsd: 748, highUsd: 1104, historyDays: 56 };

function cost(over: Partial<CostPerPr> = {}): CostPerPr {
  return {
    medianUsd: 34,
    prsCounted: 5,
    prsSettling: 3,
    prsReverted: 1,
    prsReverts: 0,
    survivalDays: 14,
    method: 'session-joined',
    methodText: '',
    priceBasis: 'list',
    priceBasisText: 'API list prices on the day of use',
    coverage: { countedUsd: 0, scopeUsd: 0, share: null },
    ...over,
  } as CostPerPr;
}

function pr(over: Partial<StripPr> & { number: number }): StripPr {
  return {
    repo: 'fernwood/atlas',
    title: 'Saved searches',
    mergedOn: '2026-11-20',
    usd: 40,
    row: 'counted',
    standing: { outcome: 'survived', mergedOn: '2026-11-20', daysIn: 21, revertedBy: null },
    project: { key: 'fernwood/atlas', name: 'atlas', slot: 1 },
    ...over,
  };
}

function strip(prs: StripPr[], over: Partial<PrStripVM> = {}): PrStripVM {
  return { from: '2026-11-12', to: '2026-12-11', anyPrs: true, prs, cost: cost(), ...over };
}

// ── The sentence and the scale ────────────────────────────────────────────────

describe("the masthead's PR sentence", () => {
  test('says what the counted PRs cost, and only them', () => {
    assert.equal(mergedSentence(0, cost()), 'No PRs merged.');
    assert.equal(mergedSentence(9, null), '9 PRs merged.');
    assert.equal(mergedSentence(5, cost()), '5 PRs merged, at a median of $34 each.');
    assert.equal(mergedSentence(1, cost({ prsCounted: 1 })), '1 PR merged, at $34.');
    assert.equal(mergedSentence(9, cost()), '9 PRs merged; the 5 that count toward the cost per PR took a median of $34 each.');
    assert.equal(mergedSentence(9, cost({ prsCounted: 1 })), '9 PRs merged; the one that counts toward the cost per PR took $34.');
  });

  test('a window of new PRs says none count yet; one of reverts says none count', () => {
    assert.equal(mergedSentence(4, cost({ prsCounted: 0, medianUsd: null })), '4 PRs merged, none yet counted in the cost per PR.');
    assert.equal(mergedSentence(2, cost({ prsCounted: 0, medianUsd: null, prsSettling: 0 })), '2 PRs merged, none counted in the cost per PR.');
  });
});

describe('the strip scale', () => {
  test('runs from the round figure under the cheapest to the one over the dearest', () => {
    const s = stripScale([6.5, 95]);
    assert.deepEqual(s.ticks, [5, 10, 20, 50, 100]);
    assert.equal(s.pos(5), 0);
    assert.equal(s.pos(100), 1);
    assert.ok(Math.abs(s.pos(Math.sqrt(500)) - 0.5) < 1e-9, 'log scale: the geometric middle sits halfway');
  });

  test('a single figure still gets a scale around it', () => {
    assert.deepEqual(stripScale([5]).ticks, [2, 5, 10]);
    assert.deepEqual(stripScale([12, 12]).ticks, [10, 20]);
  });

  test('past three decades it ticks only the powers of ten', () => {
    assert.deepEqual(stripScale([0.4, 3000]).ticks, [1, 10, 100, 1000]);
  });
});

// ── The month's trail ─────────────────────────────────────────────────────────

describe("the month's trail", () => {
  let db: DatabaseType.Database;
  let n = 0;
  before(() => {
    db = new Database(':memory:');
    runMigrations(db);
    const add = (date: string, usd: number) =>
      db.prepare(
        `INSERT INTO feature_rollups (id, date, feature_key, feature_name, repo, total_cost_usd, sessions_count)
         VALUES (?, ?, 'fernwood/atlas::saved-searches', 'Saved searches', 'fernwood/atlas', ?, 1)`
      ).run(`r${++n}`, date, usd);
    add('2026-11-03', 100);
    add('2026-11-30', 50);
    add('2026-12-01', 25);
    add('2026-12-06', 251);
    add('2026-12-11', 31);
  });

  test('adds the month up day by day, through today', () => {
    const t = monthTrail(buildCalendar(db, { month: '2026-12', now: NOW }), { forecast: FORECAST, budgetUsd: 600 });
    assert.equal(t.days, 31);
    assert.equal(t.today, 11);
    assert.equal(t.line.length, 12, '[0, 0] then the 1st to the 11th');
    assert.deepEqual(t.line[0], [0, 0]);
    assert.deepEqual(t.line[1], [1, 25]);
    assert.deepEqual(t.line[6], [6, 276]);
    assert.deepEqual(t.line[11], [11, 307]);
    assert.equal(t.totalUsd, 307);
    assert.equal(t.forecast, FORECAST);
    assert.equal(t.budgetUsd, 600);
  });

  test('a past month runs to its last day, with no forecast', () => {
    const t = monthTrail(buildCalendar(db, { month: '2026-11', now: NOW }), { forecast: FORECAST, budgetUsd: null });
    assert.equal(t.today, null);
    assert.equal(t.forecast, null);
    assert.deepEqual(t.line[t.line.length - 1], [30, 150]);
    assert.equal(t.budgetUsd, null);
  });

  test('says what it shows, in a sentence', () => {
    const now = monthTrail(buildCalendar(db, { month: '2026-12', now: NOW }), { forecast: FORECAST, budgetUsd: 600 });
    assert.equal(
      monthTrailLabel(now),
      "Running total of December's estimated spend: $307 by the 11th, heading for about $910, likely $750 to $1,100, by the 31st, against a $600 budget."
    );
    assert.equal(monthTrailLabel({ ...now, forecast: null, budgetUsd: null }), "Running total of December's estimated spend: $307 by the 11th.");
    const past = monthTrail(buildCalendar(db, { month: '2026-11', now: NOW }), { forecast: null, budgetUsd: null });
    assert.equal(monthTrailLabel(past), "November's estimated spend, added up day by day: $150 by the 30th.");
  });

  test('draws the budget, the forecast and today only when there are some', () => {
    const t = monthTrail(buildCalendar(db, { month: '2026-12', now: NOW }), { forecast: FORECAST, budgetUsd: 600 });
    const svg = monthTrailSvg(t, { label: 'x', monthName: 'December' });
    for (const c of ['mt-budget', 'mt-budget-l', 'dt-fan', 'dt-proj', 'dt-line', 'dt-dot']) assert.ok(svg.includes(`class="${c}"`), c);
    assert.ok(svg.includes('≈ $910') && svg.includes('$750–1,100') && svg.includes('$600 budget'));
    // A crosshair point for each day so far (tests/spend-chart-tips.test.ts reads them).
    assert.match(svg, / data-cross="[^"]*6 December[^"]*\$276/);
    const bare = monthTrailSvg({ ...t, forecast: null, budgetUsd: null }, { label: 'x', monthName: 'December' });
    for (const c of ['mt-budget', 'dt-fan', 'dt-proj']) assert.ok(!bare.includes(`class="${c}"`), c);
    const past = monthTrailSvg(monthTrail(buildCalendar(db, { month: '2026-11', now: NOW }), { forecast: null, budgetUsd: null }), { label: 'x', monthName: 'November' });
    assert.ok(!past.includes('dt-dot'), 'no today in a past month');
    assert.ok(past.includes('>$150</text>'), 'the month total at its end');
  });

  test('the running total is a smooth curve through each day, never dipping, ending on the dot', () => {
    const t = monthTrail(buildCalendar(db, { month: '2026-12', now: NOW }), { forecast: FORECAST, budgetUsd: 600 });
    const svg = monthTrailSvg(t, { label: 'x', monthName: 'December' });
    assert.doesNotMatch(svg, /<polyline/);
    const d = /<path class="dt-line" d="([^"]+)"/.exec(svg)![1]!;
    assert.doesNotMatch(d, /[LHV]/, 'no straight pieces');
    const pieces = cubics(d);
    assert.equal(pieces.length, t.line.length - 1, 'a curve from each day to the next');
    let prev = Infinity;
    for (let x = pieces[0]!.p0[0]; x <= pieces[pieces.length - 1]!.p3[0]; x += 1) {
      const y = yAt(pieces, x);
      assert.ok(y <= prev + 0.05, `the line dips at x ${x.toFixed(1)}`);
      prev = y;
    }
    const dot = /class="dt-dot" cx="([\d.]+)" cy="([\d.]+)"/.exec(svg)!;
    assert.deepEqual(pieces[pieces.length - 1]!.p3, [Number(dot[1]), Number(dot[2])], 'the line ends on the dot');
  });

  test('the card says where the forecast comes from and where the budget is set', () => {
    const t = monthTrail(buildCalendar(db, { month: '2026-12', now: NOW }), { forecast: FORECAST, budgetUsd: 600 });
    const card = renderMonthTrail(t, { thisYear: '2026', budgetNote: null }).value;
    assert.match(card, /December’s trail<\/h2><span class="cal-key">budget \$600<\/span>/);
    assert.match(card, /Forecast from your last 8 weeks, weekdays and weekends counted apart: likely \$750–1,100\./);
    assert.match(card, /<a href="\/settings#budget">Change the budget<\/a>/);
    assert.ok(card.includes(`aria-label="${monthTrailLabel(t).replace(/'/g, '&#39;')}"`), 'the chart carries its sentence');
    const young = renderMonthTrail({ ...t, forecast: { ...FORECAST, historyDays: 20 } }, { thisYear: '2026', budgetNote: null }).value;
    assert.match(young, /Forecast from the 20 days so far/);
    const none = renderMonthTrail({ ...t, forecast: null, budgetUsd: null }, { thisYear: '2026', budgetNote: null }).value;
    assert.match(none, /Too little history yet to forecast the month\. <a href="\/settings#budget">Set a monthly budget<\/a>/);
    const cycle = renderMonthTrail({ ...t, budgetUsd: null }, { thisYear: '2026', budgetNote: 'Your budget runs from day 15.' }).value;
    assert.match(cycle, /Your budget runs from day 15\. <a href="\/settings#budget">Budget settings<\/a>/);
    const lastYear = renderMonthTrail({ ...t, month: '2025-12' }, { thisYear: '2026', budgetNote: null }).value;
    assert.match(lastYear, /December 2025’s trail/);
  });

  test('nearRange drops the second sign', () => {
    assert.equal(nearRange(748, 1104), '$750–1,100');
    assert.equal(nearRange(41.2, 77.9), '$41–78');
  });
});

// ── The strip ─────────────────────────────────────────────────────────────────

describe('renderPrStrip', () => {
  const prs = [
    pr({ number: 209, usd: 152, title: 'Vector tiles' }),
    pr({ number: 31, usd: 12, repo: 'fernwood/lanterns', project: { key: 'fernwood/lanterns', name: 'lanterns', slot: 2 } }),
    pr({ number: 207, usd: 40 }),
    pr({ number: 212, usd: 71, row: 'settling', standing: { outcome: 'settling', mergedOn: '2026-12-08', daysIn: 3, revertedBy: null } }),
    pr({ number: 206, usd: 61, row: 'left-out', standing: { outcome: 'reverted', mergedOn: '2026-11-25', daysIn: 16, revertedBy: 'abc12345' } }),
    pr({ number: 32, usd: null, repo: 'fernwood/field-notes', project: { key: 'fernwood/field-notes', name: 'field-notes', slot: null } }),
  ];

  test('stays away while the ledger has never seen a PR', () => {
    assert.equal(renderPrStrip(strip([], { anyPrs: false }), { scope: 'all' }), null);
  });

  test('a window with no merges says so', () => {
    const out = renderPrStrip(strip([]), { scope: 'all' })!.value;
    assert.match(out, /No PRs merged 12 November – 11 December\./);
    assert.ok(!out.includes('prs-strip'));
  });

  test('one row per standing, each dot a link to its PR, in its project colour', () => {
    const out = renderPrStrip(strip(prs, { cost: cost({ medianUsd: 40, prsCounted: 3 }) }), { scope: 'all' })!.value;
    // Drawn twice, for a wide track and a narrow one.
    assert.deepEqual([...out.matchAll(/data-row="([^"]+)"/g)].map((m) => m[1]), ['counted', 'settling', 'left-out', 'counted', 'settling', 'left-out']);
    assert.equal((out.match(/class="prs-dot"/g) ?? []).length, 10, 'every PR with a figure; the unknown one has no dot');
    assert.match(out, /<i class="prs-dot" data-tip="[^"]*atlas #209 · Vector tiles[^"]*" data-href="\/pr\/fernwood\/atlas\/209" style="--p:0\.9\d{3};--dy:0px;--c:var\(--series-1\)">/);
    assert.match(out, /<span style="--p:0\.0000">\$10<\/span>.*<span style="--p:1\.0000">\$200<\/span><\/div>/, 'the axis runs $10 to $200');
    assert.match(out, /data-href="\/pr\/fernwood\/lanterns\/31"[^>]*--c:var\(--series-2\)/);
    assert.match(out, /<b>Counted<\/b><span>3 PRs · median \$40<\/span>/);
    assert.match(out, /<b>Settling<\/b><span>1 merged in the last 14 days<\/span>/);
    assert.match(out, /<b>Left out<\/b><span>1 reverted, or a revert<\/span>/);
    assert.equal((out.match(/class="prs-med"/g) ?? []).length, 2, 'the median, on the counted row only (of each fit)');
    const twoSettling = [...prs, pr({ number: 213, usd: 20, row: 'settling', standing: { outcome: 'settling', mergedOn: '2026-12-09', daysIn: 2, revertedBy: null } })];
    const busier = renderPrStrip(strip(twoSettling, { cost: cost({ medianUsd: 40, prsCounted: 3 }) }), { scope: 'all' })!.value;
    assert.equal((busier.match(/class="prs-med"/g) ?? []).length, 2, 'not on a settling row of two either');
    assert.match(out, /class="prs-lbl" data-anchor="\w+" data-band="\w+"[^>]*>atlas #209 · \$152</);
    assert.match(out, /<li><span class="sw" style="--c:var\(--series-1\)"><\/span>atlas<\/li><li><span class="sw" style="--c:var\(--series-2\)"><\/span>lanterns<\/li>/);
    assert.match(out, /PRs merged 12 November – 11 December, estimated/);
  });

  test('a PR no session spent toward is unknown, not $0', () => {
    const out = renderPrStrip(strip(prs), { scope: 'all' })!.value;
    assert.match(out, /1 merged PR had no session spend before its merge, so it shows as unknown, not \$0: <a href="\/pr\/fernwood\/field-notes\/32">field-notes #32<\/a>\./);
    assert.match(out, /field-notes #32<\/a> <span class="muted">Saved searches<\/span><\/td><td>20 Nov<\/td><td class="r">unknown<\/td>/);
  });

  test('the table holds every PR with its standing, for screen readers and phones', () => {
    const out = renderPrStrip(strip(prs), { scope: 'all' })!.value;
    assert.match(out, /<div class="prs-strip" data-chart role="group" aria-label="What each PR cost: /);
    assert.equal((out.match(/<tr><td><a href="\/pr\//g) ?? []).length, prs.length);
    assert.match(out, /<td>Settling, merged 3 days ago; counts after 14 days<\/td>/);
    assert.match(out, /<td>Left out: reverted after merge<\/td>/);
    assert.match(out, /<caption class="sr-only">PRs merged 12 November – 11 December, what each cost to make, estimated/);
  });

  test('the note gives the method, the rule and the caveat; a source view adds that PRs have none', () => {
    const out = renderPrStrip(strip(prs), { scope: 'claude' })!.value;
    assert.match(out, /session-joined: the estimated spend of the sessions that made the PR&#39;s commits, up to each commit and its merge, at API list prices on the day of use\./);
    assert.match(out, /The cost per PR counts PRs merged 14\+ days ago with no revert seen: here a median of \$34 over 5\./);
    assert.match(out, /A PR&#39;s figure counts every source: a PR has no single one\./);
    assert.match(out, /A unit cost, not a productivity score/);
    assert.ok(!renderPrStrip(strip(prs), { scope: 'all' })!.value.includes('every source'));
  });

  test('an empty counted row is short, and says none yet', () => {
    const out = renderPrStrip(strip(prs.filter((p) => p.row !== 'counted'), { cost: cost({ prsCounted: 0, medianUsd: null }) }), { scope: 'all' })!.value;
    assert.match(out, /<b>Counted<\/b><span>none yet<\/span><\/div><div class="prs-track prs-none" aria-hidden="true">/);
    const one = renderPrStrip(strip(prs.filter((p) => p.number !== 31 && p.number !== 207)), { scope: 'all' })!.value;
    assert.match(one, /<b>Counted<\/b><span>1 PR · \$152<\/span>/, 'a lone PR gives its own figure');
    assert.ok(!out.includes('prs-med'));
    assert.ok(!out.includes('A unit cost'), 'the caveat travels with a figure');
  });

  test('dots at the same cost step onto other lanes', () => {
    const same = [40, 40.2, 40.4].map((usd, i) => pr({ number: 300 + i, usd }));
    const out = renderPrStrip(strip([pr({ number: 1, usd: 5 }), ...same]), { scope: 'all' })!.value;
    const lanes = [...out.matchAll(/--dy:(-?\d+)px/g)].map((m) => Number(m[1]));
    assert.equal(new Set(lanes).size, 3, JSON.stringify(lanes));
  });

  test('every class it draws has a rule', () => {
    const css = readFileSync(new URL('../src/dashboard/static/dashboard.css', import.meta.url), 'utf8');
    const t: MonthTrailVM = { month: '2026-12', days: 31, line: [[0, 0], [1, 25]], totalUsd: 25, today: 1, forecast: FORECAST, budgetUsd: 600 };
    const drawn = [
      renderPrStrip(strip(prs), { scope: 'all' })!.value,
      renderPrStrip(strip(prs.filter((p) => p.row !== 'counted')), { scope: 'all' })!.value,
      renderMonthTrail(t, { thisYear: '2026', budgetNote: null }).value,
      `<div class="spend-row"></div>`,
    ].join('');
    const classes = new Set([...drawn.matchAll(/class="([^"]+)"/g)].flatMap((m) => m[1]!.split(/\s+/)));
    const missing = [...classes].filter((c) => !new RegExp(`\\.${c.replace(/[-]/g, '\\-')}(?![\\w-])`).test(css));
    assert.deepEqual(missing, []);
    for (const c of ['prs-dot', 'prs-med', 'prs-none', 'mt-budget', 'month-trail-chart', 'month-trail-card']) assert.ok(classes.has(c), `${c} not drawn, so not checked`);
  });
});

// ── On the demo ledger ────────────────────────────────────────────────────────

// A long session can ship many PRs; pricing each from a fresh read of its
// calls made the strip read most of a window's calls many times over.
describe('the PR strip', () => {
  test("reads each session's calls once, however many PRs it shipped", () => {
    const db = new Database(':memory:');
    runMigrations(db);
    const at = (h: number) => new Date(2026, 11, 10, h).toISOString();
    for (let h = 9; h < 13; h++) {
      db.prepare(`INSERT INTO usage_events (id, session_id, timestamp, model, estimated_cost_usd, repo, branch)
                  VALUES (?, 's1', ?, 'claude-opus-4-5', 1, 'me/app', 'feat/x')`).run(`e${h}`, at(h));
    }
    const pr = db.prepare(`INSERT INTO session_prs (session_id, repo, pr_number, pr_title, pr_state, head_branch, merged_at)
                           VALUES ('s1', 'me/app', ?, 'A change', 'merged', ?, ?)`);
    pr.run(1, 'feat/x', at(10));
    pr.run(2, 'feat/y', at(12));
    const prepare = db.prepare;
    let reads = 0;
    const spy = function (this: DatabaseType.Database, sql: string) {
      const st = prepare.call(this, sql);
      if (/FROM usage_events\s+WHERE session_id = \? AND estimated_cost_usd > 0/.test(sql)) {
        const all = st.all.bind(st) as (...a: unknown[]) => unknown[];
        Object.defineProperty(st, 'all', { value: (...a: unknown[]) => { reads++; return all(...a); } });
      }
      return st;
    };
    Object.defineProperty(db, 'prepare', { value: spy, configurable: true });
    const s = buildPrStrip(db, { from: '2026-12-01', to: '2026-12-11', now: NOW });
    delete (db as { prepare?: unknown }).prepare;
    assert.deepEqual(s.prs.map((p) => p.number).sort(), [1, 2]);
    assert.equal(reads, 1);
    db.close();
  });
});

describe('Spend on the demo ledger', () => {
  let app: FastifyInstance;
  let dir: string;
  let db: DatabaseType.Database;
  const env = process.env.TOKENTRAIL_CONFIG;
  const now = new Date();
  const config = (o: object) => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify(o));
    resetConfigCache();
  };

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'tt-spend-prs-'));
    _setSettingsDirForTest(dir);
    process.env.TOKENTRAIL_CONFIG = join(dir, 'config.json');
    config({ monthlyBudgetUsd: 600 });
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
  const year = windowRange({ kind: 'days', days: 365 }, now);

  test('each PR costs what its own page says', () => {
    const s = buildPrStrip(db, { from: year.from, to: year.to, now });
    assert.ok(s.prs.length >= 5, `only ${s.prs.length} PRs`);
    for (const p of s.prs) {
      const page = buildPrReceipt(db, { repo: p.repo, number: p.number });
      assert.equal(p.usd, page && page.totalUsd > 0 ? page.totalUsd : null, `${p.repo}#${p.number}`);
      assert.equal(p.standing?.outcome ?? null, page?.standing?.outcome ?? null, `${p.repo}#${p.number} standing`);
    }
  });

  test('the demo covers every row of the strip', () => {
    const rows = new Set(buildPrStrip(db, { from: year.from, to: year.to, now }).prs.map((p) => p.row));
    assert.deepEqual([...rows].sort(), ['counted', 'left-out', 'settling']);
  });

  test('the strip holds exactly the PRs the masthead counts, in every window', () => {
    const windows: SpendWindow[] = [{ kind: 'days', days: 7 }, { kind: 'days', days: 30 }, { kind: 'month' }, { kind: 'days', days: 365 }];
    for (const w of windows) {
      const head = buildSpendHead(db, { window: w, now });
      assert.equal(buildPrStrip(db, { from: head.from, to: head.to, now }).prs.length, head.merged, JSON.stringify(w));
    }
  });

  test("the window's cost per PR is the median of its counted row", () => {
    const s = buildPrStrip(db, { from: year.from, to: year.to, now });
    const counted = s.prs.filter((p) => p.row === 'counted' && p.usd !== null).map((p) => p.usd!);
    assert.ok(counted.length >= 2, 'the demo has a median to take');
    assert.equal(s.cost.prsCounted, counted.length);
    assert.ok(Math.abs(s.cost.medianUsd! - median(counted)) < 0.01, `${s.cost.medianUsd} vs ${median(counted)}`);
    assert.deepEqual(s.prs.map((p) => p.usd ?? -1), [...s.prs.map((p) => p.usd ?? -1)].sort((a, b) => b - a), 'dearest first');
  });

  test('hidden projects leave the strip and the count alike', () => {
    const hidden = ['atlas'];
    const head = buildSpendHead(db, { window: { kind: 'days', days: 365 }, now, hidden });
    const s = buildPrStrip(db, { from: year.from, to: year.to, now, hidden });
    assert.ok(s.prs.every((p) => !p.repo.includes('atlas')));
    assert.equal(s.prs.length, head.merged);
    assert.ok(s.prs.length < buildPrStrip(db, { from: year.from, to: year.to, now }).prs.length, 'atlas had PRs to hide');
  });

  test('a merged PR no session spent toward shows as unknown, not $0', () => {
    db.prepare(
      `INSERT INTO session_prs (session_id, repo, pr_number, pr_title, pr_url, pr_state, head_branch, merged_at)
       VALUES ('ghost-session', 'fernwood/atlas', 999, 'Docs only', 'u', 'merged', 'docs/only', ?)`
    ).run(new Date(now.getTime() - 86_400_000).toISOString());
    try {
      const s = buildPrStrip(db, { from: year.from, to: year.to, now });
      const ghost = s.prs.find((p) => p.number === 999)!;
      assert.equal(ghost.usd, null);
      assert.equal(s.prs[s.prs.length - 1], ghost, 'unknowns last');
      assert.ok(!s.cost.prsCounted || s.prs.filter((p) => p.row === 'counted' && p.usd !== null).length === s.cost.prsCounted);
    } finally {
      db.prepare(`DELETE FROM session_prs WHERE pr_number = 999`).run();
    }
  });

  test('the page: calendar beside its trail, then the strip, then the breakdown', async () => {
    const page = await get('/spend?days=365');
    const order = ['class="spend-row"', 'id="calendar"', 'id="month-trail"', 'id="prs"', 'id="breakdown"'].map((s) => page.indexOf(s));
    assert.ok(order.every((i, k) => i > 0 && (k === 0 || i > order[k - 1]!)), JSON.stringify(order));
  });

  test("the masthead's PR sentence is the strip's", async () => {
    const page = await get('/spend?days=365');
    const head = buildSpendHead(db, { window: { kind: 'days', days: 365 }, now });
    const s = buildPrStrip(db, { from: head.from, to: head.to, now });
    assert.ok(page.includes(mergedSentence(head.merged, s.cost).replace(/'/g, '&#39;')), mergedSentence(head.merged, s.cost));
  });

  test('every dot opens its PR page', async () => {
    const page = await get('/spend?days=365');
    const hrefs = [...new Set([...page.matchAll(/class="prs-dot"[^>]* data-href="([^"]+)"/g)].map((m) => m[1]!))];
    assert.ok(hrefs.length >= 5);
    for (const h of hrefs) await get(h);
  });

  test('a project hidden in settings leaves the strip on the page', async () => {
    const dot = /class="prs-dot"[^>]* data-href="\/pr\/fernwood\/lanterns\//;
    assert.match(await get('/spend?days=365'), dot, 'lanterns had a PR to hide');
    // Patterns are slugged and matched anywhere in the repo, as Settings saves them.
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ hiddenProjects: ['lanterns'] }));
    try {
      const page = await get('/spend?days=365');
      assert.doesNotMatch(page, dot);
      assert.ok(page.includes('class="prs-dot"'), 'the other projects stay');
    } finally {
      rmSync(join(dir, 'settings.json'));
    }
  });

  test('each dot wears its project’s colour, the one it has on every page', () => {
    const s = buildPrStrip(db, { from: year.from, to: year.to, now });
    const slot = (name: string) => new Set(s.prs.filter((p) => p.project.name === name).map((p) => p.project.slot));
    assert.deepEqual([...slot('atlas')], [1], 'the biggest spender takes the first colour');
    assert.deepEqual([...slot('lanterns')], [2]);
  });

  test('a source view keeps every PR, and says why', async () => {
    const all = await get('/spend?days=365');
    const claude = await get('/spend?days=365&source=claude');
    const dots = (p: string) => (p.match(/class="prs-dot"/g) ?? []).length;
    assert.equal(dots(claude), dots(all));
    assert.ok(claude.includes('counts every source'));
  });

  test("a past month's trail has no forecast; the current one does", async () => {
    const thisMonth = localYmd(now).slice(0, 7);
    const [y, m] = thisMonth.split('-').map(Number) as [number, number];
    const prev = `${m === 1 ? y - 1 : y}-${String(m === 1 ? 12 : m - 1).padStart(2, '0')}`;
    const cur = await get('/spend');
    assert.ok(cur.includes('Forecast from') && cur.includes('class="dt-fan"'));
    const past = await get(`/spend?month=${prev}`);
    assert.ok(!past.includes('class="dt-fan"') && !past.includes('Forecast from'));
    assert.ok(past.includes('class="mt-budget"'), 'the budget still stands against a past month');
  });

  test('a budget that runs from another day is named, not drawn', async () => {
    config({ monthlyBudgetUsd: 600, budgetCycleStartDay: 15 });
    try {
      const page = await get('/spend');
      assert.ok(!page.includes('class="mt-budget"'));
      assert.ok(page.includes('Your budget runs from day 15 of each month, so the calendar month isn&#39;t measured against it.'));
    } finally {
      config({ monthlyBudgetUsd: 600 });
    }
  });
});
