import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type DatabaseType from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { seedDemoLedger, writeDemoTranscripts } from '../src/demo/ledger.js';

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

// The first run, end to end, the way a new Mac sees it: the real CLI with a
// temp home folder, so the ledger and settings land where they would by
// default. A preloaded detector records any network call, Keychain read or
// system command (launchctl, pkill, open, osascript, defaults) in every
// process, the background read included. The acceptance bar: a dollar figure
// first, then zero changes to launchd, ~/.claude or the repo's settings
// before consent.

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const entry = join(repoRoot, 'src', 'index.ts');
const tsx = import.meta.resolve('tsx');
const detector = pathToFileURL(join(repoRoot, 'tests', 'fixtures', 'offline-detector.mjs')).href;
const require = createRequire(import.meta.url);
const Database = require('better-sqlite3') as typeof DatabaseType;
const SYSTEM_COMMANDS = '(^|/)(launchctl|pkill|open|osascript|defaults|brew)$';
// Tokentrail's own folders under ~/Library/Application Support (the ledger,
// settings): the only place the first run may write. Case-insensitive, as on
// a default macOS volume.
const OWN = /^Library\/Application Support\/tokentrail(\/|$)/i;

type World = { root: string; home: string; repo: string; log: string; env: NodeJS.ProcessEnv; sessions: number };

function world(): World {
  const root = tempDir('tt-first-run-');
  const home = join(root, 'home');
  const repo = join(root, 'repo');
  mkdirSync(join(home, '.claude'), { recursive: true });
  // A Claude Code setup the first run must not touch.
  writeFileSync(join(home, '.claude', 'settings.json'), '{\n  "statusLine": { "type": "command", "command": "~/bin/line.sh" }\n}\n');
  const seed = new Database(':memory:');
  runMigrations(seed);
  seedDemoLedger(seed);
  writeDemoTranscripts(seed, join(home, '.claude'), { mtimes: true });
  seed.close();
  mkdirSync(join(repo, '.claude'), { recursive: true });
  execFileSync('git', ['init', '-q', repo]);
  writeFileSync(join(repo, '.claude', 'settings.json'), '{ "permissions": { "allow": [] } }\n');
  const sessions = new Set(
    walkFiles(join(home, '.claude', 'projects'))
      .filter((f) => f.endsWith('.jsonl') && !f.includes('/subagents/'))
      .map((f) => f.replace(/^.*\//, '').replace(/\.jsonl$/, ''))
  ).size;
  const log = join(root, 'detector.jsonl');
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(TOKENTRAIL_|TRACKER_|CLAUDE_CONFIG_DIR|OPENROUTER_|OLLAMA_|NOTION_|GITHUB_|NODE_OPTIONS|XDG_)/.test(k)) delete env[k];
  }
  Object.assign(env, {
    HOME: home,
    // Every token set, so a call site that skipped its check would try.
    GITHUB_TOKEN: 'ghp_test_not_real',
    NOTION_TOKEN: 'ntn_test_not_real',
    NOTION_DATABASE_ID: '00000000000000000000000000000000',
    OPENROUTER_API_KEY: 'sk-or-test-not-real',
    NODE_OPTIONS: `--import ${detector}`,
    TT_DETECTOR_LOG: log,
    TT_DETECTOR_EXEC: SYSTEM_COMMANDS,
    TT_DETECTOR_EXITS: '1',
  });
  return { root, home, repo, log, env, sessions };
}

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (lstatSync(p).isDirectory()) walk(p);
      else out.push(p);
    }
  };
  if (existsSync(dir)) walk(dir);
  return out;
}

/** Every path under dir with its bytes and mtime (links as their target). */
function snapshot(dir: string, skip: (rel: string) => boolean = () => false): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const rel = relative(dir, p);
      if (skip(rel)) continue;
      // A file can go between readdir and here: SQLite deletes the ledger's
      // -shm as the background read's process ends, just after it reports
      // its exit. Gone is what the snapshot records, as it would a moment later.
      try {
        const st = lstatSync(p);
        if (st.isSymbolicLink()) out.set(rel, `-> ${readlinkSync(p)}`);
        else if (st.isDirectory()) {
          out.set(rel + '/', 'dir');
          walk(p);
        } else out.set(rel, `${readFileSync(p).toString('base64')}@${statSync(p).mtimeMs}`);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }
  };
  walk(dir);
  return out;
}

function changes(before: Map<string, string>, after: Map<string, string>): string[] {
  const keys = new Set([...before.keys(), ...after.keys()]);
  return [...keys].filter((k) => before.get(k) !== after.get(k)).sort();
}

type Run = { code: number | null; stdout: string; stderr: string };

function run(w: World, args: string[], stdin = '', timeoutMs = 60_000): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', tsx, entry, ...args], { cwd: w.repo, env: w.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout!.on('data', (d) => (stdout += String(d)));
    child.stderr!.on('data', (d) => (stderr += String(d)));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`tokentrail ${args.join(' ')} timed out. stderr: ${stderr}`));
    }, timeoutMs);
    // 'close', not 'exit': at 'exit' the stdio pipes may still hold the last
    // lines, and under a loaded test run they arrived late.
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin!.end(stdin);
  });
}

