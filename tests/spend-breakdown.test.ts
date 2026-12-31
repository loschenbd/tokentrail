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
import { buildSpendHead, localYmd, windowRange, type SpendWindow } from '../src/dashboard/data/spend.js';
import { buildWhatItBuilt, type BuiltProject, type WhatItBuilt } from '../src/dashboard/data/what-it-built.js';
import { PART_SHARE, SPEND_TABS, buildSpendBreakdown, priorRange, spendTab, type SpendBreakdownVM } from '../src/dashboard/data/spend-breakdown.js';
import type { PrStripVM, StripPr } from '../src/dashboard/data/spend-prs.js';
import {
  DAILY_BARS_MAX,
  PROJECT_ROWS,
  barSpans,
  inRepository,
  priorHead,
  projectBars,
  projectDelta,
  prWords,
  renderSpendBreakdown,
  type BreakdownView,
} from '../src/dashboard/render/spend-breakdown.js';
import { usd } from '../src/dashboard/render/receipt.js';
import { spendHref } from '../src/dashboard/render/spend.js';
import { DELTA_FLOOR_DAYS, DELTA_FLOOR_USD } from '../src/dashboard/render/entity.js';
import { sheetNames, sheetOf, shownSheet } from './fixtures/sheets.js';

// Spend's foot, "Where it went": the window's spend cut five ways on folder
// tabs, with projects as small multiples.

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3') as typeof DatabaseType;

function addDays(ymd: string, n: number): string {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function daysFrom(from: string, last: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= last; d = addDays(d, 1)) out.push(d);
  return out;
}

function project(over: Partial<BuiltProject> & Pick<BuiltProject, 'key' | 'name' | 'usd'>): BuiltProject {
  return { sessions: 1, features: 1, byOutcome: { shipped: 0, 'in-flight': over.usd, exploring: 0, main: 0 }, byDay: {}, ...over };
}

function built(projects: BuiltProject[], over: Partial<WhatItBuilt> = {}): WhatItBuilt {
  const total = projects.reduce((a, p) => a + p.usd, 0);
  return {
    totalUsd: total,
    flow: [
      { outcome: 'shipped', usd: 0, count: 0, gitMerges: 0 },
      { outcome: 'in-flight', usd: total, count: projects.length, gitMerges: 0 },
      { outcome: 'exploring', usd: 0, count: 0, gitMerges: 0 },
      { outcome: 'main', usd: 0, count: 0, gitMerges: 0 },
    ],
    features: [],
    projects,
    models: [],
    kinds: { rows: [], unsplitUsd: 0 },
    ...over,
  };
}

const FROM = '2026-11-12';
const TO = '2026-12-11';

function vm(over: Partial<SpendBreakdownVM> = {}): SpendBreakdownVM {
  return {
    from: FROM,
    to: TO,
    days: daysFrom(FROM, TO),
    today: TO,
    thisYear: TO.slice(0, 4),
    built: built([project({ key: 'repo:fernwood/atlas', name: 'atlas', usd: 60, byDay: { '2026-12-01': 60 } })]),
    prior: null,
    colors: {},
    slots: {},
    ...over,
  };
}

function strip(prs: Array<Partial<StripPr>> = []): PrStripVM {
  // Whole PRs, as the PRs sheet draws them even while another tab is open.
  const list = prs.map((p) => ({
    repo: 'fernwood/atlas', number: 1, title: null, mergedOn: TO, usd: 4, row: 'counted', standing: null,
    project: { key: 'repo:fernwood/atlas', name: 'atlas', slot: 1 }, ...p,
  })) as StripPr[];
  return { from: FROM, to: TO, anyPrs: list.length > 0, prs: list, cost: {} } as unknown as PrStripVM;
}

function view(over: Partial<BreakdownView> = {}): BreakdownView {
  return { vm: vm(), by: 'projects', window: { kind: 'days', days: 30 }, scope: 'all', month: null, receiptDays: 30, prs: strip(), ...over };
}

/** The <tbody> rows of the small multiples. */
function rows(html: string): string[] {
  const body = html.split('<tbody>')[1]?.split('</tbody>')[0] ?? '';
  return body.split('<tr ').slice(1);
}

