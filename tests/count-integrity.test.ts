import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { _setDbForTest } from '../src/db/db.js';
import { _setSettingsDirForTest } from '../src/lib/settings.js';
import { runIngest } from '../src/commands/ingest.js';
import { decodeProjectDir } from '../src/services/git.js';
import { projectFolderFor } from '../src/lib/attribution.js';
import { agentCostSummary, agentRuns } from '../src/services/agent-costs.js';
import { contextCostSummary } from '../src/services/context-costs.js';
import { runRollup } from '../src/commands/rollup.js';
import { buildSessions } from '../src/commands/sessions.js';
import { buildFeatureReport, buildSourceReport } from '../src/commands/report.js';
import { buildFocusRows } from '../src/commands/export.js';
import { callTool, visibleUsage } from '../src/mcp/tools.js';
import { buildOverview } from '../src/dashboard/data/overview.js';
import { buildProjectDetail } from '../src/dashboard/data/project.js';
import { buildFeatureDetail } from '../src/dashboard/data/feature.js';
import { buildScopeReceipt, buildSessionReceipt } from '../src/dashboard/data/receipt.js';
import { buildToday } from '../src/dashboard/data/api.js';
import { buildTodayVM } from '../src/dashboard/data/today.js';
import { TranscriptLocator } from '../src/services/transcripts.js';
import { seedDemoLedger } from '../src/demo/ledger.js';
import { resetConfigCache } from '../src/lib/config.js';
import {
  APP,
  COMPACT_FIRST_ROW,
  WT_DIR,
  assistant,
  at,
  user,
  COUNT_TRUTH,
  FORKED_SKILL,
  localDay,
  WT,
  hardLinkCopy,
  writeHookLog,
  writeCountTranscripts,
  type CountFiles,
} from './fixtures/count-transcripts.js';

// Fixtures from the transcript shapes that made other trackers double-count
// or drop spend: a session moved to a worktree (its rows copied into a
// second project folder), a compaction summary stamped hours early, and a
// forked skill's subagent. See tests/fixtures/count-transcripts.ts.

const roots: string[] = [];
const savedConfig = process.env.TOKENTRAIL_CONFIG;
before(() => {
  // An empty config file, so no featureOverrides of the machine's own apply.
  const dir = mkdtempSync(join(tmpdir(), 'tt-count-config-'));
  roots.push(dir);
  writeFileSync(join(dir, 'config.json'), '{}');
  process.env.TOKENTRAIL_CONFIG = join(dir, 'config.json');
  resetConfigCache();
});
after(() => {
  if (savedConfig === undefined) delete process.env.TOKENTRAIL_CONFIG;
  else process.env.TOKENTRAIL_CONFIG = savedConfig;
  resetConfigCache();
  for (const d of roots) rmSync(d, { recursive: true, force: true });
});

type World = { dir: string; fx: CountFiles };
const saved = { config: process.env.CLAUDE_CONFIG_DIR, log: process.env.TRACKER_LOG_DIR };

function world(): World {
  const dir = mkdtempSync(join(tmpdir(), 'tt-count-'));
  roots.push(dir);
  writeHookLog(join(dir, 'hooks'));
  process.env.CLAUDE_CONFIG_DIR = dir;
  process.env.TRACKER_LOG_DIR = join(dir, 'hooks');
  _setSettingsDirForTest(join(dir, 'settings'));
  return { dir, fx: writeCountTranscripts(dir) };
}

/** Ingest `files` in this order into a fresh ledger; return it. */
async function ledger(files: string[]): Promise<Database.Database> {
  const db = new Database(':memory:');
  runMigrations(db);
  _setDbForTest(db);
  await runIngest({ files });
  return db;
}

