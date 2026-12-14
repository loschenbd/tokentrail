// The session page: its figures, track, turns and rail (data/session-page.ts),
// how it draws them (render/session-page.ts), and the route's tabs, filters
// and breadcrumb.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type DatabaseType from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { _setDbForTest } from '../src/db/db.js';
import { buildSessionReceipt } from '../src/dashboard/data/receipt.js';
import { buildSessionPage, type SessionPageVM, type SessionTurn } from '../src/dashboard/data/session-page.js';
import {
  duration,
  renderSessionPage,
  SESSION_TABS,
  sessionTab,
  TURN_ROWS,
  trackSteps,
  type SessionPageView,
} from '../src/dashboard/render/session-page.js';
import { buildServer } from '../src/dashboard/server.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3') as typeof DatabaseType;

const S = 1_000;
const MIN = 60_000;
const T0 = Date.parse('2026-12-01T09:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();

type Call = { at: number; usd: number; read: number; write: number; agent?: string; agentType?: string; searches?: number };

let seq = 0;
function seed(db: DatabaseType.Database, id: string, calls: Call[], o: { title?: string; aiTitle?: string | null; branch?: string } = {}) {
  const ins = db.prepare(
    `INSERT INTO usage_events (id, session_id, timestamp, model, input_tokens, output_tokens, cache_write_tokens, cache_read_tokens,
       estimated_cost_usd, source, agent_id, agent_type, repo, branch, web_search_requests)
     VALUES (?, ?, ?, 'claude-opus-5-5', 10, 400, ?, ?, ?, 'jsonl', ?, ?, 'acme/atlas', ?, ?)`
  );
  for (const c of calls) ins.run(`msg_${++seq}`, id, iso(c.at), c.write, c.read, c.usd, c.agent ?? null, c.agentType ?? null, o.branch ?? 'feat/offline-tiles', c.searches ?? 0);
  const times = calls.map((c) => c.at).sort((a, b) => a - b);
  db.prepare(`INSERT INTO sessions (session_id, title, project_dir, first_seen_at, last_seen_at, ai_title) VALUES (?, ?, '/work/atlas', ?, ?, ?)`)
    .run(id, o.title ?? 'Cache tiles', iso(times[0]!), iso(times[times.length - 1]!), o.aiTitle ?? null);
}

const PROMPT = 'Cache map tiles for offline use, pin the viewport, and evict the least recently used tiles past a size cap from settings.';

/** One session in three turns, a subagent in the first and a lapsed cache in the third. */
function makeDb(): DatabaseType.Database {
  const db = new Database(':memory:');
  runMigrations(db);
  seed(db, 's-page', [
    { at: T0, usd: 1.0, read: 0, write: 120_000 },
    { at: T0 + MIN, usd: 0.2, read: 120_000, write: 2_000 },
    { at: T0 + 2 * MIN, usd: 0.05, read: 10_000, write: 1_000, agent: 'ag1', agentType: 'Explore' },
    { at: T0 + 3 * MIN + 5 * S, usd: 0.2, read: 122_000, write: 1_000 },
    { at: T0 + 4 * MIN, usd: 0.2, read: 123_000, write: 1_000 },
    // 36 minutes on: past the 5-minute cache, so the whole prompt is written again.
    { at: T0 + 40 * MIN + 5 * S, usd: 1.5, read: 0, write: 125_000 },
    { at: T0 + 41 * MIN, usd: 0.2, read: 125_000, write: 1_000 },
  ], { aiTitle: 'Offline map tiles' });
  const turn = db.prepare(`INSERT INTO session_turns (session_id, prompt_id, at, prompt) VALUES ('s-page', ?, ?, ?)`);
  turn.run('p1', iso(T0 - 2 * S), PROMPT);
  turn.run('p2', iso(T0 + 3 * MIN), 'Run the tests');
  turn.run('p3', iso(T0 + 40 * MIN), 'Back now: carry on');
  turn.run('p4', iso(T0 + 42 * MIN), '/model'); // made no call
  db.prepare(`INSERT INTO agents (agent_id, session_id, agent_type, description) VALUES ('ag1', 's-page', 'Explore', 'Find the tile code')`).run();
  const commit = db.prepare(`INSERT INTO session_commits (session_id, commit_sha, subject, authored_at, branch, repo) VALUES ('s-page', ?, ?, ?, 'feat/offline-tiles', 'acme/atlas')`);
  commit.run('a'.repeat(40), 'feat: tile cache', iso(T0 + 5 * MIN));
  commit.run('b'.repeat(40), 'fix: evict oldest', iso(T0 + 42 * MIN));
  db.prepare(`INSERT INTO session_prs (session_id, repo, pr_number, pr_title, pr_url, pr_state, head_branch) VALUES ('s-page', 'acme/atlas', 12, 'Offline tiles', 'https://github.com/acme/atlas/pull/12', 'open', 'feat/offline-tiles')`).run();
  // Five cheaper sessions the same week, so a rank can be said.
  for (let i = 0; i < 5; i++) seed(db, `s-other-${i}`, [{ at: T0 - (i + 1) * 3_600_000, usd: 0.5, read: 1_000, write: 1_000 }], { title: `Other ${i}` });
  // A session whose prompts aren't on record.
  seed(db, 's-bare', [{ at: T0 + 2 * 3_600_000, usd: 0.3, read: 1_000, write: 1_000 }], { title: 'No turns here' });
  return db;
}

function pageOf(db: DatabaseType.Database, id = 's-page', now = new Date(T0 + 3_600_000)): SessionPageVM {
  return buildSessionPage(db, buildSessionReceipt(db, id, {})!, { now })!;
}

function view(db: DatabaseType.Database, o: Partial<SessionPageView> = {}): SessionPageView {
  const receipt = buildSessionReceipt(db, 's-page', {})!;
  return { page: pageOf(db), receipt, tab: 'turns', order: 'cost', all: false, trail: '', ...o };
}

describe('session page data', () => {
  const db = makeDb();
  const page = pageOf(db);

  test('figures: cost and rank, active time and pauses, turns and subagents, cache hit, rebuilds', () => {
    const f = page.figures;
    assert.equal(f.usd, 3.35);
    assert.equal(f.calls, 7);
    assert.deepEqual(f.rank, { place: 1, of: 6, when: 'this week' });
    assert.equal(pageOf(db, 's-page', new Date(T0 + 30 * 86_400_000)).figures.rank?.when, 'that week');
    // The prompts count as activity: the span runs from the first prompt.
    assert.equal(f.spanMs, 42 * MIN + 2 * S);
    assert.equal(f.pauses, 1);
    assert.equal(f.activeMs, f.spanMs - (40 * MIN - 4 * MIN));
    assert.equal(f.turns, 3, 'the prompt that made no call is no turn');
    assert.equal(f.agentRuns, 1);
    const reads = 120_000 + 10_000 + 122_000 + 123_000 + 125_000;
    const input = reads + 7 * 10 + 120_000 + 2_000 + 1_000 + 1_000 + 1_000 + 125_000 + 1_000;
    assert.ok(Math.abs(f.cacheHit! - reads / input) < 1e-9);
    // The first call writes the cache by necessity; only the one after the pause counts.
    assert.equal(f.rebuilds, 1);
    assert.equal(f.lapsed, 1);
    assert.ok(f.lapsedUsd > 1 && f.lapsedUsd < 1.5, `the cache-write share of that call: ${f.lapsedUsd}`);
  });

  test('a rank is said only near the top, among enough sessions', () => {
    const few = new Database(':memory:');
    runMigrations(few);
    seed(few, 'only', [{ at: T0, usd: 2, read: 0, write: 1_000 }]);
    assert.equal(pageOf(few, 'only').figures.rank, null);
  });

  test('turns: calls and subagents matched by time, rebuilds marked with the gap before them', () => {
    const t = page.turns!;
    assert.deepEqual(t.map((x) => [x.n, x.calls, x.usd]), [[1, 3, 1.25], [2, 2, 0.4], [3, 2, 1.7]]);
    assert.equal(t[0]!.prompt, PROMPT);
    assert.deepEqual(t[0]!.agents, [{ label: 'Explore subagent', brief: 'Find the tile code', calls: 1, usd: 0.05 }]);
    assert.equal(t[2]!.rebuilds, 1);
    assert.equal(t[2]!.lapsedGapMs, 36 * MIN + 5 * S);
    assert.equal(t[0]!.lapsedGapMs, null);
    // A turn's kinds add up to its cost.
    for (const x of t) assert.ok(Math.abs(Object.values(x.kinds).reduce((a, b) => a + b, 0) - x.usd) < 0.02);
  });

  test('turns on one time line: when each began and ended, the idle before it, the total after it', () => {
    const t = page.turns!;
    // A turn begins at its prompt and ends at its last call.
    assert.deepEqual(t.map((x) => [x.startMs - T0, x.endMs - T0]), [[-2 * S, 2 * MIN], [3 * MIN, 4 * MIN], [40 * MIN, 41 * MIN]]);
    // A minute between turns is no gap; 36 minutes is.
    assert.deepEqual(t.map((x) => x.idleMs), [null, null, 36 * MIN]);
    assert.deepEqual(t.map((x) => x.afterUsd), [1.25, 1.65, 3.35]);
    assert.equal(t[t.length - 1]!.afterUsd, page.figures.usd, 'the running total ends at the cost');
    assert.deepEqual(t.map((x) => x.unsplitUsd), [0, 0, 0]);
  });

  test('a turn’s rebuild: why the cache went, what was written, and what the writes cost', () => {
    const t = page.turns!;
    assert.equal(t[0]!.rebuild, null, 'the first call writes the cache by necessity');
    const r = t[2]!.rebuild!;
    assert.equal(r.cause, 'idle_short');
    assert.equal(r.gapMs, 36 * MIN + 5 * S);
    assert.equal(r.tokens, 125_000);
    assert.ok(Math.abs(r.usd - page.figures.lapsedUsd) < 0.01, 'its writes are the lapsed cost');
  });

  test('commits count toward the turn they were made in; an open PR is no merge', () => {
    assert.deepEqual(page.turns!.map((x) => x.commits), [0, 1, 1]);
    assert.deepEqual(page.merges, []);
    assert.deepEqual(page.runs, [{ from: 0, to: 0, kind: 'Explore', count: 1, calls: 1, usd: 0.05 }]);
    assert.deepEqual(pageOf(db, 's-bare').runs, [], 'no turns, no runs across them');
  });

  test('head, track and what it counted toward', () => {
    assert.equal(page.head.aiTitle, 'Offline map tiles');
    assert.equal(page.head.prompt, PROMPT);
    assert.equal(page.head.projectName, 'atlas');
    assert.deepEqual(
      { branch: page.track?.branch, mainline: page.track?.mainline, commits: page.track?.commits, prs: page.track?.prs.map((p) => [p.number, p.state]), merged: page.track?.mergedInGit },
      { branch: 'feat/offline-tiles', mainline: null, commits: 2, prs: [[12, 'open']], merged: false }
    );
    const c = page.counted!;
    assert.equal(c.calls, 7);
    assert.equal(c.totalCalls, 7);
    assert.equal(c.inferred, true);
    assert.match(c.how, /branch name "feat\/offline-tiles"/);
    assert.equal(c.basis, 'list-price');
    assert.deepEqual(c.others, []);
  });

  test("the track is the branch the most cost ran on, a remote's name folded into its own", () => {
    const s = new Database(':memory:');
    runMigrations(s);
    seed(s, 's-remote', [{ at: T0, usd: 0.8, read: 1_000, write: 1_000 }], { branch: 'feat/other' });
    const ins = s.prepare(
      `INSERT INTO usage_events (id, session_id, timestamp, model, input_tokens, output_tokens, cache_write_tokens, cache_read_tokens,
         estimated_cost_usd, source, repo, branch)
       VALUES (?, 's-remote', ?, 'claude-opus-5-5', 10, 400, 1000, 1000, ?, 'jsonl', 'acme/atlas', ?)`
    );
    ins.run('remote-1', iso(T0 + MIN), 0.6, 'origin/feat/tiles');
    ins.run('remote-2', iso(T0 + 2 * MIN), 0.5, 'feat/tiles');
    // Apart, each half costs less than feat/other; as one branch, more.
    assert.equal(pageOf(s, 's-remote').track?.branch, 'feat/tiles');
  });

  test('where it went: kinds add up to the session', () => {
    const sum = page.kinds.rows.reduce((a, k) => a + k.usd, 0) + page.kinds.unsplitUsd;
    assert.ok(Math.abs(sum - page.kinds.totalUsd) < 0.02);
    assert.deepEqual(page.kinds.rows.map((k) => k.kind), ['cacheRead', 'cacheWrite', 'output', 'input']);
  });

  test('web searches are a kind of their own, counted in searches', () => {
    const s = new Database(':memory:');
    runMigrations(s);
    seed(s, 's-search', [{ at: T0, usd: 0.5, read: 1_000, write: 1_000, searches: 2 }, { at: T0 + MIN, usd: 0.4, read: 2_000, write: 1_000, searches: 1 }]);
    const p = pageOf(s, 's-search');
    const search = p.kinds.rows.find((k) => k.kind === 'webSearch');
    assert.equal(search?.tokens, 3);
    assert.ok(search!.usd > 0);
    assert.match(
      renderSessionPage({ page: p, receipt: buildSessionReceipt(s, 's-search', {})!, tab: 'calls', order: 'cost', all: false, trail: '' }),
      /<span>Web searches<\/span><b>\$[\d.]+<\/b><span class="b-sub">3 searches<\/span>/
    );
  });

  test('a session with no prompts on record has no turns, and opens on its calls', () => {
    const bare = pageOf(db, 's-bare');
    assert.equal(bare.turns, null);
    assert.equal(bare.figures.turns, null);
    assert.equal(sessionTab(undefined, bare, false), 'calls');
    assert.equal(sessionTab('turns', bare, false), 'calls');
    assert.equal(sessionTab('attribution', bare, false), 'attribution');
    assert.equal(sessionTab(undefined, page, false), 'turns');
    assert.equal(sessionTab(undefined, page, true), 'calls', 'a filter opens the calls it filters');
    assert.equal(sessionTab('nonsense', page, false), 'turns');
  });
});

describe('session page render', () => {
  const db = makeDb();

  test('masthead: Claude Code’s title, the prompt as the deck, the track in words', () => {
    const html = renderSessionPage(view(db));
    assert.match(html, /<h1>Offline map tiles<\/h1>/);
    // Local time: in a zone where the 42 minutes straddle midnight, both days are named.
    const day = '[A-Z][a-z]+day \\d+ (November|December)';
    assert.match(html, new RegExp(`<p class="meta">Session in atlas, ${day}, \\d\\d:\\d\\d(–| to ${day}, )\\d\\d:\\d\\d <span class="est">estimated at list prices</span></p>`));
    assert.match(html, /<p class="deck sp-deck">“Cache map tiles for offline use/);
    assert.match(html, /<li class="step done"><span class="sr-only">Done: <\/span>Branch<small>feat\/<wbr>offline-tiles<\/small><\/li>/);
    assert.match(html, /<li class="step done"><span class="sr-only">Done: <\/span>2 commits<\/li>/);
    assert.match(html, /<li class="step now"><span class="sr-only">Under way: <\/span>PR #12<small>open<\/small><\/li>/);
    assert.match(html, /<li class="step todo"><span class="sr-only">Not yet: <\/span>Not merged<\/li>/);
  });

  test('with no title from Claude Code, the prompt is the heading and the rest folds away', () => {
    const v = view(db);
    const long = 'x'.repeat(300);
    const html = renderSessionPage({ ...v, page: { ...v.page, head: { ...v.page.head, aiTitle: null, prompt: long } } });
    assert.match(html, /<h1>x{89}…<\/h1>/);
    assert.doesNotMatch(html, /class="deck/);
    assert.match(html, /<details class="sp-prompt"><summary>Show the full prompt<\/summary><p>x{300}<\/p><\/details>/);
    // A short prompt is the whole heading: nothing to fold.
    const short = renderSessionPage({ ...v, page: { ...v.page, head: { ...v.page.head, aiTitle: null, prompt: 'Fix the redirect' } } });
    assert.match(short, /<h1>Fix the redirect<\/h1>/);
    assert.doesNotMatch(short, /sp-prompt|class="deck/);
  });

  test('figures say rank, pauses, subagents and the cost of a lapsed cache', () => {
    const html = renderSessionPage(view(db));
    assert.match(html, /<span class="k">Cost<\/span><b>\$3\.35<\/b><em>the most expensive this week<\/em>/);
    assert.match(html, /<em>of 42m; 1 pause over 5 min<\/em>/);
    assert.match(html, /<span class="k">Turns<\/span><b>3<\/b><em>plus 1 subagent run<\/em>/);
    assert.match(html, /<span class="k">Rebuilds<\/span><b>1<\/b><em><span class="up">\$1\.\d\d<\/span> rewriting a lapsed cache<\/em>/);
    assert.equal(duration(0), '<1m');
    assert.equal(duration(42 * MIN), '42m');
    assert.equal(duration(3 * 3_600_000 + 28 * MIN), '3h 28m');
    assert.equal(duration(2 * 3_600_000), '2h');
  });

  test('tabs: the open one is current, each keeps the filter, only its sheet is drawn', () => {
    const receipt = buildSessionReceipt(db, 's-page', { featureKey: 'offline-tiles' })!;
    const html = renderSessionPage(view(db, { receipt, tab: 'attribution' }));
    const tabs = html.match(/<a class="ftab"[^>]*>.*?<\/a>/g) ?? [];
    assert.deepEqual(tabs.map((t) => /href="([^"]+)"/.exec(t)![1]), [
      '?feature=offline-tiles&amp;tab=turns#detail',
      '?feature=offline-tiles&amp;tab=calls#detail',
      '?feature=offline-tiles&amp;tab=attribution#detail',
    ]);
    assert.equal(tabs.filter((t) => t.includes('aria-current="page"')).length, 1);
    assert.match(tabs[2]!, /aria-current="page">Attribution</);
    assert.match(html, /How it was attributed/);
    assert.doesNotMatch(html, /class="b-ledger sp-turns"|class="rc-calls-card"/);
  });

  test('the turns sheet: costliest first, each cost opening its calls, subagents beneath', () => {
    const html = renderSessionPage(view(db));
    const order = [...html.matchAll(/<tr id="turn-(\d+)">/g)].map((m) => Number(m[1]));
    assert.deepEqual(order, [3, 1, 2]);
    assert.match(html, /<a href="\/session\/s-page\?tab=calls&amp;turn=3#detail">\$1\.70<\/a>/);
    assert.match(html, /<span class="pill sp-rebuilt">cache rebuilt<\/span> 36 min idle before it · 2 calls/);
    assert.match(html, /<tr class="sp-agent">\s*<td class="sp-tn"><\/td>\s*<td>↳ Explore subagent, “Find the tile code”: 1 call<\/td>/);
    assert.match(html, /<span class="ftabs-note">Most expensive first · <a href="\?tab=turns&amp;order=time#detail">in order<\/a><\/span>/);
    const inOrder = renderSessionPage(view(db, { order: 'time' }));
    assert.deepEqual([...inOrder.matchAll(/<tr id="turn-(\d+)">/g)].map((m) => Number(m[1])), [1, 2, 3]);
  });

  test(`past ${TURN_ROWS} turns the rest fold into a line that opens them all`, () => {
    const v = view(db);
    const one = v.page.turns![1]!;
    const many: SessionTurn[] = Array.from({ length: TURN_ROWS + 2 }, (_, i) => ({ ...one, n: i + 1, usd: TURN_ROWS + 2 - i, agents: [] }));
    const page = { ...v.page, turns: many };
    const folded = renderSessionPage({ ...v, page });
    assert.equal(folded.match(/<tr id="turn-/g)?.length, TURN_ROWS);
    assert.match(folded, /<div class="b-fold"><span>2 more turns, \$3\.00<\/span><a href="\?tab=turns&amp;all=1#detail">Show all 12<\/a><\/div>/);
    const open = renderSessionPage({ ...v, page, all: true });
    assert.equal(open.match(/<tr id="turn-/g)?.length, TURN_ROWS + 2);
    assert.match(open, /<a href="\?tab=turns#detail">Show the first 10<\/a>/);
  });

  test('the rail: where it went in series colours, and what it counted toward', () => {
    const html = renderSessionPage(view(db));
    assert.match(html, /<div class="sp-kbar ct-inset" data-chart role="group" aria-label="Where the cost went: Cache reads \$/);
    // Fresh input here comes to under a cent: listed, but no slice of the bar.
    assert.equal(html.match(/<i data-kind="(cacheRead|cacheWrite|output)" style="--g:/g)?.length, 3);
    assert.doesNotMatch(html, /<i data-kind="input"/);
    assert.match(html, /<li data-kind="input"><i class="sp-sw" aria-hidden="true"><\/i><span>Fresh input<\/span><b>\$0<\/b>/);
    assert.match(html, /<span>Cache writes<\/span><b>\$[\d.]+<\/b><span class="b-sub">\$1\.\d\d of it rewrote a cache that had lapsed<\/span>/);
    assert.match(html, /<h2 class="label" id="counted-h">Counted toward<\/h2><span class="pill idle">inferred<\/span>/);
    assert.match(html, /<dt>Coverage<\/dt><dd>7 of 7 calls<\/dd>/);
    assert.match(html, /<dt>Price<\/dt><dd>API list prices on the day of use<\/dd>/);
  });

  test('every class the page draws has a rule in the stylesheet', () => {
    const css = readFileSync(new URL('../src/dashboard/static/dashboard.css', import.meta.url), 'utf8');
    const html = SESSION_TABS.map((tab) => renderSessionPage(view(db, { tab }))).join('');
    const classes = new Set([...html.matchAll(/class="([^"]+)"/g)].flatMap((m) => m[1]!.split(/\s+/)));
    // States styled as `.parent .state` or `.pill.idle`, and hooks for tests
    // and scripts: the calls list, and the turn chart's box, its focus
    // layers and the notes its script shows.
    const styledElsewhere = new Set([
      'done', 'now', 'todo', 'step', 'idle', 'up', 'k', 'r', 'rc-calls-card',
      'tc-chart', 'tc-wash', 'tc-focus', 'tc-js',
    ]);
    const missing = [...classes].filter((c) => !styledElsewhere.has(c) && !new RegExp(`\\.${c.replace(/[-]/g, '\\-')}(?![\\w-])`).test(css));
    assert.deepEqual(missing, []);
  });

  test('the track: a main line ends at its commits; a merge in git still counts as merged', () => {
    assert.deepEqual(
      trackSteps({ branch: null, mainline: 'main', commits: 1, prs: [], mergedInGit: false }).map((s) => [s.state, s.text.value]),
      [['done', 'Main line<small>main</small>'], ['done', '1 commit']]
    );
    assert.deepEqual(
      trackSteps({ branch: 'feat/a', mainline: null, commits: 0, prs: [], mergedInGit: true }).map((s) => s.state),
      ['done', 'todo', 'todo', 'done']
    );
    const merged = trackSteps({ branch: 'feat/a', mainline: null, commits: 3, prs: [{ repo: 'o/r', number: 4, title: null, state: 'merged', url: null }], mergedInGit: false });
    assert.deepEqual(merged.map((s) => [s.state, s.text.value]).slice(2), [['done', 'PR #4'], ['done', 'Merged']]);
  });
});

describe('GET /session/:id', () => {
  async function withServer(fn: (app: ReturnType<typeof buildServer>, db: DatabaseType.Database) => Promise<void>) {
    const db = makeDb();
    _setDbForTest(db);
    const app = buildServer({ defaultDays: 30, authToken: null, freshen: false });
    try {
      await fn(app, db);
    } finally {
      await app.close();
      _setDbForTest(null);
    }
  }
  const current = (body: string) => /<a class="ftab"[^>]*aria-current="page">(\w+)/.exec(body)?.[1];
  const calls = (body: string) => body.match(/<details class="rc-call">/g)?.length ?? 0;

  test('opens on its turns, under a breadcrumb through its project and feature', async () => {
    await withServer(async (app) => {
      const res = await app.inject({ url: '/session/s-page' });
      assert.equal(res.statusCode, 200);
      assert.equal(current(res.body), 'Turns');
      assert.match(res.body, /<title>Offline map tiles · Receipt · Tokentrail<\/title>/);
      const crumbs = res.body.match(/<nav class="crumbs"[\s\S]*?<\/nav>/)?.[0] ?? '';
      assert.match(crumbs, /<li><a href="\/spend(\?days=\d+)?">Spend<\/a><\/li><li><a href="\/project\/[^"]+">atlas<\/a><\/li><li><a href="\/feature\/[^"]+">[^<]+<\/a><\/li><li aria-current="page">Session<\/li>/);
      const chart = res.body.indexOf('id="turn-chart"');
      assert.ok(chart > 0 && chart < res.body.indexOf('id="detail"'), 'the turn chart sits above the tabs');
      assert.ok(!res.body.includes('id="session-trail"'), 'the calls’ trail waits for the Calls sheet');
    });
  });

  test('the turn chart on every sheet; the calls’ trail, and its script, in the Calls sheet alone', async () => {
    await withServer(async (app) => {
      const script = (body: string, name: string) => new RegExp(`<script[^>]+src="[^"]*/${name}\\.js"`).test(body);
      const turns = (await app.inject({ url: '/session/s-page' })).body;
      assert.ok(script(turns, 'turn-chart') && !script(turns, 'session-trail'));
      assert.match(turns, /<script type="application\/json" id="turn-chart-data">/);
      const callsTab = (await app.inject({ url: '/session/s-page?tab=calls' })).body;
      assert.ok(script(callsTab, 'turn-chart') && script(callsTab, 'session-trail'));
      const sheet = callsTab.slice(callsTab.indexOf('<div class="fsheet">'));
      assert.match(sheet, /^<div class="fsheet"><div class="card st-card">/, 'the trail opens the Calls sheet');
      assert.ok(callsTab.indexOf('id="turn-chart"') < callsTab.indexOf('id="detail"'));
      const attribution = (await app.inject({ url: '/session/s-page?tab=attribution' })).body;
      assert.ok(!attribution.includes('id="session-trail"') && !script(attribution, 'session-trail'));
      // No prompts on record: no turns to chart; the page opens on its calls, trail and all.
      const bare = (await app.inject({ url: '/session/s-bare' })).body;
      assert.equal(current(bare), 'Calls');
      assert.ok(!bare.includes('id="turn-chart"') && !script(bare, 'turn-chart'));
      assert.ok(bare.includes('id="session-trail"') && script(bare, 'session-trail'));
    });
  });

  test('a turn’s cost opens just that turn’s calls', async () => {
    await withServer(async (app) => {
      const res = await app.inject({ url: '/session/s-page?tab=calls&turn=3' });
      assert.equal(current(res.body), 'Calls');
      assert.equal(calls(res.body), 2);
      assert.match(res.body, /Showing the 2 calls in turn 3: <b>\$1\.70<\/b> of this session's \$3\.35/);
      // The figures still speak for the whole session.
      assert.match(res.body, /<span class="k">Cost<\/span><b>\$3\.35<\/b>/);
      // Without ?tab, a filter opens the calls too.
      assert.equal(current((await app.inject({ url: '/session/s-page?turn=1' })).body), 'Calls');
      assert.equal(calls((await app.inject({ url: '/session/s-page?turn=1' })).body), 3);
    });
  });

  test('a tab that isn’t one, or Turns with none on record, falls back to the default', async () => {
    await withServer(async (app) => {
      assert.equal(current((await app.inject({ url: '/session/s-page?tab=nope' })).body), 'Turns');
      const bare = await app.inject({ url: '/session/s-bare?tab=turns' });
      assert.equal(bare.statusCode, 200);
      assert.equal(current(bare.body), 'Calls');
      assert.doesNotMatch(bare.body, />Turns </);
      assert.match(bare.body, /prompts not on record/);
    });
  });

  test('worth a look here: only this session’s findings, without a link back to itself', async () => {
    await withServer(async (app, db) => {
      const add = db.prepare(
        `INSERT INTO anomalies (kind, date, session_id, amount, baseline, multiplier, reason, severity, first_seen_at, last_seen_at)
         VALUES ('cache_rebuild', '2026-12-01', ?, 2, 1, 2, ?, 'medium', ?, ?)`
      );
      const mine = add.run('s-page', 'This session rebuilt its cache after a pause', iso(T0), iso(T0)).lastInsertRowid;
      const theirs = add.run('s-other-0', 'Another session’s finding', iso(T0), iso(T0)).lastInsertRowid;
      const body = (await app.inject({ url: '/session/s-page' })).body;
      assert.match(body, /<h2 class="label" id="find-h">Worth a look here<\/h2>/);
      // Shown by its title, as everywhere findings are listed.
      assert.match(body, new RegExp(`data-anomaly-id="${mine}"[^]*?The cache was re-written instead of read`));
      assert.doesNotMatch(body, new RegExp(`data-anomaly-id="${theirs}"`));
      assert.doesNotMatch(body, /Open the session/);
      // A session with none shows no findings card at all.
      assert.doesNotMatch((await app.inject({ url: '/session/s-bare' })).body, /id="find-h"/);
    });
  });
});
