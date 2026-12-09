import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { runCommitBackfill } from '../src/commands/commits.js';
import { commitBranches, localIdentities, repoCommits, resolveRepo } from '../src/services/git-history.js';

// Fixed, made-up timeline. Commits get exact author/committer dates so the
// activity windows are deterministic.
const at = (hhmm: string) => `2026-06-15T${hhmm}:00.000Z`;

type Repo = { dir: string; git: (args: string[], opts?: { cwd?: string; env?: Record<string, string> }) => string };

function makeRepo(root: string): Repo {
  const dir = join(root, 'proj');
  execFileSync('mkdir', ['-p', dir]);
  const git: Repo['git'] = (args, opts = {}) =>
    execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
      cwd: opts.cwd ?? dir,
      encoding: 'utf8',
      env: { ...process.env, ...opts.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.email', 'me@example.com']);
  git(['config', 'user.name', 'Me']);
  commitAt({ dir, git }, dir, 'base.txt', 'chore: base', at('08:00'));
  return { dir, git };
}

function commitAt(
  repo: Repo,
  cwd: string,
  file: string,
  message: string,
  iso: string,
  env: Record<string, string> = {}
): string {
  writeFileSync(join(cwd, file), `${message}\n${iso}\n`);
  repo.git(['add', file], { cwd });
  repo.git(['commit', '-q', '-m', message], {
    cwd,
    env: { GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso, ...env },
  });
  return repo.git(['rev-parse', 'HEAD'], { cwd });
}

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  runMigrations(db);
  return db;
}

function addSession(db: Database.Database, id: string, projectDir: string, eventTimes: string[]): void {
  const sorted = [...eventTimes].sort();
  db.prepare(
    `INSERT INTO sessions (session_id, project_dir, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?)`
  ).run(id, projectDir, sorted[0], sorted[sorted.length - 1]);
  const ins = db.prepare(
    `INSERT INTO usage_events (id, session_id, timestamp, model, estimated_cost_usd) VALUES (?, ?, ?, 'opus', 1)`
  );
  sorted.forEach((t, i) => ins.run(`${id}-e${i}`, id, t));
}

function addSignal(db: Database.Database, id: string, kind: string, value: string, from: string, to: string): void {
  db.prepare(
    `INSERT INTO session_git_signals (session_id, kind, value, first_at, last_at) VALUES (?, ?, ?, ?, ?)`
  ).run(id, kind, value, from, to);
}

function linked(db: Database.Database, sessionId: string) {
  return db
    .prepare(
      `SELECT commit_sha AS sha, subject, branch, link_source AS via, repo
         FROM session_commits WHERE session_id = ? ORDER BY authored_at`
    )
    .all(sessionId) as Array<{ sha: string; subject: string; branch: string; via: string; repo: string }>;
}

