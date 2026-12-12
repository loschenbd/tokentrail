import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { isoTimestamp, localDay, localRange, localToday, nextYmd } from '../src/lib/local-day.js';
import { buildTodayVM } from '../src/dashboard/data/today.js';

// Run `fn` with the process (and so SQLite's 'localtime') in time zone `tz`.
function inZone<T>(tz: string, fn: () => T): T {
  const was = process.env.TZ;
  process.env.TZ = tz;
  try { return fn(); } finally {
    if (was === undefined) delete process.env.TZ; else process.env.TZ = was;
  }
}

describe('local-day bounds', () => {
  test('an ordinary day, west and east of UTC and on it', () => {
    inZone('UTC', () => assert.deepEqual(localDay('2026-12-11'), {
      start: '2026-12-11T00:00:00.000Z', end: '2026-12-12T00:00:00.000Z',
    }));
    inZone('America/Los_Angeles', () => assert.deepEqual(localDay('2026-12-11'), {
      start: '2026-12-11T08:00:00.000Z', end: '2026-12-12T08:00:00.000Z',
    }));
    inZone('Pacific/Auckland', () => assert.deepEqual(localDay('2026-12-11'), {
      start: '2026-12-10T11:00:00.000Z', end: '2026-12-11T11:00:00.000Z',
    }));
  });

  test('the spring-forward day is 23 hours long, the fall-back day 25', () => {
    inZone('America/Los_Angeles', () => {
      assert.deepEqual(localDay('2026-03-08'), { start: '2026-03-08T08:00:00.000Z', end: '2026-03-09T07:00:00.000Z' });
      assert.deepEqual(localDay('2026-11-01'), { start: '2026-11-01T07:00:00.000Z', end: '2026-11-02T08:00:00.000Z' });
    });
    // Santiago springs forward at midnight itself: 00:00 never happens, so
    // the day starts at 01:00 local.
    inZone('America/Santiago', () => {
      assert.equal(localDay('2026-09-06').start, '2026-09-06T04:00:00.000Z');
      assert.equal(localDay('2026-09-05').end, '2026-09-06T04:00:00.000Z');
    });
  });

  test('a span of days, and a month across a DST change', () => {
    inZone('America/Los_Angeles', () => {
      assert.deepEqual(localRange('2026-03-01', '2026-04-01'), {
        start: '2026-03-01T08:00:00.000Z', end: '2026-04-01T07:00:00.000Z',
      });
      assert.deepEqual(localRange('2026-12-11', nextYmd('2026-12-11')), localDay('2026-12-11'));
    });
  });

  // The rule the old SQL used, date(timestamp, 'localtime'), as the oracle:
  // every day of a year, in zones with DST changes at 02:00, at midnight, by
  // half an hour, and a day off UTC. A day's start is its first instant, and
  // the instant before it is the day before.
  test('matches SQLite localtime for every day of the year, in several zones', () => {
    const db = new Database(':memory:');
    const dateOf = db.prepare(`SELECT date(?, 'localtime') AS d`);
    const zones = ['UTC', 'America/Los_Angeles', 'Pacific/Auckland', 'America/Santiago',
      'Australia/Lord_Howe', 'Asia/Kolkata', 'Pacific/Kiritimati', 'America/Adak'];
    for (const tz of zones) {
      inZone(tz, () => {
        let prev = '2025-12-30';
        let ymd = '2025-12-31';
        for (let i = 0; i < 367; i++) {
          const next = nextYmd(ymd);
          const { start, end } = localDay(ymd);
          const before = new Date(Date.parse(start) - 1).toISOString();
          assert.equal((dateOf.get(start) as { d: string }).d, ymd, `${tz} ${ymd} start`);
          assert.equal((dateOf.get(before) as { d: string }).d, prev, `${tz} ${ymd} before start`);
          assert.equal(end, localDay(next).start, `${tz} ${ymd} end`);
          prev = ymd;
          ymd = next;
        }
      });
    }
    db.close();
  });

  test('today is the local date of now', () => {
    const now = new Date('2026-12-12T06:30:00.000Z');
    assert.equal(inZone('America/Los_Angeles', () => localToday(now)), '2026-12-11');
    assert.equal(inZone('Pacific/Auckland', () => localToday(now)), '2026-12-12');
    assert.equal(inZone('UTC', () => localToday(now)), '2026-12-12');
    assert.match(localToday(), /^\d{4}-\d{2}-\d{2}$/);
  });

  test('the next day is calendar math, whatever the zone', () => {
    inZone('America/Los_Angeles', () => {
      assert.equal(nextYmd('2026-03-08'), '2026-03-09');
      assert.equal(nextYmd('2026-11-01'), '2026-11-02');
      assert.equal(nextYmd('2026-12-31'), '2027-01-01');
      assert.equal(nextYmd('2028-02-28'), '2028-02-29');
    });
  });

  test('a malformed day is refused, not silently misread', () => {
    assert.throws(() => localDay('2026-3-8'), RangeError);
    assert.throws(() => localRange('2026-03-08', ''), RangeError);
    assert.throws(() => nextYmd('2026-02-30'), RangeError);
  });
});

describe('isoTimestamp', () => {
  test('leaves the forms that compare correctly against the bounds alone', () => {
    assert.equal(isoTimestamp('2026-12-11T10:00:00.123Z'), '2026-12-11T10:00:00.123Z');
    assert.equal(isoTimestamp('2026-08-01T18:02:05Z'), '2026-08-01T18:02:05Z');
  });
  test('turns anything else it can read into toISOString form, no zone read as UTC like SQLite', () => {
    assert.equal(isoTimestamp('2026-12-11T10:00:00+02:00'), '2026-12-11T08:00:00.000Z');
    assert.equal(isoTimestamp('2026-12-11T10:00:00.123456Z'), '2026-12-11T10:00:00.123Z');
    assert.equal(isoTimestamp('2026-12-11 10:00:00'), '2026-12-11T10:00:00.000Z');
    assert.equal(inZone('America/Los_Angeles', () => isoTimestamp('2026-12-11T10:00:00')), '2026-12-11T10:00:00.000Z');
    assert.equal(isoTimestamp('not a time'), 'not a time');
  });
});

