import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { DayTrail } from '../src/dashboard/data/day-trail.js';
import type { TodayFigures } from '../src/dashboard/data/today-figures.js';
import type { TodayVM } from '../src/dashboard/data/today.js';
import { deck, headline, renderFigures, renderMasthead, renderTrailCard } from '../src/dashboard/render/today-head.js';
import { deckTop } from '../src/dashboard/render/today.js';

const NOW = new Date(2026, 11, 10, 14, 30);
const ramp = (to: number) => Array.from({ length: 25 }, (_, i) => (i < 9 ? 0 : i >= 18 ? to : (to * (i - 9)) / 9));

function trail(over: Partial<DayTrail> = {}): DayTrail {
  return {
    date: '2026-12-10', weekday: 'Thursday', nowH: 14.5, totalUsd: 120,
    line: [[0, 0], [9, 0], [9, 40], [13, 40], [13, 120], [14.5, 120]],
    band: { days: 8, p25: ramp(60), median: ramp(90), p75: ramp(140) },
    usualByNow: { low: 36.67, high: 85.56 },
    projection: { usd: 180, low: 150, high: 230 },
    merges: [], rebuilds: [],
    ...over,
  };
}

function figures(over: Partial<TodayFigures> = {}): TodayFigures {
  return {
    week: { usd: 400, lastWeekUsd: 320, weekday: 'Thursday' },
    month: { label: 'December', usd: 900, budget: null, lastMonth: { label: 'November', usd: 1000 } },
    weekly: null,
    session: null,
    ...over,
  };
}

const merge = (number: number) => ({ h: 11, usd: 40, repo: 'acme/atlas', number, title: null });

