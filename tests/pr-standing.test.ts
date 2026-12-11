// Cost per PR, stated honestly: which PRs count (survived N days with no
// revert seen), how each PR's figure is cut (session-joined), what it's
// priced at, and how much of the spend the counted PRs hold.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import {
  parseRevert,
  priceBasisOf,
  prStandings,
  type PrForStanding,
  type RevertCommit,
} from '../src/lib/attribution.js';
import { buildReceipts, costPerPr, loadPrStandings } from '../src/dashboard/data/pr-receipts.js';

describe('parseRevert', () => {
  test("git's own revert of a squash-merged PR names the PR and the commit", () => {
    assert.deepEqual(
      parseRevert('Revert "feat: saved searches (#412)"', 'This reverts commit 0a1b2c3d4e5f60718293a4b5c6d7e8f901234567.'),
      { prNumber: 412, sha: '0a1b2c3d4e5f60718293a4b5c6d7e8f901234567', subject: 'feat: saved searches (#412)' }
    );
  });

  test('a revert of a merge commit names the PR from the merge subject', () => {
    const r = parseRevert(
      'Revert "Merge pull request #88 from o/feat/plugin-loader"',
      'This reverts commit 1234567, reversing\nchanges made to 89abcde.'
    );
    assert.equal(r?.prNumber, 88);
    assert.equal(r?.sha, '1234567');
  });

  test("GitHub's revert PR, squash-merged, still names the PR it reverts", () => {
    // Its own "(#13)" is the revert PR, not the PR it reverts.
    assert.equal(parseRevert('Revert "feat: thing (#12)" (#13)')?.prNumber, 12);
    // A merge-committed revert PR's body says "Reverts owner/repo#N".
    assert.equal(parseRevert('Revert "feat: thing"', 'Reverts o/r#12\n\nSome notes')?.prNumber, 12);
  });

  test('a revert with no PR number keeps the reverted subject for matching', () => {
    assert.deepEqual(parseRevert('Revert "docs: notes"'), { prNumber: null, sha: null, subject: 'docs: notes' });
  });

  test('ordinary commits are not reverts', () => {
    assert.equal(parseRevert('feat: revert button for drafts'), null);
    assert.equal(parseRevert('fix: Revert handling in the importer'), null);
    assert.equal(parseRevert('feat: thing (#12)', 'Some body that mentions reverts.'), null);
  });
});

describe('prStandings', () => {
  const today = '2026-06-30';
  const pr = (n: number, mergedAt: string | null, extra: Partial<PrForStanding> = {}): PrForStanding => ({
    key: `o/r#${n}`,
    repo: 'o/r',
    prNumber: n,
    title: `PR ${n}`,
    mergedAt,
    shas: [],
    subjects: [],
    ...extra,
  });
  const at = (date: string) => `${date}T12:00:00`; // local noon
  const opts = { today, survivalDays: 14 };

  test('a PR counts once it has been merged for N calendar days', () => {
    const s = prStandings([pr(1, at('2026-06-16')), pr(2, at('2026-06-17')), pr(3, null)], [], opts);
    assert.equal(s.get('o/r#1')?.outcome, 'survived'); // 14 days
    assert.equal(s.get('o/r#2')?.outcome, 'settling'); // 13 days
    assert.equal(s.get('o/r#2')?.daysIn, 13);
    assert.equal(s.get('o/r#3')?.outcome, 'settling'); // no merge time known yet
  });

  test('a revert found by PR number, by commit, or by subject marks the PR reverted', () => {
    const reverts: RevertCommit[] = [
      { sha: 'r1', subject: 'Revert "feat: one (#1)"', repo: 'o/r' },
      { sha: 'r2', subject: 'Revert "wip"', body: 'This reverts commit abc1234.', repo: 'o/r' },
      { sha: 'r3', subject: 'Revert "feat: three, raw"', repo: 'o/r' },
    ];
    const s = prStandings(
      [
        pr(1, at('2026-05-01')),
        pr(2, at('2026-05-01'), { shas: ['abc1234def5678'] }),
        pr(3, at('2026-05-01'), { subjects: ['feat: three, raw'] }),
        pr(4, at('2026-05-01')),
      ],
      reverts,
      opts
    );
    assert.deepEqual(
      [1, 2, 3, 4].map((n) => [s.get(`o/r#${n}`)?.outcome, s.get(`o/r#${n}`)?.revertedBy]),
      [
        ['reverted', 'r1'],
        ['reverted', 'r2'],
        ['reverted', 'r3'],
        ['survived', null],
      ]
    );
  });

  test('a revert naming a known commit marks that PR only, not others with the same subject', () => {
    const s = prStandings(
      [
        pr(1, at('2026-05-01'), { shas: ['abc1234def'], subjects: ['wip'] }),
        pr(2, at('2026-05-01'), { shas: ['fff0000aaa'], subjects: ['wip'] }),
      ],
      [{ sha: 'r1', subject: 'Revert "wip"', body: 'This reverts commit abc1234def.', repo: 'o/r' }],
      opts
    );
    assert.equal(s.get('o/r#1')?.outcome, 'reverted');
    assert.equal(s.get('o/r#2')?.outcome, 'survived');
  });

  test('a revert in another repo does not touch a PR with the same number', () => {
    const s = prStandings([pr(1, at('2026-05-01'))], [{ sha: 'x', subject: 'Revert "feat: one (#1)"', repo: 'o/other' }], opts);
    assert.equal(s.get('o/r#1')?.outcome, 'survived');
  });

  test('a reverted revert (a reland) puts the PR back', () => {
    const s = prStandings(
      [pr(1, at('2026-05-01'))],
      [
        { sha: 'r1', subject: 'Revert "feat: one (#1)"', repo: 'o/r' },
        { sha: 'r2', subject: 'Revert "Revert "feat: one (#1)""', body: 'This reverts commit r1.', repo: 'o/r' },
      ],
      opts
    );
    assert.equal(s.get('o/r#1')?.outcome, 'survived');
  });

  test('a PR that is itself a revert is a revert, not shipped work', () => {
    const s = prStandings([pr(13, at('2026-05-01'), { title: 'Revert "feat: thing"' })], [], opts);
    assert.equal(s.get('o/r#13')?.outcome, 'revert');
  });
});

