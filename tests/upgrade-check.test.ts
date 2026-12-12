import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type DatabaseType from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { _setDbForTest, closeDb, getDb } from '../src/db/db.js';
import { seedDemoLedger } from '../src/demo/ledger.js';
import {
  BACKUPS_GITIGNORE,
  BACKUPS_KEPT,
  LEDGER_VERSION_KEY,
  backupBeforeUpgrade,
  backupFile,
  ledgerVersion,
  needsBackup,
  pruneBackups,
  readBackupRecord,
  recordLedgerVersion,
} from '../src/lib/ledger-backup.js';
import {
  UPGRADE_SMOKE_BUDGET_MS,
  makeSpawnSmoke,
  parseSmokeRun,
  readSmokeRecord,
  recordSmoke,
  runUpgradeSmoke,
  smokeRecord,
  type SmokeRecord,
  type SmokeSpawn,
} from '../src/lib/upgrade-check.js';
import { scheduleUpgradeSmoke } from '../src/commands/self-update.js';
import { ledgerReadings } from '../src/lib/trail-readings.js';
import { ledgerIssues, trailHealth, type FreshnessReadings, type LedgerReadings } from '../src/dashboard/lib/trail-health.js';
import { checkUpgrade, renderDoctor, upgradeCheckStatus, upgradeLines, type UpgradeCheck } from '../src/commands/doctor.js';
import { packageVersion } from '../src/lib/version.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const Database = createRequire(import.meta.url)('better-sqlite3') as typeof DatabaseType;
const VERSION = packageVersion(repoRoot)!;
const temp = (p: string) => mkdtempSync(join(tmpdir(), p));

/** A ledger on disk that holds the demo's calls, as an older version left it. */
function oldLedger(stamp: string | null): { path: string; calls: number } {
  const path = join(temp('tt-upgrade-'), 'tracker.db');
  const db = new Database(path);
  runMigrations(db);
  seedDemoLedger(db);
  if (stamp) db.prepare(`INSERT INTO app_meta (key, value) VALUES (?, ?)`).run(LEDGER_VERSION_KEY, stamp);
  const calls = (db.prepare(`SELECT COUNT(*) AS n FROM usage_events`).get() as { n: number }).n;
  db.close();
  return { path, calls };
}

/** Open as getDb does: copy if due, migrate, stamp. */
function openAs(path: string, version: string, o: Parameters<typeof backupBeforeUpgrade>[3] = {}) {
  const db = new Database(path);
  const backup = backupBeforeUpgrade(db, path, version, o);
  runMigrations(db);
  recordLedgerVersion(db, version, backup);
  return { db, backup };
}

