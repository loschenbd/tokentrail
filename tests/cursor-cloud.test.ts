import { describe, test, beforeEach, afterEach } from 'node:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _setSettingsDirForTest } from '../src/lib/settings.js';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import {
  parseUsageSummary,
  fetchUsageSummary,
  sumMeteredUsd,
  fetchMeteredUsd,
  bucketMeteredByDay,
} from '../src/services/cursor-cloud.js';
import { runMigrations } from '../src/db/migrations.js';
import { runCursorUsage } from '../src/commands/cursor.js';

// cursor.com is opt-in; these tests cover what happens once it's turned on.
const CURSOR_ON_DIR = mkdtempSync(join(tmpdir(), 'tt-cursor-on-'));
writeFileSync(join(CURSOR_ON_DIR, 'settings.json'), JSON.stringify({ network: { cursorCloud: true } }));
_setSettingsDirForTest(CURSOR_ON_DIR);

describe('parseUsageSummary', () => {
  test('maps the confirmed usage-summary shape', () => {
    const out = parseUsageSummary({
      billingCycleStart: '2026-07-22T23:42:23.613Z',
      billingCycleEnd: '2026-08-22T23:42:23.613Z',
      membershipType: 'pro',
      individualUsage: {
        plan: { used: 3, limit: 500, remaining: 497, totalPercentUsed: 0.6 },
        onDemand: { enabled: false, used: 0, limit: null, remaining: null },
      },
    });
    assert.equal(out.membershipType, 'pro');
    assert.equal(out.planUsed, 3);
    assert.equal(out.planLimit, 500);
    assert.equal(out.planPctUsed, 0.6);
    assert.equal(out.ondemandEnabled, false);
    assert.equal(out.cycleStart, '2026-07-22T23:42:23.613Z');
  });
  test('garbage -> all null, no throw', () => {
    const out = parseUsageSummary(null);
    assert.equal(out.membershipType, null);
    assert.equal(out.planUsed, null);
  });
});

describe('sumMeteredUsd', () => {
  const cycleStartMs = 1000;
  test('sums chargedCents for events at/after cycle start, stops when older', () => {
    const events = [
      { timestamp: '3000', chargedCents: 950 },   // $9.50
      { timestamp: '2000', chargedCents: 50 },    // $0.50
      { timestamp: '500',  chargedCents: 999 },   // before cycle -> excluded, signals reachedCycleStart
    ];
    const r = sumMeteredUsd(events, cycleStartMs);
    assert.equal(r.usd, 10);           // 9.50 + 0.50
    assert.equal(r.scanned, 2);
    assert.equal(r.reachedCycleStart, true);
  });
  test('no pre-cycle event -> reachedCycleStart false', () => {
    const r = sumMeteredUsd([{ timestamp: '3000', chargedCents: 100 }], cycleStartMs);
    assert.equal(r.usd, 1);
    assert.equal(r.reachedCycleStart, false);
  });
});

describe('bucketMeteredByDay', () => {
  const cycleStartMs = 1000;
  test('groups chargedCents by UTC date, respects cycle boundary', () => {
    // 1_700_000_000_000 ms = 2023-11-14; 1_700_086_400_000 = 2023-11-15
    const events = [
      { timestamp: '1700086400000', chargedCents: 250 }, // day A
      { timestamp: '1700086400001', chargedCents: 150 }, // day A
      { timestamp: '1700000000000', chargedCents: 100 }, // day B
      { timestamp: '500', chargedCents: 999 },           // before cycle -> excluded, stops
    ];
    const { byDay, reachedCycleStart } = bucketMeteredByDay(events, cycleStartMs);
    const dayA = new Date(1700086400000).toISOString().slice(0, 10);
    const dayB = new Date(1700000000000).toISOString().slice(0, 10);
    assert.equal(byDay[dayA], 4);   // (250+150)/100
    assert.equal(byDay[dayB], 1);   // 100/100
    assert.equal(reachedCycleStart, true);
  });
  test('skips non-finite timestamps', () => {
    const { byDay } = bucketMeteredByDay([{ timestamp: 'x', chargedCents: 500 }], 0);
    assert.equal(Object.keys(byDay).length, 0);
  });
});

