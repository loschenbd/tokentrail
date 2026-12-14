import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import type DatabaseType from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { buildOverview } from '../src/dashboard/data/overview.js';
import { buildTodayVM } from '../src/dashboard/data/today.js';
import { buildToday } from '../src/dashboard/data/api.js';
import { buildWorthALook } from '../src/dashboard/data/worth-a-look.js';
import {
  normalizeProjectToken,
  matchesHiddenPattern,
  hiddenFeatureKeys,
  rollupVisiblePredicate,
  anomalyVisiblePredicate,
  shownAnomalyPredicate,
} from '../src/dashboard/lib/hidden-projects.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3') as typeof DatabaseType;

function makeDb(): DatabaseType.Database {
  const db = new Database(':memory:');
  runMigrations(db);
  return db;
}

function daysAgo(n: number): string {
  const d = new Date();
  d.setDate(d.getDate() - n);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function seedRollups(
  db: DatabaseType.Database,
  rows: Array<{ date: string; cost: number; featureKey: string; featureName?: string; repo?: string }>
): void {
  const insert = db.prepare(`
    INSERT INTO feature_rollups (id, date, feature_key, feature_name, repo, total_cost_usd, sessions_count)
    VALUES (@id, @date, @key, @name, @repo, @cost, 1)
  `);
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    insert.run({
      id: `h-${i}`,
      date: r.date,
      key: r.featureKey,
      name: r.featureName ?? r.featureKey,
      repo: r.repo ?? null,
      cost: r.cost,
    });
  }
}

describe('normalizeProjectToken / matchesHiddenPattern', () => {
  test('normalizes case, spaces, underscores, and path separators to hyphens', () => {
    assert.equal(normalizeProjectToken('Side Project'), 'side-project');
    assert.equal(normalizeProjectToken('side_project'), 'side-project');
    assert.equal(normalizeProjectToken('/Users/me/Projects/side-project/'), 'users-me-projects-side-project');
  });

  test('matches when any candidate contains the pattern', () => {
    assert.equal(matchesHiddenPattern(['side-project'], 'loschenbd/side-project'), true);
    assert.equal(matchesHiddenPattern(['side-project'], 'Side Project'), true);
    assert.equal(matchesHiddenPattern(['side-project'], 'archi', null, undefined), false);
    assert.equal(matchesHiddenPattern([], 'side-project'), false);
  });
});

describe('hiddenFeatureKeys', () => {
  test('resolves keys via repo slug, local alias, and repo-less outside bucket', () => {
    const db = makeDb();
    seedRollups(db, [
      { date: daysAgo(1), cost: 10, featureKey: 'pitch-deck', repo: 'loschenbd/side-project' },
      { date: daysAgo(1), cost: 5, featureKey: 'outside:code-setup', repo: 'local/side-project-claude-code-setup' },
      { date: daysAgo(1), cost: 3, featureKey: 'outside:projects-side-project', featureName: 'Side Project' },
      { date: daysAgo(1), cost: 20, featureKey: 'archi-homepage', repo: 'loschenbd/archi' },
    ]);
    const keys = hiddenFeatureKeys(db, ['side-project']).sort();
    assert.deepEqual(keys, ['outside:code-setup', 'outside:projects-side-project', 'pitch-deck']);
  });

  test('empty patterns resolve to no keys and a pass-through predicate', () => {
    const db = makeDb();
    seedRollups(db, [{ date: daysAgo(1), cost: 10, featureKey: 'x', repo: 'a/side-project' }]);
    assert.deepEqual(hiddenFeatureKeys(db, []), []);
    assert.equal(rollupVisiblePredicate([]), '1=1');
  });

  test('predicate escapes single quotes in feature keys', () => {
    assert.equal(rollupVisiblePredicate(["it's"]), `feature_key NOT IN ('it''s')`);
  });
});

