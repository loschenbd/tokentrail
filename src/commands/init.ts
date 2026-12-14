import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, platform } from 'node:os';
import { dirname, join } from 'node:path';

import { findGitRoot, runInstallHook } from './install-hook.js';
import { runInstallSkills } from './install-skills.js';
import { pkgRoot } from '../lib/pkg-root.js';
import { resolveTrackerDbPath } from '../lib/tracker-db-path.js';
import { dashboardBaseUrl } from '../lib/daemon-identity.js';
import { settingsDir } from '../lib/settings.js';
import { DAEMON_NODE_OPTIONS } from '../lib/daemon-node-options.js';

export type InitOptions = {
  dryRun?: boolean;
  force?: boolean;
  skipSwiftbar?: boolean;
  skipDaemon?: boolean;
  skipHook?: boolean;
  skipApp?: boolean;
  /** Override the tokentrail binary path written into the launchd plist. Surfaced as --node-path on the CLI; used by tests for the resolveTokentrailBin fallback path. */
  nodePath?: string;
};

export const DAEMON_LABEL = 'com.tokentrail.daemon';
/** Where `tokentrail init` writes this account's daemon plist. */
export function daemonPlistPath(home: string = homedir()): string {
  return join(home, 'Library', 'LaunchAgents', `${DAEMON_LABEL}.plist`);
}
const DAEMON_PLIST_PATH = daemonPlistPath();
const DAEMON_LOG_PATH = join(homedir(), 'Library', 'Logs', 'tokentrail-daemon.log');
export const APP_NAME = 'Tokentrail.app';
const APP_DEST_DIR = join(homedir(), 'Applications');

// Native menu-bar app (SwiftUI). Built by scripts/menubar-native/build.sh
// into dist/Tokentrail.app; the formula runs that build so on brew installs
// it's waiting in libexec. A LaunchAgent (mirroring the daemon) keeps it
// running across logins without needing a login-item / SMAppService dance.
export const MENUBAR_APP_SRC_REL = join('scripts', 'menubar-native', 'dist', APP_NAME);
export const MENUBAR_APP_BINARY = 'Tokentrail'; // Contents/MacOS/<CFBundleExecutable>
export const MENUBAR_LABEL = 'com.benjaminloschen.tokentrail.menubar';
const MENUBAR_PLIST_PATH = join(
  homedir(),
  'Library',
  'LaunchAgents',
  `${MENUBAR_LABEL}.plist`
);

export function runInit(opts: InitOptions = {}): void {
  if (platform() !== 'darwin') {
    console.error('tokentrail init: macOS-only. The menu-bar app + launchd are not available elsewhere.');
    process.exitCode = 1;
    return;
  }

  const repoRoot = pkgRoot();

  console.log('Tokentrail init — laying out a trail you can find again.\n');

  if (!opts.skipDaemon) installDaemon(opts, repoRoot);
  installSkills(opts);
  if (!opts.skipHook) installRepoHook(opts);
  // The native menu-bar app replaces the old SwiftBar plugin + launcher.
  // --skip-swiftbar is kept as a back-compat alias for --skip-app.
  if (!opts.skipApp && !opts.skipSwiftbar) installMenubarApp(opts, repoRoot);

  printNextSteps(opts);
}

/**
 * Pick the path to write into the launchd plist's ProgramArguments.
 *
 * On brew installs, process.argv[1] is the symlinked
 *   /opt/homebrew/bin/tokentrail
 * but if Node was invoked via the resolved real path under Cellar/, we
 * pattern-match that and walk up to the symlink — surviving brew upgrade.
 *
 * For dev (tsx) and npm runs, returns process.argv[1] verbatim.
 */
export function resolveTokentrailBin(argv1: string = process.argv[1] ?? ''): string {
  const m = argv1.match(/^(.*)\/Cellar\/tokentrail\/[^/]+\/libexec\/bin\/tokentrail$/);
  if (m) {
    const stable = join(m[1]!, 'bin', 'tokentrail');
    if (existsSync(stable)) return stable;
  }
  return argv1;
}

// The plist pins an absolute TRACKER_DB_PATH, resolved by the same shared
// search every other entry point uses, so the daemon never opens a
// cwd-relative `data/tracker.db`.
export { resolveTrackerDbPath };

const CELLAR_DIR = /\/Cellar\/tokentrail\/[^/]+(\/|$)/;

/**
 * The daemon's WorkingDirectory. On brew installs pkgRoot() is the versioned
 * Cellar libexec, which `brew upgrade` deletes: launchd then can't chdir and
 * the daemon never starts again. Those installs use the per-account settings
 * dir instead, which is also where the daemon reads its `.env`. A dev checkout
 * keeps its repo root, so the daemon reads the repo's `.env`.
 */
