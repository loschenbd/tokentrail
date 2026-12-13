import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer as createHttpServer } from 'node:http';
import { platform } from 'node:os';
import {
  APP_DRILL, FOOTPRINT_BUDGET, appIdleMarkMs, appPollLimit, asFootprintReading, cpuSeconds, createFootprintMeter, footprintLines,
  judgeAppFootprint, judgeFootprint, parseDrillLog, parseFootprintTool, parseTimeReport, type AppFootprintRun, type FootprintRun,
} from '../src/lib/footprint.js';
import {
  LARGE_PAGES, POLL_EVERY_MS, POLL_TIMEOUT_MS, appProblem, countingProxy, footprintPassed, childEnvFor, forgetAppCopy, isolateApp, phaseStartMs,
  runFootprintCommand, whyUnanswered,
} from '../src/commands/footprint.js';
import { LARGE_PR } from '../src/demo/large-ledger.js';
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
  memory: { measure: 'phys_footprint', maxMb: 60, endMb: 55 }, pages: [],
  polls: { ok: 5, failed: 0, slowestMs: 40 }, turns: 0, timeline: { startedAtS: 0, polls: [], turnsAtS: [] }, ...over,
});
const phys = (maxMb: number, endMb: number | null = 55) => ({ memory: { measure: 'phys_footprint' as const, maxMb, endMb } });
const memoryDetail = (c: ReturnType<typeof judgeFootprint>) => c.find((x) => x.id.endsWith('-memory'))!.detail;
const status = (c: ReturnType<typeof judgeFootprint>, id: string) => c.find((x) => x.id === id)?.status;

