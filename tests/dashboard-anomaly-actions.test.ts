import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildServer } from '../src/dashboard/server.js';
import { getDb, closeDb } from '../src/db/db.js';
import { _setSettingsDirForTest, readSettings, writeSettings } from '../src/lib/settings.js';

// Test harness: each test gets its own real temp-file SQLite DB via
// TRACKER_DB_PATH (the in-memory `:memory:` route would conflict with the
// getDb() singleton). Set the env var BEFORE calling buildServer() or
// getDb() so the singleton points at the temp DB on first access.
function withTempDb(): { restore: () => void } {
  const originalPath = process.env.TRACKER_DB_PATH;
  const tmpDir = mkdtempSync(join(tmpdir(), 'tokentrail-anom-actions-'));
  process.env.TRACKER_DB_PATH = join(tmpDir, 'test.db');
  return {
    restore: () => {
      closeDb();
      if (originalPath === undefined) delete process.env.TRACKER_DB_PATH;
      else process.env.TRACKER_DB_PATH = originalPath;
    },
  };
}

function insertAnomaly(opts: { dismissed: boolean; featureKey?: string }): number {
  const db = getDb();
  const info = db.prepare(
    `INSERT INTO anomalies (kind, date, feature_key, session_id, amount, baseline, multiplier, reason, dismissed_at)
     VALUES ('feature_spike', '2026-06-16', ?, NULL, 10, 1, 10, '10x baseline', ?)`,
  ).run(opts.featureKey ?? 'feat-x', opts.dismissed ? '2026-06-16T00:00:00Z' : null);
  return Number(info.lastInsertRowid);
}

function getDismissedAt(id: number): string | null | undefined {
  const row = getDb().prepare('SELECT dismissed_at FROM anomalies WHERE id = ?').get(id) as
    | { dismissed_at: string | null }
    | undefined;
  return row ? row.dismissed_at : undefined;
}

describe('POST /api/anomalies/:id/dismiss', () => {
  test('returns 204 and sets dismissed_at when anomaly is active', async () => {
    const t = withTempDb();
    const app = buildServer({ defaultDays: 30, authToken: null });
    try {
      const id = insertAnomaly({ dismissed: false });
      assert.equal(getDismissedAt(id), null);

      const res = await app.inject({ method: 'POST', url: `/api/anomalies/${id}/dismiss` });
      assert.equal(res.statusCode, 204);

      const after = getDismissedAt(id);
      assert.ok(after, 'dismissed_at should be populated');
      assert.match(after as string, /^\d{4}-\d{2}-\d{2}/);
    } finally {
      await app.close();
      t.restore();
    }
  });

  test('returns 404 when the anomaly id does not exist', async () => {
    const t = withTempDb();
    const app = buildServer({ defaultDays: 30, authToken: null });
    try {
      const res = await app.inject({ method: 'POST', url: '/api/anomalies/9999/dismiss' });
      assert.equal(res.statusCode, 404);
    } finally {
      await app.close();
      t.restore();
    }
  });

  test('returns 409 when the anomaly is already dismissed', async () => {
    const t = withTempDb();
    const app = buildServer({ defaultDays: 30, authToken: null });
    try {
      const id = insertAnomaly({ dismissed: true });
      const before = getDismissedAt(id);

      const res = await app.inject({ method: 'POST', url: `/api/anomalies/${id}/dismiss` });
      assert.equal(res.statusCode, 409);

      // No mutation: dismissed_at unchanged.
      assert.equal(getDismissedAt(id), before);
    } finally {
      await app.close();
      t.restore();
    }
  });

  test('returns 400 for a malformed id', async () => {
    const t = withTempDb();
    const app = buildServer({ defaultDays: 30, authToken: null });
    try {
      const res = await app.inject({ method: 'POST', url: '/api/anomalies/not-a-number/dismiss' });
      assert.equal(res.statusCode, 400);
    } finally {
      await app.close();
      t.restore();
    }
  });
});

