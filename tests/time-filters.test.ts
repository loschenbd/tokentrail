import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { localToday, nextYmd } from '../src/lib/local-day.js';
import { buildTodayVM } from '../src/dashboard/data/today.js';
import { buildBudget } from '../src/dashboard/data/budget.js';
import { buildSources } from '../src/dashboard/data/sources.js';
import { buildScopeReceipt } from '../src/dashboard/data/receipt.js';
import { buildBranchGraph } from '../src/dashboard/data/branches.js';
import { featureProvenance } from '../src/dashboard/data/feature-provenance.js';
import { aggregateUsageDetail, featureEventsBySession } from '../src/lib/feature-aggregate.js';
import { buildSourceReport } from '../src/commands/report.js';
import { buildFirstLook } from '../src/commands/welcome.js';
import { buildDayTrail } from '../src/dashboard/data/day-trail.js';

// Each time filter rewritten from date(timestamp, 'localtime') to a
// timestamp range counts the same calls it did. Calls sit 1 ms either side
// of a local midnight, and some on DST days; costs are powers of two, so a
// total says exactly which calls were counted. Where it's simple, the old
// expression is run beside the builder as the oracle.

function inZone<T>(tz: string, fn: () => T): T {
  const was = process.env.TZ;
  process.env.TZ = tz;
  try { return fn(); } finally {
    if (was === undefined) delete process.env.TZ; else process.env.TZ = was;
  }
}

function mk(): Database.Database {
  const db = new Database(':memory:');
  runMigrations(db);
  return db;
}

/** Local midnight starting `ymd`, plus `ms`, as a stored timestamp. */
function midnight(ymd: string, ms = 0): string {
  const [y, m, d] = ymd.split('-').map(Number) as [number, number, number];
  return new Date(new Date(y, m - 1, d).getTime() + ms).toISOString();
}
function daysBefore(ymd: string, n: number): string {
  const [y, m, d] = ymd.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d - n)).toISOString().slice(0, 10);
}

type Call = {
  ts: string; usd: number; session?: string; source?: string; repo?: string | null; branch?: string | null;
  agent?: string | null; key?: string | null; name?: string | null;
};
let seq = 0;
function seed(db: Database.Database, c: Call): void {
  db.prepare(
    `INSERT INTO usage_events (id, session_id, timestamp, model, estimated_cost_usd, source, repo, branch,
                               agent_id, inferred_feature_key, inferred_feature_name)
     VALUES (?, ?, ?, 'claude-opus-4-5', ?, ?, ?, ?, ?, ?, ?)`
  ).run(`e${++seq}`, c.session ?? 's', c.ts, c.usd, c.source ?? 'jsonl', c.repo ?? null, c.branch ?? null,
    c.agent ?? null, c.key ?? null, c.name ?? null);
}
/** A call 1 ms before `ymd` starts ($1), at its start ($2), 1 ms before it ends ($4), at its end ($8). */
function aroundDay(db: Database.Database, ymd: string, c: Omit<Call, 'ts' | 'usd'> = {}): void {
  const next = nextYmd(ymd);
  seed(db, { ...c, ts: midnight(ymd, -1), usd: 1 });
  seed(db, { ...c, ts: midnight(ymd), usd: 2 });
  seed(db, { ...c, ts: midnight(next, -1), usd: 4 });
  seed(db, { ...c, ts: midnight(next), usd: 8 });
}
/** The old filter's answer: calls whose local day is from..to, inclusive. */
function oldSum(db: Database.Database, from: string, to: string, where = '1=1'): number {
  return (db.prepare(`SELECT COALESCE(SUM(estimated_cost_usd), 0) AS u FROM usage_events
    WHERE date(timestamp, 'localtime') BETWEEN ? AND ? AND ${where}`).get(from, to) as { u: number }).u;
}
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

const ZONES = ['America/Los_Angeles', 'Pacific/Auckland'];

