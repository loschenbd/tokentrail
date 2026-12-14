import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { compareLatest, meterAudit, type MeterWeek } from '../src/services/meter-audit.js';
import { backfillLimitWeeks, recordLimitReadings, weekKey } from '../src/services/limit-readings.js';
import { detectAnomalies } from '../src/services/anomalies.js';
import { renderCsv, renderMarkdown, renderTable } from '../src/commands/meter.js';
import { renderMeterAudit } from '../src/dashboard/render/meter.js';
import type { ClaudeLimits } from '../src/services/claude-limits.js';

const H = 3_600_000;
const D = 24 * H;
const iso = (t: number) => new Date(t).toISOString();
// Weekly resets at 09:00 UTC on Mondays.
const R0 = Date.parse('2026-11-16T09:00:00.123Z');
const NOW = R0 + 3 * 7 * D + 2 * D; // two days into the fourth week

function reading(at: number, pct: number, resetsAt: number, share: number | null = null): ClaudeLimits {
  return {
    plan: 'Ultra', session: null,
    weekly: { label: 'Weekly', pct, resetsAt: iso(resetsAt), severity: null },
    models: [], credits: null,
    breakdown: share === null ? null : [{ key: 'claude_code', label: 'Claude Code', pct: share }],
    fetchedAt: iso(at), stale: false, note: null,
  };
}

function spend(db: Database.Database, id: string, at: number, cost: number, model = 'claude-opus-5-5', entrypoint: string | null = 'cli') {
  db.prepare(
    `INSERT INTO usage_events (id, session_id, timestamp, model, input_tokens, output_tokens, cache_read_tokens,
       cache_write_tokens, cache_write_1h_tokens, estimated_cost_usd, source, entrypoint)
     VALUES (?, 's', ?, ?, 100, 50, 1000, 200, 50, ?, 'jsonl', ?)`
  ).run(id, iso(at), model, cost, entrypoint);
}

