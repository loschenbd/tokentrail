import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import type DatabaseType from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { BAND_MIN_DAYS, atHour, buildDayTrail, quantile } from '../src/dashboard/data/day-trail.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3') as typeof DatabaseType;

// A Thursday afternoon, local time. Every timestamp below is local too, so
// the tests read the same in any time zone.
const NOW = new Date(2026, 11, 10, 14, 30);
const at = (daysAgo: number, h: number, m = 30) => new Date(2026, 11, 10 - daysAgo, h, m).toISOString();

function makeDb(): DatabaseType.Database {
  const db = new Database(':memory:');
  runMigrations(db);
  return db;
}

let seq = 0;
function seed(
  db: DatabaseType.Database,
  e: {
    ts: string; usd: number; session?: string; agent?: string | null;
    input?: number; read?: number; write?: number; projectDir?: string; repo?: string | null;
  },
): void {
  db.prepare(
    `INSERT INTO usage_events (id, session_id, timestamp, model, estimated_cost_usd, repo, project_dir, agent_id,
                               input_tokens, cache_read_tokens, cache_write_tokens)
     VALUES (?, ?, ?, 'claude-fable-5', ?, ?, ?, ?, ?, ?, ?)`,
  ).run(`e${++seq}`, e.session ?? 's1', e.ts, e.usd, e.repo ?? null, e.projectDir ?? '/u/code/atlas', e.agent ?? null,
    e.input ?? 0, e.read ?? 0, e.write ?? 0);
}

function merge(db: DatabaseType.Database, session: string, repo: string, n: number, title: string, mergedAt: string | null): void {
  db.prepare(`INSERT INTO session_prs (session_id, repo, pr_number, pr_title, merged_at) VALUES (?, ?, ?, ?, ?)`)
    .run(session, repo, n, title, mergedAt);
}

describe('buildDayTrail: the running total', () => {
  test('steps: flat until a call, straight up at it, flat to now', () => {
    const db = makeDb();
    seed(db, { ts: at(0, 9, 0), usd: 2 });
    seed(db, { ts: at(0, 9, 2), usd: 1 }); // inside the same five minutes: one step
    seed(db, { ts: at(0, 11, 0), usd: 3 });
    const t = buildDayTrail(db, { now: NOW });
    assert.equal(t.totalUsd, 6);
    assert.equal(t.nowH, 14.5);
    assert.deepEqual(t.line, [[0, 0], [9, 0], [9, 3], [11, 3], [11, 6], [14.5, 6]]);
    assert.equal(t.weekday, 'Thursday');
    assert.equal(t.date, '2026-12-10');
  });

  test('yesterday and tomorrow stay off today', () => {
    const db = makeDb();
    seed(db, { ts: at(1, 23, 59), usd: 50 });
    seed(db, { ts: at(0, 10), usd: 4 });
    seed(db, { ts: at(-1, 0, 1), usd: 70 });
    assert.equal(buildDayTrail(db, { now: NOW }).totalUsd, 4);
  });

  test('hidden projects are left out of the line and the band', () => {
    const db = makeDb();
    for (const k of [1, 2, 3]) {
      seed(db, { ts: at(7 * k, 10), usd: 2 });
      seed(db, { ts: at(7 * k, 10), usd: 500, projectDir: '/u/code/secret-garden' });
    }
    seed(db, { ts: at(0, 10), usd: 4 });
    seed(db, { ts: at(0, 11), usd: 90, projectDir: '/u/code/secret-garden' });
    const t = buildDayTrail(db, { now: NOW, hidden: ['secret-garden'] });
    assert.equal(t.totalUsd, 4);
    assert.equal(t.band?.p75[24], 2);
    assert.equal(buildDayTrail(db, { now: NOW }).totalUsd, 94);
  });
});

describe('buildDayTrail: a usual same weekday', () => {
  test(`no band, usual or projection until the ledger holds ${BAND_MIN_DAYS} of them`, () => {
    const db = makeDb();
    seed(db, { ts: at(14, 10), usd: 5 }); // the ledger starts two Thursdays back
    seed(db, { ts: at(7, 10), usd: 5 });
    seed(db, { ts: at(0, 10), usd: 5 });
    const t = buildDayTrail(db, { now: NOW });
    assert.equal(t.band, null);
    assert.equal(t.usualByNow, null);
    assert.equal(t.projection, null);

    seed(db, { ts: at(21, 10), usd: 5 }); // now three
    assert.equal(buildDayTrail(db, { now: NOW }).band?.days, 3);
  });

  test('the middle half of the last eight Thursdays; a quiet one counts as $0', () => {
    const db = makeDb();
    seed(db, { ts: at(63, 10), usd: 1000 }); // nine weeks back: starts the ledger, outside the band
    for (let k = 1; k <= 7; k++) seed(db, { ts: at(7 * k, 10), usd: k }); // the 8th Thursday spends nothing
    seed(db, { ts: at(10, 10), usd: 100 }); // a Monday
    seed(db, { ts: at(0, 9), usd: 1 });
    const t = buildDayTrail(db, { now: NOW });
    assert.equal(t.band?.days, 8);
    // By midnight the eight days stand at 0..7.
    assert.equal(t.band?.p25[24], 1.75);
    assert.equal(t.band?.median[24], 3.5);
    assert.equal(t.band?.p75[24], 5.25);
    // Each spent at 10:30, so at 10:00 they all stand at $0, and at 11:00 at their totals.
    assert.equal(t.band?.p75[10], 0);
    assert.equal(t.band?.p75[11], 5.25);
    assert.equal(t.band?.p75.length, 25);
    assert.deepEqual(t.usualByNow, { low: 1.75, high: 5.25 });
  });

  test('the projection adds what a usual Thursday still spends after now', () => {
    const db = makeDb();
    for (const [k, later] of [[1, 2], [2, 4], [3, 6]] as const) {
      seed(db, { ts: at(7 * k, 9), usd: 1 });       // before 14:30: already behind them
      seed(db, { ts: at(7 * k, 16), usd: later });  // after: still to come
    }
    seed(db, { ts: at(0, 9), usd: 5 });
    const t = buildDayTrail(db, { now: NOW });
    assert.deepEqual(t.usualByNow, { low: 1, high: 1 });
    assert.deepEqual(t.projection, { usd: 9, low: 8, high: 10 });
  });
});

