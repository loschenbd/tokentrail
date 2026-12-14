import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { platform, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { envelope } from '../lib/output-format.js';
import { pkgRoot } from '../lib/pkg-root.js';
import {
  APP_DRILL, FOOTPRINT_BUDGET, appIdleMarkMs, cpuSeconds, judgeAppFootprint, judgeFootprint, parseDrillLog, parseFootprintTool, parseTimeReport,
  type AppFootprintRun, type FootprintCheck, type FootprintMemory, type FootprintPage, type FootprintPhase, type FootprintRun,
} from '../lib/footprint.js';
import { LARGE_PR } from '../demo/large-ledger.js';
import { MENUBAR_APP_BINARY, MENUBAR_APP_SRC_REL } from './init.js';
import { sandboxEnv } from './smoke.js';
import { runningVersion } from './self-update.js';
import { DAEMON_NODE_OPTIONS } from '../lib/daemon-node-options.js';

// `tokentrail footprint`: three daemons, each in its own temporary folder
// like the smoke test's. Two run on the demo's made-up ledger, one with
// nothing writing and one with a session adding a turn each minute. The
// third runs on a made-up history the size of a heavy user's, also with a
// turn each minute, so a daemon whose cost grows with the ledger shows. They
// start 20 s apart, and each answers a poll a minute, as the menu-bar app
// asks. /usr/bin/time counts their CPU
// with their rollup children's; ps samples their memory. Exits 1 over budget.
//
// With --app, a copy of the menu-bar app runs beside the idle daemon and
// polls it through a proxy that counts. The copy has its own bundle id, so
// its preferences stay apart from the real app's (and are deleted after),
// posts no notifications, and opens and closes its panel a few times.

export const TIME_BIN = '/usr/bin/time';
export const POLL_EVERY_MS = 60_000;
/**
 * The daemons start this far apart. Every timer a daemon keeps (start-up,
 * the live tick, the polls and turns here) runs from its own start and
 * repeats each minute, so a third of a minute apart they never meet.
 * Started together on the gate's three-core runner, two daemons' slowest
 * polls each took over a second, and every daemon read about twice the CPU
 * it reads on a Mac.
 */
const PHASE_STAGGER_MS = 20_000;
export const phaseStartMs = (i: number): number => i * PHASE_STAGGER_MS;
const SAMPLE_EVERY_MS = 5_000;
// The CPU budget covers a running daemon, not its start: the mark comes
// after start-up and the first poll, and before the first appended turn
// (at 30 s), so no rollup child has run before it.
export const MARK_MS = 25_000;
const FIRST_TURN_MS = 30_000;

/**
 * The pages the large daemon is asked for once, right after its first poll: the
 * heaviest it serves, each folding a month of calls. Their memory counts
 * toward its figure; their CPU, before the mark, goes with the start-up.
 */
export const LARGE_PAGES: ReadonlyArray<{ path: string; name: string }> = [
  { path: '/spend', name: 'Spend' },
  { path: `/pr/${LARGE_PR.repo}/${LARGE_PR.number}`, name: "the long PR's page" },
];
const PAGE_TIMEOUT_MS = 60_000;
/** A poll unanswered this long is unanswered: the menu-bar app waits as long (Tokentrail.swift, timeoutInterval). */
export const POLL_TIMEOUT_MS = 2_000;

/** Why a poll went unanswered, in the report's words: from what fetch threw, or the status it got. */
export function whyUnanswered(e: unknown): string {
  if (typeof e === 'number') return `answered ${e}`;
  if (e instanceof Error || e instanceof DOMException) {
    if (e.name === 'TimeoutError') return `no answer in ${POLL_TIMEOUT_MS / 1000} s`;
    const cause = (e as Error & { cause?: unknown }).cause as { code?: string; message?: string } | undefined;
    if (cause?.code === 'ECONNREFUSED') return 'refused';
    if (cause?.code) return `${cause.code}: ${cause.message ?? ''}`.trim();
    return e.message;
  }
  return String(e);
}

async function openPage(port: number, p: { path: string; name: string }, at: (t: number) => number): Promise<FootprintPage> {
  const t0 = Date.now();
  try {
    const r = await fetch(`http://127.0.0.1:${port}${p.path}`, { signal: AbortSignal.timeout(PAGE_TIMEOUT_MS) });
    await r.arrayBuffer();
    return { ...p, atS: at(t0), ms: Date.now() - t0, status: r.status };
  } catch {
    return { ...p, atS: at(t0), ms: Date.now() - t0, status: null };
  }
}

/** A running process's phys_footprint now, MB: macOS only, else null. */
function physFootprintNow(pid: number): number | null {
  if (process.platform !== 'darwin') return null;
  const r = spawnSync('footprint', ['--noCategories', '-f', 'bytes', String(pid)], { encoding: 'utf8', timeout: 10_000 });
  return r.status === 0 ? parseFootprintTool(r.stdout ?? '') : null;
}

/**
 * phys_footprint where /usr/bin/time reports its peak (macOS 13 and later),
 * with the reading taken just before the stop; resident memory, sampled, elsewhere.
 */
export function memoryOf(peakFootprintMb: number | null, endPhysMb: number | null, rss: number[]): FootprintMemory {
  if (peakFootprintMb !== null) {
    return { measure: 'phys_footprint', maxMb: +peakFootprintMb.toFixed(1), endMb: endPhysMb === null ? null : +endPhysMb.toFixed(1) };
  }
  return { measure: 'rss', maxMb: +Math.max(0, ...rss).toFixed(1), endMb: rss.length ? +rss.at(-1)!.toFixed(1) : null };
}

export type FootprintResult = {
  version: string | null;
  ok: boolean;
  minutes: number;
  budget: typeof FOOTPRINT_BUDGET;
  runs: FootprintRun[];
  /** The menu-bar app's copy, when --app asked for it. */
  app?: AppFootprintRun;
  checks: FootprintCheck[];
};

/** The app run needs the drill and a stretch of idle after it. */
export const APP_MIN_MINUTES = 3;

/** Within budget when every check is. */
export function footprintPassed(checks: FootprintCheck[]): boolean {
  return checks.length > 0 && checks.every((c) => c.status === 'ok');
}

function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer();
    s.on('error', rej);
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => res(p));
    });
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * A sandbox holding the demo's transcripts, read and rolled up as the CLI
 * would. With `history`, the ledger also holds the large made-up history
 * (LARGE_HISTORY), written before the read.
 */
