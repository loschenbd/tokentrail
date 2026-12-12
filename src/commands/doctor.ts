import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { envelope } from '../lib/output-format.js';
import { currentUid } from '../lib/daemon-identity.js';
import { compareVersions } from '../lib/version.js';
import { APP_NAME, MENUBAR_LABEL } from './init.js';
import { appProcessMatch, bundleVersion, runQuietly, runningVersion, type Runner } from './self-update.js';
import { getDb } from '../db/db.js';
import { isStale, readStatus, statusPath, type TrailStatus } from '../lib/status-file.js';
import { asFootprintReading, footprintLines, type FootprintReading } from '../lib/footprint.js';
import { ledgerReadings } from '../lib/trail-readings.js';
import { ledgerIssues, type TrailIssue } from '../dashboard/lib/trail-health.js';
import { ledgerVersion } from '../lib/ledger-backup.js';
import { upgradeReadings, type UpgradeReadings } from '../lib/upgrade-check.js';

// `tokentrail doctor`: checks that something is set up the way Tokentrail
// needs, and says how to fix it when it isn't.
//
// The first check: will `brew upgrade` update this install? Since Homebrew 6,
// formulae from a tap outside Homebrew's own load only once they're trusted.
// `brew install loschenbd/tokentrail/tokentrail` trusts the formula as it
// installs it, but an install from before Homebrew 6, or one that lost its
// entry, isn't trusted. Then `brew outdated` and `brew upgrade` skip it
// without a word, and the daemon never sees a new version to restart onto.
// Trust is kept per macOS account (~/.homebrew/trust.json).

export const FORMULA = 'loschenbd/tokentrail/tokentrail';
export const TAP = 'loschenbd/tokentrail';
const TAP_REMOTE = /^(?:https?:\/\/|git@)github\.com[/:]loschenbd\/homebrew-tokentrail(?:\.git)?\/?$/i;

export type BrewTrust =
  | { kind: 'not-brew' }
  | { kind: 'no-trust-support' }
  | { kind: 'trusted'; by: 'formula' | 'tap' }
  | { kind: 'untrusted' }
  | { kind: 'unknown'; reason: string };

export type BrewRun = (
  cmd: string,
  args: string[],
  env: NodeJS.ProcessEnv
) => { status: number | null; stdout: string; stderr: string };

