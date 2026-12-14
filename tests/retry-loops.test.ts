import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { _setDbForTest } from '../src/db/db.js';
import { runIngest } from '../src/commands/ingest.js';
import { toolSignature } from '../src/services/jsonl-reader.js';
import { retryLoops, type RetryLoop } from '../src/services/retry-loops.js';
import { detectRetryLoops, fixFor } from '../src/services/anomalies.js';
import { computeAndPersistAnomalies } from '../src/services/anomalies-db.js';
import { ANOMALY_KINDS, ROLLING_KINDS } from '../config/anomaly.js';

const at = (min: number) => new Date(Date.UTC(2026, 11, 10, 9, min)).toISOString();

function assistant(id: string, ts: string, content: unknown[]): string {
  return JSON.stringify({
    type: 'assistant', timestamp: ts, sessionId: 'sess-1',
    message: { id, model: 'claude-sonnet-4-6', content, usage: { input_tokens: 10, output_tokens: 5 } },
  }) + '\n';
}
const use = (id: string, name: string, input: unknown) => ({ type: 'tool_use', id, name, input });
function results(ts: string, ...rs: Array<{ id: string; error?: boolean; text?: string }>): string {
  return JSON.stringify({
    type: 'user', timestamp: ts, sessionId: 'sess-1',
    message: {
      role: 'user',
      content: rs.map((r) => ({
        type: 'tool_result', tool_use_id: r.id, content: r.text ?? 'ok',
        ...(r.error === undefined ? {} : { is_error: r.error }),
      })),
    },
  }) + '\n';
}