describe('buildDayTrail: waypoints', () => {
  test('caches rebuilt: judged per thread, the day before counts, first calls do not', () => {
    const db = makeDb();
    // Session A's main thread was last called late yesterday.
    seed(db, { ts: at(1, 23, 0), usd: 1, session: 'A', input: 1000, read: 149_000 });
    // 09:00: 200k of prompt, 180k of it written again: a rebuild, after a long idle.
    seed(db, { ts: at(0, 9, 0), usd: 3, session: 'A', input: 2000, read: 18_000, write: 180_000 });
    // 09:10: read from cache. Not one.
    seed(db, { ts: at(0, 9, 10), usd: 0.5, session: 'A', read: 205_000, write: 5000 });
    // 09:20: written again after ten minutes: a rebuild, after a short idle.
    seed(db, { ts: at(0, 9, 20), usd: 2, session: 'A', input: 1000, write: 190_000 });
    // Session B's first call ever, and a subagent's first call: nothing to lose yet.
    seed(db, { ts: at(0, 10, 0), usd: 4, session: 'B', write: 200_000 });
    seed(db, { ts: at(0, 11, 0), usd: 4, session: 'A', agent: 'ag1', write: 150_000 });
    // Too small to count.
    seed(db, { ts: at(0, 12, 0), usd: 0.2, session: 'A', write: 50_000 });

    const t = buildDayTrail(db, { now: NOW });
    const r = t.rebuilds.map((x) => ({ ...x, h: Math.round(x.h * 1000) / 1000 }));
    assert.deepEqual(r, [
      { h: 9, usd: 3, costUsd: 3, cause: 'idle_long', sessionId: 'A' },
      { h: 9.333, usd: 5.5, costUsd: 2, cause: 'idle_short', sessionId: 'A' },
    ]);
  });

  test('PRs merged today: once each, at the running total then; hidden repos left out', () => {
    const db = makeDb();
    seed(db, { ts: at(0, 9), usd: 2 });
    seed(db, { ts: at(0, 13, 30), usd: 4 });
    merge(db, 'A', 'acme/atlas', 12, 'Cache map tiles', at(0, 13, 0));
    merge(db, 'B', 'acme/atlas', 12, 'Cache map tiles', at(0, 13, 0)); // the same PR from a second session
    merge(db, 'A', 'acme/atlas', 11, 'Yesterday', at(1, 13, 0));
    merge(db, 'A', 'acme/atlas', 13, 'Still open', null);
    merge(db, 'A', 'acme/secret-garden', 5, 'Hidden', at(0, 12, 0));

    const t = buildDayTrail(db, { now: NOW, hidden: ['secret-garden'] });
    assert.deepEqual(t.merges, [{ h: 13, usd: 2, repo: 'acme/atlas', number: 12, title: 'Cache map tiles' }]);
    assert.deepEqual(buildDayTrail(db, { now: NOW }).merges.map((m) => m.number), [5, 12]);
  });

  test('without marks (the menu bar’s poll): the same trail, no merges or rebuilds looked up', () => {
    const db = makeDb();
    seed(db, { ts: at(1, 23, 0), usd: 1, session: 'A', input: 1000, read: 149_000 });
    seed(db, { ts: at(0, 9, 0), usd: 3, session: 'A', input: 2000, read: 18_000, write: 180_000 });
    seed(db, { ts: at(0, 13, 30), usd: 4 });
    merge(db, 'A', 'acme/atlas', 12, 'Cache map tiles', at(0, 13, 0));

    const full = buildDayTrail(db, { now: NOW });
    const bare = buildDayTrail(db, { now: NOW, marks: false });
    assert.ok(full.merges.length === 1 && full.rebuilds.length === 1, 'the fixture has one of each');
    assert.deepEqual(bare.merges, []);
    assert.deepEqual(bare.rebuilds, []);
    assert.deepEqual({ ...bare, merges: full.merges, rebuilds: full.rebuilds }, full);
  });
});

describe('quantile and atHour', () => {
  test('quantile interpolates between ranks', () => {
    assert.equal(quantile([], 0.5), 0);
    assert.equal(quantile([4], 0.25), 4);
    assert.equal(quantile([3, 1, 2], 0.5), 2);
    assert.equal(quantile([0, 1, 2, 3, 4, 5, 6, 7], 0.25), 1.75);
  });

  test('atHour reads between hours in a straight line, and holds at the ends', () => {
    const cum = Array.from({ length: 25 }, (_, i) => i * 2);
    assert.equal(atHour(cum, 0), 0);
    assert.equal(atHour(cum, 10.5), 21);
    assert.equal(atHour(cum, 30), 48);
    assert.equal(atHour(cum, -1), 0);
  });
});