describe('the budget', () => {
  test('a quiet daemon is within it', () => {
    const c = judgeFootprint(run());
    assert.deepEqual(c.map((x) => [x.id, x.status]), [['idle-cpu', 'ok'], ['idle-memory', 'ok'], ['idle-polls', 'ok']]);
    assert.ok(footprintPassed(c));
    assert.match(c[0]!.detail, /^0\.07% of a core over 275 s once started \(limit 0\.50%\); starting took 0\.6 s of CPU$/);
  });

  test('CPU: idle, active and the large history have their own limits, start-up left out', () => {
    // 1.375 s over 275 s is 0.5%: at the idle limit, within it.
    assert.equal(status(judgeFootprint(run({ cpuS: 1.375 })), 'idle-cpu'), 'ok');
    assert.equal(status(judgeFootprint(run({ cpuS: 1.4 })), 'idle-cpu'), 'fail');
    assert.equal(status(judgeFootprint(run({ phase: 'active', cpuS: 1.4 })), 'active-cpu'), 'ok');
    assert.equal(status(judgeFootprint(run({ phase: 'active', cpuS: 5.6 })), 'active-cpu'), 'fail');
    // The large history has a line of its own: 11 s over 275 s is 4%.
    assert.equal(status(judgeFootprint(run({ phase: 'large', cpuS: 11 })), 'large-cpu'), 'ok');
    assert.equal(status(judgeFootprint(run({ phase: 'large', cpuS: 11.1 })), 'large-cpu'), 'fail');
    assert.match(judgeFootprint(run({ phase: 'large', cpuS: 3 }))[0]!.detail, /\(limit 4\.00%\)/);
    assert.deepEqual(judgeFootprint(run({ phase: 'large' })).map((x) => x.id), ['large-cpu', 'large-memory', 'large-polls']);
    assert.equal(status(judgeFootprint(run({ startCpuS: 30 })), 'idle-cpu'), 'ok', 'starting is reported, not judged');
    assert.equal(status(judgeFootprint(run({ wallS: 0 })), 'idle-cpu'), 'fail', 'no time measured is no answer');
    assert.equal(FOOTPRINT_BUDGET.idleCpuPct, 0.5);
    assert.equal(FOOTPRINT_BUDGET.activeCpuPct, 2, 'the active line stays where it was published');
    assert.equal(FOOTPRINT_BUDGET.largeCpuPct, 4);
  });

  test('memory: phys_footprint at its peak, against the limit', () => {
    assert.equal(FOOTPRINT_BUDGET.memoryMb, 150);
    assert.equal(status(judgeFootprint(run(phys(150))), 'idle-memory'), 'ok');
    assert.equal(status(judgeFootprint(run(phys(151, 60))), 'idle-memory'), 'fail', 'a peak counts, even if it falls back');
    assert.equal(judgeFootprint(run(phys(151)))[1]!.value, 151);
    // Resident memory also counts clean pages mapped from files, which macOS can drop at will.
    assert.equal(status(judgeFootprint(run({ rssMaxMb: 400, ...phys(90) })), 'idle-memory'), 'ok', 'resident memory is reported, not judged');
    assert.equal(status(judgeFootprint(run({ peakAnyMb: 900 })), 'idle-memory'), 'ok', "a rollup child's peak is reported, not judged");
    assert.equal(memoryDetail(judgeFootprint(run())), '60 MB at most, 55 MB at the end (phys_footprint; limit 150 MB)');
    assert.equal(memoryDetail(judgeFootprint(run(phys(60, null)))), '60 MB at most (phys_footprint; limit 150 MB)');
    // Off macOS there is no phys_footprint: resident memory, sampled, and said so.
    const linux = run({ memory: { measure: 'rss', maxMb: 70, endMb: 66 } });
    assert.equal(memoryDetail(judgeFootprint(linux)), '70 MB at most, 66 MB at the end (resident; limit 150 MB)');
  });

  test("memory on the large history covers Spend and the long PR's page, which it must have opened", () => {
    assert.deepEqual(LARGE_PAGES.map((p) => p.path), ['/spend', `/pr/${LARGE_PR.repo}/${LARGE_PR.number}`]);
    const pages = [
      { path: '/spend', name: 'Spend', atS: 43.3, ms: 812, status: 200 },
      { path: '/pr/demo/atlas/1', name: "the long PR's page", atS: 44.1, ms: 190, status: 200 },
    ];
    const opened = judgeFootprint(run({ phase: 'large', pages }));
    assert.equal(status(opened, 'large-memory'), 'ok');
    assert.equal(memoryDetail(opened), "60 MB at most, 55 MB at the end, after Spend (812 ms) and the long PR's page (190 ms) (phys_footprint; limit 150 MB)");
    const broken = judgeFootprint(run({ phase: 'large', pages: [{ ...pages[0]!, status: 500 }, pages[1]!] }));
    assert.equal(status(broken, 'large-memory'), 'fail', "a page that didn't open leaves the figure short of it");
    assert.match(memoryDetail(broken), /^not measured on Spend: it answered 500;/);
    const silent = judgeFootprint(run({ phase: 'large', pages: [pages[0]!, { ...pages[1]!, status: null }] }));
    assert.equal(status(silent, 'large-memory'), 'fail');
    assert.match(memoryDetail(silent), /^not measured on the long PR's page: it didn't answer;/);
  });

  test('polls: all answered, none slow', () => {
    assert.equal(status(judgeFootprint(run({ polls: { ok: 5, failed: 1, slowestMs: 40 } })), 'idle-polls'), 'fail');
    assert.equal(status(judgeFootprint(run({ polls: { ok: 0, failed: 0, slowestMs: 0 } })), 'idle-polls'), 'fail', 'no poll is no answer');
    assert.equal(status(judgeFootprint(run({ polls: { ok: 5, failed: 0, slowestMs: 1001 } })), 'idle-polls'), 'fail');
    assert.equal(status(judgeFootprint(run({ polls: { ok: 5, failed: 0, slowestMs: 1000 } })), 'idle-polls'), 'ok');
  });

  test('polls: the slowest has a time, and a slow one lists every poll and turn', () => {
    const timeline = {
      startedAtS: 20,
      polls: [{ atS: 23, ms: 41, ok: true }, { atS: 83.4, ms: 1253, ok: true }, { atS: 143, ms: 38, ok: true }],
      turnsAtS: [50, 110.2],
    };
    const fine = judgeFootprint(run({ phase: 'active', polls: { ok: 3, failed: 0, slowestMs: 41 }, timeline: { ...timeline, polls: [timeline.polls[0]!, timeline.polls[2]!] } }));
    assert.match(fine[2]!.detail, /^3 polls answered, the slowest in 41 ms at 23 s \(limit 1,000 ms\)$/);
    const slow = judgeFootprint(run({ phase: 'active', polls: { ok: 3, failed: 0, slowestMs: 1253 }, timeline }));
    assert.equal(slow[2]!.status, 'fail');
    assert.equal(
      slow[2]!.detail,
      '3 polls answered, the slowest in 1253 ms at 83 s (limit 1,000 ms). Polls: 41 ms at 23 s, 1253 ms at 83 s, 38 ms at 143 s;'
        + ' turns at 50 s, 110 s; this daemon started at 20 s, and seconds count from the first one\'s start',
    );
  });

  test('polls: an unanswered one says when and why, beside every poll, page and turn', () => {
    const timeline = {
      startedAtS: 40,
      polls: [{ atS: 43.2, ms: 2003, ok: false, why: 'no answer in 2 s' }, { atS: 103.1, ms: 81, ok: true }, { atS: 163, ms: 54, ok: true }],
      turnsAtS: [70.1, 130],
    };
    const pages = [
      { path: '/spend', name: 'Spend', atS: 103.2, ms: 1043, status: 200 },
      { path: '/pr/demo/atlas/1', name: "the long PR's page", atS: 104.3, ms: 261, status: 200 },
    ];
    const c = judgeFootprint(run({ phase: 'large', polls: { ok: 2, failed: 1, slowestMs: 2003 }, timeline, pages }));
    assert.equal(status(c, 'large-polls'), 'fail');
    assert.equal(
      c[2]!.detail,
      '1 of 3 polls went unanswered: at 43 s, no answer in 2 s. Polls: none at 43 s, 81 ms at 103 s, 54 ms at 163 s;'
        + " pages: Spend at 103 s (1043 ms), the long PR's page at 104 s (261 ms); turns at 70 s, 130 s;"
        + " this daemon started at 40 s, and seconds count from the first one's start",
    );
  });

  test('an unanswered poll says why: no answer in time, refused, an error status, or what broke', () => {
    assert.equal(POLL_TIMEOUT_MS, 2_000, "the app's own wait (Tokentrail.swift: timeoutInterval = 2)");
    assert.equal(whyUnanswered(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), 'no answer in 2 s');
    const cause = (code: string, message: string) => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(message), { code }) });
    assert.equal(whyUnanswered(cause('ECONNREFUSED', 'connect ECONNREFUSED 127.0.0.1:4999')), 'refused');
    assert.equal(whyUnanswered(503), 'answered 503');
    assert.equal(whyUnanswered(cause('UND_ERR_SOCKET', 'other side closed')), 'UND_ERR_SOCKET: other side closed');
    assert.equal(whyUnanswered(new Error('odd')), 'odd');
  });

  test('the three daemons start a third of a minute apart, so their polls and turns never meet', () => {
    // Each daemon's timers (start-up, the live tick, polls, turns) run from its
    // own start and repeat each minute: starts 20 s apart keep them 20 s apart.
    assert.equal(POLL_EVERY_MS, 60_000);
    assert.deepEqual([0, 1, 2].map(phaseStartMs), [0, 20_000, 40_000]);
    assert.ok(3 * phaseStartMs(1) <= POLL_EVERY_MS, 'the third daemon starts within the first minute');
  });

  test('passed only with checks, and all of them ok', () => {
    assert.equal(footprintPassed([]), false);
    assert.equal(footprintPassed(judgeFootprint(run(phys(500)))), false);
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
    assert.equal(b.peakFootprintMb, null, 'an older macOS prints no footprint');
    // macOS 13 and later: the child's own phys_footprint at its peak, children not included.
    const peak = parseTimeReport(`${bsd}         90843969392  instructions retired\n            73400320  peak memory footprint\n`)!;
    assert.equal(peak.peakFootprintMb, 70);
    const gnu = '\tUser time (seconds): 1.25\n\tSystem time (seconds): 0.25\n\tMaximum resident set size (kbytes): 81920\n';
    assert.deepEqual(parseTimeReport(gnu), { cpuS: 1.5, maxRssMb: 80, peakFootprintMb: null });
    assert.equal(parseTimeReport('time: command terminated abnormally'), null);
  });

  test("macOS's footprint, totals only, in bytes", () => {
    const out = 'node [4242]: 64-bit    Footprint: 220 MB (16384 bytes per page)\n    phys_footprint: 230686720 B\n    phys_footprint_peak: 1332540144 B\n';
    assert.equal(parseFootprintTool(out), 220);
    assert.equal(parseFootprintTool('footprint: no process with pid 4242\n'), null);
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
    assert.match(out, /\n\nFootprint\n  · The daemon: 66 MB of resident memory, 0\.12% of a core over the last 10 min, its rollups included\.\n/);
    // The budget judges phys_footprint, which reads lower: say which this is.
    assert.match(out, /\n  · `tokentrail footprint` measures it on made-up data against the published budget, which judges phys_footprint: memory it has written, not pages mapped from files\.\n/);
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
    const over = await capture(measured(phys(400)));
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

// ── The menu-bar app ────────────────────────────────────────────────────

const appRun = (over: Partial<AppFootprintRun> = {}): AppFootprintRun => ({
  startCpuS: 0.4, drillCpuS: 0.9, wallS: 170, cpuS: 0.05, rssMaxMb: 70, rssEndMb: 64,
  memory: { measure: 'phys_footprint', maxMb: 40, endMb: 36 }, ranS: 293,
  panel: { asked: 5, opened: 5 }, polls: { made: 9, failed: 0 }, problem: null, ...over,
});

describe('the menu-bar app against its budget', () => {
  test('a quiet app is within it', () => {
    const c = judgeAppFootprint(appRun());
    assert.deepEqual(c.map((x) => [x.id, x.status]), [['app-cpu', 'ok'], ['app-memory', 'ok'], ['app-polls', 'ok']]);
    assert.match(c[0]!.detail, /after its panel opened and closed 5 times/);
  });

  test('CPU is judged once idle, after the drill; the openings are reported, not judged', () => {
    assert.equal(status(judgeAppFootprint(appRun({ drillCpuS: 30 })), 'app-cpu'), 'ok');
    // 1.7 s in 170 s is 1% of a core: something kept working after the panel closed.
    const busy = judgeAppFootprint(appRun({ cpuS: 1.7 }));
    assert.equal(status(busy, 'app-cpu'), 'fail');
    assert.match(busy[0]!.detail, /^1\.00% of a core over 170 s/);
  });

  test('memory: phys_footprint at its peak, against the limit; resident memory reported, not judged', () => {
    const at = (maxMb: number) => appRun({ memory: { measure: 'phys_footprint', maxMb, endMb: 36 } });
    assert.equal(FOOTPRINT_BUDGET.appMemoryMb, 150);
    assert.equal(status(judgeAppFootprint(at(FOOTPRINT_BUDGET.appMemoryMb)), 'app-memory'), 'ok');
    assert.equal(status(judgeAppFootprint(at(FOOTPRINT_BUDGET.appMemoryMb + 1)), 'app-memory'), 'fail');
    // An app's resident memory counts the system frameworks it maps, shared with every other app.
    assert.equal(status(judgeAppFootprint(appRun({ rssMaxMb: 400 })), 'app-memory'), 'ok');
    assert.equal(judgeAppFootprint(appRun())[1]!.detail, '40 MB at most, 36 MB at the end (phys_footprint; limit 150 MB)');
  });

  test('polls: one at launch, one a minute, one per opening, and one spare', () => {
    assert.equal(appPollLimit(293, 5), 11);
    assert.equal(appPollLimit(59, 0), 2);
    assert.equal(status(judgeAppFootprint(appRun({ polls: { made: 11, failed: 0 } })), 'app-polls'), 'ok');
    assert.equal(status(judgeAppFootprint(appRun({ polls: { made: 12, failed: 0 } })), 'app-polls'), 'fail');
    // 0.24.1 added a poll timer with each opening: about 27 polls in five minutes.
    const leaky = judgeAppFootprint(appRun({ polls: { made: 27, failed: 0 } }));
    assert.equal(status(leaky, 'app-polls'), 'fail');
    assert.match(leaky[2]!.detail, /27 polls in 5 min with the panel opened 5 times \(at most 11\)/);
  });

  test('the panel must really have opened, and every poll been answered', () => {
    const shy = judgeAppFootprint(appRun({ panel: { asked: 5, opened: 3 } }));
    assert.equal(status(shy, 'app-polls'), 'fail');
    assert.equal(shy[2]!.detail, 'the panel opened 3 of the 5 times asked');
    assert.match(judgeAppFootprint(appRun({ polls: { made: 9, failed: 2 } }))[2]!.detail, /2 of 9 polls went unanswered/);
    assert.equal(judgeAppFootprint(appRun({ polls: { made: 0, failed: 0 } }))[2]!.detail, 'no poll was made');
  });

  test("a run that didn't finish fails all three, and says why", () => {
    const c = judgeAppFootprint(appProblem("the app's copy quit after 4 s"));
    assert.ok(c.every((x) => x.status === 'fail'));
    assert.equal(c[2]!.detail, "the app's copy quit after 4 s");
    assert.equal(footprintPassed([...judgeFootprint(run()), ...c]), false);
  });

  test("the drill's log: the openings the app's store counted, or why none", () => {
    assert.deepEqual(parseDrillLog('open 1 counted 1\nclosed 1\nopen 2 counted 2\nclosed 2\n'), { opened: 2, problem: null });
    assert.deepEqual(parseDrillLog(''), { opened: 0, problem: null });
    assert.equal(parseDrillLog('no status item\n').problem, "the app's copy found no menu-bar item to click");
  });

  test("the drill's times match the app's, and the idle stretch starts ten seconds after the last closing", () => {
    const swift = readFileSync(join(repoRoot, 'scripts/menubar-native/Sources/Tokentrail.swift'), 'utf8');
    const num = (name: string) => Number(swift.match(new RegExp(`static let ${name}: TimeInterval = (\\d+)`))?.[1]);
    assert.deepEqual([num('firstAt'), num('every'), num('openFor')], [APP_DRILL.firstAtS, APP_DRILL.everyS, APP_DRILL.openForS]);
    assert.equal(appIdleMarkMs(), 123_000);
  });
});

describe("the app's copy", () => {
  test('gets its own bundle id and a new signature; the original is untouched', { skip: platform() !== 'darwin' }, () => {
    const dir = mkdtempSync(join(tmpdir(), 'tt-app-copy-'));
    const src = join(dir, 'src', 'Tokentrail.app');
    mkdirSync(join(src, 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(join(src, 'Contents', 'Info.plist'), '<?xml version="1.0" encoding="UTF-8"?>\n'
      + '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n'
      + '<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.example.tt</string>'
      + '<key>CFBundleExecutable</key><string>Tokentrail</string></dict></plist>\n');
    writeFileSync(join(src, 'Contents', 'MacOS', 'Tokentrail'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const out = join(dir, 'out');
    mkdirSync(out);
    const { app, bundleId } = isolateApp(src, out);
    const idOf = (a: string) => spawnSync('plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', join(a, 'Contents', 'Info.plist')], { encoding: 'utf8' }).stdout.trim();
    assert.equal(bundleId, 'com.example.tt.footprint');
    assert.equal(idOf(app), 'com.example.tt.footprint');
    assert.equal(idOf(src), 'com.example.tt');
    const verify = spawnSync('codesign', ['--verify', app], { encoding: 'utf8' });
    assert.equal(verify.status, 0, verify.stderr);
  });

  test("only a copy's preferences are ever deleted", () => {
    const calls: string[][] = [];
    const tool = (cmd: string, args: string[]) => {
      calls.push([cmd, ...args]);
      return { status: 0, stdout: '', stderr: '' };
    };
    assert.throws(() => forgetAppCopy('com.benjaminloschen.tokentrail.menubar', tool), /Not a footprint copy/);
    assert.equal(calls.length, 0);
    forgetAppCopy('com.benjaminloschen.tokentrail.menubar.footprint', tool);
    assert.deepEqual(calls, [['defaults', 'delete', 'com.benjaminloschen.tokentrail.menubar.footprint']]);
  });

  test('the proxy passes Today through with its owner, and counts it, failures included', async () => {
    const upstream = createHttpServer((req, res) => {
      if (req.url === '/api/today') res.writeHead(200, { 'content-type': 'application/json', 'x-tokentrail-uid': '501' }).end('{"todayUsd":1}');
      else if (req.url === '/api/today?fail=1') res.writeHead(500).end();
      else res.writeHead(200).end('other');
    });
    await new Promise<void>((ok) => upstream.listen(0, '127.0.0.1', () => ok()));
    const proxy = await countingProxy((upstream.address() as { port: number }).port);
    try {
      const at = (p: string) => fetch(`http://127.0.0.1:${proxy.port}${p}`);
      const ok = await at('/api/today');
      assert.equal(ok.status, 200);
      assert.equal(ok.headers.get('x-tokentrail-uid'), '501');
      assert.equal(await ok.text(), '{"todayUsd":1}');
      assert.equal((await at('/api/today?fail=1')).status, 500);
      assert.equal((await (await at('/elsewhere')).text()), 'other');
      await new Promise<void>((done) => { upstream.closeAllConnections(); upstream.close(() => done()); });
      assert.equal((await at('/api/today')).status, 502);
      assert.deepEqual(proxy.polls, { made: 3, failed: 2 });
    } finally {
      await proxy.close();
      upstream.close();
    }
  });
});

describe('the command, with --app', () => {
  const capture = async (opts: Parameters<typeof runFootprintCommand>[0], app?: Partial<AppFootprintRun>) => {
    const out: string[] = [];
    const err: string[] = [];
    let asked: { app?: string } | null = null;
    const measure = async (o: { app?: string }) => {
      asked = o;
      const runs = [run(), run({ phase: 'active' })];
      const a = appRun(app);
      return {
        version: '0.25.0', minutes: 5, budget: FOOTPRINT_BUDGET, runs, app: a,
        checks: [...runs.flatMap((r) => judgeFootprint(r)), ...judgeAppFootprint(a)], dir: '/nowhere',
      };
    };
    const [log, error] = [console.log, console.error];
    console.log = (s: string) => { out.push(s); };
    console.error = (s: string) => { err.push(s); };
    try {
      await runFootprintCommand(opts, measure as never);
      return { out: out.join('\n'), err: err.join('\n'), code: process.exitCode, asked: asked as { app?: string } | null };
    } finally {
      [console.log, console.error] = [log, error];
      process.exitCode = undefined;
    }
  };
  const anApp = () => {
    const d = mkdtempSync(join(tmpdir(), 'tt-app-arg-'));
    mkdirSync(join(d, 'Tokentrail.app'));
    return join(d, 'Tokentrail.app');
  };

  test("the app's lines are in the report, and an app over budget fails the run", { skip: platform() !== 'darwin' }, async () => {
    const path = anApp();
    const fine = await capture({ app: path });
    assert.equal(fine.code, 0);
    assert.equal(fine.asked?.app, path);
    assert.match(fine.out, /with a copy of the menu-bar app beside the idle daemon/);
    assert.match(fine.out, /✓ App CPU: .*\n.*✓ App memory: .*\n.*✓ App polls: 9 polls in 5 min/);
    const leaky = await capture({ app: path }, { polls: { made: 27, failed: 0 } });
    assert.equal(leaky.code, 1);
    assert.match(leaky.out, /✗ App polls: 27 polls/);
  });

  test("refuses what it can't measure: no app there, or too short a run", { skip: platform() !== 'darwin' }, async () => {
    const missing = await capture({ app: '/nowhere/Tokentrail.app' });
    assert.equal(missing.code, 2);
    assert.match(missing.err, /no app at \/nowhere\/Tokentrail\.app/);
    assert.equal(missing.asked, null, 'nothing was measured');
    const short = await capture({ app: anApp(), minutes: '2' });
    assert.equal(short.code, 2);
    assert.match(short.err, /--app needs --minutes 3 or more/);
    assert.equal(short.asked, null);
  });

  test('without --app it measures the daemons alone', async () => {
    const plain = await capture({});
    assert.equal(plain.asked?.app, undefined);
  });

  test('the release gate measures the app the formula builds', () => {
    const wf = readFileSync(join(repoRoot, '.github/workflows/release.yml'), 'utf8');
    assert.match(wf, /footprint --minutes 5 --app scripts\/menubar-native\/dist\/Tokentrail\.app/);
  });
});
