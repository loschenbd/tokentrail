import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { NOT_SHIPPED, sliceSessionSpend } from '../src/lib/attribution.js';
import { assignCommitsToPrs, dedupeCommits, deriveShipped, type CommitInput } from '../src/dashboard/data/feature-shipped.js';
import { buildReceipts } from '../src/dashboard/data/pr-receipts.js';
import { receiptLines } from '../src/commands/prs.js';
import { renderFeature } from '../src/dashboard/render/feature.js';
import { buildFeatureDetail } from '../src/dashboard/data/feature.js';

const T = Date.parse('2026-06-15T10:00:00Z');
const MIN = 60_000;
const iso = (m: number) => new Date(T + m * MIN).toISOString();

describe('sliceSessionSpend', () => {
  test('each event goes to the next boundary; spend after the last one is not shipped', () => {
    const got = sliceSessionSpend(
      [
        { atMs: T, usd: 1 },
        { atMs: T + 5 * MIN, usd: 2 }, // exactly at the first commit: still its spend
        { atMs: T + 6 * MIN, usd: 4 },
        { atMs: T + 30 * MIN, usd: 8 },
      ],
      [
        { atMs: T + 20 * MIN, bucket: 'pr-b' },
        { atMs: T + 5 * MIN, bucket: 'pr-a' },
      ]
    );
    assert.deepEqual(Object.fromEntries(got), { 'pr-a': 3, 'pr-b': 4, [NOT_SHIPPED]: 8 });
  });

  test('a session with no commits shipped nothing, and the buckets add up to the total', () => {
    const events = [1, 2, 3].map((m) => ({ atMs: T + m * MIN, usd: m }));
    assert.deepEqual(Object.fromEntries(sliceSessionSpend(events, [])), { [NOT_SHIPPED]: 6 });
    const sliced = sliceSessionSpend(events, [{ atMs: T + 2 * MIN, bucket: 'x' }]);
    assert.equal([...sliced.values()].reduce((a, b) => a + b, 0), 6);
  });

  test('of two boundaries at the same instant, the first listed takes the spend', () => {
    const got = sliceSessionSpend([{ atMs: T, usd: 5 }], [
      { atMs: T + MIN, bucket: 'first' },
      { atMs: T + MIN, bucket: 'second' },
    ]);
    assert.deepEqual(Object.fromEntries(got), { first: 5 });
  });
});

describe('one list of shipped PRs', () => {
  const c = (sha: string, subject: string, m: number, branch: string | null = null): CommitInput => ({
    sha,
    subject,
    authoredAt: iso(m),
    repo: 'o/r',
    branch,
  });
  const merged = [
    // Merge-committed on GitHub: no "(#N)" commit, only session_prs knows it.
    { repo: 'o/r', prNumber: 7, title: 'Seven', url: 'u7', headBranch: 'feat/seven', mergedAt: iso(30) },
  ];

  test('a merged PR without a squash commit is shipped, and its branch commits count toward it', () => {
    const commits = [
      c('a', 'feat: seven part one', 0, 'feat/seven'),
      c('b', 'feat: seven part two', 10, 'origin/feat/seven, feat/seven'),
      c('c', 'feat: alpha', 15),
      c('d', 'feat: alpha (#5)', 20),
      c('e', 'chore: tidy', 25, 'main'),
      c('f', 'release: v1.2.0', 40),
      c('g', 'index on main: 1234567 feat: alpha (#5)', 41),
    ];
    const a = assignCommitsToPrs(commits, merged);
    assert.equal(a.byCommit.get('a'), 'o/r#7');
    assert.equal(a.byCommit.get('b'), 'o/r#7');
    assert.equal(a.byCommit.get('c'), 'o/r#5'); // raw twin of the squash
    assert.equal(a.byCommit.get('e'), null);
    assert.equal(a.byCommit.get('f'), null);
    assert.equal(a.byCommit.get('g'), null);
    assert.deepEqual([...a.shipped.keys()].sort(), ['o/r#5', 'o/r#7']);

    const d = dedupeCommits(commits, merged);
    assert.equal(d.shippedPrCount, 2);
    assert.deepEqual(d.changeCommits.map((x) => x.sha), ['e']);
    assert.equal(d.releaseCount, 1);

    const groups = deriveShipped(commits, new Map(), merged, new Map([['o/r#7', 12.5]]));
    assert.equal(groups.length, 1);
    assert.equal(groups[0]!.version, 'v1.2.0');
    assert.deepEqual(groups[0]!.prs.map((p) => [p.prNumber, p.estUsd]), [[5, null], [7, 12.5]]);
    assert.equal(groups[0]!.changeCommitCount, 1);
  });
});

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  runMigrations(db);
  return db;
}