describe('the ledger is copied before a newer version first opens it', () => {
  test('when: a newer version, a ledger that holds calls', () => {
    assert.equal(needsBackup(null, '0.25.0', true), true, 'a ledger from before the stamp');
    assert.equal(needsBackup('0.24.1', '0.25.0', true), true, 'an upgrade');
    assert.equal(needsBackup('0.9.0', '0.10.0', true), true, 'by number, not as text');
    assert.equal(needsBackup('0.25.0', '0.25.0', true), false, 'the same version');
    assert.equal(needsBackup('0.25.0', '0.24.1', true), false, 'an older version: a dev checkout beside a release');
    assert.equal(needsBackup(null, '0.25.0', false), false, 'nothing in it to keep');
    assert.equal(needsBackup(null, null, true), false, "a version that can't tell");
  });

  test('the copy is the whole ledger as it was, and the ledger is stamped', () => {
    const { path, calls } = oldLedger('0.24.1');
    const { db, backup } = openAs(path, '0.25.0', { now: new Date('2026-12-11T10:00:00Z') });
    const file = backupFile(path, '0.25.0');
    assert.equal(backup?.file, file);
    assert.equal(backup?.from, '0.24.1');
    assert.equal(backup?.version, '0.25.0');
    assert.equal(backup?.at, '2026-12-11T10:00:00.000Z');
    assert.ok(backup && backup.bytes! > 0 && backup.error === undefined);
    const copy = new Database(file, { readonly: true });
    assert.equal((copy.prepare(`SELECT COUNT(*) AS n FROM usage_events`).get() as { n: number }).n, calls);
    assert.equal(ledgerVersion(copy), '0.24.1', 'the copy is the ledger before the stamp');
    copy.close();
    assert.equal(ledgerVersion(db), '0.25.0');
    assert.deepEqual(readBackupRecord(db), backup);
    assert.deepEqual(readdirSync(dirname(file)).sort(), ['.gitignore', 'tracker.before-0.25.0.db'], 'no half-written copy left');
    db.close();
  });

  test('a ledger from before the stamp is copied too', () => {
    const { path } = oldLedger(null);
    const { db, backup } = openAs(path, '0.25.0');
    assert.equal(backup?.from, null);
    assert.ok(existsSync(backupFile(path, '0.25.0')));
    assert.equal(ledgerVersion(db), '0.25.0');
    db.close();
  });

  test('once: the next open of the same version copies nothing, and writes nothing', () => {
    const { path } = oldLedger('0.24.1');
    openAs(path, '0.25.0').db.close();
    const file = backupFile(path, '0.25.0');
    const before = statSync(file).mtimeMs;
    const db = new Database(path);
    assert.equal(backupBeforeUpgrade(db, path, '0.25.0'), null);
    runMigrations(db);
    const changes = (db.prepare(`SELECT total_changes() AS n`).get() as { n: number }).n;
    recordLedgerVersion(db, '0.25.0', null);
    assert.equal((db.prepare(`SELECT total_changes() AS n`).get() as { n: number }).n, changes, 'an ordinary open stays read-only');
    assert.equal(statSync(file).mtimeMs, before);
    db.close();
  });

  test('an older version opening it copies nothing and leaves the stamp', () => {
    const { path } = oldLedger('0.25.0');
    const { db, backup } = openAs(path, '0.24.9');
    assert.equal(backup, null);
    assert.equal(ledgerVersion(db), '0.25.0', 'never stamped lower, so the two never copy it back and forth');
    assert.equal(existsSync(join(dirname(path), 'backups')), false);
    db.close();
  });

  test('each upgrade copies, and only the two newest copies stay', () => {
    const { path } = oldLedger('0.24.1');
    for (const v of ['0.25.0', '0.26.0', '0.27.0']) openAs(path, v).db.close();
    assert.deepEqual(readdirSync(join(dirname(path), 'backups')).sort(), ['.gitignore', 'tracker.before-0.26.0.db', 'tracker.before-0.27.0.db']);
  });

  test('the copies stay out of git wherever the ledger is kept: they hold every call and prompt', () => {
    const { path } = oldLedger('0.24.1');
    const repo = dirname(path);
    assert.equal(spawnSync('git', ['init', '-q'], { cwd: repo }).status, 0);
    openAs(path, '0.25.0').db.close();
    assert.equal(readFileSync(join(repo, 'backups', '.gitignore'), 'utf8'), BACKUPS_GITIGNORE);
    const status = spawnSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: repo, encoding: 'utf8' }).stdout;
    assert.match(status, /tracker\.db/, 'git sees the folder');
    assert.doesNotMatch(status, /backups/, 'but not the copy, nor its .gitignore');
  });

  test('a backups folder from 0.25.0 without a .gitignore gets one at the next upgrade', () => {
    const { path } = oldLedger('0.24.1');
    openAs(path, '0.25.0').db.close();
    const ignore = join(dirname(path), 'backups', '.gitignore');
    rmSync(ignore);
    openAs(path, '0.26.0').db.close();
    assert.equal(readFileSync(ignore, 'utf8'), BACKUPS_GITIGNORE);
  });

  test("a .gitignore that's there already is left as it is, and a folder holding other files gets none", () => {
    const own = oldLedger('0.24.1');
    mkdirSync(join(dirname(own.path), 'backups'));
    writeFileSync(join(dirname(own.path), 'backups', '.gitignore'), 'mine\n');
    openAs(own.path, '0.25.0').db.close();
    assert.equal(readFileSync(join(dirname(own.path), 'backups', '.gitignore'), 'utf8'), 'mine\n');

    const shared = oldLedger('0.24.1');
    mkdirSync(join(dirname(shared.path), 'backups'));
    writeFileSync(join(dirname(shared.path), 'backups', 'photos.zip'), 'x');
    const { db, backup } = openAs(shared.path, '0.25.0');
    db.close();
    assert.ok(backup?.file, 'the copy is still made');
    assert.equal(existsSync(join(dirname(shared.path), 'backups', '.gitignore')), false);
  });

  test('an in-memory ledger is never copied', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    seedDemoLedger(db);
    const cwd = process.cwd();
    const dir = temp('tt-upgrade-cwd-');
    process.chdir(dir);
    try {
      assert.equal(backupBeforeUpgrade(db, ':memory:', '0.25.0'), null);
      assert.deepEqual(readdirSync(dir), [], 'no backups folder in the working directory');
    } finally {
      process.chdir(cwd);
      db.close();
    }
  });

  test('a new, empty ledger is stamped without a copy', () => {
    const path = join(temp('tt-upgrade-new-'), 'tracker.db');
    const { db, backup } = openAs(path, '0.25.0');
    assert.equal(backup, null);
    assert.equal(ledgerVersion(db), '0.25.0');
    db.close();
  });

  test("a copy that fails says why, and the ledger opens anyway", () => {
    const { path } = oldLedger('0.24.1');
    const { db, backup } = openAs(path, '0.25.0', {
      copy: (_db, target) => { writeFileSync(target, 'half'); throw new Error('database or disk is full'); },
    });
    assert.equal(backup?.error, 'database or disk is full');
    assert.equal(backup?.file, undefined);
    assert.deepEqual(readdirSync(join(dirname(path), 'backups')), ['.gitignore'], 'the half-written copy is removed');
    assert.equal(readBackupRecord(db)?.error, 'database or disk is full', 'kept for trail health');
    assert.ok((db.prepare(`SELECT COUNT(*) AS n FROM usage_events`).get() as { n: number }).n > 0);
    db.close();
  });

  test('the two newest copies are kept, and a dead process\'s half-written one goes', () => {
    const dir = temp('tt-upgrade-prune-');
    const now = new Date('2026-12-11T12:00:00Z');
    const at = (name: string, minutesAgo: number) => {
      writeFileSync(join(dir, name), 'x');
      const t = new Date(now.getTime() - minutesAgo * 60_000);
      utimesSync(join(dir, name), t, t);
    };
    at('tracker.before-0.23.0.db', 300);
    at('tracker.before-0.24.0.db', 200);
    at('tracker.before-0.25.0.db', 100);
    at('tracker.before-0.26.0.db.tmp-123', 30);
    at('tracker.before-0.26.0.db.tmp-456', 5);
    at('notes.txt', 999);
    assert.equal(BACKUPS_KEPT, 2);
    const removed = pruneBackups(dir, BACKUPS_KEPT, now).map((p) => p.slice(dir.length + 1)).sort();
    assert.deepEqual(removed, ['tracker.before-0.23.0.db', 'tracker.before-0.26.0.db.tmp-123']);
    assert.deepEqual(readdirSync(dir).sort(), [
      'notes.txt', 'tracker.before-0.24.0.db', 'tracker.before-0.25.0.db', 'tracker.before-0.26.0.db.tmp-456',
    ]);
  });

  test("a dev checkout's copies stay out of git: this repo is public, and they are real ledgers", () => {
    for (const name of ['data/backups/tracker.before-9.9.9.db', 'data/backups/tracker.before-9.9.9.db.tmp-1']) {
      const r = spawnSync('git', ['check-ignore', '-q', '--no-index', name], { cwd: repoRoot });
      assert.equal(r.status, 0, `${name} is ignored`);
    }
  });

  test('getDb copies the ledger before its migrations, on the first open by this version, and only then', () => {
    const { path } = oldLedger('0.0.1');
    // As an older version left it: without a column today's migrations add.
    const old = new Database(path);
    old.exec(`ALTER TABLE agents DROP COLUMN skill`);
    old.close();
    const hasSkill = (p: string) => {
      const d = new Database(p, { readonly: true });
      const has = (d.prepare(`SELECT 1 FROM pragma_table_info('agents') WHERE name = 'skill'`).get()) !== undefined;
      d.close();
      return has;
    };
    const saved = process.env.TRACKER_DB_PATH;
    process.env.TRACKER_DB_PATH = path;
    try {
      closeDb();
      getDb();
      closeDb();
      const file = backupFile(path, VERSION);
      assert.ok(existsSync(file), `copied to ${file}`);
      assert.equal(hasSkill(file), false, 'the copy is the ledger before the migrations');
      assert.equal(hasSkill(path), true, 'and the ledger itself is migrated');
      const mtime = statSync(file).mtimeMs;
      assert.equal(ledgerVersion(getDb()), VERSION);
      closeDb();
      getDb();
      assert.equal(statSync(file).mtimeMs, mtime, 'not copied again');
    } finally {
      closeDb();
      if (saved === undefined) delete process.env.TRACKER_DB_PATH;
      else process.env.TRACKER_DB_PATH = saved;
    }
  });
});

