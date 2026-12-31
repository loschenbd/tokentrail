import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { platform, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { pkgRoot } from '../lib/pkg-root.js';
import { envelope } from '../lib/output-format.js';
import { MENUBAR_APP_BINARY, MENUBAR_APP_SRC_REL } from './init.js';
import { bundleVersion, runningVersion } from './self-update.js';
import { SMOKE_LABELS, recordSmoke, smokeRecord } from '../lib/upgrade-check.js';

// `tokentrail smoke`: does this install work, end to end, on made-up data?
// It builds a ledger in a temporary folder from the demo's transcripts, runs
// the rollup, serves the dashboard on a spare port, times a real statusline
// call against it, and checks the menu-bar app built with this install. The
// release workflow runs it on a clean Mac before the tap hears of a release.
//
// It never opens the real ledger, reads real transcripts or settings, or
// calls out: everything points into the temporary folder, and the run is
// offline (TOKENTRAIL_OFFLINE).

export type SmokeStatus = 'ok' | 'fail' | 'skip';
export type SmokeStepId = 'ledger' | 'rollup' | 'dashboard' | 'statusline' | 'app';
export type SmokeStep = { id: SmokeStepId; status: SmokeStatus; detail: string; ms: number | null };
export type SmokeResult = { version: string | null; ok: boolean; steps: SmokeStep[] };

/**
 * Wall time for one statusline run, Node's start-up included. Claude Code
 * redraws the line after each response and drops a run that hasn't finished
 * when the next one starts.
 */
export const STATUSLINE_BUDGET_MS = 1_000;
const APP_SELFTEST_TIMEOUT_MS = 30_000;

export type Totals = { calls: number; usd: number; sessions: number };

const fmtUsd = (n: number) => `~$${n.toFixed(2)}`;
const fmtInt = (n: number) => n.toLocaleString('en-US');

/** The transcripts must give back exactly the calls, cost and sessions they were written from. */
export function compareLedgers(expected: Totals, got: Totals, files: number): SmokeStep {
  const same =
    expected.calls === got.calls && expected.sessions === got.sessions && Math.abs(expected.usd - got.usd) < 1e-6;
  const what = `${fmtInt(got.calls)} calls in ${fmtInt(got.sessions)} sessions, ${fmtUsd(got.usd)}`;
  if (expected.calls === 0) {
    return { id: 'ledger', status: 'fail', detail: 'The demo wrote no transcripts to read.', ms: null };
  }
  return same
    ? { id: 'ledger', status: 'ok', detail: `${fmtInt(files)} transcripts read into an empty ledger: ${what}, as written.`, ms: null }
    : {
        id: 'ledger',
        status: 'fail',
        detail:
          `${fmtInt(files)} transcripts read into an empty ledger gave ${what}; ` +
          `they were written from ${fmtInt(expected.calls)} calls in ${fmtInt(expected.sessions)} sessions, ${fmtUsd(expected.usd)}.`,
        ms: null,
      };
}

/** The rollup passes when it leaves rows for the pages to read. */
export function judgeRollup(rows: number, ms: number): SmokeStep {
  return rows > 0
    ? { id: 'rollup', status: 'ok', detail: `${fmtInt(rows)} feature-day rows.`, ms: Math.round(ms) }
    : { id: 'rollup', status: 'fail', detail: 'Ran, but wrote no feature-day rows.', ms: Math.round(ms) };
}

export type DashboardRun = {
  today: number;
  body: { todayUsd?: unknown; lastEventAt?: unknown } | null;
  page: number;
  html: string;
};

/** The dashboard passes when /api/today and the Today page answer, and the API reads this ledger. */
export function judgeDashboard(v: DashboardRun, lastEventAt: string | null, ms: number): SmokeStep {
  const step = (status: SmokeStatus, detail: string): SmokeStep => ({ id: 'dashboard', status, detail, ms: Math.round(ms) });
  if (v.today !== 200 || !v.body || typeof v.body.todayUsd !== 'number') return step('fail', `/api/today answered ${v.today}.`);
  if (v.body.lastEventAt !== lastEventAt) {
    return step('fail', `/api/today's last call is ${String(v.body.lastEventAt)}; the ledger's is ${String(lastEventAt)}.`);
  }
  if (v.page !== 200 || !/<html/i.test(v.html)) return step('fail', `The Today page answered ${v.page}.`);
  return step('ok', '/api/today and the Today page answered, from this ledger.');
}

/** A statusline run passes when it exits 0 with figures, inside the budget. */
export function judgeStatusline(run: { code: number | null; out: string; err: string; ms: number }, budgetMs: number): SmokeStep {
  const line = run.out.trim().split('\n').pop() ?? '';
  const ms = Math.round(run.ms);
  if (run.code !== 0) {
    const why = run.err.trim().split('\n').find(Boolean) ?? `exit ${String(run.code)}`;
    return { id: 'statusline', status: 'fail', detail: `Exited ${String(run.code)}: ${why}`, ms };
  }
  if (!line.includes('~$')) {
    return { id: 'statusline', status: 'fail', detail: `Printed no figures: "${line}"`, ms };
  }
  if (ms > budgetMs) {
    return { id: 'statusline', status: 'fail', detail: `"${line}" took ${fmtInt(ms)} ms; the limit is ${fmtInt(budgetMs)} ms.`, ms };
  }
  return { id: 'statusline', status: 'ok', detail: `"${line}" in ${fmtInt(ms)} ms (limit ${fmtInt(budgetMs)} ms).`, ms };
}

/**
 * The menu-bar app: built at this version, and its own self-test passes.
 * With no app given, the one this install built; that one may be missing
 * (no Swift toolchain), which is a skip, not a failure.
 */
export function checkApp(
  o: { app: string; explicit: boolean; version: string | null },
  run: (bin: string) => { code: number | null; err: string } = runAppSelftest
): SmokeStep {
  const step = (status: SmokeStatus, detail: string): SmokeStep => ({ id: 'app', status, detail, ms: null });
  if (!existsSync(o.app)) {
    return o.explicit
      ? step('fail', `No app at ${o.app}.`)
      : step('skip', 'Not built with this install (the Swift toolchain builds it); `xcode-select --install`, then reinstall.');
  }
  const built = bundleVersion(o.app);
  if (!built) return step('fail', `${o.app} has no version in its Info.plist.`);
  if (o.version && built !== o.version) return step('fail', `Built at ${built}; this install is ${o.version}.`);
  const r = run(join(o.app, 'Contents', 'MacOS', MENUBAR_APP_BINARY));
  if (r.code !== 0) {
    const why = r.err.trim().split('\n').find(Boolean) ?? `exit ${String(r.code)}`;
    return step('fail', `Built at ${built}, but its self-test failed: ${why}`);
  }
  return step('ok', `Built at ${built}; its self-test passed.`);
}

function runAppSelftest(bin: string): { code: number | null; err: string } {
  if (platform() !== 'darwin') return { code: 0, err: '' };
  const r = spawnSync(bin, ['--selftest-notifications'], { encoding: 'utf8', timeout: APP_SELFTEST_TIMEOUT_MS });
  return { code: r.error ? null : r.status, err: r.error ? r.error.message : r.stderr ?? '' };
}

async function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const s = createServer();
    s.once('error', fail);
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      s.close(() => ok(port));
    });
  });
}

