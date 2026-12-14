import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type DatabaseType from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { seedDemoLedger, writeDemoTranscripts } from '../src/demo/ledger.js';
import {
  STATUSLINE_BUDGET_MS,
  checkApp,
  compareLedgers,
  judgeDashboard,
  judgeRollup,
  judgeStatusline,
  smokeLines,
  smokePassed,
} from '../src/commands/smoke.js';

// `tokentrail smoke` is the release gate: the release workflow runs it on a
// clean Mac, and the tap hears of a tag only when it passes. These tests
// cover each check on its own, then run the real command twice under the
// offline detector, beside a "real" ledger, settings and transcripts it must
// never touch.

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const entry = join(repoRoot, 'src', 'index.ts');
const tsx = import.meta.resolve('tsx');
const detector = pathToFileURL(join(repoRoot, 'tests', 'fixtures', 'offline-detector.mjs')).href;
const SYSTEM_COMMANDS = '(^|/)(launchctl|pkill|open|osascript|defaults|brew)$';
const Database = createRequire(import.meta.url)('better-sqlite3') as typeof DatabaseType;
const VERSION = (JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as { version: string }).version;

const temp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));

/** A menu-bar app bundle whose binary is a script: its self-test exits 0, or fails the way the real one does. */
function fakeApp(version: string, selftest: 'pass' | 'fail' = 'pass'): string {
  const app = join(temp('tt-smoke-app-'), 'Tokentrail.app');
  mkdirSync(join(app, 'Contents', 'MacOS'), { recursive: true });
  writeFileSync(
    join(app, 'Contents', 'Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>\n` +
      `<key>CFBundleShortVersionString</key><string>${version}</string>\n</dict></plist>\n`
  );
  const bin = join(app, 'Contents', 'MacOS', 'Tokentrail');
  writeFileSync(
    bin,
    `#!/bin/sh\n[ "$1" = "--selftest-notifications" ] || exit 3\n` +
      (selftest === 'pass'
        ? `echo "selftest-notifications OK" >&2\nexit 0\n`
        : `echo "FAIL: stale after a quarter hour" >&2\nexit 1\n`)
  );
  chmodSync(bin, 0o755);
  return app;
}

describe('smoke: each check', () => {
  const t = { calls: 7460, usd: 801.173332, sessions: 45 };

  test('the ledger must give back exactly what the transcripts were written from', () => {
    const ok = compareLedgers(t, { ...t }, 53);
    assert.equal(ok.status, 'ok');
    assert.equal(ok.detail, '53 transcripts read into an empty ledger: 7,460 calls in 45 sessions, ~$801.17, as written.');
    assert.equal(compareLedgers(t, { ...t, calls: 7459 }, 53).status, 'fail', 'a call lost');
    assert.equal(compareLedgers(t, { ...t, sessions: 44 }, 53).status, 'fail', 'a session lost');
    assert.equal(compareLedgers(t, { ...t, usd: 801.17 }, 53).status, 'fail', 'a fraction of a cent is a pricing change');
    assert.match(compareLedgers(t, { ...t, calls: 7459 }, 53).detail, /gave 7,459 calls in 45 sessions, ~\$801\.17; they were written from 7,460 calls/);
    const none = { calls: 0, usd: 0, sessions: 0 };
    assert.equal(compareLedgers(none, none, 0).status, 'fail', 'nothing written, nothing proven');
  });

  test('the rollup must leave rows for the pages', () => {
    assert.deepEqual(judgeRollup(35, 12.4), { id: 'rollup', status: 'ok', detail: '35 feature-day rows.', ms: 12 });
    assert.equal(judgeRollup(0, 3).status, 'fail');
  });

  test('the dashboard must answer from this ledger', () => {
    const at = '2026-12-11T10:00:00.000Z';
    const good = { today: 200, body: { todayUsd: 32.04, lastEventAt: at }, page: 200, html: '<!doctype html><html>…' };
    assert.equal(judgeDashboard(good, at, 40).status, 'ok');
    assert.match(judgeDashboard({ ...good, today: 500, body: null }, at, 40).detail, /\/api\/today answered 500/);
    assert.equal(judgeDashboard({ ...good, body: { lastEventAt: at } }, at, 40).status, 'fail', 'no figure');
    assert.match(
      judgeDashboard({ ...good, body: { todayUsd: 1, lastEventAt: '2026-01-01T00:00:00.000Z' } }, at, 40).detail,
      /last call is 2026-01-01.*the ledger's is 2026-12-11/,
      'an answer from some other ledger'
    );
    assert.match(judgeDashboard({ ...good, page: 500, html: '' }, at, 40).detail, /Today page answered 500/);
    assert.equal(judgeDashboard({ ...good, html: 'Internal error' }, at, 40).status, 'fail', 'a 200 that is not a page');
  });

  test('the statusline must exit 0 with figures, inside its budget', () => {
    const run = { code: 0, out: 'code/atlas · session ~$13.19 · today ~$32.04\n', err: '', ms: 148.4 };
    assert.deepEqual(judgeStatusline(run, STATUSLINE_BUDGET_MS), {
      id: 'statusline', status: 'ok', detail: '"code/atlas · session ~$13.19 · today ~$32.04" in 148 ms (limit 1,000 ms).', ms: 148,
    });
    assert.match(judgeStatusline({ ...run, ms: 1001 }, 1000).detail, /took 1,001 ms; the limit is 1,000 ms/);
    assert.equal(judgeStatusline({ ...run, ms: 1000 }, 1000).status, 'ok', 'the limit itself is inside it');
    assert.match(judgeStatusline({ ...run, out: '—\n' }, 1000).detail, /Printed no figures: "—"/);
    assert.match(judgeStatusline({ ...run, code: 1, err: 'Error: Cannot find module\n  at x' }, 1000).detail, /^Exited 1: Error: Cannot find module$/);
  });

  test('the menu-bar app must be this version, and pass its own self-test', () => {
    const good = fakeApp(VERSION);
    assert.deepEqual(checkApp({ app: good, explicit: true, version: VERSION }), {
      id: 'app', status: 'ok', detail: `Built at ${VERSION}; its self-test passed.`, ms: null,
    });
    assert.match(checkApp({ app: fakeApp('0.0.1'), explicit: true, version: VERSION }).detail, new RegExp(`^Built at 0\\.0\\.1; this install is ${VERSION.replace(/\./g, '\\.')}\\.$`));
    const failing = checkApp({ app: fakeApp(VERSION, 'fail'), explicit: true, version: VERSION });
    assert.equal(failing.status, 'fail');
    assert.match(failing.detail, /self-test failed: FAIL: stale after a quarter hour/);
    const noPlist = fakeApp(VERSION);
    rmSync(join(noPlist, 'Contents', 'Info.plist'));
    assert.match(checkApp({ app: noPlist, explicit: true, version: VERSION }).detail, /has no version/);
  });

  test("an app that isn't there: a skip when it's the install's own, a failure when named", () => {
    const gone = join(temp('tt-smoke-none-'), 'Tokentrail.app');
    assert.equal(checkApp({ app: gone, explicit: false, version: VERSION }).status, 'skip', 'no Swift toolchain at install');
    assert.equal(checkApp({ app: gone, explicit: true, version: VERSION }).status, 'fail', 'the release gate names the app it built');
  });

  test('a skip is not a failure; a failure, or no checks at all, is', () => {
    const s = (status: 'ok' | 'fail' | 'skip') => ({ id: 'app' as const, status, detail: '', ms: null });
    assert.equal(smokePassed([s('ok'), s('skip')]), true, 'no Swift toolchain at install is still a working install');
    assert.equal(smokePassed([s('ok'), s('fail')]), false);
    assert.equal(smokePassed([]), false);
  });

  test('the report: a line per check, and what failed', () => {
    const lines = smokeLines({
      version: '0.25.0', ok: false, dir: '/t/x',
      steps: [
        { id: 'ledger', status: 'ok', detail: 'fine.', ms: 1 },
        { id: 'app', status: 'fail', detail: 'Built at 0.24.1; this install is 0.25.0.', ms: null },
        { id: 'statusline', status: 'skip', detail: 'n/a', ms: null },
      ],
    }, false);
    assert.deepEqual(lines, [
      'Smoke test, tokentrail 0.25.0, on made-up data in a temporary folder',
      '  ✓ Ledger: fine.',
      '  ✗ Menu-bar app: Built at 0.24.1; this install is 0.25.0.',
      '  - Statusline: n/a',
      '1 failed.',
    ]);
  });
});

// ── The real command ─────────────────────────────────────────────────────

type World = { root: string; live: string; home: string; tmp: string; log: string; env: NodeJS.ProcessEnv };

/**
 * A Mac with a ledger, settings and transcripts of its own, none of which the
 * smoke may touch. The files the smoke must not even read (its config, the
 * Stop hook's log at $TRACKER_LOG_DIR or under the home folder) are FIFOs:
 * opening one blocks until a writer comes, so a read hangs the run.
 */
function world(o: { hookLogDir: 'env' | 'home' }): World {
  const root = temp('tt-smoke-world-');
  const live = join(root, 'live');
  const home = join(root, 'home');
  const tmp = join(root, 'tmp');
  const logs = join(root, 'logs');
  for (const d of [join(live, 'settings'), join(home, '.claude'), join(home, '.claude-cost-tracker'), tmp, logs]) mkdirSync(d, { recursive: true });
  const db = new Database(join(live, 'tracker.db'));
  runMigrations(db);
  db.close();
  writeFileSync(join(live, 'settings', 'settings.json'), '{}\n');
  execFileSync('mkfifo', [join(root, 'config.json')]);
  execFileSync('mkfifo', [join(home, '.claude-cost-tracker', 'session-hooks.jsonl')]);
  execFileSync('mkfifo', [join(logs, 'session-hooks.jsonl')]);
  // Real-looking transcripts, but fewer than the smoke writes: reading them
  // instead of its own would change every count.
  const seed = new Database(':memory:');
  runMigrations(seed);
  seedDemoLedger(seed);
  writeDemoTranscripts(seed, join(live, 'claude'));
  seed.close();
  const projects = join(live, 'claude', 'projects');
  for (const p of readdirSync(projects).slice(1)) rmSync(join(projects, p), { recursive: true, force: true });

  const log = join(root, 'detector.jsonl');
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(TOKENTRAIL_|TRACKER_|CLAUDE_CONFIG_DIR|OPENROUTER_|OLLAMA_|NOTION_|GITHUB_|NODE_OPTIONS|XDG_)/.test(k)) delete env[k];
  }
  Object.assign(env, {
    HOME: home,
    TMPDIR: tmp,
    TRACKER_DB_PATH: join(live, 'tracker.db'),
    TOKENTRAIL_SETTINGS_DIR: join(live, 'settings'),
    TOKENTRAIL_CONFIG: join(root, 'config.json'),
    CLAUDE_CONFIG_DIR: join(live, 'claude'),
    ...(o.hookLogDir === 'env' ? { TRACKER_LOG_DIR: logs } : {}),
    GITHUB_TOKEN: 'ghp_test_not_real',
    NOTION_TOKEN: 'ntn_test_not_real',
    NODE_OPTIONS: `--import ${detector}`,
    TT_DETECTOR_LOG: log,
    TT_DETECTOR_EXEC: SYSTEM_COMMANDS,
  });
  return { root, live, home, tmp, log, env };
}

