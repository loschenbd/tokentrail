import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type DatabaseType from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { buildAnomalyList, muteAnomalyKind, restoreAnomaly, snoozeAnomaly } from '../src/commands/anomaly.js';
import { closeDb, getDb } from '../src/db/db.js';
import { _setSettingsDirForTest, readSettings } from '../src/lib/settings.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3') as typeof DatabaseType;

// The CLI functions call getDb() internally (a process-wide singleton that
// resolves TRACKER_DB_PATH on first use). To exercise them in tests we must
// point that env var at a real file path *before* getDb() is first invoked,
// and reuse the singleton's connection for our inserts/asserts so we're
// reading and writing the same DB.
let tmpDir: string;
let originalPath: string | undefined;

function makeDb(): DatabaseType.Database {
  closeDb();
  originalPath = process.env.TRACKER_DB_PATH;
  tmpDir = mkdtempSync(join(tmpdir(), 'tokentrail-anomaly-cli-'));
  process.env.TRACKER_DB_PATH = join(tmpDir, 'test.db');
  const db = getDb();
  runMigrations(db);
  return db;
}

function cleanupDb(): void {
  closeDb();
  if (tmpDir) {
    try {
      rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
  if (originalPath === undefined) delete process.env.TRACKER_DB_PATH;
  else process.env.TRACKER_DB_PATH = originalPath;
}

function insertAnomaly(db: DatabaseType.Database, opts: { dismissed: boolean }): number {
  // The (kind, date, feature_key, session_id) unique index requires non-null
  // feature_key when session_id is null, so vary feature_key per call.
  const r = db.prepare(
    `INSERT INTO anomalies (kind, date, feature_key, session_id, amount, baseline, multiplier, reason, dismissed_at)
     VALUES ('spike_day', '2026-06-01', 'feat-' || (abs(random()) % 1000000), NULL, 100, 30, 3.3, '$100 — 3.3×', ?)`
  ).run(opts.dismissed ? '2026-06-15T00:00:00Z' : null);
  return r.lastInsertRowid as number;
}

describe('restoreAnomaly', () => {
  let errorOutput: string[] = [];
  let logOutput: string[] = [];

  beforeEach(() => {
    process.exitCode = undefined;
    errorOutput = [];
    logOutput = [];
    const origErr = console.error;
    const origLog = console.log;
    console.error = (msg: string) => { errorOutput.push(String(msg)); };
    console.log = (msg: string) => { logOutput.push(String(msg)); };
    (globalThis as any).__restoreConsole = () => {
      console.error = origErr;
      console.log = origLog;
    };
  });

  afterEach(() => {
    (globalThis as any).__restoreConsole?.();
    // Tests that exercise the error path set process.exitCode = 1. Clear it
    // here so the test runner doesn't inherit that exit code at process end.
    process.exitCode = undefined;
    cleanupDb();
  });

  test('clears dismissed_at on a dismissed anomaly', () => {
    const db = makeDb();
    const id = insertAnomaly(db, { dismissed: true });

    restoreAnomaly(id);

    const row = db.prepare('SELECT dismissed_at FROM anomalies WHERE id = ?').get(id) as { dismissed_at: string | null };
    assert.equal(row.dismissed_at, null);
    assert.equal(process.exitCode, undefined);
    assert.ok(logOutput.some((l) => l.includes(`Restored anomaly ${id}.`)));
  });

  test('errors with exit code 1 on unknown id', () => {
    makeDb();

    restoreAnomaly(999999);

    assert.equal(process.exitCode, 1);
    assert.ok(errorOutput.some((l) => l.includes('No dismissed or snoozed anomaly with id 999999.')));
  });

  test('errors with exit code 1 on already-active anomaly', () => {
    const db = makeDb();
    const id = insertAnomaly(db, { dismissed: false });

    restoreAnomaly(id);

    assert.equal(process.exitCode, 1);
    assert.ok(errorOutput.some((l) => l.includes(`No dismissed or snoozed anomaly with id ${id}.`)));
  });

  test('also clears a snooze', () => {
    const db = makeDb();
    const id = insertAnomaly(db, { dismissed: false });
    db.prepare(`UPDATE anomalies SET snoozed_until = '2099-01-01T00:00:00Z' WHERE id = ?`).run(id);

    restoreAnomaly(id);

    const row = db.prepare('SELECT snoozed_until FROM anomalies WHERE id = ?').get(id) as { snoozed_until: string | null };
    assert.equal(row.snoozed_until, null);
    assert.equal(process.exitCode, undefined);
  });
});

describe('snooze, mute and list', () => {
  let errorOutput: string[] = [];
  let logOutput: string[] = [];
  let settingsDir: string;
  const origErr = console.error;
  const origLog = console.log;

  beforeEach(() => {
    process.exitCode = undefined;
    errorOutput = [];
    logOutput = [];
    console.error = (msg: string) => { errorOutput.push(String(msg)); };
    console.log = (msg: string) => { logOutput.push(String(msg)); };
    settingsDir = mkdtempSync(join(tmpdir(), 'tokentrail-anomaly-settings-'));
    _setSettingsDirForTest(settingsDir);
  });

  afterEach(() => {
    console.error = origErr;
    console.log = origLog;
    process.exitCode = undefined;
    _setSettingsDirForTest(null);
    rmSync(settingsDir, { recursive: true, force: true });
    cleanupDb();
  });

  test('snooze hides an active anomaly until the date, to the second', () => {
    const db = makeDb();
    const id = insertAnomaly(db, { dismissed: false });

    snoozeAnomaly(id, 3, new Date('2026-12-11T10:00:00.250Z'));

    const row = db.prepare('SELECT snoozed_until FROM anomalies WHERE id = ?').get(id) as { snoozed_until: string };
    assert.equal(row.snoozed_until, '2026-12-14T10:00:00Z');
    assert.ok(logOutput.some((l) => l.includes(`Snoozed anomaly ${id} until 2026-12-14.`)));
  });

  test('snooze refuses a dismissed anomaly and a silly length', () => {
    const db = makeDb();
    const id = insertAnomaly(db, { dismissed: true });

    snoozeAnomaly(id, 7);
    assert.equal(process.exitCode, 1);
    assert.ok(errorOutput.some((l) => l.includes(`No active anomaly with id ${id}.`)));

    process.exitCode = undefined;
    snoozeAnomaly(insertAnomaly(db, { dismissed: false }), 0);
    assert.equal(process.exitCode, 1);
    assert.ok(errorOutput.some((l) => l.includes('Snooze for 1 to 365 days.')));
  });

  test('mute and unmute a kind in settings; an unknown kind is refused', () => {
    muteAnomalyKind('cache_rebuild');
    muteAnomalyKind('spike_day');
    muteAnomalyKind('cache_rebuild');
    assert.deepEqual(readSettings().mutedAnomalyKinds, ['cache_rebuild', 'spike_day']);

    muteAnomalyKind('cache_rebuild', false);
    assert.deepEqual(readSettings().mutedAnomalyKinds, ['spike_day']);

    muteAnomalyKind('everything');
    assert.equal(process.exitCode, 1);
    assert.ok(errorOutput.some((l) => l.includes('Unknown anomaly kind: everything.')));
    assert.deepEqual(readSettings().mutedAnomalyKinds, ['spike_day']);
  });

  test('list carries severity, state, extra, fix and muted; snoozed and settled rows are left out', () => {
    const db = makeDb();
    const now = new Date('2026-12-11T12:00:00Z');
    const insert = db.prepare(
      `INSERT INTO anomalies (kind, date, feature_key, session_id, amount, baseline, multiplier, reason,
                              severity, extra_usd, evidence_json, first_seen_at, last_seen_at, snoozed_until, resolved_at)
       VALUES (@kind, '2026-12-11', @key, NULL, 12, 0.5, 25, 'r', @severity, @extra, @evidence, @first, @first, @snoozed, @resolved)`
    );
    const base = { severity: 'medium', extra: null, evidence: null, first: '2026-12-01T00:00:00Z', snoozed: null, resolved: null };
    insert.run({ ...base, kind: 'cache_rebuild', key: null, extra: 11.5, evidence: JSON.stringify({ mainCause: 'idle_short' }), first: '2026-12-11T09:00:00Z' });
    insert.run({ ...base, kind: 'spike_day', key: 'snoozed', snoozed: '2099-01-01T00:00:00Z' });
    insert.run({ ...base, kind: 'spike_day', key: 'settled', resolved: '2026-12-10T00:00:00Z' });

    const rows = buildAnomalyList(db, [], { muted: ['cache_rebuild'], now });
    assert.equal(rows.length, 1);
    const r = rows[0]!;
    assert.equal(r.kind, 'cache_rebuild');
    assert.equal(r.severity, 'medium');
    assert.equal(r.state, 'new');
    assert.equal(r.extraUsd, 11.5);
    assert.equal(r.muted, true);
    assert.match(r.fix ?? '', /Compact before a long break/);
  });
});
