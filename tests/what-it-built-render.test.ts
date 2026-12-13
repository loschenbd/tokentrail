import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { BuiltFeature, WhatItBuilt } from '../src/dashboard/data/what-it-built.js';
import { BUILT_ROWS, builtTab, renderWhatItBuilt, type BuiltView } from '../src/dashboard/render/what-it-built.js';
import { darkFor } from '../src/dashboard/lib/feature-colors.js';
import { sheetNames, sheetOf, shownSheet } from './fixtures/sheets.js';

// "What it built" on Today: the outcome bar, the folder tabs, their sheets.

function feature(over: Partial<BuiltFeature>): BuiltFeature {
  return {
    key: 'maps', name: 'Offline maps', projectKey: 'repo:acme/atlas', projectName: 'atlas', branch: 'feat/maps',
    place: 'main-line', outcome: 'in-flight', pr: null, inferred: null, usd: 10, sessions: 1, ...over,
  };
}

function built(over: Partial<WhatItBuilt> = {}): WhatItBuilt {
  return {
    totalUsd: 100,
    flow: [
      { outcome: 'shipped', usd: 40, count: 2, gitMerges: 0 },
      { outcome: 'in-flight', usd: 35, count: 3, gitMerges: 0 },
      { outcome: 'exploring', usd: 20, count: 1, gitMerges: 0 },
      { outcome: 'main', usd: 5, count: 0, gitMerges: 0 },
    ],
    features: [
      feature({ key: 'maps', name: 'Offline maps', outcome: 'shipped', pr: { repo: 'acme/atlas', number: 88, state: 'merged' }, usd: 40, sessions: 3 }),
      feature({ key: 'tiles', name: 'Tiles', branch: 'feat/tiles', pr: { repo: 'acme/atlas', number: 91, state: 'open' }, usd: 20 }),
      feature({ key: 'search', name: 'Offline search', branch: null, outcome: 'exploring', usd: 20,
        inferred: { inferred: true, how: 'Inferred: main-branch work sorted into this feature.' } }),
      feature({ key: 'tags', name: 'Tags', branch: 'feat/tags', usd: 15 }),
      feature({ key: 'main', name: 'atlas (main)', branch: null, outcome: 'main', usd: 5 }),
    ],
    projects: [
      { key: 'repo:acme/atlas', name: 'atlas', usd: 90, sessions: 5, features: 4, byOutcome: { shipped: 40, 'in-flight': 30, exploring: 15, main: 5 }, byDay: {} },
      { key: 'feature:outside:scratch', name: 'Scratch folders', usd: 10, sessions: 1, features: 1, byOutcome: { shipped: 0, 'in-flight': 5, exploring: 5, main: 0 }, byDay: {} },
    ],
    models: [
      { model: 'claude-opus-5-5', usd: 90, calls: 300, tokens: 12_000_000 },
      { model: 'unknown', usd: 10, calls: 4, tokens: 1000 },
    ],
    kinds: {
      rows: [
        { kind: 'cacheRead', tokens: 10_000_000, usd: 20 },
        { kind: 'cacheWrite', tokens: 900_000, usd: 25 },
        { kind: 'output', tokens: 400_000, usd: 50 },
        { kind: 'input', tokens: 5000, usd: 0.05 },
      ],
      unsplitUsd: 0,
    },
    ...over,
  };
}

const view = (over: Partial<BuiltView> = {}): BuiltView => ({
  built: built(), by: 'features', colors: { 'repo:acme/atlas': '#4f8ee1' }, prs: null, ...over,
});