async function buildSandbox(dir: string, cli: string[], history = false): Promise<Record<string, string>> {
  const env = sandboxEnv(dir);
  const live = resolve((await import('../lib/tracker-db-path.js')).resolveTrackerDbPath());
  if (resolve(env.TRACKER_DB_PATH!) === live) throw new Error('The footprint run would open your live ledger.');
  mkdirSync(env.CLAUDE_CONFIG_DIR!, { recursive: true });
  writeFileSync(env.TOKENTRAIL_CONFIG!, '{}\n');
  const Database = (await import('better-sqlite3')).default;
  const { runMigrations } = await import('../db/migrations.js');
  const { seedDemoLedger, writeDemoTranscripts } = await import('../demo/ledger.js');
  const seed = new Database(':memory:');
  try {
    runMigrations(seed);
    seedDemoLedger(seed);
    writeDemoTranscripts(seed, env.CLAUDE_CONFIG_DIR!, { mtimes: true });
  } finally {
    seed.close();
  }
  const childEnv = childEnvFor(env);
  const run = (args: string[]) => {
    const r = spawnSync(process.execPath, [...cli, ...args], { env: childEnv, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`${args[0]} failed: ${(r.stderr || '').trim().split('\n').pop()}`);
  };
  if (history) {
    // Before the read: its work-unit refresh then names the history's
    // branches as it would, and the daemon starts with nothing to rename.
    const { seedLargeHistory } = await import('../demo/large-ledger.js');
    const ledger = new Database(env.TRACKER_DB_PATH!);
    try {
      runMigrations(ledger);
      seedLargeHistory(ledger);
    } finally {
      ledger.close();
    }
  }
  run(['ingest']);
  run(['rollup', '--no-cluster']);
  return env;
}

/** The sandbox over the caller's environment, minus launchd's label: these daemons are not the real one. */
export function childEnvFor(env: Record<string, string>): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...process.env, ...env };
  delete out.XPC_SERVICE_NAME;
  return out;
}

/** A measured daemon's environment: its port, and the V8 options launchd gives the real one. */
export function daemonEnvFor(env: Record<string, string>, port: number): NodeJS.ProcessEnv {
  return childEnvFor({ ...env, TOKENTRAIL_PORT: String(port), NODE_OPTIONS: DAEMON_NODE_OPTIONS });
}

