import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import type { LimitWindow } from '../src/services/claude-limits.js';
import type { LimitsWithForecast, WeeklyForecast } from '../src/services/limit-forecast.js';
import { averagePaceRunOut, limitAlerts, withLimitAlerts, type AlertSettings } from '../src/services/limit-alerts.js';
import { recordLimitReadings } from '../src/services/limit-readings.js';

const H = 3_600_000;
const D = 24 * H;
const NOW = Date.parse('2026-12-10T12:00:00Z');
const iso = (t: number) => new Date(t).toISOString();
const ALL: AlertSettings = { runOut: true, useItOrLoseIt: true, reset: true };
const RUN_OUT_ONLY: AlertSettings = { runOut: true, useItOrLoseIt: false, reset: false };

const win = (label: string, pct: number, resetsAt: number): LimitWindow => ({ label, pct, resetsAt: iso(resetsAt), severity: null });

function limits(extra: Partial<LimitsWithForecast> = {}): LimitsWithForecast {
  return {
    plan: 'Max',
    session: null,
    weekly: win('Weekly', 40, NOW + 3 * D),
    models: [],
    credits: null,
    breakdown: null,
    fetchedAt: iso(NOW),
    stale: false,
    note: null,
    forecast: null,
    ...extra,
  };
}

function forecast(pct: number, resetsAt: number, recentRunsOut: number | null, weekRunsOut: number | null = null): WeeklyForecast {
  const proj = (runsOut: number | null) => ({ pctPerDay: 10, projectedPct: runsOut ? 120 : 80, runsOutAt: runsOut ? iso(runsOut) : null });
  return {
    windowStart: iso(resetsAt - 7 * D), resetsAt: iso(resetsAt), pct,
    week: proj(weekRunsOut), recent: recentRunsOut === null ? null : proj(recentRunsOut),
    windowCostUsd: null, usdPerPct: null, claudeCodePct: null,
  };
}

describe('averagePaceRunOut', () => {
  test('projects the average pace since the window opened', () => {
    // A 5-hour window, 2 hours in, 50% used: 100% at 4 hours, an hour before the reset.
    const reset = NOW + 3 * H;
    assert.equal(averagePaceRunOut({ pct: 50, resetsAt: iso(reset) }, 5 * H, NOW), iso(NOW + 2 * H));
  });
  test('null when the pace lasts past the reset, the window has reset, or nothing is used', () => {
    assert.equal(averagePaceRunOut({ pct: 20, resetsAt: iso(NOW + 3 * H) }, 5 * H, NOW), null);
    assert.equal(averagePaceRunOut({ pct: 50, resetsAt: iso(NOW - H) }, 5 * H, NOW), null);
    assert.equal(averagePaceRunOut({ pct: 0, resetsAt: iso(NOW + 3 * H) }, 5 * H, NOW), null);
    assert.equal(averagePaceRunOut({ pct: 50, resetsAt: null }, 5 * H, NOW), null);
  });
  test('a window already at 100% has run out now', () => {
    assert.equal(averagePaceRunOut({ pct: 100, resetsAt: iso(NOW + H) }, 5 * H, NOW), iso(NOW));
  });
});

