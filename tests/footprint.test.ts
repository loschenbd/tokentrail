import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FOOTPRINT_BUDGET, asFootprintReading, cpuSeconds, createFootprintMeter, footprintLines,
  judgeFootprint, parseTimeReport, type FootprintRun,
} from '../src/lib/footprint.js';
import { footprintPassed, childEnvFor, runFootprintCommand } from '../src/commands/footprint.js';
import { childUsageUs, spawnRollup, statusNow } from '../src/dashboard/freshen.js';
import { STATUS_SCHEMA, buildStatus, statusWriter, type TrailStatus } from '../src/lib/status-file.js';
import { checkFootprint, renderDoctor } from '../src/commands/doctor.js';
import { SANDBOX_KEYS, sandboxEnv } from '../src/commands/smoke.js';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { _setDbForTest } from '../src/db/db.js';
import { _setSettingsDirForTest } from '../src/lib/settings.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const tsx = ['--import', 'tsx'];
const MIN = 60_000;

const run = (over: Partial<FootprintRun> = {}): FootprintRun => ({
  phase: 'idle', startCpuS: 0.6, wallS: 275, cpuS: 0.2, rssMaxMb: 70, rssEndMb: 66, peakAnyMb: 82,
  polls: { ok: 5, failed: 0, slowestMs: 40 }, turns: 0, ...over,
});
const status = (c: ReturnType<typeof judgeFootprint>, id: string) => c.find((x) => x.id === id)?.status;

describe('the budget', () => {
  test('a quiet daemon is within it', () => {
    const c = judgeFootprint(run());
    assert.deepEqual(c.map((x) => [x.id, x.status]), [['idle-cpu', 'ok'], ['idle-memory', 'ok'], ['idle-polls', 'ok']]);
    assert.ok(footprintPassed(c));
    assert.match(c[0]!.detail, /^0\.07% of a core over 275 s once started \(limit 0\.50%\); starting took 0\.6 s of CPU$/);
  });

  test('CPU: idle and active have their own limits, start-up left out', () => {
    // 1.375 s over 275 s is 0.5%: at the idle limit, within it.
    assert.equal(status(judgeFootprint(run({ cpuS: 1.375 })), 'idle-cpu'), 'ok');
    assert.equal(status(judgeFootprint(run({ cpuS: 1.4 })), 'idle-cpu'), 'fail');
    assert.equal(status(judgeFootprint(run({ phase: 'active', cpuS: 1.4 })), 'active-cpu'), 'ok');
    assert.equal(status(judgeFootprint(run({ phase: 'active', cpuS: 5.6 })), 'active-cpu'), 'fail');
    assert.equal(status(judgeFootprint(run({ startCpuS: 30 })), 'idle-cpu'), 'ok', 'starting is reported, not judged');
    assert.equal(status(judgeFootprint(run({ wallS: 0 })), 'idle-cpu'), 'fail', 'no time measured is no answer');
    assert.equal(FOOTPRINT_BUDGET.idleCpuPct, 0.5);
    assert.equal(FOOTPRINT_BUDGET.activeCpuPct, 2);
  });

  test('memory: the largest sample, against the limit', () => {
    assert.equal(status(judgeFootprint(run({ rssMaxMb: 150 })), 'idle-memory'), 'ok');
    assert.equal(status(judgeFootprint(run({ rssMaxMb: 151, rssEndMb: 60 })), 'idle-memory'), 'fail', 'a peak counts, even if it falls back');
    assert.equal(status(judgeFootprint(run({ peakAnyMb: 900 })), 'idle-memory'), 'ok', "a rollup child's peak is reported, not judged");
  });

  test('polls: all answered, none slow', () => {
    assert.equal(status(judgeFootprint(run({ polls: { ok: 5, failed: 1, slowestMs: 40 } })), 'idle-polls'), 'fail');
    assert.equal(status(judgeFootprint(run({ polls: { ok: 0, failed: 0, slowestMs: 0 } })), 'idle-polls'), 'fail', 'no poll is no answer');
    assert.equal(status(judgeFootprint(run({ polls: { ok: 5, failed: 0, slowestMs: 1001 } })), 'idle-polls'), 'fail');
    assert.equal(status(judgeFootprint(run({ polls: { ok: 5, failed: 0, slowestMs: 1000 } })), 'idle-polls'), 'ok');
  });

  test('passed only with checks, and all of them ok', () => {
    assert.equal(footprintPassed([]), false);
    assert.equal(footprintPassed(judgeFootprint(run({ rssMaxMb: 500 }))), false);
  });
});