describe('commit linking across worktrees', () => {
  let root: string;
  let repo: Repo;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'tt-commit-link-')));
    repo = makeRepo(root);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  test('a subagent\'s commit in its own worktree is credited to the parent session, with its branch', () => {
    const wt = join(repo.dir, '.claude', 'worktrees', 'agent-1');
    repo.git(['worktree', 'add', '-q', '-b', 'feat/agent-work', wt]);
    const sha = commitAt(repo, wt, 'a.txt', 'feat: agent work', at('10:00'));

    const db = makeDb();
    // The session ran in the main checkout; its subagent's events bracket
    // the commit made in the worktree.
    addSession(db, 'parent', repo.dir, [at('09:50'), at('09:59'), at('10:01')]);
    const summary = runCommitBackfill(db);

    const rows = linked(db, 'parent');
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.sha, sha);
    assert.equal(rows[0]!.branch, 'feat/agent-work');
    assert.equal(rows[0]!.via, 'activity');
    assert.equal(rows[0]!.repo, 'local/proj');
    assert.equal(summary.reposScanned, 1);
  });

  test('a removed worktree still resolves to its repo, and its merged commits still count', () => {
    const wt = join(repo.dir, '.worktrees', 'gone');
    repo.git(['worktree', 'add', '-q', '-b', 'feat/gone', wt]);
    const sha = commitAt(repo, wt, 'g.txt', 'feat: work in a worktree', at('10:00'));
    repo.git(['merge', '-q', '--no-ff', '-m', 'merge feat/gone', 'feat/gone']);
    repo.git(['worktree', 'remove', '--force', wt]);
    repo.git(['branch', '-q', '-D', 'feat/gone']);
    assert.equal(existsSync(wt), false);
    assert.equal(resolveRepo(wt)?.mainRoot, repo.dir);

    const db = makeDb();
    addSession(db, 'in-worktree', wt, [at('09:58'), at('10:02')]);
    runCommitBackfill(db);
    const rows = linked(db, 'in-worktree');
    assert.deepEqual(rows.map((r) => r.sha), [sha]);
  });

  test('a Claude-Session trailer outranks concurrent activity and clears other sessions\' links', () => {
    const msg = 'feat: owned work\n\nClaude-Session: https://claude.ai/code/session_01Owner';
    const sha = commitAt(repo, repo.dir, 'o.txt', msg, at('10:00'));
    const db = makeDb();
    addSession(db, 'owner', repo.dir, [at('09:59'), at('10:01')]);
    addSignal(db, 'owner', 'remote', 'session_01Owner', at('09:00'), at('10:01'));
    addSession(db, 'bystander', repo.dir, [at('09:58'), at('10:02')]);
    // A session an older scan credited with the same commit, not due now.
    addSession(db, 'stale', repo.dir, [at('09:00'), at('11:00')]);
    db.prepare(`INSERT INTO session_commits (session_id, commit_sha, subject) VALUES ('stale', ?, 'feat: owned work')`).run(sha);
    db.prepare(
      `INSERT INTO session_commit_scans (session_id, scanned_at, last_seen_at, signals_key, version)
       VALUES ('stale', 'x', ?, '0:', 2)`
    ).run(at('11:00'));

    runCommitBackfill(db);
    assert.deepEqual(linked(db, 'owner').map((r) => [r.sha, r.via]), [[sha, 'trailer']]);
    assert.deepEqual(linked(db, 'bystander'), []);
    assert.deepEqual(linked(db, 'stale'), []);
  });

  test('concurrent sessions in one repo: the one seen on the commit\'s branch wins', () => {
    repo.git(['checkout', '-q', '-b', 'feat/mine']);
    const sha = commitAt(repo, repo.dir, 'm.txt', 'feat: mine', at('10:00'));
    const db = makeDb();
    addSession(db, 'on-branch', repo.dir, [at('09:59'), at('10:01')]);
    addSignal(db, 'on-branch', 'branch', 'feat/mine', at('09:30'), at('10:01'));
    addSession(db, 'elsewhere', repo.dir, [at('09:59'), at('10:01')]);
    addSignal(db, 'elsewhere', 'branch', 'feat/other', at('09:30'), at('10:01'));
    runCommitBackfill(db);
    assert.deepEqual(linked(db, 'on-branch').map((r) => r.sha), [sha]);
    assert.deepEqual(linked(db, 'elsewhere'), []);
  });

  test('a session that had gone quiet does not claim a commit made during the lull', () => {
    commitAt(repo, repo.dir, 'q.txt', 'feat: made while it sat idle', at('10:00'));
    const db = makeDb();
    // Last event 15 minutes before the commit, next one 20 minutes after:
    // the session spans the commit but was not working when it was made.
    addSession(db, 'quiet', repo.dir, [at('09:30'), at('09:45'), at('10:20')]);
    runCommitBackfill(db);
    assert.deepEqual(linked(db, 'quiet'), []);
  });

  test('stash entries are never linked', () => {
    commitAt(repo, repo.dir, 's.txt', 'feat: real work (#12)', at('10:00'));
    // Two stashes: the newest is reachable from refs/stash (left out of the
    // walk); the older one only from the stash reflog.
    for (const [i, t] of [['1', '10:01'], ['2', '10:02']] as const) {
      writeFileSync(join(repo.dir, 's.txt'), `dirty ${i}\n`);
      writeFileSync(join(repo.dir, `untracked-${i}.txt`), 'new\n');
      repo.git(['stash', 'push', '-q', '-u'], {
        env: { GIT_AUTHOR_DATE: at(t), GIT_COMMITTER_DATE: at(t) },
      });
    }
    const db = makeDb();
    addSession(db, 's', repo.dir, [at('09:59'), at('10:00'), at('10:03')]);
    runCommitBackfill(db);
    assert.deepEqual(linked(db, 's').map((r) => r.subject), ['feat: real work (#12)']);
  });

  test('other authors are skipped; an identity you used to commit with still counts', () => {
    const theirs = commitAt(repo, repo.dir, 't.txt', 'feat: theirs', at('10:00'), {
      GIT_AUTHOR_EMAIL: 'someone-else@example.com',
    });
    // An older identity: made locally, so it is in the reflog.
    const old = commitAt(repo, repo.dir, 'o.txt', 'feat: old me', at('10:01'), {
      GIT_AUTHOR_EMAIL: 'old-me@example.com',
      GIT_COMMITTER_EMAIL: 'old-me@example.com',
    });
    const ids = localIdentities(join(repo.dir, '.git'));
    assert.equal(ids.has('old-me@example.com'), true);
    assert.equal(ids.has('someone-else@example.com'), false);

    const db = makeDb();
    addSession(db, 's', repo.dir, [at('09:59'), at('10:02')]);
    runCommitBackfill(db);
    const shas = linked(db, 's').map((r) => r.sha);
    assert.deepEqual(shas, [old]);
    assert.equal(shas.includes(theirs), false);
  });

  test('a session is scanned again only when it has new activity or signals', () => {
    commitAt(repo, repo.dir, 'a.txt', 'feat: one', at('10:00'));
    const db = makeDb();
    addSession(db, 's', repo.dir, [at('09:59'), at('10:01')]);
    assert.equal(runCommitBackfill(db).sessionsScanned, 1);
    assert.equal(runCommitBackfill(db).sessionsScanned, 0);

    const second = commitAt(repo, repo.dir, 'b.txt', 'feat: two', at('11:00'));
    db.prepare(`INSERT INTO usage_events (id, session_id, timestamp, model) VALUES ('s-late1', 's', ?, 'opus'), ('s-late2', 's', ?, 'opus')`).run(at('10:59'), at('11:01'));
    db.prepare(`UPDATE sessions SET last_seen_at = ? WHERE session_id = 's'`).run(at('11:01'));
    assert.equal(runCommitBackfill(db).sessionsScanned, 1);
    assert.equal(linked(db, 's').at(-1)!.sha, second);

    addSignal(db, 's', 'branch', 'main', at('09:59'), at('11:01'));
    assert.equal(runCommitBackfill(db).sessionsScanned, 1);
    assert.equal(runCommitBackfill(db, { force: true }).sessionsScanned, 1);
  });

  test('a session placed in no repo keeps what an earlier scan found', () => {
    const db = makeDb();
    addSession(db, 'nowhere', join(root, 'not-a-repo'), [at('09:59'), at('10:01')]);
    db.prepare(`INSERT INTO session_commits (session_id, commit_sha, subject) VALUES ('nowhere', 'abc', 'kept')`).run();
    const summary = runCommitBackfill(db);
    assert.equal(summary.sessionsWithoutRepo, 1);
    assert.deepEqual(linked(db, 'nowhere').map((r) => r.subject), ['kept']);
  });

  test('a branch git has since forgotten keeps the name an earlier scan recorded for that commit', () => {
    repo.git(['checkout', '-q', '-b', 'feat/squashed']);
    const sha = commitAt(repo, repo.dir, 'f.txt', 'feat: squashed later', at('10:00'));
    repo.git(['checkout', '-q', 'main']);
    repo.git(['branch', '-q', '-D', 'feat/squashed']); // only the HEAD reflog holds it now
    const db = makeDb();
    addSession(db, 'maker', repo.dir, [at('09:59'), at('10:01')]);
    // An older scan stored it, decorated, under a session that was open nearby.
    addSession(db, 'neighbour', join(root, 'not-a-repo'), [at('09:00'), at('09:10')]);
    db.prepare(
      `INSERT INTO session_commits (session_id, commit_sha, subject, branch) VALUES ('neighbour', ?, 'x', 'origin/feat/squashed, feat/squashed')`
    ).run(sha);
    runCommitBackfill(db);
    assert.deepEqual(linked(db, 'maker').map((r) => [r.sha, r.branch]), [[sha, 'origin/feat/squashed, feat/squashed']]);
  });
});

