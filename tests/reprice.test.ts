import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { _setDbForTest } from '../src/db/db.js';
import { runIngest } from '../src/commands/ingest.js';
import { repriceUsageEvents } from '../src/db/reprice.js';

type Row = { estimated_cost_usd: number; cache_write_1h_tokens: number };

function insertRow(db: Database.Database, id: string, source: string, cost: number): void {
  db.prepare(
    `INSERT INTO usage_events (id, session_id, timestamp, model, input_tokens, output_tokens,
       cache_read_tokens, cache_write_tokens, estimated_cost_usd, source)
     VALUES (?, 's', '2026-11-01T00:00:00Z', 'claude-opus-5-5', 0, 1000000, 0, 0, ?, ?)`
  ).run(id, cost, source);
}

function row(db: Database.Database, id: string): Row {
  return db
    .prepare('SELECT estimated_cost_usd, cache_write_1h_tokens FROM usage_events WHERE id = ?')
    .get(id) as Row;
}

describe('repriceUsageEvents', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db);
  });

  afterEach(() => db.close());

  test('recomputes stored JSONL costs at the current rate card and leaves other sources alone', () => {
    // $75 is what the old card charged for 1M Opus output tokens.
    insertRow(db, 'msg_old', 'jsonl', 75);
    insertRow(db, 'cp_1', 'copilot', 0.003);

    const changed = repriceUsageEvents(db, { force: true });

    assert.equal(changed, 1);
    assert.equal(row(db, 'msg_old').estimated_cost_usd, 20);
    assert.equal(row(db, 'cp_1').estimated_cost_usd, 0.003);
  });

  test('runs once per rate-card version', () => {
    insertRow(db, 'msg_old', 'jsonl', 75);
    repriceUsageEvents(db);
    db.prepare('UPDATE usage_events SET estimated_cost_usd = 75').run();

    assert.equal(repriceUsageEvents(db), 0);
    assert.equal(row(db, 'msg_old').estimated_cost_usd, 75);
  });

  test('prices rows inserted since the last run, e.g. by an older version sharing the database', () => {
    insertRow(db, 'msg_a', 'jsonl', 75);
    repriceUsageEvents(db);
    insertRow(db, 'msg_b', 'jsonl', 75);
    assert.equal(repriceUsageEvents(db), 1);
    assert.equal(row(db, 'msg_b').estimated_cost_usd, 20);
  });
});

describe('runIngest cache-write TTL split', () => {
  let dir: string;
  let file: string;
  let db: Database.Database;
  const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
  const savedLogDir = process.env.TRACKER_LOG_DIR;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tt-reprice-'));
    mkdirSync(join(dir, 'projects', '-tmp-proj'), { recursive: true });
    mkdirSync(join(dir, 'hooks'));
    file = join(dir, 'projects', '-tmp-proj', 'sess-1.jsonl');
    process.env.CLAUDE_CONFIG_DIR = dir;
    process.env.TRACKER_LOG_DIR = join(dir, 'hooks');
    db = new Database(':memory:');
    runMigrations(db);
    _setDbForTest(db);
  });

  afterEach(() => {
    _setDbForTest(null);
    db.close();
    rmSync(dir, { recursive: true, force: true });
    if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
    if (savedLogDir === undefined) delete process.env.TRACKER_LOG_DIR;
    else process.env.TRACKER_LOG_DIR = savedLogDir;
  });

  const line =
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-11-20T10:00:00.000Z',
      message: {
        id: 'msg_split',
        model: 'claude-opus-5-5',
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 3_000_000,
          cache_creation: { ephemeral_5m_input_tokens: 1_000_000, ephemeral_1h_input_tokens: 2_000_000 },
        },
      },
    }) + '\n';

  test('new events store the 1h share and price it at the 1h rate', async () => {
    writeFileSync(file, line);
    await runIngest();

    const r = row(db, 'msg_split');
    assert.equal(r.cache_write_1h_tokens, 2_000_000);
    assert.equal(r.estimated_cost_usd, 1 * 5 + 2 * 8);
  });

  test('re-reading a transcript backfills the 1h share on rows ingested before it was tracked', async () => {
    db.prepare(
      `INSERT INTO usage_events (id, session_id, timestamp, model, input_tokens, output_tokens,
         cache_read_tokens, cache_write_tokens, estimated_cost_usd, source)
       VALUES ('msg_split', 'sess-1', '2026-11-20T10:00:00.000Z', 'claude-opus-5-5', 0, 0, 0, 3000000, 56.25, 'jsonl')`
    ).run();
    writeFileSync(file, line);
    await runIngest();

    const r = row(db, 'msg_split');
    assert.equal(r.cache_write_1h_tokens, 2_000_000);
    assert.equal(r.estimated_cost_usd, 1 * 5 + 2 * 8);
  });
});