/** The newest transcript, and a turn to append to it with fresh ids. */
function turnAppender(claudeDir: string): () => void {
  const files: string[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith('.jsonl')) files.push(p);
    }
  };
  walk(claudeDir);
  const newest = files.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
  if (!newest) throw new Error('The demo wrote no transcripts.');
  const turns = readFileSync(newest, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
  const last = turns.filter((o) => o.type === 'assistant' && (o.message as { usage?: unknown } | undefined)?.usage).pop();
  if (!last) throw new Error('The newest demo transcript has no priced turn.');
  let n = 0;
  return () => {
    n += 1;
    const o = structuredClone(last) as Record<string, unknown> & { message: Record<string, unknown> };
    const tag = `${Date.now()}-${n}`;
    o.uuid = `footprint-${tag}`;
    o.message.id = `msg_footprint_${tag}`;
    if ('requestId' in o) o.requestId = `req_footprint_${tag}`;
    o.timestamp = new Date().toISOString();
    appendFileSync(newest, JSON.stringify(o) + '\n');
  };
}

/**
 * One daemon for `ms` on a built sandbox, under /usr/bin/time, polled each
 * minute. `beside` starts once the daemon answers, with its port, its
 * sandbox and the time left: the menu-bar app's copy runs there. `clock0` is
 * the first daemon's start, which the timeline counts from.
 */