/** The Homebrew prefix a Cellar install of tokentrail lives under, else null. */
export function brewPrefixOf(realEntry: string): string | null {
  const m = realEntry.match(/^(.*)\/Cellar\/tokentrail\/[^/]+\//);
  return m ? m[1]! : null;
}

const isTap = (entry: string): boolean => {
  const e = entry.trim().toLowerCase();
  return e === TAP || e === 'loschenbd/homebrew-tokentrail' || TAP_REMOTE.test(e);
};

const isFormula = (entry: string): boolean => {
  const e = entry.trim().toLowerCase();
  if (e === FORMULA) return true;
  const slash = e.lastIndexOf('/');
  return slash > 0 && e.slice(slash + 1) === 'tokentrail' && isTap(e.slice(0, slash));
};

/** Pure: read `brew trust --json=v1`. */
export function trustFromJson(stdout: string): BrewTrust {
  let j: unknown;
  try {
    j = JSON.parse(stdout);
  } catch {
    return { kind: 'unknown', reason: "couldn't read `brew trust --json=v1`" };
  }
  const o = j as { taps?: unknown; formulae?: unknown };
  if (!o || !Array.isArray(o.taps) || !Array.isArray(o.formulae)) {
    return { kind: 'unknown', reason: '`brew trust --json=v1` returned an unexpected shape' };
  }
  if ((o.formulae as unknown[]).some((f) => typeof f === 'string' && isFormula(f))) return { kind: 'trusted', by: 'formula' };
  if ((o.taps as unknown[]).some((t) => typeof t === 'string' && isTap(t))) return { kind: 'trusted', by: 'tap' };
  return { kind: 'untrusted' };
}

const defaultRun: BrewRun = (cmd, args, env) => {
  const r = spawnSync(cmd, args, { env, encoding: 'utf8', timeout: 20_000 });
  if (r.error) throw r.error;
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
};

export function checkBrewTrust(
  opts: { entry?: string; run?: BrewRun } = {}
): BrewTrust {
  const entry = opts.entry ?? realEntry();
  const prefix = entry ? brewPrefixOf(entry) : null;
  if (!prefix) return { kind: 'not-brew' };
  const run = opts.run ?? defaultRun;
  try {
    // The brew that installed this copy, so another prefix on PATH can't answer for it.
    const r = run(join(prefix, 'bin', 'brew'), ['trust', '--json=v1'], {
      ...process.env,
      HOMEBREW_NO_AUTO_UPDATE: '1',
      HOMEBREW_NO_ENV_HINTS: '1',
    });
    if (r.status === 0) return trustFromJson(r.stdout);
    if (/unknown command/i.test(r.stderr)) return { kind: 'no-trust-support' };
    return { kind: 'unknown', reason: firstLine(r.stderr) || `brew exited ${r.status}` };
  } catch (err) {
    return { kind: 'unknown', reason: err instanceof Error ? err.message : String(err) };
  }
}

function realEntry(): string | undefined {
  const argv1 = process.argv[1];
  if (!argv1) return undefined;
  try {
    return realpathSync(argv1);
  } catch {
    return argv1;
  }
}

const firstLine = (s: string): string => s.split('\n').map((l) => l.trim()).find(Boolean) ?? '';

type CheckStatus = 'ok' | 'fail' | 'warn' | 'skip';

export function brewCheckStatus(b: BrewTrust): CheckStatus {
  switch (b.kind) {
    case 'trusted':
    case 'no-trust-support':
      return 'ok';
    case 'untrusted':
      return 'fail';
    case 'unknown':
      return 'warn';
    case 'not-brew':
      return 'skip';
  }
}

export const doctorExitCode = (b: BrewTrust, trail?: TrailCheck): number =>
  brewCheckStatus(b) === 'fail' || trail?.status === 'fail' ? 1 : 0;

// The second check: what trail health says, as the daemon wrote it to
// status.json (the same words the menu bar and the statusline show). With
// no fresh file, the ledger still holds the GitHub, Notion and pricing
// parts, so those are checked from it directly.

export type TrailCheck = {
  status: CheckStatus;
  lines: string[];
  /** When the status was written, for the heading; null without a fresh one. */
  asOf: number | null;
  result: {
    file: string;
    writtenAt: string | null;
    stale: boolean;
    state: TrailStatus['state'] | null;
    issues: TrailIssue[];
  };
};

const clockOf = (ms: number): string => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

function issueLines(issues: TrailIssue[]): string[] {
  return issues.flatMap((i) => [
    `  ${i.level === 'bad' ? '✗' : '!'} ${i.label}. ${i.detail}`,
    ...(i.fix ? [`    Fix: ${i.fix}`] : []),
  ]);
}

/** `ledger` is what the ledger says is wrong, for when there is no fresh status; null when not read. */
export function trailCheck(
  input: { path: string; status: TrailStatus | null; ledger: TrailIssue[] | null },
  now: number,
): TrailCheck {
  const { path, status } = input;
  const result = (stale: boolean, issues: TrailIssue[]): TrailCheck['result'] => ({
    file: path,
    writtenAt: status?.writtenAt ?? null,
    stale,
    state: status && !stale ? status.state : null,
    issues,
  });
  if (status && !isStale(status, now)) {
    const issues = status.issues;
    const lines = issues.length > 0 ? issueLines(issues) : [`  ✓ ${status.label}. ${status.detail ?? ''}`.trimEnd()];
    const level = issues.some((i) => i.level === 'bad') ? 'fail' : issues.length > 0 ? 'warn' : 'ok';
    return { status: level, lines, asOf: Date.parse(status.writtenAt), result: result(false, issues) };
  }
  const ledger = input.ledger ?? [];
  const head = status
    ? `  ? The daemon last wrote its status at ${clockOf(Date.parse(status.writtenAt))}; it may have stopped. ` +
      'The menu-bar app starts it, or run `tokentrail dashboard`.'
    : `  - No status file yet at ${path}: the daemon writes it once it runs (the menu-bar app starts it, or \`tokentrail dashboard\`).`;
  const fromLedger = ledger.length > 0 ? ['  From the ledger:', ...issueLines(ledger)] : ['  From the ledger: nothing failing.'];
  return {
    status: status || ledger.length > 0 ? 'warn' : 'skip',
    lines: [head, ...fromLedger],
    asOf: null,
    result: result(Boolean(status), ledger),
  };
}

// The third: what the last upgrade did. Its failures are trail-health issues
// too; this says where the backup is, which only doctor tells.

export type UpgradeCheck = UpgradeReadings & { ledger: string | null };

const mb = (bytes: number): string => `${Math.max(1, Math.round(bytes / 1_000_000)).toLocaleString('en-US')} MB`;

export function upgradeLines(u: UpgradeCheck): string[] {
  const b = u.backup;
  const backup = !b
    ? '  - No backup yet: one is made when a newer version first opens the ledger.'
    : b.error
      ? `  ! No backup before ${b.version}: ${b.error}`
      : `  ✓ The ledger from before ${b.version} is at ${b.file}${b.bytes ? ` (${mb(b.bytes)})` : ''}.`;
  const s = u.smoke;
  const smoke = !u.running
    ? '  - No version to check.'
    : s && s.version === u.running
      ? s.ok
        ? `  ✓ Smoke test passed for ${s.version}.`
        : `  ! Smoke test failed for ${s.version}: ${s.failed.map((f) => `${f.label}: ${f.detail}`).join(' ')}`
      : `  - No smoke test for ${u.running} yet: the daemon runs one a minute after it starts on a new version. \`tokentrail smoke --record\` runs it now.`;
  return [backup, smoke];
}

/** Warn when this version's smoke failed or its backup did; never a failure on its own. */
export function upgradeCheckStatus(u: UpgradeCheck): CheckStatus {
  const smokeFailed = !!u.smoke && u.smoke.version === u.running && !u.smoke.ok;
  const backupFailed = !!u.backup?.error && u.backup.version === u.running;
  return smokeFailed || backupFailed ? 'warn' : 'ok';
}

export function checkUpgrade(): UpgradeCheck | null {
  try {
    const db = getDb();
    return { ...upgradeReadings(db, runningVersion()), ledger: ledgerVersion(db) };
  } catch {
    return null;
  }
}

const TRUST_FIX = `brew trust --formula ${FORMULA}`;

function brewLines(version: string, b: BrewTrust): string[] {
  switch (b.kind) {
    case 'not-brew':
      return ['  - Not a Homebrew install; nothing to check for upgrades.'];
    case 'no-trust-support':
      return [`  ✓ This Homebrew predates tap trust, so \`brew upgrade\` updates Tokentrail ${version}.`];
    case 'trusted':
      return [
        b.by === 'formula'
          ? `  ✓ Homebrew trusts ${FORMULA}, so \`brew upgrade\` updates it.`
          : `  ✓ Homebrew trusts the ${TAP} tap, so \`brew upgrade\` updates Tokentrail.`,
      ];
    case 'untrusted':
      return [
        `  ✗ Homebrew doesn't trust ${FORMULA}.`,
        `    Since Homebrew 6, \`brew upgrade\` skips formulae from untrusted taps without`,
        `    saying so, so Tokentrail stays at ${version}. Trust is kept per macOS account.`,
        `    Fix: ${TRUST_FIX}`,
      ];
    case 'unknown':
      return [`  ? Couldn't ask Homebrew whether it trusts ${FORMULA}: ${b.reason}`];
  }
}

// The last: is the menu-bar app running? The daemon replaces it after an
// upgrade and reopens it. When that reopen fails, or the app was quit,
// nothing else says so: the total just isn't in the menu bar.

export type AppReading = {
  app: string;
  /** The LaunchAgent `tokentrail init` writes, which opens the app at login. */
  agent: boolean;
  bundle: boolean;
  version: string | null;
  running: boolean;
};

export type AppCheck = { status: CheckStatus; lines: string[]; result: AppReading };

export function appCheck(r: AppReading, install: string | null, home: string = homedir()): AppCheck {
  const shown = r.app.startsWith(`${home}/`) ? `~${r.app.slice(home.length)}` : r.app;
  const check = (status: CheckStatus, lines: string[]): AppCheck => ({ status, lines, result: r });
  if (!r.bundle) {
    return r.agent
      ? check('warn', [`  ! Its LaunchAgent is here, but ${shown} isn't.`, '    Fix: tokentrail init'])
      : check('skip', ['  - Not installed for this account; `tokentrail init` installs it.']);
  }
  if (!r.running) {
    return check('warn', ["  ! Not running. It may have been quit, or it didn't reopen after an update.", `    Fix: open ${shown}`]);
  }
  if (r.version && install && compareVersions(r.version, install) < 0) {
    return check('warn', [`  ! Running version ${r.version}, but Tokentrail is ${install}.`, '    Fix: tokentrail init']);
  }
  return check('ok', [`  ✓ Running${r.version ? `, version ${r.version}` : ''}.`]);
}

/** This account's app on this Mac; null off macOS, where there is none. */
export function checkApp(o: { home?: string; uid?: number | null; run?: Runner; platform?: NodeJS.Platform } = {}): AppReading | null {
  if ((o.platform ?? process.platform) !== 'darwin') return null;
  const home = o.home ?? homedir();
  const app = join(home, 'Applications', APP_NAME);
  const bundle = existsSync(app);
  const uid = o.uid === undefined ? currentUid() : o.uid;
  return {
    app,
    agent: existsSync(join(home, 'Library', 'LaunchAgents', `${MENUBAR_LABEL}.plist`)),
    bundle,
    version: bundle ? bundleVersion(app) : null,
    running: bundle && (o.run ?? runQuietly)('/usr/bin/pgrep', appProcessMatch(app, uid)),
  };
}

export function renderDoctor(r: {
  version: string; brew: BrewTrust; trail?: TrailCheck; upgrade?: UpgradeCheck | null;
  /** undefined: no daemon to ask (no fresh status file); null: it hasn't measured yet. */
  footprint?: FootprintReading | null;
  app?: AppCheck | null;
}): string {
  const trail = r.trail
    ? ['', `Trail health${r.trail.asOf !== null ? ` (as of ${clockOf(r.trail.asOf)})` : ''}`, ...r.trail.lines]
    : [];
  const upgrade = r.upgrade ? ['', 'Last upgrade', ...upgradeLines(r.upgrade)] : [];
  const footprint = r.footprint !== undefined ? ['', 'Footprint', ...footprintLines(r.footprint)] : [];
  const app = r.app ? ['', 'Menu-bar app', ...r.app.lines] : [];
  return ['Tokentrail doctor', '', `Install (Tokentrail ${r.version})`, ...brewLines(r.version, r.brew), ...trail, ...upgrade, ...footprint, ...app, ''].join('\n');
}

/** The daemon's own reading, from a status file it wrote lately; undefined when there's none. */
export function checkFootprint(now: number, status: TrailStatus | null = readStatus(statusPath())): FootprintReading | null | undefined {
  if (!status || isStale(status, now)) return undefined;
  return asFootprintReading(status.footprint);
}

/** The trail check against this machine: the status file, and the ledger when it's missing or stale. */
export function checkTrail(now: number): TrailCheck {
  const path = statusPath();
  const status = readStatus(path);
  let ledger: TrailIssue[] | null = null;
  if (!status || isStale(status, now)) {
    try {
      ledger = ledgerIssues(ledgerReadings(getDb(), now), now);
    } catch {
      ledger = null;
    }
  }
  return trailCheck({ path, status, ledger }, now);
}

export function runDoctor(opts: { json?: boolean } = {}): void {
  const version = runningVersion() ?? 'unknown';
  const brew = checkBrewTrust();
  const trail = checkTrail(Date.now());
  const upgrade = checkUpgrade();
  const footprint = checkFootprint(Date.now());
  const reading = checkApp();
  const app = reading ? appCheck(reading, runningVersion()) : null;
  if (opts.json) {
    const check: Record<string, unknown> = { id: 'brew-trust', status: brewCheckStatus(brew), result: brew };
    if (brew.kind === 'untrusted') check.fix = TRUST_FIX;
    const health = { id: 'trail-health', status: trail.status, result: trail.result };
    const checks: Array<Record<string, unknown>> = [check, health];
    if (upgrade) checks.push({ id: 'upgrade', status: upgradeCheckStatus(upgrade), result: upgrade });
    if (footprint !== undefined) checks.push({ id: 'footprint', status: footprint ? 'ok' : 'skip', result: footprint });
    if (app) checks.push({ id: 'menubar-app', status: app.status, result: app.result });
    console.log(JSON.stringify(envelope('doctor', { version, checks }), null, 2));
  } else {
    process.stdout.write(renderDoctor({ version, brew, trail, upgrade, footprint, app }));
  }
  process.exitCode = doctorExitCode(brew, trail);
}
