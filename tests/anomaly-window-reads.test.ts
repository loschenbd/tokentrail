import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { agentRuns, type AgentRun } from '../src/services/agent-costs.js';
import { rebuildCalls } from '../src/services/context-costs.js';
import { retryLoops } from '../src/services/retry-loops.js';

// The anomaly pass runs in every rollup child, about once a minute while a
// session works. Its readers take a window of events (7 or 30 days). What
// costs is reading the ledger outside the window, walking the window more
// than once, and turning wide rows into JS objects; SQLite's sorting is cheap.

const NOW = new Date('2026-12-12T12:00:00.000Z');
const SINCE = new Date(NOW.getTime() - 20 * 86_400_000).toISOString();

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}

type Ev = {
  id: string; session_id: string; timestamp: string; agent_id?: string | null; workflow_id?: string | null;
  agent_type?: string | null; project_dir?: string | null; cost?: number; source?: string;
  read?: number; write?: number; outcome?: number | null;
};

function insertEvents(db: Database.Database, evs: Ev[]): void {
  const insert = db.prepare(`
    INSERT INTO usage_events (id, session_id, timestamp, model, input_tokens, output_tokens, cache_read_tokens,
      cache_write_tokens, estimated_cost_usd, source, agent_id, workflow_id, agent_type, project_dir, tool_outcome)
    VALUES (@id, @session_id, @timestamp, 'claude-opus-5-5', 0, 0, @read, @write, @cost, @source, @agent_id,
      @workflow_id, @agent_type, @project_dir, @outcome)`);
  for (const e of evs) {
    insert.run({
      agent_id: null, workflow_id: null, agent_type: null, project_dir: null, cost: 0, source: 'jsonl',
      read: 0, write: 0, outcome: null, ...e,
    });
  }
}

type Read = { sql: string; args: unknown[]; rows: number };

// Every SELECT from usage_events run while `run` runs: its SQL, arguments and
// how many rows it gave.
function eventReads(db: Database.Database, run: () => void): Read[] {
  const prepare = db.prepare.bind(db);
  const seen: Read[] = [];
  (db as unknown as { prepare: unknown }).prepare = (sql: string) => {
    const st = prepare(sql);
    return new Proxy(st, {
      get(target, key) {
        const v = Reflect.get(target, key) as unknown;
        if (typeof v !== 'function') return v;
        if (key === 'all' || key === 'get') {
          return (...args: unknown[]) => {
            const out = (v as (...a: unknown[]) => unknown).apply(target, args);
            seen.push({ sql, args, rows: Array.isArray(out) ? out.length : out === undefined ? 0 : 1 });
            return out;
          };
        }
        return (v as (...a: unknown[]) => unknown).bind(target);
      },
    });
  };
  try { run(); } finally { (db as unknown as { prepare: unknown }).prepare = prepare; }
  return seen.filter((r) => /^\s*SELECT/i.test(r.sql) && /\busage_events\b/.test(r.sql));
}

// A week with a subagent, a Workflow agent, one cache rebuild among many
// small calls, and failed tool turns.
function week(): Database.Database {
  const db = new Database(':memory:');
  runMigrations(db);
  db.exec(`INSERT INTO agents (agent_id, session_id, workflow_id, description) VALUES ('a1', 's1', 'wf1', 'Step')`);
  const t = (min: number) => new Date(NOW.getTime() - 86_400_000 + min * 60_000).toISOString();
  insertEvents(db, [
    { id: 'e1', session_id: 's1', timestamp: t(0), read: 150_000 },
    { id: 'e2', session_id: 's1', timestamp: t(60), write: 150_000 }, // an hour idle: the rebuild
    { id: 'e3', session_id: 's1', timestamp: t(61), agent_id: 'a1', workflow_id: 'wf1', outcome: 1 },
    { id: 'e4', session_id: 's1', timestamp: t(62), agent_id: 'a2', outcome: 1 },
    ...Array.from({ length: 40 }, (_, i) => ({ id: `small${i}`, session_id: 's2', timestamp: t(100 + i), read: 2_000 })),
  ]);
  return db;
}