afterEach(() => {
  _setDbForTest(null);
  _setSettingsDirForTest(null);
  for (const [key, value] of [['CLAUDE_CONFIG_DIR', saved.config], ['TRACKER_LOG_DIR', saved.log]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

type EventRow = { id: string; session_id: string; project_dir: string | null; agent_id: string | null; output_tokens: number };
const events = (db: Database.Database) =>
  db.prepare('SELECT id, session_id, project_dir, agent_id, output_tokens FROM usage_events ORDER BY id').all() as EventRow[];

const byId = <T extends { id: string }>(rows: T[]) => new Map(rows.map((r) => [r.id, r]));

describe('every message counts once, wherever its transcript was copied', () => {
  let w: World;
  beforeEach(() => (w = world()));

  for (const order of ['listed', 'reversed'] as const) {
    test(`the full set, no more and no less (${order} order)`, async () => {
      const files = order === 'listed' ? w.fx.files : [...w.fx.files].reverse();
      const db = await ledger(files);
      const got = events(db);
      assert.deepEqual(got.map((e) => e.id), COUNT_TRUTH.map((t) => t.id).sort());
      const truth = byId(COUNT_TRUTH);
      for (const e of got) {
        const t = truth.get(e.id)!;
        assert.equal(e.session_id, t.session, `${e.id} session`);
        assert.equal(e.agent_id, t.agent, `${e.id} agent`);
        // A streamed message is written over several lines; the last has the full output.
        assert.equal(e.output_tokens, t.outputTokens, `${e.id} output tokens`);
      }
    });

    test(`a moved session's earlier turns stay in the folder they were made in (${order} order)`, async () => {
      const files = order === 'listed' ? w.fx.files : [...w.fx.files].reverse();
      const db = await ledger(files);
      const got = byId(events(db));
      for (const t of COUNT_TRUTH.filter((t) => t.session === 'sess-moved')) {
        assert.equal(got.get(t.id)!.project_dir, decodeProjectDir(t.folder), `${t.id} credited to the wrong folder`);
      }
      const session = db.prepare(`SELECT project_dir FROM sessions WHERE session_id = 'sess-moved'`).get() as { project_dir: string };
      assert.equal(session.project_dir, decodeProjectDir(APP), 'the session belongs where it started');
    });
  }

  test('a later tail read of the worktree copy keeps the session where it started', async () => {
    const [, copy] = w.fx.moved;
    const db = await ledger(w.fx.files);
    appendFileSync(copy, assistant('sess-moved', WT_DIR, 'worktree-wt', at(1, 9, 40), 'msg_w5', 1_000));
    await runIngest({ files: [copy] });
    assert.equal(byId(events(db)).get('msg_w5')!.project_dir, decodeProjectDir(WT));
    const session = db.prepare(`SELECT project_dir FROM sessions WHERE session_id = 'sess-moved'`).get() as { project_dir: string };
    assert.equal(session.project_dir, decodeProjectDir(APP));
  });

  test('a project reached through a symlink keeps one folder, its real path', async () => {
    // A session run in a symlinked directory, its transcript hard-linked into
    // the folder named after the directory's real path. It also cd's into a
    // subdirectory no session started in, and starts a subagent in a
    // worktree of its own: neither cwd names a folder.
    const base = mkdtempSync(join(tmpdir(), 'tt-count-link-'));
    roots.push(base);
    mkdirSync(join(base, 'app-real', 'docs'), { recursive: true });
    const link = join(base, 'app');
    symlinkSync(join(base, 'app-real'), link);
    const linkFolder = projectFolderFor(link);
    const realFolder = projectFolderFor(realpathSync(link));
    const main = (folder: string) => join(w.fx.projects, folder, 'sess-link.jsonl');
    const agent = (folder: string) => join(w.fx.projects, folder, 'sess-link', 'subagents', 'agent-a77.jsonl');
    for (const folder of [linkFolder, realFolder]) mkdirSync(join(w.fx.projects, folder, 'sess-link', 'subagents'), { recursive: true });
    writeFileSync(
      main(linkFolder),
      user('sess-link', link, 'main', at(2, 10, 0), 'Tidy up') +
        assistant('sess-link', link, 'main', at(2, 10, 1), 'msg_l1', 500) +
        assistant('sess-link', join(link, 'docs'), 'main', at(2, 10, 2), 'msg_l2', 600)
    );
    const agentCwd = join(link, '.claude', 'worktrees', 'agent-a77');
    writeFileSync(agent(linkFolder), assistant('sess-link', agentCwd, 'worktree-agent-a77', at(2, 10, 3), 'msg_la', 700, { extra: { agentId: 'a77', isSidechain: true } }));
    linkSync(main(linkFolder), main(realFolder));
    linkSync(agent(linkFolder), agent(realFolder));
    const files = [main(linkFolder), agent(linkFolder), main(realFolder), agent(realFolder)];
    const real = decodeProjectDir(realFolder);
    for (const order of [files, [...files].reverse()]) {
      const db = await ledger(order);
      for (const id of ['msg_l1', 'msg_l2', 'msg_la']) assert.equal(byId(events(db)).get(id)!.project_dir, real, `${id}`);
      const session = db.prepare(`SELECT project_dir FROM sessions WHERE session_id = 'sess-link'`).get() as { project_dir: string };
      assert.equal(session.project_dir, real);
      // A later tail read that starts in the subdirectory.
      appendFileSync(main(linkFolder), assistant('sess-link', join(link, 'docs'), 'main', at(2, 10, 4), `msg_lt${order === files ? 1 : 2}`, 800));
      await runIngest({ files: order });
      assert.equal(byId(events(db)).get(`msg_lt${order === files ? 1 : 2}`)!.project_dir, real, 'tail read');
    }
  });

  test('reading the worktree copy again after the original adds nothing', async () => {
    const [original, copy] = w.fx.moved;
    const db = await ledger([original]);
    const n = events(db).length;
    await runIngest({ files: [copy] });
    const added = events(db).filter((e) => !COUNT_TRUTH.some((t) => t.id === e.id));
    assert.deepEqual(added, []);
    assert.equal(events(db).length, n + 2, 'only the two turns made in the worktree are new');
    assert.equal(byId(events(db)).get('msg_w3')!.project_dir, decodeProjectDir(WT));
  });

  test('a transcript hard-linked into a second folder (a renamed project) counts once, in its own folder', async () => {
    const link = hardLinkCopy(w.fx.projects, APP, 'sess-plain', '-work-acme-application');
    for (const files of [[...w.fx.files, link], [link, ...w.fx.files]]) {
      const db = await ledger(files);
      const plain = events(db).filter((e) => e.session_id === 'sess-plain');
      assert.equal(plain.length, 3);
      for (const e of plain) assert.equal(e.project_dir, decodeProjectDir(APP), `${e.id} moved to the link's folder`);
      const s = db.prepare(`SELECT project_dir FROM sessions WHERE session_id = 'sess-plain'`).get() as { project_dir: string };
      assert.equal(s.project_dir, decodeProjectDir(APP));
    }
  });
});

describe('a compaction summary stamped hours early', () => {
  test("doesn't move the session's start, or where and when it worked", async () => {
    const w = world();
    const db = await ledger(w.fx.files);
    const s = db.prepare(`SELECT first_seen_at, title FROM sessions WHERE session_id = 'sess-compact'`).get() as {
      first_seen_at: string;
      title: string;
    };
    assert.equal(s.first_seen_at, COMPACT_FIRST_ROW, 'the summary row backdated the session');
    assert.equal(s.title, 'Profile the import');
    const early = db
      .prepare(`SELECT kind, value, first_at FROM session_git_signals WHERE session_id = 'sess-compact' AND first_at < ?`)
      .all(COMPACT_FIRST_ROW);
    assert.deepEqual(early, [], 'a git signal was dated from the summary row');
  });
});

describe("a forked skill's subagent", () => {
  test('counts toward its session, as a subagent named after the skill', async () => {
    const w = world();
    const db = await ledger(w.fx.files);
    const sub = events(db).filter((e) => e.agent_id === FORKED_SKILL.agentId).map((e) => e.id);
    assert.deepEqual(sub, ['msg_k1', 'msg_k2']);
    const agent = db.prepare('SELECT session_id, agent_type, skill FROM agents WHERE agent_id = ?').get(FORKED_SKILL.agentId) as {
      session_id: string;
      agent_type: string;
      skill: string;
    };
    assert.deepEqual(agent, { session_id: 'sess-skill', agent_type: 'general-purpose', skill: FORKED_SKILL.command });
    // The agents view names it after the skill, not the start of its brief.
    const run = agentRuns(db, '2000-01-01').find((r) => r.id === FORKED_SKILL.agentId)!;
    assert.equal(run.description, `/${FORKED_SKILL.command} (forked skill)`);
    assert.equal(run.sessionId, 'sess-skill');
  });

  test('is named after the skill whichever transcript is read first', async () => {
    const w = world();
    for (const files of [w.fx.files, [...w.fx.files].reverse()]) {
      const db = await ledger(files);
      const run = agentRuns(db, '2000-01-01').find((r) => r.id === FORKED_SKILL.agentId)!;
      assert.equal(run.description, `/${FORKED_SKILL.command} (forked skill)`);
    }
  });
});

// Every surface that reports a dollar total, checked against the events it
// covers: exactly where it reads them, within its cent rounding where it
// reads the daily rollup (one rounded row per day and feature). Each
// breakdown must sum to its own total, never to a top N. Run on the
// fixtures above and on the demo ledger, which adds Copilot calls, the main
// line, a Workflow run and spend from before the 30-day window.
type Surfaces = { db: Database.Database; home: string; days: number };

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const near = (actual: number, expected: number, tol: number, what: string) =>
  assert.ok(Math.abs(actual - expected) <= tol + 1e-9, `${what}: ${actual} vs ${expected} (allowed ${tol})`);
const isoDay = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

function everyTotalSumsTheFullSet(label: string, build: () => Promise<Surfaces>): void {
  describe(`every total sums the full set: ${label}`, () => {
    let L: Surfaces;
    let db: Database.Database;
    let days = 30;
    const now = new Date();
    const baseUrl = 'http://127.0.0.1:1';
    // Ground truth, straight from the events.
    let E = 0; // every source
    let J = 0; // Claude Code transcripts only (the agents and context views)
    let agentE = 0;
    let jsonlCalls = 0;
    let todayE = 0;
    let R = 0;
    let rollupRows = 0;
    const bySession = new Map<string, number>();
    const one = (sql: string, ...args: unknown[]) => (db.prepare(sql).get(...args) as { v: number | null }).v ?? 0;

    before(async () => {
      L = await build();
      db = L.db;
      days = L.days;
      _setDbForTest(db);
      const log = console.log;
      console.log = () => {};
      try {
        await runRollup({ cluster: false });
      } finally {
        console.log = log;
      }
      E = one('SELECT SUM(estimated_cost_usd) AS v FROM usage_events');
      J = one(`SELECT SUM(estimated_cost_usd) AS v FROM usage_events WHERE source = 'jsonl'`);
      agentE = one(`SELECT SUM(estimated_cost_usd) AS v FROM usage_events WHERE source = 'jsonl' AND (agent_id IS NOT NULL OR workflow_id IS NOT NULL)`);
      jsonlCalls = one(`SELECT COUNT(*) AS v FROM usage_events WHERE source = 'jsonl'`);
      todayE = one(`SELECT SUM(estimated_cost_usd) AS v FROM usage_events WHERE date(timestamp, 'localtime') = date('now', 'localtime')`);
      R = one('SELECT SUM(total_cost_usd) AS v FROM feature_rollups');
      rollupRows = one('SELECT COUNT(*) AS v FROM feature_rollups');
      for (const r of db.prepare('SELECT session_id AS s, SUM(estimated_cost_usd) AS v FROM usage_events GROUP BY session_id').all() as Array<{ s: string; v: number }>)
        bySession.set(r.s, r.v);
      assert.ok(E > 0 && J > 0 && agentE > 0 && todayE > 0, 'the ledger is missing a case');
      // Every call is inside the window each surface is asked for.
      assert.ok(one(`SELECT julianday('now') - julianday(MIN(timestamp)) AS v FROM usage_events`) < days - 2, 'the ledger starts before the window');
    });

    // The file's afterEach clears the test hooks after every test; put them back.
    beforeEach(() => {
      _setDbForTest(db);
      _setSettingsDirForTest(join(L.home, 'settings'));
      process.env.CLAUDE_CONFIG_DIR = L.home;
      process.env.TRACKER_LOG_DIR = join(L.home, 'hooks');
    });

    test('the daily rollup holds every call, each session on every day it ran', () => {
      near(R, E, 0.005 * rollupRows, 'rollup total');
      const rolled = new Map(
        (db.prepare(`SELECT date, SUM(total_cost_usd) AS usd, COUNT(*) AS n FROM feature_rollups GROUP BY date`).all() as Array<{
          date: string;
          usd: number;
          n: number;
        }>).map((d) => [d.date, d])
      );
      const byDay = db
        .prepare(`SELECT date(timestamp, 'localtime') AS date, SUM(estimated_cost_usd) AS usd FROM usage_events GROUP BY 1`)
        .all() as Array<{ date: string; usd: number }>;
      for (const d of byDay) near(rolled.get(d.date)?.usd ?? 0, d.usd, 0.005 * (rolled.get(d.date)?.n ?? 1), `rollup on ${d.date}`);
      // A session that runs past midnight is in both days' rows, split by the
      // time of each call.
      const listed = new Set<string>();
      for (const r of db.prepare('SELECT date, session_ids AS ids FROM feature_rollups').all() as Array<{ date: string; ids: string | null }>)
        for (const id of (r.ids ?? '').split(',')) if (id.trim()) listed.add(`${r.date} ${id.trim()}`);
      const ran = db
        .prepare(`SELECT DISTINCT date(timestamp, 'localtime') AS date, session_id AS s FROM usage_events WHERE estimated_cost_usd > 0`)
        .all() as Array<{ date: string; s: string }>;
      for (const r of ran) assert.ok(listed.has(`${r.date} ${r.s}`), `${r.s} is missing from ${r.date}`);
      if (bySession.has('sess-midnight')) assert.equal(ran.filter((r) => r.s === 'sess-midnight').length, 2);
    });

    test('sessions: each session is all of its calls, subagents included', () => {
      const rows = buildSessions(db, { top: 1_000_000, hidden: [] });
      near(sum(rows.map((r) => r.costUsd)), E, 1e-9, 'sessions');
      for (const r of rows) {
        near(r.costUsd, bySession.get(r.sessionId)!, 1e-9, `session ${r.sessionId}`);
        near(r.mainThreadCostUsd + r.subagentCostUsd + r.workflowCostUsd, r.costUsd, 1e-9, `${r.sessionId} parts`);
      }
    });

    test('report: by feature, and by branch and model', () => {
      const features = buildFeatureReport(db, { days, hidden: [] });
      near(features.totals.costUsd, R, 1e-9, 'report total against the rollup');
      near(sum(features.features.map((f) => f.costUsd)), features.totals.costUsd, 1e-9, 'report features');
      const source = buildSourceReport(db, { sourceLabel: 'all', sources: ['jsonl', 'hook', 'copilot'], days, hidden: [] });
      near(source.totals.costUsd, E, 1e-9, 'source report');
      near(sum(source.branches.map((b) => b.costUsd)), E, 1e-9, 'source report branches');
      near(sum(source.models.map((m) => m.costUsd)), E, 1e-9, 'source report models');
    });

    test('agents and context: every Claude Code call, every subagent and Workflow run', () => {
      const agents = agentCostSummary(db, { days, top: 100, now, hidden: [] });
      near(agents.total, J, 1e-9, 'agents total');
      near(agents.subagents.cost + agents.workflows.cost, agentE, 1e-9, 'subagent and Workflow spend');
      const context = contextCostSummary(db, { days, top: 100, now, hidden: [] });
      // It re-prices each call from its tokens; stored costs are rounded to 6 places.
      near(context.total, J, 5e-7 * jsonlCalls, 'context total');
      near(sum(context.bands.map((b) => b.cost)), context.total, 1e-9, 'context bands');
      near(sum(Object.values(context.parts)), context.total, 1e-9, 'context parts');
    });

    test('FOCUS export and the MCP tools', () => {
      const rows = buildFocusRows(db, { days, now, hidden: [] });
      near(sum(rows.map((r) => Number(r.BilledCost))), E, 1e-6 * rows.length, 'FOCUS rows');
      const from = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (days - 1));
      near(sum(visibleUsage(db, [], { from: isoDay(from), to: isoDay(now) }).map((r) => r.cost)), E, 1e-9, 'visibleUsage');
      const cursor = one('SELECT SUM(usd) AS v FROM cursor_daily_cost');
      const sc = callTool({ db, salt: 'count', hidden: () => [], now: () => now }, 'spend_summary', { days }).structuredContent as {
        totalUsd: number;
        bySource: Array<{ usd: number }>;
        byProject: Array<{ usd: number }>;
        byDay?: Array<{ usd: number }>;
      };
      near(sc.totalUsd, E + cursor, 1e-4, 'spend_summary');
      near(sum(sc.bySource.map((r) => r.usd)), sc.totalUsd, 1e-4 * sc.bySource.length, 'spend_summary by source');
      near(sum(sc.byProject.map((r) => r.usd)), sc.totalUsd, 1e-4 * sc.byProject.length, 'spend_summary by project');
      near(sum((sc.byDay ?? []).map((r) => r.usd)), sc.totalUsd - cursor, 1e-4 * (sc.byDay ?? []).length, 'spend_summary by day');
    });

    test('dashboard overview, and every project and feature page and receipt', () => {
      const o = buildOverview({ db, days, hidden: [] });
      near(o.totalUsd, R, 0.005 * rollupRows, 'overview total');
      near(sum(o.days.map((d) => d.total)), o.totalUsd, 0.005 * o.days.length, 'overview days');
      const unattributed = o.unattributed?.totalUsd ?? 0;
      near(sum(o.projects.map((p) => p.totalUsd)) + unattributed, o.totalUsd, 0.005 * (o.projects.length + 1), 'overview projects');
      // Each project page is its band, plus the main line of its repo (which
      // the overview shows on its own). A feature seen in two repos is on
      // the one page the overview files it under.
      const bands = new Map([...o.projects, ...o.otherProjects].map((p) => [p.key, p.totalUsd]));
      const projectKeys = [...bands.keys()].filter((k) => k !== '__other__');
      let mainline = 0;
      const pages = projectKeys.map((key) => {
        const page = buildProjectDetail(db, { projectKey: key, days });
        const own = page?.unattributed?.totalUsd ?? 0;
        mainline += own;
        near(page?.totalUsd ?? 0, bands.get(key)! + own, 0.005 * rollupRows, `project page ${key}`);
        return page?.totalUsd ?? 0;
      });
      assert.ok(mainline <= unattributed + 0.005 * rollupRows, 'the main line is on more than one page');
      near(sum(pages), o.totalUsd - unattributed + mainline, 0.005 * (pages.length + 1), 'project pages');
      const projectReceipts = projectKeys.map((key) => buildScopeReceipt(db, { kind: 'project', projectKey: key, days })?.totalUsd ?? 0);
      near(sum(projectReceipts), sum(pages), 0.005 * (projectReceipts.length + rollupRows), 'project receipts');
      const featureKeys = (db.prepare('SELECT DISTINCT feature_key AS k FROM feature_rollups').all() as Array<{ k: string }>).map((r) => r.k);
      const featurePages = featureKeys.map((k) => buildFeatureDetail(db, { featureKey: k, days })?.totalUsd ?? 0);
      near(sum(featurePages), R, 0.005 * (featurePages.length + rollupRows), 'feature pages');
      const scoped = featureKeys.map((k) => buildScopeReceipt(db, { kind: 'feature', featureKey: k, days }));
      near(sum(scoped.map((r) => r?.totalUsd ?? 0)), E, 0.005 * scoped.length, 'feature receipts');
      for (const r of scoped) if (r) near(sum(r.sessions.map((x) => x.usd)), r.totalUsd, 0.005 * r.sessions.length, `${r.key} receipt sessions`);
    });

    test("every session's receipt is that session", () => {
      const transcripts = new TranscriptLocator(join(L.home, 'projects'));
      for (const [sid, usd] of bySession) {
        const r = buildSessionReceipt(db, sid, {}, { transcripts });
        assert.ok(r, `no receipt for ${sid}`);
        near(r.sessionUsd, usd, 0.005, `receipt ${sid}`);
      }
    });

    test('stacked charts stack projects only, and each day adds up to its total', () => {
      const o = buildOverview({ db, days, hidden: [] });
      const projects = new Set(o.projects.map((p) => p.key));
      for (const d of o.days) {
        for (const k of Object.keys(d.bands)) assert.ok(projects.has(k), `${d.date}: band ${k} is not a project`);
        near(sum(Object.values(d.bands)) + d.unattributedTotal, d.total, 0.005 * (projects.size + 1), `${d.date} stack`);
      }
      const trend = buildToday(db, { hidden: [], baseUrl }).menubar.trend;
      const trendProjects = new Set(trend.projects.map((p) => p.key));
      for (const d of trend.days) for (const k of Object.keys(d.bands)) assert.ok(trendProjects.has(k), `menu bar ${d.date}: band ${k}`);
      const o30 = buildOverview({ db, days: 30, hidden: [] });
      near(sum(trend.days.flatMap((d) => Object.values(d.bands))), o30.totalUsd - (o30.unattributed?.totalUsd ?? 0), 0.005 * rollupRows, 'menu bar trend');
    });

    test('no parent reads $0 while its children are priced', () => {
      for (const r of buildSessions(db, { top: 1_000_000, hidden: [] })) {
        const children = r.subagentCostUsd + r.workflowCostUsd;
        if (children > 0) assert.ok(r.costUsd >= children && r.costUsd > 0, `session ${r.sessionId}`);
      }
      const agents = agentCostSummary(db, { days, top: 1_000, now, hidden: [] });
      assert.ok(agents.subagents.runs > 0 && agents.workflows.runs > 0, 'no subagent or Workflow run to check');
      for (const run of [...agents.topSubagents, ...agents.topWorkflows]) assert.ok(run.cost > 0, `run ${run.id}`);
      const o = buildOverview({ db, days, hidden: [] });
      for (const p of [...o.projects, ...o.otherProjects]) {
        if (p.key === '__other__') continue;
        const page = buildProjectDetail(db, { projectKey: p.key, days })!;
        const features = page.features.map((f) => f.totalUsd);
        if (sum(features) > 0) assert.ok(page.totalUsd > 0 && p.totalUsd > 0, `project ${p.key}`);
        for (const f of features) assert.ok(page.totalUsd + 0.005 * features.length >= f, `project ${p.key} under a feature`);
      }
    });

    test('today: the menu bar and the Today page', () => {
      const t = buildToday(db, { hidden: [], baseUrl });
      near(t.todayUsd, todayE, 0.005 * rollupRows, 'today');
      near(t.menubar.last30Usd, buildOverview({ db, days: 30, hidden: [] }).totalUsd, 0.005 * 30, 'last 30 days');
      const vm = buildTodayVM(db, { hidden: [] });
      near(sum(vm.sessions.map((s) => s.usd)), todayE, 0.005 * vm.sessions.length, 'today sessions');
      near(sum(vm.hourly.map((h) => h.usd)), todayE, 0.005 * 24, 'today by hour');
    });
  });
}

everyTotalSumsTheFullSet('the transcript fixtures', async () => {
  const w = world();
  const db = await ledger(w.fx.files);
  assert.deepEqual(events(db).map((e) => e.id), COUNT_TRUTH.map((t) => t.id).sort(), 'the ledger is not the full set');
  // The forked skill's subagent is in its session's total.
  const skill = buildSessions(db, { top: 100, hidden: [] }).find((r) => r.sessionId === 'sess-skill')!;
  assert.ok(skill.subagentCostUsd > 0 && skill.costUsd > skill.subagentCostUsd);
  return { db, home: w.dir, days: 30 };
});

everyTotalSumsTheFullSet('the demo ledger', async () => {
  const home = mkdtempSync(join(tmpdir(), 'tt-count-demo-'));
  roots.push(home);
  const db = new Database(':memory:');
  runMigrations(db);
  seedDemoLedger(db);
  return { db, home, days: 60 };
});

describe('a parent read before its children', () => {
  test("a subagent's transcript alone still prices its session", async () => {
    const w = world();
    const agentFile = w.fx.files.find((f) => f.includes(`agent-${FORKED_SKILL.agentId}`))!;
    const db = await ledger([agentFile]);
    const rows = buildSessions(db, { top: 100, hidden: [] });
    const skill = rows.find((r) => r.sessionId === 'sess-skill');
    assert.ok(skill, 'the session is missing');
    assert.ok(skill.costUsd > 0 && skill.costUsd === skill.subagentCostUsd);
  });
});

// Empty windows read 0: a missing SUM is NULL in SQL, and a null total
// reads as "unknown" or breaks the arithmetic downstream.
describe('an empty window reads 0, never null', () => {
  const baseUrl = 'http://127.0.0.1:1';
  const now = new Date();

  async function zeros(files: string[]) {
    world();
    const db = await ledger(files);
    await runRollup({ cluster: false });
    return db;
  }

  test('an empty ledger', async () => {
    const db = await zeros([]);
    const o = buildOverview({ db, days: 30, hidden: [] });
    assert.equal(o.totalUsd, 0);
    assert.equal(o.priorUsd, 0);
    assert.equal(o.weekUsd, 0);
    for (const d of o.days) assert.equal(d.total, 0);
    assert.equal(buildFeatureReport(db, { days: 30, hidden: [] }).totals.costUsd, 0);
    assert.equal(buildSourceReport(db, { sourceLabel: 'all', sources: ['jsonl'], days: 30, hidden: [] }).totals.costUsd, 0);
    const agents = agentCostSummary(db, { days: 30, top: 5, now, hidden: [] });
    assert.deepEqual([agents.total, agents.mainThread, agents.subagents.cost, agents.workflows.cost], [0, 0, 0, 0]);
    assert.equal(contextCostSummary(db, { days: 30, top: 5, now, hidden: [] }).total, 0);
    const spend = callTool({ db, salt: 'count', hidden: () => [], now: () => now }, 'spend_summary', { days: 30 }).structuredContent as {
      totalUsd: number;
    };
    assert.equal(spend.totalUsd, 0);
    const t = buildToday(db, { hidden: [], baseUrl });
    assert.deepEqual([t.todayUsd, t.menubar.last30Usd, t.menubar.last7Usd], [0, 0, 0]);
    assert.equal(buildTodayVM(db, { hidden: [] }).todayUsd, 0);
    assert.deepEqual(buildFocusRows(db, { days: 30, now, hidden: [] }), []);
  });

  test('a day with no spend on a ledger that has some', async () => {
    const w = world();
    const files = w.fx.files.filter((f) => !f.includes('sess-today'));
    const db = await ledger(files);
    await runRollup({ cluster: false });
    assert.equal(buildOverview({ db, days: 1, hidden: [] }).totalUsd, 0);
    const t = buildToday(db, { hidden: [], baseUrl });
    assert.equal(t.todayUsd, 0);
    assert.ok(t.menubar.last30Usd > 0);
    const vm = buildTodayVM(db, { hidden: [] });
    assert.equal(vm.todayUsd, 0);
    for (const h of vm.hourly) assert.equal(h.usd, 0);
  });
});
