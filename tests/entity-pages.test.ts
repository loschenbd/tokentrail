import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type DatabaseType from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { runMigrations } from '../src/db/migrations.js';
import { _setDbForTest } from '../src/db/db.js';
import { _setSettingsDirForTest } from '../src/lib/settings.js';
import { resetConfigCache } from '../src/lib/config.js';
import { seedDemoFindingStates, seedDemoLedger } from '../src/demo/ledger.js';
import { runRollup } from '../src/commands/rollup.js';
import { buildServer } from '../src/dashboard/server.js';
import { branchName, delta, DELTA_FLOOR_DAYS, DELTA_FLOOR_USD, figures, folder, masthead, pickTab, track } from '../src/dashboard/render/entity.js';
import { html } from '../src/dashboard/ui/html.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3') as typeof DatabaseType;

// ── The template ─────────────────────────────────────────────────────────────

describe('the entity template', () => {
  test('a masthead: meta, name, an optional deck, an optional track beside it', () => {
    assert.equal(
      masthead({ meta: html`Feature`, title: html`Offline maps` }).value,
      '<div class="mast ent-mast">\n  <div class="ent-mast-text">\n    <p class="meta">Feature</p>\n    <h1>Offline maps</h1>\n    \n  </div>\n  \n</div>'
    );
    const full = masthead({ meta: html`Feature`, title: html`Offline maps`, deck: html`<p class="deck">Inferred.</p>`, track: track([{ state: 'done', text: html`Branch` }]) }).value;
    assert.match(full, /<h1>Offline maps<\/h1>\n    <p class="deck">Inferred\.<\/p>\n  <\/div>\n  <ol class="track"/);
  });

  test('a track says in words what each step is, for a screen reader', () => {
    const t = track([{ state: 'done', text: html`Branch` }, { state: 'now', text: html`1 PR` }, { state: 'todo', text: html`Not merged` }])!.value;
    assert.equal(t, '<ol class="track" aria-label="What it led to"><li class="step done"><span class="sr-only">Done: </span>Branch</li><li class="step now"><span class="sr-only">Under way: </span>1 PR</li><li class="step todo"><span class="sr-only">Not yet: </span>Not merged</li></ol>');
    assert.equal(track([]), null);
  });

  test('figures: as many columns as figures; a note only when there is one', () => {
    const f = figures('Feature figures', [{ k: 'Cost', v: '$5', note: 'new this period' }, { k: 'Sessions', v: '2', note: null }]).value;
    assert.equal(f, '<section class="figs ent-figs" style="--n:2" aria-label="Feature figures"><div class="fig"><span class="k">Cost</span><b>$5</b><em>new this period</em></div><div class="fig"><span class="k">Sessions</span><b>2</b></div></section>');
  });

  test('a folder: tab links that land on #detail, the open one marked, a count when there is one', () => {
    const f = folder('Feature detail', [
      { href: '?days=7#detail', text: 'What shipped', n: 1200, current: true },
      { href: '?days=7&tab=commits#detail', text: 'Commits', n: null, current: false },
    ], html`Newest first`, html`<p>sheet</p>`).value;
    assert.match(f, /^<section class="ent-folder" id="detail" aria-label="Feature detail">/);
    assert.match(f, /<nav class="ftabs" aria-label="Feature detail: views"><div class="ftabs-strip">/);
    assert.match(f, /<a class="ftab" href="\?days=7#detail" aria-current="page">What shipped <span class="n">1,200<\/span><\/a>/);
    assert.match(f, /<a class="ftab" href="\?days=7&amp;tab=commits#detail">Commits<\/a>/);
    assert.match(f, /<span class="ftabs-note">Newest first<\/span><\/nav>\n  <div class="fsheet"><p>sheet<\/p><\/div>/);
  });

  test('a branch name may wrap after each slash, and is escaped', () => {
    assert.equal(branchName('feat/saved-searches').value, 'feat/<wbr>saved-searches');
    assert.equal(branchName('me/feat/x').value, 'me/<wbr>feat/<wbr>x');
    assert.equal(branchName('main').value, 'main');
    assert.equal(branchName('a/<b>&"').value, 'a/<wbr>&lt;b&gt;&amp;&quot;');
  });

  test('?tab= picks only a tab it names', () => {
    const tabs = ['a', 'b'] as const;
    assert.equal(pickTab('b', tabs, 'a'), 'b');
    for (const v of [undefined, null, '', 'c', 'B', ['b'], 2]) assert.equal(pickTab(v, tabs, 'a'), 'a');
  });
});

