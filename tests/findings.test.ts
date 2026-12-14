import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { rebuildCalls, type RebuildCall } from '../src/services/context-costs.js';
import { detectAnomalies, detectCacheRebuilds, severityOf, anomalyState, type DetectedAnomaly } from '../src/services/anomalies.js';
import { persistAnomalies } from '../src/services/anomalies-db.js';
import { currentAnomalyPredicate, shownAnomalyPredicate } from '../src/dashboard/lib/hidden-projects.js';
import { buildWorthALook } from '../src/dashboard/data/worth-a-look.js';
import type { AgentRun } from '../src/services/agent-costs.js';

// Mechanical waste findings and the lifecycle every anomaly now has.
// Opus 5.5: a 5-minute cache write is $5/M, a cache read $0.20/M.

const k = 1000;
const NOW = new Date('2026-11-25T12:00:00.000Z');
const at = (minutesAfterWindowStart: number): string =>
  new Date(NOW.getTime() - 86_400_000 + minutesAfterWindowStart * 60_000).toISOString();
const near = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} ≉ ${b}`);

describe('rebuildCalls', () => {
  let db: Database.Database;
  let n = 0;
  const insert = (iso: string, t: { read?: number; write?: number }, thread: { session?: string; agent?: string | null } = {}) =>
    db
      .prepare(
        `INSERT INTO usage_events (id, session_id, agent_id, timestamp, model, input_tokens, output_tokens,
           cache_read_tokens, cache_write_tokens, cache_write_1h_tokens, estimated_cost_usd, source)
         VALUES (?, ?, ?, ?, 'claude-opus-5-5', 0, 0, ?, ?, 0, 0, 'jsonl')`
      )
      .run(`m${n++}`, thread.session ?? 's1', thread.agent ?? null, iso, t.read ?? 0, t.write ?? 0);

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db);
    n = 0;
  });
  afterEach(() => db.close());

  test('prices each rebuild against what a warm cache would have charged', () => {
    insert(at(0), { write: 150 * k });            // the thread's first call: a build, not a rebuild
    insert(at(1), { read: 150 * k, write: 2 * k }); // warm
    insert(at(12), { write: 152 * k });           // 11 minutes idle: the 5-minute cache lapsed
    insert(at(13), { write: 100 * k });           // the context shrank: compacted
    insert(at(0), { write: 150 * k }, { agent: 'a1' }); // a subagent's first call
    const calls = rebuildCalls(db, { since: new Date(NOW.getTime() - 86_400_000), now: NOW });
    assert.deepEqual(calls.map((c) => c.cause), ['idle_short', 'trimmed']);
    const idle = calls[0]!;
    // All 152k could have been read: $0.76 written vs $0.0304 read.
    near(idle.costUsd, 0.76);
    near(idle.warmUsd, 0.0304);
    assert.equal(idle.sessionId, 's1');
  });

  test('a resumed session counts; only what the earlier context held could have been warm', () => {
    insert(new Date(NOW.getTime() - 86_400_000 - 5 * 3_600_000).toISOString(), { write: 110 * k }, { session: 's2' });
    insert(at(30), { write: 120 * k }, { session: 's2' });
    const calls = rebuildCalls(db, { since: new Date(NOW.getTime() - 86_400_000), now: NOW });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.cause, 'idle_long');
    // Earlier than the lookback, so the whole write counts as re-paid.
    near(calls[0]!.costUsd, 0.6);
    near(calls[0]!.warmUsd, 0.024);
  });

  test('new content written alongside a rebuild is not counted as re-paid', () => {
    insert(at(0), { write: 50 * k });
    insert(at(1), { read: 50 * k, write: 60 * k });  // prompt now 110k
    insert(at(20), { write: 130 * k });              // 110k could have been read; 20k is new
    const [c] = rebuildCalls(db, { since: new Date(NOW.getTime() - 86_400_000), now: NOW });
    near(c!.costUsd, 0.65);
    near(c!.warmUsd, 110 * k * 0.2e-6 + 20 * k * 5e-6);
  });
});

describe('detectCacheRebuilds', () => {
  const call = (session: string, cause: RebuildCall['cause'], extra: number): RebuildCall => ({
    sessionId: session,
    agentId: null,
    at: '2026-11-24T10:00:00.000Z',
    cause,
    costUsd: extra + 0.1,
    warmUsd: 0.1,
  });

  test('stays quiet under the floors', () => {
    assert.deepEqual(detectCacheRebuilds([call('a', 'idle_short', 10), call('b', 'idle_short', 10)], '2026-11-25'), []);
    assert.deepEqual(detectCacheRebuilds([1, 2, 3].map(() => call('a', 'idle_short', 1)), '2026-11-25'), []);
  });

  test('one finding for the window, priced as the extra, with the sessions behind it', () => {
    const found = detectCacheRebuilds(
      [
        call('a', 'idle_short', 4),
        call('a', 'idle_short', 3),
        call('b', 'idle_long', 2),
        call('b', 'other', 1),
        call('c', 'trimmed', 50), // compaction rewrites on purpose: not counted
      ],
      '2026-11-25'
    );
    assert.equal(found.length, 1);
    const f = found[0]!;
    assert.equal(f.kind, 'cache_rebuild');
    assert.equal(f.date, '2026-11-25');
    near(f.amount, 10);
    near(f.extra_usd!, 10);
    near(f.impact_usd, 10);
    near(f.baseline, 0.4);
    const ev = f.evidence as { rebuilds: number; sessions: Array<{ sessionId: string; extraUsd: number }> };
    assert.equal(ev.rebuilds, 4);
    assert.deepEqual(ev.sessions.map((s) => s.sessionId), ['a', 'b']);
    assert.match(f.reason, /4 cache rebuilds in 2 sessions/);
    assert.match(f.reason, /more than a warm cache/);
    assert.match(f.reason, /after 5–60 minutes idle/);
    assert.doesNotMatch(f.reason, /\bwaste/i);
  });
});

describe('severityOf', () => {
  test('dollar floors, then a share of a typical week', () => {
    assert.equal(severityOf(9.99, 0), 'low');
    assert.equal(severityOf(10, 0), 'medium');
    assert.equal(severityOf(50, 0), 'high');
    assert.equal(severityOf(29, 1000), 'low');
    assert.equal(severityOf(30, 1000), 'medium');
    assert.equal(severityOf(99, 1000), 'medium');
    assert.equal(severityOf(100, 1000), 'high');
  });
});

describe('runaway agents', () => {
  test('priced as the extra over a typical big run', () => {
    const runs: AgentRun[] = [1, 1, 1, 1, 1, 2, 40].map((cost, i) => ({
      kind: 'subagent', id: `r${i}`, sessionId: `s${i}`, date: '2026-11-24', cost, agents: 1,
      agentType: 'general-purpose', description: 'task', projectDir: null,
    }));
    const [a] = detectAnomalies({ dailyTotals: [], featureWeekly: [], sessions: [], labeledWorkUnitBranches: new Set(), agentRuns: runs });
    assert.equal(a!.kind, 'runaway_agent');
    near(a!.extra_usd!, 40 - a!.baseline);
    near(a!.impact_usd, a!.extra_usd!);
    assert.match(a!.reason, /above a typical big run/);
    // The Findings page names the run from its evidence.
    assert.equal(a!.evidence!.agentType, 'general-purpose');
    assert.equal(a!.evidence!.description, 'task');
  });
});

describe('persistAnomalies: the lifecycle', () => {
  let db: Database.Database;
  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db);
  });
  afterEach(() => db.close());

  const det = (o: Partial<DetectedAnomaly> = {}): DetectedAnomaly => ({
    kind: 'spike_day', date: '2026-11-24', feature_key: null, session_id: null,
    amount: 80, baseline: 20, multiplier: 4, reason: 'r', impact_usd: 60, extra_usd: null, evidence: null, ...o,
  });
  const t = (h: number) => new Date(NOW.getTime() + h * 3_600_000);
  type Row = Record<string, string | number | null>;
  const rows = (): Row[] => db.prepare('SELECT * FROM anomalies ORDER BY id').all() as Row[];
  const persist = (d: DetectedAnomaly[], h: number, weeklySpendUsd = 0) =>
    persistAnomalies(db, d, { now: t(h), weeklySpendUsd });

  test('keeps its id and first sighting across rollups', () => {
    persist([det()], 0);
    persist([det({ amount: 90 })], 1);
    const [r] = rows();
    assert.equal(rows().length, 1);
    assert.equal(r!.first_seen_at, t(0).toISOString());
    assert.equal(r!.last_seen_at, t(1).toISOString());
    assert.equal(r!.amount, 90);
    assert.equal(r!.severity, 'high');
  });

  test('records when the checks ran, found something or not, so "calm" can be told from "not running"', () => {
    const checked = () => buildWorthALook(db, { showDismissed: false }).checkedAt;
    assert.equal(checked(), null);
    persist([det()], 0);
    assert.equal(checked(), t(0).toISOString());
    persist([], 2);
    assert.equal(checked(), t(2).toISOString());
  });

  test('settles when no longer detected, and reopens when it returns', () => {
    persist([det()], 0);
    persist([], 1);
    assert.equal(rows()[0]!.resolved_at, t(1).toISOString());
    assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM anomalies WHERE ${shownAnomalyPredicate([], { now: t(1) })}`).get() as { n: number }).n, 0);
    persist([det()], 2);
    const r = rows()[0]!;
    assert.equal(r.resolved_at, null);
    assert.equal(r.reopened_at, t(2).toISOString());
    assert.equal(anomalyState(r as never, t(2)), 'reopened');
  });

  test('an old day seen for the first time reads as ongoing, not new (the first rollup after an upgrade)', () => {
    persist([det({ date: '2026-10-01' }), det({ date: '2026-11-24' })], 0);
    const byDate = Object.fromEntries(rows().map((r) => [r.date, anomalyState(r as never, t(0))]));
    assert.deepEqual(byDate, { '2026-10-01': 'ongoing', '2026-11-24': 'new' });
  });

  test('marks a rise in severity, not a fall', () => {
    persist([det({ impact_usd: 12 })], 0);
    assert.equal(rows()[0]!.severity, 'medium');
    persist([det({ impact_usd: 5 })], 1);
    assert.equal(rows()[0]!.raised_at, null);
    persist([det({ impact_usd: 60 })], 2);
    assert.equal(rows()[0]!.raised_at, t(2).toISOString());
    assert.equal(anomalyState(rows()[0] as never, t(2)), 'raised');
  });

  test('a rolling finding is one row that moves with its window', () => {
    const rolling = (date: string) => det({ kind: 'cache_rebuild', date, extra_usd: 20, impact_usd: 20, evidence: { rebuilds: 5 } });
    persist([rolling('2026-11-25')], 0);
    persist([rolling('2026-11-26')], 24);
    assert.equal(rows().length, 1);
    assert.equal(rows()[0]!.date, '2026-11-26');
    assert.equal(rows()[0]!.extra_usd, 20);
    assert.deepEqual(JSON.parse(String(rows()[0]!.evidence_json)), { rebuilds: 5 });
  });

  test('a dismissed rolling finding returns after it settles; a dismissed day stays dismissed', () => {
    const rolling = det({ kind: 'cache_rebuild', date: '2026-11-25', extra_usd: 20, impact_usd: 20 });
    persist([rolling, det()], 0);
    db.prepare(`UPDATE anomalies SET dismissed_at = '2026-11-25T13:00:00Z'`).run();
    persist([], 1);
    persist([rolling, det()], 2);
    const byKind = Object.fromEntries(rows().map((r) => [r.kind, r]));
    assert.equal(byKind.cache_rebuild!.dismissed_at, null);
    assert.equal(byKind.spike_day!.dismissed_at, '2026-11-25T13:00:00Z');
  });

  test('settled rows are cleared after 30 days unless dismissed', () => {
    persist([det(), det({ date: '2026-11-23' })], 0);
    db.prepare(`UPDATE anomalies SET dismissed_at = '2026-11-25T13:00:00Z' WHERE date = '2026-11-23'`).run();
    persist([], 1);
    persist([], 24 * 31 + 2);
    assert.deepEqual(rows().map((r) => r.date), ['2026-11-23']);
  });
});

