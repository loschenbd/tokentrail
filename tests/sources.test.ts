import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { buildSources } from '../src/dashboard/data/sources.js';

function seedCursorDay(db: Database.Database, date: string, usd: number) {
  db.prepare(`INSERT INTO cursor_daily_cost (date, usd, updated_at) VALUES (?, ?, '2026-07-24')`).run(date, usd);
}

describe('buildSources', () => {
  test('combines claude (passed in) + cursor (daily rollup); lines only in extra', () => {
    const db = new Database(':memory:'); runMigrations(db);
    const today = (db.prepare(`SELECT date('now','localtime') AS d`).get() as { d: string }).d;
    seedCursorDay(db, today, 4.5);
    db.prepare(`INSERT INTO cursor_code_attribution
      (commit_hash, repo, branch, ai_lines, composer_lines, tab_lines, human_lines, scored_at)
      VALUES ('h','local/p','main', 900, 900, 0, 10, 1)`).run();

    const out = buildSources(db, { days: 1, claudeUsd: 9 });
    assert.equal(out.totalUsd, 13.5);                 // 9 + 4.5, dollars only
    const cursor = out.sources.find((s) => s.key === 'cursor')!;
    assert.equal(cursor.usd, 4.5);
    assert.equal(cursor.extra?.aiLines, 900);         // lines in extra, NOT in totalUsd
    const claude = out.sources.find((s) => s.key === 'claude')!;
    assert.equal(claude.usd, 9);
  });

  // The window's first day is a local day, so a Copilot call counts by the
  // local day it was made on, not its UTC date. `now` is real here, so each
  // call is placed relative to local midnight today.
  test('the Copilot split counts local days, east and west of UTC', () => {
    const was = process.env.TZ;
    // A $2 Copilot call at local hh:mm, `dayOffset` days from today, in zone `tz`;
    // what today's Copilot line comes to.
    const todaysCopilot = (tz: string, dayOffset: number, h: number, m: number) => {
      process.env.TZ = tz;
      const n = new Date();
      const at = new Date(n.getFullYear(), n.getMonth(), n.getDate() + dayOffset, h, m).toISOString();
      const db = new Database(':memory:'); runMigrations(db);
      db.prepare(`INSERT INTO usage_events (id, session_id, timestamp, model, estimated_cost_usd, source)
                  VALUES ('c','s',?,'gpt',2,'copilot')`).run(at);
      return buildSources(db, { days: 1, claudeUsd: 9 }).sources.find((s) => s.key === 'copilot')?.usd ?? 0;
    };
    try {
      // Auckland: 00:30 today, local, is still yesterday in UTC. It's today's.
      assert.equal(todaysCopilot('Pacific/Auckland', 0, 0, 30), 2);
      // Los Angeles: 23:30 yesterday, local, is already today in UTC. It isn't today's.
      assert.equal(todaysCopilot('America/Los_Angeles', -1, 23, 30), 0);
    } finally {
      if (was === undefined) delete process.env.TZ; else process.env.TZ = was;
    }
  });

  test('omits cursor entry when there is no cursor data', () => {
    const db = new Database(':memory:'); runMigrations(db);
    const out = buildSources(db, { days: 30, claudeUsd: 12 });
    assert.equal(out.sources.length, 1);
    assert.equal(out.sources[0]!.key, 'claude');
    assert.equal(out.totalUsd, 12);
  });
});
