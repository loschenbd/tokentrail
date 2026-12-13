import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, parse } from 'node:path';

import { currentUid } from '../lib/daemon-identity.js';
import { pkgRoot } from '../lib/pkg-root.js';
import { compareVersions, packageVersion, readPackageVersion } from '../lib/version.js';
import { UPGRADE_SMOKE_DELAY_MS, runUpgradeSmoke, type SmokeRecord } from '../lib/upgrade-check.js';
import { runInstallSkills, stableInstallRoot } from './install-skills.js';
import {
  APP_NAME,
  DAEMON_LABEL,
  MENUBAR_APP_BINARY,
  MENUBAR_APP_SRC_REL,
  MENUBAR_LABEL,
} from './init.js';

// Keeps each Mac account's daemon and menu-bar app on the installed version.
//
// `brew upgrade`, run from one account, replaces the shared code under the
// Homebrew prefix. It can't restart another account's daemon or replace the
// app copy in that account's ~/Applications (that account's ~/Library is
// private). So each account's launchd daemon does it for itself: it exits when
// the installed version changes (KeepAlive starts it again on the new code),
// and on startup it replaces an older menu-bar app copy with the one the
// install built. An account that was logged out catches up at its next login.

const UPGRADE_CHECK_MS = 60_000;
const CLOSE_GRACE_MS = 2_000;

/** True only for the launchd daemon; launchd sets XPC_SERVICE_NAME to the job's label. */
export function isLaunchdDaemon(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.XPC_SERVICE_NAME === DAEMON_LABEL;
}

const readVersion = readPackageVersion;

/** The version of the code this process loaded. */
export function runningVersion(root: string = pkgRoot()): string | null {
  return packageVersion(root);
}

export { compareVersions };

/**
 * The version `entry` points at now. For the daemon that's argv[1], the
 * prefix's bin symlink, which `brew upgrade` repoints at the new Cellar.
 */
export function installedVersion(entry: string | undefined = process.argv[1]): string | null {
  if (!entry) return null;
  let dir: string;
  try {
    dir = dirname(realpathSync(entry));
  } catch {
    return null; // mid-upgrade the symlink can briefly dangle
  }
  const { root } = parse(dir);
  for (;;) {
    const candidate = join(dir, 'package.json');
    if (existsSync(candidate)) return readVersion(candidate);
    if (dir === root) return null;
    dir = dirname(dir);
  }
}

export type UpgradeWatch = { check: () => boolean; stop: () => void };

/** Calls `onUpgrade` once, the first time the installed version differs from `running`. */
export function watchForUpgrade(
  running: string | null,
  onUpgrade: (installed: string) => void,
  opts: { installed?: () => string | null; intervalMs?: number } = {}
): UpgradeWatch {
  const installed = opts.installed ?? (() => installedVersion());
  let fired = false;
  const timer = setInterval(() => check(), opts.intervalMs ?? UPGRADE_CHECK_MS);
  timer.unref();
  function check(): boolean {
    if (fired || !running) return false;
    const now = installed();
    if (!now || now === running) return false;
    fired = true;
    clearInterval(timer);
    onUpgrade(now);
    return true;
  }
  return { check, stop: () => clearInterval(timer) };
}


export function bundleVersion(app: string): string | null {
  try {
    const xml = readFileSync(join(app, 'Contents', 'Info.plist'), 'utf8');
    return /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(xml)?.[1] ?? null;
  } catch {
    return null;
  }
}

/** Runs a command; true when it exits 0 (pgrep: a process matched). */
export type Runner = (file: string, args: string[]) => boolean;

