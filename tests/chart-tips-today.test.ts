import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { parseTip, tipText, type ChartTip } from '../src/dashboard/ui/chart-tip.js';
import { SERIES } from '../src/dashboard/tokens.js';
import { darkFor } from '../src/dashboard/lib/feature-colors.js';
import type { DayTrail } from '../src/dashboard/data/day-trail.js';
import type { TodayFigures } from '../src/dashboard/data/today-figures.js';
import type { TodayVM } from '../src/dashboard/data/today.js';
import type { WhatItBuilt } from '../src/dashboard/data/what-it-built.js';
import type { RunningSession } from '../src/dashboard/data/running.js';
import type { MeterAudit, MeterWeek } from '../src/services/meter-audit.js';
import { hourTip, renderHourBars } from '../src/dashboard/render/today.js';
import { renderFigures } from '../src/dashboard/render/today-head.js';
import { budgetTip } from '../src/dashboard/render/gauge.js';
import { kindsSheet, modelsSheet, outcomeMini, renderWhatItBuilt, type BuiltView } from '../src/dashboard/render/what-it-built.js';
import { renderRunning } from '../src/dashboard/render/running.js';
import { sheetOf } from './fixtures/sheets.js';
import { renderMeterAudit } from '../src/dashboard/render/meter.js';
import { cacheTip, type CacheTipInput } from '../src/dashboard/ui/cache-tip.js';
import { marks, tipsOf } from './fixtures/tip-marks.js';

// Today's charts and the Limits page's bars, read back as the browser reads
// them: each mark's data-tip through the shared parseTip, inside a
// [data-chart] (outside one, no tip ever shows), and no title tooltips left
// to double up with them.