describe('the change on the period before', () => {
  const d = (now: number, prior: number, days: number) => delta(now, prior, days, 'last week')?.value ?? null;

  test('a percentage when the period before is big enough to mean something', () => {
    assert.equal(d(150, 100, 5), '<span class="up">up 50%</span> on last week ($100)');
    assert.equal(d(50, 100, 5), '<span class="down">down 50%</span> on last week ($100)');
    assert.equal(d(100.4, 100, 5), 'about the same as last week');
    assert.equal(d(2500, 100, 5), '<span class="up">up 2,400%</span> on last week ($100)');
  });

  test(`under $${DELTA_FLOOR_USD}, or spent on fewer than ${DELTA_FLOOR_DAYS} days, the two figures instead`, () => {
    assert.equal(d(500, DELTA_FLOOR_USD - 1, 7), '$19 last week');
    assert.equal(d(500, DELTA_FLOOR_USD, 7), '<span class="up">up 2,400%</span> on last week ($20)');
    assert.equal(d(500, 200, DELTA_FLOOR_DAYS - 1), '$200 last week');
    assert.equal(d(500, 200, DELTA_FLOOR_DAYS), '<span class="up">up 150%</span> on last week ($200)');
  });

  test('nothing before: new; nothing either side: nothing to say', () => {
    assert.equal(d(30, 0, 0), 'new this period');
    assert.equal(d(0, 0, 0), null);
    assert.equal(d(0, 50, 5), '<span class="down">down 100%</span> on last week ($50)');
  });
});

// ── The pages, served ─────────────────────────────────────────────────────────

