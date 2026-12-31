import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { buildBudget, cycleBounds } from '../src/dashboard/data/budget.js';
import { addDays, forecastMonth } from '../src/dashboard/data/spend.js';

const round2 = (n: number) => Math.round(n * 100) / 100;

// A usage_events row at local noon on `date` (YYYY-MM-DD) costing `usd`. Only
// the columns buildBudget reads (timestamp, estimated_cost_usd, source) matter.
// Local noon, not UTC noon: the budget's days are local, and UTC noon is the
// next local day from 12 hours east of UTC.
function seedEvent(db: Database.Database, id: string, date: string, usd: number) {
  seedAt(db, id, new Date(`${date}T12:00:00`).toISOString(), usd);
}
// A usage_events row at an exact instant (ISO, UTC).
function seedAt(db: Database.Database, id: string, iso: string, usd: number, source = 'jsonl') {
  db.prepare(
    `INSERT INTO usage_events
       (id, session_id, timestamp, model, estimated_cost_usd, source)
     VALUES (?, 's', ?, 'claude', ?, ?)`
  ).run(id, iso, usd, source);
}
// Run `fn` with the process (and so SQLite's 'localtime') in time zone `tz`.
function inZone<T>(tz: string, fn: () => T): T {
  const was = process.env.TZ;
  process.env.TZ = tz;
  try { return fn(); } finally {
    if (was === undefined) delete process.env.TZ; else process.env.TZ = was;
  }
}
function seedCursorDay(db: Database.Database, date: string, usd: number) {
  db.prepare(`INSERT INTO cursor_daily_cost (date, usd, updated_at) VALUES (?, ?, '2026-07-24')`).run(date, usd);
}

describe('cycleBounds', () => {
  test('day-1 cycle spans the calendar month', () => {
    const b = cycleBounds('2026-08-15', 1);
    assert.equal(b.cycleStart, '2026-08-01');
    assert.equal(b.cycleEnd, '2026-09-01');
    assert.equal(b.daysInCycle, 31);
    assert.equal(b.daysElapsed, 15); // inclusive of the 15th
  });

  test('mid-month reset day, today at/after the reset', () => {
    const b = cycleBounds('2026-08-20', 10);
    assert.equal(b.cycleStart, '2026-08-10');
    assert.equal(b.cycleEnd, '2026-09-10');
    assert.equal(b.daysInCycle, 31);
    assert.equal(b.daysElapsed, 11);
  });

  test('today before the reset day rolls back to the previous cycle', () => {
    const b = cycleBounds('2026-08-05', 10);
    assert.equal(b.cycleStart, '2026-07-10');
    assert.equal(b.cycleEnd, '2026-08-10');
    assert.equal(b.daysElapsed, 27); // Jul 10 → Aug 5 inclusive
  });

  test('January reset rolls the year back', () => {
    const b = cycleBounds('2026-01-03', 15);
    assert.equal(b.cycleStart, '2025-12-15');
    assert.equal(b.cycleEnd, '2026-01-15');
  });

  test('cycleStartDay is clamped to 1-28', () => {
    // 31 clamps to 28. today=Aug 15 is before day 28, so the cycle rolls back
    // to [Jul 28, Aug 28). Guards against short-month drift (no Feb 30/31).
    const hi = cycleBounds('2026-08-15', 31);
    assert.equal(hi.cycleStart, '2026-07-28');
    assert.equal(hi.cycleEnd, '2026-08-28');
    const lo = cycleBounds('2026-08-15', 0);
    assert.equal(lo.cycleStart, '2026-08-01'); // 0 clamps to 1
  });
});

