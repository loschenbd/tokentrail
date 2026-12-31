import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { featureTab, featureTrackSteps, renderFeature, SESSION_ROWS, SHIPPED_BASIS, type FeatureTab } from '../src/dashboard/render/feature.js';
import type { FeatureDetailVM } from '../src/dashboard/data/feature.js';
import type { RailFinding } from '../src/dashboard/data/today-rail.js';

function baseVm(over: Partial<FeatureDetailVM> = {}): FeatureDetailVM {
  return {
    featureKey: 'feat-x',
    featureName: 'Feature X',
    totalUsd: 262,
    status: 'closed',
    deltaPct: null,
    priorUsd: 0,
    priorActiveDays: 0,
    project: { projectKey: 'repo:o/r', projectName: 'r' },
    color: '#3f80d8',
    sessionCount: 1,
    branches: ['feat/x'],
    mergedPrCount: 8,
    openPrCount: 0,
    commitCount: 21,
    commits: [
      { kind: 'release', at: '2026-08-02T11:00:00Z', sha: 'aaaa1111bbbb', version: 'v0.2.0', repo: 'o/r' },
      { kind: 'pr', at: '2026-08-02T10:00:00Z', pr: { repo: 'o/r', prNumber: 71, title: 'Budgets everywhere', url: 'u71' }, sha: 'cccc2222dddd', commits: 3 },
      { kind: 'commit', at: '2026-08-01T09:00:00Z', sha: 'deadbeef1234', subject: 'feat: work', repo: 'o/r' },
    ],
    releaseCount: 8,
    costPerPr: {
      medianUsd: 33,
      prsCounted: 5,
      prsSettling: 2,
      prsReverted: 1,
      prsReverts: 0,
      survivalDays: 14,
      method: 'session-joined',
      methodText: 'each PR gets the spend of the sessions that made its commits, up to each commit and its merge',
      priceBasis: 'list-price',
      priceBasisText: 'API list prices on the day of use',
      coverage: { countedUsd: 165, scopeUsd: 262, share: 165 / 262 },
    },
    costPerCommit: 12,
    activeDays: 2,
    dailySeries: [{ date: '2026-08-01', total: 250, commits: 3, prs: 2 }],
    events: [{ date: '2026-08-01', type: 'pr', label: '#64 thing', url: 'u64' }],
    releases: [
      { version: 'v0.2.0', date: '2026-08-02T10:00:00Z', prs: [{ repo: 'o/r', prNumber: 71, title: 'Budgets everywhere', url: 'u71' }], changeCommitCount: 3 },
      { version: 'v0.1.0', date: '2026-08-01T10:00:00Z', prs: [{ repo: 'o/r', prNumber: 64, title: 'Copilot', url: 'u64' }], changeCommitCount: 0 },
    ],
    receipt: null,
    knowledge: { commits: null, prs: null },
    provenance: null,
    clusters: [],
    sessions: [session(0)],
    ...over,
  };
}

function session(i: number, over: Partial<FeatureDetailVM['sessions'][number]> = {}): FeatureDetailVM['sessions'][number] {
  return {
    sessionId: `${String(i).padStart(4, '0')}bfe4-aaaa`,
    title: `session ${i}`,
    date: '2026-08-01',
    cost: 262 - i,
    commits: [{ sha: 'deadbeef1234', subject: 'feat: work', repo: 'o/r' }],
    prs: [{ repo: 'o/r', prNumber: 71, title: 'Budgets', url: 'u71', state: 'merged' }],
    gitState: 'scanned',
    ...over,
  };
}

const finding = (over: Partial<RailFinding> = {}): RailFinding => ({
  id: 1,
  kind: 'over_baseline',
  title: 'Feature X spent more than usual',
  detail: '',
  extraUsd: null,
  multiplier: 3,
  fix: null,
  href: '/feature/feat-x',
  sessions: 1,
  fresh: true,
  ...over,
});

