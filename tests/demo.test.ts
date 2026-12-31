import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type DatabaseType from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { _setDbForTest } from '../src/db/db.js';
import { runRollup } from '../src/commands/rollup.js';
import {
  DEMO_HIDDEN_PATTERN,
  demoCacheReports,
  demoLimits,
  demoTranscriptTotals,
  seedDemoFindingStates,
  seedDemoLedger,
  writeDemoTranscripts,
} from '../src/demo/ledger.js';
import { buildWorthALook } from '../src/dashboard/data/worth-a-look.js';
import { buildRunning, RUNNING_IDLE_MS } from '../src/dashboard/data/running.js';
import { DEMO_MARKER, prepareDemoDir, runDemo } from '../src/commands/demo.js';
import { readFileSync } from 'node:fs';
import { buildScopeReceipt } from '../src/dashboard/data/receipt.js';
import { buildFeatureDetail } from '../src/dashboard/data/feature.js';
import { sessionGitStates, shippedKnowledge } from '../src/dashboard/data/shipped-state.js';
import { findCallLines, TranscriptLocator } from '../src/services/transcripts.js';
import { buildSessionTrail } from '../src/dashboard/data/session-trail.js';
import { findingAlerts } from '../src/services/finding-alerts.js';
import { hiddenFeatureKeys } from '../src/dashboard/lib/hidden-projects.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3') as typeof DatabaseType;

// The dashboard's windows run off the real clock, so the shared ledger is
// built for now. The determinism check uses a fixed afternoon.
const NOW = new Date();
const FIXED = new Date(2026, 11, 11, 15, 30);

async function built(now: Date): Promise<DatabaseType.Database> {
  const db = new Database(':memory:');
  runMigrations(db);
  seedDemoLedger(db, { now });
  _setDbForTest(db);
  const log = console.log;
  console.log = () => {};
  try {
    await runRollup({ cluster: false });
  } finally {
    console.log = log;
  }
  return db;
}

let db: DatabaseType.Database;
before(async () => {
  db = await built(NOW);
});
after(() => _setDbForTest(null));

const one = <T>(sql: string, ...args: unknown[]) => db.prepare(sql).get(...args) as T;
const ago = (days: number) => new Date(NOW.getTime() - days * 86_400_000).toISOString();