describe('reading ps and time', () => {
  test('ps CPU times', () => {
    assert.equal(cpuSeconds('0:01.50'), 1.5);
    assert.equal(cpuSeconds(' 19:25.65\n'), 1165.65);
    assert.equal(cpuSeconds('1:02:03'), 3723);
    assert.equal(cpuSeconds('2-01:00:00'), 176_400);
  });

  test("macOS's time -l and GNU's time -v", () => {
    const bsd = '        0.52 real         0.31 user         0.07 sys\n            85393408  maximum resident set size\n';
    const b = parseTimeReport(bsd)!;
    assert.equal(+b.cpuS.toFixed(2), 0.38);
    assert.equal(+b.maxRssMb.toFixed(1), 81.4);
    const gnu = '\tUser time (seconds): 1.25\n\tSystem time (seconds): 0.25\n\tMaximum resident set size (kbytes): 81920\n';
    assert.deepEqual(parseTimeReport(gnu), { cpuS: 1.5, maxRssMb: 80 });
    assert.equal(parseTimeReport('time: command terminated abnormally'), null);
  });
});

describe('the live meter', () => {
  test("its CPU over the window, its children's included, and its memory now", () => {
    let cpu = 0;
    const m = createFootprintMeter({ cpuUs: () => cpu, rssBytes: () => 64 * 1_048_576 });
    m.sample(0);
    assert.equal(m.reading(30_000), null, 'nothing to say before a minute');
    cpu = 600_000; // 0.6 s of its own
    m.addChild(1_200_000); // 1.2 s in a rollup child
    m.sample(MIN);
    assert.deepEqual(m.reading(MIN), { rssMb: 64, cpuPct: 3, windowMin: 1 });
  });

  test('ten minutes at most: older samples drop out', () => {
    let cpu = 0;
    const m = createFootprintMeter({ cpuUs: () => cpu, rssBytes: () => 0 });
    m.sample(0);
    cpu = 60_000_000; // a minute of CPU in the first minute
    m.sample(MIN);
    for (let i = 2; i <= 12; i++) m.sample(i * MIN);
    const r = m.reading(12 * MIN)!;
    assert.equal(r.windowMin, 10);
    assert.equal(r.cpuPct, 0, 'the busy first minute has left the window');
  });

  test("a child's word is a usage message with a finite, non-negative number", () => {
    assert.equal(childUsageUs({ type: 'usage', cpuUs: 1500 }), 1500);
    for (const bad of [null, 'usage', { type: 'usage' }, { type: 'other', cpuUs: 1 }, { type: 'usage', cpuUs: -1 }, { type: 'usage', cpuUs: Number.NaN }]) {
      assert.equal(childUsageUs(bad), null, JSON.stringify(bad));
    }
    const m = createFootprintMeter({ cpuUs: () => 0, rssBytes: () => 0 });
    m.sample(0);
    m.addChild(Number.NaN);
    m.addChild(-5);
    m.sample(MIN);
    assert.equal(m.reading(MIN)!.cpuPct, 0);
  });
});

