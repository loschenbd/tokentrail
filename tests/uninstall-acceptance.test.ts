import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Uninstall end to end, as the build note's acceptance check reads: install
// on a clean home, run init in two repos, uninstall; afterwards launchd's
// agents folder (Login Items) and ~/.claude hold nothing of Tokentrail's, and
// each repo's settings are as they were. The real CLI runs with a temp home
// folder; a preloaded detector records and blocks launchctl, pkill, defaults
// and any network call.

const roots: string[] = [];
after(() => {
  for (const d of roots) rmSync(d, { recursive: true, force: true });
});

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const entry = join(repoRoot, 'src', 'index.ts');
const tsx = import.meta.resolve('tsx');
const detector = pathToFileURL(join(repoRoot, 'tests', 'fixtures', 'offline-detector.mjs')).href;
const SYSTEM_COMMANDS = '(^|/)(launchctl|pkill|open|osascript|defaults|brew)$';
const MENUBAR = 'com.benjaminloschen.tokentrail.menubar';
const CLAUDE = '{\n  "statusLine": { "type": "command", "command": "~/bin/line.sh" }\n}\n';
const THEIRS = '{\n    "permissions": {"allow": ["Bash(npm test)"]}\n}\n';

type World = { root: string; home: string; repos: [string, string, string]; log: string; env: NodeJS.ProcessEnv };

function world(): World {
  const root = mkdtempSync(join(tmpdir(), 'tt-uninstall-e2e-'));
  roots.push(root);
  const home = join(root, 'home');
  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(join(home, '.claude', 'settings.json'), CLAUDE);
  // app and api get init; web gets only `tokentrail install-hook`.
  const repos: [string, string, string] = [join(root, 'app'), join(root, 'api'), join(root, 'web')];
  for (const r of repos) execFileSync('git', ['init', '-q', r]);
  mkdirSync(join(repos[0], '.claude'));
  writeFileSync(join(repos[0], '.claude', 'settings.json'), THEIRS);
  const log = join(root, 'detector.jsonl');
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(TOKENTRAIL_|TRACKER_|CLAUDE_CONFIG_DIR|NODE_OPTIONS|XDG_)/.test(k)) delete env[k];
  }
  Object.assign(env, {
    HOME: home,
    NODE_OPTIONS: `--import ${detector}`,
    TT_DETECTOR_LOG: log,
    TT_DETECTOR_EXEC: SYSTEM_COMMANDS,
  });
  return { root, home, repos, log, env };
}

type Run = { code: number | null; stdout: string; stderr: string };

function run(w: World, cwd: string, args: string[], timeoutMs = 60_000): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', tsx, entry, ...args], { cwd, env: w.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout!.on('data', (d) => (stdout += String(d)));
    child.stderr!.on('data', (d) => (stderr += String(d)));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`tokentrail ${args.join(' ')} timed out. stderr: ${stderr}`));
    }, timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin!.end();
  });
}

/**
 * Every path under dir with its bytes and mtime (links as their target), .git
 * left out. Without mtimes, for files put back: restoring a file rewrites it.
 */
function snapshot(dir: string, mtimes = true): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (d: string) => {
    if (!existsSync(d)) return;
    for (const name of readdirSync(d)) {
      if (name === '.git') continue;
      const p = join(d, name);
      const st = lstatSync(p);
      if (st.isSymbolicLink()) out.set(relative(dir, p), `-> ${readlinkSync(p)}`);
      else if (st.isDirectory()) {
        out.set(relative(dir, p) + '/', 'dir');
        walk(p);
      } else out.set(relative(dir, p), readFileSync(p).toString('base64') + (mtimes ? `@${statSync(p).mtimeMs}` : ''));
    }
  };
  walk(dir);
  return out;
}

function changes(before: Map<string, string>, after: Map<string, string>): string[] {
  const keys = new Set([...before.keys(), ...after.keys()]);
  return [...keys].filter((k) => before.get(k) !== after.get(k)).sort();
}

type Record_ = { kind: string; what: string };
const records = (w: World): Record_[] =>
  existsSync(w.log) ? readFileSync(w.log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record_) : [];