const NOW = new Date(2026, 11, 10, 14, 30);
const say = (t: ChartTip | null | undefined) => (t ? tipText(t) : '');
/** No mark (or chart) of these classes keeps a title, and no <title> is left: they'd double up with the tip. */
function noTitles(html: string, ...classes: string[]): void {
  assert.doesNotMatch(html, /<title>/);
  for (const cls of classes) {
    for (const m of marks(html, cls)) assert.doesNotMatch(m.tag, /\stitle="/, `a title on .${cls} doubles up with its tip`);
  }
}

/** Every mark of a class has a tip and sits in a chart. */
function allTipped(html: string, cls: string, n?: number): ChartTip[] {
  const ms = marks(html, cls);
  if (n !== undefined) assert.equal(ms.length, n, `${n} .${cls} marks`);
  assert.ok(ms.length > 0, `no .${cls} marks`);
  for (const m of ms) {
    assert.ok(m.tip, `.${cls} without a usable tip: ${m.tag}`);
    assert.ok(m.inChart, `.${cls} outside a [data-chart]: ${m.tag}`);
  }
  return ms.map((m) => m.tip!);
}

// ── By hour ────────────────────────────────────────────────────────────────

type Hour = TodayVM['hourly'][number];
function hours(spec: Record<number, Array<[string, number, string]>>): Hour[] {
  return Array.from({ length: 24 }, (_, hour) => {
    const projects = (spec[hour] ?? []).map(([name, usd, color]) => ({ name, usd, color }));
    return { hour, usd: projects.reduce((s, p) => s + p.usd, 0), projects };
  });
}

describe('By hour', () => {
  test('one chart; each hour with spend says the hour, its total and each project with its swatch', () => {
    const html = renderHourBars(hours({ 9: [['atlas', 6, SERIES.light[0]], ['scratch', 2, SERIES.light[1]]], 14: [['atlas', 0.004, SERIES.light[0]]] }));
    assert.match(html, /<div class="hour-bars" data-chart role="group" aria-label="Today’s spend by hour">/);
    const bars = marks(html, 'hour-bar');
    assert.equal(bars.length, 24);
    assert.deepEqual(bars.flatMap((b, i) => (b.tip ? [i] : [])), [9, 14], 'only hours with spend carry a tip');
    for (const b of bars) assert.ok(b.inChart);
    assert.deepEqual(bars[9]!.tip, {
      h: '09:00–10:00',
      rows: [['$8', 'this hour'], ['$6', 'atlas · 75%', 'var(--series-1)'], ['$2', 'scratch · 25%', 'var(--series-2)']],
    });
    assert.deepEqual(bars[14]!.tip!.rows![1], ['<$0.01', 'atlas · 100%', 'var(--series-1)']);
    noTitles(html, 'hour-bar', 'hour-col', 'hour-seg');
    assert.doesNotMatch(html, /hour-burn-data|data-hour/);
  });

  test('a busy hour names its three biggest projects and sums the rest; a hue off the palette follows the theme', () => {
    const tip = hourTip({
      hour: 23,
      usd: 40,
      projects: [
        { name: 'far', usd: 20, color: '#7a6a55' },
        { name: 'a', usd: 8, color: SERIES.light[0] },
        { name: 'b', usd: 6, color: SERIES.light[1].toUpperCase() },
        { name: 'c', usd: 3, color: SERIES.light[2] },
        { name: 'd', usd: 2, color: SERIES.light[3] },
        { name: 'other', usd: 1, color: SERIES.otherLight },
      ],
    })!;
    assert.equal(tip.h, '23:00–00:00');
    assert.equal(tip.rows!.length, 4, 'the total and three projects');
    assert.deepEqual(tip.rows![0], ['$40', 'this hour']);
    const far = `light-dark(#7a6a55, ${darkFor('#7a6a55')})`;
    assert.deepEqual(tip.rows![1], ['$20', 'far · 50%', far], 'a long-tail hue has no palette variable: the swatch is light-dark(), as its bar segment paints');
    assert.deepEqual(parseTip(JSON.stringify(tip))!.rows![1], ['$20', 'far · 50%', far], 'the tip cleaner dropped the light-dark() swatch');
    assert.deepEqual(tip.rows![3], ['$6', 'b · 15%', 'var(--series-2)'], 'colours match whatever their case');
    assert.equal(tip.note, '+3 more: $6');
    assert.equal(hourTip({ hour: 3, usd: 0, projects: [] }), null);
  });
});

// ── The figures' gauges ────────────────────────────────────────────────────

function trail(): DayTrail {
  return {
    date: '2026-12-10', weekday: 'Thursday', nowH: 14.5, totalUsd: 120, line: [[0, 0], [14.5, 120]],
    band: null, usualByNow: null, projection: null, merges: [], rebuilds: [], tools: [],
  };
}
function figures(over: Partial<TodayFigures> = {}): TodayFigures {
  return {
    tools: [{ key: 'claude', weekUsd: 400, monthUsd: 497 }],
    week: { usd: 400, lastWeekUsd: 320, weekday: 'Thursday' },
    month: { label: 'December', usd: 497, lastMonth: null, budget: { usd: 600, forecast: { usd: 1401, lowUsd: 1180, highUsd: 1620 }, resetsOn: '2027-01-01', gauge: { pct: 82.8, pace: 32, forecast: 233.5 } } },
    weekly: { gauge: { pct: 84, pace: 77, forecast: null }, resetsAt: new Date(2026, 11, 13, 5, 0).toISOString(), stale: true, fetchedAt: new Date(2026, 11, 10, 14, 0).toISOString() },
    session: { gauge: { pct: 38, pace: 52, forecast: null }, resetsAt: new Date(2026, 11, 10, 17, 6).toISOString() },
    ...over,
  };
}

describe('the gauges', () => {
  test('each gauge is a chart of one mark, named for a screen reader as before', () => {
    const f = String(renderFigures(trail(), figures(), NOW));
    allTipped(f, 'gauge', 2);
    assert.equal(f.match(/class="gauge-chart" data-chart role="group"/g)?.length, 2);
    assert.match(f, /<div class="gauge-chart" data-chart role="group" aria-label="84% of the weekly limit used; a steady pace would be at 77%"><div class="gauge" style="--p:84%;--pace:77%" aria-hidden="true" data-tip="/);
    noTitles(f, 'gauge', 'gauge-chart');
  });

  test('a limit says what the figure, the fill and the tick mean, and when it resets', () => {
    const [weekly, session] = tipsOf(String(renderFigures(trail(), figures(), NOW)), 'gauge');
    assert.equal(weekly!.h, 'Weekly limit');
    assert.deepEqual(weekly!.rows!.map((r) => r[0]), ['84%', '77%']);
    assert.match(weekly!.rows![0]![1], /used.*figure.*fill/);
    assert.match(weekly!.rows![1]![1], /steady pace.*tick/);
    assert.equal(weekly!.note, 'Resets Sun 05:00. As of 14:00.');
    assert.equal(session!.h, '5-hour window');
    assert.equal(session!.note, 'Resets at 17:06.');
    // No window open: nothing to pace against, and it says so.
    const idle = tipsOf(String(renderFigures(trail(), figures({ session: { gauge: { pct: 0, pace: null, forecast: null }, resetsAt: null } }), NOW)), 'gauge')[1]!;
    assert.deepEqual(idle.rows, [['0%', weekly!.rows![0]![1]]]);
    assert.equal(idle.note, 'No window open.');
  });

  test('a budget says the spend against it, the pace, the forecast in the hatching, and its reset', () => {
    // The Limits page's gauge; Today says the same in a line under its table.
    const budget = budgetTip('December budget', 497, figures().month.budget!);
    assert.equal(budget.h, 'December budget');
    // The forecast rounded as the figure below the gauge and Spend round it.
    assert.deepEqual(budget.rows!.map((r) => r[0]), ['$497', '32%', '≈ $1,400']);
    assert.match(budget.rows![0]![1], /of \$600 spent \(83%\).*figure.*fill/);
    assert.match(budget.rows![1]![1], /tick/);
    assert.match(budget.rows![2]![1], /likely \$1,200–1,600: the hatching$/);
    assert.match(budget.note!, /^Resets Fri 1 Jan\. On pace to pass the budget\./);
    const early = budgetTip('This cycle’s budget', 50, { usd: 600, forecast: null, resetsOn: '2026-12-15', gauge: { pct: 8.3, pace: null, forecast: null } });
    assert.equal(early.h, 'This cycle’s budget');
    assert.equal(early.rows!.length, 1);
    assert.doesNotMatch(early.note!, /pass the budget/);
  });
});

// ── What it built ──────────────────────────────────────────────────────────

function built(over: Partial<WhatItBuilt> = {}): WhatItBuilt {
  return {
    totalUsd: 100,
    flow: [
      { outcome: 'shipped', usd: 40, count: 2, gitMerges: 1 },
      { outcome: 'in-flight', usd: 35, count: 3, gitMerges: 0 },
      { outcome: 'exploring', usd: 24.5, count: 1, gitMerges: 0 },
      { outcome: 'main', usd: 0.5, count: 0, gitMerges: 0 },
    ],
    features: [
      { key: 'maps', name: 'Offline maps', projectKey: 'repo:acme/atlas', projectName: 'atlas', branch: 'feat/maps', place: 'main-line', outcome: 'shipped', pr: { repo: 'acme/atlas', number: 88, state: 'merged' }, inferred: null, usd: 40, sessions: 3 },
      { key: 'git', name: 'Git only', projectKey: 'repo:acme/atlas', projectName: 'atlas', branch: 'feat/git', place: 'main-line', outcome: 'shipped', pr: { repo: 'acme/atlas', number: null, state: 'merged' }, inferred: null, usd: 10, sessions: 1 },
    ],
    projects: [
      { key: 'repo:acme/atlas', name: 'atlas', usd: 90, sessions: 5, features: 4, byOutcome: { shipped: 40, 'in-flight': 30, exploring: 15, main: 5 }, byDay: {} },
    ],
    models: [
      { model: 'claude-opus-5-5', usd: 90, calls: 300, tokens: 12_000_000 },
      { model: 'unknown', usd: 10, calls: 4, tokens: 1000 },
    ],
    kinds: { rows: [{ kind: 'output', tokens: 400_000, usd: 50 }, { kind: 'webSearch', tokens: 3, usd: 0.03 }], unsplitUsd: 0 },
    ...over,
  };
}
const view = (over: Partial<BuiltView> = {}): BuiltView => ({ built: built(), by: 'features', colors: { 'repo:acme/atlas': '#4f8ee1' }, prs: null, ...over });

describe('What it built', () => {
  test('the outcome bar is one chart; each segment names its outcome, dollars, share and what it counts', () => {
    const html = renderWhatItBuilt(view());
    assert.match(html, /<div class="flow ct-inset" data-chart role="group" aria-label="Today&#39;s spend by outcome: Shipped \$40, In flight \$35, Exploring \$25, Main &amp; unplaced \$0\.50\.">/);
    const [shipped, flight, , main] = allTipped(html, 'flow-seg', 4);
    assert.deepEqual(shipped, {
      h: 'Shipped',
      rows: [['$40', '40% of today'], ['2', 'PRs merged'], ['1', 'branch merged in git']],
      note: 'Spent on a branch before it merged, by a PR or straight into the main line.',
    });
    assert.deepEqual(flight!.rows![1], ['3', 'branches, no merge on record']);
    assert.deepEqual(main!.rows, [['$0.50', '<1% of today']], 'a slice too thin to label in place is named in its tip');
    noTitles(html, 'flow', 'flow-seg');
  });

  test('until today is looked up, an in-flight tip says a merge may not be on record yet', () => {
    const html = renderWhatItBuilt(view({ prs: { kind: 'not-fetched', reason: '2 of 3 sessions not scanned yet. The daemon scans hourly; `tokentrail prs --backfill` does it now.' } }));
    // The tip keeps to the first sentence: the "not all checked" pill under
    // the label carries the how-to.
    assert.match(tipsOf(html, 'flow-seg')[1]!.note!, /Not all checked: 2 of 3 sessions not scanned yet\.$/);
  });

  test('the feature sheet is one chart: each share bar says the cost, the share, and what the bar measures', () => {
    const html = sheetOf(renderWhatItBuilt(view()), 'features');
    assert.match(html, /<div class="b-chart" data-chart role="group" aria-label="Today&#39;s spend by feature"><table class="b-ledger">/);
    const [top, git] = allTipped(html, 'b-track', 2);
    assert.deepEqual(top, { h: 'Offline maps', rows: [['$40.00', '40% of today'], ['3', 'sessions']], note: 'The costliest feature: the other bars are measured against it.' });
    assert.deepEqual(git!.rows![1], ['1', 'session']);
    assert.equal(git!.note, 'The bar: 25% of the costliest feature.');
    noTitles(html, 'b-chart', 'b-track', 'b-fill');
  });

  test('the model and token-kind sheets (on Spend too) carry their own chart and tips', () => {
    const period = { possessive: "The window's", noun: 'the window', receipt: null };
    const models = String(modelsSheet(built(), period));
    assert.match(models, /<div class="b-chart" data-chart role="group" aria-label="The window&#39;s spend by model">/);
    const [opus, unknown] = allTipped(models, 'b-track', 2);
    assert.deepEqual(opus!.rows, [['$90.00', '90% of the window'], ['300', 'calls'], ['12M', 'tokens']]);
    assert.equal(unknown!.h, 'Model not recorded');
    const kinds = String(kindsSheet(built(), period));
    const [out, search] = allTipped(kinds, 'b-track', 2);
    assert.equal(out!.h, 'Output');
    assert.deepEqual(search!.rows, [['$0.03', '<1% of the cost'], ['3', 'searches']]);
    noTitles(models + kinds, 'b-chart', 'b-track', 'b-fill');
  });

  test('a project’s outcome bar: inside the Projects sheet’s chart on Today, its own chart anywhere else', () => {
    const html = renderWhatItBuilt(view({ by: 'projects' }));
    assert.match(html, /<div class="b-chart" data-chart role="group" aria-label="Today&#39;s spend by project">/);
    const segs = allTipped(html, 'b-mini-seg', 4);
    assert.deepEqual(segs[0], { h: 'atlas: Shipped', rows: [['$40', '44% of its spend']] });
    assert.equal(marks(html, 'b-mini').filter((m) => /data-chart/.test(m.tag)).length, 0, 'no chart inside a chart on Today');
    const alone = String(outcomeMini({ shipped: 3, 'in-flight': 1, exploring: 0, main: 0 }, 4));
    assert.match(alone, /^<span class="b-mini ct-inset" data-chart role="group" aria-label="Shipped \$3, In flight \$1">/);
    assert.deepEqual(allTipped(alone, 'b-mini-seg', 2)[0], { h: 'Shipped', rows: [['$3', '75% of its spend']] });
    noTitles(html + alone, 'b-mini', 'b-mini-seg');
  });
});

// ── Running now ────────────────────────────────────────────────────────────

function session(cache: Partial<RunningSession['cache']> = {}): RunningSession {
  const at = NOW.getTime();
  return {
    sessionId: 's1', title: 'Tighten the tile eviction', href: '/session/s1', feature: null,
    usd: 13.19, lastHourUsd: 4.2, calls: 70, lastCallAt: new Date(at - 30_000).toISOString(),
    cache: {
      ttl: '5m', expiresAt: new Date(at + 3 * 60_000).toISOString(), msLeft: 3 * 60_000, warm: true,
      tokens: 90_000, rebuildUsd: 0.95, basis: 'inferred', from: new Date(at - 2 * 60_000).toISOString(), ...cache,
    },
  };
}

describe('Running now', () => {
  test('each cache bar is a chart of one mark, a tab stop even in a card fetched later, with a tip and what the ticker needs', () => {
    const html = renderRunning([session(), session({ ttl: '1h', basis: 'reported' })], NOW.getTime());
    assert.equal(html.match(/<div class="rn-track" data-chart role="group" aria-label="Cache countdown: Tighten the tile eviction" tabindex="0" aria-describedby="ct-hint"><div class="rn-bar" /g)?.length, 2);
    // The countdown under the bar has its own note (data-why): it stays out of
    // the chart, so one pointer never opens both.
    const notes = marks(html, 'hv-inferred');
    assert.equal(notes.length, 1);
    for (const m of notes) assert.equal(m.inChart, false, 'a data-why note inside a chart');
    const [five, hour] = allTipped(html, 'rn-bar', 2);
    assert.deepEqual(five, {
      h: 'Cache warm until 14:33',
      rows: [['about 3 min', 'left'], ['≈ $0.95', 'to write it again if it lapses']],
      note: 'Inferred: a 5-minute cache, counted from the last call at 14:28.',
    });
    assert.equal(hour!.note, 'A 1-hour cache, as Claude Code’s statusline reported it.');
    const cache = JSON.parse(marks(html, 'rn-bar')[0]!.tag.match(/data-cache="([^"]*)"/)![1]!.replace(/&quot;/g, '"')) as CacheTipInput;
    assert.deepEqual(cache, { expiresAt: new Date(NOW.getTime() + 180_000).toISOString(), ttlMs: 300_000, basis: 'inferred', from: new Date(NOW.getTime() - 120_000).toISOString(), rebuildUsd: 0.95 });
    noTitles(html, 'rn-track', 'rn-bar');
  });

  test('the tip the ticker writes: minutes, then under a minute, then lapsed', () => {
    const at = NOW.getTime();
    const c: CacheTipInput = { expiresAt: new Date(at + 150_000).toISOString(), ttlMs: 300_000, basis: 'reported', from: new Date(at).toISOString(), rebuildUsd: 1.2 };
    assert.deepEqual(cacheTip(c, true, at).rows![0], ['about 3 min', 'left']);
    assert.deepEqual(cacheTip(c, true, at + 61_000).rows![0], ['about 1 min', 'left']);
    assert.deepEqual(cacheTip(c, true, at + 100_000).rows![0], ['under a minute', 'left']);
    const gone = cacheTip(c, false, at + 151_000);
    assert.equal(gone.h, 'Cache lapsed at 14:32');
    assert.deepEqual(gone.rows, [['≈ $1.20', 'for the next call to write it again']]);
    // Claude Code can report a cache lapsed with time still on its clock: no lapse time to give.
    assert.equal(cacheTip(c, false, at).h, 'Cache lapsed');
    // No rate for the model: nothing to price, still a tip.
    assert.deepEqual(cacheTip({ ...c, rebuildUsd: null }, true, at).rows, [['about 3 min', 'left']]);
    assert.ok(say(cacheTip({ ...c, rebuildUsd: null }, false, at)).length > 10);
  });
});

// ── Limits: $ / point ──────────────────────────────────────────────────────

function week(over: Partial<MeterWeek>): MeterWeek {
  return {
    key: 'w', start: '2026-11-26T05:00:00Z', resetsAt: '2026-12-03T05:00:00Z', closed: true, pct: 80, claudeCodeShare: 90,
    points: 72, pointsBasis: 'claude_code', costUsd: 180, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, total: 0 },
    usdPerPoint: 2.5, tokensPerPoint: 1e6, models: [], entrypoints: [], cacheWrite1hShare: null, events: [], ...over,
  };
}

describe('Limits', () => {
  test('the $ / point column is one chart; each bar says the week, what a point bought, and against what', () => {
    const audit: MeterAudit = {
      weeks: [
        // Noon UTC: the same calendar day in any time zone the tests run in.
        week({ key: 'a', resetsAt: '2026-12-10T12:00:00Z', closed: false, usdPerPoint: 2, points: 30, costUsd: 60 }),
        week({ key: 'b' }),
        week({ key: 'c', resetsAt: '2026-11-26T12:00:00Z', usdPerPoint: null, points: 0, costUsd: 0, pointsBasis: 'whole_week' }),
      ],
      comparison: null,
    };
    const page = renderMeterAudit(audit);
    assert.match(page, /<div class="meter-scroll" data-chart role="group" aria-label="What a point bought, by week">/);
    const [open, best, none] = allTipped(page, 'meter-bar', 3);
    assert.equal(open!.h, 'Week to Dec 10, so far');
    assert.deepEqual(open!.rows, [['$2.00', 'of Claude Code use a point'], ['30.0', 'points used'], ['$60.00', 'estimated cost']]);
    assert.equal(open!.note, 'The bar: 80% of the best week shown ($2.50 a point).');
    assert.equal(best!.note, 'The best week shown: the other bars are measured against it.');
    assert.deepEqual(none!.rows![0], ['—', 'no points used to divide by']);
    assert.equal(none!.note, undefined);
    noTitles(page, 'meter-scroll', 'meter-bar', 'meter-bar-fill');
  });
});
