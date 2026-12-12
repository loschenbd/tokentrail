import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import type DatabaseType from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { _setDbForTest } from '../src/db/db.js';
import { honestCount, inferred, notFetched, notRecorded, partial } from '../src/dashboard/render/honest.js';
import { shippedKnowledge, sessionGitStates, sessionCommitsUnknown } from '../src/dashboard/data/shipped-state.js';
import { readPrLookup, recordPrLookup } from '../src/lib/enrichment-state.js';
import { featureProvenance } from '../src/dashboard/data/feature-provenance.js';
import { buildFeatureDetail, windowCoveringFeature } from '../src/dashboard/data/feature.js';
import { buildOverview } from '../src/dashboard/data/overview.js';
import { buildProjectDetail } from '../src/dashboard/data/project.js';
import { renderFeature } from '../src/dashboard/render/feature.js';
import { COMMIT_SCAN_VERSION } from '../src/commands/commits.js';
import { backfillPrs } from '../src/commands/prs.js';
import { buildServer } from '../src/dashboard/server.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3') as typeof DatabaseType;

function makeDb(): DatabaseType.Database {
  const db = new Database(':memory:');
  runMigrations(db);
  return db;
}

const isoAgo = (hours: number): string => new Date(Date.now() - hours * 3_600_000).toISOString();

function session(db: DatabaseType.Database, id: string, o: { repo?: string | null; dir?: string; branch?: string; lastSeenH?: number; title?: string | null } = {}) {
  const last = isoAgo(o.lastSeenH ?? 1);
  db.prepare(`INSERT INTO sessions (session_id, title, project_dir, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?)`).run(
    id,
    o.title === undefined ? `Session ${id}` : o.title,
    o.dir ?? '/work/app',
    isoAgo(30),
    last
  );
  db.prepare(
    `INSERT INTO usage_events (id, session_id, timestamp, model, estimated_cost_usd, repo, branch, project_dir)
     VALUES (?, ?, ?, 'claude-opus-5-5', 5, ?, ?, ?)`
  ).run(`ev-${id}`, id, last, o.repo ?? null, o.branch ?? null, o.dir ?? '/work/app');
}

function scanned(db: DatabaseType.Database, id: string, atH = 0.5) {
  const lastSeen = (db.prepare(`SELECT last_seen_at AS l FROM sessions WHERE session_id = ?`).get(id) as { l: string }).l;
  db.prepare(
    `INSERT INTO session_commit_scans (session_id, scanned_at, last_seen_at, signals_key, version) VALUES (?, ?, ?, '', ?)`
  ).run(id, isoAgo(atH), lastSeen, COMMIT_SCAN_VERSION);
}

function commit(db: DatabaseType.Database, sid: string, sha: string, repo: string, hoursAgo = 2) {
  db.prepare(
    `INSERT INTO session_commits (session_id, commit_sha, subject, authored_at, repo, branch) VALUES (?, ?, ?, ?, ?, 'feat/x')`
  ).run(sid, sha, `Change ${sha}`, isoAgo(hoursAgo), repo);
}

describe('honest render helpers', () => {
  test('the four non-values look different, and each says why', () => {
    const none = notRecorded('ran outside a git repo');
    const unfetched = notFetched('no GITHUB_TOKEN');
    const more = partial('2 sessions not scanned');
    const guess = inferred('Feature x', 'Inferred from the branch name');
    assert.match(none, /class="hv hv-none"/);
    assert.match(none, /data-why="Not recorded: ran outside a git repo"/);
    assert.match(unfetched, /class="hv hv-unfetched"/);
    assert.match(unfetched, />not fetched</);
    assert.match(more, /class="hv hv-partial"/);
    assert.match(guess, /class="hv hv-inferred"/);
    assert.match(guess, /data-why="Inferred from the branch name"/);
    for (const html of [none, unfetched, more, guess]) assert.match(html, /tabindex="0"/);
    assert.doesNotMatch(inferred('x', 'y', { inLink: true }), /tabindex/);
  });

  test('a count is a real zero only when nothing is missing', () => {
    assert.equal(honestCount(0, null), '0');
    assert.equal(honestCount(4, null), '4');
    assert.match(honestCount(0, { kind: 'not-fetched', reason: 'r' }), /hv-unfetched/);
    assert.match(honestCount(3, { kind: 'not-fetched', reason: 'r' }), /^3<span class="hv hv-partial"/);
    assert.match(honestCount(0, { kind: 'not-recorded', reason: 'r' }), /hv-none/);
  });

  test('reasons are escaped', () => {
    assert.match(notFetched('<b>"x"</b>'), /data-why="Not fetched: &lt;b&gt;&quot;x&quot;&lt;\/b&gt;"/);
  });
});

