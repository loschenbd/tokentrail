// Claude Code runs the statusline command after every response, waits for it
// to exit 0, and shows nothing if it fails or hangs; a newer run cancels an
// older one. So the process itself must always end, soon, with one line, even
// when the daemon is gone, takes the connection and never answers, or stdin
// never closes. The unit tests check the pieces; this checks the process.
import { describe, test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

// What Claude Code passes (values made up).
const INPUT = JSON.stringify({
  session_id: 'sess-1',
  cwd: '/work/repo',
  model: { id: 'claude-opus-5-5', display_name: 'Opus' },
  cost: { total_cost_usd: 1.5 },
});

// tsx compiles on start, so the budget leaves room for that and a loaded CI
// runner. A hang is what it catches: without the deadlines the run never ends.
const BUDGET_MS = 10_000;

type Run = { code: number | null; signal: NodeJS.Signals | null; stdout: string; ms: number };

function runStatusline(port: number, opts: { closeStdin: boolean }): Promise<Run> {
  const settings = mkdtempSync(join(tmpdir(), 'tt-statusline-'));
  // A token, so it does post to the port (with none it would skip the daemon).
  writeFileSync(join(settings, 'daemon-token'), 'test-token\n');
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const child = spawn(process.execPath, ['--import', 'tsx', join(repoRoot, 'src', 'index.ts'), 'statusline', '--no-color'], {
      cwd: repoRoot,
      env: { ...process.env, TOKENTRAIL_PORT: String(port), TOKENTRAIL_SETTINGS_DIR: settings, COLUMNS: '120' },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d: string) => (stdout += d));
    const kill = setTimeout(() => child.kill('SIGKILL'), BUDGET_MS * 2);
    child.on('error', reject);
    child.on('close', (code, signal) => {
      clearTimeout(kill);
      resolve({ code, signal, stdout, ms: Date.now() - t0 });
    });
    child.stdin.write(INPUT);
    if (opts.closeStdin) child.stdin.end();
  });
}

/** A port nothing listens on. */
async function deadPort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

/** A daemon that takes the connection and never answers. */
const held: Socket[] = [];
let silent: Server | null = null;
async function silentPort(): Promise<number> {
  silent = createServer((sock) => held.push(sock));
  await new Promise<void>((r) => silent!.listen(0, '127.0.0.1', r));
  return (silent.address() as { port: number }).port;
}

after(() => {
  for (const s of held) s.destroy();
  silent?.close();
});

function assertOneLine(r: Run, what: string) {
  assert.equal(r.signal, null, `${what}: killed after ${r.ms} ms, so it hung`);
  assert.equal(r.code, 0, `${what}: exit ${r.code}; Claude Code shows nothing unless it's 0`);
  assert.ok(r.ms < BUDGET_MS, `${what}: took ${r.ms} ms`);
  const lines = r.stdout.split('\n');
  assert.equal(lines.length, 2, `${what}: one line and its newline, got ${JSON.stringify(r.stdout)}`);
  assert.ok((lines[0] ?? '').length > 0 && lines[1] === '', `${what}: ${JSON.stringify(r.stdout)}`);
}

describe('tokentrail statusline, as Claude Code runs it', () => {
  test('no daemon on the port: one line from stdin alone, exit 0', async () => {
    const r = await runStatusline(await deadPort(), { closeStdin: true });
    assertOneLine(r, 'dead port');
    assert.match(r.stdout, /session ~\$1\.50/);
  });

  test('a daemon that never answers: it gives up and still prints its line', async () => {
    const r = await runStatusline(await silentPort(), { closeStdin: true });
    assertOneLine(r, 'silent daemon');
    assert.match(r.stdout, /session ~\$1\.50/);
  });

  test('stdin that never closes: it stops waiting and still prints its line', async () => {
    const r = await runStatusline(await deadPort(), { closeStdin: false });
    assertOneLine(r, 'open stdin');
  });
});
