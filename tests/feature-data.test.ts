import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { buildFeatureDetail } from '../src/dashboard/data/feature.js';

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  runMigrations(db);
  return db;
}

function today(db: Database.Database): string {
  return (db.prepare(`SELECT date('now','-1 day','localtime') AS d`).get() as { d: string }).d;
}

function seedRollup(db: Database.Database, p: { date: string; sessionIds: string; cost: number }) {
  db.prepare(
    `INSERT INTO feature_rollups (id, date, feature_key, feature_name, repo, total_input_tokens, total_output_tokens, total_cost_usd, sessions_count, session_ids, branches)
     VALUES (?, ?, 'feat-x', 'Feature X', 'o/r', 0, 0, ?, 1, ?, 'feat/x')`
  ).run(`${p.date}::feat-x`, p.date, p.cost, p.sessionIds);
}
function seedSession(db: Database.Database, id: string, title: string, seenAt: string) {
  db.prepare(`INSERT INTO sessions (session_id, title, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?)`)
    .run(id, title, seenAt, seenAt);
}
function seedUsage(db: Database.Database, id: string, sessionId: string, cost: number) {
  db.prepare(
    `INSERT INTO usage_events (id, session_id, timestamp, model, input_tokens, output_tokens, estimated_cost_usd, source)
     VALUES (?, ?, '2026-08-01T10:00:00Z', 'claude-opus', 0, 0, ?, 'claude')`
  ).run(id, sessionId, cost);
}
function seedCommit(db: Database.Database, sessionId: string, sha: string, subject: string, at: string) {
  db.prepare(`INSERT INTO session_commits (session_id, commit_sha, subject, authored_at, repo) VALUES (?, ?, ?, ?, 'o/r')`)
    .run(sessionId, sha, subject, at);
}
function seedPr(db: Database.Database, sessionId: string, num: number, title: string, state: string, mergedAt: string | null) {
  db.prepare(
    `INSERT INTO session_prs (session_id, repo, pr_number, pr_title, pr_url, pr_state, head_branch, merged_at)
     VALUES (?, 'o/r', ?, ?, ?, ?, 'feat/x', ?)`
  ).run(sessionId, num, title, `https://github.com/o/r/pull/${num}`, state, mergedAt);
}

test('a feature with a merged PR is closed, and cost-per-PR / cost-per-commit are computed', () => {
  const db = makeDb();
  const d = today(db);
  seedRollup(db, { date: d, sessionIds: 's1', cost: 100 });
  seedSession(db, 's1', 'do the thing', `${d}T10:00:00Z`);
  seedUsage(db, 'e1', 's1', 100);
  seedCommit(db, 's1', 'aaa1111', 'feat: alpha', '2026-08-01T10:00:00Z');
  seedCommit(db, 's1', 'aaa2222', 'feat: alpha (#5)', '2026-08-01T10:05:00Z');
  seedCommit(db, 's1', 'aaa3333', 'docs: notes', '2026-08-01T10:10:00Z');
  seedCommit(db, 's1', 'aaa4444', 'release: v1.0.0', '2026-08-01T10:15:00Z');
  seedPr(db, 's1', 5, 'Alpha', 'merged', '2026-08-01T10:06:00Z');

  const vm = buildFeatureDetail(db, { featureKey: 'feat-x', days: 30 })!;
  assert.ok(vm);
  assert.equal(vm.status, 'closed');
  assert.equal(vm.mergedPrCount, 1);
  // deduped work items: docs:notes (change) + PR #5 = 2 (raw twin + release excluded)
  assert.equal(vm.commitCount, 2);
  assert.equal(vm.releaseCount, 1);
  // None of the window's spend led up to PR #5 (it all came after the merge),
  // so there is no cost per PR to state; total ÷ PR count would have said $100.
  assert.equal(vm.costPerPr?.medianUsd, null);
  assert.equal(vm.costPerPr?.prsCounted, 0);
  assert.equal(vm.costPerPr?.method, 'session-joined');
  assert.equal(vm.costPerCommit, 50);
});