describe('status.json and doctor', () => {
  const health = { state: 'ok', label: 'Up to date', detail: null, issues: [] } as never;

  test('a new footprint alone waits for the heartbeat; real news is written at once', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tt-footprint-status-'));
    const path = join(dir, 'status.json');
    let fp = { rssMb: 60, cpuPct: 0.1, windowMin: 10 };
    let label = 'Up to date';
    const tick = statusWriter({
      path, heartbeatMs: 5 * MIN,
      build: (now) => buildStatus({ ...(health as object), label } as never, { now, pid: 1, version: '0.25.0', footprint: fp }),
    });
    assert.equal(tick(0), true);
    fp = { rssMb: 61, cpuPct: 0.2, windowMin: 10 };
    assert.equal(tick(MIN), false, 'footprint moved: no rewrite');
    label = 'Something else';
    assert.equal(tick(2 * MIN), true, 'news: rewrite');
    assert.deepEqual((JSON.parse(readFileSync(path, 'utf8')) as TrailStatus).footprint, fp, 'carrying the latest footprint');
    fp = { rssMb: 62, cpuPct: 0.3, windowMin: 10 };
    assert.equal(tick(7 * MIN), true, 'the heartbeat brings it');
  });

  test('doctor reads it from a fresh status file only, and only in shape', () => {
    const now = Date.parse('2026-12-11T12:00:00Z');
    const s = (writtenAt: number, footprint: unknown): TrailStatus => ({
      schema: STATUS_SCHEMA, writtenAt: new Date(writtenAt).toISOString(), pid: 1, version: '0.25.0',
      state: 'ok', label: 'Up to date', detail: null, issues: [], footprint: footprint as never,
    });
    const fp = { rssMb: 66, cpuPct: 0.12, windowMin: 10 };
    assert.deepEqual(checkFootprint(now, s(now - MIN, fp)), fp);
    assert.equal(checkFootprint(now, s(now - MIN, null)), null, 'not measured yet');
    assert.equal(checkFootprint(now, s(now - MIN, { rssMb: 'lots' })), null, 'out of shape');
    assert.equal(checkFootprint(now, s(now - 16 * MIN, fp)), undefined, 'stale: no daemon to speak for');
    assert.equal(checkFootprint(now, null), undefined);
    assert.equal(asFootprintReading({ rssMb: 1, cpuPct: -1, windowMin: 1 }), null);

    const out = renderDoctor({ version: '0.25.0', brew: { kind: 'not-brew' }, footprint: fp });
    assert.match(out, /\n\nFootprint\n  · The daemon: 66 MB of memory, 0\.12% of a core over the last 10 min, its rollups included\.\n/);
    assert.match(renderDoctor({ version: '0.25.0', brew: { kind: 'not-brew' }, footprint: null }), /\nFootprint\n  - No reading from the daemon yet/);
    assert.doesNotMatch(renderDoctor({ version: '0.25.0', brew: { kind: 'not-brew' } }), /Footprint/);
    assert.deepEqual(footprintLines(null).length, 1);
  });
});

describe('the command', () => {
  const measured = (over: Partial<FootprintRun> = {}) => async () => {
    const runs = [run(), run({ phase: 'active', ...over })];
    return { version: '0.25.0', minutes: 5, budget: FOOTPRINT_BUDGET, runs, checks: runs.flatMap((r) => judgeFootprint(r)), dir: '/nowhere' };
  };
  const capture = async (m: ReturnType<typeof measured>) => {
    const out: string[] = [];
    const log = console.log;
    console.log = (s: string) => { out.push(s); };
    try {
      await runFootprintCommand({ json: true }, m);
      return { json: JSON.parse(out.join('\n')) as { ok: boolean; dir?: string }, code: process.exitCode };
    } finally {
      console.log = log;
      process.exitCode = undefined;
    }
  };

  test('over budget: ok false, exit 1; within it: ok true, exit 0', async () => {
    const over = await capture(measured({ rssMaxMb: 400 }));
    assert.equal(over.json.ok, false);
    assert.equal(over.code, 1);
    const within = await capture(measured());
    assert.equal(within.json.ok, true);
    assert.equal(within.code, 0);
    assert.equal(within.json.dir, undefined, 'the folder only with --keep');
  });
});

