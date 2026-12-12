import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { projectTab, renderProject, SHEET_ROWS, type ProjectPageView, type ProjectTab } from '../src/dashboard/render/project.js';
import type { ProjectDetailVM } from '../src/dashboard/data/project.js';
import type { BranchGraphVM } from '../src/dashboard/data/branches.js';
import type { RailFinding } from '../src/dashboard/data/today-rail.js';
import { parseCross } from '../src/dashboard/ui/chart-tip.js';

// A fictional project throughout: nothing here is anyone's real spend.
function baseVm(over: Partial<ProjectDetailVM> = {}): ProjectDetailVM {
  const dailySeries = Array.from({ length: 30 }, (_, i) => {
    const d = new Date('2026-06-01T00:00:00Z');
    d.setUTCDate(d.getUTCDate() + i);
    return { date: d.toISOString().slice(0, 10), total: i % 3 === 0 ? 30 : 0, commits: 0, prs: 0 };
  });
  return {
    projectKey: 'repo:fernwood/atlas',
    projectName: 'atlas',
    color: '#4a7fb5',
    totalUsd: 1000,
    priorUsd: 400,
    priorActiveDays: 12,
    deltaPct: 150,
    sessionCount: 17,
    featureCount: 2,
    avgUsdPerDay: 33,
    weekStats: { thisWeekUsd: 210, lastWeekUsd: 150, priorWeekUsd: 45, thisVsLastPct: 40, lastVsPriorPct: 233, lastWeekDays: 4, priorWeekDays: 1 },
    peakDay: { date: '2026-06-16', totalUsd: 212, featureKey: 'offline-maps', featureName: 'Offline maps' },
    dailySeries,
    features: [
      { featureKey: 'offline-maps', featureName: 'Offline maps', totalUsd: 765, sessionCount: 5, lastActive: '2026-06-27', status: 'opened', daily: [] },
      { featureKey: 'saved-searches', featureName: 'Saved searches', totalUsd: 235, sessionCount: 3, lastActive: '2026-06-21', status: 'closed', daily: [] },
    ],
    sessions: [
      { sessionId: 'aaaa1111-0000', title: 'Cache map tiles for offline use', date: '2026-06-20', cost: 120, copilot: false },
      { sessionId: 'bbbb2222-0000', title: null, date: '2026-06-22', cost: 40, copilot: false },
      { sessionId: 'cccc3333-0000', title: null, date: '2026-06-23', cost: 2, copilot: true },
    ],
    commits: [
      { kind: 'pr', at: '2026-06-21T10:00:00Z', pr: { repo: 'fernwood/atlas', prNumber: 412, title: 'Saved searches', url: 'https://github.com/fernwood/atlas/pull/412' }, sha: 'f00dfeed1234', commits: 4 },
      { kind: 'commit', at: '2026-06-20T10:00:00Z', sha: 'deadbeef5678', subject: 'Cache tiles by zoom level', repo: 'fernwood/atlas' },
    ],
    prs: [
      { repo: 'fernwood/atlas', prNumber: 420, title: 'Offline maps', url: 'https://github.com/fernwood/atlas/pull/420', state: 'open', mergedAt: null, usd: null },
      { repo: 'fernwood/atlas', prNumber: 412, title: 'Saved searches', url: 'https://github.com/fernwood/atlas/pull/412', state: 'merged', mergedAt: '2026-06-21T10:00:00Z', usd: 88 },
    ],
    anomalies: [],
    unattributed: null,
    branchGraph: null,
    ...over,
  };
}

const NO_FINDINGS = { items: [], active: 0, fresh: 0 };

function page(over: Partial<ProjectDetailVM> = {}, view: Partial<Omit<ProjectPageView, 'vm'>> = {}): string {
  return renderProject({ vm: baseVm(over), tab: 'features', all: false, findings: NO_FINDINGS, ...view });
}

const finding = (over: Partial<RailFinding> = {}): RailFinding => ({
  id: 1,
  kind: 'spike_day',
  title: 'atlas spent more than usual on Jun 16',
  detail: '',
  extraUsd: null,
  multiplier: 4,
  fix: null,
  href: '/project/repo%3Afernwood%2Fatlas',
  sessions: 1,
  fresh: true,
  ...over,
});

