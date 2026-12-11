import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { readSettings } from './settings.js';
import { setSwitch } from './network.js';
import { findGitRoot } from '../commands/install-hook.js';
import { defaultTemplatesDir } from '../commands/install-skills.js';
import { statuslineSettings } from '../commands/statusline.js';

// The set-up steps: each change Tokentrail can make outside its own folder,
// offered one at a time. A step's plan says what it writes, what it runs,
// why, and the command that undoes it; nothing is written until apply().
// `tokentrail init` still does them all at once with the same installers.

export type StepId = 'daemon' | 'app' | 'limits' | 'statusline' | 'skills' | 'hook';
export const STEP_IDS: readonly StepId[] = ['daemon', 'app', 'limits', 'statusline', 'skills', 'hook'];

export type StepState = 'done' | 'todo' | 'unavailable';

export type StepPlan = {
  id: StepId;
  title: string;
  /** The yes/no question, e.g. "Install the daemon?" */
  ask: string;
  why: string;
  writes: string[];
  runs: string[];
  /** Anything it reads or sends that a person would want named first. */
  reads: string[];
  /** Extra lines shown under the plan (the exact JSON a step writes). */
  detail: string[];
  undo: string;
  state: StepState;
  /** Why it's unavailable, or what "done" means here. */
  note?: string;
};

export type SetupContext = {
  home: string;
  cwd: string;
  /** Package root: the templates and the built menu-bar app live under it. */
  repoRoot: string;
  /** The tokentrail command the statusline runs. */
  bin: string;
  settingsDir: string;
  /** Runs launchctl and pkill. Tests pass a recorder. */
  run: (file: string, args: string[]) => void;
  /** The installers `tokentrail init` uses. Tests pass fakes. */
  install: { daemon(): void; app(): void; skills(): void; hook(repo: string): void };
  now?: () => Date;
};

export const DAEMON_LABEL = 'com.tokentrail.daemon';
export const MENUBAR_LABEL = 'com.benjaminloschen.tokentrail.menubar';
const APP_NAME = 'Tokentrail.app';
const APP_SRC_REL = join('scripts', 'menubar-native', 'dist', APP_NAME);
const KEYCHAIN_ITEM = 'Claude Code-credentials';

const paths = (ctx: SetupContext) => ({
  daemonPlist: join(ctx.home, 'Library', 'LaunchAgents', `${DAEMON_LABEL}.plist`),
  daemonLog: join(ctx.home, 'Library', 'Logs', 'tokentrail-daemon.log'),
  appPlist: join(ctx.home, 'Library', 'LaunchAgents', `${MENUBAR_LABEL}.plist`),
  appBundle: join(ctx.home, 'Applications', APP_NAME),
  appSrc: join(ctx.repoRoot, APP_SRC_REL),
  claudeSettings: join(ctx.home, '.claude', 'settings.json'),
  backups: join(ctx.settingsDir, 'backups'),
});

/** `~/…` for paths under home, so plans read the way people type them. */
export function tilde(ctx: SetupContext, p: string): string {
  return p === ctx.home ? '~' : p.startsWith(ctx.home + '/') ? '~' + p.slice(ctx.home.length) : p;
}

const undoCmd = (id: StepId) => `tokentrail setup ${id} --undo`;

// ── Raw reads (no defaults merged in) ───────────────────────────────────