describe('the days before', () => {
  test('this month compares with the same days of the month before', () => {
    assert.deepEqual(priorRange({ kind: 'month' }, '2026-12-01', '2026-12-11'), { from: '2026-11-01', to: '2026-11-11' });
    // January looks back into December of the year before.
    assert.deepEqual(priorRange({ kind: 'month' }, '2027-01-01', '2027-01-31'), { from: '2026-12-01', to: '2026-12-31' });
    // The 31st of March meets the end of a shorter February.
    assert.deepEqual(priorRange({ kind: 'month' }, '2027-03-01', '2027-03-31'), { from: '2027-02-01', to: '2027-02-28' });
  });

  test('N days compare with the N days just before them', () => {
    const p = priorRange({ kind: 'days', days: 30 }, FROM, TO);
    assert.deepEqual(p, { from: '2026-10-13', to: '2026-11-11' });
    assert.equal(daysFrom(p.from, p.to).length, 30);
    assert.equal(addDays(p.to, 1), FROM, 'the span before ends the day before the window');
  });

  test('the column says what it compares with', () => {
    assert.equal(priorHead({ kind: 'month' }, '2026-12-01', '2026-12-11'), 'vs November');
    assert.equal(priorHead({ kind: 'month' }, '2027-01-01', '2027-01-03'), 'vs December');
    assert.equal(priorHead({ kind: 'days', days: 30 }, FROM, TO), 'vs the 30 days before');
    assert.equal(priorHead({ kind: 'range', from: '2026-09-01', to: '2026-09-30' }, '2026-09-01', '2026-09-30'), 'vs the 30 days before');
    assert.equal(priorHead({ kind: 'days', days: 1 }, TO, TO), 'vs the day before');
  });

  test('a change is a percentage only past the floor the entity pages use', () => {
    const s = (x: { value: string }) => x.value;
    assert.equal(s(projectDelta(50, undefined)), '<b>new</b><span>nothing before</span>');
    assert.equal(s(projectDelta(50, { usd: 0, days: 0 })), '<b>new</b><span>nothing before</span>');
    // Too little before to say a percentage: say what it was instead.
    assert.equal(s(projectDelta(50, { usd: DELTA_FLOOR_USD - 1, days: 10 })), `<b>—</b><span>$${DELTA_FLOOR_USD - 1} before</span>`);
    assert.equal(s(projectDelta(50, { usd: 200, days: DELTA_FLOOR_DAYS - 1 })), '<b>—</b><span>$200 before</span>');
    assert.equal(s(projectDelta(200, { usd: 200, days: 10 })), '<b>same</b><span>from $200</span>');
    assert.equal(s(projectDelta(300, { usd: 200, days: 10 })), '<b class="up">+50%</b><span>from $200</span>');
    assert.equal(s(projectDelta(150, { usd: 200, days: 10 })), '<b class="down">−25%</b><span>from $200</span>');
    assert.equal(s(projectDelta(2400, { usd: 200, days: 10 })), '<b class="up">+1,100%</b><span>from $200</span>');
  });
});

