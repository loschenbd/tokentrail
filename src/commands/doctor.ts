import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { envelope } from '../lib/output-format.js';
import { runningVersion } from './self-update.js';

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

export const doctorExitCode = (b: BrewTrust): number => (brewCheckStatus(b) === 'fail' ? 1 : 0);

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

export function renderDoctor(r: { version: string; brew: BrewTrust }): string {
  return ['Tokentrail doctor', '', `Install (Tokentrail ${r.version})`, ...brewLines(r.version, r.brew), ''].join('\n');
}

export function runDoctor(opts: { json?: boolean } = {}): void {
  const version = runningVersion() ?? 'unknown';
  const brew = checkBrewTrust();
  if (opts.json) {
    const check: Record<string, unknown> = { id: 'brew-trust', status: brewCheckStatus(brew), result: brew };
    if (brew.kind === 'untrusted') check.fix = TRUST_FIX;
    console.log(JSON.stringify(envelope('doctor', { version, checks: [check] }), null, 2));
  } else {
    process.stdout.write(renderDoctor({ version, brew }));
  }
  process.exitCode = doctorExitCode(brew);
}