function readJson(path: string): { ok: true; value: Record<string, unknown> | null } | { ok: false } {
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

// What set-up remembers between runs: the statusline it replaced, and
// whether plan limits were chosen on purpose. settings.json can't say the
// latter: saving any setting writes every default, claudeLimits included.
type Saved = { backup: string | null };
type SetupState = {
  statusline?: Saved & { previous: unknown };
  /** Per settings file the hook was added to. */
  hooks?: Record<string, Saved>;
  limitsChoice?: boolean;
};

function readState(ctx: Pick<SetupContext, 'settingsDir'>): SetupState {
  const r = readJson(join(ctx.settingsDir, 'setup-state.json'));
  return r.ok && r.value ? (r.value as SetupState) : {};
}

function writeState(ctx: Pick<SetupContext, 'settingsDir'>, s: SetupState): void {
  mkdirSync(ctx.settingsDir, { recursive: true });
  writeFileSync(join(ctx.settingsDir, 'setup-state.json'), JSON.stringify(s, null, 2) + '\n');
}

/** Note that plan limits were turned on or off on purpose (set-up or `tokentrail network`). */
export function recordLimitsChoice(settingsDir: string, on: boolean): void {
  writeState({ settingsDir }, { ...readState({ settingsDir }), limitsChoice: on });
}

const limitsChosen = (ctx: SetupContext): boolean => typeof readState(ctx).limitsChoice === 'boolean';

/** Copy a file into Tokentrail's backups folder before changing it. */
export function backupFile(ctx: SetupContext, file: string, label: string): string | null {
  if (!existsSync(file)) return null;
  const dir = paths(ctx).backups;
  mkdirSync(dir, { recursive: true });
  const stamp = (ctx.now?.() ?? new Date()).toISOString().replace(/[:.]/g, '-');
  // Never over an earlier backup: undo backs up again, and two runs can share a millisecond.
  let dest = join(dir, `${label}-${stamp}.json`);
  for (let n = 2; existsSync(dest); n++) dest = join(dir, `${label}-${stamp}-${n}.json`);
  copyFileSync(file, dest);
  return dest;
}

// Written in place, not via rename: a settings.json that's a symlink into a
// dotfiles repo stays a symlink.
function writeJsonInPlace(file: string, value: Record<string, unknown>): void {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
}

/** JSON with object keys sorted, to compare two settings regardless of order. */
function canon(v: unknown): string {
  return JSON.stringify(v, (_k, x: unknown) =>
    x && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : x
  );
}

/**
 * Put a settings file back. If nothing else in it changed since set-up wrote
 * it, the backup goes back byte for byte; if set-up created the file and it
 * would now be empty, it's deleted; otherwise only set-up's key changes.
 */
function restoreJson(file: string, restored: Record<string, unknown>, saved: Saved | undefined): void {
  if (saved?.backup && existsSync(saved.backup)) {
    const b = readJson(saved.backup);
    if (b.ok && canon(b.value ?? {}) === canon(restored)) {
      writeFileSync(file, readFileSync(saved.backup));
      return;
    }
  }
  if (saved && saved.backup === null && Object.keys(restored).length === 0) {
    unlinkSync(file);
    return;
  }
  writeJsonInPlace(file, restored);
}

// ── Statusline ──────────────────────────────────────────────────────────

export function isOurStatusline(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const cmd = (value as Record<string, unknown>).command;
  return typeof cmd === 'string' && /tokentrail['"]?\s+statusline\b/.test(cmd);
}

// ── Stop hook ───────────────────────────────────────────────────────────

type HookEntry = { type?: unknown; command?: unknown };
type HookGroup = { matcher?: unknown; hooks?: HookEntry[] };

const isOurHook = (h: HookEntry): boolean =>
  h.type === 'command' && typeof h.command === 'string' && h.command.includes('tokentrail') && h.command.endsWith('session-end.sh');

function stopGroups(settings: Record<string, unknown> | null): HookGroup[] {
  const hooks = settings?.hooks;
  if (!hooks || typeof hooks !== 'object') return [];
  const stop = (hooks as Record<string, unknown>).Stop;
  return Array.isArray(stop) ? (stop as HookGroup[]) : [];
}

function hasOurHook(settings: Record<string, unknown> | null): boolean {
  return stopGroups(settings).some((g) => Array.isArray(g.hooks) && g.hooks.some(isOurHook));
}

/** The settings with Tokentrail's Stop hook taken out, empty groups and keys dropped. */
export function withoutOurHook(settings: Record<string, unknown>): Record<string, unknown> {
  const out = structuredClone(settings);
  const hooks = out.hooks as Record<string, unknown> | undefined;
  if (!hooks || !Array.isArray(hooks.Stop)) return out;
  const groups = (hooks.Stop as HookGroup[])
    .map((g) => (Array.isArray(g.hooks) ? { ...g, hooks: g.hooks.filter((h) => !isOurHook(h)) } : g))
    .filter((g) => !Array.isArray(g.hooks) || g.hooks.length > 0);
  if (groups.length > 0) hooks.Stop = groups;
  else delete hooks.Stop;
  if (Object.keys(hooks).length === 0) delete out.hooks;
  return out;
}

// ── Skills ──────────────────────────────────────────────────────────────

type SkillLink = { src: string; dst: string };

function skillLinks(ctx: SetupContext): SkillLink[] {
  const templates = defaultTemplatesDir(ctx.repoRoot);
  const out: SkillLink[] = [];
  for (const [sub, into] of [['skills', 'skills'], ['commands', 'commands']] as const) {
    const dir = join(templates, sub);
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir).sort()) {
      out.push({ src: join(dir, name), dst: join(ctx.home, '.claude', into, name) });
    }
  }
  return out;
}