function timed<T>(f: () => Promise<T>): Promise<{ value: T; ms: number }> {
  const t0 = performance.now();
  return f().then((value) => ({ value, ms: performance.now() - t0 }));
}

/** Runs `tokentrail statusline` as Claude Code would: a fresh process, the session on stdin. */
function runStatuslineCommand(stdin: string, env: NodeJS.ProcessEnv): Promise<{ code: number | null; out: string; err: string; ms: number }> {
  return new Promise((done) => {
    const t0 = performance.now();
    const child = spawn(process.execPath, [...process.execArgv, process.argv[1]!, 'statusline'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (b: Buffer) => { out += b.toString(); });
    child.stderr.on('data', (b: Buffer) => { err += b.toString(); });
    const kill = setTimeout(() => child.kill('SIGKILL'), 10_000);
    child.on('close', (code) => {
      clearTimeout(kill);
      done({ code, out, err, ms: performance.now() - t0 });
    });
    child.stdin.end(stdin);
  });
}

export type SmokeOptions = {
  /** The menu-bar app to check; default: the one this install built. */
  app?: string;
  statuslineBudgetMs?: number;
  /** Keep the temporary folder, and say where it is. */
  keep?: boolean;
};

/**
 * Everything the app reads from outside the database, pointed into dir:
 * the home folder (and Claude Code's, inside it), the ledger, the hook log,
 * the config, the settings folder. Offline, so nothing leaves the Mac.
 * `tokentrail footprint` runs its daemons in the same folder layout.
 */
export function sandboxEnv(dir: string): Record<string, string> {
  const home = join(dir, 'home');
  return {
    HOME: home,
    TRACKER_DB_PATH: join(dir, 'tracker.db'),
    // Ingest applies the Stop hook's log; the real one stays unread.
    TRACKER_LOG_DIR: join(dir, 'logs'),
    TOKENTRAIL_CONFIG: join(dir, 'config.json'),
    TOKENTRAIL_SETTINGS_DIR: join(dir, 'settings'),
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    CODEX_HOME: join(home, '.codex'),
    TOKENTRAIL_OFFLINE: '1',
  };
}

/** The variables a sandboxed run sets, the port included. */
export const SANDBOX_KEYS = [...Object.keys(sandboxEnv('')), 'TOKENTRAIL_PORT'];

export async function runSmoke(opts: SmokeOptions = {}): Promise<SmokeResult & { dir: string }> {
  const version = runningVersion();
  const { resolveTrackerDbPath } = await import('../lib/tracker-db-path.js');
  const live = resolve(resolveTrackerDbPath());
  const dir = mkdtempSync(join(tmpdir(), 'tokentrail-smoke-'));
  const home = join(dir, 'home');
  const claudeDir = join(home, '.claude');
  const dbPath = join(dir, 'tracker.db');
  if (resolve(dbPath) === live) throw new Error('The smoke test would open your live ledger.');
  mkdirSync(claudeDir, { recursive: true });

  const keys = SANDBOX_KEYS;
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  Object.assign(process.env, sandboxEnv(dir));
  const steps: SmokeStep[] = [];
  const { closeDb, getDb } = await import('../db/db.js');
  const { resetConfigCache } = await import('../lib/config.js');
  closeDb();
  resetConfigCache();
  let server: { close: () => Promise<unknown> } | null = null;
  const log = console.log;
  const warn = console.warn;

  try {
    const Database = (await import('better-sqlite3')).default;
    const { runMigrations } = await import('../db/migrations.js');
    const { demoTranscriptTotals, seedDemoLedger, writeDemoTranscripts } = await import('../demo/ledger.js');
    const { runIngest } = await import('./ingest.js');
    const { runRollup } = await import('./rollup.js');
    const { writeFileSync } = await import('node:fs');
    writeFileSync(process.env.TOKENTRAIL_CONFIG!, '{}\n');

    // 1. The demo's transcripts, read into an empty ledger.
    const now = new Date();
    const seed = new Database(':memory:');
    let expected: Totals;
    let files: number;
    try {
      runMigrations(seed);
      seedDemoLedger(seed, { now });
      files = writeDemoTranscripts(seed, claudeDir, { now });
      // What was written, whole sessions: not the calls of the last 30 days,
      // which leave out the start of one that runs across the window's edge.
      expected = demoTranscriptTotals(seed, now);
    } finally {
      seed.close();
    }
    console.log = () => {};
    console.warn = () => {};
    const ingest = await timed(() => runIngest());
    console.log = log;
    console.warn = warn;
    // Everything in the new ledger, whatever its source: it must hold the transcripts and nothing else.
    const ledger = compareLedgers(expected, totals(getDb(), '', null), files);
    steps.push({ ...ledger, ms: Math.round(ingest.ms) });

    // 2. The rollup the pages read.
    try {
      console.log = () => {};
      const rolled = await timed(() => runRollup({ cluster: false }));
      console.log = log;
      const rows = (getDb().prepare(`SELECT COUNT(*) AS n FROM feature_rollups`).get() as { n: number }).n;
      steps.push(judgeRollup(rows, rolled.ms));
    } catch (err) {
      console.log = log;
      steps.push({ id: 'rollup', status: 'fail', detail: errText(err), ms: null });
    }

    // 3. The dashboard, on a spare port.
    const { buildServer } = await import('../dashboard/server.js');
    const { TOKEN_HEADER, ensureDaemonToken } = await import('../lib/daemon-identity.js');
    const port = await freePort();
    process.env.TOKENTRAIL_PORT = String(port);
    const token = ensureDaemonToken();
    const app = buildServer({ defaultDays: 30, authToken: token, port, freshen: false, limits: async () => null });
    await app.listen({ port, host: '127.0.0.1' });
    server = app;
    const base = `http://127.0.0.1:${port}`;
    try {
      const lastEventAt = (getDb().prepare(`SELECT MAX(timestamp) AS t FROM usage_events`).get() as { t: string | null }).t;
      const call = await timed(async (): Promise<DashboardRun> => {
        const today = await fetch(`${base}/api/today`, { headers: { [TOKEN_HEADER]: token } });
        const body = today.ok ? ((await today.json()) as DashboardRun['body']) : null;
        const page = await fetch(`${base}/`, { headers: { [TOKEN_HEADER]: token } });
        const html = page.ok ? await page.text() : '';
        return { today: today.status, body, page: page.status, html };
      });
      steps.push(judgeDashboard(call.value, lastEventAt, call.ms));
    } catch (err) {
      steps.push({ id: 'dashboard', status: 'fail', detail: errText(err), ms: null });
    }

    // 4. The statusline, as Claude Code runs it, against that dashboard.
    const session = getDb()
      .prepare(`SELECT session_id AS id, project_dir AS dir, model FROM usage_events WHERE source = 'jsonl' ORDER BY timestamp DESC LIMIT 1`)
      .get() as { id: string; dir: string | null; model: string } | undefined;
    const stdin = JSON.stringify({
      session_id: session?.id ?? 'smoke',
      cwd: session?.dir ?? home,
      model: { id: session?.model ?? 'claude-opus-5-5', display_name: 'Claude' },
    });
    const env = { ...process.env, COLUMNS: '200', NO_COLOR: '1' };
    steps.push(judgeStatusline(await runStatuslineCommand(stdin, env), opts.statuslineBudgetMs ?? STATUSLINE_BUDGET_MS));

    // 5. The menu-bar app this install built, or the one named.
    steps.push(checkApp({ app: opts.app ?? join(pkgRoot(), MENUBAR_APP_SRC_REL), explicit: opts.app !== undefined, version }));
  } catch (err) {
    console.log = log;
    console.warn = warn;
    steps.push({ id: steps.length === 0 ? 'ledger' : 'dashboard', status: 'fail', detail: errText(err), ms: null });
  } finally {
    if (server) await server.close().catch(() => {});
    closeDb();
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    resetConfigCache();
    if (!opts.keep) rmSync(dir, { recursive: true, force: true });
  }
  return { version, ok: smokePassed(steps), steps, dir };
}

/** Passed unless a check failed: a skip (no app built here) is not a failure. */
export function smokePassed(steps: SmokeStep[]): boolean {
  return steps.length > 0 && steps.every((s) => s.status !== 'fail');
}

function totals(db: import('better-sqlite3').Database, since: string, source: string | null): Totals {
  return db
    .prepare(
      `SELECT COUNT(*) AS calls, COALESCE(SUM(estimated_cost_usd), 0) AS usd, COUNT(DISTINCT session_id) AS sessions
         FROM usage_events WHERE (? IS NULL OR source = ?) AND timestamp >= ?`
    )
    .get(source, source, since) as Totals;
}

function errText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).split('\n')[0]!;
}

