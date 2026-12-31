import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import type DatabaseType from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { buildWhatItBuilt } from '../src/dashboard/data/what-it-built.js';
import { buildPrReceipt, buildSessionReceipt, CALLS_PER_PAGE } from '../src/dashboard/data/receipt.js';
import { buildSessionPage } from '../src/dashboard/data/session-page.js';
import { buildSessionTrail } from '../src/dashboard/data/session-trail.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3') as typeof DatabaseType;

// Spend's breakdown and a PR's page fold every call in their window or PR.
// Held all at once, a window's calls were the daemon's high-water mark: a busy
// month is tens of thousands of wide rows, and reading them took the daemon
// past 400 MB for a fold whose result is under 1 MB. So the walk goes one call
// at a time (`iterate`), and nothing here may read the calls with `all`.
// An open walk stops the connection writing (ingest shares it), so each one
// must be closed by the time the page is built.

type Use = { sql: string; method: 'all' | 'iterate' | 'get' };

/** The database, with every statement's reads recorded. */
function recorded(db: DatabaseType.Database): { db: DatabaseType.Database; uses: Use[] } {
  const uses: Use[] = [];
  const proxy = new Proxy(db, {
    get(target, key) {
      const value = Reflect.get(target, key, target) as unknown;
      if (key !== 'prepare') return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      return (sql: string) => {
        const stmt = target.prepare(sql);
        return new Proxy(stmt, {
          get(s, k) {
            const v = Reflect.get(s, k, s) as unknown;
            if (typeof v !== 'function') return v;
            const fn = (v as (...a: unknown[]) => unknown).bind(s);
            if (k === 'all' || k === 'iterate' || k === 'get') {
              return (...args: unknown[]) => {
                uses.push({ sql, method: k });
                return fn(...args);
              };
            }
            return fn;
          },
        });
      };
    },
  });
  return { db: proxy, uses };
}

/** Reads of one row per call, joined to the signals that name its feature. */
const callWalks = (uses: Use[]) =>
  uses.filter((u) => /FROM usage_events e\s+LEFT JOIN work_units w/.test(u.sql) && !/GROUP BY/i.test(u.sql) && !/e\.id = \?/.test(u.sql));