export const runQuietly: Runner = (file, args) => {
  try {
    execFileSync(file, args, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};

/** pgrep/pkill arguments for one account's copy of the app at `app`, never another user's. */
export function appProcessMatch(app: string, uid: number | null): string[] {
  return [...(uid === null ? [] : ['-U', String(uid)]), '-f', join(app, 'Contents', 'MacOS', MENUBAR_APP_BINARY)];
}

/** True as soon as `ok()` is; false if it still isn't after `tries` pauses. */
async function waitFor(ok: () => boolean, pauseMs: number, tries: number): Promise<boolean> {
  for (let i = 0; i < tries; i++) {
    if (ok()) return true;
    await new Promise((r) => setTimeout(r, pauseMs));
  }
  return ok();
}

const REOPEN_TRIES = 3;

/** 'not-reopened': the files were swapped, but the app that was running didn't come back. */
export type AppRefresh = 'updated' | 'not-reopened' | 'current' | 'not-installed' | 'no-build' | 'failed';

/**
 * Replace this account's ~/Applications copy of the menu-bar app when the
 * install built a different version: newer after an upgrade, older after a
 * rollback. Only touches an app `tokentrail init` installed
 * (bundle and LaunchAgent both present), and relaunches it only if it was
 * running, so a Quit stays quit.
 */
export async function refreshMenubarApp(opts: {
  home?: string;
  packagedApp?: string;
  uid?: number | null;
  run?: Runner;
  pauseMs?: number;
} = {}): Promise<AppRefresh> {
  const home = opts.home ?? homedir();
  const src = opts.packagedApp ?? join(pkgRoot(), MENUBAR_APP_SRC_REL);
  const dst = join(home, 'Applications', APP_NAME);
  const agent = join(home, 'Library', 'LaunchAgents', `${MENUBAR_LABEL}.plist`);
  const run = opts.run ?? runQuietly;
  const pauseMs = opts.pauseMs ?? 150;

  if (!existsSync(dst) || !existsSync(agent)) return 'not-installed';
  const built = bundleVersion(src);
  if (!built) return 'no-build';
  const have = bundleVersion(dst);
  // Any other version is replaced, older as well as newer: after a rollback
  // the app must match the daemon it talks to.
  if (have === built) return 'current';

  const uid = opts.uid === undefined ? currentUid() : opts.uid;
  const match = appProcessMatch(dst, uid);
  const running = () => run('/usr/bin/pgrep', match);
  const wasRunning = running();
  const staged = `${dst}.updating-${process.pid}`;
  try {
    // Copy beside the old bundle first, so a failed copy leaves the old app in place.
    rmSync(staged, { recursive: true, force: true });
    cpSync(src, staged, { recursive: true });
    if (wasRunning) {
      run('/usr/bin/pkill', match);
      // The new copy opens with `-n` below, so the old one must be gone first, or there'd be two.
      if (!(await waitFor(() => !running(), pauseMs, 20))) {
        run('/usr/bin/pkill', ['-KILL', ...match]);
        await waitFor(() => !running(), pauseMs, 20);
      }
    }
    rmSync(dst, { recursive: true, force: true });
    renameSync(staged, dst);
  } catch (err) {
    rmSync(staged, { recursive: true, force: true });
    console.error('[daemon] menu-bar app update failed:', err instanceof Error ? err.message : err);
    return 'failed';
  }
  if (!wasRunning) return 'updated';
  // `open`, not a launchd kickstart: kickstart after a bundle swap has failed
  // with OS_REASON_CODESIGNING. The LaunchAgent still starts it at login.
  // `-n`, a new copy: just after the old one exits, LaunchServices can still
  // list it, and plain `open` then brings that copy forward and starts nothing
  // (2026-12-12, at 0.25.0: about 120 ms after the exit). Then check it came
  // up, since `open` exits 0 either way.
  for (let i = 0; i < REOPEN_TRIES; i++) {
    run('/usr/bin/open', ['-n', dst]);
    if (await waitFor(running, pauseMs, 33)) return 'updated';
  }
  return 'not-reopened';
}

/**
 * Skill and command links made by `tokentrail init` before 0.24 point into
 * the versioned Cellar folder, which `brew upgrade` deletes. Relink only
 * those, through the stable opt path; never add a link the account lacks.
 */
export function relinkSkills(
  run: typeof runInstallSkills = runInstallSkills,
  root: string = pkgRoot(),
  exists: (p: string) => boolean = existsSync
): number {
  // Only a Homebrew install has a stable path to relink through. A daemon run
  // from a source checkout leaves the account's links alone.
  if (stableInstallRoot(root, exists) === root) return 0;
  try {
    return run({ repairOnly: true }).replaced.length;
  } catch (err) {
    console.error('[daemon] skill relink failed:', err instanceof Error ? err.message : err);
    return 0;
  }
}

/**
 * Daemon-only: a minute after start, run `tokentrail smoke` in a child when
 * the ledger holds no answer for this version yet, and keep the answer for
 * trail health. Unref'd, so it never holds the daemon open.
 */
export function scheduleUpgradeSmoke(o: {
  delayMs?: number;
  run?: () => Promise<SmokeRecord | null>;
  log?: (line: string) => void;
} = {}): void {
  const log = o.log ?? ((l: string) => console.log(l));
  const run = o.run ?? (async () => {
    const { getDb } = await import('../db/db.js');
    return runUpgradeSmoke({ db: getDb, version: runningVersion() });
  });
  setTimeout(() => {
    run()
      .then((r) => {
        if (!r) return;
        log(r.ok
          ? `[daemon] smoke test passed for ${r.version}.`
          : `[daemon] smoke test failed for ${r.version}: ${r.failed.map((f) => `${f.label}: ${f.detail}`).join('; ')}`);
      })
      .catch((err) => log(`[daemon] could not run the smoke test: ${err instanceof Error ? err.message : String(err)}`));
  }, o.delayMs ?? UPGRADE_SMOKE_DELAY_MS).unref();
}

/** Daemon-only: bring this account's app up to the install, then restart when the install changes. */
export async function followInstalledVersion(
  close: () => Promise<unknown>,
  steps: {
    refreshApp?: () => Promise<AppRefresh>;
    relink?: () => number;
    watch?: typeof watchForUpgrade;
    /** Check this version once, end to end; see scheduleUpgradeSmoke. */
    smoke?: () => void;
  } = {}
): Promise<void> {
  const app = await (steps.refreshApp ?? refreshMenubarApp)();
  if (app === 'updated') console.log('[daemon] menu-bar app updated to the installed version.');
  if (app === 'not-reopened') {
    console.error('[daemon] menu-bar app updated to the installed version, but it did not reopen. Open ~/Applications/Tokentrail.app.');
  }
  (steps.relink ?? relinkSkills)();
  (steps.smoke ?? (() => scheduleUpgradeSmoke()))();

  (steps.watch ?? watchForUpgrade)(runningVersion(), (installed) => {
    console.log(`[daemon] tokentrail ${installed} is installed; restarting onto it.`);
    const grace = new Promise((r) => setTimeout(r, CLOSE_GRACE_MS).unref());
    Promise.race([close().catch(() => {}), grace]).finally(() => process.exit(0));
  });
}