const LABEL = SMOKE_LABELS as Record<SmokeStepId, string>;
const MARK: Record<SmokeStatus, string> = { ok: '✓', fail: '✗', skip: '-' };

export function smokeLines(r: SmokeResult & { dir: string }, kept: boolean): string[] {
  const lines = [`Smoke test, tokentrail ${r.version ?? 'unknown'}, on made-up data in a temporary folder`];
  for (const s of r.steps) lines.push(`  ${MARK[s.status]} ${LABEL[s.id]}: ${s.detail}`);
  lines.push(r.ok ? 'Every check passed.' : `${r.steps.filter((s) => s.status === 'fail').length} failed.`);
  if (kept) lines.push(`Kept: ${r.dir}`);
  return lines;
}

export async function runSmokeCommand(opts: {
  json?: boolean;
  app?: string;
  statuslineBudget?: string;
  keep?: boolean;
  record?: boolean;
}): Promise<void> {
  const budget = opts.statuslineBudget === undefined ? undefined : Number.parseInt(opts.statuslineBudget, 10);
  if (budget !== undefined && !(budget > 0)) {
    console.error('--statusline-budget takes a number of milliseconds.');
    process.exitCode = 2;
    return;
  }
  const r = await runSmoke({ app: opts.app === undefined ? undefined : resolve(opts.app), statuslineBudgetMs: budget, keep: opts.keep });
  if (opts.json) {
    const { dir, ...body } = r;
    console.log(JSON.stringify(envelope('smoke', { ...body, ...(opts.keep ? { dir } : {}) }), null, 2));
  } else {
    for (const l of smokeLines(r, !!opts.keep)) console.log(l);
  }
  // --record: this answer replaces the post-upgrade one in the real ledger,
  // which runSmoke has handed back by now.
  if (opts.record && r.version) {
    const { getDb } = await import('../db/db.js');
    recordSmoke(getDb(), smokeRecord(r, r.version, new Date()));
    if (!opts.json) console.log('Recorded for trail health.');
  }
  process.exitCode = r.ok ? 0 : 1;
}
