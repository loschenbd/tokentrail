import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  bundleVersion,
  compareVersions,
  followInstalledVersion,
  installedVersion,
  isLaunchdDaemon,
  refreshMenubarApp,
  relinkSkills,
  runningVersion,
  watchForUpgrade,
  type Runner,
} from '../src/commands/self-update.js';
import { needsBackup } from '../src/lib/ledger-backup.js';

const tmp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));

function writeBundle(app: string, version: string, marker = version): void {
  mkdirSync(join(app, 'Contents', 'MacOS'), { recursive: true });
  writeFileSync(
    join(app, 'Contents', 'Info.plist'),
    `<plist version="1.0"><dict>\n  <key>CFBundleShortVersionString</key><string>${version}</string>\n</dict></plist>\n`
  );
  writeFileSync(join(app, 'Contents', 'MacOS', 'Tokentrail'), marker);
}

/** A home with an init-installed app (bundle + LaunchAgent) and a packaged build. */
function fixture(installed: string | null, packaged: string | null, agent = true) {
  const home = tmp('tt-home-');
  const app = join(home, 'Applications', 'Tokentrail.app');
  if (installed) writeBundle(app, installed);
  if (agent) {
    mkdirSync(join(home, 'Library', 'LaunchAgents'), { recursive: true });
    writeFileSync(join(home, 'Library', 'LaunchAgents', 'com.benjaminloschen.tokentrail.menubar.plist'), '<plist/>');
  }
  const packagedApp = join(tmp('tt-pkg-'), 'Tokentrail.app');
  if (packaged) writeBundle(packagedApp, packaged);
  return { home, app, packagedApp };
}

/**
 * Fake pgrep/pkill/open: the app "runs" until pkill. Like LaunchServices
 * just after the app exits, plain `open` only "activates" the copy that's
 * gone and starts nothing; `open -n` starts one, unless `starts` is false.
 * `stubborn`: the app ignores SIGTERM and only SIGKILL stops it.
 */
function fakeProcs(running: boolean, o: { starts?: boolean; stubborn?: boolean } = {}) {
  const calls: string[] = [];
  let alive = running;
  const run: Runner = (file, args) => {
    calls.push(`${file.split('/').pop()} ${args.join(' ')}`);
    if (file.endsWith('pgrep')) return alive;
    if (file.endsWith('pkill') && (!o.stubborn || args.includes('-KILL'))) alive = false;
    if (file.endsWith('open') && args[0] === '-n' && o.starts !== false) alive = true;
    return true;
  };
  return { run, calls, alive: () => alive };
}

describe('isLaunchdDaemon', () => {
  test('only the launchd job counts, not a terminal run', () => {
    assert.equal(isLaunchdDaemon({ XPC_SERVICE_NAME: 'com.tokentrail.daemon' }), true);
    assert.equal(isLaunchdDaemon({ XPC_SERVICE_NAME: 'application.com.mitchellh.ghostty.1' }), false);
    assert.equal(isLaunchdDaemon({}), false);
  });
});

describe('installed and running versions', () => {
  test('installedVersion follows the bin symlink into the current Cellar', () => {
    const prefix = tmp('tt-brew-');
    const libexec = join(prefix, 'Cellar', 'tokentrail', '0.19.1', 'libexec');
    mkdirSync(join(libexec, 'dist', 'src'), { recursive: true });
    writeFileSync(join(libexec, 'package.json'), JSON.stringify({ version: '0.19.1' }));
    writeFileSync(join(libexec, 'dist', 'src', 'index.js'), '');
    mkdirSync(join(prefix, 'bin'));
    symlinkSync(join(libexec, 'dist', 'src', 'index.js'), join(prefix, 'bin', 'tokentrail'));
    assert.equal(installedVersion(join(prefix, 'bin', 'tokentrail')), '0.19.1');
  });

  test('installedVersion is null when the entry dangles (mid-upgrade)', () => {
    const dir = tmp('tt-brew-');
    symlinkSync(join(dir, 'gone.js'), join(dir, 'tokentrail'));
    assert.equal(installedVersion(join(dir, 'tokentrail')), null);
    assert.equal(installedVersion(''), null);
  });

  test('runningVersion reads the package root', () => {
    const root = tmp('tt-root-');
    writeFileSync(join(root, 'package.json'), JSON.stringify({ version: '0.19.0' }));
    assert.equal(runningVersion(root), '0.19.0');
  });
});

describe('watchForUpgrade', () => {
  test('fires once when the installed version changes', () => {
    let installed: string | null = '0.19.0';
    const seen: string[] = [];
    const w = watchForUpgrade('0.19.0', (v) => seen.push(v), { installed: () => installed });
    assert.equal(w.check(), false);
    installed = '0.19.1';
    assert.equal(w.check(), true);
    assert.equal(w.check(), false);
    assert.deepEqual(seen, ['0.19.1']);
    w.stop();
  });

  test('ignores an unreadable install and an unknown running version', () => {
    const seen: string[] = [];
    const a = watchForUpgrade('0.19.0', (v) => seen.push(v), { installed: () => null });
    const b = watchForUpgrade(null, (v) => seen.push(v), { installed: () => '0.19.1' });
    assert.equal(a.check(), false);
    assert.equal(b.check(), false);
    assert.deepEqual(seen, []);
    a.stop();
    b.stop();
  });
});