/** Every path under dir with its bytes and mtime. */
function snapshot(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const st = lstatSync(p);
      if (st.isFIFO()) out.set(relative(dir, p), 'fifo');
      else if (st.isDirectory()) {
        out.set(relative(dir, p) + '/', 'dir');
        walk(p);
      } else out.set(relative(dir, p), `${readFileSync(p).toString('base64')}@${statSync(p).mtimeMs}`);
    }
  };
  walk(dir);
  return out;
}

function changed(before: Map<string, string>, after: Map<string, string>): string[] {
  return [...new Set([...before.keys(), ...after.keys()])].filter((k) => before.get(k) !== after.get(k)).sort();
}

function smoke(w: World, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, ['--import', tsx, entry, 'smoke', ...args], { cwd: w.root, env: w.env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (b: Buffer) => { stdout += b.toString(); });
    child.stderr.on('data', (b: Buffer) => { stderr += b.toString(); });
    // A run that opened one of the FIFOs waits here forever.
    const timer = setTimeout(() => { child.kill('SIGKILL'); fail(new Error(`smoke hung (did it read a real file?): ${stderr}`)); }, 60_000);
    child.on('close', (code) => { clearTimeout(timer); done({ code, stdout, stderr }); });
  });
}

type SmokeJson = { schema: string; version: string; ok: boolean; steps: Array<{ id: string; status: string; detail: string }> };