async function runDaemon(
  phase: FootprintPhase, dir: string, env: Record<string, string>, cli: string[], ms: number, clock0: number,
  beside?: (port: number, env: Record<string, string>, msLeft: number) => void,
): Promise<FootprintRun> {
  const port = await freePort();
  const childEnv = daemonEnvFor(env, port);
  const timeOut = join(dir, 'time.txt');
  const flag = process.platform === 'darwin' ? '-l' : '-v';
  const started = Date.now();
  const at = (t: number) => +((t - clock0) / 1000).toFixed(1);
  const timeline: FootprintRun['timeline'] = { startedAtS: at(started), polls: [], turnsAtS: [] };
  const timed = spawn(TIME_BIN, [flag, '-o', timeOut, process.execPath, ...cli, 'dashboard', '--port', String(port), '--no-open'], {
    env: childEnv, stdio: 'ignore',
  });
  const exited = new Promise<void>((r) => timed.on('exit', () => r()));
  let pid: number | null = null;
  for (let i = 0; i < 100 && !pid; i++) {
    await sleep(100);
    try {
      pid = Number(execFileSync('pgrep', ['-P', String(timed.pid)], { encoding: 'utf8' }).trim().split('\n')[0]) || null;
    } catch { /* not started yet */ }
  }
  if (!pid) {
    timed.kill('SIGKILL');
    throw new Error(`The ${phase} daemon didn't start.`);
  }
  const rss: number[] = [];
  const polls = { ok: 0, failed: 0, slowestMs: 0 };
  const pages: FootprintPage[] = [];
  let toOpen = phase === 'large' ? LARGE_PAGES : null;
  const append = phase === 'idle' ? null : turnAppender(env.CLAUDE_CONFIG_DIR!);
  const end = started + ms;
  let nextPoll = started + 3_000;
  let nextSample = started;
  let nextTurn = started + FIRST_TURN_MS;
  let mark: { at: number; cpuS: number } | null = null;
  let turns = 0;
  while (Date.now() < end) {
    const now = Date.now();
    if (!mark && now >= started + MARK_MS) {
      mark = { at: now, cpuS: cpuSeconds(execFileSync('ps', ['-o', 'time=', '-p', String(pid)], { encoding: 'utf8' })) };
    }
    if (now >= nextSample) {
      try {
        rss.push(Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' }).trim()) / 1024);
      } catch { /* gone: the time report says why */ }
      nextSample += SAMPLE_EVERY_MS;
    }
    if (now >= nextPoll) {
      const t0 = Date.now();
      let why: string | null = null;
      try {
        const r = await fetch(`http://127.0.0.1:${port}/api/today`, { signal: AbortSignal.timeout(POLL_TIMEOUT_MS) });
        await r.arrayBuffer();
        if (!r.ok) why = whyUnanswered(r.status);
      } catch (e) {
        why = whyUnanswered(e);
      }
      const tookMs = Date.now() - t0;
      if (why === null) polls.ok += 1;
      else polls.failed += 1;
      polls.slowestMs = Math.max(polls.slowestMs, tookMs);
      timeline.polls.push({ atS: at(t0), ms: tookMs, ok: why === null, ...(why === null ? {} : { why }) });
      nextPoll += POLL_EVERY_MS;
      if (beside && polls.ok > 0) {
        // It answers: the app may start, and stop a few seconds before it does.
        beside(port, env, end - Date.now() - 3_000);
        beside = undefined;
      }
    }
    if (toOpen && timeline.polls.length > 0) {
      // After the first poll, answered or not, and one at a time: so they come
      // before the mark and their CPU stays with the start-up. Waiting for an
      // answered poll put them a minute later, in the CPU figure, whenever the
      // first went unanswered. Each waits up to a minute for the daemon.
      for (const p of toOpen) pages.push(await openPage(port, p, at));
      toOpen = null;
    }
    if (append && now >= nextTurn) {
      append();
      timeline.turnsAtS.push(at(Date.now()));
      turns += 1;
      nextTurn += POLL_EVERY_MS;
    }
    await sleep(250);
  }
  const endPhysMb = physFootprintNow(pid);
  process.kill(pid, 'SIGINT');
  const stop = setTimeout(() => timed.kill('SIGKILL'), 10_000);
  await exited;
  clearTimeout(stop);
  const report = existsSync(timeOut) ? parseTimeReport(readFileSync(timeOut, 'utf8')) : null;
  if (!report) throw new Error(`No CPU report from ${TIME_BIN} for the ${phase} daemon.`);
  if (!mark) throw new Error(`The ${phase} run ended before its ${MARK_MS / 1000} s mark: give it a minute or more.`);
  const wallS = (Date.now() - mark.at) / 1000;
  // ps and time each round to a hundredth (time rounds user and sys apart),
  // so a daemon that did nothing after the mark can come out a hair below zero.
  const cpuS = Math.max(0, report.cpuS - mark.cpuS);
  return {
    phase, startCpuS: +mark.cpuS.toFixed(2), wallS: +wallS.toFixed(1), cpuS: +cpuS.toFixed(2),
    rssMaxMb: +Math.max(0, ...rss).toFixed(1), rssEndMb: +(rss.at(-1) ?? 0).toFixed(1),
    peakAnyMb: +report.maxRssMb.toFixed(1), memory: memoryOf(report.peakFootprintMb, endPhysMb, rss), pages,
    polls, turns, timeline,
  };
}

/** The copy's bundle ids end in this, and only such a domain is ever deleted. */
export const APP_COPY_SUFFIX = '.footprint';

type Run = (cmd: string, args: string[]) => { status: number | null; stdout: string; stderr: string };
const runTool: Run = (cmd, args) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
};

/**
 * A copy of the app in `dir` under its own bundle id, signed again (ad hoc,
 * as the build signs it) since the Info.plist changed. The original is untouched.
 */
export function isolateApp(src: string, dir: string, run: Run = runTool): { app: string; bundleId: string } {
  const app = join(dir, 'Tokentrail.app');
  cpSync(src, app, { recursive: true, verbatimSymlinks: true });
  const plist = join(app, 'Contents', 'Info.plist');
  const id = run('plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', plist]).stdout.trim();
  if (!id) throw new Error(`${src} has no bundle identifier in its Info.plist.`);
  const bundleId = `${id}${APP_COPY_SUFFIX}`;
  const set = run('plutil', ['-replace', 'CFBundleIdentifier', '-string', bundleId, plist]);
  if (set.status !== 0) throw new Error(`Couldn't give the app's copy its own bundle id: ${set.stderr.trim()}`);
  const sign = run('codesign', ['--force', '--deep', '--sign', '-', app]);
  if (sign.status !== 0) throw new Error(`Couldn't sign the app's copy: ${sign.stderr.trim()}`);
  return { app, bundleId };
}

/** Deletes the copy's preferences. Refuses any domain that isn't a copy's. */
export function forgetAppCopy(bundleId: string, run: Run = runTool): void {
  if (!bundleId.endsWith(APP_COPY_SUFFIX)) throw new Error(`Not a footprint copy's bundle id: ${bundleId}`);
  run('defaults', ['delete', bundleId]);
}

