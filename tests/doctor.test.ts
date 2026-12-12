import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type DatabaseType from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { recordSmoke } from '../src/lib/upgrade-check.js';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FORMULA,
  brewPrefixOf,
  trustFromJson,
  checkBrewTrust,
  renderDoctor,
  doctorExitCode,
  type BrewRun,
} from '../src/commands/doctor.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const Database = createRequire(import.meta.url)('better-sqlite3') as typeof DatabaseType;
const CELLAR_ENTRY = '/opt/homebrew/Cellar/tokentrail/0.23.0/libexec/dist/src/index.js';
const trustJson = (o: Partial<Record<'taps' | 'formulae' | 'casks' | 'commands', string[]>>) =>
  JSON.stringify({ taps: [], formulae: [], casks: [], commands: [], ...o });
const runner = (r: Partial<ReturnType<BrewRun>>): BrewRun => () => ({ status: 0, stdout: '', stderr: '', ...r });

describe('brewPrefixOf', () => {
  test('a Cellar install names its prefix', () => {
    assert.equal(brewPrefixOf(CELLAR_ENTRY), '/opt/homebrew');
    assert.equal(
      brewPrefixOf('/Users/x/brew/Cellar/tokentrail/0.23.0/libexec/dist/src/index.js'),
      '/Users/x/brew'
    );
  });
  test('a source checkout is not a Homebrew install', () => {
    assert.equal(brewPrefixOf('/Users/x/Projects/tokentrail/dist/src/index.js'), null);
    assert.equal(brewPrefixOf('/Users/x/Projects/tokentrail/src/index.ts'), null);
    // Another formula's Cellar doesn't count.
    assert.equal(brewPrefixOf('/opt/homebrew/Cellar/node@20/20.20.2/bin/node'), null);
  });
});

describe('trustFromJson', () => {
  test('the formula itself', () => {
    assert.deepEqual(trustFromJson(trustJson({ formulae: [FORMULA] })), { kind: 'trusted', by: 'formula' });
  });
  test('the whole tap, by name or by remote', () => {
    assert.deepEqual(trustFromJson(trustJson({ taps: ['loschenbd/tokentrail'] })), { kind: 'trusted', by: 'tap' });
    assert.deepEqual(
      trustFromJson(trustJson({ taps: ['https://github.com/loschenbd/homebrew-tokentrail.git'] })),
      { kind: 'trusted', by: 'tap' }
    );
    assert.deepEqual(
      trustFromJson(trustJson({ formulae: ['https://github.com/loschenbd/homebrew-tokentrail/tokentrail'] })),
      { kind: 'trusted', by: 'formula' }
    );
  });
  test('names are case-insensitive', () => {
    assert.deepEqual(trustFromJson(trustJson({ formulae: ['Loschenbd/Tokentrail/Tokentrail'] })), { kind: 'trusted', by: 'formula' });
  });
  test("other taps' entries don't count", () => {
    assert.deepEqual(
      trustFromJson(trustJson({ taps: ['rjyo/moshi'], formulae: ['openclaw/tap/gogcli', 'someone/tokentrail/tokentrail'] })),
      { kind: 'untrusted' }
    );
    assert.deepEqual(trustFromJson(trustJson({})), { kind: 'untrusted' });
  });
  test('output it can\'t read is unknown, not untrusted', () => {
    assert.equal(trustFromJson('not json').kind, 'unknown');
    assert.equal(trustFromJson('{"taps": "oops"}').kind, 'unknown');
  });
});