describe('the small multiples', () => {
  test('a bar a day, and dashes for the days of the month still to come', () => {
    const days = barSpans({ days: daysFrom(FROM, TO), today: TO });
    assert.equal(days.length, 30);
    assert.ok(days.every((s) => s.from === s.to && !s.future));
    const month = barSpans({ days: daysFrom('2026-12-01', '2026-12-31'), today: TO });
    assert.equal(month.length, 31);
    assert.deepEqual(month.filter((s) => s.future).map((s) => s.from), daysFrom('2026-12-12', '2026-12-31'));
  });

  test(`past ${DAILY_BARS_MAX} days, a bar a week, counted back from today`, () => {
    const at = barSpans({ days: daysFrom(addDays(TO, -(DAILY_BARS_MAX - 1)), TO), today: TO });
    assert.equal(at.length, DAILY_BARS_MAX, 'still daily at the limit');
    const year = barSpans({ days: daysFrom(addDays(TO, -364), TO), today: TO });
    assert.equal(year.length, 53);
    assert.equal(year.at(-1)!.to, TO);
    assert.equal(year.at(-1)!.from, addDays(TO, -6), 'the last bar is a whole week ending today');
    // Contiguous and complete: every day of the year in exactly one bar.
    assert.equal(year[0]!.from, addDays(TO, -364));
    for (let i = 1; i < year.length; i++) assert.equal(year[i]!.from, addDays(year[i - 1]!.to, 1));
    assert.ok(year.slice(1).every((s) => addDays(s.from, 6) === s.to), 'only the first bar may be short');
  });

  test('bars on the shared scale, each with its day and figure', () => {
    const p = project({ key: 'repo:fernwood/atlas', name: 'atlas', usd: 75, byDay: { '2026-11-20': 25, '2026-12-01': 50 } });
    const svg = projectBars(p, barSpans({ days: daysFrom(FROM, TO), today: TO }), 50).value;
    assert.match(svg, /viewBox="0 0 300 40"/);
    // Each bar's day and figure are its tip (tests/spend-chart-tips.test.ts reads them).
    assert.match(svg, /<rect x="191\.5" y="2\.00" width="7" height="38\.00" data-tip="[^"]*1 Dec[^"]*\$50[^"]*"><\/rect>/);
    assert.match(svg, /<rect x="81\.5" y="21\.00" width="7" height="19\.00" data-tip="[^"]*20 Nov[^"]*\$25[^"]*"><\/rect>/);
    assert.equal(svg.match(/<rect /g)?.length, 2, 'a day with nothing spent draws nothing');
    assert.match(svg, /role="img" aria-label="atlas by day: spent in 2 of 30 days, most on 1 Dec, \$50\."/);
    // Against a taller neighbour the same day is shorter: one scale for every row.
    assert.match(projectBars(p, barSpans({ days: daysFrom(FROM, TO), today: TO }), 100).value, /height="19\.00" data-tip="[^"]*1 Dec/);
  });

  test('weekly bars say so', () => {
    const p = project({ key: 'repo:fernwood/atlas', name: 'atlas', usd: 30, byDay: { [TO]: 30 } });
    const svg = projectBars(p, barSpans({ days: daysFrom(addDays(TO, -364), TO), today: TO }), 30).value;
    assert.match(svg, /aria-label="atlas by week: spent in 1 of 53 weeks, most in the week of 5 Dec, \$30\."/);
    assert.match(svg, /data-tip="[^"]*5 Dec – 11 Dec[^"]*\$30/);
  });

  test("the month's days to come are dashes, not spend", () => {
    const p = project({ key: 'repo:fernwood/atlas', name: 'atlas', usd: 30, byDay: { [TO]: 30 } });
    const svg = projectBars(p, barSpans({ days: daysFrom('2026-12-01', '2026-12-31'), today: TO }), 30).value;
    assert.equal(svg.match(/class="mp-future"/g)?.length, 20);
    assert.equal(svg.match(/ data-tip=/g)?.length, 1, 'only today spent');
    assert.match(svg, /spent in 1 of 11 days/, 'the days to come are not counted as quiet ones');
  });
});