describe('the anomaly pass reads only its window, once', () => {
  test('no reader reads every event', () => {
    const db = week();
    const since = new Date(NOW.getTime() - 7 * 86_400_000);
    const reads = eventReads(db, () => {
      agentRuns(db, since.toISOString());
      rebuildCalls(db, { since, now: NOW });
      retryLoops(db, { since, now: NOW });
    });
    assert.ok(reads.length >= 3, `the three readers ran (${reads.length} reads)`);
    for (const r of reads) {
      const aliases = new Set(['usage_events', ...[...r.sql.matchAll(/\busage_events\s+(?:AS\s+)?([a-z]\w*)/gi)].map((m) => m[1]!)]);
      const plan = (db.prepare(`EXPLAIN QUERY PLAN ${r.sql}`).all(...r.args) as Array<{ detail: string }>).map((p) => p.detail);
      assert.ok(
        !plan.some((d) => { const m = /^SCAN (\w+)/.exec(d); return !!m && aliases.has(m[1]!); }),
        `reads every event: ${r.sql.replace(/\s+/g, ' ').trim()}\n  ${plan.join(' | ')}`,
      );
    }
    db.close();
  });

  test('agentRuns walks the window once', () => {
    const db = week();
    const reads = eventReads(db, () => agentRuns(db, SINCE));
    assert.equal(reads.length, 1, reads.map((r) => r.sql.replace(/\s+/g, ' ').trim()).join('\n'));
    db.close();
  });

  test('rebuildCalls reads the pricing columns only for the rebuilds it finds', () => {
    const db = week();
    const since = new Date(NOW.getTime() - 7 * 86_400_000);
    let rebuilds = 0;
    const reads = eventReads(db, () => { rebuilds = rebuildCalls(db, { since, now: NOW }).length; });
    assert.equal(rebuilds, 1);
    const wide = reads.filter((r) => /\bmodel\b|\biterations_json\b/.test(r.sql.slice(0, r.sql.search(/\bFROM\b/i))));
    assert.ok(wide.length > 0, 'the rebuild was priced from its row');
    for (const r of wide) assert.ok(r.rows <= rebuilds, `${r.rows} rows read in full for ${rebuilds} rebuild`);
    db.close();
  });

  test('rebuildCalls judges each call against the one before it in its own thread', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    const t = (min: number) => new Date(NOW.getTime() - 3_600_000 + min * 60_000).toISOString();
    // The session's context shrinks from 150k to 100k two minutes later: a
    // trim. A subagent's call between the two isn't part of that thread.
    insertEvents(db, [
      { id: 'm1', session_id: 's', timestamp: t(0), read: 150_000 },
      { id: 'sub', session_id: 's', agent_id: 'a1', timestamp: t(1), read: 3_000 },
      { id: 'm2', session_id: 's', timestamp: t(2), write: 100_000 },
    ]);
    const calls = rebuildCalls(db, { since: new Date(NOW.getTime() - 86_400_000), now: NOW });
    assert.deepEqual(calls.map((c) => [c.agentId, c.at, c.cause]), [[null, t(2), 'trimmed']]);
    db.close();
  });
});

// agentRuns as it was, every aggregate in SQLite: the oracle.
function agentRunsInSqlite(db: Database.Database, since: string): AgentRun[] {
  const subagents = db.prepare(`
    SELECT 'subagent' AS kind, e.agent_id AS id, MIN(e.session_id) AS sessionId,
           date(MIN(e.timestamp), 'localtime') AS date, SUM(e.estimated_cost_usd) AS cost,
           1 AS agents, COALESCE(MAX(e.agent_type), MAX(a.agent_type)) AS agentType,
           COALESCE('/' || MAX(a.skill) || ' (forked skill)', MAX(a.description)) AS description,
           MIN(e.project_dir) AS projectDir
    FROM usage_events e LEFT JOIN agents a ON a.agent_id = e.agent_id
    WHERE e.source = 'jsonl' AND e.agent_id IS NOT NULL AND e.workflow_id IS NULL AND e.timestamp >= @since
    GROUP BY e.agent_id`).all({ since }) as AgentRun[];
  const workflows = db.prepare(`
    SELECT 'workflow' AS kind, e.workflow_id AS id, MIN(e.session_id) AS sessionId,
           date(MIN(e.timestamp), 'localtime') AS date, SUM(e.estimated_cost_usd) AS cost,
           COUNT(DISTINCT e.agent_id) AS agents, NULL AS agentType, NULL AS description,
           MIN(e.project_dir) AS projectDir
    FROM usage_events e
    WHERE e.source = 'jsonl' AND e.workflow_id IS NOT NULL AND e.timestamp >= @since
    GROUP BY e.workflow_id`).all({ since }) as AgentRun[];
  // Changed on purpose: first calls among the window's calls, where the old
  // query took them from every event in the ledger (see the last test).
  const firsts = db.prepare(`
    SELECT a.workflow_id AS workflowId, a.description AS description, MIN(f.timestamp) AS firstAt
    FROM agents a JOIN usage_events f ON f.agent_id = a.agent_id
    WHERE a.workflow_id IS NOT NULL AND a.description IS NOT NULL
      AND f.source = 'jsonl' AND f.timestamp >= @since
    GROUP BY a.agent_id`).all({ since }) as Array<{ workflowId: string; description: string; firstAt: string }>;
  const best = new Map<string, { description: string; firstAt: string }>();
  for (const f of firsts) {
    const b = best.get(f.workflowId);
    if (!b || f.firstAt < b.firstAt) best.set(f.workflowId, f);
  }
  for (const w of workflows) w.description = best.get(w.id)?.description ?? null;
  return [...subagents, ...workflows];
}

