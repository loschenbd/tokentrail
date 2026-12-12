import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { _setDbForTest } from '../src/db/db.js';
import { runIngest } from '../src/commands/ingest.js';
import { agentCostSummary, agentRuns } from '../src/services/agent-costs.js';
import { percentile, percentileExcluding } from '../src/lib/stats.js';

const M = 1_000_000;
const TS = '2026-11-20T10:00:00.000Z';

// One assistant line: Haiku 5.5 output is $0.50 per 1M tokens, Opus 5.5 $20.
function assistant(id: string, sessionId: string, opts: { output?: number; model?: string; agent?: [string, string] } = {}): string {
  return (
    JSON.stringify({
      type: 'assistant',
      sessionId,
      timestamp: TS,
      ...(opts.agent ? { isSidechain: true, agentId: opts.agent[0], attributionAgent: opts.agent[1] } : {}),
      message: {
        id,
        model: opts.model ?? 'claude-opus-5-5',
        stop_reason: 'end_turn',
        usage: { input_tokens: 0, output_tokens: opts.output ?? M, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    }) + '\n'
  );
}

function user(text: string, sessionId: string): string {
  return JSON.stringify({ type: 'user', sessionId, timestamp: TS, message: { content: text } }) + '\n';
}

describe('subagent and Workflow costs', () => {
  let dir: string;
  let project: string;
  let db: Database.Database;
  const saved = { config: process.env.CLAUDE_CONFIG_DIR, log: process.env.TRACKER_LOG_DIR };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tt-agents-'));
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
    for (const [key, value] of [['CLAUDE_CONFIG_DIR', saved.config], ['TRACKER_LOG_DIR', saved.log]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  // A session whose main thread spent $20, one subagent $40 (2M Opus
  // output) and a two-agent Workflow run $1 (2M Haiku output).
  function writeSession(): void {
    writeFileSync(join(project, 'sess-1.jsonl'), user('Build the thing', 'sess-1') + assistant('m_main', 'sess-1'));
    const sub = join(project, 'sess-1', 'subagents');
    mkdirSync(join(sub, 'workflows', 'wf_abc'), { recursive: true });
    writeFileSync(
      join(sub, 'agent-a1.jsonl'),
      user('Review the diff for bugs. Report under 500 words.', 'sess-1') +
        assistant('m_a1', 'sess-1', { output: 2 * M, agent: ['a1', 'general-purpose'] })
    );
    writeFileSync(join(sub, 'agent-a1.meta.json'), JSON.stringify({ agentType: 'general-purpose', description: 'Review the diff' }));
    for (const id of ['w1', 'w2']) {
      writeFileSync(
        join(sub, 'workflows', 'wf_abc', `agent-${id}.jsonl`),
        user(`Step ${id}`, 'sess-1') +
          assistant(`m_${id}`, 'sess-1', { model: 'claude-haiku-5-5', agent: [id, 'workflow-subagent'] })
      );
    }
  }

  test('ingest records which agent and Workflow made each call', async () => {
    writeSession();
    await runIngest();
    const rows = db
      .prepare('SELECT id, session_id, agent_id, agent_type, workflow_id FROM usage_events ORDER BY id')
      .all();
    assert.deepEqual(rows, [
      { id: 'm_a1', session_id: 'sess-1', agent_id: 'a1', agent_type: 'general-purpose', workflow_id: null },
      { id: 'm_main', session_id: 'sess-1', agent_id: null, agent_type: null, workflow_id: null },
      { id: 'm_w1', session_id: 'sess-1', agent_id: 'w1', agent_type: 'workflow-subagent', workflow_id: 'wf_abc' },
      { id: 'm_w2', session_id: 'sess-1', agent_id: 'w2', agent_type: 'workflow-subagent', workflow_id: 'wf_abc' },
    ]);
    // The meta file's description; without one, the start of the brief.
    const agents = db.prepare('SELECT agent_id, workflow_id, description FROM agents ORDER BY agent_id').all();
    assert.deepEqual(agents, [
      { agent_id: 'a1', workflow_id: null, description: 'Review the diff' },
      { agent_id: 'w1', workflow_id: 'wf_abc', description: 'Step w1' },
      { agent_id: 'w2', workflow_id: 'wf_abc', description: 'Step w2' },
    ]);
    const title = db.prepare('SELECT title FROM sessions WHERE session_id = ?').get('sess-1') as { title: string };
    assert.equal(title.title, 'Build the thing');
  });

  test('a re-scan fills agent details on events ingested before they were recorded', async () => {
    db.prepare(
      `INSERT INTO usage_events (id, session_id, timestamp, model, input_tokens, output_tokens,
         cache_read_tokens, cache_write_tokens, estimated_cost_usd, source)
       VALUES ('m_a1', 'sess-1', ?, 'claude-opus-5-5', 0, ${2 * M}, 0, 0, 40, 'jsonl')`
    ).run(TS);
    writeSession();
    // An older subagent transcript: no agent type on its lines, no meta file.
    const sub = join(project, 'sess-1', 'subagents');
    rmSync(join(sub, 'agent-a1.meta.json'));
    writeFileSync(
      join(sub, 'agent-a1.jsonl'),
      user('Review the diff', 'sess-1') + assistant('m_a1', 'sess-1', { output: 2 * M }).replace('"type":"assistant"', '"type":"assistant","isSidechain":true,"agentId":"a1"')
    );
    await runIngest();
    const row = db.prepare('SELECT agent_id, agent_type FROM usage_events WHERE id = ?').get('m_a1');
    assert.deepEqual(row, { agent_id: 'a1', agent_type: null });
  });

  test('the summary splits spend between main threads, subagents and Workflows', async () => {
    writeSession();
    await runIngest();
    const s = agentCostSummary(db, { days: 30, top: 5, now: new Date('2026-11-25T00:00:00Z') });
    assert.equal(s.total, 61);
    assert.equal(s.mainThread, 20);
    assert.deepEqual(
      { cost: s.subagents.cost, runs: s.subagents.runs },
      { cost: 40, runs: 1 }
    );
    assert.deepEqual(
      { cost: s.workflows.cost, runs: s.workflows.runs },
      { cost: 1, runs: 1 }
    );
    assert.deepEqual(s.topWorkflows.map((r) => [r.id, r.agents, r.description]), [['wf_abc', 2, 'Step w1']]);
    assert.deepEqual(s.byType.map((t) => [t.agentType, t.cost, t.runs]), [
      ['general-purpose', 40, 1],
      ['workflow-subagent', 1, 2],
    ]);
    // Outside the window, nothing.
    const later = agentCostSummary(db, { days: 1, top: 5, now: new Date('2026-12-25T00:00:00Z') });
    assert.equal(later.total, 0);
  });
});

describe('percentileExcluding', () => {
  test('matches percentile() of the array without that element', () => {
    const sorted = [1, 2, 2, 5, 8, 13, 40, 100];
    for (let skip = 0; skip < sorted.length; skip++) {
      const rest = sorted.filter((_, i) => i !== skip);
      for (const p of [0, 0.5, 0.9, 0.99, 1]) {
        assert.ok(Math.abs(percentileExcluding(sorted, skip, p) - percentile(rest, p)) < 1e-9, `skip ${skip} p ${p}`);
      }
    }
  });
});

describe('agentRuns: a workflow run is described by its first agent', () => {
  test('the agent whose first call came earliest, among those with a description', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    db.exec(`
      INSERT INTO agents (agent_id, session_id, workflow_id, description) VALUES
        ('a-later', 's', 'wf1', 'Second step'),
        ('m-undescribed', 's', 'wf1', NULL),
        ('z-earlier', 's', 'wf1', 'First step'),
        ('b-only', 's', 'wf2', 'Only step');
      INSERT INTO usage_events (id, session_id, timestamp, model, estimated_cost_usd, agent_id, workflow_id) VALUES
        ('e1', 's', '2026-11-20T10:00:00Z', 'm', 1, 'm-undescribed', 'wf1'),
        ('e2', 's', '2026-11-20T10:05:00Z', 'm', 1, 'z-earlier', 'wf1'),
        ('e3', 's', '2026-11-20T10:10:00Z', 'm', 1, 'a-later', 'wf1'),
        ('e4', 's', '2026-11-20T09:00:00Z', 'm', 1, 'a-later', NULL),
        ('e5', 's', '2026-11-21T10:00:00Z', 'm', 1, 'b-only', 'wf2'),
        ('e6', 's', '2026-11-21T11:00:00Z', 'm', 1, 'z-earlier', 'wf1');
    `);
    // a-later's first call (e4, outside the workflow's own events) is the
    // earliest of all: the description follows an agent's first call anywhere.
    const runs = agentRuns(db, '2026-11-01T00:00:00Z').filter((r) => r.kind === 'workflow');
    assert.deepEqual(
      runs.map((r) => [r.id, r.description]).sort(),
      [['wf1', 'Second step'], ['wf2', 'Only step']]
    );
    db.exec(`DELETE FROM usage_events WHERE id = 'e4'`);
    const again = agentRuns(db, '2026-11-01T00:00:00Z').filter((r) => r.kind === 'workflow');
    assert.deepEqual(
      again.map((r) => [r.id, r.description]).sort(),
      [['wf1', 'First step'], ['wf2', 'Only step']]
    );
    db.close();
  });
});
