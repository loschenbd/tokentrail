import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { envelope } from '../lib/output-format.js';
import {
  FOOTPRINT_BUDGET, cpuSeconds, judgeFootprint, parseTimeReport,
  type FootprintCheck, type FootprintPhase, type FootprintRun,
} from '../lib/footprint.js';
import { sandboxEnv } from './smoke.js';
import { runningVersion } from './self-update.js';

// `tokentrail footprint`: two daemons on the demo's made-up ledger, each in
// its own temporary folder like the smoke test's, one with nothing writing
// and one with a session adding a turn each minute. Each answers a poll a
// minute, as the menu-bar app asks. /usr/bin/time counts their CPU with
// their rollup children's; ps samples their memory. Exits 1 over budget.

export const TIME_BIN = '/usr/bin/time';
const POLL_EVERY_MS = 60_000;
const SAMPLE_EVERY_MS = 5_000;
// The CPU budget covers a running daemon, not its start: the mark comes
// after start-up and the first poll, and before the first appended turn
// (at 30 s), so no rollup child has run before it.
export const MARK_MS = 25_000;
const FIRST_TURN_MS = 30_000;

export type FootprintResult = {
  version: string | null;
  ok: boolean;
  minutes: number;
  budget: typeof FOOTPRINT_BUDGET;
  runs: FootprintRun[];
  checks: FootprintCheck[];
};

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

/** A sandbox holding the demo's transcripts, read and rolled up as the CLI would. */
async function buildSandbox(dir: string, cli: string[]): Promise<Record<string, string>> {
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
  for (const args of [['ingest'], ['rollup', '--no-cluster']]) {
    const r = spawnSync(process.execPath, [...cli, ...args], { env: childEnv, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`${args[0]} failed: ${(r.stderr || '').trim().split('\n').pop()}`);
  }
  return env;
}

/** The sandbox over the caller's environment, minus launchd's label: these daemons are not the real one. */
export function childEnvFor(env: Record<string, string>): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...process.env, ...env };
  delete out.XPC_SERVICE_NAME;
  return out;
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

/** One daemon for `ms`, under /usr/bin/time, polled each minute. */
async function runDaemon(phase: FootprintPhase, dir: string, cli: string[], ms: number): Promise<FootprintRun> {
  const env = await buildSandbox(dir, cli);
  const port = await freePort();
  const childEnv = childEnvFor({ ...env, TOKENTRAIL_PORT: String(port) });
  const timeOut = join(dir, 'time.txt');
  const flag = process.platform === 'darwin' ? '-l' : '-v';
  const started = Date.now();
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
  const append = phase === 'active' ? turnAppender(env.CLAUDE_CONFIG_DIR!) : null;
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
      try {
        const r = await fetch(`http://127.0.0.1:${port}/api/today`, { signal: AbortSignal.timeout(2_000) });
        await r.arrayBuffer();
        if (r.ok) polls.ok += 1;
        else polls.failed += 1;
      } catch {
        polls.failed += 1;
      }
      polls.slowestMs = Math.max(polls.slowestMs, Date.now() - t0);
      nextPoll += POLL_EVERY_MS;
    }
    if (append && now >= nextTurn) {
      append();
      turns += 1;
      nextTurn += POLL_EVERY_MS;
    }
    await sleep(250);
  }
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
    peakAnyMb: +report.maxRssMb.toFixed(1), polls, turns,
  };
}

/** What a run measured; the command decides from its checks whether it passed. */
export type FootprintMeasured = Omit<FootprintResult, 'ok'> & { dir: string };

export async function runFootprint(opts: { minutes?: number; keep?: boolean } = {}): Promise<FootprintMeasured> {
  const minutes = opts.minutes ?? 5;
  if (!existsSync(TIME_BIN)) throw new Error(`tokentrail footprint needs ${TIME_BIN} to count CPU with child processes.`);
  const dir = mkdtempSync(join(tmpdir(), 'tokentrail-footprint-'));
  const cli = [...process.execArgv, process.argv[1]!];
  try {
    // Side by side: each daemon's CPU is its own, whatever runs beside it.
    const runs = await Promise.all((['idle', 'active'] as const).map((phase) => {
      const d = join(dir, phase);
      mkdirSync(d, { recursive: true });
      return runDaemon(phase, d, cli, minutes * 60_000);
    }));
    const checks = runs.flatMap((r) => judgeFootprint(r));
    return { version: runningVersion(), minutes, budget: FOOTPRINT_BUDGET, runs, checks, dir };
  } finally {
    if (!opts.keep) rmSync(dir, { recursive: true, force: true });
  }
}

const LABEL: Record<FootprintCheck['id'], string> = {
  'idle-cpu': 'Idle CPU', 'idle-memory': 'Idle memory', 'idle-polls': 'Idle polls',
  'active-cpu': 'Active CPU', 'active-memory': 'Active memory', 'active-polls': 'Active polls',
};

export function footprintReport(r: FootprintResult & { dir: string }, kept: boolean): string[] {
  const head = `Footprint, tokentrail ${r.version ?? '(unknown version)'}, on made-up data in temporary folders (${r.minutes} min each)`;
  const lines = r.checks.map((c) => `  ${c.status === 'ok' ? '✓' : '✗'} ${LABEL[c.id]}: ${c.detail}.`);
  const peak = Math.max(...r.runs.map((x) => x.peakAnyMb));
  lines.push(`  · The largest process in either run, a rollup child included: ${Math.round(peak)} MB.`);
  const tail = r.ok ? 'Within budget.' : 'Over budget.';
  return [head, ...lines, kept ? `${tail} Folders kept at ${r.dir}` : tail];
}

/** `measure` is for tests, which hand it a run over budget. */
export async function runFootprintCommand(
  opts: { minutes?: string; json?: boolean; keep?: boolean },
  measure: typeof runFootprint = runFootprint,
): Promise<void> {
  const minutes = opts.minutes === undefined ? undefined : Number(opts.minutes);
  if (minutes !== undefined && !(minutes > 0)) {
    console.error('--minutes takes a number of minutes.');
    process.exitCode = 2;
    return;
  }
  const { version, ...measured } = await measure({ minutes, keep: opts.keep });
  const r = { version, ok: footprintPassed(measured.checks), ...measured };
  if (opts.json) {
    const { dir, ...body } = r;
    console.log(JSON.stringify(envelope('footprint', { ...body, ...(opts.keep ? { dir } : {}) }), null, 2));
  } else {
    for (const l of footprintReport(r, !!opts.keep)) console.log(l);
  }
  process.exitCode = r.ok ? 0 : 1;
}