const rounded = (runs: AgentRun[]) => runs.map((r) => ({ ...r, cost: Math.round(r.cost * 1e9) / 1e9 }));

describe('agentRuns', () => {
  test('matches the runs SQLite aggregated, field by field and in order', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    const next = rng(3);
    const pick = <T>(xs: T[]) => xs[Math.floor(next() * xs.length)]!;
    const sinceMs = Date.parse(SINCE);
    // Agents in the window first call in it; old agents only before it.
    const agents = Array.from({ length: 40 }, (_, i) => ({
      id: `ag${String.fromCharCode(97 + (i % 26))}${i}`,
      workflow: i % 3 === 0 ? `wf${i % 7}` : null,
      old: i >= 34,
    }));
    const insertAgent = db.prepare(`INSERT INTO agents (agent_id, session_id, workflow_id, agent_type, description, skill) VALUES (?, ?, ?, ?, ?, ?)`);
    for (const a of agents) {
      if (next() < 0.15) continue; // events with no agents row
      insertAgent.run(a.id, 's1', a.workflow, pick([null, 'Explore', 'general']), pick([null, 'Read the logs', 'Write tests', 'Fix it']), pick([null, null, 'review']));
    }
    const evs: Ev[] = [];
    for (let i = 0; i < 600; i++) {
      const a = pick(agents);
      const ms = a.old ? sinceMs - 1 - Math.floor(next() * 5 * 86_400_000) : sinceMs + Math.floor(next() * 19 * 86_400_000);
      const kind = next();
      evs.push({
        id: `e${i}`,
        session_id: pick(['s1', 's2', 's3']),
        timestamp: new Date(ms).toISOString(),
        agent_id: kind < 0.9 ? a.id : null,
        workflow_id: kind < 0.9 ? a.workflow : pick(['wf0', 'wf3', null]),
        agent_type: pick([null, null, 'Explore', 'Plan']),
        project_dir: pick([null, '/a', '/b']),
        cost: Math.round(next() * 1e6) / 1e3,
        source: next() < 0.05 ? 'cursor' : 'jsonl',
      });
    }
    insertEvents(db, evs);
    const runs = agentRuns(db, SINCE);
    assert.ok(runs.filter((r) => r.kind === 'workflow').length >= 3 && runs.filter((r) => r.kind === 'subagent').length >= 10);
    assert.deepEqual(rounded(runs), rounded(agentRunsInSqlite(db, SINCE)));
    db.close();
  });

  test("a workflow run is described by its earliest agent among the window's calls", () => {
    const db = new Database(':memory:');
    runMigrations(db);
    db.exec(`
      INSERT INTO agents (agent_id, session_id, workflow_id, description) VALUES
        ('before', 's', 'wf', 'Ran before the window'),
        ('inside', 's', 'wf', 'Ran in it');`);
    insertEvents(db, [
      { id: 'e1', session_id: 's', timestamp: '2026-11-01T10:00:00.000Z', agent_id: 'before', workflow_id: 'wf' },
      { id: 'e2', session_id: 's', timestamp: '2026-12-01T10:00:00.000Z', agent_id: 'inside', workflow_id: 'wf' },
    ]);
    // Its cost, date and agents count only the window's calls, and so does
    // its description: the agent that ran only before it isn't in the run.
    const [run] = agentRuns(db, SINCE);
    assert.deepEqual([run!.id, run!.agents, run!.description], ['wf', 1, 'Ran in it']);
    db.close();
  });
});