describe('fetch*', () => {
  test('fetchUsageSummary returns null on non-200', async () => {
    const f = (async () => new Response('x', { status: 401 })) as unknown as typeof fetch;
    assert.equal(await fetchUsageSummary('c', f), null);
  });
  test('fetchMeteredUsd paginates until it reaches cycle start', async () => {
    // Two distinct UTC dates across the two pages, with dayA receiving
    // contributions from BOTH pages -> proves byDay accumulates cross-page.
    const dayA = new Date(1700086400500).toISOString().slice(0, 10);
    const dayB = new Date(1700000000000).toISOString().slice(0, 10);
    const page1 = { totalUsageEventsCount: 5, usageEventsDisplay: [
      { timestamp: '1700086400500', chargedCents: 100 }, // dayA
      { timestamp: '1700086400000', chargedCents: 150 }] }; // dayA
    const page2 = { totalUsageEventsCount: 5, usageEventsDisplay: [
      { timestamp: '1700086300000', chargedCents: 200 }, // dayA (from page 2)
      { timestamp: '1700000000000', chargedCents: 300 }, // dayB
      { timestamp: '500', chargedCents: 999 }] };         // before cycle -> stops pagination
    let call = 0;
    const f = (async () => new Response(JSON.stringify(call++ === 0 ? page1 : page2),
      { status: 200 })) as unknown as typeof fetch;
    const out = await fetchMeteredUsd('c', 1000, f);
    assert.equal(out?.usd, 7.5);       // (100+150+200+300)/100 in-cycle events
    assert.equal(out?.truncated, false);
    assert.equal(out?.eventsTotal, 5);
    // dayA = (100+150 from page1) + (200 from page2) = 4.50
    assert.equal(out?.byDay[dayA], 4.5);
    // dayB = 300 from page2 only = 3.00
    assert.equal(out?.byDay[dayB], 3);
  });
});

const UTIL = { cycleStart: 'a', cycleEnd: 'b', membershipType: 'pro', planUsed: 3,
  planLimit: 500, planPctUsed: 0.6, ondemandEnabled: false, ondemandUsed: 0 };

test('runCursorUsage writes a fresh row folding both endpoints', async () => {
  const db = new Database(':memory:'); runMigrations(db);
  const r = await runCursorUsage(db, { cookie: 'c', util: UTIL as any,
    metered: { usd: 12.4, byDay: {}, eventsScanned: 210, eventsTotal: 13481, truncated: false } });
  assert.equal(r, 'updated');
  const row: any = db.prepare('SELECT * FROM cursor_usage WHERE id=1').get();
  assert.equal(row.membership_type, 'pro');
  assert.equal(row.metered_usd, 12.4);
  assert.equal(row.plan_pct_used, 0.6);
  assert.equal(row.stale, 0);
});

test('runCursorUsage marks stale + keeps last-good when fetch fails', async () => {
  const db = new Database(':memory:'); runMigrations(db);
  await runCursorUsage(db, { cookie: 'c', util: UTIL as any,
    metered: { usd: 5, byDay: {}, eventsScanned: 1, eventsTotal: 1, truncated: false } });
  const r = await runCursorUsage(db, { cookie: 'c', util: null, metered: null });
  assert.equal(r, 'stale');
  const row: any = db.prepare('SELECT metered_usd, stale FROM cursor_usage WHERE id=1').get();
  assert.equal(row.metered_usd, 5);
  assert.equal(row.stale, 1);
});

test('runCursorUsage skips with no cookie', async () => {
  const db = new Database(':memory:'); runMigrations(db);
  assert.equal(await runCursorUsage(db, { cookie: null }), 'skipped');
});

test('runCursorUsage preserves last-good metered value on a partial (metered-only) failure', async () => {
  const db = new Database(':memory:'); runMigrations(db);
  await runCursorUsage(db, { cookie: 'c', util: UTIL as any,
    metered: { usd: 12.4, byDay: {}, eventsScanned: 210, eventsTotal: 13481, truncated: false } });
  const r = await runCursorUsage(db, { cookie: 'c', util: UTIL as any, metered: null });
  assert.equal(r, 'stale');
  const row: any = db.prepare('SELECT * FROM cursor_usage WHERE id=1').get();
  // metered half is missing this run -> the last-good value must survive,
  // not be wiped to NULL by the upsert.
  assert.equal(row.metered_usd, 12.4);
  assert.equal(row.membership_type, 'pro');
  assert.equal(row.stale, 1);
});