describe('anomaly visibility predicates', () => {
  test('anomalyVisiblePredicate COALESCEs feature_key so NULL rows survive', () => {
    assert.equal(anomalyVisiblePredicate([]), '1=1');
    assert.equal(
      anomalyVisiblePredicate(['hidden-feat']),
      `COALESCE(feature_key, '') NOT IN ('hidden-feat')`
    );
  });

  test('shownAnomalyPredicate pairs the dismissed + visibility clauses', () => {
    // The snooze is judged by the caller's clock, never SQLite's 'now'.
    const now = new Date('2026-12-11T15:00:00Z');
    const notSnoozed = `(snoozed_until IS NULL OR snoozed_until <= strftime('%Y-%m-%dT%H:%M:%SZ', '2026-12-11T15:00:00.000Z'))`;
    // Active-only (default): every clause, so a caller cannot keep one and
    // silently drop another — the bug that made the menubar disagree.
    assert.equal(
      shownAnomalyPredicate(['h'], { now }),
      `dismissed_at IS NULL AND ${notSnoozed} AND resolved_at IS NULL AND COALESCE(feature_key, '') NOT IN ('h')`
    );
    // includeDismissed keeps dismissed and snoozed rows but STILL drops
    // settled ones and applies visibility.
    assert.equal(
      shownAnomalyPredicate(['h'], { includeDismissed: true, now }),
      `resolved_at IS NULL AND COALESCE(feature_key, '') NOT IN ('h')`
    );
    // No hidden projects → visibility is a no-op.
    assert.equal(shownAnomalyPredicate([], { now }), `dismissed_at IS NULL AND ${notSnoozed} AND resolved_at IS NULL AND 1=1`);
  });
});

describe('anomaly visibility parity across surfaces', () => {
  function insertAnomaly(
    db: DatabaseType.Database,
    o: { date: string; featureKey: string; amount: number; dismissed?: boolean }
  ): void {
    db.prepare(
      `INSERT INTO anomalies (kind, date, feature_key, session_id, amount, baseline, multiplier, reason, dismissed_at, severity)
       VALUES ('feature_spike', @date, @key, NULL, @amount, 1, 10, '10x baseline', @dismissed, 'medium')`
    ).run({ date: o.date, key: o.featureKey, amount: o.amount, dismissed: o.dismissed ? '2026-06-15T00:00:00Z' : null });
  }

  test('an active anomaly on a hidden project is dropped by menubar, overview, and Worth a look alike', () => {
    const db = makeDb();
    const today = daysAgo(0);
    // Rollups let hiddenFeatureKeys() resolve the ACME pattern → its feature_key.
    seedRollups(db, [
      { date: today, cost: 52, featureKey: 'outside:projects-acme', featureName: 'ACME' },
      { date: today, cost: 12, featureKey: 'archi-homepage', repo: 'loschenbd/archi' },
    ]);
    insertAnomaly(db, { date: today, featureKey: 'outside:projects-acme', amount: 52 }); // hidden
    insertAnomaly(db, { date: today, featureKey: 'archi-homepage', amount: 12 });       // visible

    const hidden = ['acme'];
    // Menubar today API
    const todayResp = buildToday(db, { hidden });
    assert.equal(todayResp.anomalyCount, 1);
    assert.equal(todayResp.topAnomaly!.amount, 12);
    // Overview page
    const overview = buildOverview({ db, days: 1, hidden });
    assert.deepEqual(overview.anomalies.map((a) => a.featureKey), ['archi-homepage']);
    // Worth a look page
    const wal = buildWorthALook(db, { showDismissed: false, hidden });
    assert.deepEqual(wal.items.map((i) => i.featureKey), ['archi-homepage']);
  });
});