describe('the smoke test after an upgrade', () => {
  const at = new Date('2026-12-11T10:01:00Z');
  const steps = [
    { id: 'ledger', status: 'ok', detail: 'fine.' },
    { id: 'statusline', status: 'fail', detail: 'Took 6,200 ms; the limit is 5,000 ms.' },
    { id: 'app', status: 'skip', detail: 'not built.' },
    { id: 'dashboard', status: 'fail', detail: '/api/today answered 500.' },
  ];

  test('what a run comes to: the failed checks, by name', () => {
    assert.deepEqual(smokeRecord({ ok: false, steps }, '0.25.0', at), {
      version: '0.25.0', ok: false, at: '2026-12-11T10:01:00.000Z',
      failed: [
        { id: 'statusline', label: 'Statusline', detail: 'Took 6,200 ms; the limit is 5,000 ms.' },
        { id: 'dashboard', label: 'Dashboard', detail: '/api/today answered 500.' },
      ],
    });
  });

  test("a run that printed no answer is a failure that says why", () => {
    const ok = parseSmokeRun({ code: 0, stdout: JSON.stringify({ schema: 'tokentrail.smoke.v1', ok: true, steps: [] }), stderr: '', timedOut: false }, '0.25.0', at);
    assert.equal(ok.ok, true);
    const crashed = parseSmokeRun({ code: 1, stdout: '', stderr: "Error: Cannot find module 'x'\n    at y", timedOut: false }, '0.25.0', at);
    assert.deepEqual(crashed.failed, [{ id: 'run', label: 'Smoke test', detail: "Couldn't run: Error: Cannot find module 'x'" }]);
    assert.equal(crashed.ok, false);
    assert.equal(parseSmokeRun({ code: 9, stdout: '{"ok":', stderr: '', timedOut: false }, '0.25.0', at).failed[0]!.detail, "Couldn't run: exited 9");
    const other = parseSmokeRun({ code: 0, stdout: '{"schema":"tokentrail.other.v1","steps":[]}', stderr: '', timedOut: false }, '0.25.0', at);
    assert.deepEqual([other.ok, other.failed[0]!.id], [false, 'run'], 'JSON of another shape is no answer');
    const slow = parseSmokeRun({ code: null, stdout: JSON.stringify({ ok: true, steps: [] }), stderr: '', timedOut: true }, '0.25.0', at);
    assert.equal(slow.ok, false, 'a run killed at the limit never counts as a pass');
    assert.equal(slow.failed[0]!.detail, "Didn't finish in 2 minutes.");
  });

  test('once per version, with the daemon\'s budget', async () => {
    const db = new Database(':memory:');
    runMigrations(db);
    const calls: string[][] = [];
    const spawn: SmokeSpawn = async (args) => {
      calls.push(args);
      return { code: 1, stdout: JSON.stringify({ ok: false, steps }), stderr: '', timedOut: false };
    };
    const first = await runUpgradeSmoke({ db: () => db, version: '0.25.0', spawn, now: () => at });
    assert.deepEqual(calls, [['smoke', '--json', '--statusline-budget', String(UPGRADE_SMOKE_BUDGET_MS)]]);
    assert.equal(first?.ok, false);
    assert.deepEqual(readSmokeRecord(db), first);
    assert.equal(await runUpgradeSmoke({ db: () => db, version: '0.25.0', spawn }), null, 'not again for the same version');
    assert.equal(calls.length, 1);
    await runUpgradeSmoke({ db: () => db, version: '0.25.1', spawn });
    assert.equal(calls.length, 2, 'again for the next one');
    assert.equal(await runUpgradeSmoke({ db: () => db, version: null, spawn }), null);
    assert.equal(calls.length, 2);
  });

  test('the child is this tokentrail, not the daemon, and is stopped at its limit', async () => {
    const dir = temp('tt-upgrade-child-');
    const entry = join(dir, 'entry.mjs');
    writeFileSync(entry, [
      "if (process.argv.includes('--sleep')) setTimeout(() => {}, 60_000);",
      'else console.log(JSON.stringify({ args: process.argv.slice(2), xpc: process.env.XPC_SERVICE_NAME ?? null, home: process.env.HOME }));',
    ].join('\n'));
    const saved = process.env.XPC_SERVICE_NAME;
    process.env.XPC_SERVICE_NAME = 'com.tokentrail.daemon';
    try {
      const spawn = makeSpawnSmoke(entry, []);
      const run = await spawn(['smoke', '--json'], 10_000);
      assert.equal(run.code, 0, run.stderr);
      const seen = JSON.parse(run.stdout) as { args: string[]; xpc: string | null; home: string };
      assert.deepEqual(seen.args, ['smoke', '--json']);
      assert.equal(seen.xpc, null, 'launchd\'s label is not passed on');
      assert.equal(seen.home, process.env.HOME);
      const t = Date.now();
      const slow = await spawn(['--sleep'], 300);
      assert.equal(slow.timedOut, true);
      assert.ok(Date.now() - t < 5_000, 'killed, not waited out');
    } finally {
      if (saved === undefined) delete process.env.XPC_SERVICE_NAME;
      else process.env.XPC_SERVICE_NAME = saved;
    }
  });

  test("the real smoke, run as the daemon runs it, parses and is recorded", async () => {
    const db = new Database(':memory:');
    runMigrations(db);
    const tsx = import.meta.resolve('tsx');
    const r = await runUpgradeSmoke({
      db: () => db,
      version: VERSION,
      spawn: makeSpawnSmoke(join(repoRoot, 'src', 'index.ts'), ['--import', tsx]),
    });
    assert.ok(r, 'recorded');
    assert.equal(r.version, VERSION);
    assert.notDeepEqual(r.failed.map((f) => f.id), ['run'], `the JSON parsed: ${JSON.stringify(r.failed)}`);
    // The app check depends on what this checkout last built (none in CI
    // before the build step, maybe an older one here); the rest must pass.
    assert.deepEqual(r.failed.filter((f) => f.id !== 'app'), []);
    assert.deepEqual(readSmokeRecord(db), r);
  });

  test('the daemon runs it after the delay and logs the answer', async () => {
    // The timer is unref'd, so it never holds the daemon open; hold this
    // test's event loop open while it waits.
    const hold = setInterval(() => {}, 1_000);
    after(() => clearInterval(hold));
    const logs: string[] = [];
    const record: SmokeRecord = { version: '0.25.0', ok: false, at: at.toISOString(), failed: [{ id: 'app', label: 'Menu-bar app', detail: 'Built at 0.24.1; this install is 0.25.0.' }] };
    await new Promise<void>((done) => {
      scheduleUpgradeSmoke({ delayMs: 0, run: async () => record, log: (l) => { logs.push(l); done(); } });
    });
    assert.deepEqual(logs, ['[daemon] smoke test failed for 0.25.0: Menu-bar app: Built at 0.24.1; this install is 0.25.0.']);
    const passed: string[] = [];
    await new Promise<void>((done) => {
      scheduleUpgradeSmoke({ delayMs: 0, run: async () => ({ ...record, ok: true, failed: [] }), log: (l) => { passed.push(l); done(); } });
    });
    assert.deepEqual(passed, ['[daemon] smoke test passed for 0.25.0.']);
  });
});