describe('the outcome bar', () => {
  test('one segment per outcome with spend, said in words for a screen reader', () => {
    const html = renderWhatItBuilt(view());
    assert.match(html, /<div class="flow ct-inset" data-chart role="group" aria-label="Today&#39;s spend by outcome: Shipped \$40, In flight \$35, Exploring \$20, Main &amp; unplaced \$5\.">/);
    assert.equal(html.match(/class="flow-seg"/g)?.length, 4);
    assert.match(html, /\$100 today, every dollar placed/);
  });

  test('an outcome with no spend is not drawn or labelled', () => {
    const b = built();
    b.flow[2] = { outcome: 'exploring', usd: 0, count: 0, gitMerges: 0 };
    const html = renderWhatItBuilt(view({ built: { ...b, totalUsd: 80 } }));
    // The bar on top, not the per-project bars in the Projects sheet (drawn, hidden).
    const bar = html.slice(0, html.indexOf('<nav class="ftabs"'));
    assert.doesNotMatch(bar, /data-outcome="exploring" style/);
    assert.doesNotMatch(bar, /Exploring \$/);
  });

  test('segments and labels grow by the same share', () => {
    const html = renderWhatItBuilt(view());
    assert.match(html, /class="flow-seg" data-outcome="shipped" style="--g:0\.4000"/);
    assert.match(html, /class="flow-label" style="--g:0\.4000"/);
  });

  test('a thin slice says itself on the line below instead of in place', () => {
    const html = renderWhatItBuilt(view());
    assert.match(html, /class="flow-label is-small" style="--g:0\.0500"/);
    assert.match(html, /<p class="flow-more">.*Main &amp; unplaced <b>\$5<\/b><\/p>/s);
    assert.doesNotMatch(html.split('<p class="flow-more">')[1]!.split('</p>')[0]!, /Shipped/);
  });

  test('each label says what it counts, and what the outcome means', () => {
    const html = renderWhatItBuilt(view());
    assert.match(html, /2 PRs merged/);
    assert.match(html, /3 branches, no merge on record/);
    assert.match(html, /no branch of its own/);
    assert.match(html, /data-why="Spent on a branch before it merged, by a PR or straight into the main line\.">Shipped/);
  });

  test('merges git saw with no PR are counted beside the PRs', () => {
    const b = built();
    b.flow[0] = { outcome: 'shipped', usd: 40, count: 1, gitMerges: 2 };
    assert.match(renderWhatItBuilt(view({ built: b })), /<span class="flow-detail">1 PR merged, 2 branches merged in git<\/span>/);
    b.flow[0] = { outcome: 'shipped', usd: 40, count: 0, gitMerges: 1 };
    assert.match(renderWhatItBuilt(view({ built: b })), /<span class="flow-detail">1 branch merged in git<\/span>/);
  });

  test('until today is looked up, in flight says a merge may not be on record yet', () => {
    const html = renderWhatItBuilt(view({ prs: { kind: 'not-fetched', reason: '2 of 3 sessions not scanned yet.' } }));
    assert.match(html, /3 branches, no merge on record <span class="hv hv-unfetched"[^>]*data-why="Not fetched: 2 of 3 sessions not scanned yet\."[^>]*>not all checked/);
  });

  test('nothing spent: says so instead of drawing an empty bar', () => {
    const html = renderWhatItBuilt(view({ built: built({ totalUsd: 0, features: [], projects: [], models: [] }) }));
    assert.match(html, /Nothing spent yet today/);
    assert.doesNotMatch(html, /class="flow[\s"]|class="ftab"/);
  });
});

describe('the folder tabs', () => {
  test('four links that keep the place on the page; the open one is current', () => {
    const html = renderWhatItBuilt(view({ by: 'models' }));
    const tabs = html.match(/<a class="ftab"[^>]*>.*?<\/a>/g) ?? [];
    assert.equal(tabs.length, 4);
    assert.match(tabs[0]!, /href="\?by=features#built" data-sheet="features">Features <span class="n">5<\/span>/);
    assert.match(tabs[1]!, /href="\?by=projects#built" data-sheet="projects">Projects <span class="n">2<\/span>/);
    assert.match(tabs[2]!, /href="\?by=models#built" data-sheet="models" aria-current="page">Models/);
    assert.match(tabs[3]!, /href="\?by=kinds#built" data-sheet="kinds">Token kinds<\/a>/);
    assert.equal(html.match(/aria-current/g)?.length, 1);
  });

  test('?by= picks a tab; anything else is Features', () => {
    assert.equal(builtTab('projects'), 'projects');
    assert.equal(builtTab('kinds'), 'kinds');
    for (const v of ['', 'Kinds', 'nope', undefined, null, ['models'], 3]) assert.equal(builtTab(v), 'features', String(v));
  });

  test('every sheet is drawn, so a tab switches with no request; only the open one shows', () => {
    const html = renderWhatItBuilt(view({ by: 'projects' }));
    assert.deepEqual(sheetNames(html), { all: ['features', 'projects', 'models', 'kinds'], shown: ['projects'] });
    const shown = shownSheet(html);
    assert.match(shown, /<th scope="col">Project<\/th>/);
    assert.doesNotMatch(shown, /<th scope="col">Feature<\/th>|<th scope="col">Model<\/th>/);
    assert.match(sheetOf(html, 'features'), /<th scope="col">Feature<\/th>/);
  });
});