describe('what reaches the menu bar', () => {
  let db: Database.Database;
  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db);
  });
  afterEach(() => db.close());

  const today = () => (db.prepare(`SELECT date('now', 'localtime') AS d`).get() as { d: string }).d;
  const daysAgo = (n: number) => (db.prepare(`SELECT date('now', 'localtime', ?) AS d`).get(`-${n} days`) as { d: string }).d;
  const seed = (kind: string, date: string, severity: string, extra: Record<string, string> = {}) => {
    const cols = ['kind', 'date', 'amount', 'baseline', 'multiplier', 'reason', 'severity', 'first_seen_at', 'last_seen_at', ...Object.keys(extra)];
    const vals = [kind, date, 50, 10, 5, `${kind} ${date}`, severity, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', ...Object.values(extra)];
    db.prepare(`INSERT INTO anomalies (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...vals);
  };
  const counted = (muted: string[] = []) =>
    (db.prepare(`SELECT reason FROM anomalies WHERE ${currentAnomalyPredicate([], muted, new Date())} ORDER BY reason`).all() as Array<{ reason: string }>).map((r) => r.reason);

  test('only recent, medium-or-higher, unmuted findings count; the page still lists the rest', () => {
    seed('spike_day', today(), 'high');
    seed('spike_day', daysAgo(30), 'high');
    seed('hot_session', today(), 'low');
    seed('cache_rebuild', today(), 'medium');
    seed('burning_feature', daysAgo(20), 'medium', { raised_at: new Date().toISOString() });
    assert.deepEqual(counted(), [`burning_feature ${daysAgo(20)}`, `cache_rebuild ${today()}`, `spike_day ${today()}`]);
    assert.deepEqual(counted(['cache_rebuild']), [`burning_feature ${daysAgo(20)}`, `spike_day ${today()}`]);
    assert.equal(buildWorthALook(db, { showDismissed: false }).items.length, 5);
  });

  test('a snoozed finding is hidden until the snooze ends', () => {
    seed('spike_day', today(), 'high', { snoozed_until: '2999-01-01T00:00:00Z' });
    seed('hot_session', today(), 'high', { snoozed_until: '2000-01-01T00:00:00Z' });
    assert.deepEqual(counted(), [`hot_session ${today()}`]);
    const page = buildWorthALook(db, { showDismissed: false });
    assert.deepEqual(page.items.map((i) => i.kind), ['hot_session']);
    assert.equal(page.items[0]!.snoozedUntil, null, 'a lapsed snooze is not labelled');
    assert.equal(page.dismissedCount, 1);
    const all = buildWorthALook(db, { showDismissed: true });
    assert.equal(all.items.find((i) => i.kind === 'spike_day')!.snoozedUntil, '2999-01-01T00:00:00Z');
  });

  test("a snooze and the current window follow the caller's clock, not SQLite's", () => {
    // Fixed dates, away from the real one: SQL that read its own clock would
    // let the snooze run out early, or keep a finding current too long.
    seed('spike_day', '2026-12-14', 'high', { snoozed_until: '2026-12-14T15:00:00Z' });
    const countedAt = (now: Date) =>
      (db.prepare(`SELECT COUNT(*) AS n FROM anomalies WHERE ${currentAnomalyPredicate([], [], now)}`).get() as { n: number }).n;
    const before = new Date('2026-12-14T14:59:59Z');
    const after = new Date('2026-12-14T15:00:00Z');
    assert.equal(countedAt(before), 0, 'snoozed until 15:00');
    assert.equal(buildWorthALook(db, { showDismissed: false, now: before }).dismissedCount, 1);
    assert.equal(countedAt(after), 1, 'the snooze ran out at 15:00');
    assert.deepEqual(buildWorthALook(db, { showDismissed: false, now: after }).items.map((i) => i.kind), ['spike_day']);
    // Eight days on, it's no longer current, so the menu bar leaves it out.
    assert.equal(countedAt(new Date('2026-12-22T15:00:00Z')), 0, 'older than the current window');
  });
});
