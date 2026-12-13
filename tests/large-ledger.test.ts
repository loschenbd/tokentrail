import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { repriceUsageEvents } from '../src/db/reprice.js';
import { LARGE_HISTORY, LARGE_PR, seedLargeHistory, type LargeHistoryShape } from '../src/demo/large-ledger.js';
import { buildPrReceipt } from '../src/dashboard/data/receipt.js';

// The footprint check's large history, at a small size: what the rollup
// and its findings read is there, priced as ingest prices it, all of it made up.

const NOW = new Date('2026-12-12T18:00:00Z');
const SMALL: LargeHistoryShape = { days: 12, recentDays: 4, recentSessions: 6, olderSessions: 2, callsPerSession: 150 };

function seeded(shape = SMALL) {
  const db = new Database(':memory:');
  runMigrations(db);
  const summary = seedLargeHistory(db, { now: NOW, shape });
  return { db, summary };
}

describe('the large made-up history', () => {
  test('its full size is a year and about 380,000 calls', () => {
    const s = LARGE_HISTORY;
    const calls = (s.recentDays * s.recentSessions + (s.days - s.recentDays) * s.olderSessions) * s.callsPerSession;
    assert.equal(s.days, 365);
    assert.equal(calls, 378_000);
    assert.equal(s.recentDays * s.recentSessions * s.callsPerSession, 76_500, 'most of the findings window is busy');
  });

  test('the counts follow the shape, and every call is in the past', () => {
    const { db, summary } = seeded();
    const sessions = SMALL.recentDays * SMALL.recentSessions + (SMALL.days - SMALL.recentDays) * SMALL.olderSessions;
    assert.equal(summary.sessions, sessions);
    assert.equal(summary.events, sessions * SMALL.callsPerSession);
    const q = db.prepare(`SELECT COUNT(*) AS n, MIN(timestamp) AS first, MAX(timestamp) AS last FROM usage_events`).get() as { n: number; first: string; last: string };
    assert.equal(q.n, summary.events);
    assert.ok(q.last < NOW.toISOString(), `last call ${q.last}`);
    assert.ok(Date.parse(q.first) > NOW.getTime() - SMALL.days * 86_400_000, `first call ${q.first}`);
    assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM session_commits`).get() as { n: number }).n, summary.commits);
  });

  test('priced as the rate book prices it: a reprice changes nothing', () => {
    const { db, summary } = seeded();
    // The seeder's own closing reprice would mend a wrong price; it must have had nothing to mend.
    assert.equal(summary.repriced, 0, 'each call priced as ingest prices it');
    assert.equal(repriceUsageEvents(db, { force: true }), 0);
    const zero = db.prepare(`SELECT COUNT(*) AS n FROM usage_events WHERE estimated_cost_usd <= 0`).get() as { n: number };
    assert.equal(zero.n, 0, 'every call costs something');
  });

  test('it holds what the rollup and the findings read', () => {
    const { db } = seeded();
    const one = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
    assert.ok(one(`SELECT COUNT(DISTINCT repo) AS n FROM usage_events`) >= 5, 'several repos');
    assert.ok(one(`SELECT COUNT(*) AS n FROM work_units`) > 10, 'branches with features');
    assert.ok(one(`SELECT COUNT(DISTINCT agent_id) AS n FROM usage_events WHERE workflow_id IS NULL AND agent_id IS NOT NULL`) > 0, 'subagents');
    assert.ok(one(`SELECT COUNT(DISTINCT workflow_id) AS n FROM usage_events`) > 0, 'Workflow runs');
    assert.ok(one(`SELECT COUNT(*) AS n FROM agents WHERE workflow_id IS NOT NULL`) > 0, 'their agents');
    assert.ok(one(`SELECT COUNT(*) AS n FROM usage_events WHERE tool_outcome = 0 AND tool_error_sig IS NOT NULL`) > 0, 'failed tool calls');
    assert.ok(one(`SELECT COUNT(*) AS n FROM usage_events WHERE cache_read_tokens > 0`) > 0, 'cache reads');
  });

  test("one long PR, worked from every recent session on a feature branch, so its page reads a month's calls", () => {
    const { db, summary } = seeded();
    const onBranches = (perDay: number) => Array.from({ length: perDay }, (_, s) => s).filter((s) => s % 3 !== 0).length;
    assert.equal(summary.prSessions, SMALL.recentDays * onBranches(SMALL.recentSessions));
    const linked = db.prepare(`SELECT COUNT(DISTINCT session_id) AS n FROM session_prs WHERE repo = ? AND pr_number = ?`)
      .get(LARGE_PR.repo, LARGE_PR.number) as { n: number };
    assert.equal(linked.n, summary.prSessions);
    // Its page has spend to show, from each of those sessions.
    const page = buildPrReceipt(db, { repo: LARGE_PR.repo, number: LARGE_PR.number });
    assert.ok(page, 'the PR has a page');
    assert.equal(page.sessions.length, summary.prSessions);
    assert.ok(page.calls > 0);
    // At full size, about as many calls as a heavy real PR's page reads.
    const s = LARGE_HISTORY;
    assert.equal(s.recentDays * onBranches(s.recentSessions) * s.callsPerSession, 49_500);
  });

  test('the same every time', () => {
    const digest = (db: Database.Database) => db.prepare(
      `SELECT COUNT(*) || ':' || SUM(estimated_cost_usd) || ':' || group_concat(id || timestamp, ',') AS d
         FROM (SELECT id, timestamp, estimated_cost_usd FROM usage_events ORDER BY id)`).get() as { d: string };
    assert.equal(digest(seeded().db).d, digest(seeded().db).d);
  });
});