describe('feature page: masthead and figures', () => {
  test('the template: masthead, figures, folder beside the rail', () => {
    const html = renderFeature(baseVm(), { days: 30 });
    assert.match(html, /^<div class="ent-page">/);
    assert.match(html, /<p class="meta">Feature · r · last 30 days <span class="est">estimated<\/span><\/p>/);
    assert.match(html, /<h1><span class="swatch ent-swatch"[^>]*><\/span>Feature X <span class="fp-status fp-status-closed" title="closed" aria-label="closed">✓<\/span><\/h1>/);
    // Its own colour (its shade of its project's, data/feature.ts), following the theme.
    assert.match(html, /<span class="swatch ent-swatch" style="background:#3f80d8;background:light-dark\(#3f80d8, #[0-9a-f]{6}\)" aria-hidden="true">/);
    assert.match(renderFeature(baseVm({ color: '#4f8ee1' }), { days: 30 }), /<span class="swatch ent-swatch" style="background:var\(--series-1\)"/);
    assert.match(html, /<ol class="track" aria-label="What it led to">/);
    assert.match(html, /<section class="figs ent-figs" style="--n:5" aria-label="Feature figures">/);
    const order = ['class="mast ent-mast"', 'class="figs ent-figs"', 'class="layout"', 'class="ent-folder" id="detail"', 'class="side-col"'];
    const at = order.map((s) => html.indexOf(s));
    assert.ok(at.every((p, i) => p >= 0 && (i === 0 || p > at[i - 1]!)), `order: ${at.join(',')}`);
  });

  test('cost opens its receipt; the figures say how each count was made', () => {
    const html = renderFeature(baseVm(), { days: 30 });
    assert.match(html, /<span class="k">Cost<\/span><b><a class="receipt-link" href="\/receipt\/feature\/feat-x\?days=30"[^>]*>\$262<\/a><\/b>/);
    // A shipped claim never shows without how it was made.
    assert.match(html, new RegExp(`<span class="k">PRs shipped</span><b>8</b><em>${SHIPPED_BASIS.replace("'", '&#39;')}</em>`));
    assert.match(html, /<span class="k">Commits<\/span><b>21<\/b><em>a merged PR counts once; 8 releases<\/em>/);
    assert.match(html, /<span class="k">Per PR<\/span><b>~\$33<\/b><em>median of 5 merged 14\+ days ago<\/em>/);
    assert.match(html, /<span class="k">Session<\/span><b>1<\/b><em>on 2 days<\/em>/);
  });

  test('without a cost per PR the fifth figure is per commit, and without either there are four', () => {
    assert.match(renderFeature(baseVm({ costPerPr: null })), /<span class="k">Per commit<\/span><b>~\$12<\/b>/);
    const four = renderFeature(baseVm({ costPerPr: null, costPerCommit: null }));
    assert.match(four, /style="--n:4"/);
    assert.doesNotMatch(four, /Per (PR|commit)<\/span>/);
  });

  test('the change on the period before: new, two figures under the floor, a percentage over it', () => {
    const note = (over: Partial<FeatureDetailVM>) => renderFeature(baseVm(over), { days: 30 }).match(/<span class="k">Cost<\/span>.*?<em>(.*?)<\/em>/s)?.[1];
    assert.equal(note({ priorUsd: 0 }), 'new this period');
    assert.equal(note({ priorUsd: 12, priorActiveDays: 9 }), '$12 the 30 days before');
    assert.equal(note({ priorUsd: 200, priorActiveDays: 2 }), '$200 the 30 days before');
    assert.equal(note({ priorUsd: 200, priorActiveDays: 3 }), '<span class="up">up 31%</span> on the 30 days before ($200)');
    assert.equal(note({ priorUsd: 500, priorActiveDays: 9 }), '<span class="down">down 48%</span> on the 30 days before ($500)');
    assert.doesNotMatch(renderFeature(baseVm()), /▲|▼|vs prior/);
  });

  test('notes under the name: a widened window, an inferred name', () => {
    const html = renderFeature(baseVm({ provenance: { inferred: true, how: 'Inferred from the branch name "feat/x".' } as FeatureDetailVM['provenance'] }), { days: 90, widenedFrom: 7 });
    assert.match(html, /<p class="deck">No spend on this feature in the last 7 days, so this shows the last 90\.<br>Inferred from the branch name &quot;feat\/x&quot;\.<\/p>/);
    assert.match(html, /<h1>.*hv-inferred.*<\/h1>/s);
  });
});

