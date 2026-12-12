import { spawn } from 'node:child_process';
import { accessSync, constants, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import {
  daemonBody,
  formatStatusline,
  parseStatuslineInput,
  type StatuslineData,
} from '../lib/statusline.js';
import { TOKEN_HEADER, currentUid, dashboardBaseUrl, readDaemonToken } from '../lib/daemon-identity.js';
import { readStatus, type TrailStatus } from '../lib/status-file.js';

// Claude Code runs the statusline after every response (300 ms debounce),
// and cancels a run that is still going when the next one starts. So this
// command stays thin: no database, no ingest, one loopback round trip with
// a short timeout, and "—" rather than an error when anything is missing.

const DAEMON_TIMEOUT_MS = 800;
const CHAIN_TIMEOUT_MS = 3000;
const STDIN_TIMEOUT_MS = 1000;
const STDIN_LIMIT = 1_000_000;
const CHAIN_OUTPUT_LIMIT = 64_000;

export type StatuslineDeps = {
  fetchImpl: typeof fetch;
  baseUrl: string;
  token: string | null;
  uid: number | null;
  now: () => number;
  columns: number;
  color: boolean;
  runChain: (command: string, stdin: string) => Promise<string>;
  /** status.json, read straight from disk: no round trip to the daemon. */
  readStatus?: () => TrailStatus | null;
};

/**
 * Posts the statusline input to this user's daemon. Checks first that the
 * port answers as this user's Tokentrail, so the token never goes to
 * another account's daemon on the shared loopback. Null on any failure.
 */
export async function askDaemon(
  body: Record<string, unknown>,
  deps: Pick<StatuslineDeps, 'fetchImpl' | 'baseUrl' | 'token' | 'uid'>,
  timeoutMs: number = DAEMON_TIMEOUT_MS,
): Promise<StatuslineData | null> {
  if (!deps.token) return null;
  // A ref'd timer, unlike AbortSignal.timeout's, so the deadline holds even
  // when nothing else keeps the process alive.
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  const signal = abort.signal;
  try {
    const who = await deps.fetchImpl(`${deps.baseUrl}/api/whoami`, { signal });
    if (!who.ok) return null;
    const w = (await who.json()) as { app?: unknown; uid?: unknown };
    if (w.app !== 'tokentrail' || (deps.uid !== null && w.uid !== deps.uid)) return null;
    const res = await deps.fetchImpl(`${deps.baseUrl}/api/statusline`, {
      method: 'POST',
      signal,
      headers: { 'content-type': 'application/json', [TOKEN_HEADER]: deps.token },
      body: JSON.stringify(body),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as StatuslineData;
    return data?.schema === 'tokentrail.statusline.v1' ? data : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The text to print. With `chain`, the user's own statusline command runs
 * alongside on the same stdin; its output keeps the first row(s) and this
 * line goes under it.
 */
export async function renderStatusline(stdinText: string, opts: { chain?: string }, deps: StatuslineDeps): Promise<string> {
  let raw: unknown = null;
  try {
    raw = stdinText.trim() ? JSON.parse(stdinText) : null;
  } catch {
    raw = null;
  }
  const input = parseStatuslineInput(raw);
  const [data, chained] = await Promise.all([
    askDaemon(daemonBody(raw ?? {}), deps),
    opts.chain ? deps.runChain(opts.chain, stdinText).catch(() => '') : Promise.resolve(''),
  ]);
  let status: TrailStatus | null = null;
  try {
    status = deps.readStatus?.() ?? null;
  } catch {
    status = null;
  }
  const ours = formatStatusline(input, data, { now: deps.now(), columns: deps.columns, color: deps.color, status });
  const theirs = chained.replace(/\s+$/, '');
  if (!theirs) return ours;
  return ours === '—' ? theirs : `${theirs}\n${ours}`;
}

/** Runs the chained command the way Claude Code would: same stdin, output only on exit 0. */
export function runChained(command: string, stdin: string, timeoutMs: number = CHAIN_TIMEOUT_MS): Promise<string> {
  return new Promise((resolve) => {
    let out = '';
    let settled = false;
    const done = (v: string) => {
      if (!settled) {
        settled = true;
        resolve(v);
      }
    };
    let child;
    try {
      child = spawn('/bin/sh', ['-c', command], { stdio: ['pipe', 'pipe', 'ignore'], env: process.env });
    } catch {
      done('');
      return;
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      done('');
    }, timeoutMs);
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (d: string) => {
      if (out.length < CHAIN_OUTPUT_LIMIT) out += d;
    });
    child.on('error', () => {
      clearTimeout(timer);
      done('');
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      done(code === 0 ? out.slice(0, CHAIN_OUTPUT_LIMIT) : '');
    });
    child.stdin?.on('error', () => { /* the command may not read stdin */ });
    child.stdin?.end(stdin);
  });
}

function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return Promise.resolve('');
  return new Promise((resolve) => {
    let buf = '';
    let done = false;
    const finish = () => {
      if (!done) {
        done = true;
        resolve(buf.length > STDIN_LIMIT ? '' : buf);
      }
    };
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d: string) => {
      buf += d;
      if (buf.length > STDIN_LIMIT) finish();
    });
    process.stdin.on('end', finish);
    process.stdin.on('error', finish);
    setTimeout(finish, STDIN_TIMEOUT_MS).unref();
  });
}

