// The PR page (render/pr.ts) on fictional data: a merged PR and what it cost
// to make, on the entity template.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { PrReceiptVM } from '../src/dashboard/data/receipt.js';
import type { RailFindings } from '../src/dashboard/data/today-rail.js';
import { PR_SESSION_ROWS, PR_TABS, prSteps, prTab, renderPrPage, standing, type PrTab } from '../src/dashboard/render/pr.js';
import { prReceiptHref } from '../src/dashboard/render/receipt.js';

function session(i: number, over: Partial<PrReceiptVM['sessions'][number]> = {}): PrReceiptVM['sessions'][number] {
  return { sessionId: `s-${i}`, title: `Session ${i}`, first: '2026-11-29T10:00:00Z', last: '2026-11-29T16:00:00Z', usd: 10, calls: 20, ...over };
}

function vm(over: Partial<PrReceiptVM> = {}): PrReceiptVM {
  return {
    repo: 'fernwood/atlas',
    number: 412,
    title: 'Saved searches',
    url: 'https://github.com/fernwood/atlas/pull/412',
    state: 'merged',
    branch: 'feat/saved-searches',
    mergedAt: '2026-12-02T15:00:00Z',
    feature: null,
    days: null,
    totalUsd: 94.61,
    calls: 816,
    activeDays: 3,
    sessions: [
      session(1, { title: 'Wire saved searches into the sidebar', usd: 48.55, calls: 432 }),
      session(2, { title: null, tool: 'copilot', first: '2026-12-01T09:00:00Z', last: '2026-12-02T09:00:00Z', usd: 25.46, calls: 208 }),
      session(3, { title: null, usd: 20.6, calls: 176 }),
    ],
    commits: [
      { sha: 'c1548bd9aaaaaaaa', subject: 'feat: saved search table', at: '2026-11-27T11:06:52Z' },
      { sha: 'b619c2b8bbbbbbbb', subject: 'fix: sort saved searches by last use', at: '2026-12-01T10:17:53Z' },
    ],
    standing: { outcome: 'settling', mergedOn: '2026-12-02', daysIn: 9, revertedBy: null },
    survivalDays: 14,
    priceBasis: 'list-price',
    scopeUsd: 120,
    scopeCalls: 1000,
    models: [
      { model: 'claude-opus-4-5', calls: 800, input: 1000, output: 2_000_000, cacheWrite: 3_000_000, cacheRead: 90_000_000, usd: 90 },
      { model: 'claude-haiku-4-5', calls: 16, input: 500, output: 9000, cacheWrite: 0, cacheRead: 40_000, usd: 4.61 },
    ],
    kinds: {
      rows: [
        { kind: 'cacheRead', tokens: 90_040_000, usd: 40 },
        { kind: 'cacheWrite', tokens: 3_000_000, usd: 20 },
        { kind: 'output', tokens: 2_009_000, usd: 34.6 },
        { kind: 'input', tokens: 1500, usd: 0.01 },
      ],
      unsplitUsd: 0,
      totalUsd: 94.61,
    },
    features: [{ key: 'saved-searches', name: 'Saved searches', usd: 94.61, calls: 816 }],
    project: { projectKey: 'repo:fernwood/atlas', projectName: 'atlas' },
    ...over,
  };
}

const none: RailFindings = { items: [], active: 0, fresh: 0 };
const page = (v: PrReceiptVM, tab: PrTab = 'sessions', all = false, findings: RailFindings | null = null) => renderPrPage({ vm: v, tab, all, findings });
const fig = (html: string, k: string) => html.match(new RegExp(`<span class="k">${k}</span><b>([^<]*)</b><em>([^<]*)</em>`))?.slice(1);