describe('buildBudget', () => {
  test('returns null when no budget configured', () => {
    const db = new Database(':memory:'); runMigrations(db);
    assert.equal(buildBudget(db, { budgetUsd: null, cycleStartDay: 1 }), null);
    assert.equal(buildBudget(db, { budgetUsd: 0, cycleStartDay: 1 }), null);
  });

  // A fixed clock so cycle math + reliability thresholds are deterministic
  // regardless of the calendar day the suite runs on. Aug 15 with a day-1
  // cycle → 15 days elapsed in a 31-day cycle.
  const TODAY = '2026-08-15';

  test('sums usage_events + cursor within the current cycle only', () => {
    const db = new Database(':memory:'); runMigrations(db);
    // Cycle is [2026-08-01, 2026-09-01). Two in-cycle rows + one cursor day,
    // plus a July event that must be excluded.
    seedEvent(db, 'a', '2026-08-01', 10);
    seedEvent(db, 'b', TODAY, 5);
    seedCursorDay(db, TODAY, 3);
    seedEvent(db, 'old', '2026-07-31', 99);

    const b = buildBudget(db, { budgetUsd: 200, cycleStartDay: 1, today: TODAY })!;
    assert.ok(b);
    assert.equal(b.cycleStart, '2026-08-01');
    assert.equal(b.spentUsd, 18); // 10 + 5 + 3, the 99 excluded
    assert.equal(b.budgetUsd, 200);
    assert.equal(b.pctUsed, 9); // 18/200
  });

  // Ten weeks of history: $10 a weekday, $2 a weekend day, but $250 on Monday
  // 3 August. Saturday the 15th has $1 so far. The forecast's 8 weeks (20 Jun
  // to 14 Aug) hold 40 weekdays and 16 weekend days: weekdays average $16
  // (39 × 10 + 250, over 40) with a variance of 1,440; weekends $2, exactly.
  const history = (db: Database.Database, source = 'jsonl') => {
    for (let d = '2026-06-01'; d < TODAY; d = addDays(d, 1)) {
      const wd = new Date(`${d}T12:00:00Z`).getUTCDay();
      seedAt(db, `${source}-${d}`, new Date(`${d}T12:00:00`).toISOString(), d === '2026-08-03' ? 250 : wd === 0 || wd === 6 ? 2 : 10, source);
    }
    seedAt(db, `${source}-${TODAY}`, new Date(`${TODAY}T09:00:00`).toISOString(), 1, source);
  };

  test('the month heads for its usual days, so one big day counts once, not spread across the month', () => {
    const db = new Database(':memory:'); runMigrations(db);
    history(db);
    const b = buildBudget(db, { budgetUsd: 500, cycleStartDay: 1, today: TODAY })!;
    // Spent: 10 weekdays and 4 weekend days of August before today, the $250
    // day among them, and today's $1: 349. Today gets the rest of a usual
    // Saturday ($1 more); 16–31 August are 11 weekdays at $16 and 5 weekend
    // days at $2: 186. So 536, give or take √(11 × 1,440) = 125.86. A straight
    // line from 349 over 15 days would have said 721.
    assert.equal(b.spentUsd, 349);
    assert.equal(b.projectionReliable, true);
    assert.equal(b.projectedUsd, 536);
    assert.equal(b.projectedLowUsd, 410.14);
    assert.equal(b.projectedHighUsd, 661.86);
    assert.equal(b.projectedPct, 107.2);
    assert.equal(b.state, 'over');
  });

  test('it is the same forecast Spend gives the month, range and all', () => {
    const db = new Database(':memory:'); runMigrations(db);
    history(db);
    seedCursorDay(db, '2026-07-20', 40);
    seedCursorDay(db, '2026-08-11', 25);
    const daily = new Map<string, number>();
    for (const r of db.prepare(`SELECT date(timestamp, 'localtime') AS d, SUM(estimated_cost_usd) AS u FROM usage_events GROUP BY d`).all() as { d: string; u: number }[]) daily.set(r.d, r.u);
    for (const [d, u] of [['2026-07-20', 40], ['2026-08-11', 25]] as const) daily.set(d, (daily.get(d) ?? 0) + u);
    const spend = forecastMonth(daily, TODAY, '2026-06-01')!;
    const b = buildBudget(db, { budgetUsd: 500, cycleStartDay: 1, today: TODAY })!;
    assert.deepEqual([b.projectedUsd, b.projectedLowUsd, b.projectedHighUsd], [spend.usd, spend.lowUsd, spend.highUsd]);
  });

  test('the state follows the forecast: over past the budget, warn from 80%, ok under', () => {
    const db = new Database(':memory:'); runMigrations(db);
    history(db);
    const at = (budgetUsd: number) => buildBudget(db, { budgetUsd, cycleStartDay: 1, today: TODAY })!;
    assert.deepEqual([at(500).state, at(600).state, at(1000).state], ['over', 'warn', 'ok']); // 107%, 89%, 54%
    assert.equal(at(300).state, 'over'); // 116% spent already
  });

  test('a cycle from the 10th heads for the 9th of next month, its spend from the 10th', () => {
    const db = new Database(':memory:'); runMigrations(db);
    history(db);
    const b = buildBudget(db, { budgetUsd: 500, cycleStartDay: 10, today: TODAY })!;
    assert.deepEqual([b.cycleStart, b.cycleEnd], ['2026-08-10', '2026-09-10']);
    // Spent 10–14 August, 5 weekdays at $10, and today's $1: 51 (the $250 day
    // is in the cycle before). Then today's usual rest ($1) and 16 August to
    // 9 September: 18 weekdays at $16 and 7 weekend days at $2, 302.
    assert.equal(b.spentUsd, 51);
    assert.equal(b.projectedUsd, 354);
    assert.equal(b.projectedHighUsd, round2(354 + Math.sqrt(18 * 1440)));
  });

  test('without two weeks of history there is no forecast, and the state goes by spend alone', () => {
    const db = new Database(':memory:'); runMigrations(db);
    // A first day, over the budget: no forecast, and over from spend alone.
    seedEvent(db, 'a', '2026-08-01', 500);
    const b = buildBudget(db, { budgetUsd: 200, cycleStartDay: 1, today: '2026-08-01' })!;
    assert.equal(b.daysElapsed, 1);
    assert.equal(b.projectionReliable, false);
    assert.deepEqual([b.projectedUsd, b.projectedPct, b.projectedLowUsd, b.projectedHighUsd], [500, 250, null, null]);
    assert.equal(b.state, 'over');
    // 60% on a first day is just 60%.
    const db2 = new Database(':memory:'); runMigrations(db2);
    seedEvent(db2, 'a', '2026-08-01', 120);
    assert.equal(buildBudget(db2, { budgetUsd: 200, cycleStartDay: 1, today: '2026-08-01' })!.state, 'ok');
    // Thirteen days of history is still too few; fourteen is enough.
    const db3 = new Database(':memory:'); runMigrations(db3);
    for (let i = 1; i <= 13; i++) seedEvent(db3, `h${i}`, addDays('2026-08-14', -i), 10);
    assert.equal(buildBudget(db3, { budgetUsd: 200, cycleStartDay: 1, today: '2026-08-14' })!.projectionReliable, false);
    seedEvent(db3, 'h14', '2026-07-31', 10);
    assert.equal(buildBudget(db3, { budgetUsd: 200, cycleStartDay: 1, today: '2026-08-14' })!.projectionReliable, true);
  });
});

