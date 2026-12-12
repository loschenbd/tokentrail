import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runMigrations } from '../src/db/migrations.js';
import { COSTS_CHANGED_KEY } from '../src/db/reprice.js';
import { runRollup, rollupPending, rollupShape, ROLLUP_SHAPE_KEY, type RollupSummary } from '../src/commands/rollup.js';

// The daemon's rollup redoes only the dates that writes since the last one
// touched. Triggers mark them (by UTC hour) on every table the rollup reads,
// so each case below changes one input and checks the result against a full
// rebuild of the same database.

const T0 = new Date('2026-06-10T12:00:00Z');
const minutes = (n: number) => new Date(T0.getTime() + n * 60_000);

let db: Database.Database;

function seed(): void {
  db.exec(`
    INSERT INTO work_units (id, repo, branch, feature_key, feature_name, first_seen_at, last_seen_at)
    VALUES ('w1','octo/x','feat/a','feat-a','Feature A','2026-06-01T00:00:00Z','2026-06-10T00:00:00Z');
    INSERT INTO sessions (session_id, title, first_seen_at, last_seen_at) VALUES
      ('s1','one','2026-06-01T12:00:00Z','2026-06-02T12:00:00Z'),
      ('s2','two','2026-06-03T12:00:00Z','2026-06-04T12:00:00Z'),
      ('s3','three','2026-06-05T12:00:00Z','2026-06-05T13:00:00Z');
    INSERT INTO usage_events (id, session_id, timestamp, repo, branch, model, input_tokens, output_tokens, estimated_cost_usd) VALUES
      ('e1','s1','2026-06-01T12:00:00Z','octo/x','feat/a','m',100,10,0.10),
      ('e2','s1','2026-06-02T12:00:00Z','octo/x','feat/a','m',100,10,0.20),
      ('e3','s2','2026-06-03T12:00:00Z','octo/x','feat/b','m',100,10,0.30),
      ('e4','s2','2026-06-04T12:00:00Z','octo/x','feat/b','m',100,10,0.40),
      ('e5','s3','2026-06-05T12:00:00Z','octo/y','main','m',100,10,0.50);
  `);
}

/** The local date SQLite files a UTC instant under, as the rollup does. */
function day(iso: string): string {
  return (db.prepare(`SELECT date(?, 'localtime') AS d`).get(iso) as { d: string }).d;
}

function rows(): unknown[] {
  return db
    .prepare(
      `SELECT date, feature_key, feature_name, repo, branches, total_input_tokens, total_output_tokens,
              total_cost_usd, sessions_count, commit_summary, session_ids
       FROM feature_rollups ORDER BY date, feature_key`
    )
    .all();
}

function dirty(): string[] {
  return (db.prepare(`SELECT hour FROM rollup_dirty ORDER BY hour`).all() as Array<{ hour: string }>).map((r) => r.hour);
}

const quiet = async (f: () => Promise<RollupSummary>): Promise<RollupSummary> => {
  const log = console.log;
  console.log = () => {};
  try {
    return await f();
  } finally {
    console.log = log;
  }
};
const rollup = (o: { full?: boolean; now?: Date } = {}) => quiet(() => runRollup({ cluster: false, now: T0, ...o }));

beforeEach(async () => {
  db = new Database(':memory:');
  runMigrations(db);
  const dbModule = await import('../src/db/db.js');
  (dbModule as any)._setDbForTest?.(db);
  seed();
});

afterEach(async () => {
  const dbModule = await import('../src/db/db.js');
  (dbModule as any)._setDbForTest?.(null);
  db.close();
});