describe("the daemon's own meter", () => {
  test('the status writer samples it each tick and writes its reading', () => {
    const d = new Database(':memory:');
    runMigrations(d);
    _setSettingsDirForTest(mkdtempSync(join(tmpdir(), 'tt-footprint-settings-')));
    _setDbForTest(d);
    try {
      let cpu = 0;
      const meter = createFootprintMeter({ cpuUs: () => cpu, rssBytes: () => 70 * 1_048_576 });
      const now = Date.now();
      assert.equal(statusNow(now, '0.25.0', meter).footprint, null, 'nothing yet in its first minute');
      cpu = 300_000;
      assert.deepEqual(statusNow(now + MIN, '0.25.0', meter).footprint, { rssMb: 70, cpuPct: 0.5, windowMin: 1 });
    } finally {
      _setDbForTest(null);
      _setSettingsDirForTest(null);
      d.close();
    }
  });

  test("a rollup child's report reaches it", async () => {
    const env = sandboxEnv(mkdtempSync(join(tmpdir(), 'tt-footprint-spawn-')));
    mkdirSync(env.CLAUDE_CONFIG_DIR!, { recursive: true });
    writeFileSync(env.TOKENTRAIL_CONFIG!, '{}\n');
    // The child inherits this process's environment, as the daemon's does.
    const saved = Object.fromEntries(SANDBOX_KEYS.map((k) => [k, process.env[k]]));
    Object.assign(process.env, env);
    try {
      const meter = createFootprintMeter({ cpuUs: () => 0, rssBytes: () => 0 });
      await spawnRollup(join(repoRoot, 'src', 'index.ts'), meter, tsx);
      assert.ok(meter.childCpuUs() > 0, 'the child said what it used');
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  test("the footprint's daemons don't pass for the launchd one", () => {
    const had = process.env.XPC_SERVICE_NAME;
    process.env.XPC_SERVICE_NAME = 'com.tokentrail.daemon';
    try {
      const env = childEnvFor({ TOKENTRAIL_PORT: '5000' });
      assert.equal(env.XPC_SERVICE_NAME, undefined);
      assert.equal(env.TOKENTRAIL_PORT, '5000');
    } finally {
      if (had === undefined) delete process.env.XPC_SERVICE_NAME;
      else process.env.XPC_SERVICE_NAME = had;
    }
  });
});

describe('the rollup child reports its CPU', () => {
  const sandbox = () => {
    const dir = mkdtempSync(join(tmpdir(), 'tt-footprint-rollup-'));
    const env = sandboxEnv(dir);
    mkdirSync(env.CLAUDE_CONFIG_DIR!, { recursive: true });
    writeFileSync(env.TOKENTRAIL_CONFIG!, '{}\n');
    return { dir, env: childEnvFor(env) };
  };
  const rollup = (env: NodeJS.ProcessEnv) => new Promise<{ code: number | null; messages: unknown[]; ms: number }>((res, rej) => {
    const t0 = Date.now();
    const child = spawn(process.execPath, [...tsx, join(repoRoot, 'src', 'index.ts'), 'rollup', '--no-cluster'], {
      env, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    const messages: unknown[] = [];
    child.on('message', (m) => messages.push(m));
    const hang = setTimeout(() => { child.kill('SIGKILL'); rej(new Error('the rollup child kept running: its channel stayed open')); }, 60_000);
    child.on('exit', (code) => { clearTimeout(hang); res({ code, messages, ms: Date.now() - t0 }); });
  });

  test('once, as it ends, and the channel lets it go', async () => {
    const r = await rollup(sandbox().env);
    assert.equal(r.code, 0);
    assert.equal(r.messages.length, 1);
    assert.ok((childUsageUs(r.messages[0]) ?? 0) > 0, `a usage message: ${JSON.stringify(r.messages)}`);
  });

  test('even when the rollup fails', async () => {
    const { dir, env } = sandbox();
    // A ledger path that can't be opened: a folder where the file should be.
    mkdirSync(join(dir, 'blocked.db'));
    const r = await rollup({ ...env, TRACKER_DB_PATH: join(dir, 'blocked.db') });
    assert.notEqual(r.code, 0);
    assert.ok((childUsageUs(r.messages[0]) ?? 0) > 0, 'it still reports');
  });

  test('run by hand, with no channel, it says nothing and ends', () => {
    const r = spawnSync(process.execPath, [...tsx, join(repoRoot, 'src', 'index.ts'), 'rollup', '--no-cluster'], {
      env: sandbox().env, encoding: 'utf8', timeout: 60_000,
    });
    assert.equal(r.status, 0, r.stderr);
  });
});