export function daemonWorkingDir(repoRoot: string, stableDir: string = settingsDir()): string {
  return CELLAR_DIR.test(repoRoot) ? stableDir : repoRoot;
}

export function installDaemon(opts: InitOptions, repoRoot: string): void {
  console.log('• Dashboard daemon (launchd)');

  const tokentrailBin = opts.nodePath ?? resolveTokentrailBin();
  if (!tokentrailBin || !existsSync(tokentrailBin)) {
    console.log(`    [warn] could not resolve tokentrail binary path (argv1=${process.argv[1]})`);
    console.log('           Daemon not installed. Re-run with --node-path <absolute path> to override.');
    return;
  }

  const workingDir = daemonWorkingDir(repoRoot);
  const plist = renderDaemonPlist({ tokentrailBin, workingDir, trackerDbPath: resolveTrackerDbPath() });

  const plistDir = dirname(DAEMON_PLIST_PATH);
  const exists = existsSync(DAEMON_PLIST_PATH);

  const stale = exists && workingDirStale(DAEMON_PLIST_PATH);
  if (stale) {
    console.log(`    [fix] ${DAEMON_PLIST_PATH} names a WorkingDirectory that is gone or that brew upgrade deletes; rewriting it.`);
  }

  if (exists && !opts.force && !stale) {
    if (isLoaded(DAEMON_LABEL)) {
      console.log(`    [ok] daemon already loaded (${DAEMON_LABEL}).`);
    } else {
      console.log(`    [ok] plist exists at ${DAEMON_PLIST_PATH}, loading...`);
      if (!opts.dryRun) launchctlLoad(DAEMON_PLIST_PATH);
    }
    return;
  }

  if (opts.dryRun) {
    console.log(`    [dry] would write ${DAEMON_PLIST_PATH}`);
    console.log(`    [dry] would launchctl load ${DAEMON_PLIST_PATH}`);
    return;
  }

  mkdirSync(plistDir, { recursive: true });
  mkdirSync(dirname(DAEMON_LOG_PATH), { recursive: true });
  mkdirSync(workingDir, { recursive: true, mode: 0o700 });

  if (exists && isLoaded(DAEMON_LABEL)) {
    launchctlUnload(DAEMON_PLIST_PATH);
  }

  writeFileSync(DAEMON_PLIST_PATH, plist);
  console.log(`    [wrote] ${DAEMON_PLIST_PATH}`);
  launchctlLoad(DAEMON_PLIST_PATH);
  console.log(`    [loaded] ${DAEMON_LABEL} — dashboard on ${dashboardBaseUrl()}`);
}

/**
 * True when launchd can't rely on the plist's WorkingDirectory: it's gone, or
 * it's a versioned Cellar folder the next `brew upgrade` deletes (plists from
 * 0.19.0 and earlier).
 */
export function workingDirStale(plistPath: string): boolean {
  try {
    const xml = readFileSync(plistPath, 'utf8');
    const dir = /<key>WorkingDirectory<\/key>\s*<string>([^<]*)<\/string>/.exec(xml)?.[1];
    return dir !== undefined && (CELLAR_DIR.test(dir) || !existsSync(dir));
  } catch {
    return false;
  }
}

function installSkills(opts: InitOptions): void {
  console.log('• Claude Code skill + slash commands');
  runInstallSkills({ dryRun: opts.dryRun, force: opts.force });
}

function installRepoHook(opts: InitOptions): void {
  console.log('• Session-end hook (this repo)');
  // "This repo" is the git repo init was run from — NOT pkgRoot(), which on
  // brew installs is the Cellar libexec: a settings.json written there is
  // not the user's repo and gets wiped on every upgrade.
  const repo = findGitRoot(process.cwd());
  if (!repo) {
    console.log(
      '    (skipped — not inside a git repo. Run `tokentrail init` from a repo\n' +
      '    you use Claude Code in, or `tokentrail install-hook` there later.)'
    );
    return;
  }
  runInstallHook({ repo, dryRun: opts.dryRun, manifestDir: settingsDir() });
}