describe('ingest records which tool calls failed', () => {
  let dir: string;
  let file: string;
  let db: Database.Database;
  const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
  const savedLogDir = process.env.TRACKER_LOG_DIR;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tt-retry-'));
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

  const outcomes = () =>
    db.prepare('SELECT id, tool_outcome AS outcome, tool_error_sig AS sig FROM usage_events ORDER BY id').all();
  const openCalls = () => (db.prepare('SELECT COUNT(*) AS n FROM tool_calls_open').get() as { n: number }).n;

  test('on the turn that made each call: failed, succeeded, both, or none; a hash of the failed call, never its input or output', async () => {
    writeFileSync(
      file,
      assistant('msg_a', at(0), [use('toolu_a', 'Bash', { command: 'cat SECRET-INPUT' })]) +
        results(at(1), { id: 'toolu_a', error: true, text: 'SECRET-OUTPUT' }) +
        // One response written as two lines, one per block: two calls run in parallel.
        assistant('msg_b', at(2), [use('toolu_b1', 'Read', { file_path: '/x' })]) +
        assistant('msg_b', at(2), [use('toolu_b2', 'Read', { file_path: '/y' })]) +
        results(at(3), { id: 'toolu_b1', error: false }, { id: 'toolu_b2', error: true }) +
        // No is_error field: a success.
        assistant('msg_c', at(4), [use('toolu_c', 'Edit', { file_path: '/z' })]) +
        results(at(5), { id: 'toolu_c' }) +
        assistant('msg_d', at(6), [{ type: 'text', text: 'Done.' }])
    );
    await runIngest();
    assert.deepEqual(outcomes(), [
      { id: 'msg_a', outcome: 1, sig: toolSignature('Bash', { command: 'cat SECRET-INPUT' }) },
      { id: 'msg_b', outcome: 3, sig: toolSignature('Read', { file_path: '/y' }) },
      { id: 'msg_c', outcome: 2, sig: null },
      { id: 'msg_d', outcome: null, sig: null },
    ]);
    const bytes = db.serialize();
    assert.ok(!bytes.includes('SECRET-INPUT'), 'a tool input reached the ledger');
    assert.ok(!bytes.includes('SECRET-OUTPUT'), 'a tool result reached the ledger');
    assert.equal(openCalls(), 0);
  });

  test('a result read after its call (a tail read) lands on the same turn; a full re-read changes nothing', async () => {
    // An hour ago, not a fixed day: ingest drops a call still waiting for its
    // result once it's older than the retry window by the real clock.
    const recent = (min: number) => new Date(Date.now() - 3_600_000 + min * 60_000).toISOString();
    writeFileSync(file, assistant('msg_a', recent(0), [use('toolu_a', 'Bash', { command: 'npm test' })]));
    await runIngest();
    assert.deepEqual(outcomes(), [{ id: 'msg_a', outcome: null, sig: null }]);
    assert.equal(openCalls(), 1);

    appendFileSync(file, results(recent(1), { id: 'toolu_a', error: true }));
    await runIngest();
    const failed = [{ id: 'msg_a', outcome: 1, sig: toolSignature('Bash', { command: 'npm test' }) }];
    assert.deepEqual(outcomes(), failed);
    assert.equal(openCalls(), 0);

    db.prepare('UPDATE ingest_file_state SET scan_version = 0').run();
    await runIngest();
    assert.deepEqual(outcomes(), failed);
    assert.equal(openCalls(), 0);
  });

  test('a call that never got a result is dropped once it is older than the window, on a run that read something', async () => {
    writeFileSync(
      file,
      assistant('msg_old', '2026-01-05T09:00:00.000Z', [use('toolu_old', 'Bash', { command: 'sleep 999' })]) +
        assistant('msg_new', new Date().toISOString(), [use('toolu_new', 'Bash', { command: 'sleep 1' })])
    );
    await runIngest();
    const open = () => db.prepare('SELECT tool_use_id FROM tool_calls_open ORDER BY tool_use_id').all();
    assert.deepEqual(open(), [{ tool_use_id: 'toolu_new' }]);
    // A run with nothing new to read writes nothing, not even the clean-up.
    db.prepare(`INSERT INTO tool_calls_open VALUES ('toolu_stale', 'msg_old', 'Bash:aaaa', '2026-01-05T09:00:00.000Z')`).run();
    await runIngest();
    assert.deepEqual(open(), [{ tool_use_id: 'toolu_new' }, { tool_use_id: 'toolu_stale' }]);
    appendFileSync(file, assistant('msg_next', new Date().toISOString(), [{ type: 'text', text: 'ok' }]));
    await runIngest();
    assert.deepEqual(open(), [{ tool_use_id: 'toolu_new' }]);
  });

  test('when several calls in a turn fail, the turn keeps the lesser signature, whichever result came last', async () => {
    const one = toolSignature('Bash', { command: 'npm test' });
    const two = toolSignature('Bash', { command: 'npm run lint' });
    const [lesser, greater] = one < two ? ['npm test', 'npm run lint'] : ['npm run lint', 'npm test'];
    writeFileSync(
      file,
      assistant('msg_a', at(0), [use('toolu_l', 'Bash', { command: lesser }), use('toolu_g', 'Bash', { command: greater })]) +
        results(at(1), { id: 'toolu_l', error: true }, { id: 'toolu_g', error: true })
    );
    await runIngest();
    assert.deepEqual(outcomes(), [{ id: 'msg_a', outcome: 1, sig: toolSignature('Bash', { command: lesser }) }]);
  });
});

describe('toolSignature', () => {
  test('the same call hashes the same; another input, or another tool, does not', () => {
    const sig = toolSignature('Bash', { command: 'npm test' });
    assert.match(sig, /^Bash:[0-9a-f]{16}$/);
    assert.equal(toolSignature('Bash', { command: 'npm test' }), sig);
    assert.notEqual(toolSignature('Bash', { command: 'npm run test' }), sig);
    assert.notEqual(toolSignature('Shell', { command: 'npm test' }), sig.replace('Bash', 'Shell'));
    assert.ok(!sig.includes('npm'));
  });
});

