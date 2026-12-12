import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { buildProjectDetail } from '../src/dashboard/data/project.js';

function makeDb() {
  const db = new Database(':memory:');
  runMigrations(db);
  return db;
}

function insertRollup(db: Database.Database, params: {
  date: string;
  featureKey: string;
  featureName: string;
  repo: string | null;
  cost: number;
  sessionIds: string;
  sessions: number;
}) {
  db.prepare(
    `INSERT INTO feature_rollups (id, date, feature_key, feature_name, repo, total_input_tokens, total_output_tokens, total_cost_usd, sessions_count, session_ids)
     VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?, ?)`
  ).run(
    `${params.date}::${params.featureKey}`,
    params.date,
    params.featureKey,
    params.featureName,
    params.repo,
    params.cost,
    params.sessions,
    params.sessionIds,
  );
}

describe('buildProjectDetail', () => {
  test('repo:* key aggregates every feature whose repo matches', () => {
    const db = makeDb();
    const today = db.prepare(`SELECT date('now','-1 day','localtime') AS d`).get() as { d: string };
    insertRollup(db, { date: today.d, featureKey: 'mainline-loschenbd-archi-main', featureName: 'archi (main)', repo: 'loschenbd/archi', cost: 100, sessionIds: 'sess-a', sessions: 1 });
    insertRollup(db, { date: today.d, featureKey: 'archi-onboarding', featureName: 'Archi onboarding', repo: 'loschenbd/archi', cost: 40, sessionIds: 'sess-b', sessions: 1 });
    insertRollup(db, { date: today.d, featureKey: 'other-feat', featureName: 'Other', repo: 'loschenbd/elsewhere', cost: 999, sessionIds: 'sess-c', sessions: 1 });

    const vm = buildProjectDetail(db, { projectKey: 'repo:loschenbd/archi', days: 7 });
    assert.ok(vm, 'vm should not be null');
    assert.equal(vm.projectName, 'archi');
    assert.equal(vm.totalUsd, 140);
    assert.equal(vm.featureCount, 2);
    assert.equal(vm.features[0]!.featureKey, 'mainline-loschenbd-archi-main');
    assert.equal(vm.features[1]!.featureKey, 'archi-onboarding');
  });

  test('local:* key maps to local/<basename> repos', () => {
    const db = makeDb();
    const today = db.prepare(`SELECT date('now','-1 day','localtime') AS d`).get() as { d: string };
    insertRollup(db, { date: today.d, featureKey: 'mainline-local-pm-toolkit-main', featureName: 'pm-toolkit (main)', repo: 'local/pm-toolkit', cost: 25, sessionIds: 'sess-1', sessions: 1 });

    const vm = buildProjectDetail(db, { projectKey: 'local:pm-toolkit', days: 7 });
    assert.ok(vm);
    assert.equal(vm.projectName, 'pm-toolkit');
    assert.equal(vm.totalUsd, 25);
  });

  test('feature:* key returns the single feature as a project', () => {
    const db = makeDb();
    const today = db.prepare(`SELECT date('now','-1 day','localtime') AS d`).get() as { d: string };
    insertRollup(db, { date: today.d, featureKey: 'outside:projects-scrapbook', featureName: 'Scrapbook', repo: null, cost: 70, sessionIds: 'sess-x', sessions: 1 });

    const vm = buildProjectDetail(db, { projectKey: 'feature:outside:projects-scrapbook', days: 7 });
    assert.ok(vm);
    assert.equal(vm.projectName, 'Scrapbook');
    assert.equal(vm.totalUsd, 70);
    assert.equal(vm.featureCount, 1);
  });

  test('unknown project key returns null', () => {
    const db = makeDb();
    const vm = buildProjectDetail(db, { projectKey: 'repo:nonexistent/repo', days: 7 });
    assert.equal(vm, null);
  });

  test('repo CSV needle does not partial-match a different repo', () => {
    const db = makeDb();
    const today = db.prepare(`SELECT date('now','-1 day','localtime') AS d`).get() as { d: string };
    // Two repos that share a substring — the CSV-sentinel match must
    // keep them separate.
    insertRollup(db, { date: today.d, featureKey: 'f1', featureName: 'F1', repo: 'loschenbd/archi-old', cost: 9999, sessionIds: 'a', sessions: 1 });
    insertRollup(db, { date: today.d, featureKey: 'f2', featureName: 'F2', repo: 'loschenbd/archi', cost: 50, sessionIds: 'b', sessions: 1 });

    const vm = buildProjectDetail(db, { projectKey: 'repo:loschenbd/archi', days: 7 });
    assert.ok(vm);
    assert.equal(vm.totalUsd, 50);
    assert.equal(vm.featureCount, 1);
  });

  test('avgUsdPerDay equals totalUsd / days', () => {
    const db = makeDb();
    const today = db.prepare(`SELECT date('now','-1 day','localtime') AS d`).get() as { d: string };
    insertRollup(db, { date: today.d, featureKey: 'archi-a', featureName: 'A', repo: 'loschenbd/archi', cost: 70, sessionIds: 'sess-a', sessions: 1 });
    const vm = buildProjectDetail(db, { projectKey: 'repo:loschenbd/archi', days: 7 })!;
    assert.equal(vm.avgUsdPerDay, 10);
  });

  test('weekStats totals + deltas over a 30d window with three explicit weeks', () => {
    const db = makeDb();
    const day = (n: number) => (db.prepare(`SELECT date('now','-${n} days','localtime') AS d`).get() as { d: string }).d;
    // This week (days 0..6): $200 across two days
    insertRollup(db, { date: day(0), featureKey: 'f1', featureName: 'F1', repo: 'loschenbd/archi', cost: 120, sessionIds: 'sA', sessions: 1 });
    insertRollup(db, { date: day(3), featureKey: 'f1', featureName: 'F1', repo: 'loschenbd/archi', cost: 80, sessionIds: 'sB', sessions: 1 });
    // Last week (days 7..13): $100
    insertRollup(db, { date: day(10), featureKey: 'f1', featureName: 'F1', repo: 'loschenbd/archi', cost: 100, sessionIds: 'sC', sessions: 1 });
    // Prior week (days 14..20): $50
    insertRollup(db, { date: day(17), featureKey: 'f1', featureName: 'F1', repo: 'loschenbd/archi', cost: 50, sessionIds: 'sD', sessions: 1 });

    const vm = buildProjectDetail(db, { projectKey: 'repo:loschenbd/archi', days: 30 })!;
    assert.equal(vm.weekStats.thisWeekUsd, 200);
    assert.equal(vm.weekStats.lastWeekUsd, 100);
    assert.equal(vm.weekStats.priorWeekUsd, 50);
    assert.equal(vm.weekStats.thisVsLastPct, 100);   // (200-100)/100
    assert.equal(vm.weekStats.lastVsPriorPct, 100);  // (100-50)/50
  });

  test('weekStats deltas handle a zero denominator', () => {
    const db = makeDb();
    const day = (n: number) => (db.prepare(`SELECT date('now','-${n} days','localtime') AS d`).get() as { d: string }).d;
    insertRollup(db, { date: day(0), featureKey: 'f', featureName: 'F', repo: 'loschenbd/archi', cost: 40, sessionIds: 's', sessions: 1 });
    const vm = buildProjectDetail(db, { projectKey: 'repo:loschenbd/archi', days: 30 })!;
    // Only this week has spend; lastWeek = priorWeek = 0
    assert.equal(vm.weekStats.thisWeekUsd, 40);
    assert.equal(vm.weekStats.lastWeekUsd, 0);
    assert.equal(vm.weekStats.priorWeekUsd, 0);
    assert.equal(vm.weekStats.thisVsLastPct, 100);   // 0 denom + nonzero num → 100
    assert.equal(vm.weekStats.lastVsPriorPct, 0);    // 0 denom + zero num → 0
  });

  test('peakDay is the highest-spend day with the top feature that day', () => {
    const db = makeDb();
    const day = (n: number) => (db.prepare(`SELECT date('now','-${n} days','localtime') AS d`).get() as { d: string }).d;
    insertRollup(db, { date: day(1), featureKey: 'small', featureName: 'Small feat', repo: 'loschenbd/archi', cost: 10, sessionIds: 'sA', sessions: 1 });
    insertRollup(db, { date: day(2), featureKey: 'big',   featureName: 'Big feat',   repo: 'loschenbd/archi', cost: 300, sessionIds: 'sB', sessions: 1 });
    insertRollup(db, { date: day(2), featureKey: 'tiny',  featureName: 'Tiny feat',  repo: 'loschenbd/archi', cost: 5,   sessionIds: 'sC', sessions: 1 });
    const vm = buildProjectDetail(db, { projectKey: 'repo:loschenbd/archi', days: 7 })!;
    assert.ok(vm.peakDay);
    assert.equal(vm.peakDay!.date, day(2));
    assert.equal(vm.peakDay!.totalUsd, 305);
    assert.equal(vm.peakDay!.featureKey, 'big');
    assert.equal(vm.peakDay!.featureName, 'Big feat');
  });

  test('peakDay is null when the project has no spend in-window', () => {
    // buildProjectDetail returns null for a zero-spend project; verify
    // that when there IS at least one rollup but it landed outside the
    // window, the resulting VM is null (existing contract) rather than
    // returning a broken peakDay.
    const db = makeDb();
    const day30 = (db.prepare(`SELECT date('now','-40 days','localtime') AS d`).get() as { d: string }).d;
    insertRollup(db, { date: day30, featureKey: 'old', featureName: 'Old', repo: 'loschenbd/archi', cost: 10, sessionIds: 'sX', sessions: 1 });
    const vm = buildProjectDetail(db, { projectKey: 'repo:loschenbd/archi', days: 30 });
    assert.equal(vm, null);
  });

  test('each feature carries lastActive and a zero-filled daily series', () => {
    const db = makeDb();
    const day = (n: number) => (db.prepare(`SELECT date('now','-${n} days','localtime') AS d`).get() as { d: string }).d;
    insertRollup(db, { date: day(1), featureKey: 'archi-a', featureName: 'A', repo: 'loschenbd/archi', cost: 25, sessionIds: 'sess-1', sessions: 1 });
    insertRollup(db, { date: day(3), featureKey: 'archi-a', featureName: 'A', repo: 'loschenbd/archi', cost: 75, sessionIds: 'sess-2', sessions: 1 });
    const vm = buildProjectDetail(db, { projectKey: 'repo:loschenbd/archi', days: 7 })!;
    const feat = vm.features.find((f) => f.featureKey === 'archi-a')!;
    assert.equal(feat.lastActive, day(1));
    assert.equal(feat.daily.length, 7);
    // daily is oldest→newest; day(1) is the second-to-last entry.
    const byDate = Object.fromEntries(feat.daily.map((d) => [d.date, d.totalUsd]));
    assert.equal(byDate[day(1)], 25);
    assert.equal(byDate[day(3)], 75);
    assert.equal(byDate[day(0)], 0);
  });

  test('feature status falls back to activity age when no branch links it', () => {
    const db = makeDb();
    const day = (n: number) => (db.prepare(`SELECT date('now','-${n} days','localtime') AS d`).get() as { d: string }).d;
    // No PR/commit rows → no branches, so every feature uses the age fallback.
    insertRollup(db, { date: day(1), featureKey: 'fresh', featureName: 'Fresh', repo: 'loschenbd/x', cost: 50, sessionIds: 's1', sessions: 1 });
    insertRollup(db, { date: day(20), featureKey: 'dormant', featureName: 'Dormant', repo: 'loschenbd/x', cost: 30, sessionIds: 's2', sessions: 1 });
    const vm = buildProjectDetail(db, { projectKey: 'repo:loschenbd/x', days: 30 })!;
    const status = new Map(vm.features.map((f) => [f.featureKey, f.status]));
    assert.equal(status.get('fresh'), 'opened');   // active within the 7-day cutoff
    assert.equal(status.get('dormant'), 'stale');   // last active 20 days ago
    // Age fallback never invents a "closed" state (only a merged branch closes).
    assert.ok(![...status.values()].includes('closed'));
  });

  test('feature status is "closed" when its linked branch has a merged PR', () => {
    const db = makeDb();
    const day = (n: number) => (db.prepare(`SELECT date('now','-${n} days','localtime') AS d`).get() as { d: string }).d;
    const ts = (n: number) => `${day(n)}T12:00:00Z`;
    // feature_rollup carries the branch→feature link via its `branches` CSV.
    db.prepare(
      `INSERT INTO feature_rollups (id, date, feature_key, feature_name, repo, total_input_tokens, total_output_tokens, total_cost_usd, sessions_count, session_ids, branches)
       VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?)`
    ).run('r-shipped', day(2), 'shipped-feat', 'Shipped', 'loschenbd/x', 80, 1, 'sess-1', 'feat/shipped');
    // a usage_event so the branch surfaces inside the window
    db.prepare(
      `INSERT INTO usage_events (id, session_id, timestamp, repo, branch, model) VALUES (?, ?, ?, ?, ?, ?)`
    ).run('u-shipped', 'sess-1', ts(2), 'loschenbd/x', 'feat/shipped', 'claude');
    // a merged PR for that branch → branch status 'merged' → feature 'closed'
    db.prepare(
      `INSERT INTO session_prs (session_id, repo, pr_number, pr_state, head_branch, merged_at) VALUES (?, ?, ?, ?, ?, ?)`
    ).run('sess-1', 'loschenbd/x', 42, 'merged', 'feat/shipped', ts(2));

    const vm = buildProjectDetail(db, { projectKey: 'repo:loschenbd/x', days: 30 })!;
    const feat = vm.features.find((f) => f.featureKey === 'shipped-feat')!;
    assert.equal(feat.status, 'closed');
  });

  test('feature reads "closed" from a merged PR even when its branch is out of the activity window', () => {
    const db = makeDb();
    const day = (n: number) => (db.prepare(`SELECT date('now','-${n} days','localtime') AS d`).get() as { d: string }).d;
    // Recent spend so the feature shows and the age fallback would say "opened"...
    db.prepare(
      `INSERT INTO feature_rollups (id, date, feature_key, feature_name, repo, total_input_tokens, total_output_tokens, total_cost_usd, sessions_count, session_ids, branches)
       VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?)`
    ).run('r-old', day(2), 'shipped-old', 'Shipped Old', 'loschenbd/x', 50, 1, 'sess-x', 'feat/shipped-old');
    // ...but NO usage_events for the branch, so it never surfaces in the branch
    // graph. Only the window-independent merged-PR lookup can mark it closed.
    db.prepare(
      `INSERT INTO session_prs (session_id, repo, pr_number, pr_state, head_branch, merged_at) VALUES (?, ?, ?, ?, ?, ?)`
    ).run('sess-x', 'loschenbd/x', 90, 'merged', 'feat/shipped-old', `${day(40)}T00:00:00Z`);

    const vm = buildProjectDetail(db, { projectKey: 'repo:loschenbd/x', days: 30 })!;
    const feat = vm.features.find((f) => f.featureKey === 'shipped-old')!;
    assert.equal(feat.status, 'closed');   // durable: merged PR wins over the recent-activity age fallback
  });

  test('feature is "closed" via attribution even when its branch was never recorded in the branches CSV', () => {
    const db = makeDb();
    const day = (n: number) => (db.prepare(`SELECT date('now','-${n} days','localtime') AS d`).get() as { d: string }).d;
    // Feature bucket keyed like the branch slug, but its rollup has NO branches CSV
    // (older repos never populated it) — the CSV path alone would miss this.
    db.prepare(
      `INSERT INTO feature_rollups (id, date, feature_key, feature_name, repo, total_input_tokens, total_output_tokens, total_cost_usd, sessions_count, session_ids, branches)
       VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?, ?, NULL)`
    ).run('r-ob', day(2), 'onboarding-wizard', 'Onboarding wizard', 'loschenbd/archi', 40, 1, 'sess-ob');
    // A merged PR whose head branch attributes (branch-slug) back to that feature key.
    db.prepare(
      `INSERT INTO session_prs (session_id, repo, pr_number, pr_state, head_branch, merged_at) VALUES (?, ?, ?, ?, ?, ?)`
    ).run('sess-ob', 'loschenbd/archi', 4, 'merged', 'onboarding-wizard', `${day(40)}T00:00:00Z`);

    const vm = buildProjectDetail(db, { projectKey: 'repo:loschenbd/archi', days: 30 })!;
    const feat = vm.features.find((f) => f.featureKey === 'onboarding-wizard')!;
    assert.equal(feat.status, 'closed');
  });

  test('anomalies expose a session cause when the anomaly is tied to a session', () => {
    const db = makeDb();
    const day = (n: number) => (db.prepare(`SELECT date('now','-${n} days','localtime') AS d`).get() as { d: string }).d;
    insertRollup(db, { date: day(1), featureKey: 'archi-a', featureName: 'A', repo: 'loschenbd/archi', cost: 100, sessionIds: 'sess-a', sessions: 1 });
    db.prepare(`INSERT INTO sessions (session_id, title) VALUES (?, ?)`).run('sess-a', 'Rework the pulses');
    db.prepare(`INSERT INTO anomalies (kind, date, feature_key, session_id, amount, baseline, multiplier, reason)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run('spike_day', day(1), 'archi-a', 'sess-a', 100, 10, 10, '100 — 10× the prior week\'s typical day');
    const vm = buildProjectDetail(db, { projectKey: 'repo:loschenbd/archi', days: 7 })!;
    const anom = vm.anomalies[0]!;
    assert.equal(anom.cause?.kind, 'session');
    assert.equal(anom.cause?.ref, 'sess-a');
    assert.equal(anom.cause?.label, 'Rework the pulses');
  });

  test('anomalies with no session but a feature key get a feature cause', () => {
    const db = makeDb();
    const day = (n: number) => (db.prepare(`SELECT date('now','-${n} days','localtime') AS d`).get() as { d: string }).d;
    insertRollup(db, { date: day(1), featureKey: 'archi-a', featureName: 'Feature A pretty', repo: 'loschenbd/archi', cost: 100, sessionIds: 'sess-a', sessions: 1 });
    db.prepare(`INSERT INTO anomalies (kind, date, feature_key, session_id, amount, baseline, multiplier, reason)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run('first_activity', day(1), 'archi-a', null, 100, 0, 100, 'first activity in 6 days');
    const vm = buildProjectDetail(db, { projectKey: 'repo:loschenbd/archi', days: 7 })!;
    const anom = vm.anomalies[0]!;
    assert.equal(anom.cause?.kind, 'feature');
    assert.equal(anom.cause?.ref, 'archi-a');
    assert.equal(anom.cause?.label, 'Feature A pretty');
  });

  test('unattributed block aggregates uncategorized-mainline for this project', () => {
    const db = makeDb();
    const day = (n: number) => (db.prepare(`SELECT date('now','-${n} days','localtime') AS d`).get() as { d: string }).d;
    insertRollup(db, { date: day(1), featureKey: 'uncategorized-mainline', featureName: 'Uncategorized mainline', repo: 'loschenbd/archi', cost: 40, sessionIds: 'sX', sessions: 1 });
    insertRollup(db, { date: day(2), featureKey: 'uncategorized-mainline', featureName: 'Uncategorized mainline', repo: 'loschenbd/archi', cost: 60, sessionIds: 'sY', sessions: 1 });
    insertRollup(db, { date: day(1), featureKey: 'good-feat', featureName: 'Good', repo: 'loschenbd/archi', cost: 20, sessionIds: 'sZ', sessions: 1 });
    const vm = buildProjectDetail(db, { projectKey: 'repo:loschenbd/archi', days: 7 })!;
    assert.ok(vm.unattributed);
    assert.equal(vm.unattributed!.totalUsd, 100);
    assert.equal(vm.unattributed!.sparkline.length, 7);
  });

  test('unattributed is null when the project has no uncategorized-mainline spend', () => {
    const db = makeDb();
    const day = (n: number) => (db.prepare(`SELECT date('now','-${n} days','localtime') AS d`).get() as { d: string }).d;
    insertRollup(db, { date: day(1), featureKey: 'clean', featureName: 'Clean', repo: 'loschenbd/archi', cost: 20, sessionIds: 's1', sessions: 1 });
    const vm = buildProjectDetail(db, { projectKey: 'repo:loschenbd/archi', days: 7 })!;
    assert.equal(vm.unattributed, null);
  });

  test('lists a Copilot session that has events but no sessions row', () => {
    const db = makeDb();
    const d = (db.prepare(`SELECT date('now','-1 day','localtime') AS d`).get() as { d: string }).d;
    insertRollup(db, { date: d, featureKey: 'archi-x', featureName: 'X', repo: 'loschenbd/archi', cost: 30, sessionIds: 's1,c0ffee00-abcd', sessions: 2 });
    db.prepare(`INSERT INTO sessions (session_id, title, first_seen_at, last_seen_at) VALUES ('s1', 'claude work', ?, ?)`).run(`${d}T10:00:00Z`, `${d}T10:00:00Z`);
    const ev = db.prepare(`INSERT INTO usage_events (id, session_id, timestamp, model, input_tokens, output_tokens, estimated_cost_usd, source) VALUES (?, ?, ?, ?, 0, 0, ?, ?)`);
    ev.run('e1', 's1', `${d}T10:00:00Z`, 'claude-opus', 20, 'claude');
    ev.run('c1', 'c0ffee00-abcd', `${d}T12:00:00Z`, 'gpt-5.5', 10, 'copilot');

    const vm = buildProjectDetail(db, { projectKey: 'repo:loschenbd/archi', days: 7 })!;
    assert.deepEqual(vm.sessions.map((s) => [s.sessionId, s.cost]).sort(), [['c0ffee00-abcd', 10], ['s1', 20]]);
    assert.equal(vm.sessions.find((s) => s.sessionId === 'c0ffee00-abcd')!.date, d);
  });
});

describe('buildProjectDetail: what the entity page needs', () => {
  const dayOf = (db: Database.Database) => (n: number) => (db.prepare(`SELECT date('now','-${n} days','localtime') AS d`).get() as { d: string }).d;

  test('the period before: its spend, and on how many days it spent', () => {
    const db = makeDb();
    const day = dayOf(db);
    insertRollup(db, { date: day(1), featureKey: 'f', featureName: 'F', repo: 'fernwood/atlas', cost: 50, sessionIds: 's1', sessions: 1 });
    // Days 7–13 are the 7 days before; two of them spent, one only on paper.
    insertRollup(db, { date: day(8), featureKey: 'f', featureName: 'F', repo: 'fernwood/atlas', cost: 10, sessionIds: 's2', sessions: 1 });
    insertRollup(db, { date: day(9), featureKey: 'f', featureName: 'F', repo: 'fernwood/atlas', cost: 5, sessionIds: 's3', sessions: 1 });
    insertRollup(db, { date: day(10), featureKey: 'f', featureName: 'F', repo: 'fernwood/atlas', cost: 0, sessionIds: 's4', sessions: 1 });
    insertRollup(db, { date: day(10), featureKey: 'g', featureName: 'G', repo: 'fernwood/atlas', cost: 0, sessionIds: 's5', sessions: 1 });
    // Outside both windows, and another project's: neither counts.
    insertRollup(db, { date: day(20), featureKey: 'f', featureName: 'F', repo: 'fernwood/atlas', cost: 99, sessionIds: 's6', sessions: 1 });
    insertRollup(db, { date: day(8), featureKey: 'h', featureName: 'H', repo: 'fernwood/lanterns', cost: 99, sessionIds: 's7', sessions: 1 });
    const vm = buildProjectDetail(db, { projectKey: 'repo:fernwood/atlas', days: 7 })!;
    assert.equal(vm.priorUsd, 15);
    assert.equal(vm.priorActiveDays, 2);
  });

  test('each week before this one: on how many days it spent', () => {
    const db = makeDb();
    const day = dayOf(db);
    for (const [n, cost] of [[0, 10], [8, 30], [9, 30], [11, 0], [15, 12]] as const) {
      insertRollup(db, { date: day(n), featureKey: 'f', featureName: 'F', repo: 'fernwood/atlas', cost, sessionIds: `s${n}`, sessions: 1 });
    }
    const vm = buildProjectDetail(db, { projectKey: 'repo:fernwood/atlas', days: 30 })!;
    assert.equal(vm.weekStats.lastWeekDays, 2);
    assert.equal(vm.weekStats.priorWeekDays, 1);
  });

  test("its sessions' commits, each piece of work once, and their PRs, open first", () => {
    const db = makeDb();
    const d = dayOf(db)(1);
    insertRollup(db, { date: d, featureKey: 'f', featureName: 'F', repo: 'fernwood/atlas', cost: 30, sessionIds: 's1,s2', sessions: 2 });
    const commit = db.prepare(`INSERT INTO session_commits (session_id, commit_sha, subject, authored_at, repo) VALUES (?, ?, ?, ?, 'fernwood/atlas')`);
    commit.run('s1', 'a1', 'feat: saved searches', `${d}T09:00:00Z`);
    commit.run('s2', 'a1', 'feat: saved searches', `${d}T09:00:00Z`);
    commit.run('s1', 'a2', 'feat: saved searches (#412)', `${d}T10:00:00Z`);
    commit.run('s2', 'b1', 'docs: offline notes', `${d}T11:00:00Z`);
    const pr = db.prepare(`INSERT INTO session_prs (session_id, repo, pr_number, pr_title, pr_url, pr_state, head_branch, merged_at) VALUES (?, 'fernwood/atlas', ?, ?, ?, ?, ?, ?)`);
    pr.run('s1', 412, 'Saved searches', 'u412', 'merged', 'feat/saved-searches', `${d}T10:00:00Z`);
    pr.run('s2', 412, 'Saved searches', 'u412', 'merged', 'feat/saved-searches', `${d}T10:00:00Z`);
    pr.run('s2', 420, 'Offline maps', 'u420', 'open', 'feat/offline-maps', null);
    pr.run('s2', 399, 'Old idea', 'u399', 'closed', 'feat/old-idea', null);

    const vm = buildProjectDetail(db, { projectKey: 'repo:fernwood/atlas', days: 7 })!;
    assert.deepEqual(vm.commits.map((l) => (l.kind === 'pr' ? `#${l.pr.prNumber} ×${l.commits}` : l.kind === 'commit' ? l.subject : l.version)), ['docs: offline notes', '#412 ×2']);
    assert.deepEqual(vm.prs.map((p) => [p.prNumber, p.state]), [[420, 'open'], [412, 'merged'], [399, 'closed']]);
    // An open PR has no cost to make yet: unknown, never $0.
    assert.equal(vm.prs[0]!.usd, null);
  });
});