describe('incremental rollup', () => {
  test('the first rollup rebuilds every date and clears the marks', async () => {
    assert.ok(dirty().length > 0, 'the seed marked its hours');
    const r = await rollup();
    assert.deepEqual(r.scope, { full: true, reason: 'first' });
    assert.deepEqual(dirty(), []);
    assert.equal(rows().length, 5);
  });

  test('a new event redoes its own date and leaves the others alone', async () => {
    await rollup();
    const first = day('2026-06-01T12:00:00Z');
    // A sentinel on a date nothing touches: an incremental run must not rewrite it.
    db.prepare(`UPDATE feature_rollups SET total_cost_usd = 99 WHERE date = ?`).run(first);
    db.exec(`INSERT INTO usage_events (id, session_id, timestamp, repo, branch, model, estimated_cost_usd)
             VALUES ('e6','s3','2026-06-05T12:30:00Z','octo/y','main','m',0.25)`);
    assert.equal(rollupPending(db), true);

    const r = await rollup({ now: minutes(1) });
    assert.deepEqual(r.scope, { full: false, dates: [day('2026-06-05T12:30:00Z')] });
    assert.equal(rollupPending(db), false);
    const cost = (d: string) =>
      (db.prepare(`SELECT SUM(total_cost_usd) AS c FROM feature_rollups WHERE date = ?`).get(d) as { c: number }).c;
    assert.equal(cost(day('2026-06-05T12:00:00Z')), 0.75);
    assert.equal(cost(first), 99, 'the untouched date kept its row');

    await rollup({ full: true, now: minutes(2) });
    assert.equal(cost(first), 0.1);
  });

  // One input changed per case; the incremental result must equal a full rebuild.
  const changes: Array<{ name: string; sql: string }> = [
    { name: 'an event moved to another day', sql: `UPDATE usage_events SET timestamp = '2026-06-03T13:00:00Z' WHERE id = 'e1'` },
    {
      name: 'an event relabelled by mainline inference',
      sql: `UPDATE usage_events SET inferred_feature_key = 'menubar', inferred_feature_name = 'Menubar' WHERE id = 'e3'`,
    },
    { name: 'an event re-priced', sql: `UPDATE usage_events SET output_tokens = 20, estimated_cost_usd = 0.35 WHERE id = 'e2'` },
    { name: 'an event deleted', sql: `DELETE FROM usage_events WHERE id = 'e5'` },
    { name: 'a repo renamed by the identity heal', sql: `UPDATE usage_events SET repo = 'octo/z' WHERE repo = 'octo/y'` },
    { name: "a hook snapshot sets a session's branch", sql: `UPDATE usage_events SET branch = 'feat/a' WHERE session_id = 's2'` },
    {
      name: 'a branch gains its work unit',
      sql: `INSERT INTO work_units (id, repo, branch, feature_key, feature_name, first_seen_at, last_seen_at)
            VALUES ('w2','octo/x','feat/b','feat-b','Feature B','2026-06-03T00:00:00Z','2026-06-04T00:00:00Z')`,
    },
    { name: 'a work unit renamed from its PR', sql: `UPDATE work_units SET feature_name = 'Feature A, the PR' WHERE id = 'w1'` },
    { name: 'a work unit deleted', sql: `DELETE FROM work_units WHERE id = 'w1'` },
    {
      name: 'a session labelled',
      sql: `UPDATE sessions SET feature_override = 'label', feature_override_name = 'Label' WHERE session_id = 's2'`,
    },
    {
      name: 'a labelled session arriving',
      sql: `INSERT INTO sessions (session_id, title, first_seen_at, last_seen_at, feature_override, feature_override_name)
            VALUES ('s4','four','2026-06-06T12:00:00Z','2026-06-06T12:00:00Z','label','Label');
            INSERT INTO usage_events (id, session_id, timestamp, model, estimated_cost_usd)
            VALUES ('e7','s4','2026-06-06T12:00:00Z','m',0.6)`,
    },
    {
      name: 'a commit linked to a session',
      sql: `INSERT INTO session_commits (session_id, commit_sha, subject, authored_at)
            VALUES ('s1','abc1234','Add the trail map','2026-06-02T11:00:00Z')`,
    },
  ];
  for (const c of changes) {
    test(`${c.name}: redone dates match a full rebuild`, async () => {
      await rollup();
      const before = rows();
      db.exec(c.sql);
      const r = await rollup({ now: minutes(1) });
      assert.equal(r.scope.full, false, `${c.name} should not need a full rebuild`);
      const incremental = rows();
      assert.notDeepEqual(incremental, before, 'the change moved the rollup');
      await rollup({ full: true, now: minutes(2) });
      assert.deepEqual(incremental, rows());
    });
  }

  test('a commit summary follows its session onto every date it ran', async () => {
    await rollup();
    db.exec(`INSERT INTO session_commits (session_id, commit_sha, subject, authored_at)
             VALUES ('s1','abc1234','Add the trail map','2026-06-02T11:00:00Z')`);
    const r = await rollup({ now: minutes(1) });
    assert.deepEqual(r.scope, { full: false, dates: [day('2026-06-01T12:00:00Z'), day('2026-06-02T12:00:00Z')].sort() });
  });

  test('writes that change nothing the rollup reads mark nothing', async () => {
    await rollup();
    db.exec(`
      UPDATE usage_events SET project_dir = project_dir, branch = branch;
      UPDATE usage_events SET tool_outcome = 1, speed = 'fast' WHERE id = 'e1';
      UPDATE work_units SET last_seen_at = '2026-06-11T00:00:00Z', github_enriched_at = '2026-06-11T00:00:00Z';
      UPDATE sessions SET title = 'renamed', last_seen_at = '2026-06-11T00:00:00Z';
      UPDATE sessions SET feature_override = NULL WHERE feature_override IS NULL;
    `);
    assert.deepEqual(dirty(), []);
    assert.equal(rollupPending(db), false);
  });

  test('an event with a timestamp SQLite cannot read still lands, and forces a full rebuild', async () => {
    await rollup();
    db.exec(`INSERT INTO usage_events (id, session_id, timestamp, model, estimated_cost_usd)
             VALUES ('bad','s3','not a time','m',0.01)`);
    assert.ok(db.prepare(`SELECT 1 FROM usage_events WHERE id = 'bad'`).get(), 'the trigger let the insert through');
    assert.deepEqual(dirty(), ['full']);
    // A rollup can't file an undated event under any date (that predates
    // these marks), so take it out again: its delete marks 'full' too.
    db.exec(`DELETE FROM rollup_dirty; DELETE FROM usage_events WHERE id = 'bad'`);
    assert.deepEqual(dirty(), ['full']);
    const r = await rollup({ now: minutes(1) });
    assert.deepEqual(r.scope, { full: true, reason: 'unplaced' });
  });
});