describe('trail health after an upgrade', () => {
  const now = Date.parse('2026-12-11T12:00:00Z');
  const fine: FreshnessReadings = {
    startedAt: now - 60_000, liveIngest: true, lastIngestOkAt: now - 30_000, ingestFailures: 0,
    enrichEnabled: true, enrichInFlight: false, lastEnrichOkAt: now - 60_000,
  };
  const failedSmoke: SmokeRecord = {
    version: '0.25.0', ok: false, at: '2026-12-11T10:01:00.000Z',
    failed: [
      { id: 'statusline', label: 'Statusline', detail: 'Took 6,200 ms; the limit is 5,000 ms.' },
      { id: 'dashboard', label: 'Dashboard', detail: '/api/today answered 500.' },
    ],
  };
  const ledger = (upgrade: LedgerReadings['upgrade']): LedgerReadings => ({ prLookup: null, github: null, notion: null, unpriced: [], upgrade });

  test("a failed check for the running version is the dot's state, with what failed", () => {
    const h = trailHealth(fine, now, ledger({ running: '0.25.0', backup: null, smoke: failedSmoke }));
    assert.equal(h.state, 'upgrade-failing');
    assert.equal(h.label, 'Upgrade check failed');
    const i = h.issues![0]!;
    assert.equal(i.level, 'warn');
    assert.equal(i.detail, 'After the upgrade to 0.25.0, the smoke test failed. Statusline: Took 6,200 ms; the limit is 5,000 ms. Also: Dashboard.');
    assert.match(i.fix!, /`tokentrail smoke --record`/);
  });

  test('an older version\'s answer, or a pass, is nothing', () => {
    assert.equal(trailHealth(fine, now, ledger({ running: '0.25.1', backup: null, smoke: failedSmoke })).state, 'ok', 'the next upgrade moves on');
    assert.equal(trailHealth(fine, now, ledger({ running: '0.25.0', backup: null, smoke: { ...failedSmoke, ok: true, failed: [] } })).state, 'ok');
    assert.equal(trailHealth(fine, now, ledger({ running: null, backup: null, smoke: failedSmoke })).state, 'ok');
  });

  test('a backup that failed for the running version is an issue too', () => {
    const backup = { version: '0.25.0', from: '0.24.1', at: '2026-12-11T10:00:00.000Z', error: 'database or disk is full' };
    const h = trailHealth(fine, now, ledger({ running: '0.25.0', backup, smoke: null }));
    assert.equal(h.state, 'upgrade-failing');
    assert.equal(h.issues![0]!.label, 'No backup before 0.25.0');
    assert.equal(h.issues![0]!.detail, "The ledger couldn't be copied before 0.25.0 first opened it: database or disk is full");
    assert.equal(trailHealth(fine, now, ledger({ running: '0.25.0', backup: { ...backup, error: undefined, file: '/x' }, smoke: null })).state, 'ok');
    assert.equal(trailHealth(fine, now, ledger({ running: '0.25.1', backup, smoke: null })).state, 'ok');
  });

  test('worst first: a stall, then the upgrade, then the rest', () => {
    const stalled: FreshnessReadings = { ...fine, ingestFailures: 3 };
    const l: LedgerReadings = {
      ...ledger({ running: '0.25.0', backup: null, smoke: failedSmoke }),
      github: { failure: { kind: 'auth', at: '2026-12-11T11:00:00.000Z', status: 401 } } as never,
    };
    assert.deepEqual(trailHealth(stalled, now, l).issues!.map((i) => i.id), ['capture-stalled', 'upgrade-check-failed', 'github-failing']);
    assert.deepEqual(trailHealth(fine, now, l).issues!.map((i) => i.id), ['upgrade-check-failed', 'github-failing']);
    assert.deepEqual(ledgerIssues(l, now).map((i) => i.id), ['upgrade-check-failed', 'github-failing'], 'doctor without a status file sees it');
  });

  test('the readings come from the ledger, for the version reading them', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    recordSmoke(db, failedSmoke);
    const u = ledgerReadings(db, now).upgrade!;
    assert.equal(u.running, VERSION);
    assert.deepEqual(u.smoke, failedSmoke);
    assert.equal(u.backup, null);
  });

  test('the dot is ochre for it, as for the other warnings', () => {
    const css = readFileSync(join(repoRoot, 'src', 'dashboard', 'static', 'dashboard.css'), 'utf8');
    assert.match(css, /\.trail-health\[data-state="upgrade-failing"\][^{]*\{ color: var\(--color-warn-ink\); \}/);
    assert.match(css, /\.trail-health\[data-state="upgrade-failing"\] \.health-dot \{ background: var\(--color-warn-ink\); \}/);
  });
});