test('runCursorUsage does not sum unbounded event history when there is no valid cycle start', async () => {
  const db = new Database(':memory:'); runMigrations(db);
  let fetchCalled = false;
  const origFetch = global.fetch;
  global.fetch = (async () => {
    fetchCalled = true;
    return new Response('{}', { status: 200 });
  }) as unknown as typeof fetch;
  try {
    // util is null (no cycleStart available) and metered is not injected ->
    // fetchMeteredUsd must never be called, since without a cycle boundary
    // it would page through and sum the entire event history.
    const r = await runCursorUsage(db, { cookie: 'c', util: null });
    assert.equal(fetchCalled, false);
    assert.equal(r, 'skipped');
    assert.equal(db.prepare('SELECT id FROM cursor_usage WHERE id=1').get(), undefined);
  } finally {
    global.fetch = origFetch;
  }
});

describe('cursor.com is opt-in', () => {
  let dir: string;
  const savedOffline = process.env.TOKENTRAIL_OFFLINE;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tt-cursor-optin-'));
    _setSettingsDirForTest(dir);
    delete process.env.TOKENTRAIL_OFFLINE;
  });
  afterEach(() => {
    _setSettingsDirForTest(CURSOR_ON_DIR);
    if (savedOffline === undefined) delete process.env.TOKENTRAIL_OFFLINE; else process.env.TOKENTRAIL_OFFLINE = savedOffline;
  });

  test('off by default: skipped before reading Cursor storage or calling cursor.com', async () => {
    const db = new Database(':memory:'); runMigrations(db);
    // No cookie is injected, so reaching deriveSessionCookie or fetch would mean the gate leaked.
    const origFetch = global.fetch;
    let fetched = false;
    global.fetch = (async () => { fetched = true; return new Response('{}'); }) as unknown as typeof fetch;
    try {
      assert.equal(await runCursorUsage(db, { util: UTIL as any, metered: null }), 'skipped');
      assert.equal(fetched, false, 'no request to cursor.com');
      assert.equal(db.prepare('SELECT id FROM cursor_usage WHERE id=1').get(), undefined, 'nothing stored');
    } finally { global.fetch = origFetch; }
  });

  test('off: figures from an earlier check are marked stale, with a note on how to turn it back on', async () => {
    const db = new Database(':memory:'); runMigrations(db);
    _setSettingsDirForTest(CURSOR_ON_DIR);
    await runCursorUsage(db, { cookie: 'c', util: UTIL as any,
      metered: { usd: 3, byDay: {}, eventsScanned: 1, eventsTotal: 1, truncated: false } });
    _setSettingsDirForTest(dir);
    const lines: string[] = [];
    const log = console.log;
    console.log = (m: string) => { lines.push(m); };
    try {
      assert.equal(await runCursorUsage(db, { cookie: 'c', util: UTIL as any }), 'skipped');
    } finally { console.log = log; }
    const row: any = db.prepare('SELECT stale, metered_usd FROM cursor_usage WHERE id=1').get();
    assert.equal(row.stale, 1);
    assert.equal(row.metered_usd, 3);
    assert.match(lines.join('\n'), /tokentrail network cursor-cloud on/);
  });

  test('`tokentrail cursor --spend` asks by name, so it runs once without the switch', async () => {
    const db = new Database(':memory:'); runMigrations(db);
    const r = await runCursorUsage(db, { cookie: 'c', util: UTIL as any,
      metered: { usd: 1, byDay: {}, eventsScanned: 1, eventsTotal: 1, truncated: false } }, { explicit: true });
    assert.equal(r, 'updated');
  });

  test('offline beats --spend', async () => {
    const db = new Database(':memory:'); runMigrations(db);
    process.env.TOKENTRAIL_OFFLINE = '1';
    assert.equal(await runCursorUsage(db, { cookie: 'c', util: UTIL as any, metered: null }, { explicit: true }), 'skipped');
  });
});
