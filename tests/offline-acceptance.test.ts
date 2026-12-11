import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// The acceptance check for offline mode: the daemon, the statusline, the MCP
// server and a full run-all, each started with --offline, with every token
// set and Cursor's cloud switch on, contact nothing outside this Mac.
//
// A preload (fixtures/offline-detector.mjs) records and blocks any
// non-loopback socket, any DNS lookup of a non-local name, and any Keychain
// read. Tokentrail's own fence would refuse a stray connection first, so its
// "[offline] Refused" line counts as a failure too: either means a call site
// skipped its check.

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const entry = join(repoRoot, 'src', 'index.ts');
const tsx = import.meta.resolve('tsx');
const detector = pathToFileURL(join(repoRoot, 'tests', 'fixtures', 'offline-detector.mjs')).href;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
}

type Run = { code: number | null; stdout: string; stderr: string };

describe('offline acceptance: nothing leaves this Mac', () => {
  let root: string;
  let port: number;
  let env: NodeJS.ProcessEnv;
  let log: string;
  let daemon: ChildProcess | null = null;
  let daemonErr = '';
  const stderrs: Record<string, string> = {};

  const start = (name: string, args: string[], stdin?: string, timeoutMs = 60_000): Promise<Run> =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--import', tsx, entry, ...args], { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout!.on('data', (d) => (stdout += String(d)));
      child.stderr!.on('data', (d) => (stderr += String(d)));
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`${name} timed out. stderr: ${stderr}`)); }, timeoutMs);
      child.on('exit', (code) => {
        clearTimeout(timer);
        stderrs[name] = stderr;
        resolve({ code, stdout, stderr });
      });
      child.stdin!.end(stdin ?? '');
    });

  before(async () => {
    root = mkdtempSync(join(tmpdir(), 'tt-offline-acceptance-'));
    for (const d of ['home/.config', 'claude/projects', 'settings', 'log', 'copilot']) mkdirSync(join(root, d), { recursive: true });
    // Cursor's cloud spend switched on: offline has to beat it.
    writeFileSync(join(root, 'settings', 'settings.json'), JSON.stringify({ network: { cursorCloud: true } }));
    log = join(root, 'detector.jsonl');
    port = await freePort();
    env = { ...process.env };
    for (const k of Object.keys(env)) {
      if (/^(TOKENTRAIL_|TRACKER_|CLAUDE_CONFIG_DIR|OPENROUTER_|OLLAMA_|NOTION_|GITHUB_|COPILOT_HOME|NODE_OPTIONS)/.test(k)) delete env[k];
    }
    Object.assign(env, {
      HOME: join(root, 'home'),
      XDG_CONFIG_HOME: join(root, 'home', '.config'),
      TRACKER_DB_PATH: join(root, 'tracker.db'),
      CLAUDE_CONFIG_DIR: join(root, 'claude'),
      TOKENTRAIL_SETTINGS_DIR: join(root, 'settings'),
      TRACKER_LOG_DIR: join(root, 'log'),
      COPILOT_HOME: join(root, 'copilot'),
      TOKENTRAIL_PORT: String(port),
      // Every host has what it needs to be called. Offline must still win.
      GITHUB_TOKEN: 'ghp_offline_test',
      NOTION_TOKEN: 'secret_offline_test',
      NOTION_DATABASE_ID: 'offline-test',
      OPENROUTER_API_KEY: 'sk-or-offline-test',
      TT_DETECTOR_LOG: log,
      NODE_OPTIONS: `--import ${detector}`,
      NO_COLOR: '1',
    });

    daemon = spawn(process.execPath, ['--import', tsx, entry, '--offline', 'dashboard', '--no-open', '--port', String(port)],
      { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
    daemon.stderr!.on('data', (d) => (daemonErr += String(d)));
    await new Promise<void>((resolve, reject) => {
      let out = '';
      const timer = setTimeout(() => reject(new Error(`the daemon didn't start. stderr: ${daemonErr}`)), 45_000);
      daemon!.stdout!.on('data', (d) => {
        out += String(d);
        if (out.includes('Tokentrail dashboard at')) { clearTimeout(timer); resolve(); }
      });
      daemon!.on('exit', (code) => { clearTimeout(timer); reject(new Error(`the daemon exited (${code}). stderr: ${daemonErr}`)); });
    });
  });

  after(() => {
    daemon?.kill('SIGKILL');
    if (root && existsSync(root)) rmSync(root, { recursive: true, force: true });
  });

  test('positive control: the same command online is caught, so a clean offline run means something', async () => {
    // Its own log and settings, so it never mixes with what the offline runs
    // record. The detector blocks the socket before any DNS lookup, so
    // nothing leaves this Mac here either.
    const controlLog = join(root, 'control.jsonl');
    const controlSettings = join(root, 'control-settings');
    mkdirSync(controlSettings);
    const saved = env;
    env = { ...env, TT_DETECTOR_LOG: controlLog, TOKENTRAIL_SETTINGS_DIR: controlSettings, TRACKER_DB_PATH: join(root, 'control.db') };
    try {
      const r = await start('control', ['pricing', 'refresh']);
      assert.equal(r.code, 1, 'the check failed because the request was blocked');
    } finally {
      env = saved;
    }
    const recorded = readFileSync(controlLog, 'utf8');
    assert.match(recorded, /"kind":"connect","what":"platform\.claude\.com:443"/);
    assert.doesNotMatch(recorded, /"kind":"dns"/);
    delete stderrs.control;
  });

  test('the daemon serves the dashboard, limits and its network view', async () => {
    const base = `http://127.0.0.1:${port}`;
    const today = await fetch(`${base}/api/today`);
    assert.equal(today.status, 200);
    await today.arrayBuffer();
    const net = (await (await fetch(`${base}/api/network`)).json()) as { offline: string | null; surfaces: Array<{ on: boolean }> };
    assert.match(net.offline ?? '', /offline/);
    assert.equal(net.surfaces.every((s) => !s.on), true, 'every host is off');
    // A second /api/today after the limits monitor's first refresh is due.
    const again = await fetch(`${base}/api/today`);
    assert.equal(again.status, 200);
    await again.arrayBuffer();
  });

  test('the statusline reports to the daemon', async () => {
    const now = Math.floor(Date.now() / 1000);
    const r = await start('statusline', ['--offline', 'statusline'], JSON.stringify({
      session_id: 'offline-acceptance', cwd: root,
      rate_limits: { five_hour: { used_percentage: 12, resets_at: now + 3600 }, seven_day: { used_percentage: 34, resets_at: now + 86400 } },
    }));
    assert.equal(r.code, 0, r.stderr);
    assert.ok(r.stdout.trim().length > 0, 'the statusline printed a line');
  });

  test('the MCP server answers tool calls', async () => {
    const msgs = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'spend_summary', arguments: {} } },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'claude_limits', arguments: {} } },
    ];
    const r = await start('mcp', ['--offline', 'mcp'], msgs.map((m) => JSON.stringify(m)).join('\n') + '\n');
    assert.equal(r.code, 0, r.stderr);
    const ids = r.stdout.trim().split('\n').map((l) => (JSON.parse(l) as { id: number }).id);
    assert.deepEqual(ids, [1, 2, 3]);
  });

  test('run-all, with every token set, skips each host and says so', async () => {
    const r = await start('run-all', ['--offline', 'run-all'], undefined, 120_000);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /GitHub: skipped PR lookups \(offline/);
    assert.match(r.stdout, /Notion: skipped the sync \(offline/);
    assert.match(r.stdout, /Cursor: skipped account spend from cursor\.com \(offline/);
  });

  test('nothing tried to leave: no blocked connection, lookup or Keychain read, and no fence refusals', async () => {
    const attempts = existsSync(log) ? readFileSync(log, 'utf8').trim() : '';
    assert.equal(attempts, '', `outbound attempts:\n${attempts}`);
    stderrs.daemon = daemonErr;
    for (const [name, err] of Object.entries(stderrs)) {
      assert.doesNotMatch(err, /\[offline\] Refused/, `${name} hit the fence:\n${err}`);
    }
  });
});