describe('priceBasisOf', () => {
  test("Claude Code calls are priced at list price; Copilot's carry its recorded cost", () => {
    assert.equal(priceBasisOf(['jsonl', 'jsonl']), 'list-price');
    assert.equal(priceBasisOf(['copilot']), 'vendor-recorded');
    assert.equal(priceBasisOf(['jsonl', 'copilot']), 'mixed');
    assert.equal(priceBasisOf([]), null);
  });
});

// --- On a ledger ------------------------------------------------------------

const DAY = 86_400_000;
function makeDb() {
  const db = new Database(':memory:');
  runMigrations(db);
  return db;
}
const localNoon = (daysAgo: number) => {
  const d = new Date(Date.now() - daysAgo * DAY);
  d.setHours(12, 0, 0, 0);
  return d;
};

// One session per PR: $usd before its commit, the commit, the merge, then $2
// after the merge. A source column lets a test price one session otherwise.
function seedPr(db: Database.Database, n: number, usd: number, mergedDaysAgo: number, source = 'jsonl') {
  const sid = `s${n}`;
  const start = localNoon(mergedDaysAgo).getTime() - 20 * 60_000;
  const iso = (m: number) => new Date(start + m * 60_000).toISOString();
  db.prepare(`INSERT INTO sessions (session_id, title, first_seen_at, last_seen_at) VALUES (?, 'x', ?, ?)`).run(sid, iso(0), iso(30));
  const ev = db.prepare(
    `INSERT INTO usage_events (id, session_id, timestamp, model, estimated_cost_usd, repo, branch, source) VALUES (?, ?, ?, 'opus', ?, 'o/r', ?, ?)`
  );
  ev.run(`${sid}-a`, sid, iso(1), usd, `feat/${n}`, source);
  ev.run(`${sid}-b`, sid, iso(30), 2, `feat/${n}`, source);
  db.prepare(
    `INSERT INTO session_commits (session_id, commit_sha, subject, authored_at, repo, branch) VALUES (?, ?, ?, ?, 'o/r', ?)`
  ).run(sid, `sha${n}`, `feat: ${n}`, iso(5), `feat/${n}`);
  db.prepare(
    `INSERT INTO session_prs (session_id, repo, pr_number, pr_title, pr_url, pr_state, head_branch, merged_at)
     VALUES (?, 'o/r', ?, ?, '', 'merged', ?, ?)`
  ).run(sid, n, `PR ${n}`, `feat/${n}`, iso(10));
}

