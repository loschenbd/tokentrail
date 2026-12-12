import { after, afterEach, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { _setSettingsDirForTest } from '../src/lib/settings.js';
import { applyStep, undoStep, type SetupContext } from '../src/lib/setup-steps.js';
import { applyUninstall, planUninstall, renderUninstallPlan } from '../src/lib/uninstall.js';
import { BACKUPS_GITIGNORE } from '../src/lib/ledger-backup.js';
import { runUninstall } from '../src/commands/uninstall.js';
import { runInstallSkills } from '../src/commands/install-skills.js';
import { runInstallHook } from '../src/commands/install-hook.js';
import { renderDaemonPlist } from '../src/commands/init.js';
import { statuslineSettings } from '../src/commands/statusline.js';
import type { Prompt } from '../src/commands/setup.js';

// Each test's temp folder, removed when the file is done.
const roots: string[] = [];
const tempDir = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  roots.push(d);
  return d;
};
after(() => {
  for (const d of roots) rmSync(d, { recursive: true, force: true });
});

// `tokentrail uninstall` against a pretend home folder that has everything
// Tokentrail can set up, some of it by an older version. launchctl, pkill and
// defaults go to a recorder.

const REPO_ROOT = process.cwd();
const HOOK = '/opt/homebrew/opt/tokentrail/libexec/src/hooks/session-end.sh';
const DAEMON = 'com.tokentrail.daemon';
const MENUBAR = 'com.benjaminloschen.tokentrail.menubar';
// The user's own files, which must come back byte for byte.
const CLAUDE = '{\n    "theme": "dark",\n    "statusLine": { "type": "command", "command": "~/bin/line.sh", "padding": 1 }\n}\n';
const THEIRS =
  '{\n    "hooks": {"Stop": [{"matcher": "*", "hooks": [{"type": "command", "command": "./mine.sh"}]}]},\n' +
  '    "permissions": {"allow": ["Bash(npm test)"]}\n}\n';
// A repo an older version put the hook in, with no copy kept. Removing the
// entry gives back this text, because it was written the same way.
const LEGACY = JSON.stringify({ permissions: { allow: [] } }, null, 2) + '\n';

type World = {
  ctx: SetupContext;
  root: string;
  home: string;
  settings: string;
  ran: Array<[string, string[]]>;
  repo: { a: string; b: string; c: string; d: string };
};

function gitRepo(root: string, name: string, settings?: string): string {
  const r = join(root, name);
  mkdirSync(join(r, '.git'), { recursive: true });
  if (settings !== undefined) {
    mkdirSync(join(r, '.claude'), { recursive: true });
    writeFileSync(join(r, '.claude', 'settings.json'), settings);
  }
  return r;
}

/** A home folder with nothing of Tokentrail's in it. */
function bare(homeName = 'home'): Omit<World, 'repo'> {
  const root = tempDir('tt-uninstall-');
  const home = join(root, homeName);
  const settings = join(home, 'Library', 'Application Support', 'Tokentrail');
  mkdirSync(join(home, '.claude'), { recursive: true });
  _setSettingsDirForTest(settings);
  const ran: Array<[string, string[]]> = [];
  const ctx: SetupContext = {
    home,
    cwd: root,
    repoRoot: REPO_ROOT,
    bin: '/opt/homebrew/bin/tokentrail',
    settingsDir: settings,
    run: (file, args) => {
      ran.push([file, args]);
      // As `defaults delete <domain>` does: its preferences file goes.
      if (file === '/usr/bin/defaults' && args[0] === 'delete') {
        rmSync(join(home, 'Library', 'Preferences', `${args[1]}.plist`), { force: true });
      }
    },
    install: { daemon: () => {}, app: () => {}, skills: () => {}, hook: () => {} },
    now: () => new Date('2026-12-11T12:00:00Z'),
  };
  return { ctx, root, home, settings, ran };
}