test('install, init in two repos, uninstall: nothing of Tokentrail is left', async () => {
  const w = world();
  const reposBefore = w.repos.map((r) => snapshot(r, false));
  const ok = (r: Run, what: string) => assert.equal(r.code, 0, `${what} failed:\n${r.stdout}\n${r.stderr}`);

  // Install: init in both repos (the checkout has no built app), the statusline,
  // and the app as Homebrew's build leaves it, with its agent and preferences.
  for (const r of w.repos.slice(0, 2)) ok(await run(w, r, ['init', '--skip-app', '--node-path', process.execPath]), `init in ${r}`);
  ok(await run(w, w.root, ['install-hook', '--repo', w.repos[2]]), 'install-hook');
  ok(await run(w, w.repos[0], ['setup', 'statusline', '--apply']), 'setup statusline');
  const agents = join(w.home, 'Library', 'LaunchAgents');
  mkdirSync(join(w.home, 'Applications', 'Tokentrail.app', 'Contents'), { recursive: true });
  writeFileSync(join(w.home, 'Applications', 'Tokentrail.app', 'Contents', 'Info.plist'), `<string>${MENUBAR}</string>`);
  writeFileSync(join(agents, `${MENUBAR}.plist`), '<plist/>');
  mkdirSync(join(w.home, 'Library', 'Preferences'), { recursive: true });
  writeFileSync(join(w.home, 'Library', 'Preferences', `${MENUBAR}.plist`), 'prefs');

  // It is installed: both agents, the links, a hook in each repo, the statusline.
  assert.deepEqual(readdirSync(agents).sort(), [`${MENUBAR}.plist`, 'com.tokentrail.daemon.plist']);
  assert.ok(readdirSync(join(w.home, '.claude', 'skills')).includes('tokentrail-spend'));
  for (const r of w.repos) assert.match(readFileSync(join(r, '.claude', 'settings.json'), 'utf8'), /session-end\.sh/);
  assert.match(readFileSync(join(w.home, '.claude', 'settings.json'), 'utf8'), /statusline --chain/);

  // A dry run, and a run with no terminal and no --yes, change nothing.
  const everything = () => [w.home, ...w.repos].map((d) => snapshot(d));
  const installed = everything();
  const dry = await run(w, w.root, ['uninstall', '--dry-run']);
  ok(dry, 'uninstall --dry-run');
  assert.match(dry.stdout, /Dry run: nothing changed/);
  const refused = await run(w, w.root, ['uninstall']);
  assert.equal(refused.code, 1, refused.stdout + refused.stderr);
  assert.deepEqual(everything().map((s, i) => changes(installed[i]!, s)), [[], [], [], []]);

  // Uninstall, from a folder that isn't either repo.
  const seen = records(w).length;
  const done = await run(w, w.root, ['uninstall', '--yes']);
  ok(done, 'uninstall --yes');
  assert.equal(done.stderr, '');

  // launchd's agents folder and ~/.claude hold nothing of Tokentrail's.
  assert.deepEqual(readdirSync(agents), []);
  const claudeLinks: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const st = lstatSync(p);
      if (st.isSymbolicLink()) claudeLinks.push(`${p} -> ${readlinkSync(p)}`);
      else if (st.isDirectory()) walk(p);
    }
  };
  walk(join(w.home, '.claude'));
  assert.deepEqual(claudeLinks.filter((l) => /tokentrail/i.test(l)), []);
  assert.equal(readFileSync(join(w.home, '.claude', 'settings.json'), 'utf8'), CLAUDE);
  assert.equal(existsSync(join(w.home, 'Applications', 'Tokentrail.app')), false);
  assert.equal(existsSync(join(w.home, 'Library', 'Application Support', 'Tokentrail')), false);

  // Each repo's settings are as they were before init, byte for byte.
  assert.deepEqual(w.repos.map((r, i) => changes(reposBefore[i]!, snapshot(r, false))), [[], [], []]);

  // What it ran: the app quit, both agents unloaded, the preferences deleted. No network.
  const ran = records(w).slice(seen);
  assert.deepEqual(ran.filter((r) => r.kind !== 'exec'), []);
  const execs = ran.map((r) => r.what);
  for (const want of [
    /pkill -f Tokentrail\.app/,
    new RegExp(`launchctl unload .*/LaunchAgents/${MENUBAR}\\.plist$`),
    /launchctl unload .*\/LaunchAgents\/com\.tokentrail\.daemon\.plist$/,
    new RegExp(`defaults delete ${MENUBAR}$`),
  ]) {
    assert.ok(execs.some((e) => want.test(e)), `never ran ${want}:\n${execs.join('\n')}`);
  }
  assert.equal(execs.length, 4, execs.join('\n'));
});
