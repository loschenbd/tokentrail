// The menu bar's glance (data/glance.ts): the daemon writes its words and
// numbers, the app draws them. Today's figure with where it's heading, the
// limit gauges (the budget when no limits are read), the sparkline's points,
// and the one finding; and /api/today carries it, or null when it can't be built.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type DatabaseType from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { _setDbForTest } from '../src/db/db.js';
import { buildServer } from '../src/dashboard/server.js';
import type { TodayPayload } from '../src/dashboard/data/api.js';
import type { DayTrail } from '../src/dashboard/data/day-trail.js';
import { buildGlance, glanceSentence, thin, type Glance } from '../src/dashboard/data/glance.js';
import { buildLimitsPage } from '../src/dashboard/data/limits-page.js';
import type { RailFinding, RailFindings } from '../src/dashboard/data/today-rail.js';
import type { ClaudeLimits } from '../src/services/claude-limits.js';
import type { WeeklyForecast } from '../src/services/limit-forecast.js';
import type { BudgetReport } from '../src/dashboard/data/budget.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3') as typeof DatabaseType;

// Saturday 12 December, 11:30 local: the weekly window opened Monday 02:00.
const NOW = new Date(2026, 11, 12, 11, 30);
const at = (d: number, h: number, m = 0) => new Date(2026, 11, d, h, m).toISOString();
const WEEKLY_RESET = at(14, 2);
const ramp = (to: number) => Array.from({ length: 25 }, (_, i) => (i < 9 ? 0 : i >= 18 ? to : (to * (i - 9)) / 9));

function trail(over: Partial<DayTrail> = {}): DayTrail {
  return {
    date: '2026-12-12', weekday: 'Saturday', nowH: 11.5, totalUsd: 120,
    line: [[0, 0], [9, 0], [9, 40], [10.6, 40], [10.6, 120], [11.5, 120]],
    band: { days: 8, p25: ramp(60), median: ramp(220), p75: ramp(140) },
    usualByNow: { low: 16.67, high: 38.89 },
    projection: { usd: 310, low: 250, high: 400 },
    merges: [], rebuilds: [], tools: [],
    ...over,
  };
}

const limits = (over: Partial<ClaudeLimits> = {}): ClaudeLimits & { forecast?: WeeklyForecast | null } => ({
  plan: 'Max',
  session: { label: 'Current session', pct: 38, resetsAt: at(12, 13, 42), severity: 'normal' },
  weekly: { label: 'Weekly · all models', pct: 41, resetsAt: WEEKLY_RESET, severity: 'normal' },
  models: [],
  credits: null,
  breakdown: null,
  fetchedAt: at(12, 11, 28),
  stale: false,
  note: null,
  ...over,
});
const forecast = (over: Partial<WeeklyForecast> = {}): WeeklyForecast => ({
  windowStart: at(7, 2), resetsAt: WEEKLY_RESET, pct: 84,
  week: { pctPerDay: 15.6, projectedPct: 104.64, runsOutAt: at(13, 12, 25) },
  recent: { pctPerDay: 20, projectedPct: 113.2, runsOutAt: at(13, 18, 49) },
  windowCostUsd: 420, usdPerPct: 5.83, claudeCodePct: 72,
  ...over,
});
const budget = (over: Partial<BudgetReport> = {}): BudgetReport => ({
  budgetUsd: 600, cycleStart: '2026-12-01', cycleEnd: '2027-01-01', spentUsd: 560.4,
  projectedUsd: 940, projectedLowUsd: 780, projectedHighUsd: 1100, pctUsed: 93.4, projectedPct: 156.7,
  daysElapsed: 12, daysInCycle: 31, projectionReliable: true, state: 'over', sources: [],
  ...over,
});

const finding = (over: Partial<RailFinding> = {}): RailFinding => ({
  id: 1, kind: 'cache_lapse', title: 'The cache lapsed before 6 turns in Offline maps', detail: '',
  extraUsd: 9.8, multiplier: 1, fix: null, href: '/feature/offline-maps', sessions: 2, fresh: false,
  ...over,
});
const NO_FINDINGS: RailFindings = { items: [], active: 0, fresh: 0 };

function glance(opts: {
  trail?: DayTrail;
  limits?: ReturnType<typeof limits> | null;
  budget?: BudgetReport | null;
  findings?: RailFindings;
} = {}): Glance {
  return buildGlance({
    trail: opts.trail ?? trail(),
    limits: buildLimitsPage({ now: NOW, limits: opts.limits === undefined ? limits() : opts.limits, budget: opts.budget ?? null }),
    findings: opts.findings ?? NO_FINDINGS,
    now: NOW,
  });
}