/** A read of the calls on one page, by their ids. */
const pageRead = (u: Use) => /e\.id IN \(SELECT value FROM json_each/.test(u.sql);

/** Reads of one session's calls, a row each, beyond their times alone. */
const sessionWalks = (uses: Use[]) =>
  uses.filter(
    (u) => /FROM usage_events WHERE session_id = \?/.test(u.sql) && !/^\s*SELECT timestamp FROM/.test(u.sql) && !/GROUP BY|COUNT\(|SUM\(/i.test(u.sql)
  );

const T0 = Date.now() - 3 * 3_600_000;
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();

function ledger(): DatabaseType.Database {
  const db = new Database(':memory:');
  runMigrations(db);
  const ev = db.prepare(
    `INSERT INTO usage_events (id, session_id, timestamp, model, input_tokens, output_tokens, cache_write_tokens, cache_read_tokens,
                               estimated_cost_usd, repo, branch, project_dir)
     VALUES (?, 's1', ?, 'claude-opus-5-5', 1000, 200, 300, 5000, ?, 'me/app', ?, '/work/app')`
  );
  ev.run('e1', at(0), 1, 'feat/search');
  ev.run('e2', at(10), 2, 'feat/search');
  ev.run('e3', at(20), 4, 'main');
  db.prepare(
    `INSERT INTO session_commits (session_id, commit_sha, subject, authored_at, repo, branch) VALUES ('s1', 'c1aaaaaaa', 'feat: faster search', ?, 'me/app', 'feat/search')`
  ).run(at(5));
  db.prepare(
    `INSERT INTO session_prs (session_id, repo, pr_number, pr_title, pr_state, head_branch, merged_at)
     VALUES ('s1', 'me/app', 9, 'Faster search', 'merged', 'feat/search', ?)`
  ).run(at(15));
  return db;
}

/** Throws "This database connection is busy" while a walk is left open. */
const writes = (db: DatabaseType.Database) => db.prepare(`CREATE TEMP TABLE IF NOT EXISTS probe (a)`).run();

/** The local day `ms` falls on. Until 3 a.m. the ledger's calls are yesterday's. */
const dayOf = (ms: number) => {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

describe('pages that fold every call read them one at a time', () => {
  test("Spend's breakdown walks the window's calls with iterate, never all", () => {
    const { db, uses } = recorded(ledger());
    const built = buildWhatItBuilt(db, { from: dayOf(T0), to: dayOf(Date.now()) });
    assert.equal(built.totalUsd, 7, 'the walk saw every call');
    const walks = callWalks(uses);
    assert.equal(walks.length, 1, 'one walk of the window');
    assert.deepEqual(walks.map((w) => w.method), ['iterate']);
    assert.doesNotThrow(() => writes(db), 'the walk is closed: the connection writes again');
  });

  test("a PR's page walks its sessions' calls with iterate, never all", () => {
    const { db, uses } = recorded(ledger());
    const receipt = buildPrReceipt(db, { repo: 'me/app', number: 9 });
    assert.ok(receipt, 'the PR has a page');
    const walks = callWalks(uses);
    assert.equal(walks.length, 1, 'one walk of its calls');
    assert.deepEqual(walks.map((w) => w.method), ['iterate']);
    assert.doesNotThrow(() => writes(db), 'the walk is closed: the connection writes again');
  });

  // A long session is tens of thousands of calls, and its receipt shows one
  // page of them: the rest only add to its totals.
  test("a session's receipt walks its calls with iterate, and reads whole only the page it shows", () => {
    const { db, uses } = recorded(ledger());
    const vm = buildSessionReceipt(db, 's1', {}, { page: 1 });
    assert.equal(vm?.sessionUsd, 7, 'the walk saw every call');
    assert.deepEqual(vm?.calls.map((c) => c.id), ['e1', 'e2', 'e3']);
    const walks = callWalks(uses).filter((u) => !pageRead(u));
    assert.equal(walks.length, 1, 'one walk of the session');
    assert.deepEqual(walks.map((w) => w.method), ['iterate']);
    assert.equal(callWalks(uses).filter(pageRead).length, 1, 'then one read of the page, by id');
    assert.doesNotThrow(() => writes(db), 'the walk is closed: the connection writes again');
  });

  // The session page and its Calls sheet's trail fold every call too: each
  // reads the call times first (a list of numbers), then walks the calls once.
  test("a session's page walks its calls with iterate, after reading only their times", () => {
    const base = ledger();
    const whole = buildSessionReceipt(base, 's1', {}, { page: 1 })!;
    const { db, uses } = recorded(base);
    const page = buildSessionPage(db, whole, {});
    assert.equal(page?.figures.calls, 3, 'the walk saw every call');
    assert.equal(page?.figures.usd, 7);
    assert.equal(page?.head.firstAt, at(0));
    assert.equal(page?.head.lastAt, at(20));
    const walks = sessionWalks(uses);
    assert.equal(walks.length, 1, 'one walk of the session');
    assert.deepEqual(walks.map((w) => w.method), ['iterate']);
    assert.doesNotThrow(() => writes(db), 'the walk is closed: the connection writes again');
  });

  test("a session's trail walks its calls with iterate, after reading only their times", () => {
    const { db, uses } = recorded(ledger());
    const trail = buildSessionTrail(db, 's1');
    assert.equal(trail?.calls, 3, 'the walk saw every call');
    assert.equal(trail?.usd, 7);
    assert.equal(trail?.first, at(0));
    assert.equal(trail?.last, at(20));
    const walks = sessionWalks(uses);
    assert.equal(walks.length, 1, 'one walk of the session');
    assert.deepEqual(walks.map((w) => w.method), ['iterate']);
    assert.doesNotThrow(() => writes(db), 'the walk is closed: the connection writes again');
  });

  test("a session's receipt pages as it did: the page asked for, or the last there is", () => {
    const db = ledger();
    const ev = db.prepare(
      `INSERT INTO usage_events (id, session_id, timestamp, model, input_tokens, output_tokens, cache_write_tokens, cache_read_tokens, estimated_cost_usd)
       VALUES (?, 'long', ?, 'claude-opus-5-5', 10, 2, 0, 0, 0.01)`
    );
    // Two calls a second, so many share a timestamp and the id breaks the tie.
    const n = CALLS_PER_PAGE * 2 + 7;
    const id = (i: number) => `c${String(i).padStart(4, '0')}`;
    for (let i = 0; i < n; i++) ev.run(id(i), new Date(T0 + Math.floor(i / 2) * 1000).toISOString());
    const ids = (page: number) => buildSessionReceipt(db, 'long', {}, { page })!.calls.map((c) => c.id);
    assert.deepEqual(ids(2), Array.from({ length: CALLS_PER_PAGE }, (_, i) => id(CALLS_PER_PAGE + i)));
    const last = Array.from({ length: 7 }, (_, i) => id(CALLS_PER_PAGE * 2 + i));
    assert.deepEqual(ids(3), last);
    assert.deepEqual(ids(99), last, 'past the last page: the last page');
    const vm = buildSessionReceipt(db, 'long', {}, { page: 99 })!;
    assert.equal(vm.page, 3);
    assert.equal(vm.pageCount, 3);
    assert.equal(vm.sessionCalls, n);
    assert.equal(vm.shownCalls, n);
    assert.equal(vm.firstSeen, new Date(T0).toISOString(), 'first and last come from the walk');
  });
});