describe('tokentrail smoke, run for real', () => {
  test('passes on made-up data, offline, and leaves the Mac it ran on as it was', async () => {
    const w = world({ hookLogDir: 'env' });
    const live = snapshot(w.live);
    const home = snapshot(w.home);
    const r = await smoke(w, ['--json', '--app', fakeApp(VERSION), '--statusline-budget', '30000']);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    const out = JSON.parse(r.stdout) as SmokeJson;
    assert.equal(out.schema, 'tokentrail.smoke.v1');
    assert.equal(out.version, VERSION);
    assert.equal(out.ok, true);
    assert.deepEqual(out.steps.map((s) => `${s.id}:${s.status}`), ['ledger:ok', 'rollup:ok', 'dashboard:ok', 'statusline:ok', 'app:ok']);
    assert.match(out.steps[0]!.detail, /^\d+ transcripts read into an empty ledger: [\d,]+ calls in \d+ sessions, ~\$[\d,.]+, as written\.$/);
    assert.match(out.steps[3]!.detail, /today ~\$/);

    const seen = existsSync(w.log) ? readFileSync(w.log, 'utf8').trim().split('\n').filter(Boolean) : [];
    assert.deepEqual(seen, [], 'no network, Keychain or system command, in the smoke or the statusline it starts');
    assert.deepEqual(changed(live, snapshot(w.live)), [], 'the ledger, settings and transcripts it found are untouched');
    assert.deepEqual(changed(home, snapshot(w.home)), [], 'nothing written to the home folder');
    assert.deepEqual(readdirSync(w.tmp).filter((n) => n.startsWith('tokentrail-smoke-')), [], 'its temporary folder is gone');
  });

  test('--record keeps the answer in the real ledger for trail health, and adds nothing else', async () => {
    const w = world({ hookLogDir: 'env' });
    const r = await smoke(w, ['--record', '--app', fakeApp(VERSION), '--statusline-budget', '30000']);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /Every check passed\.\nRecorded for trail health\.\n$/);
    const db = new Database(join(w.live, 'tracker.db'), { readonly: true });
    const meta = Object.fromEntries((db.prepare(`SELECT key, value FROM app_meta`).all() as Array<{ key: string; value: string }>).map((m) => [m.key, m.value]));
    const calls = (db.prepare(`SELECT COUNT(*) AS n FROM usage_events`).get() as { n: number }).n;
    db.close();
    const kept = JSON.parse(meta.upgrade_smoke!) as { version: string; ok: boolean; failed: unknown[] };
    assert.deepEqual([kept.version, kept.ok, kept.failed], [VERSION, true, []]);
    assert.equal(calls, 0, 'none of the made-up calls reach it');
  });

  test('a failing check exits 1 and says which', async () => {
    // No $TRACKER_LOG_DIR this time: the hook log under the home folder is the real one.
    const w = world({ hookLogDir: 'home' });
    const r = await smoke(w, ['--app', fakeApp(VERSION, 'fail'), '--statusline-budget', '30000']);
    assert.equal(r.code, 1, r.stderr + r.stdout);
    assert.match(r.stdout, /  ✗ Menu-bar app: Built at [\d.]+, but its self-test failed: FAIL: stale after a quarter hour\n1 failed\.\n$/);
    assert.match(r.stdout, /  ✓ Ledger: /);
  });
});