test('deltaPct is null when there is no prior-window baseline (no fake 100%)', () => {
  const db = makeDb();
  const d = today(db);
  seedRollup(db, { date: d, sessionIds: 's1', cost: 42 });
  seedSession(db, 's1', 'x', `${d}T10:00:00Z`);
  seedUsage(db, 'e1', 's1', 42);
  const vm = buildFeatureDetail(db, { featureKey: 'feat-x', days: 30 })!;
  assert.equal(vm.deltaPct, null);
});

test('releases group PRs newest-first with a v-range; no PR means opened', () => {
  const db = makeDb();
  const d = today(db);
  seedRollup(db, { date: d, sessionIds: 's1', cost: 80 });
  seedSession(db, 's1', 'x', `${d}T10:00:00Z`);
  seedUsage(db, 'e1', 's1', 80);
  seedCommit(db, 's1', 'b1', 'feat: a (#1)', '2026-08-01T09:00:00Z');
  seedCommit(db, 's1', 'b2', 'release: v0.1.0', '2026-08-01T09:05:00Z');
  seedCommit(db, 's1', 'b3', 'feat: b (#2)', '2026-08-01T09:10:00Z');
  seedCommit(db, 's1', 'b4', 'release: v0.2.0', '2026-08-01T09:15:00Z');
  seedPr(db, 's1', 1, 'A', 'merged', '2026-08-01T09:00:00Z');
  seedPr(db, 's1', 2, 'B', 'merged', '2026-08-01T09:10:00Z');

  const vm = buildFeatureDetail(db, { featureKey: 'feat-x', days: 30 })!;
  assert.equal(vm.status, 'closed');
  assert.deepEqual(vm.releases.map((r) => r.version), ['v0.2.0', 'v0.1.0']);
  assert.equal(vm.releases[0]!.prs[0]!.prNumber, 2);
  assert.equal(vm.mergedPrCount, 2);
});

test('a "(#N)" commit whose PR GitHub reports open is not shipped; no merged PR means opened', () => {
  const db = makeDb();
  const d = today(db);
  seedRollup(db, { date: d, sessionIds: 's1', cost: 80 });
  seedSession(db, 's1', 'x', `${d}T10:00:00Z`);
  seedUsage(db, 'e1', 's1', 80);
  seedCommit(db, 's1', 'b1', 'feat: a (#1)', '2026-08-01T09:00:00Z');
  seedCommit(db, 's1', 'b2', 'release: v0.1.0', '2026-08-01T09:05:00Z');
  seedPr(db, 's1', 1, 'A', 'open', null);

  const vm = buildFeatureDetail(db, { featureKey: 'feat-x', days: 30 })!;
  assert.equal(vm.status, 'opened');
  assert.equal(vm.mergedPrCount, 0);
  assert.deepEqual(vm.releases.flatMap((r) => r.prs), []);
  assert.equal(vm.releases[0]!.changeCommitCount, 1);
});

test("a session row shows what that session spent on this feature, not its whole spend", () => {
  const db = makeDb();
  const d = today(db);
  // The session spent 60 here and 40 on another feature.
  seedRollup(db, { date: d, sessionIds: 's1', cost: 60 });
  seedSession(db, 's1', 'x', `${d}T10:00:00Z`);
  const at = new Date().toISOString();
  const ins = db.prepare(
    `INSERT INTO usage_events (id, session_id, timestamp, model, estimated_cost_usd, source, inferred_feature_key, inferred_feature_name)
     VALUES (?, 's1', ?, 'claude-opus', ?, 'jsonl', ?, ?)`
  );
  ins.run('e1', at, 60, 'feat-x', 'Feature X');
  ins.run('e2', at, 40, 'other', 'Other');
  const vm = buildFeatureDetail(db, { featureKey: 'feat-x', days: 30 })!;
  assert.equal(vm.totalUsd, 60);
  assert.equal(vm.sessions[0]!.cost, 60);
});

