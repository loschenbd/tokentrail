import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { buildBudget, cycleBounds } from '../src/dashboard/data/budget.js';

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

  test('projects run-rate to cycle end and flags the over state', () => {
    const db = new Database(':memory:'); runMigrations(db);
    // 15 days elapsed, $20/day → projected ≈ $620 over a $100 budget.
    const bounds = cycleBounds(TODAY, 1);
    assert.equal(bounds.daysElapsed, 15);
    seedEvent(db, 'a', TODAY, 20 * bounds.daysElapsed);
    const b = buildBudget(db, { budgetUsd: 100, cycleStartDay: 1, today: TODAY })!;
    assert.equal(b.projectionReliable, true);
    assert.ok(b.projectedUsd >= 20 * bounds.daysInCycle - 1);
    assert.equal(b.state, 'over');
  });

  test('run-rate at ~85% of budget reads as "warn"', () => {
    const db = new Database(':memory:'); runMigrations(db);
    const bounds = cycleBounds(TODAY, 1); // 15 elapsed / 31
    // Spend so the projection lands ~85% of budget: perDay*31 = 0.85*budget.
    const budgetUsd = 1000;
    const perDay = (0.85 * budgetUsd) / bounds.daysInCycle;
    seedEvent(db, 'a', TODAY, perDay * bounds.daysElapsed);
    const b = buildBudget(db, { budgetUsd, cycleStartDay: 1, today: TODAY })!;
    assert.equal(b.projectionReliable, true);
    assert.ok(b.projectedPct >= 80 && b.projectedPct <= 100, `projectedPct=${b.projectedPct}`);
    assert.equal(b.state, 'warn');
  });

  test('projection is unreliable in the first days; state ignores it', () => {
    const db = new Database(':memory:'); runMigrations(db);
    // Day 1 of the cycle: a single big day over budget. pctUsed drives state,
    // the wild ×31 projection is suppressed.
    seedEvent(db, 'a', '2026-08-01', 500);
    const b = buildBudget(db, { budgetUsd: 200, cycleStartDay: 1, today: '2026-08-01' })!;
    assert.equal(b.daysElapsed, 1);
    assert.equal(b.projectionReliable, false);
    assert.equal(b.state, 'over'); // from pctUsed alone (250%), not the projection
  });

  test('a single spendy first day does not read as "trending over"', () => {
    const db = new Database(':memory:'); runMigrations(db);
    // 60% of budget on day 1: projection would scream over, but actual is <80%.
    seedEvent(db, 'a', '2026-08-01', 120);
    const b = buildBudget(db, { budgetUsd: 200, cycleStartDay: 1, today: '2026-08-01' })!;
    assert.equal(b.projectionReliable, false);
    assert.equal(b.state, 'ok'); // 60% actual, projection ignored early
  });

  test('low steady spend stays in the ok state', () => {
    const db = new Database(':memory:'); runMigrations(db);
    const bounds = cycleBounds(TODAY, 1); // 15 elapsed, reliable
    // ~$1/day against a $1000 budget → projected ~$31, ~3% → ok.
    seedEvent(db, 'a', TODAY, 1 * bounds.daysElapsed);
    const b = buildBudget(db, { budgetUsd: 1000, cycleStartDay: 1, today: TODAY })!;
    assert.equal(b.projectionReliable, true);
    assert.equal(b.state, 'ok');
    assert.ok(b.projectedPct < 80);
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
      sourceBudgets: { claude: 150, copilot: null, cursor: 20 },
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
      sourceBudgets: { claude: null, copilot: null, cursor: null } }), null);
  });

  test('source cap with no global budget still returns a report', () => {
    const db = freshDb();
    seedEvent(db, 'a', '2026-08-02', 40);
    const r = buildBudget(db, { budgetUsd: null, cycleStartDay: 1, today: '2026-08-10',
      sourceBudgets: { claude: 150, copilot: null, cursor: null } });
    assert.ok(r);
    assert.equal(r!.budgetUsd, 0);          // no global → 0 (UI hides global bar)
    assert.equal(r!.sources.length, 1);
  });
});

// The cycle's dates are local, so a call belongs to the cycle of the LOCAL day
// it was made on, whatever its UTC date. December 2026 with a day-1 cycle.
describe('buildBudget counts local days', () => {
  const budget = (db: Database.Database) => buildBudget(db, {
    budgetUsd: 600, cycleStartDay: 1, today: '2026-12-05',
    sourceBudgets: { claude: null, copilot: 50, cursor: null },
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