describe('buildOverview with hidden projects', () => {
  function seededDb(): DatabaseType.Database {
    const db = makeDb();
    seedRollups(db, [
      { date: daysAgo(1), cost: 40, featureKey: 'archi-homepage', repo: 'loschenbd/archi' },
      { date: daysAgo(2), cost: 60, featureKey: 'pitch-deck', repo: 'loschenbd/side-project' },
      { date: daysAgo(3), cost: 10, featureKey: 'outside:projects-side-project', featureName: 'Side Project' },
    ]);
    return db;
  }

  test('excludes hidden spend from totals, projects, and day bands', () => {
    const vm = buildOverview({ db: seededDb(), days: 30, hidden: ['side-project'] });
    assert.equal(vm.totalUsd, 40);
    assert.deepEqual(vm.projects.map((p) => p.name), ['archi']);
    assert.ok(vm.topFeatures.every((f) => f.featureKey !== 'pitch-deck'));
    for (const day of vm.days) {
      const bandSum = Object.values(day.bands).reduce((s, v) => s + v, 0);
      assert.equal(Math.round((bandSum + day.unattributedTotal) * 100) / 100, day.total);
    }
  });

  test('no hidden param leaves everything visible (back-compat)', () => {
    const vm = buildOverview({ db: seededDb(), days: 30 });
    assert.equal(vm.totalUsd, 110);
    assert.deepEqual(vm.projects.map((p) => p.name).sort(), ['Side Project', 'archi', 'side-project']);
  });

  test('color slots stay stable when hiding toggles, but hidden keys leave the emitted map', () => {
    const db = seededDb();
    const shown = buildOverview({ db, days: 30 });
    const hidden = buildOverview({ db, days: 30, hidden: ['side-project'] });
    assert.equal(hidden.projectColors['repo:loschenbd/archi'], shown.projectColors['repo:loschenbd/archi']);
    // The map is serialized into page HTML — no hidden project may appear.
    assert.ok(Object.keys(hidden.projectColors).every((k) => !k.includes('side-project')));
  });
});

describe('buildTodayVM / buildToday with hidden projects', () => {
  test('today view excludes hidden rollups and sessions', () => {
    const db = makeDb();
    seedRollups(db, [
      { date: daysAgo(0), cost: 7, featureKey: 'archi-homepage', repo: 'loschenbd/archi' },
      { date: daysAgo(0), cost: 9, featureKey: 'pitch-deck', repo: 'loschenbd/side-project' },
    ]);
    const now = new Date().toISOString();
    const insertEvent = db.prepare(`
      INSERT INTO usage_events (id, session_id, timestamp, model, estimated_cost_usd, project_dir, repo, inferred_feature_key, inferred_feature_name)
      VALUES (@id, @sid, @ts, 'claude-test', @usd, @dir, @repo, @fk, @fn)
    `);
    insertEvent.run({ id: 'e1', sid: 's-archi', ts: now, usd: 7, dir: '/Users/me/Projects/archi', repo: 'loschenbd/archi', fk: 'archi-homepage', fn: 'Archi homepage' });
    insertEvent.run({ id: 'e2', sid: 's-side', ts: now, usd: 9, dir: '/Users/me/Projects/side-project', repo: 'loschenbd/side-project', fk: 'pitch-deck', fn: 'Pitch deck' });

    const vm = buildTodayVM(db, { hidden: ['side-project'] });
    assert.equal(vm.todayUsd, 7);
    assert.equal(vm.sessionsToday, 1);
    assert.deepEqual(vm.sessions.map((s) => s.projectName), ['archi']);
    const hourlyTotal = vm.hourly.reduce((s, h) => s + h.usd, 0);
    assert.equal(hourlyTotal, 7);
    for (const h of vm.hourly) {
      assert.ok(h.projects.every((p) => p.name !== 'side-project'));
    }
  });

  test('/api/today payload excludes hidden projects and cache respects the setting', () => {
    const db = makeDb();
    seedRollups(db, [
      { date: daysAgo(0), cost: 7, featureKey: 'archi-homepage', repo: 'loschenbd/archi' },
      { date: daysAgo(0), cost: 9, featureKey: 'pitch-deck', repo: 'loschenbd/side-project' },
    ]);
    const visible = buildToday(db, { hidden: [] });
    assert.equal(visible.todayUsd, 16);
    // Same DB state, different hidden setting: must not serve the cached payload.
    const filtered = buildToday(db, { hidden: ['side-project'] });
    assert.equal(filtered.todayUsd, 7);
    assert.deepEqual(filtered.topProjects.map((p) => p.name), ['archi']);
    assert.ok(filtered.menubar.trend.projects.every((p) => p.name !== 'side-project'));
  });
});