describe('the release workflow', () => {
  const wf = readFileSync(join(repoRoot, '.github', 'workflows', 'release.yml'), 'utf8');
  // No YAML parser here: read the two jobs as the blocks under `jobs:`.
  const job = (name: string) => {
    const m = new RegExp(`\\n  ${name}:\\n([\\s\\S]*?)(?=\\n  [a-z-]+:\\n|$)`).exec(wf);
    assert.ok(m, `job ${name}`);
    return m[1]!;
  };

  test('the tap hears of a tag only after the gate passes, and never from a manual run', () => {
    const notify = job('notify-tap');
    assert.match(notify, /^    needs: gate$/m);
    assert.match(notify, /^    if: startsWith\(github\.ref, 'refs\/tags\/v'\)$/m);
    assert.match(notify, /homebrew-tokentrail\/dispatches/);
    assert.doesNotMatch(job('gate'), /dispatches/);
  });

  test('a pre-release tag passes the gate but never reaches the tap', () => {
    // The tap has one formula, which every install follows, so a tag like
    // v0.27.0-beta.1 must not bump it. Run the notify step's own shell, with
    // a gh that records what it was asked.
    const notify = job('notify-tap');
    const m = /\n        run: \|\n((?: {10}.*\n?)+)/.exec(notify);
    assert.ok(m, "the notify step's script");
    const script = m[1]!.replace(/^ {10}/gm, '');
    const dir = mkdtempSync(join(tmpdir(), 'tt-notify-'));
    const log = join(dir, 'gh.log');
    writeFileSync(join(dir, 'gh'), `#!/bin/sh\necho "$@" >> "${log}"\n`, { mode: 0o755 });
    const notified = (tag: string) => {
      rmSync(log, { force: true });
      const out = execFileSync('bash', ['-e', '-c', script], {
        env: { PATH: `${dir}:/usr/bin:/bin`, GH_TOKEN: 'x', GITHUB_REF_NAME: tag },
        encoding: 'utf8',
      });
      return { out, gh: existsSync(log) ? readFileSync(log, 'utf8') : '' };
    };
    assert.match(notified('v0.27.0').gh, /client_payload\[version\]=0\.27\.0 /);
    for (const tag of ['v0.27.0-beta.1', 'v0.27.0-rc.2', 'v1.0.0-alpha']) {
      const r = notified(tag);
      assert.equal(r.gh, '', `${tag} reached the tap`);
      assert.match(r.out, /pre-release/i, tag);
    }
  });

  test("the gate runs the tests, the formula's install steps and the smoke, on a Mac", () => {
    const gate = job('gate');
    assert.match(gate, /^    runs-on: macos-/m);
    const runs = [...gate.matchAll(/^        run: (.+)$/gm)].map((m) => m[1]);
    for (const step of [
      'npm install --no-audit --no-fund --include=dev',
      'npm run typecheck',
      'npm run build',
      'npm test',
      'bash scripts/menubar-native/build.sh',
      'node dist/src/index.js smoke --app scripts/menubar-native/dist/Tokentrail.app',
    ]) assert.ok(runs.includes(step), `gate runs: ${step}`);
    assert.ok(runs.indexOf('bash scripts/menubar-native/build.sh') < runs.findIndex((r) => r?.includes(' smoke ')), 'the app is built before the smoke checks it');
    assert.ok(runs.includes('node dist/src/index.js footprint --minutes 5 --app scripts/menubar-native/dist/Tokentrail.app'), 'gate runs the footprint, the built app included');
    assert.ok(runs.findIndex((r) => r?.includes(' smoke ')) < runs.findIndex((r) => r?.includes(' footprint ')), 'after the smoke, which is quicker to fail');
    assert.match(gate, /tag \$GITHUB_REF_NAME but package\.json says/);
  });
});
