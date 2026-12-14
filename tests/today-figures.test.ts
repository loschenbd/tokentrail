import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import type DatabaseType from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { buildTodayFigures, limitGauge } from '../src/dashboard/data/today-figures.js';
import type { BudgetReport } from '../src/dashboard/data/budget.js';
import type { ClaudeLimits } from '../src/services/claude-limits.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3') as typeof DatabaseType;

// Thursday 10 December 2026, 14:30 local.
const NOW = new Date(2026, 11, 10, 14, 30);
const local = (m: number, d: number, h: number, min = 0) => new Date(2026, m, d, h, min).toISOString();

function makeDb(): DatabaseType.Database {
  const db = new Database(':memory:');
  runMigrations(db);
  return db;
}
let seq = 0;
function seed(db: DatabaseType.Database, ts: string, usd: number, projectDir = '/u/code/atlas'): void {
  db.prepare(`INSERT INTO usage_events (id, session_id, timestamp, model, estimated_cost_usd, project_dir) VALUES (?, 's', ?, 'claude-fable-5', ?, ?)`)
    .run(`e${++seq}`, ts, usd, projectDir);
}

describe('buildTodayFigures', () => {
  test('this week from Monday, against last week to the same moment', () => {
    const db = makeDb();
    seed(db, local(11, 7, 9), 10);          // Monday this week
    seed(db, local(11, 10, 14, 0), 5);      // today, before now
    seed(db, local(11, 10, 15, 0), 99);     // today, after now: not yet
    seed(db, local(11, 6, 23), 70);         // Sunday: last week, but past its same moment
    seed(db, local(10, 30, 9), 4);          // last Monday
    seed(db, local(11, 3, 14, 0), 6);       // last Thursday before 14:30
    seed(db, local(11, 3, 15, 0), 50);      // last Thursday after: not counted
    seed(db, local(10, 29, 22), 40);        // the Sunday before: the week before last
    const f = buildTodayFigures(db, { now: NOW });
    assert.deepEqual(f.week, { usd: 15, lastWeekUsd: 10, weekday: 'Thursday' });
  });

  test('without a budget: the month against last month by the same day', () => {
    const db = makeDb();
    seed(db, local(11, 2, 9), 30);
    seed(db, local(10, 5, 9), 20);
    seed(db, local(10, 10, 15), 7);   // November 10th, after 14:30: not counted
    seed(db, local(10, 20, 9), 500);
    const f = buildTodayFigures(db, { now: NOW });
    // No rollup history behind it, so no forecast.
    assert.deepEqual(f.month, { label: 'December', usd: 30, budget: null, lastMonth: { label: 'November', usd: 20 }, forecast: null });
  });

  test('with a budget: its own cycle and spend, a steady pace, and the forecast', () => {
    const budget = {
      budgetUsd: 600, spentUsd: 497.4, pctUsed: 82.9, projectedUsd: 940, projectedLowUsd: 790, projectedHighUsd: 1090, projectedPct: 156.7,
      daysElapsed: 10, daysInCycle: 31, projectionReliable: true, cycleStart: '2026-12-01', cycleEnd: '2027-01-01',
    } as BudgetReport;
    const f = buildTodayFigures(makeDb(), { now: NOW, budget });
    // 9 whole days and 14.5 hours of 31.
    const pace = Math.round(((9 + 14.5 / 24) / 31) * 1000) / 10;
    assert.deepEqual(f.month, {
      label: 'December', usd: 497.4, lastMonth: null,
      // resetsOn: the day the next cycle starts, the budget's reset, for its gauge's tip.
      budget: { usd: 600, forecast: { usd: 940, lowUsd: 790, highUsd: 1090 }, resetsOn: '2027-01-01', gauge: { pct: 82.9, pace, forecast: 156.7 } },
    });
    const mid = buildTodayFigures(makeDb(), { now: NOW, budget: { ...budget, cycleStart: '2026-11-15', projectionReliable: false } });
    assert.equal(mid.month.label, 'This cycle');
    assert.equal(mid.month.budget?.forecast, null);
    assert.equal(mid.month.budget?.gauge.forecast, null);
  });

  test('hidden projects stay out of the week and the month', () => {
    const db = makeDb();
    seed(db, local(11, 9, 9), 10);
    seed(db, local(11, 9, 9), 300, '/u/code/secret-garden');
    const f = buildTodayFigures(db, { now: NOW, hidden: ['secret-garden'] });
    assert.equal(f.week.usd, 10);
    assert.equal(f.month.usd, 10);
  });

  test('plan limits as gauges; none without limits', () => {
    const limits = {
      session: { label: '5-hour', pct: 38, resetsAt: local(11, 10, 17, 0), severity: 'normal' },
      weekly: { label: 'Weekly', pct: 84, resetsAt: local(11, 13, 5, 0), severity: 'warning' },
      stale: true, fetchedAt: local(11, 10, 14, 0),
    } as unknown as ClaudeLimits;
    const f = buildTodayFigures(makeDb(), { now: NOW, limits });
    // 2.5 of 5 hours gone; 7 days less 62.5 hours gone.
    assert.deepEqual(f.session, { gauge: { pct: 38, pace: 50, forecast: null }, resetsAt: limits.session!.resetsAt });
    assert.deepEqual(f.weekly, {
      gauge: { pct: 84, pace: Math.round(((168 - 62.5) / 168) * 1000) / 10, forecast: null },
      resetsAt: limits.weekly!.resetsAt, stale: true, fetchedAt: limits.fetchedAt,
    });
    const none = buildTodayFigures(makeDb(), { now: NOW, limits: null });
    assert.equal(none.weekly, null);
    assert.equal(none.session, null);
  });
});

describe('limitGauge', () => {
  const w = (pct: number, resetsAt: string | null) => ({ label: 'x', pct, resetsAt, severity: 'normal' }) as never;
  test('no pace without a reset time, or with one outside the window', () => {
    assert.equal(limitGauge(w(10, null), 5 * 3_600_000, NOW).pace, null);
    assert.equal(limitGauge(w(10, local(11, 10, 20, 0)), 5 * 3_600_000, NOW).pace, null); // 5.5 h away
    assert.equal(limitGauge(w(10, local(11, 10, 14, 0)), 5 * 3_600_000, NOW).pace, null); // already past
  });
  test('use is held to 0–100', () => {
    assert.equal(limitGauge(w(130, null), 1, NOW).pct, 100);
    assert.equal(limitGauge(w(-4, null), 1, NOW).pct, 0);
  });
});