describe('checkBrewTrust', () => {
  test('a source checkout skips the check without running brew', () => {
    let ran = false;
    const r = checkBrewTrust({ entry: '/Users/x/Projects/tokentrail/dist/src/index.js', run: () => { ran = true; return { status: 0, stdout: '', stderr: '' }; } });
    assert.equal(r.kind, 'not-brew');
    assert.equal(ran, false);
  });
  test("asks the brew that installed it, not whichever is on PATH, and doesn't auto-update", () => {
    let seen = null as { cmd: string; args: string[]; env: NodeJS.ProcessEnv } | null;
    checkBrewTrust({
      entry: '/Users/x/brew/Cellar/tokentrail/0.23.0/libexec/dist/src/index.js',
      run: (cmd, args, env) => { seen = { cmd, args, env }; return { status: 0, stdout: trustJson({ formulae: [FORMULA] }), stderr: '' }; },
    });
    assert.ok(seen);
    assert.equal(seen!.cmd, '/Users/x/brew/bin/brew');
    assert.deepEqual(seen!.args, ['trust', '--json=v1']);
    assert.equal(seen!.env.HOMEBREW_NO_AUTO_UPDATE, '1');
  });
  test('trusted and untrusted come from the JSON', () => {
    assert.deepEqual(checkBrewTrust({ entry: CELLAR_ENTRY, run: runner({ stdout: trustJson({ formulae: [FORMULA] }) }) }), { kind: 'trusted', by: 'formula' });
    assert.deepEqual(checkBrewTrust({ entry: CELLAR_ENTRY, run: runner({ stdout: trustJson({}) }) }), { kind: 'untrusted' });
  });
  test('a Homebrew from before tap trust has no `brew trust`', () => {
    const r = checkBrewTrust({ entry: CELLAR_ENTRY, run: runner({ status: 1, stderr: 'Error: Unknown command: brew trust' }) });
    assert.equal(r.kind, 'no-trust-support');
  });
  test('any other failure is unknown, with the reason', () => {
    const r = checkBrewTrust({ entry: CELLAR_ENTRY, run: runner({ status: 1, stderr: 'Error: something broke' }) });
    assert.equal(r.kind, 'unknown');
    assert.match(r.kind === 'unknown' ? r.reason : '', /something broke/);
    const thrown = checkBrewTrust({ entry: CELLAR_ENTRY, run: () => { throw new Error('spawn ENOENT'); } });
    assert.equal(thrown.kind, 'unknown');
  });
});

describe('renderDoctor', () => {
  const fix = `brew trust --formula ${FORMULA}`;
  test('untrusted: says upgrades are skipped silently, and gives the fix', () => {
    const out = renderDoctor({ version: '0.23.0', brew: { kind: 'untrusted' } });
    assert.match(out, /skips/);
    assert.ok(out.includes(fix), out);
    assert.equal(doctorExitCode({ kind: 'untrusted' }), 1);
  });
  test('trusted: no fix to run', () => {
    for (const brew of [{ kind: 'trusted', by: 'formula' }, { kind: 'trusted', by: 'tap' }] as const) {
      const out = renderDoctor({ version: '0.23.0', brew });
      assert.ok(!out.includes(fix), out);
      assert.match(out, /brew upgrade/);
      assert.equal(doctorExitCode(brew), 0);
    }
  });
  test('not a Homebrew install, an old Homebrew, or unknown: no fix, exit 0', () => {
    for (const brew of [{ kind: 'not-brew' }, { kind: 'no-trust-support' }, { kind: 'unknown', reason: 'x' }] as const) {
      assert.ok(!renderDoctor({ version: '0.23.0', brew }).includes(fix));
      assert.equal(doctorExitCode(brew), 0);
    }
  });
});

