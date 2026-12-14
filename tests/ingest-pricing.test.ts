import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { BUNDLED_RATES } from '../config/pricing.js';
import { runMigrations } from '../src/db/migrations.js';
import { _setDbForTest } from '../src/db/db.js';
import { runIngest } from '../src/commands/ingest.js';
import { saveRate } from '../src/db/model-rates.js';
import { repriceUsageEvents } from '../src/db/reprice.js';

const M = 1_000_000;

function assistant(opts: {
  id: string;
  model?: string;
  sessionId?: string;
  ts?: string;
  output?: number;
  usage?: Record<string, unknown>;
  stopReason?: string;
  stopDetails?: Record<string, unknown>;
  sidechain?: boolean;
}): string {
  return (
    JSON.stringify({
      type: 'assistant',
      sessionId: opts.sessionId,
      isSidechain: opts.sidechain,
      timestamp: opts.ts ?? '2026-11-20T10:00:00.000Z',
      message: {
        id: opts.id,
        model: opts.model ?? 'claude-opus-5-5',
        stop_reason: opts.stopReason ?? 'end_turn',
        stop_details: opts.stopDetails,
        usage: {
          input_tokens: 0,
          output_tokens: opts.output ?? 0,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
          ...opts.usage,
        },
      },
    }) + '\n'
  );
}

function user(text: string, sessionId?: string): string {
  return JSON.stringify({ type: 'user', sessionId, timestamp: '2026-11-20T09:59:00.000Z', message: { content: text } }) + '\n';
}

