import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DAEMON_NODE_OPTIONS } from '../src/lib/daemon-node-options.js';
import { DAEMON_LABEL, renderDaemonPlist } from '../src/commands/init.js';
import { ensureDaemonNodeOptions, plistWithNodeOptions } from '../src/commands/daemon-options.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = { tokentrailBin: '/opt/homebrew/bin/tokentrail', workingDir: '/tmp/tt', trackerDbPath: '/tmp/tt/tracker.db' };
const current = renderDaemonPlist(args);
// What `tokentrail init` wrote before the daemon had V8 options: today's plist without them.
const before = current.replace(`    <key>NODE_OPTIONS</key>\n    <string>${DAEMON_NODE_OPTIONS}</string>\n`, '');
const launchd = { XPC_SERVICE_NAME: DAEMON_LABEL, HOME: '/tmp/tt-home', TRACKER_DB_PATH: '/tmp/tt/tracker.db' };

const plistAt = (xml: string | null) => {
  const dir = mkdtempSync(join(tmpdir(), 'tt-daemon-options-'));
  const path = join(dir, `${DAEMON_LABEL}.plist`);
  if (xml !== null) writeFileSync(path, xml);
  return path;
};
const lint = (xml: string) => {
  if (!existsSync('/usr/bin/plutil')) return;
  const path = plistAt(xml);
  execFileSync('/usr/bin/plutil', ['-lint', path], { stdio: 'pipe' });
};
const recorder = () => {
  const calls: Array<{ file: string; argv: string[]; env: Record<string, string | undefined> }> = [];
  const execve = (file: string, argv: string[], env: Record<string, string | undefined>) => { calls.push({ file, argv, env }); };
  return { calls, execve };
};

describe("an older install's plist gains the daemon's V8 options", () => {
  test('a plist from before them becomes exactly the one init writes now', () => {
    assert.notEqual(before, current);
    assert.equal(plistWithNodeOptions(before), current);
    lint(current);
  });

  test("a plist that has them, or sets NODE_OPTIONS to something of its own, is left as it is", () => {
    assert.equal(plistWithNodeOptions(current), null);
    const own = current.replace(DAEMON_NODE_OPTIONS, '--max-old-space-size=512');
    assert.equal(plistWithNodeOptions(own), null);
  });

  test('a plist with no environment at all gets one', () => {
    const bare = before.replace(/  <key>EnvironmentVariables<\/key>\n  <dict>\n[\s\S]*?  <\/dict>\n/, '');
    assert.doesNotMatch(bare, /EnvironmentVariables/);
    const out = plistWithNodeOptions(bare)!;
    assert.match(out, new RegExp(`<key>EnvironmentVariables</key>\\s*<dict>\\s*<key>NODE_OPTIONS</key>\\s*<string>${DAEMON_NODE_OPTIONS}</string>\\s*</dict>`));
    lint(out);
  });
});