describe('the PR page address', () => {
  test('/pr/owner/name/n, narrowed by feature and window when asked', () => {
    assert.equal(prReceiptHref('fernwood/atlas', 412), '/pr/fernwood/atlas/412');
    assert.equal(prReceiptHref('fernwood/atlas', 412, { featureKey: 'saved-searches', days: 14 }), '/pr/fernwood/atlas/412?feature=saved-searches&days=14');
    // Each part is one path segment, whatever it holds.
    assert.equal(prReceiptHref('a b/c#d', 7), '/pr/a%20b/c%23d/7');
    assert.equal(prReceiptHref('own/na/me', 7), '/pr/own/na%2Fme/7');
  });

  test('?tab= picks a sheet it names, else Sessions', () => {
    assert.deepEqual([...PR_TABS], ['sessions', 'commits', 'basis']);
    assert.equal(prTab('basis'), 'basis');
    for (const v of [undefined, '', 'calls', 'Commits', ['basis']]) assert.equal(prTab(v), 'sessions');
  });
});

describe('the masthead and track', () => {
  test('meta, title and deck: what it is and how its figure was made', () => {
    const html = page(vm());
    assert.match(html, /<p class="meta">PR #412 · fernwood\/atlas · merged Dec 2 · <a href="https:\/\/github\.com\/fernwood\/atlas\/pull\/412" target="_blank" rel="noopener">On GitHub<\/a> <span class="est">estimated<\/span><\/p>/);
    assert.match(html, /<h1>Saved searches<\/h1>/);
    assert.match(html, /<p class="deck">What it cost to make: the spend of the 3 sessions that made its commits, up to each commit and its merge\.<\/p>/);
    // A title GitHub never gave is said to be missing, not left blank.
    assert.match(page(vm({ title: null })), /<h1><span class="hv hv-none"[^>]*><span aria-hidden="true">PR #412<\/span><span class="sr-only">Not recorded: GitHub gave no title for this PR, or it was never fetched\.<\/span><\/span><\/h1>/);
    // No GitHub link where the repo isn't GitHub's, or there's no URL.
    assert.doesNotMatch(page(vm({ url: null })), /On GitHub/);
    assert.doesNotMatch(page(vm({ repo: 'local/atlas' })), /On GitHub/);
    assert.match(page(vm({ priceBasis: 'vendor-recorded' })), /<span class="est">estimated from the recorded cost<\/span>/);
  });

  test('narrowed to a feature, the deck says so and links to the whole', () => {
    const html = page(vm({ feature: { key: 'saved-searches', name: 'Saved searches' }, days: 30 }));
    assert.match(html, /Only their spend on <a href="\/feature\/saved-searches\?days=30">Saved searches<\/a> in the last 30 days counts here; <a href="\/pr\/fernwood\/atlas\/412">count all of it<\/a>\./);
  });

  test('the track runs branch, commits, PR, merged, then whether a cost per PR counts it', () => {
    const steps = (v: PrReceiptVM) => prSteps(v).map((s) => `${s.state}:${s.text.value}`);
    assert.deepEqual(steps(vm()), [
      'done:Branch<small>feat/<wbr>saved-searches</small>',
      'done:2 commits',
      'done:PR #412',
      'done:Merged<small>Dec 2</small>',
      'now:Counted<small>after 14 days</small>',
    ]);
    const last = (s: PrReceiptVM['standing']) => steps(vm({ standing: s })).at(-1);
    assert.equal(last({ outcome: 'survived', mergedOn: '2026-11-01', daysIn: 40, revertedBy: null }), 'done:Counted<small>in the cost per PR</small>');
    assert.equal(last({ outcome: 'reverted', mergedOn: '2026-11-01', daysIn: 40, revertedBy: 'abc' }), 'todo:Left out<small>reverted</small>');
    assert.equal(last({ outcome: 'revert', mergedOn: '2026-11-01', daysIn: 40, revertedBy: null }), 'todo:Left out<small>a revert</small>');
    assert.equal(last(null), 'now:Counted<small>after 14 days</small>');
    // Open or closed: no merge, so nothing to count yet.
    assert.deepEqual(steps(vm({ state: 'open', mergedAt: null, commits: [], branch: null })), [
      'done:Branch<small>not on record</small>',
      'todo:No commits<small>in these sessions</small>',
      'now:PR #412<small>open</small>',
      'todo:Not merged',
    ]);
    assert.equal(steps(vm({ state: 'closed', mergedAt: null }))[2], 'done:PR #412<small>closed unmerged</small>');
    assert.match(page(vm()), /<ol class="track" aria-label="How far it got">/);
  });
});

describe('the figures', () => {
  test('cost, sessions, commits, share of their spend, and the standing', () => {
    const html = page(vm());
    assert.deepEqual(fig(html, 'Cost to make'), ['$94.61', 'over 816 calls']);
    assert.deepEqual(fig(html, 'Sessions'), ['3', 'on 3 days']);
    assert.deepEqual(fig(html, 'Commits'), ['2', 'then merged Dec 2']);
    // 94.61 of 120 rounds to 79%.
    assert.deepEqual(fig(html, 'Of their spend'), ['79%', 'of the $120.00 these sessions spent']);
    assert.deepEqual(fig(html, 'Cost per PR'), ['not yet', 'merged 9 days ago; counts at 14 days']);
    const narrowed = page(vm({ feature: { key: 'saved-searches', name: 'Saved searches' }, days: 30 }));
    assert.deepEqual(fig(narrowed, 'Of their spend'), ['79%', 'of the $120.00 these sessions spent on Saved searches in 30 days']);
  });

  test('a share never rounds to 0% or divides by nothing', () => {
    assert.equal(fig(page(vm({ totalUsd: 0.5, scopeUsd: 100 })), 'Of their spend')![0], '&lt;1%');
    assert.equal(fig(page(vm({ totalUsd: 0, scopeUsd: 0 })), 'Of their spend')![0], '—');
  });

  test('commits: what came after them, or that the merge alone cut the spend', () => {
    assert.deepEqual(fig(page(vm({ commits: [] })), 'Commits'), ['0', 'its merge alone cuts the spend']);
    assert.deepEqual(fig(page(vm({ state: 'open', mergedAt: null })), 'Commits'), ['2', 'not merged']);
    assert.deepEqual(fig(page(vm({ mergedAt: null })), 'Commits'), ['2', 'then merged']);
  });

  test('each standing, as a word and its reason', () => {
    const s = (o: PrReceiptVM['standing']) => standing(o, 14);
    assert.deepEqual(s(null), { v: 'not yet', note: 'counts once merged 14 days with no revert' });
    assert.deepEqual(s({ outcome: 'survived', mergedOn: null, daysIn: 40, revertedBy: null }), { v: 'counted', note: 'merged 40 days ago, no revert seen' });
    assert.deepEqual(s({ outcome: 'settling', mergedOn: null, daysIn: 1, revertedBy: null }), { v: 'not yet', note: 'merged 1 day ago; counts at 14 days' });
    assert.deepEqual(s({ outcome: 'settling', mergedOn: null, daysIn: 0, revertedBy: null }), { v: 'not yet', note: 'merged today; counts at 14 days' });
    assert.deepEqual(s({ outcome: 'settling', mergedOn: null, daysIn: null, revertedBy: null }), { v: 'not yet', note: 'merge date unknown; counts at 14 days' });
    assert.deepEqual(s({ outcome: 'reverted', mergedOn: null, daysIn: 40, revertedBy: 'deadbeefcafe' }), { v: 'left out', note: 'reverted after merge (deadbeef)' });
    assert.deepEqual(s({ outcome: 'reverted', mergedOn: null, daysIn: 40, revertedBy: null }), { v: 'left out', note: 'reverted after merge' });
    assert.deepEqual(s({ outcome: 'revert', mergedOn: null, daysIn: 40, revertedBy: null }), { v: 'left out', note: 'it reverts another PR' });
  });
});

describe('the tabs and sheets', () => {
  test('tabs land on #detail, keep the narrowing, and count what they hold', () => {
    const html = page(vm({ feature: { key: 'saved-searches', name: 'Saved searches' }, days: 30 }), 'commits');
    assert.match(html, /<a class="ftab" href="\?feature=saved-searches&amp;days=30&amp;tab=sessions#detail">Sessions <span class="n">3<\/span><\/a>/);
    assert.match(html, /<a class="ftab" href="\?feature=saved-searches&amp;days=30&amp;tab=commits#detail" aria-current="page">Commits <span class="n">2<\/span><\/a>/);
    assert.match(html, /<a class="ftab" href="\?feature=saved-searches&amp;days=30&amp;tab=basis#detail">Basis<\/a>/);
    assert.match(page(vm()), /href="\?tab=basis#detail"/);
  });

  test('sessions: most spent first, each opening its calls toward this PR', () => {
    const html = page(vm({ feature: { key: 'saved-searches', name: 'Saved searches' }, days: 30 }));
    assert.match(html, /<a href="\/session\/s-1">Wire saved searches into the sidebar<\/a><span class="b-sub">Nov 29 · 432 calls<\/span>/);
    assert.match(html, /<a class="receipt-link" href="\/session\/s-1\?feature=saved-searches&amp;pr=fernwood%2Fatlas%23412&amp;days=30"[^>]*>\$48\.55<\/a>/);
    // A session over two days shows both; one with no title says why.
    assert.match(html, /Copilot session<\/span><span class="sr-only">[^<]+<\/span><\/span><\/a><span class="b-sub">Dec 1–Dec 2 · 208 calls/);
    assert.match(html, /Untitled session<\/span><span class="sr-only">Not recorded: Claude Code wrote no title for this session\.<\/span>/);
    assert.match(html, /<th scope="col" class="r">Toward this PR<\/th>/);
  });

  test(`sessions past the first ${PR_SESSION_ROWS} fold into one line, with their sum`, () => {
    const many = vm({ sessions: Array.from({ length: PR_SESSION_ROWS + 3 }, (_, i) => session(i, { usd: 20 - i })) });
    const html = page(many);
    assert.equal(html.match(/<tr><td>/g)?.length, PR_SESSION_ROWS);
    // The three left: 20-10 + 20-11 + 20-12 = 27.
    assert.match(html, /<div class="b-fold"><span>3 more sessions, \$27\.00<\/span><a href="\?tab=sessions&amp;all=1#detail">Show all 13<\/a><\/div>/);
    assert.equal(page(many, 'sessions', true).match(/<tr><td>/g)?.length, PR_SESSION_ROWS + 3);
    assert.doesNotMatch(page(vm()), /b-fold/);
  });

  test('commits: oldest first, then the merge, and how they cut the spend', () => {
    const html = page(vm(), 'commits');
    const subjects = [...html.matchAll(/<span class="cl-subject">([^<]+)<\/span>/g)].map((m) => m[1]);
    assert.deepEqual(subjects, ['feat: saved search table', 'fix: sort saved searches by last use']);
    assert.match(html, /<a class="sha" href="https:\/\/github\.com\/fernwood\/atlas\/commit\/c1548bd9aaaaaaaa"[^>]*>c1548bd9<\/a>/);
    assert.match(html, /<p class="b-note">Merged Dec 2\. Each call counts toward the first of these commits, or the merge, that came after it\.<\/p>/);
    const bare = page(vm({ commits: [] }), 'commits');
    assert.match(bare, /None of these sessions made a commit of this PR, so its merge alone cuts their spend\./);
    assert.doesNotMatch(bare, /cl-list/);
  });

  test('basis: the method, the price, the coverage, the standing, and its calls by model', () => {
    const html = page(vm(), 'basis');
    assert.match(html, /<dt>Method<\/dt><dd>Session-joined: each PR gets the spend of the sessions that made its commits, up to each commit and its merge\.<\/dd>/);
    assert.match(html, /<dt>Price<\/dt><dd>API list prices on the day of use<\/dd>/);
    assert.match(html, /<dt>Coverage<\/dt><dd>816 of these sessions' 1,000 calls, 79% of their \$120\.00\. The rest went to other commits, or came after the last one\.<\/dd>/);
    // When every call led to this PR, there is no rest to explain.
    assert.match(page(vm({ scopeCalls: 816, scopeUsd: 94.61 }), 'basis'), /<dt>Coverage<\/dt><dd>816 of these sessions' 816 calls, 100% of their \$94\.61\.<\/dd>/);
    assert.match(html, /<dt>Cost per PR<\/dt><dd>Not yet counted: merged 9 days ago; counts at 14 days\. A cost per PR counts a PR once it has been merged 14 days with no revert seen\.<\/dd>/);
    const models = [...html.matchAll(/<td class="pr-model">([^<]+)<\/td><td class="r">([^<]+)<\/td>(?:<td class="r b-wide">[^<]+<\/td>){4}<td class="r">([^<]+)<\/td>/g)].map((m) => m.slice(1));
    assert.deepEqual(models, [['claude-opus-4-5', '800', '$90.00'], ['claude-haiku-4-5', '16', '$4.61']]);
    assert.match(page(vm({ priceBasis: null }), 'basis'), /<dt>Price<\/dt><dd>no priced calls<\/dd>/);
  });
});

describe('the rail', () => {
  test('where it went, what it counted toward, and findings only when there are some', () => {
    const html = page(vm());
    assert.match(html, /<h2 class="label" id="kinds-h">Where it went<\/h2><span class="rail-aside">\$94\.61<\/span>/);
    assert.match(html, /<dt>Feature<\/dt><dd><a href="\/feature\/saved-searches">Saved searches<\/a><\/dd>\s*<dt>Project<\/dt><dd><a href="\/project\/repo%3Afernwood%2Fatlas">atlas<\/a><\/dd>/);
    assert.doesNotMatch(html, /Worth a look/);
    assert.doesNotMatch(page(vm(), 'sessions', false, none), /Worth a look/);
  });

  test('several features: the first three with their part, then how many more', () => {
    const f = (i: number) => ({ key: `f${i}`, name: `F${i}`, usd: 10 - i, calls: 1 });
    const html = page(vm({ features: [f(1), f(2), f(3), f(4), { key: '__unattributed', name: 'Unattributed', usd: 1, calls: 1 }] }));
    assert.match(html, /<dt>Features<\/dt><dd><a href="\/feature\/f1">F1<\/a> \(\$9\.00\), <a href="\/feature\/f2">F2<\/a> \(\$8\.00\), <a href="\/feature\/f3">F3<\/a> \(\$7\.00\) and 2 more<\/dd>/);
    // A bucket that isn't a feature has no page to link to; a project that is only a feature, none either.
    assert.match(page(vm({ features: [{ key: '__unattributed', name: 'Unattributed', usd: 1, calls: 1 }], project: { projectKey: 'feature:x', projectName: 'x' } })), /<dt>Feature<\/dt><dd>Unattributed<\/dd>\s*<dt>Price<\/dt>/);
    assert.doesNotMatch(page(vm({ features: [] })), /Counted toward/);
  });
});

test('every class the page draws has a rule in the stylesheet', () => {
  const css = readFileSync(new URL('../src/dashboard/static/dashboard.css', import.meta.url), 'utf8');
  const vms = [
    vm(),
    vm({ title: null, commits: [], state: 'open', mergedAt: null, feature: { key: 'k', name: 'K' }, days: 7 }),
    vm({ sessions: Array.from({ length: 12 }, (_, i) => session(i)) }),
  ];
  const html = vms.flatMap((v) => PR_TABS.map((tab) => page(v, tab))).join('');
  const classes = new Set([...html.matchAll(/class="([^"]+)"/g)].flatMap((m) => m[1]!.split(/\s+/)));
  // States styled as `.parent .state`, and the not-recorded markers' hooks.
  const styledElsewhere = new Set(['done', 'now', 'todo', 'step', 'k', 'hv']);
  const missing = [...classes].filter((c) => !styledElsewhere.has(c) && !new RegExp(`\\.${c.replace(/[-]/g, '\\-')}(?![\\w-])`).test(css));
  assert.deepEqual(missing, []);
});
