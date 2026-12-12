import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import type DatabaseType from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { buildWhatItBuilt } from '../src/dashboard/data/what-it-built.js';
import { buildPrReceipt } from '../src/dashboard/data/receipt.js';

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

const today = () => {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

describe('pages that fold every call read them one at a time', () => {
  test("Spend's breakdown walks the window's calls with iterate, never all", () => {
    const { db, uses } = recorded(ledger());
    const built = buildWhatItBuilt(db, { from: today(), to: today() });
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
});
