import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// What set-up remembers between runs, in Tokentrail's own settings folder
// (setup-state.json): the statusline it replaced, every repo settings file it
// put the session-end hook in, and whether plan limits were chosen on purpose.
// It doubles as the install manifest: `tokentrail uninstall` reads it to find
// each repo, and puts the copies kept here back.

export function readJson(path: string): { ok: true; value: Record<string, unknown> | null } | { ok: false } {
  if (!existsSync(path)) return { ok: true, value: null };
  try {
    const raw = readFileSync(path, 'utf8').trim();
    if (!raw) return { ok: true, value: {} };
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? { ok: true, value: v as Record<string, unknown> } : { ok: false };
  } catch {
    return { ok: false };
  }
}

/**
 * backup: a copy of the file from before Tokentrail changed it. null: Tokentrail
 * created the file. Absent: not known (the change came from a version that kept
 * no copy, or the file already had the hook).
 */
export type Saved = { backup?: string | null };
export type SetupState = {
  statusline?: Saved & { previous: unknown };
  /** Per settings file the hook was added to. */
  hooks?: Record<string, Saved>;
  limitsChoice?: boolean;
};

/** Where the state and its backups live, and the clock for backup names. */
export type StateDir = { settingsDir: string; now?: () => Date };

export function readState(ctx: Pick<StateDir, 'settingsDir'>): SetupState {
  const r = readJson(join(ctx.settingsDir, 'setup-state.json'));
  return r.ok && r.value ? (r.value as SetupState) : {};
}

export function writeState(ctx: Pick<StateDir, 'settingsDir'>, s: SetupState): void {
  mkdirSync(ctx.settingsDir, { recursive: true });
  writeFileSync(join(ctx.settingsDir, 'setup-state.json'), JSON.stringify(s, null, 2) + '\n');
}

/** Copy a file into Tokentrail's backups folder before changing it. */
export function backupFile(ctx: StateDir, file: string, label: string): string | null {
  if (!existsSync(file)) return null;
  const dir = join(ctx.settingsDir, 'backups');
  mkdirSync(dir, { recursive: true });
  const stamp = (ctx.now?.() ?? new Date()).toISOString().replace(/[:.]/g, '-');
  // Never over an earlier backup: undo backs up again, and two runs can share a millisecond.
  let dest = join(dir, `${label}-${stamp}.json`);
  for (let n = 2; existsSync(dest); n++) dest = join(dir, `${label}-${stamp}-${n}.json`);
  copyFileSync(file, dest);
  return dest;
}

/**
 * Note a repo settings file the hook is in. "adding": the hook is about to be
 * written, so a copy of the file as it is now (or null, if it doesn't exist
 * yet) lets uninstall put it back exactly. "present": the hook was already
 * there, from an older install. An existing record is kept as it is.
 */
export function recordHookFile(ctx: StateDir, file: string, how: 'adding' | 'present'): void {
  const state = readState(ctx);
  if (state.hooks && Object.hasOwn(state.hooks, file)) return;
  const saved: Saved = how === 'adding' ? { backup: backupFile(ctx, file, 'repo-claude-settings') } : {};
  writeState(ctx, { ...state, hooks: { ...state.hooks, [file]: saved } });
}