describe('the demo ledger covers the edge states', () => {
  test('every attribution step shows up, inferred ones marked', () => {
    const steps = (featureKey: string) =>
      buildScopeReceipt(db, { kind: 'feature', featureKey, days: 60 })!.attribution.map((a) => [a.label, a.inferred]);
    assert.deepEqual(steps('onboarding-tour'), [['Your session label', false]]);
    assert.deepEqual(steps('saved-searches'), [["The PR's title", false]]);
    assert.deepEqual(steps('offline-maps'), [["The PR's label", false]]);
    assert.deepEqual(steps('billing-export'), [['Branch name', true]]);
    assert.deepEqual(steps('mainline-fernwood-atlas-main'), [["The repo's main line", true]]);
  });

  test('a session with no title, one not scanned yet, and Copilot calls', () => {
    assert.ok(one<{ n: number }>(`SELECT COUNT(*) AS n FROM sessions WHERE title IS NULL`).n >= 1);
    const today = (db.prepare(`SELECT session_id AS id FROM sessions WHERE last_seen_at >= ?`).all(ago(0.5)) as { id: string }[]).map((r) => r.id);
    assert.ok([...sessionGitStates(db, today).values()].includes('unscanned'));
    assert.ok(one<{ n: number }>(`SELECT COUNT(*) AS n FROM usage_events WHERE source = 'copilot'`).n > 0);
  });

  test('a repo with no GitHub remote, so its PRs are not recorded', () => {
    const ids = (db.prepare(`SELECT DISTINCT session_id AS id FROM usage_events WHERE repo = 'local/field-notes'`).all() as { id: string }[]).map((r) => r.id);
    const commits = db.prepare(`SELECT commit_sha AS sha, repo, authored_at AS authoredAt FROM session_commits WHERE session_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids)) as Array<{ sha: string; repo: string; authoredAt: string }>;
    assert.ok(commits.length > 0);
    assert.equal(shippedKnowledge(db, ids, commits).prs?.kind, 'not-recorded');
  });

  test('scratch folders, a hidden project and a folder outside any repo', () => {
    assert.ok(one<{ n: number }>(`SELECT COUNT(*) AS n FROM usage_events WHERE project_dir LIKE '%/scratchpad%' AND repo IS NULL`).n > 0);
    assert.ok(one<{ n: number }>(`SELECT COUNT(*) AS n FROM usage_events WHERE repo LIKE ?`, `%${DEMO_HIDDEN_PATTERN}%`).n > 0);
    assert.ok(one<{ n: number }>(`SELECT COUNT(*) AS n FROM usage_events WHERE repo IS NULL AND project_dir NOT LIKE '%scratchpad%'`).n > 0);
  });

  test('subagents, a Workflow run, and the rates worth explaining', () => {
    assert.ok(one<{ n: number }>(`SELECT COUNT(*) AS n FROM agents WHERE workflow_id IS NULL`).n > 0);
    assert.ok(one<{ n: number }>(`SELECT COUNT(*) AS n FROM agents WHERE workflow_id IS NOT NULL`).n > 0);
    assert.ok(one<{ n: number }>(`SELECT COUNT(*) AS n FROM usage_events WHERE speed = 'fast'`).n > 0);
    assert.ok(one<{ n: number }>(`SELECT COUNT(*) AS n FROM usage_events WHERE web_search_requests > 0`).n > 0);
    assert.ok(one<{ n: number }>(`SELECT COUNT(*) AS n FROM usage_events WHERE cache_write_1h_tokens > 0`).n > 0);
  });

  test("the app's own rules find an anomaly", () => {
    assert.ok(one<{ n: number }>(`SELECT COUNT(*) AS n FROM anomalies WHERE dismissed_at IS NULL`).n > 0);
  });

  test('every kind of mechanical waste, priced: cache rebuilds, a retry loop and a runaway subagent', () => {
    const waste = db
      .prepare(`SELECT kind, severity, extra_usd AS extra, reason FROM anomalies WHERE kind IN ('runaway_agent', 'cache_rebuild', 'retry_loop') ORDER BY kind`)
      .all() as Array<{ kind: string; severity: string; extra: number; reason: string }>;
    assert.deepEqual(waste.map((w) => w.kind), ['cache_rebuild', 'retry_loop', 'runaway_agent']);
    for (const w of waste) assert.ok(w.extra > 5, `${w.kind} is priced`);
    // Loud and quiet: the menu bar counts the runaway, only Worth a look lists the rest.
    assert.deepEqual(waste.map((w) => w.severity), ['low', 'low', 'high']);
    assert.match(waste[1]!.reason, /^1 retry loop in 1 session over 7 days: .* The longest was 50 failed Bash calls in a row, \d+ of them the same call unchanged\.$/);
  });

  test('findings in every state after the demo step', () => {
    seedDemoFindingStates(db, NOW);
    const items = buildWorthALook(db, { showDismissed: true, hidden: [DEMO_HIDDEN_PATTERN], now: NOW }).items;
    const states = new Set(items.map((i) => i.state));
    for (const s of ['new', 'raised', 'reopened', 'ongoing']) assert.ok(states.has(s as never), `a ${s} finding`);
    assert.ok(items.some((i) => i.snoozedUntil !== null), 'a snoozed finding');
    assert.ok(items.some((i) => i.dismissed && i.snoozedUntil === null), 'a dismissed finding');
    // The retry loop was first seen the evening it ran, two days back, not on the window's last day.
    const loop = one<{ seen: string }>(`SELECT first_seen_at AS seen FROM anomalies WHERE kind = 'retry_loop'`);
    const ran = new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate() - 2, 20);
    assert.equal(Date.parse(loop.seen), ran.getTime());
  });

  test('one fresh change for the menu bar to notify about: a feature that grew three hours ago', () => {
    seedDemoFindingStates(db, NOW);
    const hiddenKeys = hiddenFeatureKeys(db, [DEMO_HIDDEN_PATTERN]);
    // Minutes after midnight, the demo's sessions "today" reach back into
    // yesterday, which then has a spike of its own to notify about.
    const justAfterMidnight = NOW.getHours() === 0 && NOW.getMinutes() < 30;
    const alerts = findingAlerts(db, { hiddenKeys, muted: [], now: NOW })
      .filter((a) => !(justAfterMidnight && a.event === 'new' && a.body.startsWith('A spending spike')));
    assert.deepEqual(alerts.map((a) => [a.event, a.severity, a.title, a.body]), [
      ['raised', 'high', 'A finding grew', 'A fast-burning feature is now high severity.'],
    ]);
    const grew = buildWorthALook(db, { showDismissed: false, hidden: [DEMO_HIDDEN_PATTERN], now: NOW }).items
      .find((i) => i.featureKey === 'offline-maps');
    assert.equal(grew?.state, 'raised');
  });

  test('a feature last worked on before the 30-day window', () => {
    const old = one<{ key: string } | undefined>(
      `SELECT feature_key AS key FROM feature_rollups GROUP BY feature_key HAVING MAX(date) < ? AND MAX(date) >= ?`,
      ago(31).slice(0, 10), ago(60).slice(0, 10)
    );
    assert.ok(old);
    assert.equal(buildFeatureDetail(db, { featureKey: old.key, days: 30 })?.totalUsd ?? 0, 0);
  });

  test('a merged PR, and an open one whose spend has not shipped yet', () => {
    const merged = buildFeatureDetail(db, { featureKey: 'saved-searches', days: 30 })!;
    assert.deepEqual(merged.releases.flatMap((g) => g.prs).map((p) => p.prNumber), [412]);
    const open = buildFeatureDetail(db, { featureKey: 'offline-maps', days: 30 })!;
    assert.equal(open.status, 'opened');
    assert.equal(open.releases.flatMap((g) => g.prs).length, 0);
    assert.ok(open.receipt!.otherCommitsUsd > 0 && open.receipt!.notShippedUsd > 0);
  });

  test('the weekly limit is forecast to run out before it resets', () => {
    const l = demoLimits(db, NOW.getTime());
    assert.ok(l.weekly && l.weekly.pct > 50 && l.weekly.pct < 100);
    assert.ok(l.forecast?.week?.runsOutAt);
    assert.ok(Date.parse(l.forecast!.week!.runsOutAt!) < Date.parse(l.weekly!.resetsAt!));
    assert.ok(one<{ n: number }>(`SELECT COUNT(*) AS n FROM limit_weeks`).n >= 4);
  });

  test('session trails: an overnight gap and its rebuild, a short-pause rebuild, minute buckets and lanes', () => {
    const id = (title: string) => (db.prepare(`SELECT session_id AS id FROM sessions WHERE title = ?`).get(title) as { id: string }).id;
    const tiles = buildSessionTrail(db, id('Cache map tiles for offline use'))!;
    assert.equal(tiles.mode, 'minute');
    // The night off, and the merge days later, both collapse.
    assert.ok(tiles.gaps.some((g) => g.ms > 14 * 3_600_000 && g.ms < 16 * 3_600_000), 'the overnight gap');
    const overnight = tiles.rebuilds.find((r) => r.cause === 'idle_long' && r.thread === 'main thread');
    assert.ok(overnight, 'a rebuild after the night');
    assert.ok(tiles.gaps.some((g) => overnight!.c === g.at + g.width), 'placed right after its gap');
    assert.equal(tiles.workflows.length, 1);
    assert.equal(tiles.workflows[0]!.agents, 3);
    assert.equal(tiles.commits.length, 2);
    assert.ok(tiles.prs.length + tiles.openPrs.length >= 1);

    const sidebar = buildSessionTrail(db, id('Wire saved searches into the sidebar'))!;
    assert.equal(sidebar.mode, 'call');
    assert.ok(sidebar.rebuilds.some((r) => r.cause === 'idle_short'));
    assert.deepEqual(sidebar.agents.map((a) => a.label), ['Explore']);
  });

  test('running now: warm, reported, lapsed behind a subagent, a 1-hour cache, and a hidden project left out', (t) => {
    // A fixed afternoon: minutes after midnight, today's sessions are too short
    // for a cache to have lapsed.
    const now = FIXED.getTime();
    const d = new Database(':memory:');
    t.after(() => d.close());
    runMigrations(d);
    seedDemoLedger(d, { now: FIXED });
    const list = buildRunning(d, { now, hidden: [DEMO_HIDDEN_PATTERN], baseUrl: '', reports: demoCacheReports(d, now) });
    const by = (title: string) => list.find((s) => s.title === title);
    const warm = by('Tighten the offline tile eviction')!;
    assert.equal(warm.cache.basis, 'inferred');
    assert.equal(warm.cache.ttl, '5m');
    assert.equal(warm.cache.warm, true);
    assert.ok(warm.cache.rebuildUsd! > 0);
    assert.equal(by('Draft the 2.4 release notes')!.cache.basis, 'reported');
    const parent = by('Trace the double sync retry')!;
    assert.equal(parent.cache.warm, false);
    assert.ok(parent.cache.from < parent.lastCallAt, 'the cache counts from the main thread, not the subagent');
    const hour = by('Profile the tile decoder')!;
    assert.equal(hour.cache.ttl, '1h');
    assert.equal(hour.cache.warm, true);
    assert.ok(now - Date.parse(hour.lastCallAt) > RUNNING_IDLE_MS, 'kept only by its warm cache');
    assert.equal(by('Water the planner seedlings'), undefined);
    assert.ok(!list.some((s) => s.feature?.key.includes('secret-garden')));
  });

  test("early in the day, today's sessions still start after midnight", () => {
    const d = new Database(':memory:');
    runMigrations(d);
    seedDemoLedger(d, { now: new Date(2026, 11, 11, 0, 50) });
    const midnight = new Date(2026, 11, 11).toISOString();
    const strays = d.prepare(`SELECT title FROM sessions WHERE last_seen_at >= ? AND first_seen_at < ?`).all(midnight, midnight);
    assert.deepEqual(strays, []);
    d.close();
  });

  test('every feature lists as many sessions as it counts', () => {
    const keys = (db.prepare(`SELECT DISTINCT feature_key AS k FROM feature_rollups WHERE date >= date('now', '-29 days', 'localtime')`).all() as Array<{ k: string }>).map((r) => r.k);
    assert.ok(keys.length > 5);
    for (const k of keys) {
      const vm = buildFeatureDetail(db, { featureKey: k, days: 30 })!;
      assert.equal(vm.sessions.length, vm.sessionCount, k);
    }
  });

  test('the same moment builds the same ledger', async () => {
    const sig = (d: DatabaseType.Database) =>
      d.prepare(`SELECT COUNT(*) AS n, ROUND(SUM(estimated_cost_usd), 6) AS usd, MIN(id) AS a, MAX(id) AS b, MIN(timestamp) AS t0, MAX(timestamp) AS t1 FROM usage_events`).get();
    const a = sig(await built(FIXED));
    const b = sig(await built(FIXED));
    assert.deepEqual(a, b);
    _setDbForTest(db);
  });
});

describe('demo transcripts', () => {
  test('recent sessions have them; older ones are gone, as after cleanup', async () => {
    const root = mkdtempSync(join(tmpdir(), 'tt-demo-claude-'));
    try {
      const files = writeDemoTranscripts(db, root, { now: NOW });
      assert.ok(files > 0);
      const loc = new TranscriptLocator(join(root, 'projects'));
      const recent = one<{ id: string; dir: string; ev: string }>(
        `SELECT e.session_id AS id, e.project_dir AS dir, e.id AS ev FROM usage_events e
          WHERE e.timestamp >= ? AND e.source = 'jsonl' AND e.agent_id IS NULL ORDER BY e.timestamp LIMIT 1`, ago(3)
      );
      const file = loc.file({ sessionId: recent.id, agentId: null, workflowId: null, projectDir: recent.dir });
      assert.ok(file);
      assert.equal((await findCallLines(file, recent.ev)).length, 1);
      const old = one<{ id: string; dir: string }>(`SELECT session_id AS id, project_dir AS dir FROM usage_events WHERE timestamp < ? AND source = 'jsonl' LIMIT 1`, ago(40));
      assert.equal(loc.file({ sessionId: old.id, agentId: null, workflowId: null, projectDir: old.dir }), null);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // The smoke test reads the transcripts back and expects these totals. The
  // demo's sessions sit at fixed local hours, so at 08:30 the window's edge,
  // 30 days back, falls inside one; at 00:30 it falls between sessions.
  test('they hold the calls and sessions demoTranscriptTotals counts, whatever the hour', () => {
    for (const at of [new Date(2026, 11, 12, 8, 30), new Date(2026, 11, 12, 0, 30)]) {
      const seed = new Database(':memory:');
      const root = mkdtempSync(join(tmpdir(), 'tt-demo-totals-'));
      try {
        runMigrations(seed);
        seedDemoLedger(seed, { now: at });
        writeDemoTranscripts(seed, root, { now: at });
        let calls = 0;
        const sessions = new Set<string>();
        for (const f of readdirSync(join(root, 'projects'), { recursive: true }) as string[]) {
          if (!f.endsWith('.jsonl')) continue;
          for (const line of readFileSync(join(root, 'projects', f), 'utf8').split('\n').filter(Boolean)) {
            const rec = JSON.parse(line) as { type: string; sessionId: string; message?: { usage?: unknown } };
            sessions.add(rec.sessionId);
            if (rec.type === 'assistant' && rec.message?.usage) calls++;
          }
        }
        const want = demoTranscriptTotals(seed, at);
        assert.deepEqual({ calls, sessions: sessions.size }, { calls: want.calls, sessions: want.sessions }, at.toString());
        if (at.getHours() === 8) {
          const since = new Date(at.getTime() - 30 * 86_400_000).toISOString();
          const inWindow = (seed.prepare(`SELECT COUNT(*) AS n FROM usage_events WHERE source = 'jsonl' AND timestamp >= ?`).get(since) as { n: number }).n;
          assert.ok(inWindow < want.calls, 'at 08:30 a session should start before the window and come whole');
        }
      } finally {
        seed.close();
        rmSync(root, { recursive: true, force: true });
      }
    }
  });
});

describe('the demo never touches a real ledger', () => {
  test('makes a fresh folder by default, and reuses only its own', () => {
    const live = join(tmpdir(), 'not-the-demo', 'tracker.db');
    const fresh = prepareDemoDir(undefined, live);
    try {
      assert.ok(fresh.created);
      assert.ok(existsSync(join(fresh.dir, DEMO_MARKER)));
      assert.equal(prepareDemoDir(fresh.dir, live).created, false);
    } finally {
      rmSync(fresh.dir, { recursive: true, force: true });
    }
  });

  test('refuses a folder that holds anything but a demo', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tt-not-demo-'));
    try {
      writeFileSync(join(dir, 'tracker.db'), '');
      assert.throws(() => prepareDemoDir(dir, join(tmpdir(), 'elsewhere.db')), /not a Tokentrail demo/);
      // An empty folder is fine to take over.
      const empty = join(dir, 'empty');
      mkdirSync(empty);
      assert.equal(prepareDemoDir(empty, join(tmpdir(), 'elsewhere.db')).created, false);
      assert.ok(readdirSync(empty).includes(DEMO_MARKER));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("refuses the live ledger's own folder", () => {
    const dir = mkdtempSync(join(tmpdir(), 'tt-live-'));
    try {
      writeFileSync(join(dir, DEMO_MARKER), '');
      assert.throws(() => prepareDemoDir(dir, join(dir, 'tracker.db')), /live ledger/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// Last: it points this process at the demo folder and closes the test database.
describe('tokentrail demo, end to end', () => {
  test('builds in its own folder and leaves the live ledger alone', async () => {
    const live = mkdtempSync(join(tmpdir(), 'tt-live-ledger-'));
    const dir = join(mkdtempSync(join(tmpdir(), 'tt-demo-e2e-')), 'demo');
    const env = { ...process.env };
    process.env.TRACKER_DB_PATH = join(live, 'tracker.db');
    const log = console.log;
    console.log = () => {};
    try {
      await runDemo({ dir, serve: false });
      assert.equal(existsSync(join(live, 'tracker.db')), false);
      assert.equal(process.env.TRACKER_DB_PATH, join(dir, 'tracker.db'));
      assert.ok(existsSync(join(dir, 'tracker.db')));
      assert.deepEqual(JSON.parse(readFileSync(join(dir, 'settings', 'settings.json'), 'utf8')).hiddenProjects, [DEMO_HIDDEN_PATTERN]);
      assert.equal(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')).monthlyBudgetUsd, 600);
      assert.ok(readdirSync(join(dir, 'claude', 'projects')).length > 0);

      // Pages don't refresh the ledger: a refresh would ingest the demo's
      // transcript files and record each one.
      const { buildServer } = await import('../src/dashboard/server.js');
      const { getDb } = await import('../src/db/db.js');
      const app = buildServer({ defaultDays: 30, authToken: null, freshen: false });
      for (const url of ['/', '/spend']) assert.equal((await app.inject({ url })).statusCode, 200);
      await new Promise((r) => setTimeout(r, 800));
      await app.close();
      assert.equal((getDb().prepare(`SELECT COUNT(*) AS n FROM ingest_file_state`).get() as { n: number }).n, 0);
    } finally {
      console.log = log;
      process.env = env;
      rmSync(live, { recursive: true, force: true });
      rmSync(join(dir, '..'), { recursive: true, force: true });
    }
  });
});