describe('the sheets', () => {
  test('Features: what each became, its share, its receipt', () => {
    const html = renderWhatItBuilt(view());
    assert.match(html, /<a class="pill b-pill" data-outcome="shipped" href="\/pr\/acme\/atlas\/88">merged · #88<\/a>/);
    assert.match(html, /data-outcome="in-flight">open · PR #91</);
    assert.match(html, /data-outcome="in-flight">open · no PR yet</);
    assert.match(html, /data-outcome="exploring">exploring</);
    assert.match(html, /data-outcome="main">main line</);
    assert.match(html, /href="\/receipt\/feature\/maps\?days=1"[^>]*>\$40\.00</);
    assert.match(html, /atlas · feat\/maps/);
    assert.match(html, /atlas · no branch of its own/);
    // The share in words is of the day; the bar compares rows.
    assert.match(html, /<i class="swatch b-fill" style="background:var\(--series-1\);width:100\.00%"[^>]*><\/i><\/span><span class="b-pct">40%/);
  });

  test('on a phone the outcome sits under the name; one copy shows at any width', () => {
    const html = renderWhatItBuilt(view());
    const rows = html.split('<tbody>')[1]!.split('</tbody>')[0]!.split('<tr>').slice(1);
    for (const row of rows) {
      const phone = /<span class="b-pill-phone">(.*?<\/(?:a|span)>)<\/span>/.exec(row)?.[1];
      const desk = /<td class="b-desk">(.*?)<\/td>/.exec(row)?.[1];
      assert.ok(phone && desk, 'both copies drawn');
      assert.equal(phone, desk);
    }
    assert.match(html, /<th scope="col" class="b-desk">Outcome<\/th>/);
    const css = readFileSync(new URL('../src/dashboard/static/dashboard.css', import.meta.url), 'utf8');
    // The phone block that holds the outcome pill (other phone blocks follow it).
    const fromPhone = css.slice(css.lastIndexOf('@media (max-width: 700px)', css.indexOf('.b-desk { display: none; }')));
    const phoneBlock = fromPhone.slice(0, fromPhone.indexOf('\n}\n'));
    assert.match(phoneBlock, /\.b-desk \{ display: none; \}/);
    assert.match(phoneBlock, /\.b-pill-phone \{ display: block;/);
    assert.match(css, /@media \(min-width: 701px\) \{\s*\.b-pill-phone \{ display: none; \}/);
  });

  test('a thin slice hides its in-place label without keeping its height', () => {
    const css = readFileSync(new URL('../src/dashboard/static/dashboard.css', import.meta.url), 'utf8');
    assert.match(css, /@media \(min-width: 701px\) \{\s*\.flow-label\.is-small > \* \{ display: none; \}/);
    assert.doesNotMatch(css, /\.is-small > \* \{ visibility: hidden/);
  });

  test('main & unplaced work says where it ran: the main line, outside git, or unplaced', () => {
    const b = built({ features: [
      feature({ key: 'm', name: 'atlas (main)', branch: null, outcome: 'main', place: 'main-line' }),
      feature({ key: 's', name: 'Scratch folders', projectName: 'Scratch folders', branch: null, outcome: 'main', place: 'outside-git' }),
      feature({ key: 'u', name: 'Untracked', projectName: 'Untracked', branch: null, outcome: 'main', place: 'unplaced' }),
      feature({ key: 'e', name: 'Search', branch: null, outcome: 'exploring', place: 'outside-git' }),
    ] });
    const html = renderWhatItBuilt(view({ built: b }));
    assert.match(html, /atlas · main line<\/span>/);
    assert.match(html, /Scratch folders · outside git<\/span>/);
    assert.match(html, /Untracked · unplaced<\/span>/);
    assert.match(html, /atlas · no branch of its own<\/span>/);
    assert.match(html, /<td class="b-desk"><span class="pill b-pill" data-outcome="main">outside git<\/span><\/td>/);
  });

  test('a branch git saw merge has no PR to link', () => {
    const b = built();
    b.features[0] = feature({ outcome: 'shipped', pr: { repo: 'acme/atlas', number: null, state: 'merged' }, usd: 40 });
    const html = renderWhatItBuilt(view({ built: b }));
    assert.match(html, /<span class="pill b-pill" data-outcome="shipped"[^>]*>merged in git<\/span>/);
  });

  test('an inferred name says how, without stopping the link', () => {
    const html = renderWhatItBuilt(view());
    assert.match(html, /<a href="\/feature\/search"><span class="hv hv-inferred" data-why="Inferred: main-branch work sorted into this feature\.">Offline search/);
  });

  test('project hues follow the theme; a project off the canonical map is Other’s grey, not a hue of its own', () => {
    const b = built();
    b.features.push(feature({ key: 'z', name: 'Zed', projectKey: 'repo:acme/zed', usd: 1 }));
    const long = '#5a7d2c';   // a later project's hue, off the series palette
    const html = renderWhatItBuilt(view({ built: b, colors: { 'repo:acme/atlas': '#4f8ee1', 'repo:acme/zed': long } }));
    assert.match(html, /<i class="swatch b-dot" style="background:var\(--series-1\)"/);
    assert.ok(html.includes(`<i class="swatch b-dot" style="background:${long};background:light-dark(${long}, ${darkFor(long)})"`));
    const unmapped = renderWhatItBuilt(view({ built: b }));
    assert.match(unmapped, /<i class="swatch b-dot" style="background:var\(--series-other\)"/);
  });

  test(`past ${BUILT_ROWS} rows the rest fold into one line with their sum`, () => {
    const many = Array.from({ length: BUILT_ROWS + 3 }, (_, i) =>
      feature({ key: `f${i}`, name: `Feature ${i}`, usd: 20 - i }));
    const html = sheetOf(renderWhatItBuilt(view({ built: built({ features: many }) })), 'features');
    assert.equal(html.match(/<tr>\s*<td><div class="b-name">/g)?.length, BUILT_ROWS);
    assert.match(html, /<div class="b-fold"><span>3 more: Feature 6, Feature 7, Feature 8<\/span><span class="num">\$39\.00<\/span><\/div>/);
  });

  test('no fold when everything fits', () => {
    assert.doesNotMatch(renderWhatItBuilt(view()), /b-fold/);
  });

  test('Projects: a small bar of what each project built, said in words too', () => {
    const html = renderWhatItBuilt(view({ by: 'projects' }));
    assert.match(html, /<span class="b-mini ct-inset" role="img" aria-label="Shipped \$40, In flight \$30, Exploring \$15, Main &amp; unplaced \$5"/);
    assert.match(html, /aria-label="In flight \$5, Exploring \$5"/);
    assert.match(html, /href="\/project\/repo%3Aacme%2Fatlas">atlas<\/a>/);
    assert.match(html, /href="\/receipt\/project\/repo%3Aacme%2Fatlas\?days=1"/);
  });

  test('Models: calls, tokens, share; an unrecorded model says so', () => {
    const html = renderWhatItBuilt(view({ by: 'models' }));
    assert.match(html, /<code class="b-model">claude-opus-5-5<\/code>/);
    assert.match(html, />300</);
    assert.match(html, />12M</);
    assert.match(html, /Model not recorded/);
    assert.match(html, /<span class="b-pct">90%/);
  });

  test('Token kinds: costliest first, what each is, and that it is estimated', () => {
    const html = renderWhatItBuilt(view({ by: 'kinds' }));
    const names = [...html.matchAll(/<div class="b-kind">([^<]+)</g)].map((m) => m[1]);
    assert.deepEqual(names, ['Output', 'Cache writes', 'Cache reads', 'Fresh input']);
    assert.match(html, /Estimated\./);
    assert.doesNotMatch(html, /rate card doesn't price/);
    const unsplit = renderWhatItBuilt(view({ by: 'kinds', built: built({ kinds: { rows: built().kinds.rows, unsplitUsd: 4.5 } }) }));
    assert.match(unsplit, /\$4\.50 of today came from models the rate card doesn't price/);
  });

  test('names from the ledger are escaped everywhere', () => {
    const evil = '<img src=x onerror=alert(1)>';
    const b = built({
      features: [feature({ name: evil, projectName: evil, branch: evil })],
      projects: [{ ...built().projects[0]!, name: evil }],
      models: [{ model: evil, usd: 1, calls: 1, tokens: 1 }],
    });
    for (const by of ['features', 'projects', 'models'] as const) {
      const html = renderWhatItBuilt(view({ built: b, by }));
      assert.doesNotMatch(html, /<img/, by);
    }
  });
});