describe('runIngest pricing completeness', () => {
  let dir: string;
  let project: string;
  let db: Database.Database;
  const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
  const savedLogDir = process.env.TRACKER_LOG_DIR;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tt-ingest-pricing-'));
    project = join(dir, 'projects', '-tmp-proj');
    mkdirSync(project, { recursive: true });
    mkdirSync(join(dir, 'hooks'));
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

  const cost = (id: string): number =>
    (db.prepare('SELECT estimated_cost_usd AS c FROM usage_events WHERE id = ?').get(id) as { c: number }).c;

  test('subagent transcripts count toward the parent session without renaming it', async () => {
    writeFileSync(join(project, 'sess-1.jsonl'), user('Parent task', 'sess-1') + assistant({ id: 'msg_parent', sessionId: 'sess-1', output: M }));
    const subDir = join(project, 'sess-1', 'subagents');
    mkdirSync(subDir, { recursive: true });
    writeFileSync(
      join(subDir, 'agent-a1.jsonl'),
      user('Subagent brief: read the docs', 'sess-1') +
        assistant({ id: 'msg_sub', sessionId: 'sess-1', sidechain: true, model: 'claude-haiku-5-5', output: 1000 })
    );

    const wfDir = join(subDir, 'workflows', 'wf_abc');
    mkdirSync(wfDir, { recursive: true });
    writeFileSync(
      join(wfDir, 'agent-w1.jsonl'),
      user('Workflow step brief', 'sess-1') +
        assistant({ id: 'msg_wf', sessionId: 'sess-1', sidechain: true, model: 'claude-haiku-5-5', output: 1000 })
    );

    await runIngest();

    const rows = db.prepare('SELECT id, session_id, project_dir FROM usage_events ORDER BY id').all() as Array<{
      id: string;
      session_id: string;
      project_dir: string;
    }>;
    assert.deepEqual(rows.map((r) => [r.id, r.session_id]), [
      ['msg_parent', 'sess-1'],
      ['msg_sub', 'sess-1'],
      ['msg_wf', 'sess-1'],
    ]);
    assert.equal(new Set(rows.map((r) => r.project_dir)).size, 1);
    const sessions = db.prepare('SELECT session_id, title FROM sessions').all();
    assert.deepEqual(sessions, [{ session_id: 'sess-1', title: 'Parent task' }]);
  });

  test('keeps the largest output_tokens among a message\'s streamed lines', async () => {
    writeFileSync(
      join(project, 'sess-1.jsonl'),
      assistant({ id: 'msg_1', output: 8, stopReason: 'tool_use' }) + assistant({ id: 'msg_1', output: 900_000 })
    );
    await runIngest();
    const row = db.prepare('SELECT output_tokens FROM usage_events WHERE id = ?').get('msg_1') as { output_tokens: number };
    assert.equal(row.output_tokens, 900_000);
    assert.equal(cost('msg_1'), 18);
  });

  test('stores fast mode, US inference and web searches, and prices them', async () => {
    writeFileSync(
      join(project, 'sess-1.jsonl'),
      assistant({
        id: 'msg_fast',
        output: M,
        usage: { speed: 'fast', inference_geo: 'us', server_tool_use: { web_search_requests: 3 } },
      })
    );
    await runIngest();
    const row = db.prepare('SELECT speed, inference_geo, web_search_requests FROM usage_events WHERE id = ?').get('msg_fast');
    assert.deepEqual(row, { speed: 'fast', inference_geo: 'us', web_search_requests: 3 });
    assert.equal(cost('msg_fast'), 40 * 1.1 + 0.03);
  });

  test('a refusal before any output in a free category costs nothing', async () => {
    writeFileSync(
      join(project, 'sess-1.jsonl'),
      assistant({
        id: 'msg_ref',
        stopReason: 'refusal',
        stopDetails: { type: 'refusal', category: 'cyber' },
        usage: { input_tokens: 5000 },
      }) +
        assistant({
          id: 'msg_ref_bio',
          stopReason: 'refusal',
          stopDetails: { type: 'refusal', category: 'bio' },
          usage: { input_tokens: M },
        })
    );
    await runIngest();
    assert.equal(cost('msg_ref'), 0);
    assert.equal(cost('msg_ref_bio'), 4);
  });

  test('a refusal fallback bills each attempt at the rate of the model that ran it', async () => {
    writeFileSync(
      join(project, 'sess-1.jsonl'),
      assistant({
        id: 'msg_fb',
        model: 'claude-opus-4-8',
        output: M,
        usage: {
          iterations: [
            { type: 'message', model: 'claude-fable-5', input_tokens: M, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
            { type: 'fallback_message', model: 'claude-opus-4-8', input_tokens: 0, output_tokens: M, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          ],
        },
      })
    );
    await runIngest();
    // Fable 5 input ($10) for the declined attempt + Opus 4.8 output ($25).
    assert.equal(cost('msg_fb'), 35);
  });

  test('a scan that fails partway leaves the rows it filled correctly priced', async () => {
    // Rows ingested before 1h cache writes were tracked: 1M write each, at the 5m rate.
    const insert = db.prepare(
      `INSERT INTO usage_events (id, session_id, timestamp, model, input_tokens, output_tokens,
         cache_read_tokens, cache_write_tokens, estimated_cost_usd, source)
       VALUES (?, 'sess-1', '2026-11-20T10:00:00.000Z', 'claude-opus-5-5', 0, 0, 0, ${M}, 5, 'jsonl')`
    );
    let lines = '';
    for (let i = 0; i < 500; i++) {
      insert.run(`msg_${i}`);
      lines += assistant({
        id: `msg_${i}`,
        usage: { cache_creation_input_tokens: M, cache_creation: { ephemeral_1h_input_tokens: M } },
      });
    }
    writeFileSync(join(project, 'a.jsonl'), lines);
    // A directory can't be read as a transcript, so the scan throws after
    // a.jsonl's batch of 500 has committed.
    mkdirSync(join(project, 'z.jsonl'));
    await assert.rejects(runIngest());
    assert.equal(cost('msg_0'), 8);
  });

  test('reports models the rate card only knows by family', async () => {
    writeFileSync(join(project, 'sess-1.jsonl'), assistant({ id: 'msg_new', model: 'claude-opus-6', output: M }));
    const summary = await runIngest();
    assert.deepEqual(summary.unrecognisedModels, [{ model: 'claude-opus-6', events: 1, pricedAs: 'Claude Opus 5.5' }]);
  });

  test('reports cache writes in a bucket the rate card has no price for, priced at the 5-minute rate', async () => {
    const write = (id: string, cacheCreation: Record<string, number>, total: number) =>
      assistant({ id, usage: { cache_creation_input_tokens: total, cache_creation: cacheCreation } });
    writeFileSync(
      join(project, 'sess-1.jsonl'),
      write('msg_known', { ephemeral_5m_input_tokens: M, ephemeral_1h_input_tokens: M }, 2 * M) +
        write('msg_24h', { ephemeral_5m_input_tokens: 0, ephemeral_24h_input_tokens: M }, M) +
        write('msg_24h_b', { ephemeral_24h_input_tokens: 2 * M }, 2 * M) +
        // A refusal fallback's attempts carry their own buckets.
        assistant({
          id: 'msg_iter',
          output: 1,
          usage: {
            iterations: [
              { type: 'message', model: 'claude-opus-5-5', cache_creation_input_tokens: M, cache_creation: { ephemeral_24h_input_tokens: M } },
              { type: 'fallback', model: 'claude-sonnet-5-5', output_tokens: 1 },
            ],
          },
        })
    );
    const summary = await runIngest();
    assert.deepEqual(summary.unpricedCacheBuckets, [{ bucket: 'ephemeral_24h_input_tokens', events: 3, tokens: 4 * M }]);
    // Opus 5.5 writes $5 a million at 5 minutes, $8 at an hour.
    assert.equal(cost('msg_known'), 13);
    assert.equal(cost('msg_24h'), 5);

    // Only new events are reported: a second pass over the same lines says nothing.
    writeFileSync(join(project, 'sess-1.jsonl'), write('msg_24h', { ephemeral_24h_input_tokens: M }, M), { flag: 'a' });
    assert.deepEqual((await runIngest()).unpricedCacheBuckets, []);
  });

  test('a stored rate reprices history at the next reprice', async () => {
    writeFileSync(join(project, 'sess-1.jsonl'), assistant({ id: 'msg_new', model: 'claude-opus-6', output: M }));
    await runIngest();
    assert.equal(cost('msg_new'), 20);

    const opus55 = BUNDLED_RATES.find((e) => e.model === 'claude-opus-5-5')!;
    saveRate(db, { ...opus55, model: 'claude-opus-6', label: 'Claude Opus 6', source: 'anthropic-docs', output: 30 });
    assert.equal(repriceUsageEvents(db), 1);
    assert.equal(cost('msg_new'), 30);
    assert.equal(repriceUsageEvents(db), 0);
  });
});