describe('POST /api/anomalies/:id/restore', () => {
  test('returns 204 and clears dismissed_at when anomaly is dismissed', async () => {
    const t = withTempDb();
    const app = buildServer({ defaultDays: 30, authToken: null });
    try {
      const id = insertAnomaly({ dismissed: true });
      assert.ok(getDismissedAt(id));

      const res = await app.inject({ method: 'POST', url: `/api/anomalies/${id}/restore` });
      assert.equal(res.statusCode, 204);

      assert.equal(getDismissedAt(id), null);
    } finally {
      await app.close();
      t.restore();
    }
  });

  test('returns 404 when the anomaly id does not exist', async () => {
    const t = withTempDb();
    const app = buildServer({ defaultDays: 30, authToken: null });
    try {
      const res = await app.inject({ method: 'POST', url: '/api/anomalies/9999/restore' });
      assert.equal(res.statusCode, 404);
    } finally {
      await app.close();
      t.restore();
    }
  });

  test('returns 409 when the anomaly is already active', async () => {
    const t = withTempDb();
    const app = buildServer({ defaultDays: 30, authToken: null });
    try {
      const id = insertAnomaly({ dismissed: false });
      assert.equal(getDismissedAt(id), null);

      const res = await app.inject({ method: 'POST', url: `/api/anomalies/${id}/restore` });
      assert.equal(res.statusCode, 409);

      assert.equal(getDismissedAt(id), null);
    } finally {
      await app.close();
      t.restore();
    }
  });

  test('returns 400 for a malformed id', async () => {
    const t = withTempDb();
    const app = buildServer({ defaultDays: 30, authToken: null });
    try {
      const res = await app.inject({ method: 'POST', url: '/api/anomalies/not-a-number/restore' });
      assert.equal(res.statusCode, 400);
    } finally {
      await app.close();
      t.restore();
    }
  });

  test('also brings back a snoozed anomaly', async () => {
    const t = withTempDb();
    const app = buildServer({ defaultDays: 30, authToken: null });
    try {
      const id = insertAnomaly({ dismissed: false });
      getDb().prepare(`UPDATE anomalies SET snoozed_until = '2099-01-01T00:00:00Z' WHERE id = ?`).run(id);
      const res = await app.inject({ method: 'POST', url: `/api/anomalies/${id}/restore` });
      assert.equal(res.statusCode, 204);
      const row = getDb().prepare('SELECT snoozed_until FROM anomalies WHERE id = ?').get(id) as { snoozed_until: string | null };
      assert.equal(row.snoozed_until, null);
    } finally {
      await app.close();
      t.restore();
    }
  });
});

