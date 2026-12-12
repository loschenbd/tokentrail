import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, parse, resolve } from 'node:path';
import {
  DAEMON_LABEL,
  MENUBAR_LABEL,
  hasOurHook,
  isOurStatusline,
  ourClaudeLinks,
  previousStatusline,
  removeHookFrom,
  tilde,
  undoStep,
  type SetupContext,
} from './setup-steps.js';
import { backupDir, isBackupsGitignore, isLedgerBackupName } from './ledger-backup.js';
import { readJson, readState } from './setup-state.js';
import { moveToTrash } from './trash.js';
import { resolveTrackerDbPath } from './tracker-db-path.js';
import { findGitRoot } from '../commands/install-hook.js';

// `tokentrail uninstall`: everything Tokentrail set up outside its own
// folders, found by looking (launchd agents, the app, ~/.claude) and from the
// manifest set-up keeps (each repo given the hook), each undone by the same
// code as `tokentrail setup <step> --undo`. Then its own data, moved to the
// Trash rather than deleted. Nothing is touched until apply.

export type UninstallSection = 'stop' | 'restore' | 'trash' | 'keep';

export type UninstallItem = {
  section: UninstallSection;
  text: string;
  detail?: string[];
  /** Absent for what stays. Lines saying what changed; throws on failure. */
  apply?: () => string[];
};

export type UninstallOptions = {
  /** Keep the ledger, settings and logs: undo only what was set up. */
  keepData?: boolean;
  /** For TRACKER_DB_PATH and TRACKER_LOG_DIR. */
  env?: NodeJS.ProcessEnv;
};

const APP_NAME = 'Tokentrail.app';

const id = (p: string): string | null => {
  try {
    const st = statSync(p);
    return `${st.dev}:${st.ino}`;
  } catch {
    return null;
  }
};

/** True when path is one of dirs or inside one (compared by inode, so case and symlinks don't matter). */
function within(path: string, dirs: Set<string>): boolean {
  let d = resolve(path);
  const { root } = parse(d);
  for (;;) {
    const i = id(d);
    if (i && dirs.has(i)) return true;
    if (d === root) return false;
    d = dirname(d);
  }
}

function plistDbPath(plist: string): string | null {
  try {
    const xml = readFileSync(plist, 'utf8');
    return /<key>TRACKER_DB_PATH<\/key>\s*<string>([^<]*)<\/string>/.exec(xml)?.[1] ?? null;
  } catch {
    return null;
  }
}

function isOurApp(bundle: string): boolean {
  const info = join(bundle, 'Contents', 'Info.plist');
  try {
    return readFileSync(info, 'utf8').includes(MENUBAR_LABEL);
  } catch {
    return false;
  }
}

/**
 * Every repo settings file that may hold the session-end hook: the ones the
 * manifest names, the repo of each folder in the session-end log (the hook
 * only writes there from repos it's in, so this finds installs older than
 * the manifest), and the repo this runs from. Only files that exist, once each.
 */
function hookFiles(ctx: SetupContext, logFile: string): string[] {
  const candidates = Object.keys(readState(ctx).hooks ?? {});
  const add = (dir: string) => {
    const repo = findGitRoot(dir);
    if (repo) candidates.push(join(repo, '.claude', 'settings.json'));
  };
  if (existsSync(logFile)) {
    const cwds = new Set<string>();
    for (const line of readFileSync(logFile, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const v = JSON.parse(line) as { cwd?: unknown };
        if (typeof v.cwd === 'string') cwds.add(v.cwd);
      } catch {
        /* a torn line */
      }
    }
    for (const c of cwds) add(c);
  }
  add(ctx.cwd);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const f of candidates) {
    const i = id(f);
    if (!i || seen.has(i)) continue;
    seen.add(i);
    out.push(f);
  }
  return out.sort();
}