// --- Guards: time filters stay index-friendly --------------------------------

const FN = String.raw`(?:date|datetime|strftime|julianday|unixepoch|substr|time)`;
const OP = String.raw`(?:=|==|!=|<>|<=|>=|<|>|\bBETWEEN\b|\bIN\b|\bLIKE\b|\bGLOB\b)`;
// A function wrapped around a timestamp column (strftime's format first is
// allowed for), e.g. date(e.timestamp, 'localtime') or strftime('%H', timestamp).
const WRAPPED = String.raw`\b${FN}\(\s*(?:'[^']*'\s*,\s*)?[\w.]*\btimestamp\b[^)]*\)`;
const FILTER_AFTER = new RegExp(`${WRAPPED}\\s*${OP}`, 'gi');
const FILTER_BEFORE = new RegExp(`${OP}\\s*${WRAPPED}`, 'gi');

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...sourceFiles(p));
    else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
}

/** Function-wrapped timestamp filters in one source text: direct, or through a
 *  constant holding the wrapped expression (const LOCAL_DAY = `date(timestamp…)`). */
function wrappedTimestampFilters(text: string): string[] {
  const hits = [...text.matchAll(FILTER_AFTER), ...text.matchAll(FILTER_BEFORE)].map((m) => m[0]);
  const consts = [...text.matchAll(new RegExp(String.raw`const\s+(\w+)\s*=\s*[\`'"]\s*${WRAPPED}\s*[\`'"]`, 'gi'))].map((m) => m[1]!);
  for (const c of consts) {
    const use = new RegExp(String.raw`\$\{${c}\}\s*${OP}|${OP}\s*\$\{${c}\}`, 'gi');
    for (const m of text.matchAll(use)) hits.push(m[0]);
  }
  return hits;
}

describe('time filters on usage_events.timestamp use its index', () => {
  test('the scan finds each form of a wrapped filter, and lets projections through', () => {
    assert.equal(wrappedTimestampFilters(`WHERE date(timestamp, 'localtime') = date('now', 'localtime')`).length, 1);
    assert.equal(wrappedTimestampFilters(`AND date(e.timestamp, 'localtime') >= ?`).length, 1);
    assert.equal(wrappedTimestampFilters(`AND date(timestamp) >= date('now', '-' || ? || ' days')`).length, 1);
    assert.equal(wrappedTimestampFilters(`WHERE date(e.timestamp, 'localtime') BETWEEN ? AND ?`).length, 1);
    assert.equal(wrappedTimestampFilters(`WHERE ? <= strftime('%Y-%m-%d', timestamp)`).length, 1);
    assert.equal(wrappedTimestampFilters("const LOCAL_DAY = `date(timestamp, 'localtime')`;\n WHERE ${LOCAL_DAY} >= ?").length, 1);
    assert.deepEqual(wrappedTimestampFilters(`SELECT date(timestamp, 'localtime') AS d, CAST(strftime('%H', timestamp, 'localtime') AS INTEGER) AS h
       FROM usage_events WHERE timestamp >= ? AND timestamp < ? GROUP BY date(e.timestamp, 'localtime'), e.repo`), []);
    assert.deepEqual(wrappedTimestampFilters(`SELECT date(MAX(e.timestamp), 'localtime') AS d`), []);
  });

  test('no source file filters on a function of timestamp', () => {
    const found: string[] = [];
    for (const file of sourceFiles(join(dirname(fileURLToPath(import.meta.url)), '..', 'src'))) {
      for (const hit of wrappedTimestampFilters(readFileSync(file, 'utf8'))) found.push(`${file.split('/src/')[1]}: ${hit}`);
    }
    assert.deepEqual(found, []);
  });

  test("Today's queries on usage_events search the timestamp index, not the table", () => {
    const db = new Database(':memory:');
    runMigrations(db);
    // The statements buildTodayVM prepares with today's bounds, as it runs them.
    const prepare = db.prepare;
    const today: string[] = [];
    Object.defineProperty(db, 'prepare', {
      configurable: true,
      value(this: Database.Database, sql: string) { if (sql.includes('@start')) today.push(sql); return prepare.call(this, sql); },
    });
    buildTodayVM(db);
    delete (db as { prepare?: unknown }).prepare;
    // Its sessions, hours, hours by project, commits, PRs and session ids.
    assert.equal(today.length, 6);
    const plan = (sql: string) =>
      (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(localDay(localToday())) as Array<{ detail: string }>).map((r) => r.detail).join(' | ');
    for (const sql of today) {
      const p = plan(sql);
      assert.match(p, /SEARCH (usage_events|ue) USING (COVERING )?INDEX idx_usage_events_timestamp \(timestamp>\? AND timestamp<\?\)/, p);
      assert.doesNotMatch(p, /SCAN (usage_events|ue)\b/, p);
    }
    // The old form scans: the check above can tell the difference.
    const old = (db.prepare(`EXPLAIN QUERY PLAN SELECT SUM(estimated_cost_usd) FROM usage_events
      WHERE date(timestamp, 'localtime') = date('now', 'localtime')`).all() as Array<{ detail: string }>).map((r) => r.detail).join();
    assert.match(old, /SCAN usage_events/);
    db.close();
  });
});