describe('findings on the dashboard', () => {
  function insertFinding(o: { kind: string; extra?: number; evidence?: object; snoozed?: string; severity?: string }): number {
    const today = (getDb().prepare(`SELECT date('now','localtime') AS d`).get() as { d: string }).d;
    const info = getDb().prepare(
      `INSERT INTO anomalies (kind, date, feature_key, session_id, amount, baseline, multiplier, reason,
                              severity, extra_usd, evidence_json, first_seen_at, last_seen_at, snoozed_until)
       VALUES (?, ?, NULL, NULL, 12, 0.5, 25, 'r-' || ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%SZ','now'), strftime('%Y-%m-%dT%H:%M:%SZ','now'), ?)`,
    ).run(o.kind, today, o.kind, o.severity ?? 'medium', o.extra ?? null, o.evidence ? JSON.stringify(o.evidence) : null, o.snoozed ?? null);
    return Number(info.lastInsertRowid);
  }

  test('Worth a look shows severity, state, the fix and the sessions behind a finding', async () => {
    const t = withTempDb();
    const app = buildServer({ defaultDays: 30, authToken: null });
    try {
      insertFinding({
        kind: 'cache_rebuild', extra: 11.5,
        evidence: { mainCause: 'idle_short', sessions: [{ sessionId: 'aaaa1111-0000', rebuilds: 3, extraUsd: 8 }, { sessionId: 'bbbb2222-0000', rebuilds: 1, extraUsd: 3.5 }] },
      });
      insertFinding({ kind: 'spike_day', snoozed: '2099-01-01T00:00:00Z' });
      const page = (await app.inject({ url: '/findings' })).body;
      assert.match(page.replace(/<[^>]+>/g, ''), /Medium · new/);
      assert.match(page, /Compact before a long break/);
      assert.match(page, /href="\/session\/aaaa1111-0000"/);
      assert.match(page, /href="\/session\/bbbb2222-0000"/);
      assert.doesNotMatch(page, /data-anomaly-id="2"/, 'snoozed rows wait for Show dismissed');
      assert.match(page, /Show dismissed \(1\)/);
      const all = (await app.inject({ url: '/findings?showDismissed=1' })).body;
      assert.match(all, /snoozed to 1 Jan/);
    } finally {
      await app.close();
      t.restore();
    }
  });

  test("the menu bar leaves out kinds muted in settings.json", async () => {
    const t = withTempDb();
    const dir = mkdtempSync(join(tmpdir(), 'tokentrail-anom-settings-'));
    _setSettingsDirForTest(dir);
    const app = buildServer({ defaultDays: 30, authToken: null });
    try {
      insertFinding({ kind: 'cache_rebuild', extra: 11.5 });
      insertFinding({ kind: 'spike_day', severity: 'high' });
      const count = async () => (JSON.parse((await app.inject({ url: '/api/today' })).body) as { anomalyCount: number }).anomalyCount;
      assert.equal(await count(), 2);
      writeSettings({ ...readSettings(), mutedAnomalyKinds: ['spike_day'] });
      assert.equal(await count(), 1);
    } finally {
      await app.close();
      _setSettingsDirForTest(null);
      rmSync(dir, { recursive: true, force: true });
      t.restore();
    }
  });
});