// Copilot ingest writes usage events but no sessions row. The header counted
// those sessions and the list dropped them, so "5 sessions" sat over three.
test('a Copilot session with no sessions row still gets its row in the list', () => {
  const db = makeDb();
  const d = today(db);
  seedRollup(db, { date: d, sessionIds: 's1,c0ffee00-abcd', cost: 30 });
  seedSession(db, 's1', 'do the thing', `${d}T10:00:00Z`);
  seedUsage(db, 'e1', 's1', 20);
  db.prepare(
    `INSERT INTO usage_events (id, session_id, timestamp, model, input_tokens, output_tokens, estimated_cost_usd, source, inferred_feature_key, inferred_feature_name)
     VALUES ('c1', 'c0ffee00-abcd', ?, 'gpt-5.5', 0, 0, 10, 'copilot', 'feat-x', 'Feature X')`
  ).run(`${d}T12:00:00Z`);
  db.prepare(`UPDATE usage_events SET inferred_feature_key = 'feat-x', inferred_feature_name = 'Feature X', timestamp = ? WHERE id = 'e1'`).run(`${d}T10:00:00Z`);

  const vm = buildFeatureDetail(db, { featureKey: 'feat-x', days: 30 })!;
  assert.equal(vm.sessionCount, 2);
  assert.deepEqual(vm.sessions.map((s) => s.sessionId).sort(), ['c0ffee00-abcd', 's1']);
  const copilot = vm.sessions.find((s) => s.sessionId === 'c0ffee00-abcd')!;
  assert.equal(copilot.title, null);
  assert.equal(copilot.copilot, true);
  assert.equal(copilot.date, d);
  assert.equal(copilot.cost, 10);
  assert.equal(vm.sessions.find((s) => s.sessionId === 's1')!.copilot, false);
});

test('the entity page: its project, its open PRs, its commit lines, and the period before', () => {
  const db = makeDb();
  const d = today(db);
  const daysAgo = (n: number) => (db.prepare(`SELECT date('now','-${n} days','localtime') AS d`).get() as { d: string }).d;
  seedRollup(db, { date: d, sessionIds: 's1', cost: 100 });
  // The 30 days before: one day with spend, one with a row but none.
  seedRollup(db, { date: daysAgo(35), sessionIds: 's0', cost: 40 });
  seedRollup(db, { date: daysAgo(36), sessionIds: 's9', cost: 0 });
  seedSession(db, 's1', 'do the thing', `${d}T10:00:00Z`);
  seedUsage(db, 'e1', 's1', 100);
  seedCommit(db, 's1', 'aaa1111', 'feat: alpha', '2026-08-01T10:00:00Z');
  seedCommit(db, 's1', 'aaa2222', 'feat: alpha (#5)', '2026-08-01T10:05:00Z');
  seedCommit(db, 's1', 'aaa3333', 'docs: notes', '2026-08-01T10:10:00Z');
  seedCommit(db, 's1', 'aaa4444', 'release: v1.0.0', '2026-08-01T10:15:00Z');
  seedPr(db, 's1', 5, 'Alpha', 'merged', '2026-08-01T10:06:00Z');
  seedPr(db, 's1', 6, 'Beta', 'open', null);

  const vm = buildFeatureDetail(db, { featureKey: 'feat-x', days: 30 })!;
  assert.deepEqual(vm.project, { projectKey: 'repo:o/r', projectName: 'r' });
  assert.equal(vm.openPrCount, 1);
  assert.deepEqual(vm.commits.map((l) => (l.kind === 'pr' ? `#${l.pr.prNumber} ×${l.commits}` : l.kind === 'commit' ? l.subject : l.version)), ['v1.0.0', 'docs: notes', '#5 ×2']);
  // The lines other than releases are the Commits figure.
  assert.equal(vm.commits.filter((l) => l.kind !== 'release').length, vm.commitCount);
  assert.equal(vm.priorUsd, 40);
  assert.equal(vm.priorActiveDays, 1);
});