describe('feature page: the track', () => {
  const steps = (over: Partial<Parameters<typeof featureTrackSteps>[0]>) =>
    featureTrackSteps({ branches: ['feat/x'], commitCount: 3, mergedPrCount: 0, openPrCount: 0, ...over }).map((s) => [s.state, s.text.value]);

  test('merged: every step done, the merge with how a PR comes to count', () => {
    assert.deepEqual(steps({ mergedPrCount: 2, openPrCount: 1 }), [
      ['done', 'Branch<small>feat/<wbr>x</small>'],
      ['done', '3 commits'],
      ['done', '2 PRs<small>1 open</small>'],
      ['done', `Merged<small>${SHIPPED_BASIS.replace("'", '&#39;')}</small>`],
    ]);
  });

  test('an open PR is under way; none is not yet', () => {
    assert.deepEqual(steps({ openPrCount: 1 }).slice(2), [['now', '1 PR<small>open</small>'], ['todo', 'Not merged']]);
    assert.deepEqual(steps({}).slice(2), [['todo', 'No PR yet'], ['todo', 'Not merged']]);
  });

  test('several branches; a main line ends at its commits; nothing at all', () => {
    assert.deepEqual(steps({ branches: ['feat/a', 'feat/b', 'main'] })[0], ['done', '2 branches']);
    assert.deepEqual(steps({ branches: ['main'] }), [['done', 'Main line<small>main</small>'], ['done', '3 commits']]);
    assert.deepEqual(steps({ branches: [], commitCount: 0 }), [['todo', 'No branch'], ['todo', 'No commits'], ['todo', 'No PR yet'], ['todo', 'Not merged']]);
  });
});

