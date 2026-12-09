import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import type DatabaseType from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { _setDbForTest } from '../src/db/db.js';
import { _setSettingsDirForTest } from '../src/lib/settings.js';
import {
  buildFocusRows,
  focusCsv,
  localMidnightUtc,
  runExport,
  FOCUS_COLUMNS,
  FOCUS_VERSION,
  type FocusRow,
} from '../src/commands/export.js';
import { captureStdout, EVENTS, HIDDEN_PATTERN, hiddenSettingsDir, localDay, seedLedger } from './fixtures/spend-ledger.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3') as typeof DatabaseType;

const UTC_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

describe('tokentrail export --focus', () => {
  let db: DatabaseType.Database;
  let settingsDir: string;

  before(async () => {
    db = new Database(':memory:');
    runMigrations(db);
    await seedLedger(db);
    _setDbForTest(db);
    settingsDir = hiddenSettingsDir();
    _setSettingsDirForTest(settingsDir);
  });

  after(() => {
    _setDbForTest(null);
    _setSettingsDirForTest(null);
    db.close();
    rmSync(settingsDir, { recursive: true, force: true });
  });

  test('uses the FOCUS column names, with Tokentrail extras under x_', () => {
    for (const c of ['BilledCost', 'EffectiveCost', 'ListCost', 'ContractedCost', 'BillingCurrency',
      'BillingPeriodStart', 'BillingPeriodEnd', 'ChargePeriodStart', 'ChargePeriodEnd', 'ChargeCategory',
      'ChargeDescription', 'ServiceName', 'ServiceCategory', 'ServiceProviderName', 'ResourceId', 'ResourceName',
      'ConsumedQuantity', 'ConsumedUnit', 'PricingQuantity', 'PricingUnit', 'Tags']) {
      assert.ok((FOCUS_COLUMNS as readonly string[]).includes(c), c);
    }
    for (const c of FOCUS_COLUMNS) assert.match(c, /^(x_)?[A-Z][A-Za-z]+$/, c);
    assert.equal(FOCUS_VERSION, '1.5');
  });

  test('one row per day × service × model × feature, every cost the same estimate', () => {
    const rows = buildFocusRows(db, { days: 7 });
    const key = (r: FocusRow) => `${String(r.ChargePeriodStart)}|${r.ServiceName}|${r.ResourceId}|${JSON.parse(String(r.Tags)).feature}`;
    assert.equal(new Set(rows.map(key)).size, rows.length, 'no duplicate grain');
    for (const r of rows) {
      assert.equal(r.BilledCost, r.EffectiveCost);
      assert.equal(r.BilledCost, r.ListCost);
      assert.equal(r.BilledCost, r.ContractedCost);
      assert.equal(r.ChargeCategory, 'Usage');
      assert.equal(r.ServiceCategory, 'AI and Machine Learning');
      assert.equal(r.BillingCurrency, 'USD');
      assert.equal(r.ConsumedUnit, 'Tokens');
      assert.equal(r.x_Estimated, 'true');
      assert.match(String(r.ChargeDescription), /estimated/);
      for (const c of ['BillingPeriodStart', 'BillingPeriodEnd', 'ChargePeriodStart', 'ChargePeriodEnd'] as const) {
        assert.match(String(r[c]), UTC_INSTANT, c);
      }
      const hours = (Date.parse(String(r.ChargePeriodEnd)) - Date.parse(String(r.ChargePeriodStart))) / 3_600_000;
      assert.ok(hours >= 23 && hours <= 25, 'a charge period is one local day');
      assert.ok(String(r.BillingPeriodStart) <= String(r.ChargePeriodStart));
      assert.ok(String(r.BillingPeriodEnd) >= String(r.ChargePeriodEnd));
    }
    // Every event lands somewhere; nothing is hidden without a settings pattern.
    const total = rows.reduce((a, r) => a + Number(r.BilledCost), 0);
    assert.equal(Math.round(total * 100) / 100, EVENTS.reduce((a, e) => a + e.cost, 0));
  });

  test("Claude Code's transcript and hook rows merge into one service row", () => {
    const today = localMidnightUtc(localDay(new Date()));
    const opus = buildFocusRows(db, { days: 1 }).filter(
      (r) => r.ChargePeriodStart === today && r.ResourceId === 'claude-opus-5-5' && JSON.parse(String(r.Tags)).feature === 'alpha'
    );
    assert.equal(opus.length, 1);
    const r = opus[0]!;
    assert.equal(r.ServiceName, 'Claude Code');
    assert.equal(r.ServiceProviderName, 'Anthropic');
    assert.equal(r.x_Source, 'hook,jsonl');
    assert.equal(r.BilledCost, 6);
    assert.equal(r.ConsumedQuantity, 1000 + 2000 + 30000 + 4000 + 100 + 900 + 10000);
    assert.equal(r.x_InputTokens, 1100);
    assert.equal(r.x_CacheReadTokens, 40000);
    assert.equal(r.PricingUnit, '1000000 Tokens');
    assert.equal(r.PricingQuantity, Number(r.ConsumedQuantity) / 1_000_000);
    assert.equal(r.x_Sessions, 2);
    assert.deepEqual(JSON.parse(String(r.Tags)), {
      feature: 'alpha',
      feature_name: 'Alpha feature',
      project: 'widgets',
      branch: 'feat/alpha',
      repo: 'acme/widgets',
    });
  });

  test('Copilot is its own service', () => {
    const cop = buildFocusRows(db, { days: 1 }).filter((r) => r.ServiceName === 'GitHub Copilot');
    assert.equal(cop.length, 1);
    assert.equal(cop[0]!.ResourceId, 'gpt-5.4');
    assert.equal(cop[0]!.ServiceProviderName, 'GitHub');
  });

  test('hidden projects are left out', () => {
    const rows = buildFocusRows(db, { days: 7, hidden: [HIDDEN_PATTERN] });
    assert.ok(rows.length > 0);
    assert.ok(!rows.some((r) => JSON.parse(String(r.Tags)).feature === 'quiet'));
    assert.ok(!rows.some((r) => String(r.Tags).includes('hush-lab')));
  });

  test('the CSV opens with an estimated comment, then the header', () => {
    const csv = focusCsv(buildFocusRows(db, { days: 7 }), { days: 7 });
    const lines = csv.trimEnd().split('\n');
    assert.match(lines[0]!, /^# Tokentrail FOCUS 1\.5 export/);
    assert.match(lines[0]!, /estimate/);
    assert.equal(lines[1], FOCUS_COLUMNS.join(','));
    const bare = focusCsv([], { days: 7, comment: false });
    assert.equal(bare, FOCUS_COLUMNS.join(',') + '\n');
  });

  test('runExport writes the CSV to stdout and honors settings.hiddenProjects', async () => {
    const out = await captureStdout(() => runExport({ focus: true, days: 7 }));
    const lines = out.trimEnd().split('\n');
    assert.match(lines[0]!, /^# /);
    assert.equal(lines[1], FOCUS_COLUMNS.join(','));
    assert.ok(lines.length > 2);
    assert.ok(!out.includes('Quiet feature'));
  });
});