describe('retryLoops', () => {
  let db: Database.Database;
  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db);
  });
  afterEach(() => db.close());

  let n = 0;
  function turn(session: string, min: number, cost: number, outcome: number | null, sig: string | null = null, agent: string | null = null, source = 'jsonl'): void {
    db.prepare(
      `INSERT INTO usage_events (id, session_id, timestamp, model, estimated_cost_usd, source, agent_id, tool_outcome, tool_error_sig)
       VALUES (?, ?, ?, 'claude-opus-5-5', ?, ?, ?, ?, ?)`
    ).run(`m${++n}`, session, at(min), cost, source, agent, outcome, sig);
  }
  const OK = 2;
  const FAIL = 1;
  const BOTH = 3;
  const window = { since: new Date(at(0)), now: new Date(at(600)) };

  test('three or more failed turns in a row are a loop; the retries are priced, the first attempt is not', () => {
    turn('s1', 1, 1, OK);
    turn('s1', 2, 1, FAIL, 'Bash:aaaa');
    turn('s1', 3, 2, FAIL, 'Bash:bbbb');
    turn('s1', 4, 3, FAIL, 'Bash:bbbb');
    turn('s1', 5, 1, OK);
    const loops = retryLoops(db, window);
    assert.deepEqual(loops, [{
      sessionId: 's1', agentId: null, startedAt: at(2), failedTurns: 3,
      unchanged: 1, firstUsd: 1, extraUsd: 5, tool: 'Bash', tools: 1,
    } satisfies RetryLoop]);
  });

  test('a success, a turn without a call, or a turn where one call worked ends a run; two failures are not a loop', () => {
    const seq: Array<number | null> = [FAIL, FAIL, OK, FAIL, FAIL, null, FAIL, FAIL, BOTH, FAIL, FAIL];
    seq.forEach((o, i) => turn('s2', i + 1, 1, o, o === FAIL ? 'Bash:aaaa' : null));
    assert.deepEqual(retryLoops(db, window), []);
  });

  test("threads stay apart: a subagent's failures don't join the main thread's run", () => {
    turn('s3', 1, 1, FAIL, 'Bash:aaaa');
    turn('s3', 2, 1, FAIL, 'WebFetch:cccc', 'agent-1');
    turn('s3', 3, 1, FAIL, 'Bash:aaaa');
    turn('s3', 4, 1, FAIL, 'WebFetch:dddd', 'agent-1');
    assert.deepEqual(retryLoops(db, window), []);
    turn('s3', 5, 2, FAIL, 'mcp__plugin_figma_figma__use_figma:eeee', 'agent-1');
    const [loop, ...rest] = retryLoops(db, window);
    assert.equal(rest.length, 0);
    assert.equal(loop!.agentId, 'agent-1');
    assert.equal(loop!.failedTurns, 3);
    assert.equal(loop!.extraUsd, 3);
    assert.equal(loop!.tool, 'WebFetch');
    assert.equal(loop!.tools, 2);
  });

  test('only turns inside the window count', () => {
    const late = { since: new Date(at(2)), now: new Date(at(600)) };
    turn('s4', 1, 1, FAIL, 'Bash:aaaa');
    turn('s4', 2, 1, FAIL, 'Bash:aaaa');
    turn('s4', 3, 1, FAIL, 'Bash:aaaa');
    turn('s4', 700, 1, FAIL, 'Bash:aaaa');
    assert.deepEqual(retryLoops(db, window).map((l) => l.failedTurns), [3]);
    assert.deepEqual(retryLoops(db, late), []);
  });

  test("another source's row in the same session doesn't break a run", () => {
    turn('s5', 1, 1, FAIL, 'Bash:aaaa');
    turn('s5', 2, 1, FAIL, 'Bash:aaaa');
    turn('s5', 3, 1, null, null, null, 'hook');
    turn('s5', 4, 1, FAIL, 'Bash:aaaa');
    assert.deepEqual(retryLoops(db, window).map((l) => l.failedTurns), [3]);
  });
});