/**
 * Install the native SwiftUI menu-bar app — the replacement for the old
 * SwiftBar plugin + AppKit launcher. Copies the built .app into
 * ~/Applications (a real bundle survives brew upgrades; a symlink into the
 * versioned Cellar would dangle), then registers a LaunchAgent that launches
 * it at login and immediately. Ad-hoc signing is fine because the app is
 * BUILT on this machine — no com.apple.quarantine, so Gatekeeper never
 * challenges it (no "Open Anyway" needed).
 *
 * Source: <repoRoot>/scripts/menubar-native/dist/Tokentrail.app
 *   - brew: repoRoot is libexec; the formula's build.sh step produced it.
 *   - dev:  exists only if you ran scripts/menubar-native/build.sh — we skip
 *           with a hint (and a Swift-toolchain nudge) rather than erroring.
 */
export function installMenubarApp(opts: InitOptions, repoRoot: string): void {
  console.log('• Tokentrail menu-bar app');

  const src = join(repoRoot, MENUBAR_APP_SRC_REL);
  const dst = join(APP_DEST_DIR, APP_NAME);

  if (!existsSync(src)) {
    console.log(`    [skip] no .app at ${src}`);
    console.log('           Build it with: scripts/menubar-native/build.sh');
    console.log('           (needs the Swift toolchain — xcode-select --install)');
    return;
  }

  if (opts.dryRun) {
    console.log(`    [dry] would copy ${src} → ${dst}`);
    console.log(`    [dry] would write + load ${MENUBAR_PLIST_PATH}`);
    return;
  }

  mkdirSync(APP_DEST_DIR, { recursive: true });

  // Stop any running instance so the copy doesn't clobber a live bundle,
  // then replace the copy and relaunch via launchd below.
  stopMenubarApp();
  rmSync(dst, { recursive: true, force: true });
  cpSync(src, dst, { recursive: true });
  console.log(`    [copied] ${dst}`);

  // LaunchAgent → starts now and at each login. No KeepAlive, so the app's
  // own Quit stays quit until the next login (not instantly relaunched).
  const appBinary = join(dst, 'Contents', 'MacOS', MENUBAR_APP_BINARY);
  mkdirSync(dirname(MENUBAR_PLIST_PATH), { recursive: true });
  if (isLoaded(MENUBAR_LABEL)) launchctlUnload(MENUBAR_PLIST_PATH);
  writeFileSync(MENUBAR_PLIST_PATH, renderMenubarPlist(appBinary));
  launchctlLoad(MENUBAR_PLIST_PATH);
  console.log(`    [loaded] ${MENUBAR_LABEL} — menu-bar total appears within ~60s`);
}

function stopMenubarApp(): void {
  try {
    execFileSync(
      '/usr/bin/pkill',
      ['-f', `${APP_NAME}/Contents/MacOS/${MENUBAR_APP_BINARY}`],
      { stdio: 'ignore' }
    );
  } catch {
    /* not running — fine */
  }
}

function printNextSteps(opts: InitOptions): void {
  console.log('\nTrail laid.');
  if (opts.dryRun) {
    console.log('(Dry run — nothing was written. Re-run without --dry-run to apply.)');
    return;
  }
  console.log('  · Plan limits: the daemon reads the "Claude Code-credentials" item from your login Keychain');
  console.log('    (macOS may ask once) and sends it to api.anthropic.com. Off: tokentrail network claude-limits off');
  console.log('  · Check your menu bar in the next ~60 seconds for the running total.');
  console.log('  · Open the dashboard:  tokentrail dashboard');
  console.log('  · See the trail:       tokentrail report');
}

export function renderDaemonPlist(args: {
  tokentrailBin: string;
  workingDir: string;
  trackerDbPath: string;
}): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${DAEMON_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${args.tokentrailBin}</string>
    <string>dashboard</string>
    <string>--no-open</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${args.workingDir}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>TRACKER_DB_PATH</key>
    <string>${args.trackerDbPath}</string>
    <key>NODE_OPTIONS</key>
    <string>${DAEMON_NODE_OPTIONS}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${DAEMON_LOG_PATH}</string>
  <key>StandardErrorPath</key>
  <string>${DAEMON_LOG_PATH}</string>
</dict>
</plist>
`;
}

export function renderMenubarPlist(appBinary: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${MENUBAR_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${appBinary}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>ProcessType</key>
  <string>Interactive</string>
</dict>
</plist>
`;
}

function isLoaded(label: string): boolean {
  try {
    execFileSync('/bin/launchctl', ['list', label], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function launchctlLoad(plistPath: string): void {
  try {
    execFileSync('/bin/launchctl', ['load', plistPath], { stdio: 'pipe' });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.log(`    [warn] launchctl load failed: ${msg.trim()}`);
  }
}

function launchctlUnload(plistPath: string): void {
  try {
    execFileSync('/bin/launchctl', ['unload', plistPath], { stdio: 'ignore' });
  } catch {
    /* not loaded — fine */
  }
}
