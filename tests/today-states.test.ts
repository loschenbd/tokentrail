import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type DatabaseType from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { runMigrations } from '../src/db/migrations.js';
import { _setDbForTest } from '../src/db/db.js';
import { _setSettingsDirForTest } from '../src/lib/settings.js';
import { resetConfigCache } from '../src/lib/config.js';
import { runRollup } from '../src/commands/rollup.js';
import { seedDemoLedger } from '../src/demo/ledger.js';
import { buildServer } from '../src/dashboard/server.js';
import { buildTodayFigures } from '../src/dashboard/data/today-figures.js';
import { buildSpendHead } from '../src/dashboard/data/spend.js';
import type { TrailHealth } from '../src/dashboard/lib/trail-health.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3') as typeof DatabaseType;

// Today's ways to have nothing to show, each on its own fictional ledger:
// nothing logged yet, nothing spent today, and a stalled capture. The fourth,
// a dashboard that doesn't answer, is the service worker's (tests/sw.test.ts).
// Then the month figure's forecast, which must be Spend's.
let app: FastifyInstance;
let dir: string;
let health: TrailHealth | null = null;
const env = process.env.TOKENTRAIL_CONFIG;

/** A fresh ledger, seeded as the demo's up to `seededAt` (none: empty), rolled up. */
async function ledger(seededAt?: Date): Promise<DatabaseType.Database> {
  const db = new Database(':memory:');
  runMigrations(db);
  if (seededAt) seedDemoLedger(db, { now: seededAt });
  _setDbForTest(db);
  const log = console.log;
  console.log = () => {};
  try {
    await runRollup({ cluster: false });
  } finally {
    console.log = log;
  }
  return db;
}

const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000);
const today = async () => (await app.inject({ url: '/' })).body;

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'tt-today-states-'));
  _setSettingsDirForTest(dir);
  writeFileSync(join(dir, 'config.json'), '{}');
  process.env.TOKENTRAIL_CONFIG = join(dir, 'config.json');
  resetConfigCache();
  app = buildServer({ defaultDays: 30, authToken: null, freshen: false, health: () => health });
});

after(async () => {
  await app.close();
  _setDbForTest(null);
  _setSettingsDirForTest(null);
  if (env === undefined) delete process.env.TOKENTRAIL_CONFIG;
  else process.env.TOKENTRAIL_CONFIG = env;
  resetConfigCache();
  rmSync(dir, { recursive: true, force: true });
});

describe('Today with nothing to show', () => {
  test('an empty ledger gets the onboarding, as Spend does', async () => {
    await ledger();
    const page = await today();
    assert.match(page, /Don't see your trail\?/);
    assert.doesNotMatch(page, /class="figs"|quiet-day/);
  });

  test('a quiet day keeps the figures and says it’s quiet', async () => {
    await ledger(daysAgo(2));
    const page = await today();
    assert.match(page, /<h1>Nothing spent yet today\.<\/h1>/);
    assert.match(page, /<section class="figs" aria-label="Key figures">/);
    assert.match(page, /class="card quiet-day"/);
    assert.doesNotMatch(page, /Don't see your trail|id="day-trail"|stall-note/);
  });

  test('a stalled capture says so above the headline, so a quiet day isn’t taken at its word', async () => {
    await ledger(daysAgo(2));
    health = {
      state: 'stalled', label: 'Capture stalled',
      issues: [{ id: 'capture-stalled', state: 'stalled', level: 'bad', label: 'Capture stalled', detail: 'No transcript has been read since 09:05.' }],
    };
    try {
      assert.match(await today(), /<p class="stall-note" role="status">Capture has stalled, so today may be missing recent work\. No transcript has been read since 09:05\.<\/p><p class="meta">[^]*<h1>Nothing spent yet today\.<\/h1>/);
    } finally {
      health = null;
    }
  });
});

describe('the month figure on Today', () => {
  test('forecasts what Spend forecasts, dated to the month’s last day', async () => {
    const now = new Date();
    const db = await ledger(now);
    const f = buildTodayFigures(db, { now });
    const spend = buildSpendHead(db, { window: { kind: 'month' }, now }).month.forecast;
    assert.ok(spend, 'the demo ledger has the history to forecast');
    const last = new Date(now.getFullYear(), now.getMonth() + 1, 0);
    const ends = `${last.getFullYear()}-${String(last.getMonth() + 1).padStart(2, '0')}-${String(last.getDate()).padStart(2, '0')}`;
    assert.deepEqual(f.month.forecast, { usd: spend.usd, lowUsd: spend.lowUsd, highUsd: spend.highUsd, ends });
    assert.match(await today(), /<em>heading for about \$[\d,.]+k? by \d{1,2} [A-Z][a-z]{2}, likely \$[\d,.]+k?–[\d,.]+k?<\/em>/);
  });
});