describe('costPerPr', () => {
  test('the median of survived PRs, with its method, price basis and coverage', () => {
    const db = makeDb();
    seedPr(db, 1, 10, 30);
    seedPr(db, 2, 30, 20);
    seedPr(db, 3, 20, 16);
    seedPr(db, 4, 500, 3); // settling: not in the median
    seedPr(db, 5, 700, 40); // reverted below
    db.prepare(
      `INSERT INTO session_commits (session_id, commit_sha, subject, authored_at, repo, branch) VALUES ('s4', 'rv', 'Revert "feat: 5"', ?, 'o/r', 'main')`
    ).run(localNoon(2).toISOString());
    const ids = ['s1', 's2', 's3', 's4', 's5'];
    const r = buildReceipts(db, ids);
    const standings = loadPrStandings(db, r.assignment, { survivalDays: 14 });
    assert.deepEqual(
      [1, 2, 3, 4, 5].map((n) => standings.get(`o/r#${n}`)?.outcome),
      ['survived', 'survived', 'survived', 'settling', 'reverted']
    );
    const c = costPerPr(r, standings, { survivalDays: 14 });
    assert.equal(c.medianUsd, 20);
    assert.equal(c.prsCounted, 3);
    assert.equal(c.prsSettling, 1);
    assert.equal(c.prsReverted, 1);
    assert.equal(c.method, 'session-joined');
    assert.equal(c.priceBasis, 'list-price');
    // Survived PRs hold $60 of the sessions' $1,270.
    assert.equal(c.coverage.countedUsd, 60);
    assert.equal(c.coverage.scopeUsd, r.totalUsd);
    assert.equal(c.coverage.share, 60 / r.totalUsd);
  });

  test('no survived PR yet: no figure, and the counts say why', () => {
    const db = makeDb();
    seedPr(db, 1, 10, 2);
    const r = buildReceipts(db, ['s1']);
    const c = costPerPr(r, loadPrStandings(db, r.assignment, { survivalDays: 14 }), { survivalDays: 14 });
    assert.equal(c.medianUsd, null);
    assert.equal(c.prsCounted, 0);
    assert.equal(c.prsSettling, 1);
    assert.equal(c.coverage.countedUsd, 0);
  });

  test("the price basis follows the calls in the PRs' figures", () => {
    const db = makeDb();
    seedPr(db, 1, 10, 30);
    seedPr(db, 2, 20, 30, 'copilot');
    const r = buildReceipts(db, ['s1', 's2']);
    const c = costPerPr(r, loadPrStandings(db, r.assignment, { survivalDays: 14 }), { survivalDays: 14 });
    assert.equal(c.priceBasis, 'mixed');
  });

  test('coverage is against the scope the page shows, when it says so', () => {
    const db = makeDb();
    seedPr(db, 1, 10, 30);
    const r = buildReceipts(db, ['s1']);
    const c = costPerPr(r, loadPrStandings(db, r.assignment, { survivalDays: 14 }), { survivalDays: 14, scopeUsd: 40 });
    assert.equal(c.coverage.share, 10 / 40);
  });

  test('a revert with a reworded subject is found by its body, in any session', () => {
    const db = makeDb();
    seedPr(db, 1, 10, 30);
    seedPr(db, 2, 10, 30);
    db.prepare(`INSERT INTO sessions (session_id, title, first_seen_at, last_seen_at) VALUES ('later', 'x', ?, ?)`).run(
      localNoon(1).toISOString(),
      localNoon(1).toISOString()
    );
    db.prepare(
      `INSERT INTO session_commits (session_id, commit_sha, subject, body, authored_at, repo, branch)
       VALUES ('later', 'b1', 'fix: back out the plugin change', 'This reverts commit a1b2c3d.', ?, 'o/r', 'main'),
              ('later', 'b2', 'chore: drop the old flag', 'Reverts o/r#2', ?, 'o/r', 'main')`
    ).run(localNoon(1).toISOString(), localNoon(1).toISOString());
    // PR 1's commit, by its full sha; the revert names it abbreviated.
    db.prepare(`UPDATE session_commits SET commit_sha = 'a1b2c3d4e5f60718' WHERE commit_sha = 'sha1'`).run();
    const r = buildReceipts(db, ['s1', 's2']);
    const s = loadPrStandings(db, r.assignment, { survivalDays: 14 });
    assert.equal(s.get('o/r#1')?.outcome, 'reverted');
    assert.equal(s.get('o/r#1')?.revertedBy, 'b1');
    assert.equal(s.get('o/r#2')?.outcome, 'reverted');
  });
});