describe('limitAlerts: run out', () => {
  test("weekly: the last day's pace first, with an id per window", () => {
    const reset = NOW + 3 * D;
    const [a, ...rest] = limitAlerts({
      limits: limits({ forecast: forecast(40, reset, NOW + D, NOW + 2 * D) }),
      now: NOW, settings: RUN_OUT_ONLY,
    });
    assert.equal(rest.length, 0);
    assert.equal(a!.kind, 'run_out');
    assert.equal(a!.window, 'weekly');
    assert.equal(a!.at, iso(NOW + D));
    assert.match(a!.body, /last day's pace/);
    assert.match(a!.body, /2d 0h before the reset/);
    assert.equal(a!.id, `run_out:weekly:${iso(reset)}`);
  });

  test("weekly: falls back to this week's pace", () => {
    const [a] = limitAlerts({
      limits: limits({ forecast: forecast(40, NOW + 3 * D, null, NOW + 2 * D) }),
      now: NOW, settings: RUN_OUT_ONLY,
    });
    assert.match(a!.body, /this week's pace/);
  });

  test('the id ignores seconds of wobble in resets_at, so the same window keeps one id', () => {
    const at = (reset: number) => limitAlerts({
      limits: limits({ weekly: win('Weekly', 40, reset), forecast: forecast(40, reset, NOW + D) }),
      now: NOW, settings: RUN_OUT_ONLY,
    })[0]!.id;
    assert.equal(at(NOW + 3 * D), at(NOW + 3 * D + 1500));
  });

  test('no alert when the run-out is within an hour of the reset, or nothing runs out', () => {
    const reset = NOW + 3 * D;
    assert.deepEqual(limitAlerts({ limits: limits({ forecast: forecast(40, reset, reset - 30 * 60_000) }), now: NOW, settings: RUN_OUT_ONLY }), []);
    assert.deepEqual(limitAlerts({ limits: limits({ forecast: forecast(40, reset, null, null) }), now: NOW, settings: RUN_OUT_ONLY }), []);
  });

  test('a used-up week says so, and when it resets', () => {
    const reset = NOW + 2 * D;
    const [a] = limitAlerts({
      limits: limits({ weekly: win('Weekly', 100, reset), forecast: forecast(100, reset, NOW) }),
      now: NOW, settings: RUN_OUT_ONLY,
    });
    assert.equal(a!.title, 'Weekly limit reached');
    assert.match(a!.body, /^It resets /);
  });

  test('5-hour: average pace, once enough of the window has passed', () => {
    const reset = NOW + 3 * H;   // 2 hours in
    const [a] = limitAlerts({ limits: limits({ session: win('5-hour', 50, reset) }), now: NOW, settings: RUN_OUT_ONLY });
    assert.equal(a!.window, 'session');
    assert.equal(a!.at, iso(NOW + 2 * H));
    assert.match(a!.title, /^5-hour limit: runs out /);
    // 10 minutes in: too early to call, however steep.
    assert.deepEqual(limitAlerts({ limits: limits({ session: win('5-hour', 30, NOW + 4 * H + 50 * 60_000) }), now: NOW, settings: RUN_OUT_ONLY }), []);
  });

  test('Ultra: no session window, no 5-hour alert', () => {
    assert.deepEqual(limitAlerts({ limits: limits({ session: null }), now: NOW, settings: RUN_OUT_ONLY }), []);
  });

  test('per-model caps get their own alert', () => {
    const reset = NOW + 3 * D;   // 4 days in, 80% used: 100% in a day
    const [a] = limitAlerts({ limits: limits({ models: [win('Fable', 80, reset)] }), now: NOW, settings: RUN_OUT_ONLY });
    assert.equal(a!.window, 'model:Fable');
    assert.match(a!.title, /^Fable weekly limit: runs out /);
  });

  test('stale numbers raise nothing', () => {
    assert.deepEqual(limitAlerts({
      limits: limits({ stale: true, session: win('5-hour', 90, NOW + 3 * H), forecast: forecast(40, NOW + 3 * D, NOW + D) }),
      now: NOW, settings: ALL,
    }), []);
  });

  test('switched off, run-out stays quiet', () => {
    assert.deepEqual(limitAlerts({
      limits: limits({ forecast: forecast(40, NOW + 3 * D, NOW + D) }),
      now: NOW, settings: { runOut: false, useItOrLoseIt: false, reset: false },
    }), []);
  });
});

describe('limitAlerts: use it or lose it', () => {
  test('the week resets within a day with half or more left', () => {
    const reset = NOW + 20 * H;
    const out = limitAlerts({ limits: limits({ weekly: win('Weekly', 30, reset) }), now: NOW, settings: ALL });
    assert.deepEqual(out.map((a) => a.kind), ['use_it_or_lose_it']);
    assert.match(out[0]!.title, /70% left/);
  });
  test('quiet with more than a day to go, under half left, or switched off', () => {
    assert.deepEqual(limitAlerts({ limits: limits({ weekly: win('Weekly', 30, NOW + 2 * D) }), now: NOW, settings: ALL }), []);
    assert.deepEqual(limitAlerts({ limits: limits({ weekly: win('Weekly', 60, NOW + 20 * H) }), now: NOW, settings: ALL }), []);
    assert.deepEqual(limitAlerts({ limits: limits({ weekly: win('Weekly', 30, NOW + 20 * H) }), now: NOW, settings: RUN_OUT_ONLY }), []);
  });
});

describe('limitAlerts: reset', () => {
  const reading = (window: string, at: number, pct: number, resetsAt: number) =>
    ({ window, fetchedAt: iso(at), pct, resetsAt: iso(resetsAt) });

  test('a nearly used-up window that just reset', () => {
    const prevReset = NOW - 2 * H;
    const out = limitAlerts({
      limits: limits({ weekly: win('Weekly', 1, NOW + 7 * D - 2 * H) }), now: NOW, settings: ALL,
      weeklyReadings: [reading('weekly', NOW - 2 * D, 80, prevReset), reading('weekly', NOW - 3 * H, 97, prevReset),
        reading('weekly', NOW - H, 1, NOW + 7 * D - 2 * H)],
    });
    assert.deepEqual(out.map((a) => [a.kind, a.window, a.at]), [['reset', 'weekly', iso(prevReset)]]);
    assert.match(out[0]!.body, /97%/);
  });

  test('quiet when the last window stayed low, or reset long ago', () => {
    const low = limitAlerts({
      limits: limits(), now: NOW, settings: ALL,
      weeklyReadings: [reading('weekly', NOW - 3 * H, 60, NOW - 2 * H)],
    });
    assert.deepEqual(low, []);
    const old = limitAlerts({
      limits: limits(), now: NOW, settings: ALL,
      weeklyReadings: [reading('weekly', NOW - 9 * H, 99, NOW - 8 * H)],
    });
    assert.deepEqual(old, []);
  });

  test('5-hour reset within the hour', () => {
    const out = limitAlerts({
      limits: limits(), now: NOW, settings: ALL,
      sessionReadings: [reading('session', NOW - 40 * 60_000, 100, NOW - 20 * 60_000)],
    });
    assert.deepEqual(out.map((a) => [a.kind, a.window]), [['reset', 'session']]);
  });
});

describe('withLimitAlerts', () => {
  let db: Database.Database;
  beforeEach(() => { db = new Database(':memory:'); runMigrations(db); });
  afterEach(() => db.close());

  test('reads the reset rule from stored readings', () => {
    const prevReset = NOW - H;
    recordLimitReadings(db, { ...limits({ weekly: win('Weekly', 98, prevReset) }), fetchedAt: iso(NOW - 2 * H) });
    const out = withLimitAlerts(db, limits({ weekly: win('Weekly', 0, NOW + 7 * D - H) }), NOW, ALL);
    assert.deepEqual(out.alerts.map((a) => a.kind), ['reset']);
  });

  test('carries the limits through and never throws', () => {
    db.close();
    const out = withLimitAlerts(db, limits(), NOW, ALL);
    assert.deepEqual(out.alerts, []);
    assert.equal(out.plan, 'Max');
    db = new Database(':memory:');
  });
});