/** Forwards to the daemon and counts the requests for Today, and the ones that failed. */
export async function countingProxy(daemonPort: number): Promise<{ port: number; polls: { made: number; failed: number }; close: () => Promise<void> }> {
  const polls = { made: 0, failed: 0 };
  const server = createHttpServer((req, res) => {
    const today = (req.url ?? '').startsWith('/api/today');
    if (today) polls.made += 1;
    void (async () => {
      try {
        const r = await fetch(`http://127.0.0.1:${daemonPort}${req.url ?? '/'}`, { method: req.method, signal: AbortSignal.timeout(5_000) });
        const body = Buffer.from(await r.arrayBuffer());
        if (today && !r.ok) polls.failed += 1;
        const headers: Record<string, string> = { 'content-type': r.headers.get('content-type') ?? 'application/octet-stream' };
        const uid = r.headers.get('x-tokentrail-uid');
        if (uid) headers['x-tokentrail-uid'] = uid;
        res.writeHead(r.status, headers).end(body);
      } catch {
        if (today) polls.failed += 1;
        res.writeHead(502).end();
      }
    })();
  });
  await new Promise<void>((ok, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => ok());
  });
  const port = (server.address() as { port: number }).port;
  return {
    port, polls,
    close: () => new Promise<void>((ok) => {
      server.closeAllConnections();
      server.close(() => ok());
    }),
  };
}

/**
 * The app's copy for `ms` beside the idle daemon: CPU from launch, through
 * the panel drill, then idle; memory sampled; polls counted at the proxy.
 */