type Record_ = { kind: string; what: string; argv: string };
const records = (w: World): Record_[] =>
  existsSync(w.log) ? readFileSync(w.log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record_) : [];

/** Wait for the detached background read (`welcome --backfill`) to exit. */
async function backfillExit(w: World, timeoutMs = 60_000): Promise<Record_> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const r = records(w).find((x) => x.kind === 'exit' && x.argv.includes('--backfill'));
    if (r) return r;
    if (Date.now() > until) throw new Error('the background read never finished');
    await new Promise((res) => setTimeout(res, 100));
  }
}

function ledgerSessions(w: World): number {
  const path = join(w.home, 'Library', 'Application Support', 'tokentrail', 'tracker.db');
  const db = new Database(path, { readonly: true });
  try {
    return (db.prepare('SELECT COUNT(DISTINCT session_id) AS n FROM usage_events').get() as { n: number }).n;
  } finally {
    db.close();
  }
}

async function firstRunAcceptance(args: string[], stdin: string) {
  const w = world();
  const homeBefore = snapshot(w.home);
  const repoBefore = snapshot(w.repo, (rel) => rel === '.git' || rel.startsWith('.git/'));
  const r = await run(w, args, stdin);
  assert.equal(r.code, 0, `exit ${r.code}. stderr: ${r.stderr}`);

  // A dollar figure for the last week, before anything about set-up.
  const figure = r.stdout.search(/^Last 7 days \(.+\): \$[\d,]+\.\d\d estimated$/m);
  assert.ok(figure >= 0, `no figure in:\n${r.stdout}`);
  assert.ok(figure < r.stdout.indexOf('Set-up steps'), 'set-up came before the figure');
  assert.match(r.stdout, /Reading the other \d+ transcript files in the background/);
  assert.match(r.stdout, /^Nothing changed outside Tokentrail's ledger\.$/m);

  const exit = await backfillExit(w);
  assert.equal(exit.what, '0', 'the background read failed');
  assert.equal(ledgerSessions(w), w.sessions, 'the background read missed sessions');

  // Nothing outside Tokentrail's own folder changed, in any process.
  const homeChanged = changes(homeBefore, snapshot(w.home)).filter((p) => !OWN.test(p) && p !== 'Library/' && p !== 'Library/Application Support/');
  assert.deepEqual(homeChanged, [], 'the first run changed files in the home folder');
  assert.equal(existsSync(join(w.home, 'Library', 'LaunchAgents')), false, 'created LaunchAgents');
  assert.deepEqual(changes(repoBefore, snapshot(w.repo, (rel) => rel === '.git' || rel.startsWith('.git/'))), [], 'changed the repo');
  const reached = records(w).filter((x) => x.kind !== 'exit');
  assert.deepEqual(reached, [], `network, Keychain or system commands: ${JSON.stringify(reached)}`);
  return { w, r };
}

describe('first-run acceptance: a figure first, nothing changed before consent', () => {
  test('bare tokentrail on an empty ledger: the first run, listing the steps', async () => {
    const { r } = await firstRunAcceptance([], '');
    assert.match(r.stdout, /^Set-up steps, none applied yet:$/m);
  });

  test('answering no to every step, then stopping', async () => {
    const { r } = await firstRunAcceptance(['welcome', '--ask'], 'n\n\nno\nq\n');
    assert.match(r.stdout, /^Step 1 of \d+ · Background daemon$/m);
    assert.match(r.stdout, /^Stopped\. tokentrail setup picks up from here\.$/m);
    assert.match(r.stdout, /"Claude Code-credentials" item in your login Keychain/);
  });

  test('bare tokentrail on a filled ledger still prints help', async () => {
    const { w } = await firstRunAcceptance([], '');
    const r = await run(w, []);
    assert.doesNotMatch(r.stdout, /Last 7 days/);
    assert.match(r.stdout + r.stderr, /Usage: tokentrail/);
  });
});

// Controls: the same harness does see a change, a system command and a
// network call when there is one, so the empty results above mean something.
describe('first-run acceptance controls', () => {
  test('a step someone accepts shows up as a change', async () => {
    const w = world();
    const before = snapshot(w.home);
    const r = await run(w, ['setup', 'skills', '--apply']);
    assert.equal(r.code, 0, r.stderr);
    const changed = changes(before, snapshot(w.home)).filter((p) => !OWN.test(p));
    assert.ok(changed.includes('.claude/skills/tokentrail-spend'), `skills link not seen: ${changed.join(', ')}`);
  });

  test('a system command is caught', async () => {
    const w = world();
    const agents = join(w.home, 'Library', 'LaunchAgents');
    mkdirSync(agents, { recursive: true });
    writeFileSync(join(agents, 'com.tokentrail.daemon.plist'), '<plist/>');
    await run(w, ['setup', 'daemon', '--undo']);
    const seen = records(w).filter((x) => x.kind === 'exec');
    assert.ok(seen.some((x) => /launchctl unload/.test(x.what)), `launchctl not caught: ${JSON.stringify(seen)}`);
  });

  test('a network call is caught', async () => {
    const w = world();
    await run(w, ['pricing', 'refresh']);
    const seen = records(w).filter((x) => x.kind === 'connect');
    assert.ok(seen.some((x) => /:443$/.test(x.what)), `no connection caught: ${JSON.stringify(records(w))}`);
  });
});