export type StatuslineOptions = { chain?: string; printConfig?: boolean; color?: boolean };

export async function runStatusline(opts: StatuslineOptions): Promise<void> {
  if (opts.printConfig) {
    console.log(statuslineConfigHelp());
    return;
  }
  const stdin = await readStdin();
  let line = '—';
  try {
    line = await renderStatusline(stdin, { chain: opts.chain }, {
      fetchImpl: fetch,
      baseUrl: dashboardBaseUrl(),
      token: readDaemonToken(),
      uid: currentUid(),
      now: Date.now,
      columns: Number.parseInt(process.env.COLUMNS ?? '', 10),
      color: opts.color !== false && !process.env.NO_COLOR,
      runChain: runChained,
      readStatus: () => readStatus(),
    });
  } catch {
    line = '—';
  }
  // Exit as soon as the line is out: an idle keep-alive socket or the stdin
  // timer must not hold the process while Claude Code waits.
  process.stdout.write(line + '\n', () => process.exit(0));
}

// ── Setup help ───────────────────────────────────────────────────────────

/** Single-quotes a word for sh when it needs it. */
export function shellQuote(s: string): string {
  return /^[A-Za-z0-9_/.,:=@%+-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/** The reverse of shellQuote, for one word; null when it isn't a word shellQuote writes. */
function shellUnquote(word: string): string | null {
  if (/^[A-Za-z0-9_/.,:=@%+-]+$/.test(word)) return word;
  const m = /^'((?:[^']|'\\'')*)'$/.exec(word);
  return m ? m[1]!.replace(/'\\''/g, "'") : null;
}

/**
 * The statusLine a chained Tokentrail block replaced: the command after
 * --chain, with the padding and refreshInterval statuslineSettings carried
 * over. Null when the block chains nothing.
 */
export function unchainedStatusline(block: unknown): Record<string, unknown> | null {
  if (!block || typeof block !== 'object') return null;
  const b = block as Record<string, unknown>;
  if (typeof b.command !== 'string') return null;
  const m = /\sstatusline --chain (.+)$/s.exec(b.command);
  const command = m ? shellUnquote(m[1]!) : null;
  if (command === null) return null;
  const out: Record<string, unknown> = { type: 'command', command };
  if (typeof b.padding === 'number') out.padding = b.padding;
  if (typeof b.refreshInterval === 'number') out.refreshInterval = b.refreshInterval;
  return out;
}

export function onPath(name: string): string | null {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    const p = join(dir, name);
    try {
      accessSync(p, constants.X_OK);
      return p;
    } catch {
      /* next */
    }
  }
  return null;
}

/**
 * The statusLine block to paste into settings.json. An existing statusline
 * command is kept and chained, with its padding and refreshInterval.
 */
export function statuslineSettings(bin: string, existing: unknown): Record<string, unknown> {
  const prev = typeof existing === 'object' && existing !== null ? (existing as Record<string, unknown>) : {};
  const prevCommand = prev.type === 'command' && typeof prev.command === 'string' ? prev.command.trim() : '';
  const command = prevCommand.includes('tokentrail statusline') || prevCommand.includes(`${bin} statusline`)
    ? prevCommand
    : prevCommand
      ? `${shellQuote(bin)} statusline --chain ${shellQuote(prevCommand)}`
      : `${shellQuote(bin)} statusline`;
  const out: Record<string, unknown> = { type: 'command', command };
  if (typeof prev.padding === 'number') out.padding = prev.padding;
  if (typeof prev.refreshInterval === 'number') out.refreshInterval = prev.refreshInterval;
  return out;
}

export function statuslineConfigHelp(
  settingsPath: string = join(homedir(), '.claude', 'settings.json'),
  bin: string = onPath('tokentrail') ?? 'tokentrail',
): string {
  let existing: unknown = null;
  try {
    existing = (JSON.parse(readFileSync(settingsPath, 'utf8')) as { statusLine?: unknown }).statusLine ?? null;
  } catch {
    existing = null;
  }
  const block = statuslineSettings(bin, existing);
  const chained = typeof block.command === 'string' && block.command.includes('--chain');
  return [
    `Add this to ${settingsPath}:`,
    '',
    JSON.stringify({ statusLine: block }, null, 2),
    '',
    chained
      ? 'Your current statusline keeps running: its output stays on top and the Tokentrail line goes under it.'
      : 'Claude Code shows it after the next response.',
    'It reads the running daemon, so start it first (the menu-bar app does, or `tokentrail dashboard`).',
    'Or let Tokentrail add it, after a backup: tokentrail setup statusline --apply (undo: --undo).',
  ].join('\n');
}
