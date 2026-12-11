import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import type { ClaudeLimits } from '../src/services/claude-limits.js';
import { latestExtras, latestReadings, readingsSince, recordLimitReadings, type LimitReading } from '../src/services/limit-readings.js';
import { weeklyForecast, withWeeklyForecast } from '../src/services/limit-forecast.js';

const H = 3_600_000;
const D = 24 * H;
const RESET = Date.parse('2026-11-30T06:00:00.000Z');
const resetIso = new Date(RESET).toISOString();
const close = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} vs ${b}`);
const reading = (at: number, pct: number, resetsAt = resetIso): LimitReading => ({
  window: 'weekly',
  fetchedAt: new Date(at).toISOString(),
  pct,
  resetsAt,
});

describe('weeklyForecast', () => {
  const half = RESET - 3.5 * D; // halfway through the window

  test('projects the pace since the window opened', () => {
    const f = weeklyForecast({ now: half, weekly: { pct: 40, resetsAt: resetIso }, readings: [] })!;
    assert.equal(f.windowStart, new Date(RESET - 7 * D).toISOString());
    close(f.week!.pctPerDay, 40 / 3.5);
    close(f.week!.projectedPct, 80);
    assert.equal(f.week!.runsOutAt, null);
    assert.equal(f.recent, null);
  });

  test('says when the limit runs out, if before the reset', () => {
    // 70% in 3.5 days is 20% a day: the last 30% takes 1.5 days.
    const f = weeklyForecast({ now: half, weekly: { pct: 70, resetsAt: resetIso }, readings: [] })!;
    close(f.week!.projectedPct, 140);
    assert.equal(f.week!.runsOutAt, new Date(half + 1.5 * D).toISOString());
    const full = weeklyForecast({ now: half, weekly: { pct: 100, resetsAt: resetIso }, readings: [] })!;
    assert.equal(full.week!.runsOutAt, new Date(half).toISOString());
  });

  test('gives no week pace in the first six hours, and nothing without a future reset', () => {
    const early = weeklyForecast({ now: RESET - 7 * D + 5 * H, weekly: { pct: 3, resetsAt: resetIso }, readings: [] })!;
    assert.equal(early.week, null);
    assert.equal(weeklyForecast({ now: half, weekly: { pct: 3, resetsAt: null }, readings: [] }), null);
    assert.equal(weeklyForecast({ now: RESET + 1, weekly: { pct: 3, resetsAt: resetIso }, readings: [] }), null);
    assert.equal(weeklyForecast({ now: half, weekly: null, readings: [] }), null);
  });

  test("measures the last day's pace from the reading nearest a day ago in this window", () => {
    const readings = [
      reading(half - 26 * H, 47),
      reading(half - 24 * H, 99, new Date(RESET - 7 * D).toISOString()), // the previous window
      reading(half - 23 * H, 50, new Date(RESET + 20_000).toISOString()), // reset wobbles by seconds
      reading(half - 10 * H, 66),
    ];
    const f = weeklyForecast({ now: half, weekly: { pct: 74, resetsAt: resetIso }, readings })!;
    close(f.recent!.pctPerDay, ((74 - 50) / 23) * 24);
    assert.ok(f.recent!.runsOutAt !== null);
    // Only readings under 20 hours old: no recent pace.
    const none = weeklyForecast({ now: half, weekly: { pct: 74, resetsAt: resetIso }, readings: [reading(half - 10 * H, 66)] })!;
    assert.equal(none.recent, null);
  });

  test('prices a point of the limit once enough of it is used', () => {
    const f = weeklyForecast({ now: half, weekly: { pct: 25, resetsAt: resetIso }, readings: [], windowCostUsd: 500 })!;
    assert.equal(f.usdPerPct, 20);
    const low = weeklyForecast({ now: half, weekly: { pct: 3, resetsAt: resetIso }, readings: [], windowCostUsd: 500 })!;
    assert.equal(low.usdPerPct, null);
  });

  test("prices a point by Claude Code's share of the week when Anthropic reports it", () => {
    // 25 points used, 80% of them by Claude Code: 20 points bought $500.
    const f = weeklyForecast({ now: half, weekly: { pct: 25, resetsAt: resetIso }, readings: [], windowCostUsd: 500, claudeCodeShare: 80 })!;
    assert.equal(f.claudeCodePct, 20);
    assert.equal(f.usdPerPct, 25);
    const none = weeklyForecast({ now: half, weekly: { pct: 25, resetsAt: resetIso }, readings: [], windowCostUsd: 500 })!;
    assert.equal(none.claudeCodePct, null);
    // Too few Claude Code points to price, even though the week has plenty.
    const tiny = weeklyForecast({ now: half, weekly: { pct: 25, resetsAt: resetIso }, readings: [], windowCostUsd: 500, claudeCodeShare: 10 })!;
    assert.equal(tiny.usdPerPct, null);
  });
});

describe('limit readings', () => {
  let db: Database.Database;
  const T0 = RESET - 3 * D;
  const limits = (at: number, weekly: number, extra: Partial<ClaudeLimits> = {}): ClaudeLimits => ({
    plan: 'Ultra',
    session: { label: '5-hour', pct: 10, resetsAt: new Date(at + 2 * H).toISOString(), severity: null },
    weekly: { label: 'Weekly', pct: weekly, resetsAt: resetIso, severity: null },
    models: [{ label: 'Fable', pct: 0, resetsAt: resetIso, severity: null }],
    credits: null,
    breakdown: null,
    fetchedAt: new Date(at).toISOString(),
    stale: false,
    note: null,
    ...extra,
  });

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db);
  });
  afterEach(() => db.close());

  test('stores a window when it changes, and hourly otherwise', () => {
    recordLimitReadings(db, limits(T0, 20));
    recordLimitReadings(db, limits(T0 + 3 * 60_000, 20));    // nothing changed
    recordLimitReadings(db, limits(T0 + 6 * 60_000, 21));    // weekly moved
    recordLimitReadings(db, limits(T0 + 66 * 60_000, 21));   // an hour since the last weekly row
    recordLimitReadings(db, limits(T0 + 70 * 60_000, 30, { stale: true })); // stale: skipped
    const weekly = readingsSince(db, 'weekly', new Date(0).toISOString()).map((r) => r.pct);
    assert.deepEqual(weekly, [20, 21, 21]);
    assert.deepEqual(
      latestReadings(db).map((r) => [r.window, r.pct]),
      [['model:Fable', 0], ['session', 10], ['weekly', 21]]
    );
  });

  test('drops readings older than 60 days', () => {
    recordLimitReadings(db, limits(T0 - 61 * D, 5));
    recordLimitReadings(db, limits(T0, 20));
    assert.deepEqual(readingsSince(db, 'weekly', new Date(0).toISOString()).map((r) => r.pct), [20]);
  });

  test('withWeeklyForecast uses the stored readings and the spend in the window', () => {
    const now = RESET - 3.5 * D;
    recordLimitReadings(db, limits(now - 24 * H, 30));
    db.prepare(
      `INSERT INTO usage_events (id, session_id, timestamp, model, input_tokens, output_tokens, cache_read_tokens,
         cache_write_tokens, estimated_cost_usd, source)
       VALUES ('in', 's', ?, 'claude-opus-5-5', 0, 0, 0, 0, 120, 'jsonl'),
              ('before', 's', ?, 'claude-opus-5-5', 0, 0, 0, 0, 999, 'jsonl')`
    ).run(new Date(now - D).toISOString(), new Date(RESET - 8 * D).toISOString());
    const out = withWeeklyForecast(db, limits(now, 40), now);
    close(out.forecast!.recent!.pctPerDay, 10);
    assert.equal(out.forecast!.windowCostUsd, 120);
    assert.equal(out.forecast!.usdPerPct, 3);
    assert.equal(out.plan, 'Ultra');
    assert.equal(out.forecast!.claudeCodePct, null);
  });

  test('withWeeklyForecast divides by the Claude Code share from the breakdown', () => {
    const now = RESET - 3.5 * D;
    db.prepare(
      `INSERT INTO usage_events (id, session_id, timestamp, model, input_tokens, output_tokens, cache_read_tokens,
         cache_write_tokens, estimated_cost_usd, source)
       VALUES ('in', 's', ?, 'claude-opus-5-5', 0, 0, 0, 0, 120, 'jsonl')`
    ).run(new Date(now - D).toISOString());
    const out = withWeeklyForecast(db, limits(now, 40, {
      breakdown: [{ key: 'claude_code', label: 'Claude Code', pct: 75 }, { key: 'chat', label: 'Chats', pct: 25 }],
    }), now);
    assert.equal(out.forecast!.claudeCodePct, 30);
    assert.equal(out.forecast!.usdPerPct, 4);
  });

  test('stores product shares as share:<key> windows, and the plan and credits as extras', () => {
    const credits = { enabled: true, usedUsd: 3.2, limitUsd: 20, pct: 16, currency: 'USD', disabledReason: null };
    recordLimitReadings(db, limits(T0, 20, {
      session: null,
      credits,
      breakdown: [{ key: 'claude_code', label: 'Claude Code', pct: 90 }, { key: 'chat', label: 'Chats', pct: 10 }],
    }));
    assert.deepEqual(
      latestReadings(db).map((r) => [r.window, r.pct, r.resetsAt]),
      [['model:Fable', 0, resetIso], ['share:chat', 10, resetIso], ['share:claude_code', 90, resetIso], ['weekly', 20, resetIso]]
    );
    const extras = latestExtras(db)!;
    assert.equal(extras.plan, 'Ultra');
    assert.deepEqual(extras.credits, credits);
    assert.equal(extras.breakdown?.length, 2);
    // Stale readings don't overwrite them.
    recordLimitReadings(db, limits(T0 + H, 25, { stale: true, plan: 'Pro' }));
    assert.equal(latestExtras(db)!.plan, 'Ultra');
  });

  test('latestExtras is null before any reading', () => {
    assert.equal(latestExtras(db), null);
  });
});
