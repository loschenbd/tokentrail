import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { renderProjectRows } from '../src/dashboard/render/project-rows.js';
import { renderToday, type TodayHead } from '../src/dashboard/render/today.js';
import type { TodayVM } from '../src/dashboard/data/today.js';

// The top of the page, quiet: no usual day yet, no limits, no budget.
const head: TodayHead = {
  now: new Date(2026, 11, 11, 14, 20),
  trail: {
    date: '2026-12-11', weekday: 'Thursday', nowH: 14 + 20 / 60, totalUsd: 28,
    line: [[0, 0], [9, 0], [9, 5], [14 + 20 / 60, 28]],
    band: null, usualByNow: null, projection: null, merges: [], rebuilds: [],
  },
  figures: {
    week: { usd: 100, lastWeekUsd: 80, weekday: 'Thursday' },
    month: { label: 'December', usd: 500, budget: null, lastMonth: { label: 'November', usd: 400 } },
    weekly: null,
    session: null,
  },
  built: {
    by: 'features',
    built: {
      totalUsd: 28,
      flow: [
        { outcome: 'shipped', usd: 0, count: 0, gitMerges: 0 },
        { outcome: 'in-flight', usd: 20, count: 1, gitMerges: 0 },
        { outcome: 'exploring', usd: 8, count: 1, gitMerges: 0 },
        { outcome: 'main', usd: 0, count: 0, gitMerges: 0 },
      ],
      features: [],
      projects: [],
      models: [],
      kinds: { rows: [], unsplitUsd: 0 },
    },
  },
  rail: { running: '', findings: { items: [], active: 0, fresh: 0 }, costs: new Map() },
};

const item = {
  key: 'research',
  name: 'Research',
  totalUsd: 17,
  pct: 60,
  featureCount: 2,
  sessionCount: 1,
  color: '#8b6f47',
};

describe('renderProjectRows', () => {
  test('emits the CSS grid grammar: rank, swatch, name-col, amt-col, subbar', () => {
    const html = renderProjectRows([item]);
    for (const cls of ['rank', 'swatch', 'name-col', 'amt-col', 'subbar']) {
      assert.match(html, new RegExp(`class="${cls}`), `missing .${cls}`);
    }
    // The legacy Today classes must be gone — they overlap in the new grid.
    assert.doesNotMatch(html, /class="mile"/);
    assert.doesNotMatch(html, /class="amt"/);
  });

  test('one feature is "1 feature", not "1 features"', () => {
    assert.match(renderProjectRows([{ ...item, featureCount: 1 }]), /· 1 feature</);
    assert.match(renderProjectRows([item]), /· 2 features</);
  });

  test('staticFill emits a solid subbar segment; default emits none', () => {
    assert.match(renderProjectRows([item], { staticFill: true }), /subbar-segment/);
    assert.doesNotMatch(renderProjectRows([item]), /subbar-segment/);
  });

  test('escapes project names', () => {
    const html = renderProjectRows([{ ...item, name: '<script>x' }]);
    assert.doesNotMatch(html, /<script>x/);
  });
});