/** A link at dst that points at src, or into another Tokentrail install's templates. */
function ourLink(l: SkillLink): boolean {
  try {
    if (!lstatSync(l.dst).isSymbolicLink()) return false;
    const target = readlinkSync(l.dst);
    return target === l.src || /tokentrail.*\/templates\/(skills|commands)\//.test(target);
  } catch {
    return false;
  }
}

// ── Plans ───────────────────────────────────────────────────────────────

export function planStep(id: StepId, ctx: SetupContext): StepPlan {
  const p = paths(ctx);
  switch (id) {
    case 'daemon': {
      const limitsNote = limitsChosen(ctx)
        ? []
        : [`${tilde(ctx, join(ctx.settingsDir, 'settings.json'))}: plan limits off (network.claudeLimits = false) until you turn them on`];
      return {
        id,
        title: 'Background daemon',
        ask: 'Install the daemon?',
        why: 'Keeps the ledger current: reads new transcript lines every minute and serves the dashboard, menu-bar app and statusline on 127.0.0.1. Starts at login.',
        writes: [`${tilde(ctx, p.daemonPlist)} (a launchd agent)`, `${tilde(ctx, p.daemonLog)} (its log)`, ...limitsNote],
        runs: [`launchctl load ${tilde(ctx, p.daemonPlist)}`],
        reads: [],
        detail: [],
        undo: `${undoCmd(id)}: stops it and deletes the plist. The ledger stays.`,
        state: existsSync(p.daemonPlist) ? 'done' : 'todo',
      };
    }
    case 'app': {
      const built = existsSync(p.appSrc);
      const installed = existsSync(p.appPlist) || existsSync(p.appBundle);
      return {
        id,
        title: 'Menu-bar app',
        ask: 'Install the menu-bar app?',
        why: "Shows today's estimated spend in the menu bar, read from the daemon. Starts at login.",
        writes: [`${tilde(ctx, p.appBundle)} (copied from ${tilde(ctx, p.appSrc)})`, `${tilde(ctx, p.appPlist)} (a launchd agent)`],
        runs: [`launchctl load ${tilde(ctx, p.appPlist)}`],
        reads: [],
        detail: [],
        undo: `${undoCmd(id)}: quits it, deletes the plist and moves the app to the Trash.`,
        state: installed ? 'done' : built ? 'todo' : 'unavailable',
        ...(installed || built
          ? {}
          : {
              note:
                'No built app here. Homebrew builds it during install when the Xcode Command Line Tools are present ' +
                '(xcode-select --install, then brew reinstall tokentrail). From a checkout: scripts/menubar-native/build.sh.',
            }),
      };
    }
    case 'limits': {
      let on = false;
      let offline = false;
      try {
        const s = readSettings();
        on = s.network.claudeLimits;
        offline = s.network.offline;
      } catch {
        /* unreadable settings: treat as off */
      }
      // On by default, but nothing reads them without the daemon, and the
      // daemon step turns them off before it starts unless they were chosen.
      // So on a new Mac they count as not set up yet.
      if (on && !limitsChosen(ctx) && !existsSync(p.daemonPlist)) on = false;
      return {
        id,
        title: 'Plan limits',
        ask: 'Turn on plan limits?',
        why: "Adds your Claude plan's 5-hour and weekly usage to the menu-bar app, statusline and dashboard.",
        writes: [`${tilde(ctx, join(ctx.settingsDir, 'settings.json'))}: network.claudeLimits = true`],
        runs: [],
        reads: [
          `The "${KEYCHAIN_ITEM}" item in your login Keychain: the sign-in Claude Code saved. macOS may ask once whether to allow it.`,
          'Sends that token to api.anthropic.com every few minutes while the daemon runs. Nothing else goes with it.',
        ],
        detail: [],
        undo: `${undoCmd(id)} (the same as tokentrail network claude-limits off).`,
        state: on ? 'done' : 'todo',
        ...(offline ? { note: 'Tokentrail is offline, so limits stay off until it isn\'t, even when turned on.' } : {}),
      };
    }
    case 'statusline': {
      const r = readJson(p.claudeSettings);
      const existing = r.ok ? r.value?.statusLine ?? null : null;
      const next = statuslineSettings(ctx.bin, existing);
      const chained = existing !== null && !isOurStatusline(existing);
      return {
        id,
        title: 'Claude Code statusline',
        ask: 'Add the statusline?',
        why: "Adds a line under Claude Code's prompt: today, this session, the feature, the weekly pace and the cache.",
        writes: [
          `${tilde(ctx, p.claudeSettings)}: the "statusLine" key only${chained ? '. Your current statusline keeps running, with Tokentrail\'s line under it' : ''}`,
          `A copy of that file first, in ${tilde(ctx, p.backups)}`,
        ],
        runs: [],
        reads: [],
        detail: JSON.stringify({ statusLine: next }, null, 2).split('\n'),
        undo: `${undoCmd(id)}: puts back the statusLine you had${existing === null ? ' (none)' : ''}.`,
        state: !r.ok ? 'unavailable' : isOurStatusline(existing) ? 'done' : 'todo',
        ...(!r.ok ? { note: `${tilde(ctx, p.claudeSettings)} isn't valid JSON, so Tokentrail leaves it alone.` } : {}),
      };
    }
    case 'skills': {
      const links = skillLinks(ctx);
      const linked = links.filter(ourLink).length;
      return {
        id,
        title: 'Claude Code skill and commands',
        ask: 'Link the skill and commands?',
        why: 'Lets Claude Code answer spend questions itself: the tokentrail-spend skill and the /today, /rollup and /anomalies commands.',
        writes: [...links.map((l) => `${tilde(ctx, l.dst)} (a link)`), 'Files already at those names are left alone.'],
        runs: [],
        reads: [],
        detail: [],
        undo: `${undoCmd(id)}: removes those links.`,
        state: links.length === 0 ? 'unavailable' : linked === links.length ? 'done' : 'todo',
        ...(links.length === 0 ? { note: 'No templates folder found in this install.' } : {}),
      };
    }
    case 'hook': {
      const repo = findGitRoot(ctx.cwd);
      const file = repo ? join(repo, '.claude', 'settings.json') : '';
      const r = repo ? readJson(file) : { ok: true as const, value: null };
      return {
        id,
        title: 'Session-end hook (this repo)',
        ask: 'Add the hook to this repo?',
        why: 'Records the branch each Claude Code session ended on, so sessions that switch branches are credited to the right one.',
        writes: repo
          ? [
              `${tilde(ctx, file)}: one entry under hooks.Stop`,
              `A copy of that file first, in ${tilde(ctx, p.backups)}`,
              'At each session end, a line in ~/.claude-cost-tracker/session-hooks.jsonl',
            ]
          : [],
        runs: [],
        reads: [],
        detail: [],
        undo: `${undoCmd(id)} in the same repo: removes that entry.`,
        state: !repo || !r.ok ? 'unavailable' : hasOurHook(r.value) ? 'done' : 'todo',
        ...(!repo
          ? { note: 'Not inside a git repo. Run tokentrail setup hook --apply from a repo you use Claude Code in.' }
          : !r.ok
            ? { note: `${tilde(ctx, file)} isn't valid JSON, so Tokentrail leaves it alone.` }
            : {}),
      };
    }
  }
}