describe('when the rollup rebuilds every date', () => {
  const touch = () =>
    db.exec(`INSERT INTO usage_events (id, session_id, timestamp, model, estimated_cost_usd)
             VALUES ('t${Math.random()}','s3','2026-06-05T12:45:00Z','m',0.01)`);

  test('when asked', async () => {
    await rollup();
    touch();
    assert.deepEqual((await rollup({ full: true, now: minutes(1) })).scope, { full: true, reason: 'asked' });
  });

  test('after a reprice', async () => {
    await rollup();
    db.prepare(`INSERT INTO app_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(
      COSTS_CHANGED_KEY,
      minutes(1).toISOString()
    );
    assert.equal(rollupPending(db), true);
    assert.deepEqual((await rollup({ now: minutes(2) })).scope, { full: true, reason: 'costs' });
    assert.equal(rollupPending(db), false);
  });

  test('when what the rows were built under changed (version, time zone, home, attribution config)', async () => {
    await rollup();
    db.prepare(`UPDATE app_meta SET value = 'built by another version' WHERE key = ?`).run(ROLLUP_SHAPE_KEY);
    touch();
    assert.deepEqual((await rollup({ now: minutes(1) })).scope, { full: true, reason: 'shape' });
  });

  test('at least once an hour', async () => {
    await rollup();
    touch();
    assert.equal((await rollup({ now: minutes(59) })).scope.full, false);
    touch();
    assert.deepEqual((await rollup({ now: minutes(61) })).scope, { full: true, reason: 'hourly' });
  });

  test('when writes touched more dates than a rebuild costs', async () => {
    await rollup();
    const add = db.prepare(`INSERT INTO usage_events (id, session_id, timestamp, model, estimated_cost_usd) VALUES (?, 's3', ?, 'm', 0.01)`);
    for (let i = 0; i < 40; i++) add.run(`old${i}`, new Date(Date.UTC(2026, 3, 1 + i, 12)).toISOString());
    assert.deepEqual((await rollup({ now: minutes(1) })).scope, { full: true, reason: 'many' });
  });
});

describe('rollupShape', () => {
  const parts = { version: '0.26.0', tz: 'America/Los_Angeles', home: '/Users/demo', config: { featureOverrides: {} } };

  test('changes with each thing attribution depends on', () => {
    const base = rollupShape(parts);
    assert.equal(rollupShape({ ...parts }), base);
    assert.notEqual(rollupShape({ ...parts, version: '0.26.1' }), base);
    assert.notEqual(rollupShape({ ...parts, tz: 'Europe/Berlin' }), base);
    assert.notEqual(rollupShape({ ...parts, home: '/Users/other' }), base);
    assert.notEqual(rollupShape({ ...parts, config: { featureOverrides: { 'octo/x:main': { key: 'k', name: 'n' } } } }), base);
  });

  test('is a digest: the config it covers never lands in the database as text', () => {
    const shape = rollupShape({ ...parts, config: { featureOverrides: { secretish: { key: 'k', name: 'n' } } } });
    assert.match(shape, /^[0-9a-f]{64}$/);
  });
});

describe('rollup marks in migrations', () => {
  test('running migrations again leaves one set of triggers', () => {
    const count = () =>
      (db.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'rollup_dirty_%'`).get() as { n: number }).n;
    const n = count();
    assert.ok(n >= 10, `expected the rollup triggers, found ${n}`);
    runMigrations(db);
    assert.equal(count(), n);
  });
});