describe('GET /project/:key and /feature/:key on the demo ledger', () => {
  let app: FastifyInstance;
  let dir: string;
  const env = process.env.TOKENTRAIL_CONFIG;

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'tt-entity-pages-'));
    _setSettingsDirForTest(dir);
    writeFileSync(join(dir, 'config.json'), '{}');
    process.env.TOKENTRAIL_CONFIG = join(dir, 'config.json');
    resetConfigCache();
    const db = new Database(':memory:');
    runMigrations(db);
    seedDemoLedger(db, { now: new Date() });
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
    const r = await app.inject({ url });
    assert.equal(r.statusCode, 200, url);
    return r.body;
  };
  const current = (page: string) => page.match(/<a class="ftab" href="[^"]*" aria-current="page">([^<]+)/)?.[1]?.trim();

  test('a project: crumbs, its first sheet, and the window kept on every tab', async () => {
    const page = await get('/project/repo%3Afernwood%2Fatlas?days=14');
    assert.match(page, /<nav class="crumbs" aria-label="Breadcrumb"><ol><li><a href="\/spend\?days=14">Spend<\/a><\/li><li aria-current="page">atlas<\/li><\/ol><\/nav>/);
    assert.equal(current(page), 'Features');
    for (const t of ['branches', 'sessions', 'prs']) assert.match(page, new RegExp(`href="\\?days=14&amp;tab=${t}#detail"`));
    assert.equal(current(await get('/project/repo%3Afernwood%2Fatlas?days=14&tab=prs')), 'PRs');
    assert.equal(current(await get('/project/repo%3Afernwood%2Fatlas?days=14&tab=nonsense')), 'Features');
  });

  test("a project's rail keeps to findings on its own features and sessions", async () => {
    const rail = async (key: string) => (await get(`/project/${encodeURIComponent(key)}?days=30`)).match(/<section class="card find-card".*?<\/section>/s)?.[0] ?? '';
    const atlas = await rail('repo:fernwood/atlas');
    const lanterns = await rail('repo:fernwood/lanterns');
    // The demo's costly subagent run was in an atlas session: on atlas, not on lanterns.
    assert.match(atlas, /Worth a look here.*Benchmark every zoom level/s);
    assert.match(lanterns, /Worth a look here/);
    assert.doesNotMatch(lanterns, /Benchmark every zoom level/);
  });

  test('a feature: crumbs through its project, What shipped first, and ?all opens a whole sheet', async () => {
    const page = await get('/feature/offline-maps?days=30');
    assert.match(page, /<ol><li><a href="\/spend">Spend<\/a><\/li><li><a href="\/project\/repo%3Afernwood%2Fatlas\?days=30">atlas<\/a><\/li><li aria-current="page">Offline maps<\/li><\/ol>/);
    assert.equal(current(page), 'What shipped');
    assert.match(page, /<p class="meta">Feature · atlas · last 30 days/);
    assert.equal(current(await get('/feature/offline-maps?days=30&tab=sessions')), 'Sessions');
    assert.equal(current(await get('/feature/offline-maps?days=30&tab=commits&all=1')), 'Commits');
  });

  test('every page is a 404 when there is no such thing', async () => {
    assert.equal((await app.inject({ url: '/project/repo%3Anobody%2Fnothing' })).statusCode, 404);
    assert.equal((await app.inject({ url: '/feature/no-such-feature' })).statusCode, 404);
    assert.equal((await app.inject({ url: '/pr/nobody/nothing/1' })).statusCode, 404);
  });

  test('a PR: crumbs through its project and feature, Sessions first, the narrowing kept on every tab', async () => {
    const page = await get('/pr/fernwood/atlas/412');
    assert.match(page, /<ol><li><a href="\/spend">Spend<\/a><\/li><li><a href="\/project\/repo%3Afernwood%2Fatlas">atlas<\/a><\/li><li><a href="\/feature\/saved-searches">Saved searches<\/a><\/li><li aria-current="page">PR #412<\/li><\/ol>/);
    assert.match(page, /<p class="meta">PR #412 · fernwood\/atlas · merged /);
    assert.equal(current(page), 'Sessions');
    const narrowed = await get('/pr/fernwood/atlas/412?feature=saved-searches&days=14');
    assert.match(narrowed, /<ol><li><a href="\/spend\?days=14">Spend<\/a><\/li><li><a href="\/project\/repo%3Afernwood%2Fatlas\?days=14">atlas<\/a><\/li><li><a href="\/feature\/saved-searches\?days=14">Saved searches<\/a><\/li>/);
    for (const t of ['sessions', 'commits', 'basis']) assert.match(narrowed, new RegExp(`href="\\?feature=saved-searches&amp;days=14&amp;tab=${t}#detail"`));
    assert.equal(current(await get('/pr/fernwood/atlas/412?tab=basis')), 'Basis');
    assert.equal(current(await get('/pr/fernwood/atlas/412?tab=calls')), 'Sessions');
  });

  test("a PR's rail keeps to findings on its own sessions", async () => {
    // The costly subagent run was in an offline-maps session, none of #412's.
    assert.doesNotMatch(await get('/pr/fernwood/atlas/412'), /Benchmark every zoom level/);
  });

  test('the old address moves to the PR page; an open PR has none yet', async () => {
    const old = await app.inject({ url: '/receipt/pr?repo=fernwood%2Fatlas&n=412&feature=saved-searches&days=14' });
    assert.equal(old.statusCode, 302);
    assert.equal(old.headers.location, '/pr/fernwood/atlas/412?feature=saved-searches&days=14');
    const open = await app.inject({ url: '/pr/fernwood/atlas/418' });
    assert.equal(open.statusCode, 404);
    assert.match(open.body, /A PR gets its spend once it merges/);
  });

  test('every PR link on the dashboard opens its page', async () => {
    const pages = ['/', '/project/repo%3Afernwood%2Fatlas?tab=prs', '/project/repo%3Afernwood%2Flanterns?tab=prs', '/feature/saved-searches', '/feature/saved-searches?tab=sessions'];
    const links = new Set<string>();
    for (const p of pages) {
      const body = await get(p);
      assert.doesNotMatch(body, /\/receipt\/pr\?/, p);
      for (const m of body.matchAll(/(?:href|data-receipt)="(\/pr\/[^"]+)"/g)) links.add(m[1]!.replaceAll('&amp;', '&'));
    }
    assert.ok(links.size >= 3, `found ${[...links].join(', ')}`);
    for (const l of links) await get(l);
  });
});