// Made-up session: works on a PR branch, commits twice, merges, then keeps
// going without committing again.
function seedSession(db: Database.Database, id = 's1', base = T) {
  const iso = (m: number) => new Date(base + m * MIN).toISOString();
  db.prepare(`INSERT INTO sessions (session_id, title, first_seen_at, last_seen_at) VALUES (?, 'x', ?, ?)`).run(id, iso(0), iso(90));
  const ev = db.prepare(
    `INSERT INTO usage_events (id, session_id, timestamp, model, estimated_cost_usd, repo, branch) VALUES (?, ?, ?, 'opus', ?, 'o/r', 'feat/x')`
  );
  [
    [0, 1],
    [5, 2],
    [12, 3], // → commit at 15 (PR #9)
    [20, 4], // → commit at 25 (no PR)
    [40, 5], // → merge of #9 at 45
    [60, 6],
    [90, 7], // → not shipped
  ].forEach(([m, usd], i) => ev.run(`${id}-${i}`, id, iso(m!), usd));
  // Unpriced events are ignored.
  ev.run(`${id}-free`, id, iso(91), 0);
  const commit = db.prepare(
    `INSERT INTO session_commits (session_id, commit_sha, subject, authored_at, repo, branch) VALUES (?, ?, ?, ?, 'o/r', ?)`
  );
  commit.run(id, `${id}-c1`, 'feat: the thing', iso(15), 'feat/x');
  commit.run(id, `${id}-c2`, 'docs: notes', iso(25), 'main');
  db.prepare(
    `INSERT INTO session_prs (session_id, repo, pr_number, pr_title, pr_url, pr_state, head_branch, merged_at)
     VALUES (?, 'o/r', 9, 'The thing', 'https://github.com/o/r/pull/9', 'merged', 'feat/x', ?)`
  ).run(id, iso(45));
}

describe('buildReceipts', () => {
  test('slices a session at its commits and merges', () => {
    const db = makeDb();
    seedSession(db);
    const r = buildReceipts(db, ['s1']);
    assert.deepEqual(Object.fromEntries(r.byPr), { 'o/r#9': 1 + 2 + 3 + 5 });
    assert.equal(r.otherCommitsUsd, 4);
    assert.equal(r.notShippedUsd, 6 + 7);
    assert.equal(r.totalUsd, 28);
    assert.equal(r.byPr.get('o/r#9')! + r.otherCommitsUsd + r.notShippedUsd, r.totalUsd);
  });

  test('a later squash merge carrying the session\'s work turns its tail into that PR', () => {
    const db = makeDb();
    seedSession(db);
    db.prepare(
      `INSERT INTO session_commits (session_id, commit_sha, subject, authored_at, repo) VALUES ('s1', 'sq', 'feat: more (#10)', ?, 'o/r')`
    ).run(iso(200));
    const r = buildReceipts(db, ['s1']);
    assert.equal(r.byPr.get('o/r#10'), 13);
    assert.equal(r.notShippedUsd, 0);
  });

  test('the CLI receipt lists each PR, the rest, and a total, all estimated', () => {
    const db = makeDb();
    seedSession(db);
    const lines = receiptLines(buildReceipts(db, ['s1']));
    assert.match(lines[0]!, /estimated/);
    assert.match(lines[1]!, /o\/r#9 {2}The thing\s+\$11\.00$/);
    assert.match(lines.join('\n'), /Commits outside merged PRs\s+\$4\.00/);
    assert.match(lines.join('\n'), /After the last commit \(exploration, or work not committed yet\)\s+\$13\.00/);
    assert.match(lines.join('\n'), /Session total\s+\$28\.00\n/);
    assert.match(lines.join('\n'), /session-joined/);
    assert.deepEqual(receiptLines(buildReceipts(db, [])), []);
  });
});

describe('feature page receipt', () => {
  test('header count matches the PRs listed; the receipt covers only the feature\'s spend', () => {
    const db = makeDb();
    // Two days ago at noon UTC, inside the 30-day window.
    const base = Date.parse(new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10) + 'T12:00:00Z');
    seedSession(db, 's1', base);
    db.prepare(
      `INSERT INTO work_units (id, repo, branch, feature_key, feature_name, first_seen_at, last_seen_at)
       VALUES ('o/r::feat/x', 'o/r', 'feat/x', 'feat-x', 'Feature X', '2026-01-01', '2026-01-01')`
    ).run();
    // The same session's spend on another branch, another feature.
    db.prepare(
      `INSERT INTO usage_events (id, session_id, timestamp, model, estimated_cost_usd, repo, branch) VALUES ('other', 's1', ?, 'opus', 50, 'o/r', 'feat/y')`
    ).run(new Date(base + 10 * MIN).toISOString());
    // Spend on this feature before the window opened.
    db.prepare(
      `INSERT INTO usage_events (id, session_id, timestamp, model, estimated_cost_usd, repo, branch) VALUES ('old', 's1', ?, 'opus', 100, 'o/r', 'feat/x')`
    ).run(new Date(base - 60 * 86_400_000).toISOString());
    const d = (db.prepare(`SELECT date('now','-1 day','localtime') AS d`).get() as { d: string }).d;
    db.prepare(
      `INSERT INTO feature_rollups (id, date, feature_key, feature_name, repo, total_input_tokens, total_output_tokens, total_cost_usd, sessions_count, session_ids, branches)
       VALUES (?, ?, 'feat-x', 'Feature X', 'o/r', 0, 0, 28, 1, 's1', 'feat/x')`
    ).run(`${d}::feat-x`, d);
    const vm = buildFeatureDetail(db, { featureKey: 'feat-x', days: 30 })!;
    const listed = vm.releases.flatMap((g) => g.prs);
    assert.equal(vm.mergedPrCount, listed.length);
    assert.deepEqual(listed.map((p) => [p.prNumber, p.estUsd]), [[9, 11]]);
    assert.deepEqual(vm.receipt, { otherCommitsUsd: 4, notShippedUsd: 13 });
    assert.equal(11 + 4 + 13, vm.totalUsd);

    const html = renderFeature(vm);
    assert.match(html, /fp-pr-cost[^>]*>~\$11</);
    assert.match(html, /PR figures are session-joined: this feature&#39;s estimated spend in the sessions that made each PR&#39;s commits, up to each commit and its merge/);
    assert.match(html, /Commits outside merged PRs: ~\$4\./);
    assert.match(html, /After a session&#39;s last commit \(exploration, review, or work not committed yet\): ~\$13\./);
  });
});