export function planAll(ctx: SetupContext): StepPlan[] {
  return STEP_IDS.map((id) => planStep(id, ctx));
}

// ── Apply and undo ──────────────────────────────────────────────────────

/** Lines saying what changed. Throws when the step can't run here. */
export function applyStep(id: StepId, ctx: SetupContext): string[] {
  const plan = planStep(id, ctx);
  if (plan.state === 'unavailable') throw new Error(plan.note ?? `${plan.title} isn't available here.`);
  const p = paths(ctx);
  switch (id) {
    case 'daemon': {
      const out: string[] = [];
      // Before the daemon starts, so its first tick never reads the Keychain.
      if (!limitsChosen(ctx)) {
        setSwitch('claude-limits', false);
        out.push('Plan limits are off until you turn them on (tokentrail setup limits).');
      }
      ctx.install.daemon();
      return out;
    }
    case 'app':
      ctx.install.app();
      return [];
    case 'limits':
      setSwitch('claude-limits', true);
      recordLimitsChoice(ctx.settingsDir, true);
      return ['Plan limits on. The daemon reads them within a few minutes.'];
    case 'statusline': {
      const r = readJson(p.claudeSettings);
      if (!r.ok) throw new Error(plan.note);
      const settings = r.value ?? {};
      const previous = settings.statusLine ?? null;
      if (isOurStatusline(previous)) return [];
      const backup = backupFile(ctx, p.claudeSettings, 'claude-settings');
      writeState(ctx, { ...readState(ctx), statusline: { previous, backup } });
      writeJsonInPlace(p.claudeSettings, { ...settings, statusLine: statuslineSettings(ctx.bin, previous) });
      return [`Wrote statusLine to ${tilde(ctx, p.claudeSettings)}.`, ...(backup ? [`Backup: ${tilde(ctx, backup)}`] : [])];
    }
    case 'skills':
      ctx.install.skills();
      return [];
    case 'hook': {
      const repo = findGitRoot(ctx.cwd)!;
      const file = join(repo, '.claude', 'settings.json');
      const backup = backupFile(ctx, file, 'repo-claude-settings');
      const state = readState(ctx);
      writeState(ctx, { ...state, hooks: { ...state.hooks, [file]: { backup } } });
      ctx.install.hook(repo);
      return backup ? [`Backup: ${tilde(ctx, backup)}`] : [];
    }
  }
}

