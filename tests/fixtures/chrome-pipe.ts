// Headless Chrome for tests, spoken to over --remote-debugging-pipe (as
// scripts/capture.mjs does), so there is nothing to install. Tests that need
// it skip when no Chrome is found; CHROME_PATH picks one.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';

export const CHROME: string | undefined = process.env.CHROME_PATH || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].find((p) => existsSync(p));

type Msg = { id?: number; method?: string; params?: Record<string, unknown>; sessionId?: string; result?: unknown; error?: { message: string; code: number } };

export type Chrome = {
  send: <T = Record<string, unknown>>(method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<T>;
  /** Resolves with the next event of this name (in this session), or rejects after `ms`. */
  next: (method: string, sessionId?: string, ms?: number) => Promise<Record<string, unknown>>;
  /** Called for every event. Returns what stops it. */
  on: (fn: (m: Msg) => void) => () => void;
  /** Stops Chrome, waits for it to go, and removes its profile. */
  close: () => Promise<void>;
};

export function startChrome(): Chrome {
  if (!CHROME) throw new Error('No Chrome or Chromium found. Set CHROME_PATH.');
  const profile = mkdtempSync(join(tmpdir(), 'tt-chrome-'));
  // --use-mock-keychain: on macOS Chrome can ask the keychain for its storage
  // key, and the dialog that raises blocks a headless run with nobody to answer
  // it (a test that pointed HOME elsewhere hung on it for good).
  const args = ['--headless=new', '--remote-debugging-pipe', `--user-data-dir=${profile}`, '--use-mock-keychain', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--disable-background-networking', '--window-size=1280,900', 'about:blank'];
  if (process.getuid?.() === 0) args.unshift('--no-sandbox');
  const proc: ChildProcess = spawn(CHROME, args, { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const toChrome = proc.stdio[3] as Writable;
  const fromChrome = proc.stdio[4] as Readable;
  let buf = Buffer.alloc(0);
  let nextId = 0;
  const pending = new Map<number, { ok: (v: unknown) => void; fail: (e: Error) => void }>();
  const listeners = new Set<(m: Msg) => void>();
  fromChrome.on('data', (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk]);
    let end: number;
    while ((end = buf.indexOf(0)) !== -1) {
      const msg = JSON.parse(buf.subarray(0, end).toString('utf8')) as Msg;
      buf = buf.subarray(end + 1);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { ok, fail } = pending.get(msg.id)!;
        pending.delete(msg.id);
        if (msg.error) fail(new Error(`${msg.error.message} (${msg.error.code})`));
        else ok(msg.result);
      } else {
        for (const l of listeners) l(msg);
      }
    }
  });
  const send = <T>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> =>
    new Promise((ok, fail) => {
      const id = ++nextId;
      pending.set(id, { ok: ok as (v: unknown) => void, fail });
      toChrome.write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0');
    });
  const on = (fn: (m: Msg) => void) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  };
  const next = (method: string, sessionId?: string, ms = 10_000) =>
    new Promise<Record<string, unknown>>((ok, fail) => {
      const timer = setTimeout(() => {
        stop();
        fail(new Error(`no ${method} within ${ms} ms`));
      }, ms);
      const stop = on((m) => {
        if (m.method === method && m.sessionId === sessionId) {
          clearTimeout(timer);
          stop();
          ok(m.params ?? {});
        }
      });
    });
  const close = async () => {
    // Chrome writes to its profile until it has gone: remove it after.
    const gone = new Promise<void>((r) => {
      if (proc.exitCode !== null || proc.signalCode !== null) r();
      else proc.once('exit', () => r());
    });
    proc.kill();
    await Promise.race([gone, new Promise((r) => setTimeout(r, 5000))]);
    if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
    toChrome.destroy();
    fromChrome.destroy();
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      /* a temp folder left behind is no failure */
    }
  };
  return { send, next, on, close };
}

/** One tab, with the few things a test does in it. */
export async function openTab(chrome: Chrome) {
  const { targetId } = await chrome.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await chrome.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
  const s = (method: string, params: Record<string, unknown> = {}) => chrome.send(method, params, sessionId);
  await s('Page.enable');
  await s('Runtime.enable');
  await s('Network.enable');
  await s('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });

  /** Run an expression in the page; promises are awaited, the value comes back as JSON. */
  const evaluate = async <T>(expression: string): Promise<T> => {
    const r = await chrome.send<{ result: { value?: T }; exceptionDetails?: { text: string; exception?: { description?: string } } }>(
      'Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (r.exceptionDetails) throw new Error(`in the page: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
    return r.result.value as T;
  };

  const goto = async (url: string) => {
    const loaded = chrome.next('Page.loadEventFired', sessionId, 20_000);
    await s('Page.navigate', { url });
    await loaded;
  };

  /** A real pointer click at an element's middle: modifiers 2 Ctrl, 4 Meta, 8 Shift; button left or middle. */
  const click = async (selector: string, opts: { modifiers?: number; button?: 'left' | 'middle' } = {}) => {
    const box = await evaluate<{ x: number; y: number } | null>(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      // A real pointer can only press what's on screen.
      const before = el.getBoundingClientRect();
      if (before.top < 0 || before.bottom > innerHeight) el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    if (!box) throw new Error(`nothing matches ${selector}`);
    const base = { x: box.x, y: box.y, modifiers: opts.modifiers ?? 0, button: opts.button ?? 'left', clickCount: 1 };
    await s('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y });
    await s('Input.dispatchMouseEvent', { type: 'mousePressed', ...base });
    await s('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base });
  };

  /** Requests the page makes while `fn` runs, and for `settleMs` after. */
  const requestsDuring = async (fn: () => Promise<unknown>, settleMs = 300): Promise<string[]> => {
    const urls: string[] = [];
    const stop = chrome.on((m) => {
      if (m.method === 'Network.requestWillBeSent' && m.sessionId === sessionId) {
        urls.push(String((m.params as { request: { url: string } }).request.url));
      }
    });
    try {
      await fn();
      await new Promise((r) => setTimeout(r, settleMs));
    } finally {
      stop();
    }
    return urls;
  };

  return { targetId, sessionId, send: s, evaluate, goto, click, requestsDuring };
}