describe('tokentrail doctor (CLI)', () => {
  // Its own settings folder and ledger: doctor reads the status file there,
  // and the ledger when the file is missing, never this machine's.
  const isolated = () => {
    const dir = mkdtempSync(join(tmpdir(), 'tt-doctor-'));
    return { ...process.env, TOKENTRAIL_SETTINGS_DIR: join(dir, 'settings'), TRACKER_DB_PATH: join(dir, 'tracker.db') };
  };

  test('from a source checkout: --json says it is not a Homebrew install, exit 0', () => {
    const r = spawnSync(process.execPath, ['--import', 'tsx', join(repoRoot, 'src', 'index.ts'), 'doctor', '--json'], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 60_000,
      env: isolated(),
    });
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.schema, 'tokentrail.doctor.v1');
    const check = j.checks.find((c: { id: string }) => c.id === 'brew-trust');
    assert.equal(check.status, 'skip');
    assert.equal(check.result.kind, 'not-brew');
  });

  test('the last upgrade: its check in --json, its section in text, a warning that exits 0', () => {
    const env = isolated();
    const version = (JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as { version: string }).version;
    const db = new Database(env.TRACKER_DB_PATH!);
    runMigrations(db);
    recordSmoke(db, { version, ok: false, at: '2026-12-11T10:01:00.000Z', failed: [{ id: 'app', label: 'Menu-bar app', detail: 'Built at 0.0.1.' }] });
    db.close();
    const run = (args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', join(repoRoot, 'src', 'index.ts'), 'doctor', ...args], {
      cwd: repoRoot, encoding: 'utf8', timeout: 60_000, env,
    });
    const j = run(['--json']);
    assert.equal(j.status, 0, j.stderr);
    const checks = JSON.parse(j.stdout).checks as Array<{ id: string; status: string; result: { smoke?: { ok: boolean }; issues?: Array<{ id: string }> } }>;
    const upgrade = checks.find((c) => c.id === 'upgrade')!;
    assert.equal(upgrade.status, 'warn');
    assert.equal(upgrade.result.smoke?.ok, false);
    assert.deepEqual(checks.find((c) => c.id === 'trail-health')!.result.issues!.map((i) => i.id), ['upgrade-check-failed'], 'from the ledger, with no status file');
    const text = run([]);
    assert.match(text.stdout, /\nLast upgrade\n  - No backup yet[^\n]*\n  ! Smoke test failed for [\d.]+: Menu-bar app: Built at 0\.0\.1\.\n/);
  });

  test('--json reports trail health from the status file, and a stall exits 1', () => {
    const env = isolated();
    const status = {
      schema: 'tokentrail.status.v1', writtenAt: new Date().toISOString(), pid: 1, version: null,
      state: 'stalled', label: 'Capture stalled', detail: 'Reading transcripts has failed 2 times in a row.',
      issues: [{ id: 'capture-stalled', state: 'stalled', level: 'bad', label: 'Capture stalled', detail: 'Reading transcripts has failed 2 times in a row.' }],
    };
    mkdirSync(env.TOKENTRAIL_SETTINGS_DIR, { recursive: true });
    writeFileSync(join(env.TOKENTRAIL_SETTINGS_DIR, 'status.json'), JSON.stringify(status));
    const r = spawnSync(process.execPath, ['--import', 'tsx', join(repoRoot, 'src', 'index.ts'), 'doctor', '--json'], {
      cwd: repoRoot, encoding: 'utf8', timeout: 60_000, env,
    });
    assert.equal(r.status, 1, r.stderr);
    const health = JSON.parse(r.stdout).checks.find((c: { id: string }) => c.id === 'trail-health');
    assert.equal(health.status, 'fail');
    assert.equal(health.result.state, 'stalled');
    assert.equal(health.result.stale, false);
    assert.equal(health.result.issues[0].id, 'capture-stalled');
  });

  test("the daemon's footprint, from its status file: a check in --json, a section in text", () => {
    const env = isolated();
    mkdirSync(env.TOKENTRAIL_SETTINGS_DIR, { recursive: true });
    const write = (footprint: unknown) => writeFileSync(join(env.TOKENTRAIL_SETTINGS_DIR, 'status.json'), JSON.stringify({
      schema: 'tokentrail.status.v1', writtenAt: new Date().toISOString(), pid: 1, version: null,
      state: 'ok', label: 'Up to date', detail: null, issues: [], footprint,
    }));
    const run = (args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', join(repoRoot, 'src', 'index.ts'), 'doctor', ...args], {
      cwd: repoRoot, encoding: 'utf8', timeout: 60_000, env,
    });
    write({ rssMb: 66, cpuPct: 0.12, windowMin: 10 });
    const j = run(['--json']);
    assert.equal(j.status, 0, j.stderr);
    const fp = JSON.parse(j.stdout).checks.find((c: { id: string }) => c.id === 'footprint');
    assert.deepEqual(fp, { id: 'footprint', status: 'ok', result: { rssMb: 66, cpuPct: 0.12, windowMin: 10 } });
    assert.match(run([]).stdout, /\nFootprint\n  · The daemon: 66 MB of memory, 0\.12% of a core over the last 10 min/);

    write(null);
    const none = JSON.parse(run(['--json']).stdout).checks.find((c: { id: string }) => c.id === 'footprint');
    assert.deepEqual(none, { id: 'footprint', status: 'skip', result: null }, 'its first minute');
  });
});