describe('the glance sentence', () => {
  test('says where today is heading and where a usual same weekday ends', () => {
    assert.equal(glanceSentence(trail()), 'On pace for about $310. A usual Saturday ends near $220.');
    assert.equal(glanceSentence(trail({ band: null })), 'On pace for about $310.');
    assert.equal(glanceSentence(trail({ band: { days: 8, p25: ramp(0), median: ramp(0.4), p75: ramp(1) } })),
      'On pace for about $310. A usual Saturday spends under $1.');
  });

  test('past a usual day it says so, and a quiet morning says nothing spent yet', () => {
    const past = trail({ totalUsd: 300, projection: { usd: 300.4, low: 300, high: 301 } });
    assert.equal(glanceSentence(past), 'Already past a usual Saturday, which ends near $220.');
    const empty = trail({ totalUsd: 0, line: [[0, 0], [11.5, 0]], projection: null });
    assert.equal(glanceSentence(empty), 'Nothing spent yet. A usual Saturday ends near $220.');
    assert.equal(glanceSentence({ ...empty, band: null }), 'Nothing spent yet today.');
  });

  test('with no projection to add, the usual day alone, or that the ledger is too young to say', () => {
    const flat = trail({ totalUsd: 40, projection: { usd: 40.2, low: 40, high: 41 } });
    assert.equal(glanceSentence(flat), 'A usual Saturday ends near $220.');
    assert.equal(glanceSentence({ ...flat, band: null }), 'Not enough Saturdays in the ledger yet to say what’s usual.');
  });
});

describe('the glance gauges', () => {
  test('the weekly limit and the 5-hour window, each against a steady pace, with when it resets', () => {
    const [weekly, session, ...rest] = glance().gauges;
    assert.equal(rest.length, 0);
    assert.equal(weekly!.key, 'weekly');
    assert.equal(weekly!.label, 'Weekly');
    assert.equal(weekly!.figure, '41%');
    assert.equal(weekly!.pct, 41);
    assert.ok(weekly!.pace !== null && weekly!.pace > 41, 'past the middle of the week, the steady-pace tick is ahead of 41%');
    assert.match(weekly!.vsPace!.text, /^\d+ points under pace$/);
    assert.equal(weekly!.vsPace!.over, false);
    assert.equal(weekly!.resets, 'resets Mon 02:00');
    assert.equal(weekly!.warn, null);
    assert.equal(session!.key, 'session');
    assert.equal(session!.label, '5-hour');
    assert.equal(session!.resets, 'resets at 13:42');
  });

  test('a week heading past its limit says when it runs out, and leaves the reset to the line above', () => {
    const [weekly] = glance({ limits: { ...limits({ weekly: { label: 'Weekly', pct: 84, resetsAt: WEEKLY_RESET, severity: 'warning' } }), forecast: forecast() } }).gauges;
    assert.equal(weekly!.warn, 'At this week’s pace it runs out Sun 12:25.');
    assert.ok(weekly!.forecast !== null && weekly!.forecast > 100, 'hatched past the limit');
    assert.match(weekly!.vsPace!.text, /^\d+ points over pace$/);
    assert.equal(weekly!.vsPace!.over, true);
    // A week that ends under the limit says nothing here; Limits has where it lands.
    const under = forecast({ week: { pctPerDay: 5, projectedPct: 80, runsOutAt: null } });
    assert.equal(glance({ limits: { ...limits(), forecast: under } }).gauges[0]!.warn, null);
  });

  test('stale limits carry when they were read; no limits and no budget is no gauges', () => {
    const stale = glance({ limits: limits({ stale: true }) });
    assert.match(stale.limitsNote ?? '', /11:28/);
    assert.equal(glance().limitsNote, null);
    assert.deepEqual(glance({ limits: null }).gauges, []);
  });

  test('with no limits read, the budget stands in, with where the month is heading', () => {
    const [b, ...rest] = glance({ limits: null, budget: budget() }).gauges;
    assert.equal(rest.length, 0);
    assert.equal(b!.key, 'budget');
    assert.equal(b!.label, 'Budget');
    assert.equal(b!.figure, '$560');
    assert.match(b!.vsPace!.text, /^heading for about \$9\d0 of \$600$/);
    assert.equal(b!.vsPace!.over, true);
    assert.equal(b!.resets, 'resets Fri 1 Jan');
    // Limits read: the budget stays on Limits.
    assert.deepEqual(glance({ budget: budget() }).gauges.map((g) => g.key), ['weekly', 'session']);
  });
});