describe('the projects sheet', () => {
  const repos = Array.from({ length: PROJECT_ROWS + 2 }, (_, i) =>
    project({ key: `repo:fernwood/p${i}`, name: `p${i}`, usd: 100 - i * 5, sessions: 2, byDay: { '2026-12-01': 100 - i * 5 } })
  );
  const loose = [
    project({ key: 'feature:outside:scratch', name: 'Scratch folders', usd: 4, sessions: 3 }),
    project({ key: 'feature:untracked', name: 'Untracked sessions', usd: 1.5, sessions: 1 }),
  ];
  const b = built([...repos, ...loose]);

  test(`${PROJECT_ROWS} repositories drawn, the rest folded, the loose ones in a line: together the whole`, () => {
    const out = renderSpendBreakdown(view({ vm: vm({ built: b }) })).value;
    assert.equal(rows(out).length, PROJECT_ROWS);
    const rest = repos.slice(PROJECT_ROWS);
    assert.match(out, new RegExp(`<div class="b-fold"><span>2 more: p8, p9</span><span class="num">\\${usd(rest[0]!.usd + rest[1]!.usd)}</span></div>`));
    assert.match(out, /<div class="b-fold mp-loose"><span>Not in a repository: 4 sessions, in <a href="\/project\/feature%3Aoutside%3Ascratch">Scratch folders<\/a>, <a href="\/project\/feature%3Auntracked">Untracked sessions<\/a><\/span><span class="num">\$5\.50<\/span><\/div>/);
    const drawn = repos.slice(0, PROJECT_ROWS).reduce((a, p) => a + p.usd, 0);
    assert.equal(drawn + rest[0]!.usd + rest[1]!.usd + 5.5, b.totalUsd);
  });

  test('every row is drawn on the costliest row’s scale', () => {
    const out = renderSpendBreakdown(view({ vm: vm({ built: b }) })).value;
    const heights = rows(out).map((r) => /<rect x="[\d.]+" y="[\d.]+" width="7" height="([\d.]+)"[^>]*>/.exec(r)?.[1]);
    // p0 spent $100 on its day, p1 $95: full height, then 95% of it.
    assert.equal(heights[0], '38.00');
    assert.equal(heights[1], '36.10');
    assert.equal(heights[PROJECT_ROWS - 1], ((100 - (PROJECT_ROWS - 1) * 5) / 100 * 38).toFixed(2));
  });

  test('only projects with a repository are drawn as rows', () => {
    assert.ok(inRepository('repo:fernwood/atlas'));
    assert.ok(inRepository('local:field-notes'));
    assert.ok(!inRepository('feature:outside:scratch'));
    const out = renderSpendBreakdown(view({ vm: vm({ built: b }) })).value;
    assert.ok(rows(out).every((r) => !r.includes('Scratch folders')));
  });

  test('a comparison column only when there were days before to compare with', () => {
    const none = renderSpendBreakdown(view()).value;
    assert.doesNotMatch(none, /mp-vs/);
    const prior = { from: '2026-10-13', to: '2026-11-11', partFrom: null, byProject: { 'repo:fernwood/atlas': { usd: 40, days: 9 } } };
    const out = renderSpendBreakdown(view({ vm: vm({ prior }) })).value;
    assert.match(out, /<th scope="col" class="r b-wide mp-vs-h">vs the 30 days before<\/th>/);
    assert.match(out, /<td class="r b-wide mp-vs"><b class="up">\+50%<\/b><span>from \$40<\/span><\/td>/);
    assert.doesNotMatch(out, /The ledger starts/);
    const part = renderSpendBreakdown(view({ vm: vm({ prior: { ...prior, partFrom: '2026-10-20' } }) })).value;
    assert.match(part, /The ledger starts on 20 Oct, partway through the days before, so the change runs against fewer days\./);
  });

  test('costs open their receipt only across every source', () => {
    const all = renderSpendBreakdown(view()).value;
    assert.match(all, /<b><a class="receipt-link" href="\/receipt\/project\/repo%3Afernwood%2Fatlas\?days=30" data-receipt="[^"]+" title="Open the receipt">\$60\.00<\/a><\/b>/);
    const claude = renderSpendBreakdown(view({ scope: 'claude' })).value;
    assert.doesNotMatch(claude, /\/receipt\/project\//);
    // The features sheet follows the same rule.
    const withFeature = vm({
      built: built([project({ key: 'repo:fernwood/atlas', name: 'atlas', usd: 60 })], {
        features: [{ key: 'atlas-search', name: 'Search', projectKey: 'repo:fernwood/atlas', projectName: 'atlas', branch: 'feat/search', place: 'main-line', outcome: 'in-flight', pr: null, inferred: null, usd: 60, sessions: 2 }],
      }),
    });
    assert.match(renderSpendBreakdown(view({ vm: withFeature, by: 'features' })).value, /href="\/receipt\/feature\/atlas-search\?days=30"/);
    assert.doesNotMatch(renderSpendBreakdown(view({ vm: withFeature, by: 'features', scope: 'claude' })).value, /\/receipt\//);
  });

  test("a project's PRs: merged in the window, and still open from its branches", () => {
    const v = view({
      vm: vm({
        built: built([project({ key: 'repo:fernwood/atlas', name: 'atlas', usd: 60 })], {
          features: [
            { key: 'a', name: 'A', projectKey: 'repo:fernwood/atlas', projectName: 'atlas', branch: 'feat/a', place: 'main-line', outcome: 'in-flight', pr: { repo: 'fernwood/atlas', number: 7, state: 'open' }, inferred: null, usd: 10, sessions: 1 },
            { key: 'b', name: 'B', projectKey: 'repo:fernwood/lanterns', projectName: 'lanterns', branch: 'feat/b', place: 'main-line', outcome: 'in-flight', pr: { repo: 'fernwood/lanterns', number: 8, state: 'open' }, inferred: null, usd: 10, sessions: 1 },
            { key: 'c', name: 'C', projectKey: 'repo:fernwood/atlas', projectName: 'atlas', branch: 'feat/c', place: 'main-line', outcome: 'shipped', pr: { repo: 'fernwood/atlas', number: 3, state: 'merged' }, inferred: null, usd: 10, sessions: 1 },
          ],
        }),
      }),
      prs: strip([{ number: 3, project: { key: 'repo:fernwood/atlas', name: 'atlas', slot: 1 } }, { number: 4, project: { key: 'repo:fernwood/atlas', name: 'atlas', slot: 1 } }]),
    });
    assert.equal(prWords('repo:fernwood/atlas', v), '2 PRs merged · 1 open');
    assert.equal(prWords('repo:fernwood/lanterns', v), '1 open');
    assert.equal(prWords('local:field-notes', v), 'no PR merged');
  });

  test('a Cursor window, and a quiet one, each say why there is nothing to cut', () => {
    const cursor = renderSpendBreakdown(view({ scope: 'cursor', vm: vm({ built: null }) })).value;
    assert.match(cursor, /Cursor reports one figure a day, with no projects, models or tokens behind it, so there is nothing to break down\./);
    assert.doesNotMatch(cursor, /class="ftabs"/);
    const quiet = renderSpendBreakdown(view({ vm: vm({ built: built([]) }) })).value;
    assert.match(quiet, /Nothing spent in these days, so nothing to break down\./);
    assert.doesNotMatch(quiet, /class="ftabs"/);
    for (const out of [cursor, quiet]) assert.match(out, /id="breakdown" aria-labelledby="bd-h">/);
  });
});

describe('the tabs', () => {
  test('?by= picks a tab; anything else is the first', () => {
    for (const t of SPEND_TABS) assert.equal(spendTab(t), t);
    assert.equal(spendTab('nope'), 'projects');
    assert.equal(spendTab(undefined), 'projects');
    assert.equal(spendTab(['models']), 'projects');
  });

  test("a tab's address keeps the window, the source and the month, and leaves the default out", () => {
    const w: SpendWindow = { kind: 'days', days: 7 };
    assert.equal(spendHref({ window: w, by: 'projects' }), '/spend?days=7');
    assert.equal(spendHref({ window: w, scope: 'claude', month: '2026-11', by: 'models' }), '/spend?days=7&source=claude&month=2026-11&by=models');
    const out = renderSpendBreakdown(view({ window: w, scope: 'claude', month: '2026-11', by: 'kinds' })).value;
    const hrefs = [...out.matchAll(/<a class="ftab" href="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(hrefs, [
      '/spend?days=7&amp;source=claude&amp;month=2026-11#breakdown',
      '/spend?days=7&amp;source=claude&amp;month=2026-11&amp;by=features#breakdown',
      '/spend?days=7&amp;source=claude&amp;month=2026-11&amp;by=prs#breakdown',
      '/spend?days=7&amp;source=claude&amp;month=2026-11&amp;by=models#breakdown',
      '/spend?days=7&amp;source=claude&amp;month=2026-11&amp;by=kinds#breakdown',
    ]);
    assert.equal(out.match(/aria-current="page"/g)?.length, 1);
    assert.match(out, /by=kinds#breakdown" data-sheet="kinds" aria-current="page">Token kinds<\/a>/);
  });

  test('each tab but token kinds counts its rows', () => {
    const out = renderSpendBreakdown(view({ prs: strip([{ number: 1 }, { number: 2 }]) })).value;
    assert.match(out, />Projects <span class="n">1<\/span><\/a>/);
    assert.match(out, />PRs <span class="n">2<\/span><\/a>/);
    assert.match(out, />Token kinds<\/a>/);
  });
});

describe('a hand-built ledger: how much of the days before it covers', () => {
  // Ten days, 2–11 December; the ten before are 22 November – 1 December.
  const window: SpendWindow = { kind: 'days', days: 10 };
  const at = (first: string) => {
    const db = new Database(':memory:');
    runMigrations(db);
    const put = db.prepare(`INSERT INTO feature_rollups (id, date, feature_key, feature_name, repo, total_cost_usd) VALUES (?, ?, ?, ?, ?, ?)`);
    put.run('a', first, 'atlas-search', 'Search', 'fernwood/atlas', 12);
    if (first < '2026-12-01') put.run('b', '2026-12-01', 'atlas-search', 'Search', 'fernwood/atlas', 8);
    put.run('c', '2026-12-05', 'atlas-search', 'Search', 'fernwood/atlas', 30);
    const vmx = buildSpendBreakdown(db, { window, from: '2026-12-02', to: '2026-12-11', scope: 'all', rollupTable: 'feature_rollups', now: new Date(2026, 11, 11, 15) });
    db.close();
    return vmx.prior;
  };

  test(`a ledger that starts ${PART_SHARE * 100}% or more into the days before says so`, () => {
    const p = at('2026-11-24'); // 2 of 10 days missing
    assert.equal(p?.partFrom, '2026-11-24');
    assert.deepEqual(p?.byProject, { 'repo:fernwood/atlas': { usd: 20, days: 2 } });
  });

  test('a day or so missing is not worth a note', () => {
    assert.equal(at('2026-11-23')?.partFrom, null); // 1 of 10
    assert.equal(at('2026-11-22')?.partFrom, null);
  });

  test('a ledger that starts inside the window has no days before', () => {
    assert.equal(at('2026-12-03'), null);
  });

  test("a hidden project's spend is not a before", () => {
    const db = new Database(':memory:');
    runMigrations(db);
    const put = db.prepare(`INSERT INTO feature_rollups (id, date, feature_key, feature_name, repo, total_cost_usd) VALUES (?, ?, ?, ?, ?, ?)`);
    put.run('a', '2026-11-25', 'lanterns-docs', 'Docs', 'fernwood/lanterns', 40);
    put.run('b', '2026-12-05', 'atlas-search', 'Search', 'fernwood/atlas', 30);
    const o = { window, from: '2026-12-02', to: '2026-12-11', scope: 'all' as const, rollupTable: 'feature_rollups', now: new Date(2026, 11, 11, 15) };
    assert.deepEqual(buildSpendBreakdown(db, o).prior?.byProject, { 'repo:fernwood/lanterns': { usd: 40, days: 1 } });
    assert.equal(buildSpendBreakdown(db, { ...o, hidden: ['lanterns'] }).prior, null);
    db.close();
  });
});

describe('the breakdown on the demo ledger', () => {
  let app: FastifyInstance;
  let dir: string;
  let db: DatabaseType.Database;
  const env = process.env.TOKENTRAIL_CONFIG;
  const now = new Date();

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'tt-spend-breakdown-'));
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
  const section = (page: string) => {
    const start = page.indexOf('id="breakdown"');
    assert.ok(start >= 0, 'the page has a breakdown');
    return page.slice(start, page.indexOf('</section>', start));
  };

  // A sum of parts each rounded to the cent can part from the total, rounded
  // once, by half a cent a part and half a cent more (as in spend-range.test.ts).
  const roundingOver = (parts: number) => Math.max(0.02, (parts + 1) * 0.005) + 1e-9;

  test('the breakdown adds up to the masthead, in every window and source', () => {
    const windows: SpendWindow[] = [{ kind: 'days', days: 7 }, { kind: 'days', days: 30 }, { kind: 'month' }, { kind: 'days', days: 365 }];
    for (const scope of ['all', 'claude', 'copilot'] as const) {
      const rollupTable = materializeScopedRollup(db, scope);
      for (const window of windows) {
        const r = windowRange(window, now);
        const head = buildSpendHead(db, { window, now, rollupTable, scope });
        const b = buildSpendBreakdown(db, { window, from: r.from, to: r.to, scope, rollupTable, now }).built!;
        const what = `${scope} ${JSON.stringify(window)}`;
        // Copilot's last demo calls are days old, so a new month has none yet.
        if (scope !== 'copilot' || window.kind !== 'month') assert.ok(head.totalUsd > 0, `${what}: the demo spends in it`);
        const { rows } = db.prepare(`SELECT COUNT(*) AS rows FROM ${rollupTable} WHERE date >= ? AND date <= ?`).get(r.from, r.to) as { rows: number };
        assert.ok(Math.abs(b.totalUsd - head.totalUsd) <= roundingOver(rows), `${what}: breakdown ${b.totalUsd} vs masthead ${head.totalUsd}, over ${rows} rows`);
        const byProject = b.projects.reduce((a, p) => a + p.usd, 0);
        assert.ok(Math.abs(byProject - b.totalUsd) <= roundingOver(b.projects.length), `${what}: projects ${byProject} vs ${b.totalUsd}`);
        for (const p of b.projects) {
          const perDay = Object.values(p.byDay);
          const days = perDay.reduce((a, x) => a + x, 0);
          assert.ok(Math.abs(days - p.usd) <= roundingOver(perDay.length), `${what}: ${p.name}'s days ${days} vs ${p.usd}`);
          assert.ok(Object.keys(p.byDay).every((d) => d >= r.from && d <= r.to), `${what}: ${p.name} spends inside the window`);
        }
      }
    }
  });

  test("this month's small multiples run to the month's end", () => {
    const r = windowRange({ kind: 'month' }, now);
    const b = buildSpendBreakdown(db, { window: { kind: 'month' }, from: r.from, to: r.to, scope: 'all', rollupTable: 'feature_rollups', now });
    const last = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
    assert.equal(b.days.length, last);
    assert.equal(b.days[0], r.from);
    assert.equal(b.days.at(-1), `${r.from.slice(0, 7)}-${String(last).padStart(2, '0')}`);
    assert.equal(b.today, localYmd(now));
    const n = buildSpendBreakdown(db, { window: { kind: 'days', days: 30 }, ...windowRange({ kind: 'days', days: 30 }, now), scope: 'all', rollupTable: 'feature_rollups', now });
    assert.equal(n.days.length, 30, 'N days are just those days');
  });

  test('each tab opens its own sheet on the page; the others are drawn, hidden', async () => {
    const sheets: Record<string, RegExp> = {
      projects: /<table class="b-ledger mp-ledger">/,
      features: /The window&#39;s spend by feature, costliest first/,
      prs: /<table class="b-ledger"><caption class="sr-only">PRs merged/,
      models: /The window&#39;s spend by model, costliest first/,
      kinds: /The window&#39;s tokens by kind/,
    };
    for (const t of SPEND_TABS) {
      const page = section(await get(t === 'projects' ? '/spend?days=30' : `/spend?days=30&by=${t}`));
      assert.deepEqual(sheetNames(page), { all: [...SPEND_TABS], shown: [t] }, t);
      const shown = shownSheet(page);
      assert.match(shown, sheets[t]!, t);
      for (const other of SPEND_TABS.filter((o) => o !== t)) {
        assert.doesNotMatch(shown, sheets[other]!, `${t} shows only its own sheet, not ${other}`);
        assert.match(sheetOf(page, other), sheets[other]!, `${other} is drawn for its tab to switch to`);
      }
      assert.equal(page.match(/aria-current="page"/g)?.length, 1, t);
    }
    assert.match(shownSheet(section(await get('/spend?days=30&by=everything'))), sheets.projects!, 'an unknown tab is the first');
  });

  test('the filters and the calendar keep the open tab', async () => {
    const page = await get('/spend?days=7&by=models');
    const top = page.slice(0, page.indexOf('id="breakdown"'));
    assert.match(top, /href="\/spend\?days=30&amp;by=models"/, 'a window link');
    const cal = top.slice(top.indexOf('id="calendar"'));
    assert.match(cal, /href="\/spend\?days=7&amp;month=\d{4}-\d{2}&amp;by=models#calendar"/, "the calendar's month links");
  });

  test("the masthead's lead project is the breakdown's first row", async () => {
    for (const q of ['days=7', 'days=30', 'days=month', 'days=30&source=claude']) {
      const page = await get(`/spend?${q}`);
      const mast = page.slice(page.indexOf('class="mast spend-mast"'), page.indexOf('class="spend-filters"'));
      const lead = /<a href="\/project\/([^"?]+)\?days=\d+">([^<]+)<\/a>/.exec(mast);
      assert.ok(lead, `${q}: the masthead names a project`);
      const first = /<tbody><tr style="[^"]*">\s*<td><div class="b-name">.*?<a href="\/project\/([^"]+)">([^<]+)<\/a>/s.exec(section(page));
      assert.ok(first, `${q}: the breakdown has a first row`);
      assert.deepEqual([lead[1], lead[2]], [first[1], first[2]], q);
    }
  });

  test('a hidden project leaves the breakdown', async () => {
    const before = section(await get('/spend?days=30'));
    assert.match(before, /lanterns/);
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ hiddenProjects: ['lanterns'] }));
    try {
      const page = section(await get('/spend?days=30'));
      assert.doesNotMatch(page, /lanterns/);
      assert.match(page, /atlas/, 'the other projects stay');
    } finally {
      rmSync(join(dir, 'settings.json'));
    }
  });

  test('a Cursor view of Spend explains its breakdown', async () => {
    db.prepare(`INSERT INTO cursor_daily_cost (date, usd, updated_at) VALUES (?, ?, ?)`).run(localYmd(now), 3.5, localYmd(now));
    try {
      const page = section(await get('/spend?days=30&source=cursor'));
      assert.match(page, /Cursor reports one figure a day/);
    } finally {
      db.prepare(`DELETE FROM cursor_daily_cost`).run();
    }
  });

  test("Today's What it built still covers today alone", () => {
    const today = localYmd(now);
    assert.deepEqual(buildWhatItBuilt(db, { now }), buildWhatItBuilt(db, { now, from: today, to: today }));
  });
});