describe('doctor: the last upgrade', () => {
  const base: UpgradeCheck = { running: '0.25.0', ledger: '0.25.0', backup: null, smoke: null };

  test('where the backup is, and how the check went', () => {
    assert.deepEqual(upgradeLines(base), [
      '  - No backup yet: one is made when a newer version first opens the ledger.',
      '  - No smoke test for 0.25.0 yet: the daemon runs one a minute after it starts on a new version. `tokentrail smoke --record` runs it now.',
    ]);
    const done: UpgradeCheck = {
      ...base,
      backup: { version: '0.25.0', from: '0.24.1', at: 'x', file: '/L/backups/tracker.before-0.25.0.db', bytes: 111_894_528 },
      smoke: { version: '0.25.0', ok: true, at: 'x', failed: [] },
    };
    assert.deepEqual(upgradeLines(done), [
      '  ✓ The ledger from before 0.25.0 is at /L/backups/tracker.before-0.25.0.db (112 MB).',
      '  ✓ Smoke test passed for 0.25.0.',
    ]);
    assert.equal(upgradeCheckStatus(done), 'ok');
  });

  test('read from the ledger, and printed under Last upgrade', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    recordLedgerVersion(db, VERSION, { version: VERSION, from: '0.0.1', at: 'x', file: '/L/backups/tracker.before.db', bytes: 2_000_000 });
    recordSmoke(db, { version: VERSION, ok: true, at: 'x', failed: [] });
    _setDbForTest(db);
    try {
      const u = checkUpgrade()!;
      assert.deepEqual(u, {
        running: VERSION, ledger: VERSION,
        backup: { version: VERSION, from: '0.0.1', at: 'x', file: '/L/backups/tracker.before.db', bytes: 2_000_000 },
        smoke: { version: VERSION, ok: true, at: 'x', failed: [] },
      });
      const out = renderDoctor({ version: VERSION, brew: { kind: 'not-brew' }, upgrade: u });
      assert.match(out, /\n\nLast upgrade\n  ✓ The ledger from before [\d.]+ is at \/L\/backups\/tracker\.before\.db \(2 MB\)\.\n  ✓ Smoke test passed for [\d.]+\.\n$/);
      assert.doesNotMatch(renderDoctor({ version: VERSION, brew: { kind: 'not-brew' }, upgrade: null }), /Last upgrade/);
    } finally {
      _setDbForTest(null);
    }
  });

  test('a failure warns, for the running version only', () => {
    const failed: UpgradeCheck = {
      ...base,
      backup: { version: '0.25.0', from: '0.24.1', at: 'x', error: 'disk full' },
      smoke: { version: '0.25.0', ok: false, at: 'x', failed: [{ id: 'app', label: 'Menu-bar app', detail: 'Built at 0.24.1.' }] },
    };
    assert.deepEqual(upgradeLines(failed), [
      '  ! No backup before 0.25.0: disk full',
      '  ! Smoke test failed for 0.25.0: Menu-bar app: Built at 0.24.1.',
    ]);
    assert.equal(upgradeCheckStatus(failed), 'warn');
    assert.equal(upgradeCheckStatus({ ...failed, backup: null }), 'warn', 'the smoke alone');
    assert.equal(upgradeCheckStatus({ ...failed, smoke: null }), 'warn', 'the backup alone');
    assert.equal(upgradeCheckStatus({ ...failed, running: '0.25.1' }), 'ok');
    assert.match(upgradeLines({ ...failed, running: '0.25.1' })[1]!, /No smoke test for 0\.25\.1 yet/);
  });
});