describe('the sparkline points', () => {
  test('today’s running total each quarter hour, then now', () => {
    const line = thin(trail().line, 11.5);
    assert.equal(line.length, 47);
    assert.deepEqual(line[0], [0, 0]);
    assert.deepEqual(line.find(([h]) => h === 9), [9, 40], 'a step at 9:00 shows from 9:00');
    assert.deepEqual(line.find(([h]) => h === 10.5), [10.5, 40]);
    assert.deepEqual(line.find(([h]) => h === 10.75), [10.75, 120]);
    assert.deepEqual(line.at(-1), [11.5, 120]);
  });

  test('stays small however busy the day was', () => {
    const busy = Array.from({ length: 5000 }, (_, i) => [i * 0.0048, i * 0.01] as [number, number]);
    const line = thin(busy, 23.99);
    assert.ok(line.length <= 97, `${line.length} points`);
    assert.deepEqual(line.at(-1), [23.99, 49.97]);
  });

  test('the glance sends the trail’s total, band and projection with it', () => {
    const g = glance();
    assert.equal(g.todayUsd, 120);
    assert.equal(g.trail.projection, 310);
    assert.equal(g.trail.band!.p75.length, 25);
    assert.equal(glance({ trail: trail({ projection: { usd: 120.4, low: 120, high: 121 } }) }).trail.projection, null,
      'no dashed run when the rest of the day adds nothing');
  });
});

describe('the glance finding', () => {
  test('the one Today’s rail leads with, its figure, and how many are new or open', () => {
    const f = glance({ findings: { items: [finding(), finding({ id: 2 })], active: 3, fresh: 0 } }).finding;
    assert.deepEqual(f, { title: 'The cache lapsed before 6 turns in Offline maps', figure: '$9.80', path: '/feature/offline-maps', aside: '3 open' });
    const fresh = glance({ findings: { items: [finding({ fresh: true })], active: 3, fresh: 1 } }).finding;
    assert.equal(fresh!.aside, '1 new');
  });

  test('a multiple when it isn’t priced, nothing when it has neither', () => {
    const times = glance({ findings: { items: [finding({ extraUsd: null, multiplier: 3.84 })], active: 1, fresh: 0 } }).finding;
    assert.equal(times!.figure, '3.8×');
    const bare = glance({ findings: { items: [finding({ extraUsd: null, multiplier: 1 })], active: 1, fresh: 0 } }).finding;
    assert.equal(bare!.figure, null);
  });

  test('none when there are none, or the lead has nowhere to go', () => {
    assert.equal(glance().finding, null);
    assert.equal(glance({ findings: { items: [finding({ href: null })], active: 1, fresh: 0 } }).finding, null);
  });
});

describe('GET /api/today', () => {
  test('carries the glance: gauges with limits, none without, and null (still 200) when it can’t be built', async () => {
    const db = new Database(':memory:');
    runMigrations(db);
    _setDbForTest(db);
    const settingsDir = process.env.TOKENTRAIL_SETTINGS_DIR;
    process.env.TOKENTRAIL_SETTINGS_DIR = mkdtempSync(join(tmpdir(), 'tokentrail-glance-'));
    const errors: string[] = [];
    const consoleError = console.error;
    console.error = (...a: unknown[]) => { errors.push(a.join(' ')); };
    try {
      // No windows and no models list: buildLimitsPage throws on it, and the glance with it.
      const broken = { ...limits(), weekly: null, session: null, models: undefined } as unknown as ClaudeLimits;
      for (const [source, expect] of [
        [async () => limits(), ['weekly', 'session']],
        [async () => null, []],
        [async () => { throw new Error('offline'); }, []],
        [async () => broken, null],
      ] as const) {
        const app = buildServer({ defaultDays: 30, authToken: null, freshen: false, now: () => NOW.getTime(), limits: source as () => Promise<ClaudeLimits | null> });
        try {
          const res = await app.inject({ url: '/api/today' });
          assert.equal(res.statusCode, 200);
          const body = res.json() as TodayPayload;
          if (expect === null) {
            assert.equal(body.glance, null);
            assert.equal(typeof body.todayUsd, 'number', 'the rest of the poll still answers');
          } else {
            // Without limits, the budget stands in when one is configured
            // (getConfig reads it from this Mac's settings).
            const keys = expect.length === 0 && body.budget ? ['budget'] : expect;
            assert.deepEqual(body.glance!.gauges.map((g) => g.key), keys);
            assert.equal(body.glance!.todayUsd, 0);
            assert.equal(body.glance!.sentence, 'Nothing spent yet today.');
          }
        } finally {
          await app.close();
        }
      }
      assert.equal(errors.length, 1);
      assert.match(errors[0]!, /the menu bar’s glance failed|the menu bar's glance failed/);
    } finally {
      console.error = consoleError;
      if (settingsDir === undefined) delete process.env.TOKENTRAIL_SETTINGS_DIR;
      else process.env.TOKENTRAIL_SETTINGS_DIR = settingsDir;
      _setDbForTest(null);
    }
  });
});