describe('buildBudget per-source', () => {
  function freshDb() {
    const db = new Database(':memory:');
    runMigrations(db);
    return db;
  }

  test('returns sources[] only for configured caps, cycle-scoped', () => {
    const db = freshDb();
    seedEvent(db, 'a', '2026-08-02', 40);   // claude (source jsonl)
    db.prepare(`INSERT INTO usage_events (id, session_id, timestamp, model, estimated_cost_usd, source)
                VALUES ('c1','s','2026-08-02T12:00:00.000Z','gpt','10','copilot')`).run();
    seedCursorDay(db, '2026-08-02', 5);
    const r = buildBudget(db, {
      budgetUsd: 200, cycleStartDay: 1, today: '2026-08-10',
      sourceBudgets: { claude: 150, copilot: null, codex: null, cursor: 20 },
    })!;
    assert.equal(r.spentUsd, 55);                 // global blends all three
    const keys = r.sources.map((s) => s.key);
    assert.deepEqual(keys, ['claude', 'cursor']); // copilot has no cap → omitted
    const claude = r.sources.find((s) => s.key === 'claude')!;
    assert.equal(claude.spentUsd, 40);
    assert.equal(claude.budgetUsd, 150);
    const cursor = r.sources.find((s) => s.key === 'cursor')!;
    assert.equal(cursor.spentUsd, 5);
  });

  test('null when neither global nor any source cap is set', () => {
    const db = freshDb();
    assert.equal(buildBudget(db, { budgetUsd: null, cycleStartDay: 1,
      sourceBudgets: { claude: null, copilot: null, codex: null, cursor: null } }), null);
  });

  test('source cap with no global budget still returns a report', () => {
    const db = freshDb();
    seedEvent(db, 'a', '2026-08-02', 40);
    const r = buildBudget(db, { budgetUsd: null, cycleStartDay: 1, today: '2026-08-10',
      sourceBudgets: { claude: 150, copilot: null, codex: null, cursor: null } });
    assert.ok(r);
    assert.equal(r!.budgetUsd, 0);          // no global → 0 (UI hides global bar)
    assert.equal(r!.sources.length, 1);
  });

  test('each cap forecasts from its own source: one only just begun has no forecast yet', () => {
    const db = freshDb();
    // Claude has had $10 a day since June; Copilot began yesterday.
    for (let d = '2026-06-01'; d <= '2026-08-15'; d = addDays(d, 1)) seedEvent(db, `c-${d}`, d, 10);
    seedAt(db, 'cp1', new Date('2026-08-14T12:00:00').toISOString(), 30, 'copilot');
    seedAt(db, 'cp2', new Date('2026-08-15T12:00:00').toISOString(), 30, 'copilot');
    const r = buildBudget(db, { budgetUsd: 1000, cycleStartDay: 1, today: '2026-08-15',
      sourceBudgets: { claude: 400, copilot: 100, codex: null, cursor: null } })!;
    const claude = r.sources.find((s) => s.key === 'claude')!;
    const copilot = r.sources.find((s) => s.key === 'copilot')!;
    assert.equal(claude.projectionReliable, true);
    assert.equal(claude.projectedUsd, 310);        // $10 every day of August
    assert.equal(copilot.projectionReliable, false);
    assert.equal(copilot.projectedUsd, 60);        // what it has spent, nothing guessed
    assert.equal(copilot.state, 'ok');             // 60% spent, no forecast
    // The total has Claude's history, and Copilot's $30 last Friday lifts its
    // usual weekday to $10.75: $210 spent, then 11 weekdays at $10.75 and 5
    // weekend days at $10.
    assert.equal(r.projectionReliable, true);
    assert.equal(r.projectedUsd, 378.25);
  });
});

