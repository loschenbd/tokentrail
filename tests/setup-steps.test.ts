import { after, afterEach, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { _setSettingsDirForTest, readSettings } from '../src/lib/settings.js';
import {
  applyStep,
  planAll,
  planStep,
  recordLimitsChoice,
  renderPlan,
  undoStep,
  withoutOurHook,
  type SetupContext,
} from '../src/lib/setup-steps.js';
import { runInstallSkills } from '../src/commands/install-skills.js';
import { runInstallHook } from '../src/commands/install-hook.js';
import { setupSummary, walkSetup, type Prompt } from '../src/commands/setup.js';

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

// Every step against a pretend home folder. Installers are fakes or the real
// ones pointed into the temp folder; launchctl and pkill go to a recorder.

const REPO_ROOT = process.cwd();

type Harness = { ctx: SetupContext; root: string; home: string; ran: Array<[string, string[]]>; installed: string[] };

function harness(opts: { repoRoot?: string; cwd?: string } = {}): Harness {
  const root = tempDir('tt-setup-');
  const home = join(root, 'home');
  const settings = join(root, 'settings');
  mkdirSync(join(home, '.claude'), { recursive: true });
  _setSettingsDirForTest(settings);
  const ran: Array<[string, string[]]> = [];
  const installed: string[] = [];
  const ctx: SetupContext = {
    home,
    cwd: opts.cwd ?? root,
    repoRoot: opts.repoRoot ?? REPO_ROOT,
    bin: '/opt/homebrew/bin/tokentrail',
    settingsDir: settings,
    run: (file, args) => void ran.push([file, args]),
    install: {
      daemon: () => {
        installed.push(`daemon limits=${readSettings().network.claudeLimits}`);
        mkdirSync(join(home, 'Library', 'LaunchAgents'), { recursive: true });
        writeFileSync(join(home, 'Library', 'LaunchAgents', 'com.tokentrail.daemon.plist'), '<plist/>');
      },
      app: () => void installed.push('app'),
      skills: () => {
        installed.push('skills');
        runInstallSkills({ claudeHome: join(home, '.claude'), templatesDir: join(REPO_ROOT, 'templates') });
      },
      hook: (repo) => {
        installed.push(`hook ${repo}`);
        runInstallHook({ repo, hookPath: '/opt/homebrew/opt/tokentrail/libexec/src/hooks/session-end.sh' });
      },
    },
    now: () => new Date('2026-12-11T12:00:00Z'),
  };
  return { ctx, root, home, ran, installed };
}

/** Every file under dir with its bytes (links as their target), to compare before and after. */
function snapshot(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (d: string) => {
    if (!existsSync(d)) return;
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const st = lstatSync(p);
      if (st.isSymbolicLink()) out.set(relative(dir, p), `-> ${readlinkSync(p)}`);
      else if (st.isDirectory()) {
        out.set(relative(dir, p) + '/', 'dir');
        walk(p);
      } else out.set(relative(dir, p), readFileSync(p, 'utf8') + `@${statSync(p).mtimeMs}`);
    }
  };
  walk(dir);
  return out;
}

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

