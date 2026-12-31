import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runMigrations } from '../src/db/migrations.js';
import { _setDbForTest } from '../src/db/db.js';
import { resetConfigCache } from '../src/lib/config.js';
import { runBudget, shareOfBudget } from '../src/commands/budget.js';
import { cliUsd } from '../src/lib/cli-money.js';
import { buildBudget } from '../src/dashboard/data/budget.js';
import { addDays, localYmd, weekdayOf } from '../src/dashboard/data/spend.js';
import { captureStdout } from './fixtures/spend-ledger.js';

// `tokentrail budget` says where the cycle is heading with the dashboard's
// forecast: the figure, its likely range, or that there isn't enough history.

// The cycle resets about two weeks from today, whatever today is. On a cycle's
// last day there are no days left to be unsure of, so the range has no width.
const cycleStartDay = ((new Date().getDate() + 13) % 28) + 1;

const prev = process.env.TOKENTRAIL_CONFIG;
let dir: string;
let db: Database.Database;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tt-budget-cmd-'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ monthlyBudgetUsd: 500, budgetCycleStartDay: cycleStartDay }));
  process.env.TOKENTRAIL_CONFIG = join(dir, 'config.json');
  resetConfigCache();
  db = new Database(':memory:');
  runMigrations(db);
  _setDbForTest(db);
});

afterEach(() => {
  _setDbForTest(null);
  if (prev === undefined) delete process.env.TOKENTRAIL_CONFIG; else process.env.TOKENTRAIL_CONFIG = prev;
  resetConfigCache();
  rmSync(dir, { recursive: true, force: true });
});

// Local noon on `ymd`, as the ISO time usage_events stores.
function seed(id: string, ymd: string, usd: number) {
  db.prepare(`INSERT INTO usage_events (id, session_id, timestamp, model, estimated_cost_usd, source) VALUES (?, 's', ?, 'claude', ?, 'jsonl')`)
    .run(id, new Date(`${ymd}T12:00:00`).toISOString(), usd);
}

const usd = cliUsd;

describe('tokentrail budget', () => {
  test('the forecast and its likely range, the same figures buildBudget gives the dashboard', async () => {
    // Ten weeks of uneven weekdays and steady weekends, so the range has width.
    const today = localYmd(new Date());
    for (let i = 70; i >= 0; i--) {
      const d = addDays(today, -i);
      seed(`e${i}`, d, weekdayOf(d) >= 5 ? 4 : i % 2 ? 8 : 14);
    }
    const b = buildBudget(db, { budgetUsd: 500, cycleStartDay })!;
    assert.ok(b.projectionReliable && b.projectedLowUsd! < b.projectedHighUsd!, 'the seed gives a forecast with a range');
    const out = await captureStdout(() => runBudget());
    assert.ok(out.includes(`  On track to finish at ${usd(b.projectedUsd)}, ${shareOfBudget(b.projectedUsd, 500)}.`), out);
    assert.ok(out.includes(`  Likely ${usd(b.projectedLowUsd!)} to ${usd(b.projectedHighUsd!)}, from your usual weekdays and weekends.`), out);
    assert.doesNotMatch(out, /too early/);
  });

  test('without two weeks of history it says so', async () => {
    seed('a', localYmd(new Date()), 40);
    const out = await captureStdout(() => runBudget());
    assert.match(out, / {2}Not enough history yet to say where the cycle ends\.\n/);
    assert.doesNotMatch(out, /Likely/);
  });

  test('CSV and JSON carry the range, empty or null without a forecast', async () => {
    seed('a', localYmd(new Date()), 40);
    const csv = (await captureStdout(() => runBudget({ format: 'csv' }))).split('\n').filter((l) => l && !l.startsWith('#'));
    const header = csv[0]!.split(',');
    const row = csv[1]!.split(',');
    assert.deepEqual(header.slice(5, 9), ['projected_usd', 'projected_low_usd', 'projected_high_usd', 'projected_pct']);
    assert.deepEqual(row.slice(5, 8), ['40', '', '']);
    const json = JSON.parse(await captureStdout(() => runBudget({ format: 'json' }))) as { budget: { projectedLowUsd: number | null; projectedHighUsd: number | null } };
    assert.deepEqual([json.budget.projectedLowUsd, json.budget.projectedHighUsd], [null, null]);
  });
});
