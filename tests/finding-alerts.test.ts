import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { ANOMALY_KINDS } from '../config/anomaly.js';
import { findingAlerts, FINDING_LABELS, type FindingAlert } from '../src/services/finding-alerts.js';
import { buildServer } from '../src/dashboard/server.js';
import { closeDb, getDb } from '../src/db/db.js';
import { _setSettingsDirForTest, readSettings, writeSettings } from '../src/lib/settings.js';

// The real clock, to the second: "current" (currentAnomalyPredicate) is
// judged by SQLite's own now, so a fixed date would age out of it.
const NOW = new Date(Math.floor(Date.now() / 1000) * 1000);
const at = (hoursAgo: number) => new Date(NOW.getTime() - hoursAgo * 3_600_000).toISOString().replace(/\.\d{3}Z$/, 'Z');

type Finding = {
  kind?: string;
  severity?: string | null;
  firstSeen?: string;
  raised?: string | null;
  reopened?: string | null;
  resolved?: string | null;
  dismissed?: string | null;
  snoozed?: string | null;
  feature?: string | null;
  session?: string | null;
  date?: string;
};

let seq = 0;
function insert(db: Database.Database, f: Finding = {}): number {
  seq += 1;
  const info = db.prepare(
    `INSERT INTO anomalies (kind, date, feature_key, session_id, amount, baseline, multiplier, reason,
                            severity, first_seen_at, last_seen_at, raised_at, reopened_at, resolved_at,
                            dismissed_at, snoozed_until)
     VALUES (@kind, COALESCE(@date, date('now', 'localtime')), @feature, @session, 412.5, 10, 41, @reason, @severity, @firstSeen, @firstSeen,
             @raised, @reopened, @resolved, @dismissed, @snoozed)`,
  ).run({
    kind: f.kind ?? 'runaway_agent',
    date: f.date ?? null,
    feature: f.feature ?? null,
    session: f.session ?? `secret-session-000${seq}`,
    reason: 'billing-export burned $412.50 in session secret-session-0001',
    severity: f.severity === undefined ? 'high' : f.severity,
    firstSeen: f.firstSeen ?? at(1),
    raised: f.raised ?? null,
    reopened: f.reopened ?? null,
    resolved: f.resolved ?? null,
    dismissed: f.dismissed ?? null,
    snoozed: f.snoozed ?? null,
  });
  return Number(info.lastInsertRowid);
}