/** Everything set up: by set-up, by init, and by an older version. */
function installed(opts: { dbPath?: string; homeName?: string } = {}): World {
  const w = bare(opts.homeName);
  const { home, settings, root } = w;
  mkdirSync(settings, { recursive: true });
  // Claude Code: the user's settings, then Tokentrail's statusline and links.
  writeFileSync(join(home, '.claude', 'settings.json'), CLAUDE);
  applyStep('statusline', w.ctx);
  runInstallSkills({ claudeHome: join(home, '.claude'), templatesDir: join(REPO_ROOT, 'templates') });
  // A link an older version made, to a command it no longer ships.
  symlinkSync(
    '/opt/homebrew/Cellar/tokentrail/0.9.0/libexec/templates/commands/spend.md',
    join(home, '.claude', 'commands', 'spend.md')
  );
  // The user's own command and skill link.
  writeFileSync(join(home, '.claude', 'commands', 'mine.md'), 'mine\n');
  symlinkSync('/somewhere/else/skill', join(home, '.claude', 'skills', 'other'));
  // launchd agents, the app, its preferences and the daemon log.
  const agents = join(home, 'Library', 'LaunchAgents');
  mkdirSync(agents, { recursive: true });
  writeFileSync(
    join(agents, `${DAEMON}.plist`),
    renderDaemonPlist({
      tokentrailBin: '/opt/homebrew/bin/tokentrail',
      workingDir: settings,
      trackerDbPath: opts.dbPath ?? join(settings, 'tracker.db'),
    })
  );
  writeFileSync(join(agents, `${MENUBAR}.plist`), '<plist/>');
  writeFileSync(join(agents, 'com.example.other.plist'), '<plist/>');
  const app = join(home, 'Applications', 'Tokentrail.app', 'Contents');
  mkdirSync(app, { recursive: true });
  writeFileSync(join(app, 'Info.plist'), `<key>CFBundleIdentifier</key><string>${MENUBAR}</string>`);
  mkdirSync(join(home, 'Library', 'Logs'), { recursive: true });
  writeFileSync(join(home, 'Library', 'Logs', 'tokentrail-daemon.log'), 'log\n');
  mkdirSync(join(home, 'Library', 'Preferences'), { recursive: true });
  writeFileSync(join(home, 'Library', 'Preferences', `${MENUBAR}.plist`), 'prefs');
  // Data: the ledger and settings, and a user config.
  writeFileSync(join(settings, 'tracker.db'), 'ledger');
  writeFileSync(join(settings, 'settings.json'), '{}\n');
  mkdirSync(join(home, '.config', 'tokentrail'), { recursive: true });
  writeFileSync(join(home, '.config', 'tokentrail', 'config.json'), '{}\n');
  // Repos: a and b by init (recorded), c by an older version (only the
  // session-end log knows it), d never (or its hook was taken out by hand
  // since it fired: the log names it).
  const a = gitRepo(root, 'a', THEIRS);
  const b = gitRepo(root, 'b');
  const c = gitRepo(root, 'c', LEGACY);
  const d = gitRepo(root, 'd', THEIRS);
  runInstallHook({ repo: a, hookPath: HOOK, manifestDir: settings });
  runInstallHook({ repo: b, hookPath: HOOK, manifestDir: settings });
  runInstallHook({ repo: c, hookPath: HOOK });
  mkdirSync(join(home, '.claude-cost-tracker'), { recursive: true });
  writeFileSync(
    join(home, '.claude-cost-tracker', 'session-hooks.jsonl'),
    [{ type: 'stop', cwd: join(c, 'src') }, { type: 'stop', cwd: a }, { type: 'stop', cwd: d }, { type: 'stop', cwd: join(root, 'gone') }]
      .map((x) => JSON.stringify(x))
      .join('\n') + '\nnot json\n'
  );
  return { ...w, repo: { a, b, c, d } };
}

/** Every path under dir with its bytes and mtime (links as their target). */
function snapshot(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (d: string) => {
    if (!existsSync(d)) return;
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const rel = relative(dir, p);
      const st = lstatSync(p);
      if (st.isSymbolicLink()) out.set(rel, `-> ${readlinkSync(p)}`);
      else if (st.isDirectory()) {
        out.set(rel + '/', 'dir');
        walk(p);
      } else out.set(rel, `${readFileSync(p).toString('base64')}@${statSync(p).mtimeMs}`);
    }
  };
  walk(dir);
  return out;
}

function changes(before: Map<string, string>, after: Map<string, string>): string[] {
  const keys = new Set([...before.keys(), ...after.keys()]);
  return [...keys].filter((k) => before.get(k) !== after.get(k)).sort();
}

const settingsOf = (repo: string) => join(repo, '.claude', 'settings.json');
const planText = (w: Pick<World, 'ctx'>, opts: { keepData?: boolean; env?: NodeJS.ProcessEnv } = {}) =>
  renderUninstallPlan(planUninstall(w.ctx, { env: {}, ...opts }), w.ctx).join('\n');

const quietLog = () => {
  const log = console.log;
  console.log = () => {};
  return () => (console.log = log);
};
let restore: () => void = () => {};
beforeEach(() => (restore = quietLog()));
afterEach(() => {
  restore();
  _setSettingsDirForTest(null);
});