describe('detectRetryLoops', () => {
  const loop = (over: Partial<RetryLoop>): RetryLoop => ({
    sessionId: 's1', agentId: null, startedAt: at(0), failedTurns: 3, unchanged: 0,
    firstUsd: 0.5, extraUsd: 1, tool: 'Bash', tools: 1, ...over,
  });

  test('stays quiet under $5 of retries over the window', () => {
    assert.deepEqual(detectRetryLoops([loop({ extraUsd: 3 }), loop({ sessionId: 's2', extraUsd: 1.99 })], '2026-12-10'), []);
  });

  test('one rolling finding, priced as the retries, naming the longest loop and its tool', () => {
    // The longest loop is not the priciest, and comes first.
    const found = detectRetryLoops([
      loop({ sessionId: 's2', failedTurns: 9, unchanged: 4, extraUsd: 1.5, tool: 'mcp__plugin_figma_figma__use_figma' }),
      loop({ extraUsd: 4 }),
    ], '2026-12-10');
    assert.equal(found.length, 1);
    const f = found[0]!;
    assert.equal(f.kind, 'retry_loop');
    assert.equal(f.date, '2026-12-10');
    assert.equal(f.extra_usd, 5.5);
    assert.equal(f.impact_usd, 5.5);
    assert.equal(f.amount, 5.5);
    assert.equal(f.baseline, 1);
    assert.equal(f.reason,
      '2 retry loops in 2 sessions over 7 days: ~$5.50 went to calls that failed again. '
      + 'The longest was 9 failed use_figma calls in a row, 4 of them the same call unchanged.');
    const ev = f.evidence as { loops: number; retries: number; sessions: Array<{ sessionId: string; extraUsd: number }> };
    assert.equal(ev.loops, 2);
    assert.equal(ev.retries, 10);
    assert.deepEqual(ev.sessions.map((s) => s.sessionId), ['s1', 's2']);
    assert.ok(fixFor('retry_loop', f.evidence));
  });

  test('a longest loop across several tools says which one it mostly was', () => {
    const [f] = detectRetryLoops([loop({ failedTurns: 6, extraUsd: 6, tools: 2 })], '2026-12-10');
    assert.equal(f!.reason,
      '1 retry loop in 1 session over 7 days: ~$6.00 went to calls that failed again. The longest was 6 failed calls in a row, mostly Bash.');
  });

  test('is a kind the CLI and settings know, and rolls with its window', () => {
    assert.ok(ANOMALY_KINDS.includes('retry_loop'));
    assert.ok(ROLLING_KINDS.has('retry_loop'));
  });
});

describe('retry loops end to end', () => {
  test('the rollup prices a loop from the ledger as a low finding with its session', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    const now = new Date();
    const ins = db.prepare(
      `INSERT INTO usage_events (id, session_id, timestamp, model, estimated_cost_usd, source, tool_outcome, tool_error_sig)
       VALUES (?, 'sess-loop', ?, 'claude-opus-5-5', ?, 'jsonl', 1, 'Bash:aaaa')`
    );
    for (let i = 0; i < 4; i++) ins.run(`m${i}`, new Date(now.getTime() - (60 - i) * 60_000).toISOString(), 2);
    // Ten days ago: outside the window, however costly.
    for (let i = 0; i < 4; i++) ins.run(`old${i}`, new Date(now.getTime() - 10 * 86_400_000 + i * 60_000).toISOString(), 50);
    computeAndPersistAnomalies(db, now);
    const row = db.prepare(`SELECT kind, severity, extra_usd AS extra, evidence_json AS ev FROM anomalies WHERE kind = 'retry_loop'`)
      .get() as { kind: string; severity: string; extra: number; ev: string };
    assert.equal(row.severity, 'low');
    assert.equal(row.extra, 6);
    assert.deepEqual(JSON.parse(row.ev).sessions.map((s: { sessionId: string }) => s.sessionId), ['sess-loop']);
    db.close();
  });
});
