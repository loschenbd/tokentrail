import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { buildSources } from '../src/dashboard/data/sources.js';
import { buildDayTrail } from '../src/dashboard/data/day-trail.js';

// A daemon's first /api/today reads the ledger cold. Two of its reads walked
// table rows by the thousand: Copilot's share of the last 30 days (84,000 calls
// on the footprint's year of history, to find none) and the usual band's eight
// same weekdays. Cold, they pulled in about 5,900 pages; read from indexes
// alone, about 180. Both also run on later polls: the split on every cache
// miss, the band on every poll.

type Read = { sql: string; args: unknown[] };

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
            seen.push({ sql, args });
            return (v as (...a: unknown[]) => unknown).apply(target, args);
          };
        }
        return (v as (...a: unknown[]) => unknown).bind(target);
      },
    });
  };
  try { run(); } finally { (db as unknown as { prepare: unknown }).prepare = prepare; }
  return seen.filter((r) => /\busage_events\b/.test(r.sql));
}

function plan(db: Database.Database, r: Read): string[] {
  return (db.prepare(`EXPLAIN QUERY PLAN ${r.sql}`).all(...r.args) as Array<{ detail: string }>).map((p) => p.detail);
}

const oneLine = (sql: string) => sql.replace(/\s+/g, ' ').trim();

function ledger(): Database.Database {
  const db = new Database(':memory:');
  runMigrations(db);
  return db;
}

function insert(db: Database.Database, id: string, ts: string, usd: number, source = 'jsonl'): void {
  db.prepare(`
    INSERT INTO usage_events (id, session_id, timestamp, model, input_tokens, output_tokens, cache_read_tokens,
      cache_write_tokens, estimated_cost_usd, source)
    VALUES (?, 's', ?, ?, 0, 0, 0, 0, ?, ?)`).run(id, ts, source === 'copilot' ? 'gpt-5-mini' : 'claude-opus-5-5', usd, source);
}

function withCopilot(): Database.Database {
  const db = ledger();
  const now = Date.now();
  // Two weeks of Claude Code calls, and three Copilot ones: one today, one ten days ago, one
  // forty days ago, outside both windows.
  for (let i = 0; i < 2_000; i++) insert(db, `c${i}`, new Date(now - i * 10 * 60_000).toISOString(), 0.5);
  insert(db, 'p1', new Date(now - 60_000).toISOString(), 0.25, 'copilot');
  insert(db, 'p2', new Date(now - 10 * 86_400_000).toISOString(), 0.5, 'copilot');
  insert(db, 'p3', new Date(now - 40 * 86_400_000).toISOString(), 4, 'copilot');
  return db;
}

describe("Today's sources", () => {
  test("Copilot's and Codex's shares read those tools' calls alone, not every call in the window", () => {
    const db = withCopilot();
    const reads = eventReads(db, () => {
      buildSources(db, { days: 1, claudeUsd: 100 });
      buildSources(db, { days: 30, claudeUsd: 1_000 });
    });
    assert.equal(reads.length, 4, 'one read of the calls for each tool and window');
    for (const tool of ['copilot', 'codex']) {
      const own = reads.filter((r) => plan(db, r).some((d) => d.includes(`idx_usage_events_${tool}`)));
      assert.equal(own.length, 2, `walks other calls to find ${tool}'s:\n${reads.map((r) => `${oneLine(r.sql)}\n  ${plan(db, r).join(' | ')}`).join('\n')}`);
    }
    db.close();
  });

  test("the split is unchanged: Copilot's dollars move out of the Claude line, the total stays", () => {
    const db = withCopilot();
    // p1 falls on today unless the test runs in the minute after local midnight.
    const today = buildSources(db, { days: 1, claudeUsd: 100 });
    const month = buildSources(db, { days: 30, claudeUsd: 1_000 });
    assert.deepEqual(month.sources.map((s) => [s.key, s.usd]), [['claude', 999.25], ['copilot', 0.75]]);
    assert.equal(month.totalUsd, 1_000);
    assert.equal(today.totalUsd, 100);
    assert.ok(today.sources.find((s) => s.key === 'copilot'), 'today has a Copilot line');
    db.close();
  });
});

describe('the usual band', () => {
  // A Thursday afternoon, local time, and the three Thursdays before it.
  const NOW = new Date(2026, 11, 10, 14, 30);
  const at = (daysAgo: number, h: number) => new Date(2026, 11, 10 - daysAgo, h, 30).toISOString();

  function thursdays(): Database.Database {
    const db = ledger();
    let n = 0;
    for (const [daysAgo, usd] of [[7, 3], [14, 5], [21, 7]] as const) {
      insert(db, `m${++n}`, at(daysAgo, 9), usd);
      insert(db, `m${++n}`, at(daysAgo, 16), usd);
      // Other days' calls, which the band's reads skip.
      insert(db, `m${++n}`, at(daysAgo - 1, 12), 100);
    }
    return db;
  }

  test("reads each day's times and costs from an index, not the calls' rows", () => {
    const db = thursdays();
    const reads = eventReads(db, () => buildDayTrail(db, { now: NOW, marks: false }))
      .filter((r) => r.sql.includes("strftime('%H'"));
    assert.equal(reads.length, 3, 'one read for each band day');
    for (const r of reads) {
      const p = plan(db, r);
      assert.ok(
        p.some((d) => d.includes('COVERING INDEX idx_usage_events_timestamp_cost')),
        `reads the calls' rows: ${oneLine(r.sql)}\n  ${p.join(' | ')}`
      );
    }
    db.close();
  });

  test('the band is unchanged: three Thursdays, $6, $10 and $14 by midnight', () => {
    const db = thursdays();
    const band = buildDayTrail(db, { now: NOW, marks: false }).band;
    assert.equal(band?.days, 3);
    assert.equal(band?.median[24], 10);
    assert.equal(band?.median[12], 5); // the 9:30 call only
    db.close();
  });
});