describe('the plan', () => {
  test('names everything Tokentrail set up, and planning changes nothing', () => {
    const w = installed();
    const before = snapshot(w.root);
    const t = planText(w);
    for (const s of [
      `~/Library/LaunchAgents/${DAEMON}.plist`,
      `~/Library/LaunchAgents/${MENUBAR}.plist`,
      '~/Applications/Tokentrail.app',
      '~/.claude/settings.json',
      '~/bin/line.sh',
      '~/.claude/skills/tokentrail-spend',
      '~/.claude/commands/today.md',
      '~/.claude/commands/spend.md',
      settingsOf(w.repo.a),
      settingsOf(w.repo.b),
      settingsOf(w.repo.c),
      '~/Library/Application Support/Tokentrail',
      '~/.claude-cost-tracker',
      '~/Library/Logs/tokentrail-daemon.log',
      '~/.config/tokentrail',
      `defaults delete ${MENUBAR}`,
      '~/.claude/projects',
    ]) {
      assert.ok(t.includes(s), `the plan doesn't name ${s}:\n${t}`);
    }
    for (const s of [settingsOf(w.repo.d), 'mine.md', 'skills/other', 'com.example.other']) {
      assert.ok(!t.includes(s), `the plan names ${s}:\n${t}`);
    }
    // Each once: repo a is in the record and the log; the two Application
    // Support spellings are one folder on a Mac's volume; the ledger is in it.
    for (const r of [w.repo.a, w.repo.b, w.repo.c]) assert.equal(t.split(settingsOf(r)).length - 1, 1, `${r} more than once:\n${t}`);
    assert.equal((t.match(/Application Support\/tokentrail/gi) ?? []).length, 1, t);
    assert.ok(t.includes('~/Library/Application Support/Tokentrail (the ledger, settings and backups)'), t);
    assert.ok(!t.includes('tracker.db'), t);
    assert.deepEqual(changes(before, snapshot(w.root)), []);
    assert.deepEqual(w.ran, []);
  });

  test('on a Mac with nothing set up, it says so', () => {
    const w = bare();
    const items = planUninstall(w.ctx, { env: {} });
    assert.equal(items.filter((i) => i.apply).length, 0);
    assert.match(renderUninstallPlan(items, w.ctx).join('\n'), /Nothing of Tokentrail's is set up/);
  });
});

describe('uninstall', () => {
  test('leaves no Tokentrail entries and puts every file back', () => {
    const w = installed();
    const dBefore = snapshot(w.repo.d);
    const agents = join(w.home, 'Library', 'LaunchAgents');
    const { lines, failures } = applyUninstall(planUninstall(w.ctx, { env: {} }));
    assert.deepEqual(failures, []);
    // The ledger goes to the Trash, so the daemon's line doesn't say it's untouched.
    assert.ok(lines.some((l) => /Stopped the daemon/.test(l)), lines.join('\n'));
    assert.ok(!lines.some((l) => /ledger is untouched/.test(l)), lines.join('\n'));
    // The backups those steps made went to the Trash with the settings folder.
    assert.ok(!lines.some((l) => l.startsWith('Backup: ')), lines.join('\n'));

    // launchd and the app: the agents unloaded and deleted, the app quit and in the Trash.
    assert.deepEqual(readdirSync(agents), ['com.example.other.plist']);
    assert.equal(existsSync(join(w.home, 'Applications', 'Tokentrail.app')), false);
    assert.ok(existsSync(join(w.home, '.Trash', 'Tokentrail.app', 'Contents', 'Info.plist')), 'app not in the Trash');
    assert.deepEqual(w.ran, [
      ['/usr/bin/pkill', ['-f', 'Tokentrail.app/Contents/MacOS/Tokentrail']],
      ['/bin/launchctl', ['unload', join(agents, `${MENUBAR}.plist`)]],
      ['/bin/launchctl', ['unload', join(agents, `${DAEMON}.plist`)]],
      ['/usr/bin/defaults', ['delete', MENUBAR]],
    ]);

    // ~/.claude: the user's settings byte for byte, and only their own entries.
    assert.equal(readFileSync(join(w.home, '.claude', 'settings.json'), 'utf8'), CLAUDE);
    assert.deepEqual(readdirSync(join(w.home, '.claude', 'commands')), ['mine.md']);
    assert.deepEqual(readdirSync(join(w.home, '.claude', 'skills')), ['other']);

    // Repos: each settings file as it was, the one set-up made gone with its folder.
    assert.equal(readFileSync(settingsOf(w.repo.a), 'utf8'), THEIRS);
    assert.equal(existsSync(join(w.repo.b, '.claude')), false, "the .claude folder the hook made is left");
    assert.equal(readFileSync(settingsOf(w.repo.c), 'utf8'), LEGACY);
    assert.deepEqual(changes(dBefore, snapshot(w.repo.d)), []);

    // Data: in the Trash, not deleted.
    for (const gone of [
      w.settings,
      join(w.home, '.claude-cost-tracker'),
      join(w.home, 'Library', 'Logs', 'tokentrail-daemon.log'),
      join(w.home, '.config', 'tokentrail'),
    ]) {
      assert.equal(existsSync(gone), false, `${gone} is left`);
    }
    assert.equal(readFileSync(join(w.home, '.Trash', 'Tokentrail', 'tracker.db'), 'utf8'), 'ledger');
    assert.equal(readdirSync(join(w.home, '.Trash')).length, 5);

    // Nothing left to do.
    assert.equal(planUninstall(w.ctx, { env: {} }).filter((i) => i.apply).length, 0);
  });

  test('--keep-data keeps the ledger, settings and logs, and still undoes every change', () => {
    const w = installed();
    const items = planUninstall(w.ctx, { env: {}, keepData: true });
    const t = renderUninstallPlan(items, w.ctx).join('\n');
    assert.match(t, /Stays/);
    assert.ok(t.includes('~/Library/Application Support/Tokentrail'), t);
    const { lines, failures } = applyUninstall(items);
    assert.deepEqual(failures, []);
    assert.ok(lines.some((l) => /The ledger is untouched/.test(l)), lines.join('\n'));
    assert.ok(lines.some((l) => l.startsWith('Backup: ')), lines.join('\n'));
    assert.equal(readFileSync(join(w.settings, 'tracker.db'), 'utf8'), 'ledger');
    for (const kept of [
      join(w.home, '.claude-cost-tracker', 'session-hooks.jsonl'),
      join(w.home, 'Library', 'Logs', 'tokentrail-daemon.log'),
      join(w.home, '.config', 'tokentrail', 'config.json'),
      join(w.home, 'Library', 'Preferences', `${MENUBAR}.plist`),
    ]) {
      assert.ok(existsSync(kept), `${kept} is gone`);
    }
    assert.ok(!w.ran.some(([file]) => file === '/usr/bin/defaults'), 'the preferences were deleted');
    assert.deepEqual(readdirSync(join(w.home, 'Library', 'LaunchAgents')), ['com.example.other.plist']);
    assert.equal(readFileSync(settingsOf(w.repo.a), 'utf8'), THEIRS);
    assert.deepEqual(readdirSync(join(w.home, '.claude', 'commands')), ['mine.md']);
    // The kept manifest no longer names the repos it took the hook out of.
    assert.deepEqual(JSON.parse(readFileSync(join(w.settings, 'setup-state.json'), 'utf8')).hooks, {});
  });

  test('with TRACKER_LOG_DIR, the repos come from that log, and only the log file goes', () => {
    const w = installed();
    const logs = join(w.root, 'logs');
    mkdirSync(logs);
    writeFileSync(join(logs, 'session-hooks.jsonl'), JSON.stringify({ type: 'stop', cwd: w.repo.c }) + '\n');
    writeFileSync(join(logs, 'mine.txt'), 'mine');
    rmSync(join(w.home, '.claude-cost-tracker'), { recursive: true });
    assert.deepEqual(applyUninstall(planUninstall(w.ctx, { env: { TRACKER_LOG_DIR: logs } })).failures, []);
    assert.equal(readFileSync(settingsOf(w.repo.c), 'utf8'), LEGACY);
    assert.deepEqual(readdirSync(logs), ['mine.txt']);
    assert.ok(existsSync(join(w.home, '.Trash', 'session-hooks.jsonl')));
  });

  test('a file it cannot write is reported, the rest still goes, and the data stays for a second try', () => {
    const w = installed();
    chmodSync(settingsOf(w.repo.a), 0o444);
    try {
      const items = planUninstall(w.ctx, { env: {} });
      const { lines, failures } = applyUninstall(items);
      assert.equal(failures.length, 1, failures.join('\n'));
      assert.ok(failures[0]!.includes(settingsOf(w.repo.a)), failures[0]);
      assert.deepEqual(readdirSync(join(w.home, 'Library', 'LaunchAgents')), ['com.example.other.plist']);
      assert.equal(readFileSync(settingsOf(w.repo.c), 'utf8'), LEGACY);
      assert.ok(existsSync(join(w.settings, 'tracker.db')), 'the data went to the Trash after a failure');
      assert.match(lines.join('\n'), /data stays/);
    } finally {
      chmodSync(settingsOf(w.repo.a), 0o644);
    }
    // Fixed, a second run finishes: the manifest is still there to find the repo.
    assert.deepEqual(applyUninstall(planUninstall(w.ctx, { env: {} })).failures, []);
    assert.equal(readFileSync(settingsOf(w.repo.a), 'utf8'), THEIRS);
    assert.equal(existsSync(w.settings), false);
  });
});

describe('the ledger', () => {
  for (const via of ['the daemon plist', 'TRACKER_DB_PATH'] as const) {
    test(`inside a git checkout it is never moved (found through ${via})`, () => {
      const checkout = gitRepo(tempDir('tt-checkout-'), 'tokentrail');
      mkdirSync(join(checkout, 'data'));
      const db = join(checkout, 'data', 'tracker.db');
      writeFileSync(db, 'dev ledger');
      mkdirSync(join(checkout, 'data', 'backups'));
      const copy = join(checkout, 'data', 'backups', 'tracker.before-0.25.0.db');
      writeFileSync(copy, 'dev copy');
      const w = installed(via === 'the daemon plist' ? { dbPath: db } : {});
      if (via === 'TRACKER_DB_PATH') rmSync(join(w.home, 'Library', 'LaunchAgents', `${DAEMON}.plist`));
      const env = via === 'TRACKER_DB_PATH' ? { TRACKER_DB_PATH: db } : {};
      const items = planUninstall(w.ctx, { env });
      assert.match(renderUninstallPlan(items, w.ctx).join('\n'), /tracker\.db.*git checkout/);
      assert.deepEqual(applyUninstall(items).failures, []);
      assert.equal(readFileSync(db, 'utf8'), 'dev ledger');
      assert.equal(readFileSync(copy, 'utf8'), 'dev copy', 'its upgrade backup stays with it');
    });
  }

  test('anywhere else it goes to the Trash with its -wal and -shm', () => {
    const db = join(tempDir('tt-ledger-'), 'ledger.db');
    for (const f of [db, `${db}-wal`, `${db}-shm`]) writeFileSync(f, 'x');
    const w = installed({ dbPath: db });
    assert.deepEqual(applyUninstall(planUninstall(w.ctx, { env: {} })).failures, []);
    for (const f of [db, `${db}-wal`, `${db}-shm`]) assert.equal(existsSync(f), false, `${f} is left`);
    for (const f of ['ledger.db', 'ledger.db-wal', 'ledger.db-shm']) assert.ok(existsSync(join(w.home, '.Trash', f)), `${f} not in the Trash`);
  });

  // backups/ beside a ledger kept anywhere, with the given files in it.
  const ledgerWithBackups = (files: string[]) => {
    const dir = tempDir('tt-ledger-');
    const db = join(dir, 'ledger.db');
    writeFileSync(db, 'x');
    const backups = join(dir, 'backups');
    mkdirSync(backups);
    for (const f of files) writeFileSync(join(backups, f), f);
    return { db, backups, w: installed({ dbPath: db }) };
  };

  test('its upgrade backups go with it, folder and all, since they hold the same calls and prompts', () => {
    const { backups, w } = ledgerWithBackups(['tracker.before-0.24.1.db', 'tracker.before-0.25.0.db', '.DS_Store']);
    writeFileSync(join(backups, '.gitignore'), BACKUPS_GITIGNORE);
    const items = planUninstall(w.ctx, { env: {} });
    assert.match(renderUninstallPlan(items, w.ctx).join('\n'), /ledger\.db \(the ledger, with its upgrade backups\)/);
    assert.deepEqual(applyUninstall(items).failures, []);
    assert.equal(existsSync(backups), false, 'backups/ is left');
    assert.equal(readFileSync(join(w.home, '.Trash', 'backups', 'tracker.before-0.25.0.db'), 'utf8'), 'tracker.before-0.25.0.db');
  });

  test('a backups folder holding anything else stays, and only Tokentrail’s copies leave it', () => {
    const ours = ['tracker.before-0.25.0.db', 'tracker.before-0.25.0.db.tmp-4242'];
    // A .gitignore of someone else's is their file, not Tokentrail's.
    const { backups, w } = ledgerWithBackups([...ours, '.gitignore']);
    assert.deepEqual(applyUninstall(planUninstall(w.ctx, { env: {} })).failures, []);
    assert.deepEqual(readdirSync(backups), ['.gitignore']);
    for (const f of ours) assert.ok(existsSync(join(w.home, '.Trash', f)), `${f} not in the Trash`);
  });

  test('--keep-data keeps its upgrade backups too', () => {
    const { db, backups, w } = ledgerWithBackups(['tracker.before-0.25.0.db']);
    assert.deepEqual(applyUninstall(planUninstall(w.ctx, { env: {}, keepData: true })).failures, []);
    assert.ok(existsSync(db));
    assert.deepEqual(readdirSync(backups), ['tracker.before-0.25.0.db']);
  });

  test('a TRACKER_DB_PATH that names a folder is never moved, even one named for Tokentrail', () => {
    const notes = join(tempDir('tt-notes-'), 'tokentrail-notes');
    mkdirSync(notes);
    writeFileSync(join(notes, 'plan.md'), 'mine');
    const w = installed({ dbPath: notes });
    assert.deepEqual(applyUninstall(planUninstall(w.ctx, { env: { TRACKER_DB_PATH: notes } })).failures, []);
    assert.equal(readFileSync(join(notes, 'plan.md'), 'utf8'), 'mine');
  });
});

describe('folders that are not Tokentrail’s own', () => {
  for (const which of ['the home folder', '~/Library'] as const) {
    test(`a settings folder set to ${which} stays, and so does everything in it`, () => {
      // A home folder named for Tokentrail (an account called tokentrail) still isn't moved.
      const w = installed({ homeName: 'tokentrail' });
      const dir = which === 'the home folder' ? w.home : join(w.home, 'Library');
      const ctx = { ...w.ctx, settingsDir: dir };
      const items = planUninstall(ctx, { env: {} });
      const t = renderUninstallPlan(items, ctx).join('\n');
      assert.match(t, /isn't a folder of Tokentrail's own, so it stays/);
      // The ledger is credited to the innermost folder that holds it.
      assert.ok(t.includes('~/Library/Application Support/tokentrail (the ledger)'), t);
      applyUninstall(items);
      assert.ok(existsSync(join(w.home, 'Library', 'LaunchAgents', 'com.example.other.plist')), 'another app’s agent went');
      assert.ok(existsSync(join(w.home, '.claude', 'commands', 'mine.md')), 'the user’s command went');
      assert.ok(existsSync(join(dir, which === 'the home folder' ? 'Library' : 'Preferences')), `${which} went to the Trash`);
    });
  }
});

describe('the repo it runs from', () => {
  test('its hook is found and taken out, with no record and no log', () => {
    const w = bare();
    const e = gitRepo(w.root, 'e', THEIRS);
    runInstallHook({ repo: e, hookPath: HOOK });
    mkdirSync(join(e, 'src'));
    const ctx = { ...w.ctx, cwd: join(e, 'src') };
    assert.deepEqual(applyUninstall(planUninstall(ctx, { env: {} })).failures, []);
    const after = readFileSync(settingsOf(e), 'utf8');
    assert.ok(!after.includes('session-end.sh'), after);
    assert.deepEqual(JSON.parse(after), JSON.parse(THEIRS));
  });
});

describe('a statusline pasted by hand, with no record of what it replaced', () => {
  const PREV = { type: 'command', command: `printf '%s' "$(git branch --show-current)"`, padding: 2, refreshInterval: 5 };

  test('comes back from the --chain it carries', () => {
    const w = bare();
    const file = join(w.home, '.claude', 'settings.json');
    writeFileSync(file, JSON.stringify({ statusLine: statuslineSettings('/opt/homebrew/bin/tokentrail', PREV) }, null, 2));
    assert.ok(planText(w).includes(PREV.command), planText(w));
    assert.deepEqual(applyUninstall(planUninstall(w.ctx, { env: {} })).failures, []);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).statusLine, PREV);
  });

  test('setup statusline --undo puts it back the same way', () => {
    const w = bare();
    const file = join(w.home, '.claude', 'settings.json');
    writeFileSync(file, JSON.stringify({ statusLine: statuslineSettings("/Users/x y/bin/tokentrail", PREV) }, null, 2));
    undoStep('statusline', w.ctx);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).statusLine, PREV);
  });

  test("set-up's record wins over the chain: a key the chain can't carry comes back", () => {
    const w = bare();
    const file = join(w.home, '.claude', 'settings.json');
    const mine = '{\n  "statusLine": { "type": "command", "command": "~/bin/line.sh", "hideVimMode": true }\n}\n';
    writeFileSync(file, mine);
    applyStep('statusline', w.ctx);
    assert.deepEqual(applyUninstall(planUninstall(w.ctx, { env: {} })).failures, []);
    assert.equal(readFileSync(file, 'utf8'), mine);
  });

  test('one that chained nothing is removed', () => {
    const w = bare();
    const file = join(w.home, '.claude', 'settings.json');
    writeFileSync(file, JSON.stringify({ theme: 'dark', statusLine: statuslineSettings('tokentrail', null) }, null, 2));
    applyUninstall(planUninstall(w.ctx, { env: {} }));
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { theme: 'dark' });
  });
});

