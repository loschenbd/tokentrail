import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { contextCostSummary, rebuildCause } from '../src/services/context-costs.js';

const k = 1000;
const NOW = new Date('2026-11-25T12:00:00.000Z');
const at = (minutesAfterWindowStart: number): string =>
  new Date(NOW.getTime() - 86_400_000 + minutesAfterWindowStart * 60_000).toISOString();

describe('rebuildCause', () => {
  const call = (minute: number, promptTokens: number) => ({ timestamp: at(minute), promptTokens });
  test('judges the gap and size change since the previous call', () => {
    assert.equal(rebuildCause(null, call(0, 150 * k)), 'idle_long');
    assert.equal(rebuildCause(call(0, 150 * k), call(61, 150 * k)), 'idle_long');
    assert.equal(rebuildCause(call(0, 150 * k), call(6, 150 * k)), 'idle_short');
    assert.equal(rebuildCause(call(0, 150 * k), call(1, 100 * k)), 'trimmed');
    assert.equal(rebuildCause(call(0, 150 * k), call(1, 140 * k)), 'other');
  });
});

describe('contextCostSummary', () => {
  let db: Database.Database;
  let n = 0;
  const insert = (
    minute: number,
    t: { read?: number; write?: number; write1h?: number; output?: number },
    thread: { session?: string; agent?: string | null } = {}
  ) =>
    db
      .prepare(
        `INSERT INTO usage_events (id, session_id, agent_id, timestamp, model, input_tokens, output_tokens,
           cache_read_tokens, cache_write_tokens, cache_write_1h_tokens, estimated_cost_usd, source)
         VALUES (?, ?, ?, ?, 'claude-opus-5-5', 0, ?, ?, ?, ?, 0, 'jsonl')`
      )
      .run(`m${n++}`, thread.session ?? 's1', thread.agent ?? null, at(minute), t.output ?? 0, t.read ?? 0, t.write ?? 0, t.write1h ?? 0);

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db);
    n = 0;
  });
  afterEach(() => db.close());

  test('splits spend into token kinds and context bands', () => {
    insert(0, { read: 300 * k });            // 300k of cache reads at $0.20/M: $0.06
    insert(1, { read: 40 * k, output: 10 * k }); // $0.008 reads + $0.20 output
    insert(2, { write: 20 * k });            // a 5-minute write at $5/M: $0.10
    const s = contextCostSummary(db, { days: 1, top: 5, now: NOW });
    assert.equal(s.calls, 3);
    assert.ok(Math.abs(s.parts.cacheRead - 0.068) < 1e-9);
    assert.ok(Math.abs(s.parts.output - 0.2) < 1e-9);
    assert.ok(Math.abs(s.parts.cacheWrite5m - 0.1) < 1e-9);
    assert.ok(Math.abs(s.total - 0.368) < 1e-9);
    const band = (label: string) => s.bands.find((b) => b.label === label)!;
    assert.equal(band('under 50k').calls, 2);
    assert.equal(band('200k–400k').calls, 1);
    assert.ok(Math.abs(band('200k–400k').cacheReadCost - 0.06) < 1e-9);
    // Only the 100k past 200k in the first call: a third of its $0.06.
    assert.ok(Math.abs(s.longContextReadCost - 0.02) < 1e-9);
  });

  test('finds cache rebuilds and says what preceded each, per thread', () => {
    insert(-30, { read: 140 * k });                 // before the window: sets the gap only
    insert(1, { write: 150 * k });                  // 31 min after it: 5-minute cache expired
    insert(2, { read: 150 * k, write: 2 * k });     // a normal hit
    insert(3, { write: 100 * k });                  // shrank from 152k: compacted
    insert(4, { read: 40 * k, write: 65 * k });     // no pause, no trim
    insert(200, { write: 120 * k, write1h: 120 * k }); // hours later
    insert(2.5, { write: 120 * k }, { agent: 'a1' });  // a subagent's own first call
    insert(5, { write: 90 * k });                   // under 100k: not counted
    const s = contextCostSummary(db, { days: 1, top: 5, now: NOW });
    const by = Object.fromEntries(s.rebuilds.map((r) => [r.cause, r.calls]));
    assert.deepEqual(by, { idle_long: 2, idle_short: 1, trimmed: 1, other: 1 });
    // $5/M for 5-minute writes, $8/M for 1-hour ones.
    const idleLong = s.rebuilds.find((r) => r.cause === 'idle_long')!;
    assert.ok(Math.abs(idleLong.writeCost - (0.96 + 0.6)) < 1e-9);
    assert.equal(s.sessions[0]!.rebuilds, 5);
    assert.equal(s.calls, 7);
  });

  test('ranks sessions by what context cost them, with their titles', () => {
    db.prepare(`INSERT INTO sessions (session_id, title) VALUES ('big', 'Long one')`).run();
    insert(1, { read: 300 * k }, { session: 'small' });
    insert(2, { read: 350 * k }, { session: 'big' });
    insert(3, { read: 400 * k }, { session: 'big' });
    const s = contextCostSummary(db, { days: 1, top: 1, now: NOW });
    assert.equal(s.sessions.length, 1);
    assert.deepEqual(
      { id: s.sessions[0]!.sessionId, title: s.sessions[0]!.title, calls: s.sessions[0]!.calls, peak: s.sessions[0]!.peakPromptTokens },
      { id: 'big', title: 'Long one', calls: 2, peak: 400 * k }
    );
    assert.ok(Math.abs(s.sessions[0]!.avgPromptTokens - 375 * k) < 1e-6);
  });
});