describe('renderToday', () => {
  test('What it built takes the place of the burn paths', () => {
    const vm: TodayVM = {
      todayUsd: 28,
      yesterdayUsd: 25,
      deltaPct: 13,
      sessionsToday: 4,
      sessions: [],
      topProjects: [item],
      anomalies: [],
      hourly: [],
      projectFeatureMix: [],
      projectColors: {},
      shipped: { prCount: 0, commitCount: 0, items: [] },
    };
    const html = renderToday(vm, head);
    assert.match(html, /<section class="built" id="built"/);
    assert.doesNotMatch(html, /Today's burn paths|class="project-row"|id="burn-paths-data"/);
    // After the trail, before the sessions.
    const at = (s: string) => html.indexOf(s);
    assert.ok(at('trail-card') < at('id="built"') && at('id="built"') < at('Sessions today'));
  });

  test('renders the hour bars, sessions, and shipped modules', () => {
    const vm: TodayVM = {
      todayUsd: 28, yesterdayUsd: 25, deltaPct: 13, sessionsToday: 2,
      topProjects: [item], anomalies: [],
      hourly: Array.from({ length: 24 }, (_, hour) => ({
        hour,
        usd: hour === 9 ? 5 : 0,
        projects: hour === 9 ? [{ name: 'Research', usd: 5, color: '#8b6f47' }] : []
      })),
      projectFeatureMix: [{ projectKey: 'research', features: [{ key: 'f', name: 'F', color: '#8b6f47', totalUsd: 17 }] }],
      projectColors: {},
      sessions: [{
        sessionId: 's1', title: 'deep research', projectName: 'Research',
        featureKey: 'research', startedAt: '09:02', endedAt: '10:14', usd: 11,
      }, {
        sessionId: 's2', title: 'no feature', projectName: 'misc',
        featureKey: null, startedAt: '11:00', endedAt: '11:30', usd: 2,
      }],
      shipped: {
        prCount: 1, mergedCount: 1, commitCount: 2,
        merged: [{ repo: 'acme/lanterns', number: 88, title: 'Today page redesign', at: '2026-12-11T10:40:00' }],
        items: [
          { kind: 'pr', title: 'Today page redesign', state: 'merged', at: '2026-12-11T10:40:00', repo: 'acme/lanterns', number: 88 },
          { kind: 'commit', title: 'fix: today page markup', at: '' },
        ],
      },
    };
    const costs = new Map([['acme/lanterns#88', { usd: 38.1, basis: 'list-price' as const }]]);
    const html = renderToday(vm, { ...head, rail: { ...head.rail, costs } });
    // The bars are the trail card's "By hour" view, hidden until chosen.
    assert.match(html, /<div id="hour-view" hidden><div class="strip">\s*<div class="hour-bars">/);
    assert.match(html, /Sessions today · 2/);
    assert.match(html, /09:02–10:14/);
    assert.match(html, /href="\/feature\/research"/);       // attributed → link
    assert.doesNotMatch(html, /href="[^"]*"[^>]*>no feature/); // unattributed → no link
    // Shipped today: the counts in a sentence, each merged PR with its cost
    // and how that cost was worked out.
    assert.match(html, /1 PR merged and 2 commits\./);
    assert.match(html, /href="\/receipt\/pr\?repo=acme%2Flanterns&amp;n=88"><b>#88 Today page redesign<\/b>/);
    assert.match(html, /≈ \$38\.10/);
    assert.match(html, /lanterns · merged 10:40 · <span class="hv"[^>]*>joined by session, list price on the day/);
    assert.match(html, /id="hour-burn-data"/);
    assert.match(html, /"hour":9/);
    assert.doesNotMatch(html, /"hour":3/);            // zero hours excluded from payload
    assert.match(html, /class="hour-bar" data-hour="9"/);
    assert.doesNotMatch(html, /hour-bar" title=/);    // native title gone
    assert.doesNotMatch(html, /<div class="hour-bar" data-hour="\d+" title/);
    // hour 9 is a stacked column with a project-colored segment
    assert.match(html, /class="hour-seg" style="flex:5;background:#8b6f47"/);
  });

  test('the old strip and hero card are gone: the masthead says it in a sentence', () => {
    const vm: TodayVM = {
      todayUsd: 28, yesterdayUsd: 25, deltaPct: 13, sessionsToday: 0,
      topProjects: [item], anomalies: [],
      hourly: Array.from({ length: 24 }, (_, hour) => ({ hour, usd: 0, projects: [] })),
      projectFeatureMix: [],
      projectColors: {},
      sessions: [],
      shipped: { prCount: 0, commitCount: 0, items: [] },
    };
    const html = renderToday(vm, head);
    assert.doesNotMatch(html, /Burn by hour|strip-stat|hero-card|vs yesterday/);
    assert.match(html, /<h1>\$28 so far today\.<\/h1>/);
  });
});
