import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type DatabaseType from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';

// Every process runs the migrations when it opens the ledger: the daemon, each
// rollup child, each backfill child, each CLI command. Two of them starting
// together is normal (the daemon's first freshen spawns a rollup child and a
// commits backfill at once). Read first and written second, a deferred
// transaction can't take the write lock after another process commits: SQLite
// answers SQLITE_BUSY at once, busy_timeout or not, and the rollup child died
// of it, so the daemon rolled up in-process.

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3') as typeof DatabaseType;
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

test('migrations wait for another process that is writing, then run', { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tt-migrate-writer-'));
  const path = join(dir, 'tracker.db');
  try {
    const setup = new Database(path);
    runMigrations(setup);
    setup.exec(`CREATE TABLE probe (x INTEGER)`);
    setup.close();

    // Another process takes the write lock, changes a row, and commits 400 ms later.
    const writer = spawn(process.execPath, ['-e', `
      const db = new (require('better-sqlite3'))(${JSON.stringify(path)});
      db.exec('BEGIN IMMEDIATE');
      db.prepare('INSERT INTO probe (x) VALUES (1)').run();
      process.stdout.write('holding\\n');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
      db.exec('COMMIT');
      db.close();
    `], { cwd: repoRoot, stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise<void>((ok, fail) => {
      writer.stdout.on('data', (b: Buffer) => { if (b.toString().includes('holding')) ok(); });
      writer.on('exit', (code) => fail(new Error(`the writer exited early (${code})`)));
    });

    const db = new Database(path);
    try {
      const t0 = Date.now();
      assert.doesNotThrow(() => runMigrations(db), 'the migrations wait for the lock instead of failing');
      assert.ok(Date.now() - t0 >= 200, 'they waited for the writer');
      assert.deepEqual(db.prepare('SELECT x FROM probe').all(), [{ x: 1 }], "and ran after its commit, seeing it");
    } finally {
      db.close();
    }
    await new Promise((r) => writer.on('exit', r));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