describe('time filters count the calls of each local day, as before', () => {
  test("Today: today's sessions, hours and shipped work, at both ends of the day", () => {
    for (const tz of ZONES) inZone(tz, () => {
      const db = mk();
      const today = localToday();
      const tomorrow = nextYmd(today);
      seed(db, { ts: midnight(today, -1), usd: 1, session: 'before' });
      seed(db, { ts: midnight(today), usd: 2, session: 'first' });
      seed(db, { ts: midnight(tomorrow, -1), usd: 4, session: 'last' });
      seed(db, { ts: midnight(tomorrow), usd: 8, session: 'after' });
      const commit = db.prepare(`INSERT INTO session_commits (session_id, commit_sha, subject, authored_at, repo) VALUES (?, ?, 'x', ?, 'me/app')`);
      commit.run('first', 'c1', midnight(today, 60_000));
      commit.run('before', 'c2', midnight(today, 120_000));
      const pr = db.prepare(`INSERT INTO session_prs (session_id, repo, pr_number, pr_state) VALUES (?, 'me/app', ?, 'open')`);
      pr.run('last', 1);
      pr.run('after', 2);

      const vm = buildTodayVM(db);
      assert.deepEqual(vm.sessions.map((s) => s.sessionId), ['first', 'last'], tz);
      assert.equal(sum(vm.hourly.map((h) => h.usd)), 6, tz);
      assert.equal(vm.hourly[0]!.usd, 2, tz);
      assert.equal(vm.hourly[23]!.usd, 4, tz);
      assert.equal(sum(vm.hourly.flatMap((h) => h.projects.map((p) => p.usd))), 6, tz);
      assert.equal(vm.shipped.commitCount, 1, tz);
      assert.equal(vm.shipped.prCount, 1, tz);
      assert.equal(oldSum(db, today, today), 6, tz);
    });
  });

  test('the budget cycle, and a source cap, across a DST change', () => {
    // [zone, reset day, today, cycle start, cycle end]: Los Angeles springs
    // forward on 2026-03-08, Auckland falls back on 2026-04-05.
    const cases = [
      ['America/Los_Angeles', 8, '2026-03-20', '2026-03-08', '2026-04-08'],
      ['Pacific/Auckland', 5, '2026-04-20', '2026-04-05', '2026-05-05'],
    ] as const;
    for (const [tz, day, today, start, end] of cases) inZone(tz, () => {
      const db = mk();
      seed(db, { ts: midnight(start, -1), usd: 1 });
      seed(db, { ts: midnight(start), usd: 2 });
      seed(db, { ts: midnight(end, -1), usd: 4, source: 'copilot' });
      seed(db, { ts: midnight(end), usd: 8, source: 'copilot' });
      const b = buildBudget(db, {
        budgetUsd: 100, cycleStartDay: day, today,
        sourceBudgets: { claude: 50, copilot: 50, codex: null, cursor: null },
      })!;
      assert.equal(b.cycleStart, start);
      assert.equal(b.spentUsd, 6, tz);
      assert.equal(b.sources.find((s) => s.key === 'claude')!.spentUsd, 2, tz);
      assert.equal(b.sources.find((s) => s.key === 'copilot')!.spentUsd, 4, tz);
      assert.equal(oldSum(db, start, daysBefore(end, 1)), 6, tz);
    });
  });

  test("the Copilot split's window starts at local midnight", () => {
    for (const tz of ZONES) inZone(tz, () => {
      const db = mk();
      const first = daysBefore(localToday(), 6);
      seed(db, { ts: midnight(first, -1), usd: 1, source: 'copilot' });
      seed(db, { ts: midnight(first), usd: 2, source: 'copilot' });
      const copilot = buildSources(db, { days: 7, claudeUsd: 10 }).sources.find((s) => s.key === 'copilot')!;
      assert.equal(copilot.usd, 2, tz);
      assert.equal(oldSum(db, first, localToday(), `source = 'copilot'`), 2, tz);
    });
  });

  test("a feature's receipt starts at the window's first local midnight", () => {
    for (const tz of ZONES) inZone(tz, () => {
      const db = mk();
      const today = localToday();
      const yesterday = daysBefore(today, 1);
      const f = { key: 'faster-search', name: 'Faster search', repo: 'me/app', branch: 'feat/search' };
      seed(db, { ...f, ts: midnight(yesterday, -1), usd: 1 });
      seed(db, { ...f, ts: midnight(yesterday), usd: 2 });
      seed(db, { ...f, ts: midnight(today), usd: 4 });
      const r = buildScopeReceipt(db, { kind: 'feature', featureKey: 'faster-search', days: 2 })!;
      assert.equal(r.totalUsd, 6, tz);
      assert.equal(r.calls, 2, tz);
    });
  });

  test("a project's branch graph keeps only branches active since its window's first midnight", () => {
    for (const tz of ZONES) inZone(tz, () => {
      const db = mk();
      const today = localToday();
      seed(db, { ts: midnight(today, -1), usd: 1, session: 's1', repo: 'me/app', branch: 'feat/old' });
      seed(db, { ts: midnight(today, -1), usd: 2, session: 's2', repo: 'me/app', branch: 'feat/new' });
      seed(db, { ts: midnight(today), usd: 4, session: 's2', repo: 'me/app', branch: 'feat/new' });
      const g = buildBranchGraph(db, { projectKey: 'repo:me/app', days: 1 })!;
      assert.deepEqual(g.branches.map((b) => [b.branch, b.firstEventAt]), [['feat/new', midnight(today)]], tz);
    });
  });

  test("a feature's provenance and its sessions' events start at the window's first midnight", () => {
    for (const tz of ZONES) inZone(tz, () => {
      const db = mk();
      const today = localToday();
      const f = { key: 'k', name: 'K', repo: 'me/app', branch: 'feat/k' };
      seed(db, { ...f, ts: midnight(today, -1), usd: 1 });
      const since = `date('now', '-0 days', 'localtime')`;
      assert.equal(featureProvenance(db, ['k'], since).has('k'), false, tz);
      assert.equal(featureEventsBySession(db, ['s'], 'k', since).size, 0, tz);
      seed(db, { ...f, ts: midnight(today), usd: 2 });
      assert.equal(featureProvenance(db, ['k'], since).has('k'), true, tz);
      assert.deepEqual(featureEventsBySession(db, ['s'], 'k', since).get('s')!.map((e) => e.usd), [2], tz);
    });
  });

  test('usage detail for inclusive local days, on a 23-hour day and a 25-hour one', () => {
    inZone('America/Los_Angeles', () => {
      for (const day of ['2026-03-08', '2026-11-01']) {
        const db = mk();
        aroundDay(db, day);
        const cost = (o: { fromDate?: string; toDate?: string }) => sum(aggregateUsageDetail(db, o).map((r) => r.cost));
        assert.equal(cost({ fromDate: day, toDate: day }), 6, day);
        assert.equal(cost({ fromDate: day }), 14, day);
        assert.equal(cost({ toDate: day }), 7, day);
        assert.equal(oldSum(db, day, day), 6, day);
      }
    });
  });

  test('the first look counts subagent spend on its local days only', () => {
    inZone('America/Los_Angeles', () => {
      const db = mk();
      const day = '2026-11-01';
      const f = { key: 'k', name: 'K', repo: 'me/app', branch: 'feat/k' };
      seed(db, { ...f, ts: midnight(day, -1), usd: 100, agent: 'a1' });
      seed(db, { ...f, ts: midnight(day), usd: 3, agent: 'a1' });
      seed(db, { ...f, ts: midnight(day, 12 * 3_600_000), usd: 2 });
      seed(db, { ...f, ts: midnight(nextYmd(day), -1), usd: 5, agent: 'a1' });
      seed(db, { ...f, ts: midnight(nextYmd(day)), usd: 100, agent: 'a1' });
      const look = buildFirstLook(db, { from: day, to: day, hidden: [], now: new Date('2026-11-05T20:00:00.000Z') });
      assert.equal(look.totalUsd, 10);
      assert.match(look.fact ?? '', /^80% \(\$8\.00\) was spent by subagents/);
    });
  });

  test("the usual band counts each same weekday from its midnight to the next, either side of a DST change", () => {
    inZone('America/Los_Angeles', () => {
      const db = mk();
      const now = new Date(2026, 11, 10, 14, 30); // a Thursday; the band reaches back past 1 November
      for (let k = 1; k <= 8; k++) {
        const d = localToday(new Date(2026, 11, 10 - 7 * k));
        seed(db, { ts: midnight(d, -1), usd: 100 });   // the Wednesday before
        seed(db, { ts: midnight(d), usd: 1 });
        seed(db, { ts: midnight(nextYmd(d), -1), usd: 2 });
        seed(db, { ts: midnight(nextYmd(d)), usd: 100 }); // the Friday after
      }
      const band = buildDayTrail(db, { now }).band!;
      assert.equal(band.days, 8);
      assert.equal(band.median[1], 1);
      assert.equal(band.p75[23], 1);
      assert.equal(band.p25[24], 3);
      assert.equal(band.p75[24], 3);
    });
  });

  test('the per-source report still counts UTC days', () => {
    inZone('America/Los_Angeles', () => {
      const db = mk();
      const since = new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10);
      seed(db, { ts: new Date(Date.parse(`${since}T00:00:00.000Z`) - 1).toISOString(), usd: 1 });
      seed(db, { ts: `${since}T00:00:00.000Z`, usd: 2 });
      const r = buildSourceReport(db, { sourceLabel: 'Claude Code', sources: ['jsonl'], days: 3 });
      assert.equal(r.totals.costUsd, 2);
    });
  });
});