describe('findingAlerts', () => {
  let db: Database.Database;
  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db);
  });
  afterEach(() => db.close());

  const alerts = (o: { muted?: string[]; hiddenKeys?: string[] } = {}): FindingAlert[] =>
    findingAlerts(db, { now: NOW, muted: o.muted ?? [], hiddenKeys: o.hiddenKeys ?? [] });

  test('a new finding is one alert, named by its id, its change and when it happened', () => {
    const id = insert(db, { firstSeen: at(2) });
    assert.deepEqual(alerts(), [{
      id: `${id}:new:${at(2)}`,
      event: 'new',
      severity: 'high',
      title: 'New finding',
      body: 'A runaway agent, high severity.',
    }]);
  });

  test('a finding that grew or came back is a new alert with a new id', () => {
    const grew = insert(db, { kind: 'spike_day', firstSeen: at(30), raised: at(3) });
    const back = insert(db, { kind: 'cache_rebuild', severity: 'medium', firstSeen: at(40), raised: at(20), reopened: at(1) });
    const byId = new Map(alerts().map((a) => [a.id, a]));
    const g = byId.get(`${grew}:raised:${at(3)}`);
    const b = byId.get(`${back}:reopened:${at(1)}`);
    assert.ok(g && b, [...byId.keys()].join(', '));
    assert.equal(g.title, 'A finding grew');
    assert.equal(g.body, 'A spending spike is now high severity.');
    assert.equal(b.title, 'A finding is back');
    assert.equal(b.body, 'Cache rebuilds, medium severity.');
    assert.equal(byId.size, 2);
  });

  test('the newest change first', () => {
    insert(db, { kind: 'spike_day', firstSeen: at(5) });
    insert(db, { kind: 'hot_session', firstSeen: at(1) });
    assert.deepEqual(alerts().map((a) => a.event + ':' + a.body.split(',')[0]), ['new:A costly session', 'new:A spending spike']);
  });

  test('private copy: no dollar figure, project, session or reason text', () => {
    insert(db, { feature: 'billing-export', firstSeen: at(1) });
    insert(db, { kind: 'burning_feature', feature: 'billing-export', severity: 'medium', firstSeen: at(30), raised: at(2) });
    const text = JSON.stringify(alerts().map((a) => [a.title, a.body]));
    assert.doesNotMatch(text, /\$|\d|billing|secret|session-000|burned/);
  });

  test('only what the menu bar counts: not low, muted, dismissed, snoozed, settled or hidden', () => {
    insert(db, { severity: 'low' });
    insert(db, { severity: null });
    insert(db, { kind: 'spike_day' });
    insert(db, { dismissed: at(0.5) });
    insert(db, { snoozed: '2099-01-01T00:00:00Z' });
    insert(db, { resolved: at(0.5) });
    insert(db, { kind: 'burning_feature', feature: 'hidden-feature' });
    assert.deepEqual(alerts({ muted: ['spike_day'], hiddenKeys: ['hidden-feature'] }), []);
    assert.equal(alerts({ hiddenKeys: ['hidden-feature'] }).length, 1, 'spike_day counts once unmuted');
  });

  test('only fresh changes: none older than a day', () => {
    insert(db, { firstSeen: at(25) });
    insert(db, { kind: 'spike_day', firstSeen: at(60), raised: at(26) });
    const fresh = insert(db, { kind: 'hot_session', firstSeen: at(23.9) });
    assert.deepEqual(alerts().map((a) => a.id), [`${fresh}:new:${at(23.9)}`]);
  });

  test('a snooze that has run out lets its finding alert again', () => {
    insert(db, { snoozed: at(1) });
    assert.equal(alerts().length, 1);
  });

  test("a kind from an older version still reads as words, not its id", () => {
    insert(db, { kind: 'feature_spike' });
    assert.deepEqual(alerts().map((a) => a.body), ['A finding, high severity.']);
  });

  test('every kind has a label, so none can slip into a notification as a bare id', () => {
    for (const k of ANOMALY_KINDS) {
      assert.match(FINDING_LABELS[k], /^[A-Z][a-z -]+$/, k);
    }
  });
});

describe('/api/today findingAlerts', () => {
  let dir: string;
  let prevDb: string | undefined;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tokentrail-finding-alerts-'));
    prevDb = process.env.TRACKER_DB_PATH;
    process.env.TRACKER_DB_PATH = join(dir, 'test.db');
    _setSettingsDirForTest(dir);
  });
  afterEach(() => {
    closeDb();
    if (prevDb === undefined) delete process.env.TRACKER_DB_PATH;
    else process.env.TRACKER_DB_PATH = prevDb;
    _setSettingsDirForTest(null);
    rmSync(dir, { recursive: true, force: true });
  });

  async function today(): Promise<{ findingAlerts: FindingAlert[]; anomalyCount: number }> {
    const app = buildServer({ defaultDays: 30, authToken: null, freshen: false, now: () => NOW.getTime() });
    try {
      return JSON.parse((await app.inject({ url: '/api/today' })).body);
    } finally {
      await app.close();
    }
  }

  test('lists current changes, on by default, and none once alerts.findings is off', async () => {
    const id = insert(getDb(), { firstSeen: at(1) });
    const on = await today();
    assert.deepEqual(on.findingAlerts.map((a) => a.id), [`${id}:new:${at(1)}`]);
    assert.equal(readSettings().alerts.findings, true);
    writeSettings({ ...readSettings(), alerts: { ...readSettings().alerts, findings: false } });
    const off = await today();
    assert.deepEqual(off.findingAlerts, []);
    assert.equal(off.anomalyCount, 1, 'the count is not a notification setting');
  });

  test('muted kinds and hidden projects stay out', async () => {
    insert(getDb(), { kind: 'spike_day', firstSeen: at(1) });
    insert(getDb(), { kind: 'burning_feature', feature: 'garden-gate', firstSeen: at(1) });
    getDb().prepare(
      `INSERT INTO feature_rollups (id, date, feature_key, feature_name, repo, total_cost_usd, sessions_count)
       VALUES ('r1', date('now', 'localtime'), 'garden-gate', 'garden-gate', 'acme/secret-garden', 5, 1)`,
    ).run();
    assert.equal((await today()).findingAlerts.length, 2);
    writeSettings({ ...readSettings(), mutedAnomalyKinds: ['spike_day'], hiddenProjects: ['secret-garden'] });
    assert.deepEqual((await today()).findingAlerts, []);
  });
});