describe('the rollup beside a writer', () => {
  test('a write during the rollup’s read is neither held up nor lost', async () => {
    // A file, so a second connection can write as the daemon's ingest would.
    const dir = mkdtempSync(join(tmpdir(), 'tt-rollup-writer-'));
    const path = join(dir, 'tracker.db');
    db.close();
    db = new Database(path);
    runMigrations(db);
    (await import('../src/db/db.js') as any)._setDbForTest?.(db);
    seed();
    await rollup();
    const other = new Database(path);
    other.pragma('busy_timeout = 0');
    try {
      // e6 marks the 12:00 hour of 2026-06-03; the write during the read
      // lands in that same hour, so its mark adds nothing the run could see.
      db.exec(`INSERT INTO usage_events (id, session_id, timestamp, repo, branch, model, estimated_cost_usd)
               VALUES ('e6','s2','2026-06-03T12:10:00Z','octo/x','feat/b','m',0.05)`);
      let wrote = false;
      const r = await quiet(() => runRollup({
        cluster: false, now: minutes(1),
        duringRead: () => {
          other.prepare(`INSERT INTO usage_events (id, session_id, timestamp, repo, branch, model, estimated_cost_usd)
                         VALUES ('e7','s2','2026-06-03T12:20:00Z','octo/x','feat/b','m',0.07)`).run();
          wrote = true;
        },
      }));
      assert.ok(wrote, 'the writer never waited for the rollup (busy_timeout 0)');
      assert.deepEqual(r.scope, { full: false, dates: [day('2026-06-03T12:00:00Z')] });
      const cost = (db.prepare(`SELECT SUM(total_cost_usd) AS c FROM feature_rollups WHERE date = ?`).get(day('2026-06-03T12:00:00Z')) as { c: number }).c;
      assert.equal(cost, 0.42, 'both writes counted: 0.30 + 0.05 + 0.07');
      assert.deepEqual(dirty(), []);
      const after = rows();
      await rollup({ full: true, now: minutes(2) });
      assert.deepEqual(rows(), after, 'the same as a full rebuild');
    } finally {
      other.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
