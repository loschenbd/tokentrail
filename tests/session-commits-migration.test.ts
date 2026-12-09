import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';

describe('session_commits migration', () => {
  test('drops stash entries an older scan stored, keeps look-alike subjects, and is idempotent', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    const ins = db.prepare(`INSERT INTO session_commits (session_id, commit_sha, subject) VALUES ('s', ?, ?)`);
    ins.run('a', 'index on main: fa819e5 Plan the wizard (#64)');
    ins.run('b', 'untracked files on main: fa819e5 Plan the wizard');
    ins.run('c', 'WIP on feat/x: 0c46b32 docs: plan');
    ins.run('d', 'Index on email: add the migration');
    ins.run('e', 'index on hot path: speed it up');
    ins.run('f', 'feat(stack): arrival flash (#62)');
    runMigrations(db);
    runMigrations(db);
    const left = db.prepare(`SELECT commit_sha FROM session_commits ORDER BY commit_sha`).all() as Array<{ commit_sha: string }>;
    assert.deepEqual(left.map((r) => r.commit_sha), ['d', 'e', 'f']);
    const cols = db.prepare(`PRAGMA table_info(session_commits)`).all() as Array<{ name: string }>;
    assert.equal(cols.some((c) => c.name === 'link_source'), true);
  });
});