const branchGraph: BranchGraphVM = {
  trunk: 'main',
  windowStart: '2026-06-01',
  windowEnd: '2026-06-30',
  days: 30,
  totalBranches: 3,
  totalUsd: 30,
  branches: [
    { branch: 'feat/onboarding-tour', firstEventAt: '2026-06-01', lastEventAt: '2026-06-09', mergedAt: '2026-06-09', status: 'merged', totalUsd: 6, sessionCount: 1, prNumber: null, prUrl: null, featureKey: null },
    { branch: 'feat/billing-export', firstEventAt: '2026-06-01', lastEventAt: '2026-06-05', mergedAt: null, status: 'stale', totalUsd: 2, sessionCount: 1, prNumber: null, prUrl: null, featureKey: null },
    { branch: 'feat/offline-maps', firstEventAt: '2026-06-01', lastEventAt: '2026-06-29', mergedAt: null, status: 'open', totalUsd: 22, sessionCount: 3, prNumber: null, prUrl: null, featureKey: 'offline-maps' },
  ],
};

describe('project page: masthead, figures and daily cost', () => {
  test('the template: masthead, figures, daily cost, then the folder beside the rail', () => {
    const html = page();
    assert.match(html, /^<div class="ent-page project-page" data-project-key="repo:fernwood\/atlas" data-project-color="#4a7fb5">/);
    assert.match(html, /<p class="meta">Project · fernwood\/atlas · last 30 days <span class="est">estimated<\/span><\/p>/);
    assert.match(html, /<h1>atlas<\/h1>/);
    const order = ['class="mast ent-mast"', 'class="figs ent-figs"', 'class="card vel-card"', 'class="layout"', 'class="ent-folder" id="detail"', 'class="side-col"'];
    const at = order.map((s) => html.indexOf(s));
    assert.ok(at.every((p, i) => p >= 0 && (i === 0 || p > at[i - 1]!)), `order: ${at.join(',')}`);
  });

  test('where it lives: a repo by name, a local repo, work outside a repo', () => {
    assert.match(page({ projectKey: 'local:field-notes' }), /Project · a local repo ·/);
    assert.match(page({ projectKey: 'feature:x' }), /Project · work outside a repo ·/);
  });

  test('the deck names where most of it went; one feature needs no deck', () => {
    assert.match(page(), /<p class="deck">The most went to <a href="\/feature\/offline-maps\?days=30">Offline maps<\/a>: \$765, 77% of it\.<\/p>/);
    assert.doesNotMatch(page({ features: baseVm().features.slice(0, 1) }), /class="deck"/);
  });

  test('figures: cost opens its receipt; each figure says what it counts', () => {
    const html = page();
    assert.match(html, /<span class="k">Cost<\/span><b><a class="receipt-link" href="\/receipt\/project\/repo%3Afernwood%2Fatlas\?days=30"[^>]*>\$1,000<\/a><\/b><em><span class="up">up 150%<\/span> on the 30 days before \(\$400\)<\/em>/);
    assert.match(html, /<span class="k">Per day<\/span><b>\$33<\/b><em>the most was \$212, on Jun 16<\/em>/);
    assert.match(html, /<span class="k">Features<\/span><b>2<\/b><em>1 shipped, 1 open<\/em>/);
    assert.match(html, /<span class="k">Sessions<\/span><b>17<\/b><em>1 PR merged, 1 open<\/em>/);
    assert.match(page({ prs: [] }), /<span class="k">Sessions<\/span><b>17<\/b><em>no PRs linked<\/em>/);
  });

  test('the change on the period before holds back a percentage off a few dollars or days', () => {
    const note = (over: Partial<ProjectDetailVM>) => page(over).match(/<span class="k">Cost<\/span>.*?<em>(.*?)<\/em>/s)?.[1];
    assert.equal(note({ priorUsd: 0 }), 'new this period');
    assert.equal(note({ priorUsd: 15 }), '$15 the 30 days before');
    assert.equal(note({ priorActiveDays: 2 }), '$400 the 30 days before');
    assert.equal(note({ totalUsd: 400 }), 'about the same as the 30 days before');
  });

  test('daily cost: the chart, and each week against the one before it', () => {
    const html = page();
    assert.match(html, /<h2 class="label" id="vel-h">Daily cost<\/h2><span class="rail-aside">last 30 days<\/span>/);
    assert.match(html, /<div class="vel" data-chart role="group" aria-label="Daily cost, last 30 days/);
    assert.equal((html.match(/<g class="vel-day" data-tip=/g) ?? []).length, 10, 'a tip a day with spend');
    assert.match(html, /<div class="vel-week"><dt>This week<\/dt><dd><b>\$210<\/b> <span class="vel-delta"><span class="up">up 40%<\/span> on last week \(\$150\)<\/span><\/dd><\/div>/);
    // The week before last spent $45, but on one day: two figures, no percentage.
    assert.match(html, /<div class="vel-week"><dt>Last week<\/dt><dd><b>\$150<\/b> <span class="vel-delta">\$45 the week before<\/span><\/dd><\/div>/);
    assert.doesNotMatch(html, /233%/);
    // …and a week before with few days of spend holds back this week's percentage too.
    const thin = page({ weekStats: { ...baseVm().weekStats, lastWeekDays: 2 } });
    assert.match(thin, /<dt>This week<\/dt><dd><b>\$210<\/b> <span class="vel-delta">\$150 last week<\/span>/);
  });

  test('no spend, no chart', () => {
    assert.doesNotMatch(page({ totalUsd: 0 }), /vel-card/);
  });
});

describe('project page: the folder', () => {
  test('?tab= picks a sheet; anything else is Features', () => {
    for (const t of ['features', 'branches', 'sessions', 'prs'] as const) assert.equal(projectTab(t), t);
    for (const v of [undefined, '', 'commits', 'PRS', ['prs']]) assert.equal(projectTab(v), 'features');
  });

  test('tabs keep the window, land on #detail, and mark the open one', () => {
    const html = page({ branchGraph }, { tab: 'prs' });
    assert.match(html, /<a class="ftab" href="\?days=30#detail">Features <span class="n">2<\/span><\/a>/);
    assert.match(html, /<a class="ftab" href="\?days=30&amp;tab=branches#detail">Branches <span class="n">3<\/span><\/a>/);
    assert.match(html, /<a class="ftab" href="\?days=30&amp;tab=sessions#detail">Sessions <span class="n">3<\/span><\/a>/);
    assert.match(html, /<a class="ftab" href="\?days=30&amp;tab=prs#detail" aria-current="page">PRs <span class="n">2<\/span><\/a>/);
    assert.equal((html.match(/aria-current="page"/g) ?? []).length, 1);
  });

  describe('Features', () => {
    test('a row each: status, name, sessions, last active, cost and share; it opens the feature', () => {
      const html = page();
      assert.match(html, /<a class="pfeat-row" href="\/feature\/offline-maps\?days=30"/);
      assert.match(html, /pfeat-status-opened" title="opened" aria-label="opened">◇/);
      assert.match(html, /pfeat-status-closed" title="closed" aria-label="closed">✓/);
      assert.match(html, /<span class="pfeat-meta">5 sess · last Jun 27<\/span>/);
      assert.match(html, /data-receipt="\/receipt\/feature\/offline-maps\?days=30"/);
      assert.match(html, /\$765<\/b><\/span> · 77%/);
      assert.equal((html.match(/pfeat-fill/g) ?? []).length, 2);
    });

    test('a stale feature has its moon', () => {
      const html = page({ features: [{ ...baseVm().features[0]!, status: 'stale' }] });
      assert.match(html, /pfeat-status-stale" title="stale" aria-label="stale">☾/);
    });

    test('the long tail under $10 folds behind a toggle naming its count and sum', () => {
      const names = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot', 'Golf', 'Hotel'];
      const usd = [262, 149, 129, 80, 42, 4, 3, 1];
      const features = names.map((n, i) => ({ featureKey: n.toLowerCase(), featureName: n, totalUsd: usd[i]!, sessionCount: 1, lastActive: '2026-06-20', status: 'opened' as const, daily: [] }));
      const html = page({ totalUsd: 670, features });
      assert.match(html, /\+ 3 more under \$10 · \$8 total/);
      assert.match(html, /<div class="tail-body" hidden>.*Foxtrot/s);
    });

    test('no features, a sentence instead of rows', () => {
      assert.match(page({ features: [] }), /No features in this window\./);
    });
  });

  describe('Branches', () => {
    test('a row per branch, most spent first; a mapped branch opens its feature', () => {
      const html = page({ branchGraph }, { tab: 'branches' });
      const a = html.indexOf('feat/offline-maps');
      const b = html.indexOf('feat/onboarding-tour');
      const c = html.indexOf('feat/billing-export');
      assert.ok(a > 0 && a < b && b < c, `order ${a} ${b} ${c}`);
      assert.match(html, /<a class="bwork-row bwork-open" href="\/feature\/offline-maps"/);
      assert.match(html, /<div class="bwork-row bwork-merged">.*?bwork-tick/s);
      assert.match(html, /<div class="bwork-row bwork-stale">/);
      assert.match(html, /last Jun 29/);
      assert.match(html, /last Jun 9/);
    });

    test('then the latest commits: a merged PR is one line, its commits counted', () => {
      const html = page({ branchGraph }, { tab: 'branches' });
      assert.match(html, /<h3 class="cl-h">Latest commits<\/h3>/);
      assert.match(html, /<li class="cl-row cl-pr"><a class="sha" href="https:\/\/github\.com\/fernwood\/atlas\/commit\/f00dfeed1234"[^>]*>f00dfeed<\/a><span class="cl-subject"><a href="https:\/\/github\.com\/fernwood\/atlas\/pull\/412"[^>]*>#412<\/a> Saved searches <span class="cl-n">4 commits<\/span><\/span><span class="cl-when">Jun 21<\/span><\/li>/);
      assert.match(html, /<span class="cl-subject">Cache tiles by zoom level<\/span>/);
      assert.match(html, /A merged PR is one line/);
    });

    test('nothing touched: a sentence, and no commit list or note', () => {
      const html = page({ commits: [] }, { tab: 'branches' });
      assert.match(html, /No branches touched atlas in this window\./);
      assert.doesNotMatch(html, /cl-list|A merged PR is one line/);
    });
  });

  describe('Sessions', () => {
    test('most expensive first, each opening its page and its receipt', () => {
      const html = page({}, { tab: 'sessions' });
      assert.match(html, /<a href="\/session\/aaaa1111-0000">Cache map tiles for offline use/);
      assert.match(html, /href="\/session\/aaaa1111-0000"[^>]*>\$120</);
      assert.ok(html.indexOf('aaaa1111') < html.indexOf('bbbb2222'));
      assert.match(html, /Claude Code wrote no title for this session\./);
      assert.match(html, /Copilot sessions come in without a title\./);
      assert.match(html, /these can add up to more than the project&#39;s\.|these can add up to more than the project's\./);
    });

    test('the first ten, then a fold to the rest and back', () => {
      const sessions = Array.from({ length: 13 }, (_, i) => ({ sessionId: `s${String(i).padStart(2, '0')}-0000`, title: `Session ${i}`, date: '2026-06-20', cost: 100 - i, copilot: false }));
      const html = page({ sessions }, { tab: 'sessions' });
      assert.equal((html.match(/<tr><td>/g) ?? []).length, SHEET_ROWS);
      assert.match(html, /<div class="b-fold"><span>3 more sessions, \$267<\/span><a href="\?days=30&amp;tab=sessions&amp;all=1#detail">Show all 13<\/a><\/div>/);
      const all = page({ sessions }, { tab: 'sessions', all: true });
      assert.equal((all.match(/<tr><td>/g) ?? []).length, 13);
      assert.match(all, /<span>All 13 sessions<\/span><a href="\?days=30&amp;tab=sessions#detail">Show the first 10<\/a>/);
    });
  });

  describe('PRs', () => {
    test('open first; a merged PR shows what it cost to make, an open one a dash', () => {
      const html = page({}, { tab: 'prs' });
      assert.ok(html.indexOf('#420') < html.indexOf('#412'));
      assert.match(html, /<span class="pill idle">open<\/span><\/td><td class="r"><span class="muted">—<\/span>/);
      assert.match(html, /<span class="pill">merged<\/span><\/td><td class="r"><a class="receipt-link" href="\/pr\/fernwood\/atlas\/412\?days=30"/);
      assert.match(html, /merged Jun 21/);
      assert.match(html, /A dash means it hasn't merged, or no commit links it to a session\./);
    });

    test('none linked: a sentence', () => {
      assert.match(page({ prs: [] }, { tab: 'prs' }), /No PRs linked to this project&#39;s sessions|No PRs linked to this project's sessions/);
    });
  });
});

describe('project page: the rail', () => {
  test('its findings, titled for this page; none, no card', () => {
    assert.doesNotMatch(page(), /find-card/);
    const html = page({}, { findings: { items: [finding()], active: 1, fresh: 1 } });
    assert.match(html, /Worth a look here/);
    assert.doesNotMatch(html, /href="\/project\/repo%3Afernwood%2Fatlas"/);
  });

  test('spend no feature claims: its total, a grey line, and the command that sorts it', () => {
    assert.doesNotMatch(page(), /wr-unatt/);
    const html = page({ unattributed: { totalUsd: 42, sparkline: [{ date: '2026-06-20', usd: 30 }, { date: '2026-06-21', usd: 12 }], topFeatures: [] } });
    assert.match(html, /<h2 class="label" id="unatt-h">Not on a feature yet<\/h2><span class="rail-aside">\$42<\/span>/);
    assert.match(html, /<button class="unatt-cta" type="button" data-project-cta>Run <code>tokentrail infer-mainline<\/code><\/button>/);
    assert.match(html, /style="stroke:var\(--color-stripe-fg\)"/);
  });

  test('its line is a chart: a crosshair that steps the days, each saying its day and its spend', () => {
    const html = page({ unattributed: { totalUsd: 42, sparkline: [{ date: '2026-06-20', usd: 30 }, { date: '2026-06-21', usd: 0 }, { date: '2026-06-22', usd: 12 }], topFeatures: [] } });
    assert.match(html, /<div class="wr-unatt-spark" data-chart role="group" aria-label="Not on a feature yet, by day"><svg /);
    const m = /<svg [^>]*data-cross="([^"]*)"/.exec(html.slice(html.indexOf('wr-unatt-spark')));
    assert.ok(m, 'the sparkline carries its crosshair');
    const cross = parseCross(m[1]!.replace(/&quot;/g, '"').replace(/&amp;/g, '&'))!;
    assert.deepEqual(cross.pts.map((p) => p[2]), [
      { h: 'Sat, Jun 20', rows: [['$30', 'not on a feature']] },
      { h: 'Sun, Jun 21', rows: [['$0', 'not on a feature']] },
      { h: 'Mon, Jun 22', rows: [['$12', 'not on a feature']] },
    ]);
    const xs = cross.pts.map((p) => p[0]);
    assert.ok(xs.every((x, i) => i === 0 || x > xs[i - 1]!), 'left to right');
  });
});

describe('project page: bars that say it all already', () => {
  test('a feature row names its feature in a title only when the name is shortened', () => {
    const long = 'A feature whose name runs well past forty characters';
    const html = page({ features: [{ ...baseVm().features[0]!, featureName: long }, baseVm().features[1]!] });
    assert.match(html, new RegExp(`<a class="pfeat-row" href="/feature/offline-maps\\?days=30" title="${long}">`));
    assert.match(html, /<a class="pfeat-row" href="\/feature\/saved-searches\?days=30">/);
  });

  test('feature and branch bars carry no tips: the row already says the name, the spend and the share', () => {
    for (const [tab, start] of [['features', 'class="pfeat-list"'], ['branches', 'class="bwork"']] as const) {
      const html = page({ branchGraph }, { tab });
      assert.ok(html.includes(start), tab);
      assert.doesNotMatch(html.slice(html.indexOf(start)), /data-tip=|data-chart/, tab);
    }
  });
});

test('every class the page draws has a rule in the stylesheet', () => {
  const css = readFileSync(new URL('../src/dashboard/static/dashboard.css', import.meta.url), 'utf8');
  const tabs: ProjectTab[] = ['features', 'branches', 'sessions', 'prs'];
  const vms = [
    baseVm({ branchGraph, unattributed: { totalUsd: 42, sparkline: [{ date: '2026-06-20', usd: 30 }], topFeatures: [] } }),
    baseVm({ features: [], prs: [], commits: [], sessions: [] }),
  ];
  const html = vms.flatMap((vm) => tabs.map((tab) => renderProject({ vm, tab, all: false, findings: { items: [finding()], active: 1, fresh: 1 } }))).join('');
  const classes = new Set([...html.matchAll(/class="([^"]+)"/g)].flatMap((m) => m[1]!.split(/\s+/)));
  // States styled as `.parent .state`, and hooks for scripts and the rail card.
  const styledElsewhere = new Set(['up', 'down', 'k', 'r', 'idle', 'project-page', 'find-card', 'tail-toggle-label', 'tail-toggle-caret', 'bwork-open', 'bwork-merged', 'bwork-stale', 'pfeat-status-opened', 'pfeat-status-closed', 'pfeat-status-stale', 'vel-day']);
  const missing = [...classes].filter((c) => !styledElsewhere.has(c) && !new RegExp(`\\.${c.replace(/[-]/g, '\\-')}(?![\\w-])`).test(css));
  assert.deepEqual(missing, []);
});