export function undoStep(id: StepId, ctx: SetupContext): string[] {
  const p = paths(ctx);
  const quiet = (file: string, args: string[]) => {
    try {
      ctx.run(file, args);
    } catch {
      /* not loaded or not running: nothing to stop */
    }
  };
  switch (id) {
    case 'daemon': {
      if (!existsSync(p.daemonPlist)) return ['The daemon isn\'t installed.'];
      quiet('/bin/launchctl', ['unload', p.daemonPlist]);
      unlinkSync(p.daemonPlist);
      return [`Stopped the daemon and deleted ${tilde(ctx, p.daemonPlist)}. The ledger is untouched.`];
    }
    case 'app': {
      const out: string[] = [];
      quiet('/usr/bin/pkill', ['-f', `${APP_NAME}/Contents/MacOS/Tokentrail`]);
      if (existsSync(p.appPlist)) {
        quiet('/bin/launchctl', ['unload', p.appPlist]);
        unlinkSync(p.appPlist);
        out.push(`Deleted ${tilde(ctx, p.appPlist)}.`);
      }
      if (existsSync(p.appBundle)) {
        const info = join(p.appBundle, 'Contents', 'Info.plist');
        const ours = existsSync(info) && readFileSync(info, 'utf8').includes(MENUBAR_LABEL);
        if (ours) {
          const trash = join(ctx.home, '.Trash');
          mkdirSync(trash, { recursive: true });
          let dest = join(trash, APP_NAME);
          for (let n = 2; existsSync(dest); n++) dest = join(trash, `Tokentrail ${n}.app`);
          renameSync(p.appBundle, dest);
          out.push(`Moved ${tilde(ctx, p.appBundle)} to the Trash.`);
        } else {
          out.push(`Left ${tilde(ctx, p.appBundle)} alone: it isn't Tokentrail's menu-bar app.`);
        }
      }
      return out.length > 0 ? out : ['The menu-bar app isn\'t installed.'];
    }
    case 'limits':
      setSwitch('claude-limits', false);
      recordLimitsChoice(ctx.settingsDir, false);
      return ['Plan limits off. The daemon stops reading the Keychain.'];
    case 'statusline': {
      const r = readJson(p.claudeSettings);
      if (!r.ok) throw new Error(`${tilde(ctx, p.claudeSettings)} isn't valid JSON, so Tokentrail leaves it alone.`);
      const settings = r.value ?? {};
      if (!isOurStatusline(settings.statusLine)) return ['The statusline isn\'t Tokentrail\'s, so it stays as it is.'];
      const state = readState(ctx);
      const backup = backupFile(ctx, p.claudeSettings, 'claude-settings');
      const next = { ...settings };
      const previous = state.statusline ? state.statusline.previous : null;
      if (previous === null || previous === undefined) delete next.statusLine;
      else next.statusLine = previous;
      restoreJson(p.claudeSettings, next, state.statusline);
      const { statusline: _, ...rest } = state;
      writeState(ctx, rest);
      return [
        previous ? 'Put back your previous statusline.' : 'Removed the statusline.',
        ...(backup ? [`Backup: ${tilde(ctx, backup)}`] : []),
      ];
    }
    case 'skills': {
      const removed = skillLinks(ctx).filter(ourLink);
      for (const l of removed) unlinkSync(l.dst);
      return removed.length > 0 ? removed.map((l) => `Removed ${tilde(ctx, l.dst)}.`) : ['No Tokentrail links to remove.'];
    }
    case 'hook': {
      const repo = findGitRoot(ctx.cwd);
      if (!repo) throw new Error('Not inside a git repo. Run it from the repo the hook was added to.');
      const file = join(repo, '.claude', 'settings.json');
      const r = readJson(file);
      if (!r.ok) throw new Error(`${tilde(ctx, file)} isn't valid JSON, so Tokentrail leaves it alone.`);
      if (!hasOurHook(r.value)) return ['This repo has no Tokentrail hook.'];
      const state = readState(ctx);
      const backup = backupFile(ctx, file, 'repo-claude-settings');
      restoreJson(file, withoutOurHook(r.value!), state.hooks?.[file]);
      const { [file]: _, ...hooks } = state.hooks ?? {};
      writeState(ctx, { ...state, hooks });
      return [`Removed the hook from ${tilde(ctx, file)}.`, ...(backup ? [`Backup: ${tilde(ctx, backup)}`] : [])];
    }
  }
}