describe('snooze and mute from the dashboard', () => {
  const NOW = Date.parse('2026-12-11T18:00:00Z');
  let dir: string;
  let t: { restore: () => void };
  beforeEach(() => {
    t = withTempDb();
    dir = mkdtempSync(join(tmpdir(), 'tokentrail-anom-mute-'));
    _setSettingsDirForTest(dir);
  });
  afterEach(() => {
    _setSettingsDirForTest(null);
    rmSync(dir, { recursive: true, force: true });
    t.restore();
  });
  const server = (authToken: string | null = null) => buildServer({ defaultDays: 30, authToken, freshen: false, now: () => NOW });
  const snoozedUntil = (id: number) =>
    (getDb().prepare('SELECT snoozed_until FROM anomalies WHERE id = ?').get(id) as { snoozed_until: string | null }).snoozed_until;

  test('snooze hides a finding for 7 days by default, or the days asked for', async () => {
    const app = server();
    try {
      const a = insertAnomaly({ dismissed: false, featureKey: 'feat-a' });
      const b = insertAnomaly({ dismissed: false, featureKey: 'feat-b' });
      assert.equal((await app.inject({ method: 'POST', url: `/api/anomalies/${a}/snooze` })).statusCode, 204);
      assert.equal(snoozedUntil(a), '2026-12-18T18:00:00Z');
      assert.equal((await app.inject({ method: 'POST', url: `/api/anomalies/${b}/snooze?days=1` })).statusCode, 204);
      assert.equal(snoozedUntil(b), '2026-12-12T18:00:00Z');
    } finally {
      await app.close();
    }
  });

  test('snooze refuses bad input and set-aside findings, and needs the session', async () => {
    const app = server();
    const locked = server('tok');
    try {
      const active = insertAnomaly({ dismissed: false, featureKey: 'feat-a' });
      const dismissed = insertAnomaly({ dismissed: true, featureKey: 'feat-b' });
      const settled = insertAnomaly({ dismissed: false, featureKey: 'feat-c' });
      getDb().prepare(`UPDATE anomalies SET resolved_at = '2026-12-10T00:00:00Z' WHERE id = ?`).run(settled);
      const post = (url: string, s = app) => s.inject({ method: 'POST', url }).then((r) => r.statusCode);
      assert.equal(await post('/api/anomalies/abc/snooze'), 400);
      assert.equal(await post(`/api/anomalies/${active}/snooze?days=0`), 400);
      assert.equal(await post(`/api/anomalies/${active}/snooze?days=366`), 400);
      assert.equal(await post(`/api/anomalies/${active}/snooze?days=2.5`), 400);
      assert.equal(await post('/api/anomalies/9999/snooze'), 404);
      assert.equal(await post(`/api/anomalies/${dismissed}/snooze`), 409);
      assert.equal(await post(`/api/anomalies/${settled}/snooze`), 409);
      assert.equal(await post(`/api/anomalies/${active}/snooze`, locked), 403);
      assert.equal(snoozedUntil(active), null);
    } finally {
      await app.close();
      await locked.close();
    }
  });

  test('mute and unmute a kind in settings.json; unknown kinds refused', async () => {
    const app = server();
    const locked = server('tok');
    try {
      const post = (url: string, s = app) => s.inject({ method: 'POST', url }).then((r) => r.statusCode);
      assert.equal(await post('/api/anomaly-kinds/spike_day/mute'), 204);
      assert.equal(await post('/api/anomaly-kinds/cache_rebuild/mute'), 204);
      assert.deepEqual(readSettings().mutedAnomalyKinds, ['cache_rebuild', 'spike_day']);
      assert.equal(await post('/api/anomaly-kinds/spike_day/unmute'), 204);
      assert.deepEqual(readSettings().mutedAnomalyKinds, ['cache_rebuild']);
      assert.equal(await post('/api/anomaly-kinds/no_such_kind/mute'), 400);
      assert.equal(await post('/api/anomaly-kinds/spike_day/toggle'), 404);
      assert.equal(await post('/api/anomaly-kinds/retry_loop/mute', locked), 403);
      assert.deepEqual(readSettings().mutedAnomalyKinds, ['cache_rebuild']);
    } finally {
      await app.close();
      await locked.close();
    }
  });

  test('Findings rows offer snooze, dismiss and mute; set-aside rows restore; muted kinds say so', async () => {
    const app = server();
    try {
      const today = (getDb().prepare(`SELECT date('now','localtime') AS d`).get() as { d: string }).d;
      const add = (kind: string, dismissed: string | null) => Number(getDb().prepare(
        `INSERT INTO anomalies (kind, date, feature_key, amount, baseline, multiplier, reason, severity, dismissed_at, first_seen_at)
         VALUES (?, ?, NULL, 12, 1, 12, 'r-' || ?, 'medium', ?, strftime('%Y-%m-%dT%H:%M:%SZ','now'))`,
      ).run(kind, today, kind, dismissed).lastInsertRowid);
      const live = add('spike_day', null);
      const quiet = add('cache_rebuild', null);
      const gone = add('hot_session', '2026-12-10T00:00:00Z');
      const legacy = add('feature_spike', null);
      writeSettings({ ...readSettings(), mutedAnomalyKinds: ['cache_rebuild'] });
      const page = (await app.inject({ url: '/findings?showDismissed=1' })).body;
      const row = (id: number) => {
        const m = page.match(new RegExp(`data-anomaly-id="${id}"[\\s\\S]*?</div>`));
        assert.ok(m, `row ${id}`);
        return m[0];
      };
      const actions = (id: number) => [...row(id).matchAll(/data-action="([a-z]+)"/g)].map((m) => m[1]);
      assert.deepEqual(actions(live), ['snooze', 'dismiss', 'mute']);
      assert.match(row(live), /data-kind="spike_day"/);
      assert.deepEqual(actions(quiet), ['snooze', 'dismiss', 'unmute']);
      assert.match(row(quiet).replace(/<[^>]+>/g, ''), /Medium · new · the 7 days to [^·]+ · muted/);
      assert.deepEqual(actions(gone), ['restore', 'mute']);
      assert.deepEqual(actions(legacy), ['snooze', 'dismiss'], 'a kind from an older version cannot be muted');
    } finally {
      await app.close();
    }
  });
});