async function runApp(o: { src: string; dir: string; env: Record<string, string>; daemonPort: number; ms: number }): Promise<AppFootprintRun> {
  const { app, bundleId } = isolateApp(o.src, o.dir);
  const proxy = await countingProxy(o.daemonPort);
  const log = join(o.dir, 'drill.log');
  const timeOut = join(o.dir, 'time-app.txt');
  const env: NodeJS.ProcessEnv = {
    ...childEnvFor(o.env),
    TT_DASHBOARD_URL: `http://127.0.0.1:${proxy.port}`,
    TT_NOTIFICATIONS: 'off',
    TT_FOOTPRINT_PANEL: String(APP_DRILL.openings),
    TT_FOOTPRINT_LOG: log,
  };
  const idleAt = appIdleMarkMs();
  const started = Date.now();
  const timed = spawn(TIME_BIN, ['-l', '-o', timeOut, join(app, 'Contents', 'MacOS', MENUBAR_APP_BINARY)], { env, stdio: 'ignore' });
  let quit = false;
  const exited = new Promise<void>((r) => timed.on('exit', () => { quit = true; r(); }));
  const result = (over: Partial<AppFootprintRun>): AppFootprintRun => ({
    startCpuS: 0, drillCpuS: 0, wallS: 0, cpuS: 0, rssMaxMb: 0, rssEndMb: 0, memory: memoryOf(null, null, []),
    ranS: +((Date.now() - started) / 1000).toFixed(1),
    panel: { asked: APP_DRILL.openings, opened: 0 }, polls: { ...proxy.polls }, problem: null, ...over,
  });
  try {
    let pid: number | null = null;
    for (let i = 0; i < 100 && !pid && !quit; i++) {
      await sleep(100);
      try {
        pid = Number(execFileSync('pgrep', ['-P', String(timed.pid)], { encoding: 'utf8' }).trim().split('\n')[0]) || null;
      } catch { /* not started yet */ }
    }
    if (!pid) {
      timed.kill('SIGKILL');
      return result({ problem: "the app's copy didn't start" });
    }
    const cpuNow = () => cpuSeconds(execFileSync('ps', ['-o', 'time=', '-p', String(pid)], { encoding: 'utf8' }));
    const rss: number[] = [];
    let launchMark: number | null = null;
    let idleMark: { at: number; cpuS: number } | null = null;
    let nextSample = started;
    const end = started + o.ms;
    while (Date.now() < end && !quit) {
      const now = Date.now();
      try {
        if (launchMark === null && now >= started + MARK_MS) launchMark = cpuNow();
        if (!idleMark && now >= started + idleAt) idleMark = { at: now, cpuS: cpuNow() };
        if (now >= nextSample) {
          rss.push(Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' }).trim()) / 1024);
          nextSample += SAMPLE_EVERY_MS;
        }
      } catch { /* it quit between two looks: handled below */ }
      await sleep(250);
    }
    if (quit) {
      return result({ problem: `the app's copy quit after ${Math.round((Date.now() - started) / 1000)} s`, rssMaxMb: Math.max(0, ...rss), memory: memoryOf(null, null, rss) });
    }
    const endPhysMb = physFootprintNow(pid);
    process.kill(pid, 'SIGTERM');
    const stop = setTimeout(() => timed.kill('SIGKILL'), 10_000);
    await exited;
    clearTimeout(stop);
    const report = existsSync(timeOut) ? parseTimeReport(readFileSync(timeOut, 'utf8')) : null;
    if (!report) return result({ problem: `no CPU report from ${TIME_BIN} for the app` });
    if (launchMark === null || !idleMark) {
      return result({ problem: `the app ran ${Math.round(o.ms / 1000)} s, too short for its drill and an idle stretch after it` });
    }
    const drill = parseDrillLog(existsSync(log) ? readFileSync(log, 'utf8') : '');
    return result({
      startCpuS: +launchMark.toFixed(2),
      drillCpuS: +Math.max(0, idleMark.cpuS - launchMark).toFixed(2),
      wallS: +((Date.now() - idleMark.at) / 1000).toFixed(1),
      cpuS: +Math.max(0, report.cpuS - idleMark.cpuS).toFixed(2),
      rssMaxMb: +Math.max(0, ...rss).toFixed(1),
      rssEndMb: +(rss.at(-1) ?? 0).toFixed(1),
      memory: memoryOf(report.peakFootprintMb, endPhysMb, rss),
      panel: { asked: APP_DRILL.openings, opened: drill.opened },
      problem: drill.problem,
    });
  } finally {
    if (!quit) timed.kill('SIGKILL');
    await proxy.close();
    forgetAppCopy(bundleId);
  }
}

/** The app this install built. */
export const builtApp = (): string => join(pkgRoot(), MENUBAR_APP_SRC_REL);

/** What a run measured; the command decides from its checks whether it passed. */
export type FootprintMeasured = Omit<FootprintResult, 'ok'> & { dir: string };

export async function runFootprint(opts: { minutes?: number; keep?: boolean; app?: string } = {}): Promise<FootprintMeasured> {
  const minutes = opts.minutes ?? 5;
  if (!existsSync(TIME_BIN)) throw new Error(`tokentrail footprint needs ${TIME_BIN} to count CPU with child processes.`);
  const dir = mkdtempSync(join(tmpdir(), 'tokentrail-footprint-'));
  const cli = [...process.execArgv, process.argv[1]!];
  const pending: { app?: Promise<AppFootprintRun> } = {};
  try {
    // Every sandbox first: this process drives each daemon's polls and
    // samples, and the large history takes it seconds to write.
    const phases = ['idle', 'active', 'large'] as const;
    const envs: Record<string, string>[] = [];
    for (const phase of phases) {
      const d = join(dir, phase);
      mkdirSync(d, { recursive: true });
      envs.push(await buildSandbox(d, cli, phase === 'large'));
    }
    // Then side by side, a third of a minute apart (PHASE_STAGGER_MS): each
    // daemon's CPU is its own, whatever runs beside it. The app's copy polls
    // the idle daemon, as it polls yours.
    const clock0 = Date.now();
    const runs = await Promise.all(phases.map(async (phase, i) => {
      await sleep(phaseStartMs(i));
      const d = join(dir, phase);
      const beside = phase === 'idle' && opts.app
        ? (port: number, env: Record<string, string>, msLeft: number) => {
          const appDir = join(dir, 'app');
          mkdirSync(appDir, { recursive: true });
          pending.app = runApp({ src: opts.app!, dir: appDir, env, daemonPort: port, ms: msLeft })
            .catch((e: unknown) => appProblem(e instanceof Error ? e.message : String(e)));
        }
        : undefined;
      return runDaemon(phase, d, envs[i]!, cli, minutes * 60_000, clock0, beside);
    }));
    const checks = runs.flatMap((r) => judgeFootprint(r));
    let app: AppFootprintRun | undefined;
    if (opts.app) {
      app = pending.app ? await pending.app : appProblem('the idle daemon never answered, so the app had nothing to poll');
      checks.push(...judgeAppFootprint(app));
    }
    return { version: runningVersion(), minutes, budget: FOOTPRINT_BUDGET, runs, ...(app ? { app } : {}), checks, dir };
  } finally {
    if (pending.app) await pending.app;
    if (!opts.keep) rmSync(dir, { recursive: true, force: true });
  }
}

/** An app run that doesn't count, and why. */
export function appProblem(problem: string): AppFootprintRun {
  return {
    startCpuS: 0, drillCpuS: 0, wallS: 0, cpuS: 0, rssMaxMb: 0, rssEndMb: 0, memory: memoryOf(null, null, []), ranS: 0,
    panel: { asked: APP_DRILL.openings, opened: 0 }, polls: { made: 0, failed: 0 }, problem,
  };
}

const LABEL: Record<FootprintCheck['id'], string> = {
  'idle-cpu': 'Idle CPU', 'idle-memory': 'Idle memory', 'idle-polls': 'Idle polls',
  'active-cpu': 'Active CPU', 'active-memory': 'Active memory', 'active-polls': 'Active polls',
  'large-cpu': 'Large-ledger CPU', 'large-memory': 'Large-ledger memory', 'large-polls': 'Large-ledger polls',
  'app-cpu': 'App CPU', 'app-memory': 'App memory', 'app-polls': 'App polls',
};

export function footprintReport(r: FootprintResult & { dir: string }, kept: boolean): string[] {
  const head = `Footprint, tokentrail ${r.version ?? '(unknown version)'}, on made-up data in temporary folders (${r.minutes} min each)`
    + (r.app ? ', with a copy of the menu-bar app beside the idle daemon' : '');
  const lines = r.checks.map((c) => `  ${c.status === 'ok' ? '✓' : '✗'} ${LABEL[c.id]}: ${c.detail}.`);
  if (r.runs.some((x) => x.memory.measure === 'phys_footprint')) {
    const rss = Math.max(...r.runs.map((x) => x.rssMaxMb));
    lines.push(`  · Memory is phys_footprint, as Activity Monitor shows it. Resident memory, which ps shows and which counts pages mapped from files, read up to ${Math.round(rss)} MB.`);
  }
  const peak = Math.max(...r.runs.map((x) => x.peakAnyMb));
  lines.push(`  · The largest process in any run, a rollup child included: ${Math.round(peak)} MB resident.`);
  const tail = r.ok ? 'Within budget.' : 'Over budget.';
  return [head, ...lines, kept ? `${tail} Folders kept at ${r.dir}` : tail];
}

/** `measure` is for tests, which hand it a run over budget. */
export async function runFootprintCommand(
  opts: { minutes?: string; json?: boolean; keep?: boolean; app?: string | boolean },
  measure: typeof runFootprint = runFootprint,
): Promise<void> {
  const minutes = opts.minutes === undefined ? undefined : Number(opts.minutes);
  const refuse = (why: string) => {
    console.error(why);
    process.exitCode = 2;
  };
  if (minutes !== undefined && !(minutes > 0)) return refuse('--minutes takes a number of minutes.');
  let app: string | undefined;
  if (opts.app) {
    app = opts.app === true ? builtApp() : resolve(opts.app);
    if (platform() !== 'darwin') return refuse('--app measures the macOS menu-bar app, so it runs on a Mac only.');
    if (!existsSync(app)) {
      return refuse(opts.app === true
        ? `--app: this install built no menu-bar app (${app}). Name one: --app <path to Tokentrail.app>.`
        : `--app: no app at ${app}.`);
    }
    if ((minutes ?? 5) < APP_MIN_MINUTES) {
      return refuse(`--app needs --minutes ${APP_MIN_MINUTES} or more: the panel drill takes two minutes, and the idle stretch comes after it.`);
    }
  }
  const { version, ...measured } = await measure({ minutes, keep: opts.keep, ...(app ? { app } : {}) });
  const r = { version, ok: footprintPassed(measured.checks), ...measured };
  if (opts.json) {
    const { dir, ...body } = r;
    console.log(JSON.stringify(envelope('footprint', { ...body, ...(opts.keep ? { dir } : {}) }), null, 2));
  } else {
    for (const l of footprintReport(r, !!opts.keep)) console.log(l);
  }
  process.exitCode = r.ok ? 0 : 1;
}