describe('shippedKnowledge', () => {
  test('a Copilot session is never scanned for commits, and says so', () => {
    const db = makeDb();
    const ev = db.prepare(`INSERT INTO usage_events (id, session_id, timestamp, model, estimated_cost_usd, repo, source) VALUES (?, ?, ?, 'm', 1, ?, ?)`);
    ev.run('c1', 'c0ffee00-1', isoAgo(2), 'o/r', 'copilot');
    ev.run('h1', 'hook-1', isoAgo(2), null, 'hook');
    const states = sessionGitStates(db, ['c0ffee00-1', 'hook-1']);
    assert.equal(states.get('c0ffee00-1'), 'copilot');
    assert.equal(states.get('hook-1'), 'no-repo');
    const why = sessionCommitsUnknown('copilot')!;
    assert.equal(why.kind, 'not-recorded');
    assert.match(why.reason, /Copilot/);
    assert.doesNotMatch(why.reason, /outside a git repo/);
    const k = shippedKnowledge(db, ['c0ffee00-1'], []);
    assert.equal(k.commits?.kind, 'not-recorded');
    assert.match(k.commits!.reason, /Copilot/);
  });

  test('sessions outside any git repo: commits and PRs are not recorded, not zero', () => {
    const db = makeDb();
    session(db, 's1', { dir: '/work/notes' });
    scanned(db, 's1');
    const k = shippedKnowledge(db, ['s1'], []);
    assert.equal(k.commits?.kind, 'not-recorded');
    assert.equal(k.prs?.kind, 'not-recorded');
    assert.equal(sessionGitStates(db, ['s1']).get('s1'), 'no-repo');
  });

  test('a session in a repo the scan never reached: not fetched', () => {
    const db = makeDb();
    session(db, 's1', { repo: 'me/app', branch: 'feat/x' });
    const k = shippedKnowledge(db, ['s1'], []);
    assert.equal(k.commits?.kind, 'not-fetched');
    assert.match(k.commits!.reason, /1 of 1 session not scanned/);
    assert.equal(k.prs?.kind, 'not-fetched');
    assert.equal(sessionCommitsUnknown(sessionGitStates(db, ['s1']).get('s1'))?.kind, 'not-fetched');
  });

  test('a scan far behind the session counts as not fetched', () => {
    const db = makeDb();
    session(db, 's1', { repo: 'me/app', branch: 'feat/x', lastSeenH: 0 });
    db.prepare(
      `INSERT INTO session_commit_scans (session_id, scanned_at, last_seen_at, signals_key, version) VALUES ('s1', ?, ?, '', ?)`
    ).run(isoAgo(5), isoAgo(5), COMMIT_SCAN_VERSION);
    assert.equal(sessionGitStates(db, ['s1']).get('s1'), 'behind');
  });

  test('scanned with no commits is a real zero', () => {
    const db = makeDb();
    session(db, 's1', { repo: 'me/app', branch: 'feat/x' });
    scanned(db, 's1');
    assert.deepEqual(shippedKnowledge(db, ['s1'], []), { commits: null, prs: null });
  });

  test('PRs: never looked up, no token, newer commits, then known', () => {
    const db = makeDb();
    session(db, 's1', { repo: 'me/app', branch: 'feat/x' });
    scanned(db, 's1');
    commit(db, 's1', 'abc1234', 'me/app', 2);
    const commits = [{ repo: 'me/app', authoredAt: isoAgo(2) }];

    assert.match(shippedKnowledge(db, ['s1'], commits).prs!.reason, /haven't been looked up/);
    recordPrLookup(db, { at: isoAgo(1), token: false });
    assert.match(shippedKnowledge(db, ['s1'], commits).prs!.reason, /No GITHUB_TOKEN/);
    recordPrLookup(db, { at: isoAgo(3), token: true });
    assert.match(shippedKnowledge(db, ['s1'], commits).prs!.reason, /since the last PR lookup/);
    recordPrLookup(db, { at: isoAgo(1), token: true });
    assert.deepEqual(shippedKnowledge(db, ['s1'], commits), { commits: null, prs: null });
  });

  test('a lookup from before the record existed still counts once it found a PR', () => {
    const db = makeDb();
    session(db, 's1', { repo: 'me/app', branch: 'feat/x' });
    scanned(db, 's1');
    commit(db, 's1', 'abc1234', 'me/app', 2);
    const commits = [{ repo: 'me/app', authoredAt: isoAgo(2) }];
    assert.equal(shippedKnowledge(db, ['s1'], commits).prs?.kind, 'not-fetched');
    db.prepare(`INSERT INTO session_prs (session_id, repo, pr_number, pr_state) VALUES ('s1', 'me/app', 3, 'merged')`).run();
    assert.equal(shippedKnowledge(db, ['s1'], commits).prs, null);
  });

  test('commits only in a local repo: PRs not recorded', () => {
    const db = makeDb();
    session(db, 's1', { repo: 'local/app', branch: 'feat/x' });
    scanned(db, 's1');
    const k = shippedKnowledge(db, ['s1'], [{ repo: 'local/app', authoredAt: isoAgo(2) }]);
    assert.equal(k.commits, null);
    assert.equal(k.prs?.kind, 'not-recorded');
  });

  test('the PR backfill records a run without a token, so pages can say so', async () => {
    const db = makeDb();
    _setDbForTest(db);
    const token = process.env.GITHUB_TOKEN;
    delete process.env.GITHUB_TOKEN;
    const log = console.log;
    console.log = () => {};
    try {
      await backfillPrs();
      assert.equal(readPrLookup(db)?.token, false);
    } finally {
      console.log = log;
      if (token !== undefined) process.env.GITHUB_TOKEN = token;
      _setDbForTest(null);
    }
  });
});

describe('featureProvenance', () => {
  test('names from a branch, a folder or a topic are inferred; a session label is not', () => {
    const db = makeDb();
    const since = `date('now', '-29 days', 'localtime')`;
    session(db, 'b', { repo: 'me/app', branch: 'feat/search' });
    session(db, 'f', { dir: '/work/notes' });
    session(db, 'l', { repo: 'me/app', branch: 'main' });
    db.prepare(`UPDATE sessions SET feature_override = 'launch', feature_override_name = 'Launch' WHERE session_id = 'l'`).run();
    session(db, 't', { repo: 'me/app', branch: 'main' });
    db.prepare(`UPDATE usage_events SET inferred_feature_key = 'billing', inferred_feature_name = 'Billing' WHERE session_id = 't'`).run();

    const p = featureProvenance(db, ['search', 'outside:work-notes', 'launch', 'billing'], since);
    assert.equal(p.get('search')?.step, 'branch-prefix');
    assert.equal(p.get('search')?.inferred, true);
    assert.match(p.get('search')!.how, /branch name "feat\/search"/);
    assert.equal(p.get('outside:work-notes')?.step, 'folder');
    assert.equal(p.get('launch')?.step, 'session-label');
    assert.equal(p.get('launch')?.inferred, false);
    assert.equal(p.get('billing')?.step, 'topic');
  });

  test("a work unit named from its PR's title is a fact", () => {
    const db = makeDb();
    session(db, 'w', { repo: 'me/app', branch: 'feat/search' });
    db.prepare(
      `INSERT INTO work_units (id, repo, branch, pr_number, pr_title, feature_key, feature_name, first_seen_at, last_seen_at)
       VALUES ('wu', 'me/app', 'feat/search', 9, 'Faster search', 'faster-search', 'Faster search', ?, ?)`
    ).run(isoAgo(30), isoAgo(1));
    const p = featureProvenance(db, ['faster-search'], `date('now', '-29 days', 'localtime')`).get('faster-search');
    assert.equal(p?.step, 'pr-title');
    assert.equal(p?.inferred, false);
  });
});

function rollup(db: DatabaseType.Database, daysAgo: number, key: string, name: string, cost: number, sessionIds: string, repo: string | null = null) {
  db.prepare(
    `INSERT INTO feature_rollups (id, date, feature_key, feature_name, repo, total_cost_usd, sessions_count, session_ids, branches)
     VALUES (?, date('now', '-${daysAgo} days', 'localtime'), ?, ?, ?, ?, 1, ?, '')`
  ).run(`${daysAgo}::${key}`, key, name, repo, cost, sessionIds);
}

describe('features outside the window', () => {
  test('the smallest window that reaches the last spend', () => {
    const db = makeDb();
    rollup(db, 50, 'old', 'Old', 10, 's1');
    rollup(db, 2, 'new', 'New', 10, 's2');
    rollup(db, 400, 'ancient', 'Ancient', 10, 's3');
    assert.equal(windowCoveringFeature(db, 'old', 30), 90);
    assert.equal(windowCoveringFeature(db, 'old', 90), null);
    assert.equal(windowCoveringFeature(db, 'new', 30), null);
    assert.equal(windowCoveringFeature(db, 'ancient', 30), 401);
    assert.equal(windowCoveringFeature(db, 'missing', 30), null);
  });

  test('the page widens and says why instead of "Not found"', async () => {
    const db = makeDb();
    rollup(db, 50, 'old', 'Old feature', 10, 's1');
    _setDbForTest(db);
    const app = buildServer({ defaultDays: 30, authToken: null });
    try {
      const res = await app.inject({ method: 'GET', url: '/feature/old' });
      assert.equal(res.statusCode, 200);
      assert.match(res.body, /No spend on this feature in the last 30 days, so this shows the last 90\./);
      assert.match(res.body, /<option value="90" selected>/);
      const missing = await app.inject({ method: 'GET', url: '/feature/nope' });
      assert.equal(missing.statusCode, 404);
    } finally {
      await app.close();
      _setDbForTest(null);
    }
  });
});

describe('the feature page draws counts honestly', () => {
  test('PRs not looked up: a pill instead of 0, no cost per PR, "(PR not looked up)"', () => {
    const db = makeDb();
    session(db, 's1', { repo: 'me/app', branch: 'feat/x' });
    scanned(db, 's1');
    commit(db, 's1', 'abc1234', 'me/app');
    rollup(db, 0, 'x', 'Feature x', 5, 's1', 'me/app');
    const vm = buildFeatureDetail(db, { featureKey: 'x', days: 30 })!;
    assert.equal(vm.knowledge.prs?.kind, 'not-fetched');
    const html = renderFeature(vm);
    assert.match(html, /<span class="k">PRs shipped<\/span><b><span class="hv hv-unfetched"[^>]*>not fetched/);
    assert.doesNotMatch(html, /Per PR<\/span>/);
    assert.match(html, /\(PR <span class="hv hv-unfetched"[^>]*>not looked up/);
    // A count that isn't the whole story shows none on its tab, not a 0.
    assert.match(html, /What shipped<\/a>/);

    recordPrLookup(db, { at: isoAgo(0), token: true });
    const known = renderFeature(buildFeatureDetail(db, { featureKey: 'x', days: 30 })!);
    assert.match(known, /<span class="k">PRs shipped<\/span><b>0<\/b>/);
    assert.match(known, /What shipped <span class="n">0<\/span><\/a>/);
    assert.match(known, /\(no PR\)/);
    // $5 over one commit is a whole-dollar rate; under a dollar keeps cents.
    assert.match(known, /<span class="k">Per commit<\/span><b>~\$5<\/b>/);
  });

  test('a rate under a dollar is not drawn as ~$0', () => {
    const db = makeDb();
    session(db, 's1', { repo: 'me/app', branch: 'feat/x' });
    scanned(db, 's1');
    for (let i = 0; i < 20; i++) commit(db, 's1', `c${i}aaaaaa`, 'local/app', 2);
    rollup(db, 0, 'x', 'Feature x', 5, 's1', 'local/app');
    const html = renderFeature(buildFeatureDetail(db, { featureKey: 'x', days: 30 })!);
    assert.match(html, /<span class="k">Per commit<\/span><b>~\$0\.25<\/b>/);
  });

  test('an inferred name is underlined and explained; an untitled session says so', () => {
    const db = makeDb();
    session(db, 's1', { repo: 'me/app', branch: 'feat/x', title: null });
    rollup(db, 0, 'x', 'X', 5, 's1', 'me/app');
    const html = renderFeature(buildFeatureDetail(db, { featureKey: 'x', days: 30 })!, { tab: 'sessions' });
    assert.match(html, /<h1>.*hv-inferred.*<\/h1>/s);
    assert.match(html, /<p class="deck">Inferred from the branch name &quot;feat\/x&quot;/);
    assert.match(html, /data-why="Not recorded: Claude Code wrote no title for this session\."/);
  });
});

describe('Recent commits', () => {
  test('a commit credited to two sessions is listed once', () => {
    const db = makeDb();
    for (const sid of ['s1', 's2']) {
      session(db, sid, { repo: 'me/app', branch: 'feat/x' });
      commit(db, sid, 'abc1234', 'me/app');
    }
    commit(db, 's1', 'def5678', 'me/app', 3);
    rollup(db, 0, 'x', 'X', 5, 's1,s2', 'me/app');
    assert.deepEqual(buildOverview({ db, days: 30 }).recentCommits.map((c) => c.sha), ['abc1234', 'def5678']);
    const project = buildProjectDetail(db, { projectKey: 'repo:me/app', days: 30 })!;
    assert.deepEqual(project.commits.map((c) => c.sha), ['abc1234', 'def5678']);
  });
});