// The copies made before each upgrade sit in backups/ beside the ledger and
// hold everything it does, prompts included, so they leave with it. Only
// Tokentrail's own files are taken: the folder goes too when they're all it
// holds (with the .gitignore the backup step writes, and Finder's .DS_Store),
// and anything else in it stays.
function ledgerBackups(dbPath: string): string[] {
  const dir = backupDir(dbPath);
  let names: string[];
  try {
    if (!statSync(dir).isDirectory()) return [];
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const ours = names.filter(isLedgerBackupName);
  if (!ours.length) return [];
  const others = names.filter((n) => !isLedgerBackupName(n) && n !== '.DS_Store' && !isBackupsGitignore(join(dir, n)));
  return others.length ? ours.map((n) => join(dir, n)) : [dir];
}

export function planUninstall(ctx: SetupContext, opts: UninstallOptions = {}): UninstallItem[] {
  const env = opts.env ?? process.env;
  const t = (p: string) => tilde(ctx, p);
  const agents = join(ctx.home, 'Library', 'LaunchAgents');
  const daemonPlist = join(agents, `${DAEMON_LABEL}.plist`);
  const appPlist = join(agents, `${MENUBAR_LABEL}.plist`);
  const appBundle = join(ctx.home, 'Applications', APP_NAME);
  const claudeSettings = join(ctx.home, '.claude', 'settings.json');
  const logFile = env.TRACKER_LOG_DIR
    ? join(env.TRACKER_LOG_DIR, 'session-hooks.jsonl')
    : join(ctx.home, '.claude-cost-tracker', 'session-hooks.jsonl');
  // Read before the daemon's plist goes: it names the ledger the daemon used.
  const dbPath = plistDbPath(daemonPlist) ?? resolveTrackerDbPath(env, ctx.home, ctx.cwd);
  const items: UninstallItem[] = [];

  // ── What runs: the app, then the daemon it reads from ──
  const appOurs = existsSync(appBundle) && isOurApp(appBundle);
  if (existsSync(appPlist) || appOurs) {
    const parts = ['quit'];
    if (existsSync(appPlist)) parts.push(`${t(appPlist)} deleted`);
    if (appOurs) parts.push(`${t(appBundle)} to the Trash`);
    items.push({ section: 'stop', text: `Menu-bar app: ${parts.join(', ')}`, apply: () => undoStep('app', ctx) });
  }
  if (existsSync(appBundle) && !appOurs) {
    items.push({ section: 'keep', text: `${t(appBundle)}: it isn't Tokentrail's menu-bar app` });
  }
  // Set below, once it's known whether the ledger goes to the Trash too.
  let ledgerGoes = false;
  if (existsSync(daemonPlist)) {
    items.push({
      section: 'stop',
      text: `Daemon: stopped, ${t(daemonPlist)} deleted`,
      apply: () => undoStep('daemon', ctx).map((l) => (ledgerGoes ? l.replace(/ The ledger is untouched\.$/, '') : l)),
    });
  }

  // ── Claude Code's settings and the repos ──
  const claude = readJson(claudeSettings);
  if (!claude.ok) {
    items.push({ section: 'keep', text: `${t(claudeSettings)}: it isn't valid JSON, so its statusline is left alone` });
  } else if (isOurStatusline(claude.value?.statusLine)) {
    const prev = previousStatusline(readState(ctx).statusline, claude.value?.statusLine);
    const cmd = prev && typeof prev === 'object' ? (prev as Record<string, unknown>).command : undefined;
    items.push({
      section: 'restore',
      text: `Statusline in ${t(claudeSettings)}: ${
        typeof cmd === 'string' ? `your previous one comes back (${cmd})` : 'taken out; there was none before'
      }`,
      apply: () => undoStep('statusline', ctx),
    });
  }
  const links = ourClaudeLinks(ctx);
  if (links.length > 0) {
    items.push({
      section: 'restore',
      text: `Skill and command links in ${t(join(ctx.home, '.claude'))}`,
      detail: links.map(t),
      apply: () => undoStep('skills', ctx),
    });
  }
  for (const file of hookFiles(ctx, logFile)) {
    const r = readJson(file);
    if (!r.ok) {
      items.push({
        section: 'keep',
        text: `${t(file)}: it isn't valid JSON, so it's left alone. If it has Tokentrail's session-end hook, take that out by hand`,
      });
    } else if (hasOurHook(r.value)) {
      items.push({ section: 'restore', text: `Session-end hook in ${t(file)}`, apply: () => removeHookFrom(ctx, file) });
    }
  }

  // ── Tokentrail's own data ──
  // A folder goes to the Trash only when it's Tokentrail's own: one of the
  // places it keeps data, or one named for it. TOKENTRAIL_SETTINGS_DIR and
  // TRACKER_DB_PATH can point anywhere, and ~/Library is never Tokentrail's.
  const home = resolve(ctx.home);
  const ownFolders = new Set(
    [
      join(home, 'Library', 'Application Support', 'Tokentrail'),
      join(home, 'Library', 'Application Support', 'tokentrail'),
      join(home, '.config', 'tokentrail'),
      join(home, '.claude-cost-tracker'),
    ].map((p) => resolve(p))
  );
  const movable = (p: string): boolean => {
    const r = resolve(p);
    if (r === home || home.startsWith(r + '/') || r === parse(r).root) return false;
    let dir: boolean;
    try {
      dir = statSync(r).isDirectory();
    } catch {
      return false;
    }
    return !dir || ownFolders.has(r) || /tokentrail/i.test(basename(r));
  };
  const data: Array<{ path: string; what: string; files?: string[] }> = [];
  // On a default (case-insensitive) Mac volume the first two are one folder.
  const seenDirs = new Set<string>();
  for (const [dir, what] of [
    [ctx.settingsDir, 'settings and backups'],
    [join(ctx.home, 'Library', 'Application Support', 'tokentrail'), "Tokentrail's folder"],
    [join(ctx.home, '.config', 'tokentrail'), 'your Tokentrail config'],
  ] as const) {
    const i = id(dir);
    if (!i || seenDirs.has(i)) continue;
    seenDirs.add(i);
    data.push({ path: dir, what });
  }
  if (existsSync(dbPath) && statSync(dbPath).isFile()) {
    // The innermost folder that holds it, when one holds another.
    const holder = data
      .filter((d) => within(dbPath, new Set([id(d.path)!])))
      .sort((a, b) => resolve(b.path).length - resolve(a.path).length)[0];
    if (!holder) {
      const backups = ledgerBackups(dbPath);
      data.push({
        path: dbPath,
        what: backups.length ? 'the ledger, with its upgrade backups' : 'the ledger',
        files: [dbPath, `${dbPath}-wal`, `${dbPath}-shm`, ...backups],
      });
    }
    else if (holder.what === 'settings and backups') holder.what = 'the ledger, settings and backups';
    else if (holder.what === "Tokentrail's folder") holder.what = 'the ledger';
    else holder.what += ', with the ledger';
  }
  if (env.TRACKER_LOG_DIR) {
    if (existsSync(logFile)) data.push({ path: logFile, what: 'the session-end log' });
  } else if (existsSync(dirname(logFile))) {
    data.push({ path: dirname(logFile), what: 'the session-end log' });
  }
  const daemonLog = join(ctx.home, 'Library', 'Logs', 'tokentrail-daemon.log');
  if (existsSync(daemonLog)) data.push({ path: daemonLog, what: "the daemon's log" });
  for (const lib of ['Caches', 'HTTPStorages']) {
    const p = join(ctx.home, 'Library', lib, MENUBAR_LABEL);
    if (existsSync(p)) data.push({ path: p, what: "the menu-bar app's cache" });
  }
  const prefs = existsSync(join(ctx.home, 'Library', 'Preferences', `${MENUBAR_LABEL}.plist`));

  for (const d of data) {
    const label = `${t(d.path)} (${d.what})`;
    if (findGitRoot(d.path)) {
      items.push({ section: 'keep', text: `${label}: it's inside a git checkout, so it stays` });
    } else if (opts.keepData) {
      items.push({ section: 'keep', text: `${label}, as --keep-data asks` });
    } else if (!movable(d.path)) {
      items.push({ section: 'keep', text: `${label}: it isn't a folder of Tokentrail's own, so it stays; take Tokentrail's files out of it by hand` });
    } else {
      const files = d.files ?? [d.path];
      if (d.what.includes('ledger')) ledgerGoes = true;
      items.push({
        section: 'trash',
        text: label,
        apply: () =>
          files.filter((f) => existsSync(f)).map((f) => {
            moveToTrash(ctx.home, f);
            return `Moved ${t(f)} to the Trash.`;
          }),
      });
    }
  }
  if (prefs) {
    const text = `The menu-bar app's preferences (defaults delete ${MENUBAR_LABEL})`;
    if (opts.keepData) items.push({ section: 'keep', text: `${text.replace(/ \(.*\)$/, '')}, as --keep-data asks` });
    else
      items.push({
        section: 'trash',
        text,
        apply: () => {
          try {
            ctx.run('/usr/bin/defaults', ['delete', MENUBAR_LABEL]);
          } catch {
            /* already gone */
          }
          return ["Deleted the menu-bar app's preferences."];
        },
      });
  }
  items.push({ section: 'keep', text: `Claude Code's transcripts in ${t(join(ctx.home, '.claude', 'projects'))}: Tokentrail only read them` });
  return items;
}

const HEADINGS: Record<UninstallSection, string> = {
  stop: 'Stops and deletes',
  restore: 'Takes out of your settings',
  trash: 'Moves to the Trash (your data; --keep-data keeps it)',
  keep: 'Stays',
};

export function renderUninstallPlan(items: UninstallItem[], _ctx: SetupContext): string[] {
  const acting = items.some((i) => i.apply);
  const lines = [
    acting
      ? 'Tokentrail uninstall: everything it set up on this Mac, and what happens to each.'
      : "Nothing of Tokentrail's is set up on this Mac.",
  ];
  for (const section of ['stop', 'restore', 'trash', 'keep'] as const) {
    const these = items.filter((i) => i.section === section);
    if (these.length === 0) continue;
    lines.push('', HEADINGS[section]);
    for (const i of these) {
      lines.push(`  · ${i.text}`);
      for (const d of i.detail ?? []) lines.push(`      ${d}`);
    }
  }
  return lines;
}

/**
 * Apply each item in order. One that fails is reported and the rest go on,
 * except the data: after any failure it stays where it is, with the manifest,
 * so a second run can finish.
 */
export function applyUninstall(items: UninstallItem[]): { lines: string[]; failures: string[] } {
  const lines: string[] = [];
  const failures: string[] = [];
  let trashed = false;
  for (const item of items) {
    if (!item.apply) continue;
    if (item.section === 'trash' && failures.length > 0) continue;
    try {
      lines.push(...item.apply());
      if (item.section === 'trash') trashed = true;
    } catch (err) {
      failures.push(`${item.text}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (failures.length > 0 && items.some((i) => i.section === 'trash' && i.apply)) {
    lines.push('Something above could not be undone, so your data stays where it is for now. Fix it, then run tokentrail uninstall again.');
  }
  // The backups those steps made went to the Trash with Tokentrail's folder.
  return { lines: trashed ? lines.filter((l) => !l.startsWith('Backup: ')) : lines, failures };
}