describe('feature page: the folder', () => {
  test('?tab= picks a sheet; anything else is What shipped', () => {
    assert.equal(featureTab('sessions'), 'sessions');
    assert.equal(featureTab('commits'), 'commits');
    for (const v of [undefined, '', 'prs', 'SESSIONS', ['sessions']]) assert.equal(featureTab(v), 'shipped');
  });

  test('tabs keep the window, land on #detail, and mark the open one', () => {
    const html = renderFeature(baseVm(), { days: 30, tab: 'commits' });
    assert.match(html, /<a class="ftab" href="\?days=30#detail">What shipped <span class="n">8<\/span><\/a>/);
    assert.match(html, /<a class="ftab" href="\?days=30&amp;tab=sessions#detail">Sessions <span class="n">1<\/span><\/a>/);
    assert.match(html, /<a class="ftab" href="\?days=30&amp;tab=commits#detail" aria-current="page">Commits <span class="n">21<\/span><\/a>/);
    assert.equal((html.match(/aria-current="page"/g) ?? []).length, 1);
  });

  test('What shipped: release groups newest first, each PR merged, with how it came to count', () => {
    const html = renderFeature(baseVm(), { days: 30 });
    const a = html.indexOf('fp-rel-tag">v0.2.0');
    const b = html.indexOf('fp-rel-tag">v0.1.0');
    assert.ok(a !== -1 && a < b);
    assert.match(html, /<span class="ftabs-note">v0\.1\.0 → v0\.2\.0<\/span>/);
    assert.match(html, /fp-badge-merged">merged/);
    assert.match(html, /<p class="b-note">Per PR: median of 5 PRs merged 14\+ days ago with no revert seen · session-joined · API list prices on the day of use · 63% of this feature&#39;s spend<\/p>/);
    assert.match(html, /<p class="b-note">A PR counts here when it's linked by its sessions&#39; commits\.<\/p>/);
  });

  test('Sessions: a row each that opens its commits, PRs and page; the first ten, then a fold', () => {
    const one = renderFeature(baseVm(), { days: 30, tab: 'sessions' });
    assert.match(one, /data-expand-target="session-0-details"/);
    assert.match(one, /deadbeef/);
    assert.match(one, /<a href="\/session\/0000bfe4-aaaa">Open the session<\/a>/);
    assert.match(one, /href="\/session\/0000bfe4-aaaa\?feature=feat-x&amp;days=30"/);
    assert.doesNotMatch(one, /b-fold/);

    const many = baseVm({ sessions: Array.from({ length: 13 }, (_, i) => session(i)) });
    const folded = renderFeature(many, { days: 30, tab: 'sessions' });
    assert.equal((folded.match(/class="fp-ses-row"/g) ?? []).length, SESSION_ROWS);
    assert.match(folded, /<div class="b-fold"><span>3 more sessions, \$753<\/span><a href="\?days=30&amp;tab=sessions&amp;all=1#detail">Show all 13<\/a><\/div>/);
    const all = renderFeature(many, { days: 30, tab: 'sessions', all: true });
    assert.equal((all.match(/class="fp-ses-row"/g) ?? []).length, 13);
    assert.match(all, /<span>All 13 sessions<\/span><a href="\?days=30&amp;tab=sessions#detail">Show the first 10<\/a>/);
  });

  test('an untitled Copilot session says Copilot, not that Claude Code skipped a title', () => {
    const html = renderFeature(baseVm({ sessions: [session(0, { sessionId: '1234abcd-ffff', title: null, tool: 'copilot' })] }), { tab: 'sessions' });
    assert.match(html, /Copilot session/);
    assert.doesNotMatch(html, /Claude Code wrote no title/);
    assert.match(renderFeature(baseVm({ sessions: [session(0, { title: null })] }), { tab: 'sessions' }), /Claude Code wrote no title/);
  });

  test('Commits: a PR is one line with its commits counted; a release is its own line', () => {
    const html = renderFeature(baseVm(), { tab: 'commits' });
    assert.match(html, /<li class="cl-row"><a class="sha" href="https:\/\/github\.com\/o\/r\/commit\/aaaa1111bbbb"[^>]*>aaaa1111<\/a><span class="cl-tag">Release v0\.2\.0<\/span><span class="cl-when">Aug 2<\/span><\/li>/);
    assert.match(html, /<li class="cl-row cl-pr">.*?<span class="cl-subject"><a href="u71"[^>]*>#71<\/a> Budgets everywhere <span class="cl-n">3 commits<\/span><\/span>/);
    assert.match(html, /<span class="cl-subject">feat: work<\/span>/);
    assert.match(html, /A merged PR is one line: its squash on main and the commits on its branch\./);
  });

  test('a count that is not the whole story shows none on its tab', () => {
    const unknown = { kind: 'not-fetched', reason: 'not yet' } as const;
    const html = renderFeature(baseVm({ knowledge: { commits: unknown, prs: unknown } as FeatureDetailVM['knowledge'] }));
    assert.match(html, />What shipped<\/a>/);
    assert.match(html, />Commits<\/a>/);
  });
});

describe('feature page: the rail', () => {
  test('cost and activity hands its payload to the client', () => {
    const html = renderFeature(baseVm());
    assert.match(html, /<div id="feature-activity" data-feature-activity/);
    assert.match(html, /<script type="application\/json" id="feature-activity-data">\{"activeDays":2,/);
  });

  test('cost and activity is drawn on the server: a list of days when there are few, no chart to step through', () => {
    const html = renderFeature(baseVm());
    assert.match(html, /<div id="feature-activity" data-feature-activity style="width:100%"><div class="fp-days">/);
    assert.match(html, /<span class="fp-day-date">Aug 1<\/span>/);
    assert.doesNotMatch(html, /data-chart/);
  });

  test('five active days or more: the chart, a labelled group the keyboard steps through, its PRs opening their pages', () => {
    const days = ['2026-08-01', '2026-08-02', '2026-08-04', '2026-08-05', '2026-08-07'];
    const html = renderFeature(baseVm({
      activeDays: 5,
      dailySeries: days.map((date, i) => ({ date, total: 10 + i, commits: 0, prs: 0 })),
      events: [{ date: '2026-08-07', type: 'pr', label: '#71 Budgets everywhere', url: 'u71', repo: 'o/r', number: 71, usd: 30 }],
    }), { days: 30 });
    assert.match(html, /<div id="feature-activity" data-feature-activity data-chart role="group" aria-label="Daily cost and activity: \$60 over 5 active days; 1 PR merged\." style="width:100%"><svg class="fp-chart" /);
    assert.match(html, /data-tip="[^"]*&quot;href&quot;:&quot;\/pr\/o\/r\/71\?feature=feat-x&amp;days=30&quot;/);
    assert.match(html, /<div class="fp-strip-legend"><span><i class="fp-lg-pr"><\/i> 1 merged PR<\/span><\/div>/);
    assert.match(html, /"featureKey":"feat-x","days":30\}/);
    assert.doesNotMatch(html, /<title>/);
  });

  test('topics: five rows at most, the rest as Other; none, no card', () => {
    const clusters = Array.from({ length: 8 }, (_, i) => ({ name: `topic-${i}`, sessionIds: [], sessionCount: 1, totalUsd: 100 - i * 10 }));
    const html = renderFeature(baseVm({ clusters }));
    assert.equal((html.match(/class="fp-topic-row"/g) ?? []).length, 5);
    assert.match(html, /Other · 4/);
    assert.match(html, /id="topics-h">Topics/);
    assert.doesNotMatch(renderFeature(baseVm({ clusters: [] })), /id="topics-h"/);
  });

  test('its findings, titled for this page, with no link back to it', () => {
    const none = renderFeature(baseVm(), { findings: { items: [], active: 0, fresh: 0 } });
    assert.doesNotMatch(none, /Worth a look/);
    const html = renderFeature(baseVm(), { findings: { items: [finding()], active: 1, fresh: 1 } });
    assert.match(html, /Worth a look here/);
    assert.doesNotMatch(html, /href="\/feature\/feat-x"/);
  });
});

test('every class the page draws has a rule in the stylesheet', () => {
  const css = readFileSync(new URL('../src/dashboard/static/dashboard.css', import.meta.url), 'utf8');
  const unknown = { kind: 'not-fetched', reason: 'x' } as const;
  const vms = [
    baseVm({ clusters: [{ name: 't', sessionIds: [], sessionCount: 1, totalUsd: 5 }], status: 'stale' }),
    baseVm({ releases: [], knowledge: { commits: unknown, prs: unknown } as FeatureDetailVM['knowledge'], status: 'opened' }),
    baseVm({ sessions: Array.from({ length: 12 }, (_, i) => session(i, { title: i === 0 ? null : `s${i}` })) }),
  ];
  const tabs: FeatureTab[] = ['shipped', 'sessions', 'commits'];
  const html = vms.flatMap((vm) => tabs.map((tab) => renderFeature(vm, { days: 30, tab, findings: { items: [finding()], active: 1, fresh: 1 } }))).join('');
  const classes = new Set([...html.matchAll(/class="([^"]+)"/g)].flatMap((m) => m[1]!.split(/\s+/)));
  // States styled as `.parent .state`, and hooks for scripts and the rail card.
  const styledElsewhere = new Set(['done', 'now', 'todo', 'step', 'up', 'down', 'k', 'swatch--striped', 'g', 'hv', 'hv-unfetched', 'hv-unrecorded', 'hv-inferred', 'find-card', 'fp-day']);
  const missing = [...classes].filter((c) => !styledElsewhere.has(c) && !new RegExp(`\\.${c.replace(/[-]/g, '\\-')}(?![\\w-])`).test(css));
  assert.deepEqual(missing, []);
});