describe('limit weeks', () => {
  let db: Database.Database;
  beforeEach(() => { db = new Database(':memory:'); runMigrations(db); });
  afterEach(() => db.close());

  test('keep the peak and the latest Claude Code share of each window', () => {
    recordLimitReadings(db, reading(R0 - 3 * D, 20, R0, 90));
    recordLimitReadings(db, reading(R0 - 2 * D, 55, R0 + 4000, 80));   // same window, a few seconds off
    recordLimitReadings(db, reading(R0 - D, 40, R0, null));             // a dip and no share: neither overwrites
    const rows = db.prepare('SELECT week_key AS k, pct, claude_code_share AS share FROM limit_weeks').all();
    assert.deepEqual(rows, [{ k: weekKey(iso(R0)), pct: 55, share: 80 }]);
  });

  test('survive the readings cleanup', () => {
    recordLimitReadings(db, reading(R0 - D, 70, R0));
    recordLimitReadings(db, reading(R0 + 61 * D, 5, R0 + 63 * D));     // prunes the first reading
    assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM limit_readings WHERE window = 'weekly'`).get() as { n: number }).n, 1);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM limit_weeks').get() as { n: number }).n, 2);
  });

  test('backfill from readings recorded before the table existed, idempotently', () => {
    db.prepare(`INSERT INTO limit_readings (window, fetched_at, pct, resets_at) VALUES
      ('weekly', ?, 30, ?), ('weekly', ?, 60, ?), ('share:claude_code', ?, 75, ?)`)
      .run(iso(R0 - 2 * D), iso(R0), iso(R0 - D), iso(R0), iso(R0 - D), iso(R0));
    backfillLimitWeeks(db);
    backfillLimitWeeks(db);
    assert.deepEqual(db.prepare('SELECT pct, claude_code_share AS share FROM limit_weeks').all(), [{ pct: 60, share: 75 }]);
  });
});

describe('meterAudit', () => {
  let db: Database.Database;
  beforeEach(() => { db = new Database(':memory:'); runMigrations(db); });
  afterEach(() => db.close());

  function seedWeeks(costs: number[], pcts: number[], share: number | null = null) {
    costs.forEach((cost, i) => {
      const reset = R0 + i * 7 * D;
      recordLimitReadings(db, reading(Math.min(reset - H, NOW), pcts[i]!, reset, share));
      spend(db, `w${i}`, reset - 3 * D, cost);
    });
  }

  test('prices each week by the points Claude Code used', () => {
    seedWeeks([100, 200], [50, 50], 80);
    const { weeks } = meterAudit(db, { now: NOW });
    const [newer, older] = weeks;
    assert.equal(newer!.resetsAt, iso(R0 + 7 * D));
    assert.equal(older!.points, 40);
    assert.equal(older!.pointsBasis, 'claude_code');
    assert.equal(older!.usdPerPoint, 2.5);
    assert.equal(newer!.usdPerPoint, 5);
    assert.equal(older!.tokens.total, 1350);
    assert.equal(older!.tokensPerPoint, 1350 / 40);
    assert.equal(older!.cacheWrite1hShare, 0.25);
    assert.deepEqual(older!.models, [{ model: 'opus-5-5', costUsd: 100, share: 1 }]);
    assert.deepEqual(older!.entrypoints, [{ entrypoint: 'cli', costUsd: 100, share: 1 }]);
  });

  test('without a product breakdown, a point is a point of the whole week', () => {
    seedWeeks([100], [50]);
    const [w] = meterAudit(db, { now: NOW }).weeks;
    assert.equal(w!.pointsBasis, 'whole_week');
    assert.equal(w!.usdPerPoint, 2);
  });

  test('the open week counts spend so far; tiny weeks get no price', () => {
    const reset = NOW + 5 * D;
    recordLimitReadings(db, reading(NOW - H, 3, reset));
    spend(db, 'open', NOW - D, 50);
    spend(db, 'future', NOW + D, 999);
    const [w] = meterAudit(db, { now: NOW }).weeks;
    assert.equal(w!.closed, false);
    assert.equal(w!.costUsd, 50);
    assert.equal(w!.usdPerPoint, null);
  });

  test('labels use read before entrypoints were recorded', () => {
    seedWeeks([100], [50]);
    spend(db, 'old', R0 - 2 * D, 100, 'claude-sonnet-5-5', null);
    const [w] = meterAudit(db, { now: NOW }).weeks;
    assert.deepEqual(w!.entrypoints.map((e) => [e.entrypoint, e.share]), [['cli', 0.5], ['not recorded', 0.5]]);
    assert.deepEqual(w!.models.map((m) => m.model), ['opus-5-5', 'sonnet-5-5']);
  });

  test('marks known changes inside a window', () => {
    // The week to 2026-09-21 holds the 2026-09-14 promotion end.
    const reset = Date.parse('2026-09-21T09:00:00Z');
    recordLimitReadings(db, reading(reset - H, 50, reset));
    const [w] = meterAudit(db, { now: reset + D }).weeks;
    assert.deepEqual(w!.events.map((e) => e.date), ['2026-09-14']);
  });

  test('compares the latest finished week with the median of the weeks before', () => {
    // $/point by week, oldest first: 2, 2.2, 1.8, 1.2 (the latest), then an open week.
    seedWeeks([100, 110, 90, 60], [50, 50, 50, 50]);
    const audit = meterAudit(db, { now: NOW });
    const c = audit.comparison!;
    assert.equal(c.week.resetsAt, iso(R0 + 3 * 7 * D));
    assert.equal(c.baselineWeeks, 3);
    assert.equal(c.baselineUsdPerPoint, 2);
    assert.ok(Math.abs(c.change - -0.4) < 1e-9);
    assert.equal(c.drift, true);
  });
});

describe('compareLatest', () => {
  const week = (usdPerPoint: number | null, closed = true): MeterWeek => ({
    key: '', start: '', resetsAt: '2026-12-07T09:00:00.000Z', closed, pct: 50, claudeCodeShare: null, points: 50,
    pointsBasis: 'whole_week', costUsd: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, total: 0 },
    usdPerPoint, tokensPerPoint: null, models: [], entrypoints: [], cacheWrite1hShare: null, events: [],
  });

  test('needs two earlier priced weeks', () => {
    assert.equal(compareLatest([week(1), week(2)]), null);
    assert.equal(compareLatest([week(1), week(null), week(2)]), null);
    assert.ok(compareLatest([week(1), week(2), week(2)]));
  });

  test('skips the open week and stays quiet under the drift line', () => {
    const c = compareLatest([week(0.5, false), week(1.9), week(2), week(2)])!;
    assert.equal(c.week.usdPerPoint, 1.9);
    assert.equal(c.drift, false);
  });
});

describe('meter_drift anomaly', () => {
  const base = { dailyTotals: [], featureWeekly: [], sessions: [], labeledWorkUnitBranches: new Set<string>() };
  test('fires on drift, worded as a correlation', () => {
    const [a, ...rest] = detectAnomalies({
      ...base,
      meter: {
        week: { resetsAt: '2026-12-07T09:00:00.000Z', usdPerPoint: 12 } as MeterWeek,
        baselineUsdPerPoint: 20, baselineWeeks: 4, change: -0.4, drift: true,
      },
    });
    assert.equal(rest.length, 0);
    assert.equal(a!.kind, 'meter_drift');
    assert.equal(a!.date, '2026-12-07');
    assert.equal(a!.multiplier, 20 / 12);
    assert.match(a!.reason, /40% less than the 4 weeks before/);
    assert.match(a!.reason, /Estimated/);
  });
  test('quiet without drift', () => {
    assert.deepEqual(detectAnomalies({
      ...base,
      meter: { week: { resetsAt: '2026-12-07T09:00:00.000Z', usdPerPoint: 18 } as MeterWeek, baselineUsdPerPoint: 20, baselineWeeks: 4, change: -0.1, drift: false },
    }), []);
  });
});

describe('meter output', () => {
  let db: Database.Database;
  beforeEach(() => { db = new Database(':memory:'); runMigrations(db); });
  afterEach(() => db.close());

  test('says what it needs before there are readings', () => {
    const empty = meterAudit(db, { now: NOW });
    assert.match(renderTable(empty), /No weekly limit readings yet/);
    assert.match(renderMeterAudit(empty), /No weekly readings yet/);
  });

  test('table, CSV, Markdown and page carry the same weeks', () => {
    recordLimitReadings(db, reading(R0 - H, 50, R0, 80));
    spend(db, 'a', R0 - D, 100);
    const audit = meterAudit(db, { now: NOW });
    assert.match(renderTable(audit), /\$2\.50/);
    const csv = renderCsv(audit).split('\n');
    assert.match(csv[0]!, /estimated/);
    // The two cache-write columns overlap: a reader adding them would count 1-hour writes twice.
    assert.match(csv[0]!, /cache_write_1h_tokens is the part of it .*not more on top/);
    assert.equal(csv.length, 3);
    assert.match(csv[2]!, /,claude_code,100,2\.5,/);
    assert.match(renderMarkdown(audit, new Date('2026-12-09T00:00:00Z')), /\| \$100\.00 \| \$2\.50 \|/);
    const page = renderMeterAudit(audit);
    assert.match(page, /\$2\.50/);
    // A model and its share never split across lines; the list wraps at the dots.
    assert.match(page, /opus-5-5&nbsp;100%/);
    assert.doesNotMatch(page, /opus-5-5 \d+%/);
    assert.match(page, /tokentrail meter --markdown/);
  });
});