// The cycle's dates are local, so a call belongs to the cycle of the LOCAL day
// it was made on, whatever its UTC date. December 2026 with a day-1 cycle.
describe('buildBudget counts local days', () => {
  const budget = (db: Database.Database) => buildBudget(db, {
    budgetUsd: 600, cycleStartDay: 1, today: '2026-12-05',
    sourceBudgets: { claude: null, copilot: 50, codex: null, cursor: null },
  })!;

  test('east of UTC: the first local morning is in, the last local night out', () => {
    inZone('Pacific/Auckland', () => { // UTC+13 in December
      const db = new Database(':memory:'); runMigrations(db);
      seedAt(db, 'nov-night', '2026-11-30T10:00:00Z', 99);              // 30 Nov 23:00 local
      seedAt(db, 'dec-1-morning', '2026-11-30T14:15:00Z', 10);          // 1 Dec 03:15 local
      seedAt(db, 'dec-1-copilot', '2026-11-30T15:00:00Z', 3, 'copilot'); // 1 Dec 04:00 local
      seedAt(db, 'jan-1-morning', '2026-12-31T12:00:00Z', 7);           // 1 Jan 01:00 local
      const r = budget(db);
      assert.equal(r.spentUsd, 13);
      assert.equal(r.sources.find((s) => s.key === 'copilot')!.spentUsd, 3);
    });
  });

  test('west of UTC: the last local evening is in, the evening before out', () => {
    inZone('America/Los_Angeles', () => { // UTC−8 in December
      const db = new Database(':memory:'); runMigrations(db);
      seedAt(db, 'nov-evening', '2026-12-01T03:00:00Z', 99);   // 30 Nov 19:00 local
      seedAt(db, 'dec-1-night', '2026-12-01T09:00:00Z', 4);    // 1 Dec 01:00 local
      seedAt(db, 'dec-31-evening', '2027-01-01T05:00:00Z', 6); // 31 Dec 21:00 local
      assert.equal(budget(db).spentUsd, 10);
    });
  });
});