describe('plans on a new Mac', () => {
  test('nothing is set up, and planning writes nothing', () => {
    const h = harness();
    const before = snapshot(h.root);
    const plans = planAll(h.ctx);
    assert.deepEqual(
      plans.map((p) => [p.id, p.state]),
      [
        ['daemon', 'todo'],
        ['app', 'unavailable'], // no built app in a checkout that never ran build.sh
        ['limits', 'todo'],
        ['statusline', 'todo'],
        ['skills', 'todo'],
        ['hook', 'unavailable'], // the temp folder isn't a git repo
      ].map(([id, st]) => (id === 'app' && existsSync(join(REPO_ROOT, 'scripts/menubar-native/dist/Tokentrail.app')) ? [id, 'todo'] : [id, st]))
    );
    assert.deepEqual(snapshot(h.root), before, 'planning changed files');
  });

  test('plan limits count as not set up: on by default, but nothing reads them without the daemon', () => {
    const h = harness();
    assert.equal(readSettings().network.claudeLimits, true, 'the default is on');
    assert.equal(planStep('limits', h.ctx).state, 'todo');
  });

  test('limits plan names the Keychain item and the host before asking', () => {
    const h = harness();
    const text = renderPlan(planStep('limits', h.ctx)).join('\n');
    assert.match(text, /"Claude Code-credentials" item in your login Keychain/);
    assert.match(text, /api\.anthropic\.com/);
    assert.match(text, /Undo {4}tokentrail setup limits --undo/);
  });

  test('the daemon plan says it turns plan limits off first, unless they were chosen', () => {
    const h = harness();
    assert.match(planStep('daemon', h.ctx).writes.join('\n'), /plan limits off/);
    recordLimitsChoice(h.ctx.settingsDir, true);
    assert.doesNotMatch(planStep('daemon', h.ctx).writes.join('\n'), /plan limits off/);
  });

  test('the app is unavailable without a built bundle, with how to get one', () => {
    const h = harness({ repoRoot: tempDir('tt-noapp-') });
    const plan = planStep('app', h.ctx);
    assert.equal(plan.state, 'unavailable');
    assert.match(plan.note ?? '', /xcode-select --install/);
  });

  test('the hook needs a git repo', () => {
    const h = harness();
    const repo = join(h.root, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    assert.equal(planStep('hook', h.ctx).state, 'unavailable');
    assert.equal(planStep('hook', { ...h.ctx, cwd: repo }).state, 'todo');
  });
});

describe('daemon', () => {
  test('apply turns plan limits off before the daemon starts', () => {
    const h = harness();
    applyStep('daemon', h.ctx);
    assert.deepEqual(h.installed, ['daemon limits=false'], 'the daemon would have read the Keychain on its first tick');
    assert.equal(planStep('daemon', h.ctx).state, 'done');
    assert.equal(planStep('limits', h.ctx).state, 'todo');
  });

  test('apply leaves plan limits on when they were turned on on purpose', () => {
    const h = harness();
    applyStep('limits', h.ctx);
    applyStep('daemon', h.ctx);
    assert.deepEqual(h.installed, ['daemon limits=true']);
  });

  test('undo unloads and deletes the plist', () => {
    const h = harness();
    applyStep('daemon', h.ctx);
    const plist = join(h.home, 'Library', 'LaunchAgents', 'com.tokentrail.daemon.plist');
    undoStep('daemon', h.ctx);
    assert.deepEqual(h.ran, [['/bin/launchctl', ['unload', plist]]]);
    assert.equal(existsSync(plist), false, 'plist still there');
    assert.deepEqual(undoStep('daemon', h.ctx), ["The daemon isn't installed."]);
    assert.equal(h.ran.length, 1, 'ran launchctl with nothing installed');
  });
});

describe('menu-bar app undo', () => {
  function installApp(h: Harness, bundleId: string) {
    const contents = join(h.home, 'Applications', 'Tokentrail.app', 'Contents');
    mkdirSync(contents, { recursive: true });
    writeFileSync(join(contents, 'Info.plist'), `<key>CFBundleIdentifier</key><string>${bundleId}</string>`);
    mkdirSync(join(h.home, 'Library', 'LaunchAgents'), { recursive: true });
    writeFileSync(join(h.home, 'Library', 'LaunchAgents', 'com.benjaminloschen.tokentrail.menubar.plist'), '<plist/>');
  }

  test("quits it, unloads the agent and moves Tokentrail's own bundle to the Trash", () => {
    const h = harness();
    installApp(h, 'com.benjaminloschen.tokentrail.menubar');
    undoStep('app', h.ctx);
    assert.deepEqual(
      h.ran.map(([f]) => f),
      ['/usr/bin/pkill', '/bin/launchctl']
    );
    assert.equal(existsSync(join(h.home, 'Applications', 'Tokentrail.app')), false, 'bundle still in Applications');
    assert.ok(existsSync(join(h.home, '.Trash', 'Tokentrail.app', 'Contents', 'Info.plist')), 'bundle not in the Trash');
  });

  test('leaves an app with the same name that is not Tokentrail', () => {
    const h = harness();
    installApp(h, 'com.example.other');
    const lines = undoStep('app', h.ctx);
    assert.ok(existsSync(join(h.home, 'Applications', 'Tokentrail.app')), 'moved a stranger app');
    assert.match(lines.join('\n'), /isn't Tokentrail's menu-bar app/);
  });
});

describe('plan limits', () => {
  test('apply and undo flip the switch and remember the choice', () => {
    const h = harness();
    applyStep('limits', h.ctx);
    assert.equal(readSettings().network.claudeLimits, true);
    assert.equal(planStep('limits', h.ctx).state, 'done');
    undoStep('limits', h.ctx);
    assert.equal(readSettings().network.claudeLimits, false);
    assert.equal(planStep('limits', h.ctx).state, 'todo');
    // Chosen off: installing the daemon later doesn't need to touch it.
    assert.doesNotMatch(planStep('daemon', h.ctx).writes.join('\n'), /plan limits off/);
  });
});

describe('a step that is not available here', () => {
  test('is never applied: no app build, no git repo', () => {
    const h = harness({ repoRoot: tempDir('tt-noapp-') });
    assert.equal(planStep('app', h.ctx).state, 'unavailable');
    assert.equal(planStep('hook', h.ctx).state, 'unavailable');
    assert.throws(() => applyStep('app', h.ctx), /xcode-select/);
    assert.throws(() => applyStep('hook', h.ctx));
    assert.deepEqual(h.installed, []);
  });
});

describe('a choice made with tokentrail network', () => {
  test('claude-limits on or off counts as chosen, so the daemon step leaves it alone', async () => {
    const { runNetwork } = await import('../src/commands/network.js');
    for (const state of ['on', 'off']) {
      const h = harness();
      assert.equal(await runNetwork('claude-limits', state), 0);
      assert.doesNotMatch(planStep('daemon', h.ctx).writes.join('\n'), /plan limits off/, `after ${state}`);
      applyStep('daemon', h.ctx);
      assert.deepEqual(h.installed, [`daemon limits=${state === 'on'}`]);
    }
  });
});

describe('statusline', () => {
  const settingsFile = (h: Harness) => join(h.home, '.claude', 'settings.json');
  const ORIGINAL = '{"model": "opus",\n "statusLine": {"type": "command", "command": "~/bin/line.sh", "padding": 1}}\n';

  test("chains the statusline that's there, backs the file up, and undo puts the bytes back", () => {
    const h = harness();
    writeFileSync(settingsFile(h), ORIGINAL);
    const lines = applyStep('statusline', h.ctx);
    const written = JSON.parse(readFileSync(settingsFile(h), 'utf8'));
    assert.equal(written.model, 'opus', 'other keys kept');
    assert.match(written.statusLine.command, /tokentrail statusline --chain '~\/bin\/line\.sh'/);
    assert.equal(written.statusLine.padding, 1);
    const backup = lines.find((l) => l.startsWith('Backup: '));
    assert.ok(backup, 'no backup line');
    assert.equal(planStep('statusline', h.ctx).state, 'done');
    undoStep('statusline', h.ctx);
    assert.equal(readFileSync(settingsFile(h), 'utf8'), ORIGINAL, 'undo did not restore the original bytes');
    assert.equal(planStep('statusline', h.ctx).state, 'todo');
  });

  test('undo keeps edits made since, and only puts the statusline back', () => {
    const h = harness();
    writeFileSync(settingsFile(h), ORIGINAL);
    applyStep('statusline', h.ctx);
    const edited = JSON.parse(readFileSync(settingsFile(h), 'utf8'));
    edited.theme = 'dark';
    writeFileSync(settingsFile(h), JSON.stringify(edited));
    undoStep('statusline', h.ctx);
    const after = JSON.parse(readFileSync(settingsFile(h), 'utf8'));
    assert.equal(after.theme, 'dark', 'lost an edit made after apply');
    assert.deepEqual(after.statusLine, { type: 'command', command: '~/bin/line.sh', padding: 1 });
  });

  test('with no settings file, apply creates it and undo deletes it again', () => {
    const h = harness();
    applyStep('statusline', h.ctx);
    assert.ok(existsSync(settingsFile(h)), 'not created');
    undoStep('statusline', h.ctx);
    assert.equal(existsSync(settingsFile(h)), false, 'left an empty settings file behind');
  });

  test('a settings file that is not valid JSON is left alone', () => {
    const h = harness();
    writeFileSync(settingsFile(h), '{ "model": ');
    assert.equal(planStep('statusline', h.ctx).state, 'unavailable');
    assert.throws(() => applyStep('statusline', h.ctx), /isn't valid JSON/);
    assert.equal(readFileSync(settingsFile(h), 'utf8'), '{ "model": ');
  });

  test("undo leaves a statusline that isn't Tokentrail's", () => {
    const h = harness();
    writeFileSync(settingsFile(h), ORIGINAL);
    assert.match(undoStep('statusline', h.ctx).join('\n'), /isn't Tokentrail's/);
    assert.equal(readFileSync(settingsFile(h), 'utf8'), ORIGINAL);
  });

  test('a settings.json that is a symlink stays one', () => {
    const h = harness();
    const real = join(h.root, 'dotfiles-settings.json');
    writeFileSync(real, ORIGINAL);
    symlinkSync(real, settingsFile(h));
    applyStep('statusline', h.ctx);
    assert.ok(lstatSync(settingsFile(h)).isSymbolicLink(), 'replaced the symlink with a file');
    assert.match(readFileSync(real, 'utf8'), /tokentrail statusline/);
  });
});

describe('skills', () => {
  test('apply links them; undo removes only the links, never a file of the same name', () => {
    const h = harness();
    mkdirSync(join(h.home, '.claude', 'commands'), { recursive: true });
    writeFileSync(join(h.home, '.claude', 'commands', 'today.md'), 'my own command\n');
    applyStep('skills', h.ctx);
    assert.ok(lstatSync(join(h.home, '.claude', 'skills', 'tokentrail-spend')).isSymbolicLink(), 'skill not linked');
    undoStep('skills', h.ctx);
    assert.equal(existsSync(join(h.home, '.claude', 'skills', 'tokentrail-spend')), false, 'skill link left');
    assert.equal(existsSync(join(h.home, '.claude', 'commands', 'rollup.md')), false, 'command link left');
    assert.equal(readFileSync(join(h.home, '.claude', 'commands', 'today.md'), 'utf8'), 'my own command\n');
  });
});

describe('session-end hook', () => {
  function repoWith(h: Harness, settings?: string): string {
    const repo = join(h.root, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    if (settings !== undefined) {
      mkdirSync(join(repo, '.claude'), { recursive: true });
      writeFileSync(join(repo, '.claude', 'settings.json'), settings);
    }
    return repo;
  }
  const THEIRS = '{\n  "hooks": {"Stop": [{"matcher": "*", "hooks": [{"type": "command", "command": "./mine.sh"}]}]}\n}\n';

  test("apply adds an entry next to the repo's own; undo puts the file back byte for byte", () => {
    const h = harness();
    const repo = repoWith(h, THEIRS);
    const ctx = { ...h.ctx, cwd: repo };
    applyStep('hook', ctx);
    const during = JSON.parse(readFileSync(join(repo, '.claude', 'settings.json'), 'utf8'));
    assert.equal(during.hooks.Stop[0].hooks.length, 2, 'hook not added beside the existing one');
    assert.equal(planStep('hook', ctx).state, 'done');
    undoStep('hook', ctx);
    assert.equal(readFileSync(join(repo, '.claude', 'settings.json'), 'utf8'), THEIRS);
  });

  test('a settings file set-up created is deleted on undo', () => {
    const h = harness();
    const repo = repoWith(h);
    const ctx = { ...h.ctx, cwd: repo };
    applyStep('hook', ctx);
    undoStep('hook', ctx);
    assert.equal(existsSync(join(repo, '.claude', 'settings.json')), false);
  });

  test('withoutOurHook keeps every other hook and drops what empties', () => {
    const ours = { type: 'command', command: '/opt/homebrew/opt/tokentrail/libexec/src/hooks/session-end.sh' };
    assert.deepEqual(
      withoutOurHook({ a: 1, hooks: { Stop: [{ matcher: '*', hooks: [ours] }] } }),
      { a: 1 }
    );
    assert.deepEqual(
      withoutOurHook({ hooks: { Stop: [{ matcher: '*', hooks: [ours, { type: 'command', command: 'x' }] }], Pre: [] } }),
      { hooks: { Stop: [{ matcher: '*', hooks: [{ type: 'command', command: 'x' }] }], Pre: [] } }
    );
  });
});

describe('the walk', () => {
  const answers = (...lines: Array<string | null>): Prompt & { asked: string[] } => {
    const asked: string[] = [];
    return {
      asked,
      ask: async (q) => {
        asked.push(q);
        return lines.length > 0 ? lines.shift()! : null;
      },
      close: () => {},
    };
  };

  test('Enter means no: nothing is installed and nothing changes', async () => {
    const h = harness();
    const before = snapshot(h.root);
    const out: string[] = [];
    const walk = await walkSetup(h.ctx, answers('', 'n', '', 'no', ''), (l) => out.push(l));
    assert.deepEqual(walk.applied, []);
    assert.deepEqual(h.installed, []);
    assert.deepEqual(snapshot(h.root), before, 'declining every step changed files');
  });

  test('each step is shown before its question, and q stops the walk', async () => {
    const h = harness();
    const out: string[] = [];
    const prompt = answers('n', 'q');
    const walk = await walkSetup(h.ctx, prompt, (l) => out.push(l));
    assert.equal(walk.stopped, true);
    assert.equal(prompt.asked.length, 2);
    const text = out.join('\n');
    assert.ok(text.indexOf('Step 1 of') < text.indexOf('Writes'), 'plan not shown first');
  });

  test('a yes applies that step only; later steps are planned again after it', async () => {
    const h = harness();
    const out: string[] = [];
    const walk = await walkSetup(h.ctx, answers('y', 'n', 'n', 'n'), (l) => out.push(l));
    assert.deepEqual(walk.applied, ['daemon']);
    assert.deepEqual(h.installed, ['daemon limits=false']);
    assert.match(out.join('\n'), /Undo: tokentrail setup daemon --undo/);
  });

  test('input that ends counts as stop, not yes', async () => {
    const h = harness();
    const walk = await walkSetup(h.ctx, answers(), () => {});
    assert.equal(walk.stopped, true);
    assert.deepEqual(h.installed, []);
  });

  test('the summary marks each step', () => {
    const h = harness();
    applyStep('limits', h.ctx);
    const lines = setupSummary(h.ctx);
    assert.match(lines.find((l) => l.includes('Plan limits'))!, /✓/);
    assert.match(lines.find((l) => l.includes('Background daemon'))!, /tokentrail setup daemon/);
  });
});