describe('the stylesheet', () => {
  const css = readFileSync(new URL('../src/dashboard/static/dashboard.css', import.meta.url), 'utf8');
  const src = readFileSync(new URL('../src/dashboard/render/spend-breakdown.ts', import.meta.url), 'utf8');

  test('every class the breakdown draws has a rule', () => {
    const used = new Set<string>();
    for (const m of src.matchAll(/class="([^"$]*)"/g)) for (const c of m[1]!.split(/\s+/)) if (c) used.add(c);
    assert.ok(used.size > 20, `found only ${used.size} classes; is the scan reading the file?`);
    const missing = [...used].filter((c) => !new RegExp(`\\.${c.replace(/[-]/g, '\\-')}(?![\\w-])`).test(css));
    assert.deepEqual(missing, []);
  });

  test('on a phone the header drops its range and the name gets the width', () => {
    const blocks: string[] = [];
    for (let i = css.indexOf('@media (max-width: 700px)'); i >= 0; i = css.indexOf('@media (max-width: 700px)', i + 1)) {
      let depth = 0;
      let j = css.indexOf('{', i);
      const start = j;
      for (; j < css.length; j++) {
        if (css[j] === '{') depth++;
        else if (css[j] === '}' && --depth === 0) break;
      }
      blocks.push(css.slice(start, j + 1));
    }
    const phone = blocks.find((b) => b.includes('.mp-range'));
    assert.ok(phone, 'a phone block hides the range');
    assert.match(phone!, /\.mp-range \{ display: none; \}/);
    assert.match(phone!, /\.mp-ledger \.mp-name-h \{ width: 38%; \}/);
  });
});