describe('compareVersions / bundleVersion', () => {
  test('compares numerically, not as strings', () => {
    assert.equal(compareVersions('0.19.0', '0.19.1'), -1);
    assert.equal(compareVersions('0.10.0', '0.9.9'), 1);
    assert.equal(compareVersions('0.19.0', '0.19.0'), 0);
  });

  test('orders pre-releases as semver does: before their release, fields one by one', () => {
    // semver.org §11's example chain, then the case the menu-bar swap and the
    // ledger backup meet: a beta, then its release.
    const chain = [
      '1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-beta', '1.0.0-beta.2',
      '1.0.0-beta.11', '1.0.0-rc.1', '1.0.0', '1.0.1-beta.1', '1.0.1',
    ];
    for (let i = 0; i < chain.length; i++) {
      for (let j = 0; j < chain.length; j++) {
        assert.equal(compareVersions(chain[i]!, chain[j]!), Math.sign(i - j), `${chain[i]} vs ${chain[j]}`);
      }
    }
    assert.equal(compareVersions('0.27.0-beta.1', '0.27.0'), -1);
    assert.equal(compareVersions('0.26.9', '0.27.0-beta.1'), -1);
    assert.equal(compareVersions('1.0.0+build.7', '1.0.0'), 0);
    assert.equal(compareVersions('1.0.0-rc.1+build.7', '1.0.0-rc.1'), 0);
  });

  test("moving from a beta to its release copies the ledger, as any newer version does", () => {
    assert.equal(needsBackup('0.27.0-beta.1', '0.27.0', true), true);
    assert.equal(needsBackup('0.27.0', '0.27.0-beta.1', true), false);
  });

  test('reads CFBundleShortVersionString, null when there is no bundle', () => {
    const app = join(tmp('tt-app-'), 'Tokentrail.app');
    writeBundle(app, '0.18.0');
    assert.equal(bundleVersion(app), '0.18.0');
    assert.equal(bundleVersion(join(tmpdir(), 'tt-no-such.app')), null);
  });
});