describe('settings files that are not valid JSON', () => {
  test('are left alone, and the plan says so', () => {
    const w = bare();
    const claude = join(w.home, '.claude', 'settings.json');
    writeFileSync(claude, '{ "statusLine": { "command": "tokentrail statusline" }, ');
    const f = gitRepo(w.root, 'f', '{ "hooks": { "Stop": "tokentrail session-end.sh" ');
    runInstallHook({ repo: gitRepo(w.root, 'g'), hookPath: HOOK, manifestDir: w.settings });
    const state = JSON.parse(readFileSync(join(w.settings, 'setup-state.json'), 'utf8'));
    writeFileSync(join(w.settings, 'setup-state.json'), JSON.stringify({ hooks: { ...state.hooks, [settingsOf(f)]: {} } }));
    const before = [readFileSync(claude, 'utf8'), readFileSync(settingsOf(f), 'utf8')];
    const items = planUninstall(w.ctx, { env: {} });
    const t = renderUninstallPlan(items, w.ctx).join('\n');
    assert.match(t, /~\/\.claude\/settings\.json: it isn't valid JSON/);
    assert.ok(t.includes(`${settingsOf(f)}: it isn't valid JSON`), t);
    assert.deepEqual(applyUninstall(items).failures, []);
    assert.deepEqual([readFileSync(claude, 'utf8'), readFileSync(settingsOf(f), 'utf8')], before);
  });

  test('setup hook --undo in such a repo says so, and changes nothing', () => {
    const w = bare();
    const bad = '{ "hooks": { "Stop": [ { "hooks": [ { "type": "command", "command": "/x/tokentrail/src/hooks/session-end.sh" } ] } ] } ';
    const f = gitRepo(w.root, 'f', bad);
    assert.throws(() => undoStep('hook', { ...w.ctx, cwd: f }), /isn't valid JSON, so Tokentrail leaves it alone/);
    assert.equal(readFileSync(settingsOf(f), 'utf8'), bad);
  });
});

describe("what only looks like Tokentrail's", () => {
  test("an app of the same name and a statusline that aren't Tokentrail's stay", () => {
    const w = bare();
    const app = join(w.home, 'Applications', 'Tokentrail.app', 'Contents');
    mkdirSync(app, { recursive: true });
    writeFileSync(join(app, 'Info.plist'), '<string>com.example.tokentrail</string>');
    const file = join(w.home, '.claude', 'settings.json');
    writeFileSync(file, CLAUDE);
    const items = planUninstall(w.ctx, { env: {} });
    assert.match(renderUninstallPlan(items, w.ctx).join('\n'), /Tokentrail\.app.*isn't Tokentrail's/);
    applyUninstall(items);
    assert.ok(existsSync(join(app, 'Info.plist')));
    assert.equal(readFileSync(file, 'utf8'), CLAUDE);
  });
});

describe('the hook installer keeps a manifest', () => {
  const state = (dir: string) => JSON.parse(readFileSync(join(dir, 'setup-state.json'), 'utf8'));

  test('each repo it touches is recorded, with a copy of the file from before', () => {
    const w = bare();
    const a = gitRepo(w.root, 'a', THEIRS);
    const b = gitRepo(w.root, 'b');
    runInstallHook({ repo: a, hookPath: HOOK, manifestDir: w.settings });
    runInstallHook({ repo: b, hookPath: HOOK, manifestDir: w.settings });
    const s = state(w.settings);
    assert.equal(readFileSync(s.hooks[settingsOf(a)].backup, 'utf8'), THEIRS);
    assert.equal(s.hooks[settingsOf(b)].backup, null);
    runInstallHook({ repo: a, hookPath: HOOK, manifestDir: w.settings });
    assert.deepEqual(state(w.settings), s, 'a second run changed the record');
  });

  test('a hook an older version added is recorded without a copy', () => {
    const w = bare();
    const c = gitRepo(w.root, 'c', LEGACY);
    runInstallHook({ repo: c, hookPath: '/old/tokentrail/src/hooks/session-end.sh' });
    runInstallHook({ repo: c, hookPath: HOOK, manifestDir: w.settings });
    assert.deepEqual(state(w.settings).hooks[settingsOf(c)], {});
  });

  test('a dry run, or a run with no folder for it, records nothing', () => {
    const w = bare();
    const a = gitRepo(w.root, 'a', THEIRS);
    runInstallHook({ repo: a, hookPath: HOOK, manifestDir: w.settings, dryRun: true });
    runInstallHook({ repo: a, hookPath: HOOK });
    // A dry run where the hook is already there, and where it would be updated.
    runInstallHook({ repo: a, hookPath: HOOK, manifestDir: w.settings, dryRun: true });
    runInstallHook({ repo: a, hookPath: '/new/tokentrail/src/hooks/session-end.sh', manifestDir: w.settings, dryRun: true });
    assert.equal(existsSync(join(w.settings, 'setup-state.json')), false);
  });
});

describe('tokentrail uninstall', () => {
  const io = (answers: string[] = []) => {
    const out: string[] = [];
    const err: string[] = [];
    const prompt: Prompt = { ask: async () => answers.shift() ?? null, close: () => {} };
    return { out, err, opts: { out: (l: string) => void out.push(l), err: (l: string) => void err.push(l), env: {}, prompt } };
  };

  test('without --yes and without a terminal, it changes nothing', async () => {
    const w = installed();
    const before = snapshot(w.root);
    const x = io();
    const { prompt: _, ...noPrompt } = x.opts;
    assert.equal(await runUninstall({}, w.ctx, { ...noPrompt, tty: false }), 1);
    assert.deepEqual(changes(before, snapshot(w.root)), []);
    assert.match(x.err.join('\n'), /Nothing changed.*--yes/);
  });

  test('--dry-run lists it all and changes nothing', async () => {
    const w = installed();
    const before = snapshot(w.root);
    const x = io();
    assert.equal(await runUninstall({ dryRun: true }, w.ctx, x.opts), 0);
    assert.deepEqual(changes(before, snapshot(w.root)), []);
    assert.match(x.out.join('\n'), /Dry run: nothing changed/);
  });

  test('what it could not finish is listed, and it exits 1', async () => {
    const w = installed();
    const x = io();
    chmodSync(settingsOf(w.repo.a), 0o444);
    try {
      assert.equal(await runUninstall({ yes: true }, w.ctx, x.opts), 1);
    } finally {
      chmodSync(settingsOf(w.repo.a), 0o644);
    }
    assert.match(x.err.join('\n'), /Couldn't finish these:[\s\S]*\/a\/\.claude\/settings\.json/);
    assert.ok(!x.out.some((l) => l.startsWith('Done')), x.out.join('\n'));
  });

  test('it asks once; Enter means no', async () => {
    const w = installed();
    const before = snapshot(w.root);
    const no = io(['']);
    assert.equal(await runUninstall({}, w.ctx, no.opts), 0);
    assert.deepEqual(changes(before, snapshot(w.root)), []);
    const yes = io(['y']);
    assert.equal(await runUninstall({}, w.ctx, yes.opts), 0);
    assert.deepEqual(readdirSync(join(w.home, 'Library', 'LaunchAgents')), ['com.example.other.plist']);
  });

  test('--yes goes ahead and names the last step for a Homebrew install', async () => {
    const w = installed();
    const x = io();
    const cellar = '/opt/homebrew/Cellar/tokentrail/0.25.0/libexec';
    const ctx = { ...w.ctx, repoRoot: cellar };
    // The links point into the install that made them: this one, from Homebrew.
    for (const sub of ['skills', 'commands']) {
      const dir = join(w.home, '.claude', sub);
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (lstatSync(p).isSymbolicLink() && readlinkSync(p).startsWith(join(REPO_ROOT, 'templates') + '/')) {
          unlinkSync(p);
          symlinkSync(join(cellar, 'templates', sub, name), p);
        }
      }
    }
    assert.equal(await runUninstall({ yes: true }, ctx, x.opts), 0);
    assert.deepEqual(x.err, []);
    assert.match(x.out.join('\n'), /brew uninstall tokentrail/);
    assert.deepEqual(readdirSync(join(w.home, '.claude', 'commands')), ['mine.md']);
  });
});