// ── Rendering ───────────────────────────────────────────────────────────

const MARK: Record<StepState, string> = { done: '✓', todo: '·', unavailable: '–' };

/** The dry-run view of one step. */
export function renderPlan(plan: StepPlan, opts: { index?: number; total?: number } = {}): string[] {
  const head = opts.index !== undefined ? `Step ${opts.index} of ${opts.total} · ` : '';
  const state = plan.state === 'done' ? ' (already set up)' : plan.state === 'unavailable' ? ' (not available here)' : '';
  const lines = [`${head}${plan.title}${state}`, `  Why     ${plan.why}`];
  const block = (label: string, items: string[]) =>
    items.forEach((item, i) => lines.push(`  ${i === 0 ? label.padEnd(8) : ' '.repeat(8)}${item}`));
  block('Writes', plan.writes.length > 0 ? plan.writes : ['Nothing outside Tokentrail\'s own folder']);
  if (plan.runs.length > 0) block('Runs', plan.runs);
  if (plan.reads.length > 0) block('Reads', plan.reads);
  for (const d of plan.detail) lines.push(`          ${d}`);
  lines.push(`  Undo    ${plan.undo}`);
  if (plan.note) lines.push(`  Note    ${plan.note}`);
  return lines;
}

/** One line per step, for a summary. */
export function renderSummaryLine(plan: StepPlan): string {
  const tail = plan.state === 'done' ? 'set up' : plan.state === 'unavailable' ? 'not available here' : `tokentrail setup ${plan.id}`;
  return `  ${MARK[plan.state]} ${plan.title.padEnd(32)} ${tail}`;
}