describe('the masthead sentence', () => {
  test('says where today is heading when the rest of a usual day adds a dollar or more', () => {
    assert.equal(headline(trail()), '$120 so far today, on pace for about $180 by midnight.');
    assert.equal(headline(trail({ projection: { usd: 120.5, low: 120, high: 121 } })), '$120 so far today.');
    assert.equal(headline(trail({ projection: null })), '$120 so far today.');
    assert.equal(headline(trail({ totalUsd: 0 })), 'Nothing spent yet today.');
  });

  test('a day already past a whole usual one says so, instead of dropping the pace', () => {
    // A usual Thursday is done by now (the projection adds under $1) and tops
    // out at $140 all day; today is at $150.
    const past = trail({ totalUsd: 150, projection: { usd: 150.4, low: 150, high: 151 } });
    assert.equal(headline(past), '$150 so far today, already past a usual Thursday.');
    assert.equal(deck(past), 'A usual Thursday comes to $60–$140 all day.');
    // Exactly at the top of the range isn't past it.
    assert.equal(headline(trail({ totalUsd: 140, projection: { usd: 140.4, low: 140, high: 141 } })), '$140 so far today.');
    // A pace that still adds a dollar wins: it says more.
    assert.equal(headline(trail({ totalUsd: 150, projection: { usd: 175, low: 160, high: 200 } })), '$150 so far today, on pace for about $175 by midnight.');
    assert.match(deck(trail({ totalUsd: 150, projection: { usd: 175, low: 160, high: 200 } })), /^That's above a usual Thursday, which has reached/);
    // A weekday that spends next to nothing all day.
    const quiet = trail({ totalUsd: 5, band: { days: 8, p25: ramp(0), median: ramp(0.2), p75: ramp(0.5) }, usualByNow: { low: 0, high: 0.4 }, projection: { usd: 5.1, low: 5, high: 5.2 } });
    assert.equal(headline(quiet), '$5 so far today, already past a usual Thursday.');
    assert.equal(deck(quiet), 'A usual Thursday spends under $1 all day.');
    // No usual day to compare with: nothing to be past.
    assert.equal(headline(trail({ totalUsd: 150, band: null, usualByNow: null, projection: null })), '$150 so far today.');
  });

  test('compares today with a usual same weekday by now', () => {
    assert.match(deck(trail()), /^That's above a usual Thursday, which has reached \$37–\$86 by now\.$/);
    assert.match(deck(trail({ totalUsd: 20 })), /^That's below a usual Thursday/);
    assert.match(deck(trail({ totalUsd: 50 })), /^That's in line with a usual Thursday/);
    assert.match(deck(trail({ usualByNow: { low: 40, high: 40 } })), /which has reached \$40 by now/);
    assert.equal(deck(trail({ usualByNow: null })), "There aren't enough Thursdays in the ledger yet to say what's usual.");
  });

  test('a weekday that usually spends nothing by now', () => {
    const quiet = { usualByNow: { low: 0, high: 0.4 } };
    assert.equal(deck(trail(quiet)), "That's above a usual Thursday, which has spent under $1 by this hour.");
    assert.equal(deck(trail({ ...quiet, totalUsd: 0.5 })), 'A usual Thursday has spent under $1 by this hour too.');
  });

  test('names where most of it went, and the PRs merged, in words', () => {
    const top = { project: 'atlas', feature: 'Offline maps', share: 0.6 };
    assert.match(deck(trail(), top), / Most of it went to Offline maps in atlas\.$/);
    assert.match(deck(trail(), { ...top, share: 0.3 }), / The largest share went to Offline maps in atlas\.$/);
    assert.match(deck(trail(), { ...top, feature: null }), / Most of it went to atlas\.$/);
    assert.doesNotMatch(deck(trail(), { ...top, share: 0.1 }), /went to/);
    assert.match(deck(trail({ merges: [merge(1), merge(2)] }), top), /in atlas, and two PRs merged\.$/);
    assert.match(deck(trail({ merges: [merge(1)] })), / One PR merged today\.$/);
  });

  test('the masthead carries the date, the time and the estimate label', () => {
    const m = String(renderMasthead(trail(), NOW));
    assert.match(m, /<p class="meta">Thursday 10 December, 14:30 <span class="est">estimated at list prices<\/span><\/p>/);
    assert.match(m, /<h1>\$120 so far today, on pace for about \$180 by midnight\.<\/h1>/);
    assert.doesNotMatch(m, /stall-note/);
  });

  test('a stalled capture is said before the headline it qualifies', () => {
    const m = String(renderMasthead(trail(), NOW, null, { detail: 'No transcript has been read since 09:05.' }));
    assert.match(m, /<div class="mast">\s*<p class="stall-note" role="status">Capture has stalled, so today may be missing recent work\. No transcript has been read since 09:05\.<\/p><p class="meta">/);
  });
});

describe('the figures', () => {
  test('today against usual, the week against last week by the same day', () => {
    const f = String(renderFigures(trail(), figures(), NOW));
    assert.match(f, /<span class="k">Today<\/span><b class="num">\$120<\/b><em>usual by now: \$37–\$86<\/em>/);
    assert.match(f, /<span class="k">This week<\/span><b class="num">\$400<\/b><em><span class="up">\+25%<\/span> on last week by Thursday<\/em>/);
    assert.match(f, /<span class="k">December<\/span><b class="num">\$900<\/b><em><span class="down">−10%<\/span> on November by the 10th<\/em>/);
    assert.doesNotMatch(f, /Weekly limit|5-hour window|gauge/);
    assert.match(String(renderFigures(trail({ usualByNow: null }), figures(), NOW)), /<em>no usual day yet<\/em>/);
  });

  test('a plan limit: use against a steady pace, and when it resets', () => {
    const f = String(renderFigures(trail(), figures({
      weekly: { gauge: { pct: 84, pace: 77, forecast: null }, resetsAt: new Date(2026, 11, 13, 5, 0).toISOString(), stale: true, fetchedAt: new Date(2026, 11, 10, 14, 0).toISOString() },
      session: { gauge: { pct: 38, pace: 52, forecast: null }, resetsAt: new Date(2026, 11, 10, 17, 6).toISOString() },
    }), NOW));
    assert.match(f, /Weekly limit<\/span><b class="num">84<small>%<\/small><\/b><div class="gauge-chart" data-chart role="group" aria-label="84% of the weekly limit used; a steady pace would be at 77%"><div class="gauge" style="--p:84%;--pace:77%" aria-hidden="true" data-tip="[^"]+"><i><\/i><u><\/u><\/div><\/div>/);
    assert.match(f, /<span class="up">7 points over pace<\/span> · resets Sun 05:00 · as of 14:00<\/em>/);
    assert.match(f, /5-hour window<\/span><b class="num">38<small>%<\/small><\/b><div class="gauge-chart"[^>]*><div class="gauge" style="--p:38%;--pace:52%"[^>]*><i><\/i><u><\/u><\/div><\/div><em>resets at 17:06<\/em>/);
  });

  test('a budget: spend against it, a steady pace, and the forecast hatched past it', () => {
    const f = String(renderFigures(trail(), figures({
      month: { label: 'December', usd: 497, lastMonth: null, budget: { usd: 600, forecast: { usd: 938.4, lowUsd: 785.1, highUsd: 1091.7 }, resetsOn: '2027-01-01', gauge: { pct: 82.8, pace: 32, forecast: 156.4 } } },
    }), NOW));
    assert.match(f, /<b class="num">\$497<small> of \$600<\/small><\/b><div class="gauge-chart"[^>]*><div class="gauge hot" style="--p:82\.8%;--pace:32%;--f:100%"/);
    // Rounded like Spend's forecast, so the two pages name the same figure.
    assert.match(f, /<i><\/i><s><\/s><u><\/u><\/div><\/div><em>heading for about \$940 by 31 Dec, likely \$790–1,100<\/em>/);
  });

  test('without a budget, the month still forecasts, dated, or says why it can’t', () => {
    const month = (forecast: TodayFigures['month']['forecast']) => String(renderFigures(trail(), figures({
      month: { label: 'December', usd: 900, budget: null, lastMonth: { label: 'November', usd: 1000 }, forecast },
    }), NOW));
    assert.match(month({ usd: 1404, lowUsd: 1210, highUsd: 1600, ends: '2026-12-31' }),
      /on November by the 10th<\/em><em>heading for about \$1,400 by 31 Dec, likely \$1,200–1,600<\/em><\/div>/);
    assert.match(month(null), /on November by the 10th<\/em><em>not enough history yet to forecast<\/em><\/div>/);
  });

  test('each figure shown says what it counts, folded under the row', () => {
    const defs = (f: TodayFigures) => [...String(renderFigures(trail(), f, NOW)).matchAll(/<dt>([^<]+)<\/dt>/g)].map((m) => m[1]);
    assert.deepEqual(defs(figures()), ['Today', 'This week', 'December']);
    const g = { pct: 40, pace: 50, forecast: null };
    assert.deepEqual(defs(figures({ weekly: { gauge: g, resetsAt: null, stale: false, fetchedAt: null }, session: { gauge: g, resetsAt: null } })),
      ['Today', 'This week', 'Weekly limit', '5-hour window', 'December']);
    const f = String(renderFigures(trail(), figures(), NOW));
    assert.match(f, /<\/section>\n<details class="fig-defs"><summary>What these figures count<\/summary><dl>/);
    assert.match(f, /“Usual by now” is the middle half of the last 8 Thursdays at the same hour\./);
    assert.match(f, /<dd>This calendar month so far, against November up to the same day\. The forecast adds a usual day for each day left/);
  });

  test('a budget without enough history to forecast says so', () => {
    const f = String(renderFigures(trail(), figures({
      month: { label: 'December', usd: 120, lastMonth: null, budget: { usd: 600, forecast: null, resetsOn: '2027-01-01', gauge: { pct: 20, pace: 32, forecast: null } } },
    }), NOW));
    assert.match(f, /<em>not enough history yet to forecast<\/em>/);
    assert.doesNotMatch(f, /too early/);
  });
});

describe('the trail card', () => {
  test('server-drawn chart, the switch hidden until the script shows it, the bars hidden', () => {
    const c = String(renderTrailCard(trail(), '<div class="strip">bars</div>'));
    assert.match(c, /<div class="segs" role="group" aria-label="Chart" hidden>/);
    assert.match(c, /<div id="day-trail" class="day-trail" data-chart role="group" aria-label="Today’s trail"><svg class="day-trail-chart" viewBox="0 0 780 270"/);
    assert.match(c, /<div id="hour-view" hidden><div class="strip">bars<\/div><\/div>/);
  });

  test('the legend names only what the chart shows', () => {
    const full = String(renderTrailCard(trail({ merges: [merge(4)], rebuilds: [{ h: 9, usd: 40, costUsd: 3, cause: 'idle_long', sessionId: 's' }] }), ''));
    for (const cls of ['lg-line', 'lg-band', 'lg-proj', 'lg-pr', 'lg-rb']) assert.match(full, new RegExp(`class="${cls}"`));
    assert.match(full, /a usual Thursday \(middle half of the last 8\)/);
    const bare = String(renderTrailCard(trail({ band: null, projection: null, usualByNow: null }), ''));
    assert.match(bare, /class="lg-line"/);
    assert.doesNotMatch(bare, /lg-band|lg-proj|lg-pr|lg-rb/);
  });

  test('the table: the running total at each hour beside the usual range, to now', () => {
    const c = String(renderTrailCard(trail(), ''));
    const rows = [...c.matchAll(/<tr><td>([^<]+)<\/td><td class="r">([^<]+)<\/td><td class="r">([^<]+)<\/td><\/tr>/g)].map((m) => m.slice(1));
    // A call at 09:00 sharp counts by 09:00; a usual Thursday hasn't started.
    assert.deepEqual(rows[0], ['09:00', '$40', '$0']);
    assert.deepEqual(rows[1], ['10:00', '$40', '$6.67–$16']);
    assert.deepEqual(rows[rows.length - 1], ['now, 14:30', '$120', '$37–$86']);
    assert.ok(!rows.some((r) => r[0] === '15:00'), 'no hour after now');
    assert.equal(rows.length, 7);
  });

  test('the chart data travels as JSON that a title cannot break out of', () => {
    const c = String(renderTrailCard(trail({ merges: [{ ...merge(9), title: '</script><script>alert(1)</script>' }] }), ''));
    const json = c.match(/<script type="application\/json" id="day-trail-data">([^]*?)<\/script>/)![1]!;
    assert.doesNotMatch(json, /<\/script/i);
    const data = JSON.parse(json);
    assert.equal(data.merges[0].title, '</script><script>alert(1)</script>');
    assert.equal(data.totalUsd, 120);
    assert.match(data.label, /^Running total of today's estimated spend: \$120 at 14:30, above the usual Thursday band of \$37 to \$86 at this hour, heading for about \$180 by midnight\.$/);
  });
});

describe('deckTop', () => {
  const vm = (features: Array<{ name: string; totalUsd: number }>): TodayVM => ({
    todayUsd: 100, yesterdayUsd: 0, deltaPct: null, sessionsToday: 1, anomalies: [], hourly: [], sessions: [],
    shipped: { prCount: 0, commitCount: 0, items: [] },
    topProjects: [{ key: 'atlas', name: 'atlas', totalUsd: 60, pct: 60, featureCount: features.length, color: '#000', features: [] }],
    projectFeatureMix: [{ projectKey: 'atlas', features: features.map((f, i) => ({ key: `f${i}`, name: f.name, color: '#000', totalUsd: f.totalUsd })) }],
  } as unknown as TodayVM);

  test("today's biggest project, and its biggest feature when that has a real name", () => {
    assert.deepEqual(deckTop(vm([{ name: 'Search', totalUsd: 10 }, { name: 'Offline maps', totalUsd: 50 }])), { project: 'atlas', feature: 'Offline maps', share: 0.6 });
    for (const name of ['unattributed', 'main', 'Other', 'atlas']) {
      assert.equal(deckTop(vm([{ name, totalUsd: 50 }]))?.feature, null, name);
    }
  });
});