describe('refreshMenubarApp', () => {
  test('replaces an older running copy and relaunches it', async () => {
    const f = fixture('0.18.0', '0.19.1');
    const p = fakeProcs(true);
    const result = await refreshMenubarApp({ home: f.home, packagedApp: f.packagedApp, uid: 503, run: p.run, pauseMs: 0 });
    assert.equal(result, 'updated');
    assert.equal(bundleVersion(f.app), '0.19.1');
    assert.equal(readFileSync(join(f.app, 'Contents', 'MacOS', 'Tokentrail'), 'utf8'), '0.19.1');
    const binary = join(f.app, 'Contents', 'MacOS', 'Tokentrail');
    // Scoped to this account's uid and this exact binary, never another user's app.
    assert.ok(p.calls.includes(`pkill -U 503 -f ${binary}`), p.calls.join('\n'));
    assert.equal(existsSync(`${f.app}.updating-${process.pid}`), false);
    // A new copy, and checked: plain `open` can activate the copy that just quit and start nothing.
    assert.ok(p.calls.includes(`open -n ${f.app}`), p.calls.join('\n'));
    assert.ok(!p.calls.includes(`open ${f.app}`), p.calls.join('\n'));
    assert.equal(p.alive(), true);
    assert.equal(p.calls.at(-1), `pgrep -U 503 -f ${binary}`);
  });

  test('tries the reopen three times, then says it did not come back', async () => {
    const f = fixture('0.24.1', '0.25.0');
    const p = fakeProcs(true, { starts: false });
    assert.equal(await refreshMenubarApp({ home: f.home, packagedApp: f.packagedApp, uid: 501, run: p.run, pauseMs: 0 }), 'not-reopened');
    assert.equal(bundleVersion(f.app), '0.25.0', 'the files were still swapped');
    assert.equal(p.calls.filter((c) => c === `open -n ${f.app}`).length, 3);
  });

  test('stops a copy that ignores SIGTERM before it starts the new one', async () => {
    const f = fixture('0.24.1', '0.25.0');
    const p = fakeProcs(true, { stubborn: true });
    assert.equal(await refreshMenubarApp({ home: f.home, packagedApp: f.packagedApp, uid: 501, run: p.run, pauseMs: 0 }), 'updated');
    const binary = join(f.app, 'Contents', 'MacOS', 'Tokentrail');
    const kill = p.calls.indexOf(`pkill -KILL -U 501 -f ${binary}`);
    assert.ok(kill > 0, p.calls.join('\n'));
    assert.ok(kill < p.calls.indexOf(`open -n ${f.app}`), 'killed before the new copy starts, so there are never two');
  });

  test('swaps the files but leaves a quit app quit', async () => {
    const f = fixture('0.18.0', '0.19.1');
    const p = fakeProcs(false);
    assert.equal(await refreshMenubarApp({ home: f.home, packagedApp: f.packagedApp, uid: 503, run: p.run }), 'updated');
    assert.equal(bundleVersion(f.app), '0.19.1');
    assert.ok(!p.calls.some((c) => c.startsWith('pkill') || c.startsWith('open')), p.calls.join('\n'));
  });

  test('leaves a copy of the installed version alone', async () => {
    const f = fixture('0.19.1', '0.19.1');
    const p = fakeProcs(true);
    assert.equal(await refreshMenubarApp({ home: f.home, packagedApp: f.packagedApp, run: p.run }), 'current');
    assert.equal(bundleVersion(f.app), '0.19.1');
    assert.deepEqual(p.calls, []);
  });

  test('after a rollback, replaces the newer copy with the one that matches the daemon', async () => {
    for (const [installed, built] of [['0.20.0', '0.19.1'], ['0.27.0', '0.27.0-beta.1']] as const) {
      const f = fixture(installed, built);
      const p = fakeProcs(true);
      assert.equal(await refreshMenubarApp({ home: f.home, packagedApp: f.packagedApp, uid: 501, run: p.run, pauseMs: 0 }), 'updated');
      assert.equal(bundleVersion(f.app), built);
      assert.ok(p.calls.includes(`open -n ${f.app}`), p.calls.join('\n'));
    }
  });

  test('never installs an app the account did not install with init', async () => {
    const noApp = fixture(null, '0.19.1');
    const noAgent = fixture('0.18.0', '0.19.1', false);
    for (const f of [noApp, noAgent]) {
      const p = fakeProcs(false);
      assert.equal(await refreshMenubarApp({ home: f.home, packagedApp: f.packagedApp, run: p.run }), 'not-installed');
      assert.deepEqual(p.calls, []);
    }
    assert.equal(existsSync(noApp.app), false);
  });

  test('does nothing when the install has no app build (Swift build skipped)', async () => {
    const f = fixture('0.18.0', null);
    const p = fakeProcs(true);
    assert.equal(await refreshMenubarApp({ home: f.home, packagedApp: f.packagedApp, run: p.run }), 'no-build');
    assert.equal(bundleVersion(f.app), '0.18.0');
  });
});

describe('daemon start: skill links', () => {
  const BREW_ROOT = '/opt/homebrew/Cellar/tokentrail/0.24.0/libexec';
  const yes = () => true;
  test('relinkSkills asks for repairs only, and reports how many', () => {
    let seen: unknown;
    const n = relinkSkills(((o: unknown) => { seen = o; return { linked: [], alreadyLinked: [], skipped: [], replaced: ['a', 'b'] }; }) as never, BREW_ROOT, yes);
    assert.deepEqual(seen, { repairOnly: true });
    assert.equal(n, 2);
  });
  test('a daemon run from a source checkout leaves the links alone', () => {
    let called = false;
    const run = (() => { called = true; return { linked: [], alreadyLinked: [], skipped: [], replaced: [] }; }) as never;
    assert.equal(relinkSkills(run, '/Users/x/Projects/tokentrail', yes), 0);
    assert.equal(called, false);
  });
  test('a relink failure never stops the daemon', () => {
    assert.equal(relinkSkills((() => { throw new Error('EACCES'); }) as never, BREW_ROOT, yes), 0);
  });
  test('followInstalledVersion relinks at start, after the app refresh, then schedules the smoke', async () => {
    const order: string[] = [];
    await followInstalledVersion(async () => {}, {
      refreshApp: async () => { order.push('app'); return 'current'; },
      relink: () => { order.push('relink'); return 0; },
      smoke: () => { order.push('smoke'); },
      watch: (() => { order.push('watch'); return { check: () => false, stop: () => {} }; }) as never,
    });
    assert.deepEqual(order, ['app', 'relink', 'smoke', 'watch']);
  });
  test("followInstalledVersion says so when the app didn't reopen", async () => {
    const lines: string[] = [];
    const [log, error] = [console.log, console.error];
    console.log = (s: string) => { lines.push(s); };
    console.error = (s: string) => { lines.push(s); };
    try {
      await followInstalledVersion(async () => {}, {
        refreshApp: async () => 'not-reopened',
        relink: () => 0,
        smoke: () => {},
        watch: (() => ({ check: () => false, stop: () => {} })) as never,
      });
    } finally {
      [console.log, console.error] = [log, error];
    }
    assert.deepEqual(lines, ['[daemon] menu-bar app updated to the installed version, but it did not reopen. Open ~/Applications/Tokentrail.app.']);
  });
});
