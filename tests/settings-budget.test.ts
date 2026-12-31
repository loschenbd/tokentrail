import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import type DatabaseType from 'better-sqlite3';
import { buildSettingsVM } from '../src/dashboard/data/settings.js';
import { renderSettings } from '../src/dashboard/render/settings.js';
import { saveBudgetConfig,resetConfigCache } from '../src/lib/config.js';
import { buildServer } from '../src/dashboard/server.js';
import { _setDbForTest } from '../src/db/db.js';
import { _setSettingsDirForTest } from '../src/lib/settings.js';
import { runMigrations } from '../src/db/migrations.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3') as typeof DatabaseType;

let dir: string, cfg: string;
const prev = process.env.TOKENTRAIL_CONFIG;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'tt-set-')); cfg = join(dir, 'config.json');
  process.env.TOKENTRAIL_CONFIG = cfg; resetConfigCache(); });
afterEach(() => { if (prev === undefined) delete process.env.TOKENTRAIL_CONFIG; else process.env.TOKENTRAIL_CONFIG = prev;
  resetConfigCache(); rmSync(dir, { recursive: true, force: true }); });

test('settings VM pre-fills budget values from config', () => {
  writeFileSync(cfg, JSON.stringify({ monthlyBudgetUsd: 200, budgetCycleStartDay: 5, sourceBudgets: { claude: 150 } }));
  resetConfigCache();
  const vm = buildSettingsVM();
  assert.equal(vm.budget.monthlyBudgetUsd, 200);
  assert.equal(vm.budget.budgetCycleStartDay, 5);
  assert.equal(vm.budget.sourceBudgets.claude, 150);
});

test('a cap is offered only for a tool used here, or one that has a cap already', () => {
  const db = new Database(':memory:');
  runMigrations(db);
  const fields = () => [...renderSettings(buildSettingsVM(db)).matchAll(/ cap \$ <input name="(\w+)"/g)].map((m) => m[1]);
  assert.deepEqual(fields(), ['claude'], 'an empty ledger');
  const call = db.prepare(`INSERT INTO usage_events (id, session_id, timestamp, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, estimated_cost_usd, source)
    VALUES (?, 's', '2026-12-10T10:00:00.000Z', 'm', 0, 0, 0, 0, 1, ?)`);
  call.run('a', 'codex');
  assert.deepEqual(fields(), ['codex'], 'Codex alone');
  call.run('b', 'jsonl');
  db.prepare(`INSERT INTO cursor_slot_cost (at, usd, updated_at) VALUES ('2026-12-10T10:00:00.000Z', 1, 'x')`).run();
  assert.deepEqual(fields(), ['claude', 'codex', 'cursor']);
  writeFileSync(cfg, JSON.stringify({ sourceBudgets: { copilot: 10 } }));
  resetConfigCache();
  assert.deepEqual(fields(), ['claude', 'codex', 'cursor', 'copilot']);
  // The form sends only the caps it shows: one left out is left alone.
  saveBudgetConfig({ sourceBudgets: { claude: 50 } });
  resetConfigCache();
  assert.equal(buildSettingsVM(db).budget.sourceBudgets.copilot, 10);
  db.close();
});

describe('POST /api/budget', () => {
  let tmp: string;
  let testDb: DatabaseType.Database;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'td-budget-'));
    _setSettingsDirForTest(tmp);
    testDb = new Database(':memory:');
    runMigrations(testDb);
    _setDbForTest(testDb);
  });
  afterEach(() => {
    _setSettingsDirForTest(null);
    _setDbForTest(null);
    testDb.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  test('rejects out-of-range cycle day', async () => {
    const app = buildServer({ defaultDays: 30, authToken: null });
    const res = await app.inject({ method: 'POST', url: '/api/budget',
      payload: { budgetCycleStartDay: 40 } });
    assert.equal(res.statusCode, 400);
    await app.close();
  });

  test('rejects negative amounts', async () => {
    const app = buildServer({ defaultDays: 30, authToken: null });
    const res = await app.inject({ method: 'POST', url: '/api/budget',
      payload: { monthlyBudgetUsd: -5 } });
    assert.equal(res.statusCode, 400);
    await app.close();
  });

  test('saves and round-trips', async () => {
    const app = buildServer({ defaultDays: 30, authToken: null });
    const res = await app.inject({ method: 'POST', url: '/api/budget',
      payload: { monthlyBudgetUsd: 120, sourceBudgets: { cursor: 25 } } });
    assert.equal(res.statusCode, 200);
    resetConfigCache();
    const raw = JSON.parse(readFileSync(cfg, 'utf-8'));
    assert.equal(raw.monthlyBudgetUsd, 120);
    assert.equal(raw.sourceBudgets.cursor, 25);
    await app.close();
  });

  test('treats monthlyBudgetUsd 0 as no budget (matches config normalize)', async () => {
    const app = buildServer({ defaultDays: 30, authToken: null });
    const res = await app.inject({ method: 'POST', url: '/api/budget',
      payload: { monthlyBudgetUsd: 0 } });
    assert.equal(res.statusCode, 200);
    resetConfigCache();
    const raw = JSON.parse(readFileSync(cfg, 'utf-8'));
    assert.equal(raw.monthlyBudgetUsd, null);
    await app.close();
  });
});