describe('git-history helpers', () => {
  let root: string;
  let repo: Repo;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'tt-git-history-')));
    repo = makeRepo(root);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  test('worktrees share one repo identity', () => {
    const wt = join(root, 'elsewhere-wt');
    repo.git(['worktree', 'add', '-q', '-b', 'feat/far', wt]);
    assert.equal(resolveRepo(wt)?.commonDir, resolveRepo(repo.dir)?.commonDir);
    assert.equal(resolveRepo(join(root))?.commonDir ?? null, null);
  });

  test('repoCommits keeps reflog-only commits but not rebased copies of reachable ones', () => {
    const common = join(repo.dir, '.git');
    const dropped = commitAt(repo, repo.dir, 'd.txt', 'feat: reset away', at('10:00'));
    repo.git(['reset', '-q', '--hard', 'HEAD~1']);
    const amendedFrom = commitAt(repo, repo.dir, 'e.txt', 'feat: amended', at('10:05'));
    repo.git(['commit', '-q', '--amend', '--no-edit'], {
      env: { GIT_COMMITTER_DATE: at('10:06') },
    });
    const amended = repo.git(['rev-parse', 'HEAD']);
    assert.notEqual(amended, amendedFrom);
    const shas = repoCommits(common, at('09:00'), at('11:00')).map((c) => c.sha);
    assert.equal(shas.includes(dropped), true);
    assert.equal(shas.includes(amended), true);
    assert.equal(shas.includes(amendedFrom), false);
  });

  test('commitBranches names the branch a commit was made on, then the branch that merged it', () => {
    const common = join(repo.dir, '.git');
    repo.git(['checkout', '-q', '-b', 'feat/kept']);
    const onKept = commitAt(repo, repo.dir, 'k.txt', 'feat: kept', at('10:00'));
    repo.git(['checkout', '-q', '-b', 'tmp/sub']);
    const onSub = commitAt(repo, repo.dir, 's.txt', 'feat: sub', at('10:10'));
    repo.git(['checkout', '-q', 'feat/kept']);
    repo.git(['merge', '-q', '--no-ff', '-m', 'merge sub', 'tmp/sub']);
    repo.git(['branch', '-q', '-D', 'tmp/sub']); // its reflog goes with it
    const names = commitBranches(common, [onKept, onSub]);
    assert.equal(names.get(onKept), 'feat/kept');
    assert.equal(names.get(onSub), 'feat/kept');
  });
});