describe('the launchd daemon at start', () => {
  const node = '/opt/homebrew/opt/node@24/bin/node';
  // As process.argv has it: node, then the bin launchd ran, then its arguments.
  const run = { execPath: node, argv: [node, '/opt/homebrew/bin/tokentrail', 'dashboard', '--no-open'], execArgv: [] as string[] };

  test('started from an older plist: updates the plist, then re-runs itself in place with the options', () => {
    const plistPath = plistAt(before);
    const r = recorder();
    const lines: string[] = [];
    const out = ensureDaemonNodeOptions({ ...run, env: { ...launchd }, plistPath, execve: r.execve, log: (l) => lines.push(l) });
    assert.deepEqual(out, { plist: 'updated', process: 're-exec' });
    assert.equal(readFileSync(plistPath, 'utf8'), current);
    assert.equal(r.calls.length, 1);
    assert.equal(r.calls[0]!.file, run.execPath);
    assert.deepEqual(r.calls[0]!.argv, [node, '/opt/homebrew/bin/tokentrail', 'dashboard', '--no-open']);
    assert.equal(r.calls[0]!.env.NODE_OPTIONS, DAEMON_NODE_OPTIONS);
    // launchd's label stays, so the re-run is still the daemon (and then has nothing to do).
    assert.equal(r.calls[0]!.env.XPC_SERVICE_NAME, DAEMON_LABEL);
    assert.equal(r.calls[0]!.env.TRACKER_DB_PATH, launchd.TRACKER_DB_PATH);
    assert.ok(lines.some((l) => l.includes(DAEMON_NODE_OPTIONS)), lines.join('\n'));
  });

  test('started with them: nothing to do', () => {
    const plistPath = plistAt(current);
    const r = recorder();
    const out = ensureDaemonNodeOptions({ ...run, env: { ...launchd, NODE_OPTIONS: DAEMON_NODE_OPTIONS }, plistPath, execve: r.execve, log: () => {} });
    assert.deepEqual(out, { plist: 'current', process: 'running-with' });
    assert.equal(r.calls.length, 0);
  });

  test("someone's own NODE_OPTIONS wins, in the plist and in the process", () => {
    const own = current.replace(DAEMON_NODE_OPTIONS, '--max-old-space-size=512');
    const plistPath = plistAt(own);
    const r = recorder();
    const out = ensureDaemonNodeOptions({ ...run, env: { ...launchd, NODE_OPTIONS: '--max-old-space-size=512' }, plistPath, execve: r.execve, log: () => {} });
    assert.deepEqual(out, { plist: 'kept', process: 'kept' });
    assert.equal(readFileSync(plistPath, 'utf8'), own);
    assert.equal(r.calls.length, 0);
  });

  test('on a Node without process.execve the plist still changes, for the next load', () => {
    const plistPath = plistAt(before);
    const lines: string[] = [];
    const out = ensureDaemonNodeOptions({ ...run, env: { ...launchd }, plistPath, execve: null, log: (l) => lines.push(l) });
    assert.deepEqual(out, { plist: 'updated', process: 'no-execve' });
    assert.equal(readFileSync(plistPath, 'utf8'), current);
    assert.ok(lines.some((l) => /next/i.test(l)), lines.join('\n'));
  });

  test("a re-run that fails doesn't stop the daemon: it carries on without the options", () => {
    // process.execve throws with an errno code, and the process carries on as it was.
    const plistPath = plistAt(before);
    const lines: string[] = [];
    const execve = () => { throw Object.assign(new Error('ENOENT: no such file or directory, execve'), { code: 'ENOENT' }); };
    const out = ensureDaemonNodeOptions({ ...run, env: { ...launchd }, plistPath, execve, log: (l) => lines.push(l) });
    assert.deepEqual(out, { plist: 'updated', process: 'exec-failed' });
    assert.equal(readFileSync(plistPath, 'utf8'), current);
    assert.ok(lines.some((l) => l.includes('ENOENT')), lines.join('\n'));
  });

  test("a plist it can't read or write doesn't stop the daemon", () => {
    const r = recorder();
    const gone = ensureDaemonNodeOptions({ ...run, env: { ...launchd }, plistPath: plistAt(null), execve: r.execve, log: () => {} });
    assert.deepEqual(gone, { plist: 'missing', process: 're-exec' });

    const plistPath = plistAt(before);
    chmodSync(dirname(plistPath), 0o555);
    try {
      const out = ensureDaemonNodeOptions({ ...run, env: { ...launchd }, plistPath, execve: r.execve, log: () => {} });
      assert.deepEqual(out, { plist: 'failed', process: 're-exec' });
      assert.equal(readFileSync(plistPath, 'utf8'), before);
    } finally {
      chmodSync(dirname(plistPath), 0o755);
    }
  });

  test('anything but the launchd daemon is left alone', () => {
    const plistPath = plistAt(before);
    const r = recorder();
    assert.equal(ensureDaemonNodeOptions({ ...run, env: { HOME: '/tmp/tt-home' }, plistPath, execve: r.execve, log: () => {} }), null);
    assert.equal(readFileSync(plistPath, 'utf8'), before);
    assert.equal(r.calls.length, 0);
  });

  test('the dashboard command does this before anything else', () => {
    const src = readFileSync(join(repoRoot, 'src', 'commands', 'dashboard.ts'), 'utf8');
    const body = src.slice(src.indexOf('export async function runDashboard'));
    const first = body.indexOf('ensureDaemonNodeOptions(');
    assert.ok(first > 0, 'runDashboard calls ensureDaemonNodeOptions');
    assert.ok(first < body.indexOf('ensureDaemonToken('), 'before the token, the limits monitor and the server');
  });
});

describe('the re-run, for real', { skip: typeof (process as { execve?: unknown }).execve !== 'function' && 'this Node has no process.execve' }, () => {
  test('keeps the pid, gains the options, and runs once more only', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tt-reexec-'));
    mkdirSync(join(dir, 'LaunchAgents'));
    const plistPath = join(dir, 'LaunchAgents', `${DAEMON_LABEL}.plist`);
    writeFileSync(plistPath, before);
    const script = join(dir, 'start.mjs');
    writeFileSync(script, [
      `import { ensureDaemonNodeOptions } from ${JSON.stringify(join(repoRoot, 'src', 'commands', 'daemon-options.ts'))};`,
      `console.log(JSON.stringify({ pid: process.pid, options: process.env.NODE_OPTIONS ?? null }));`,
      `const r = ensureDaemonNodeOptions({ plistPath: ${JSON.stringify(plistPath)}, log: () => {} });`,
      `console.log(JSON.stringify({ after: r }));`,
    ].join('\n'));
    const env: NodeJS.ProcessEnv = { ...process.env, XPC_SERVICE_NAME: DAEMON_LABEL };
    delete env.NODE_OPTIONS;
    const out = execFileSync(process.execPath, ['--import', 'tsx', script], { cwd: repoRoot, env, encoding: 'utf8' })
      .trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.equal(out.length, 3, JSON.stringify(out));
    assert.deepEqual(out[0], { pid: out[1]!.pid, options: null });
    assert.deepEqual(out[1], { pid: out[0]!.pid, options: DAEMON_NODE_OPTIONS });
    assert.deepEqual(out[2], { after: { plist: 'current', process: 'running-with' } });
    assert.equal(readFileSync(plistPath, 'utf8'), current);
  });
});
