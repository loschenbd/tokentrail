// The router end to end, in real Chrome over the fictional demo ledger:
// pages swap in under the same header, history and scroll work, the
// browser's own clicks (Cmd, middle, a new tab) stay the browser's, folder
// tabs switch with no request, links are fetched ahead on hover and touch,
// and anything unexpected loads the page in full. Skips without Chrome.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type DatabaseType from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { runMigrations } from '../../src/db/migrations.js';
import { _setDbForTest } from '../../src/db/db.js';
import { _setSettingsDirForTest } from '../../src/lib/settings.js';
import { runRollup } from '../../src/commands/rollup.js';
import { seedDemoLedger } from '../../src/demo/ledger.js';
import { buildServer } from '../../src/dashboard/server.js';
import { CHROME, openTab, startChrome, type Chrome } from '../fixtures/chrome-pipe.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3') as typeof DatabaseType;

let app: FastifyInstance;
let settingsDir: string;
let base = '';
let chrome: Chrome;
let tab: Awaited<ReturnType<typeof openTab>>;

const skip = CHROME ? false : 'no Chrome or Chromium found (set CHROME_PATH)';

before(async () => {
  if (skip) return;
  settingsDir = mkdtempSync(join(tmpdir(), 'tt-swapnav-'));
  _setSettingsDirForTest(settingsDir);
  const db = new Database(':memory:');
  runMigrations(db);
  seedDemoLedger(db, { now: new Date() });
  _setDbForTest(db);
  const log = console.log;
  console.log = () => {};
  try {
    await runRollup({ cluster: false });
  } finally {
    console.log = log;
  }
  app = buildServer({ defaultDays: 30, authToken: null, freshen: false });
  await app.listen({ host: '127.0.0.1', port: 0 });
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  chrome = startChrome();
  await chrome.send('Target.setDiscoverTargets', { discover: true });
  tab = await openTab(chrome);
});

after(async () => {
  if (skip) return;
  await chrome?.close();
  // Chrome's keep-alive connections would hold the server open.
  app?.server.closeAllConnections();
  await app?.close();
  _setDbForTest(null);
  _setSettingsDirForTest(null);
  rmSync(settingsDir, { recursive: true, force: true });
});

// ── In-page helpers ─────────────────────────────────────────────────────────

/**
 * Load a page in full, and mark its document so a later full load shows.
 * The pointer waits in the page's margin first: resting on a link, it would
 * fetch that link ahead.
 */
async function fresh(path: string): Promise<void> {
  await tab.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 600 });
  await tab.goto(base + path);
  await tab.evaluate(`window.__doc = 'first'; true`);
}

/** The next tab the browser opens (a service worker's target is not one). */
function nextPage(): Promise<{ targetId: string; url: string }> {
  return new Promise((ok, fail) => {
    const timer = setTimeout(() => { stop(); fail(new Error('no new tab within 5 s')); }, 5000);
    const stop = chrome.on((m) => {
      const info = (m.params as { targetInfo?: { targetId: string; url: string; type: string } } | undefined)?.targetInfo;
      if (m.method !== 'Target.targetCreated' || info?.type !== 'page' || info.targetId === tab.targetId) return;
      clearTimeout(timer);
      stop();
      ok(info);
    });
  });
}

/** Listen for the next swap; `done()` resolves with the address it reached. */
async function armSwap(): Promise<{ done: () => Promise<string> }> {
  await tab.evaluate(`window.__swapped = new Promise((r) => document.addEventListener('tt:navigated', () => r(location.pathname + location.search), { once: true })); true`);
  return { done: () => within<string>('window.__swapped', 'no swap') };
}

/** An in-page promise, given up on after 10 s. */
const within = <T>(expr: string, what: string) =>
  tab.evaluate<T>(`Promise.race([${expr}, new Promise((_, no) => setTimeout(() => no(new Error(${JSON.stringify(`${what} within 10 s`)})), 10000))])`);

const sameDocument = () => tab.evaluate<boolean>(`window.__doc === 'first'`);
const path = () => tab.evaluate<string>(`location.pathname + location.search`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function swapByClick(selector: string): Promise<string> {
  const swap = await armSwap();
  await tab.click(selector);
  return swap.done();
}

// A hang fails its group within a minute rather than holding up the run.
const opts = { skip, timeout: 60_000 };

describe('swapping pages in', opts, () => {
  test('a nav tab swaps the next page in under the same header', async () => {
    await fresh('/');
    await tab.evaluate(`window.__header = document.querySelector('.header'); true`);
    assert.equal(await swapByClick('.nav-tabs a[href="/spend"]'), '/spend');
    assert.equal(await sameDocument(), true, 'a new document loaded');
    const after = await tab.evaluate<{ header: boolean; current: string | null; todayCurrent: string | null; active: boolean; title: string; focus: string }>(`({
      header: window.__header === document.querySelector('.header'),
      current: document.querySelector('.nav-tabs a[href="/spend"]').getAttribute('aria-current'),
      todayCurrent: document.querySelector('.nav-tabs a[href="/"]').getAttribute('aria-current'),
      active: document.querySelector('.bottom-nav a[href="/spend"]').classList.contains('active'),
      title: document.title,
      focus: document.activeElement === document.querySelector('#main h1') ? 'h1' : String(document.activeElement && document.activeElement.tagName),
    })`);
    assert.deepEqual(after, { header: true, current: 'page', todayCurrent: null, active: true, title: 'Spend · Tokentrail', focus: 'h1' });
  });

  test('charts in a swapped-in page join the tooltip layer', async () => {
    await fresh('/findings');
    await swapByClick('.nav-tabs a[href="/spend"]');
    const charts = await tab.evaluate<{ n: number; enrolled: number }>(`(() => {
      const c = [...document.querySelectorAll('#main [data-chart]')];
      return { n: c.length, enrolled: c.filter((e) => e.tabIndex === 0 && e.getAttribute('aria-describedby') === 'ct-hint').length };
    })()`);
    assert.ok(charts.n > 3, `only ${charts.n} charts on Spend`);
    assert.equal(charts.enrolled, charts.n);
  });

  test('Back and Forward swap pages too, each where it was left', async () => {
    await fresh('/spend');
    const tall = await tab.evaluate<number>(`document.documentElement.scrollHeight`);
    assert.ok(tall > 900 + 500 + 100, `Spend is only ${tall}px tall`);
    await tab.evaluate(`window.scrollTo(0, 500); true`);
    await sleep(50);
    let swap = await armSwap();
    await tab.evaluate(`document.querySelector('.nav-tabs a[href="/limits"]').click(); true`);
    assert.equal(await swap.done(), '/limits');
    assert.equal(await tab.evaluate<number>(`Math.round(scrollY)`), 0, 'a new page starts at its top');
    swap = await armSwap();
    await tab.evaluate(`history.back(); true`);
    assert.equal(await swap.done(), '/spend');
    assert.equal(await sameDocument(), true);
    assert.equal(await tab.evaluate<number>(`Math.round(scrollY)`), 500, 'Spend lost its place');
    swap = await armSwap();
    await tab.evaluate(`history.forward(); true`);
    assert.equal(await swap.done(), '/limits');
    assert.equal(await sameDocument(), true);
  });

  test('a filter link swaps in place, and a GET form swaps through requestSubmit', async () => {
    await fresh('/spend');
    assert.equal(await swapByClick('.seg-group a[href^="/spend?days=7"]'), '/spend?days=7');
    await fresh('/findings');
    assert.equal(await swapByClick('.show-dismissed-toggle input[type=checkbox]'), '/findings?showDismissed=1');
    assert.equal(await sameDocument(), true);
    // The keyboard stays on the control that asked.
    assert.equal(await tab.evaluate<string | null>(`document.activeElement && document.activeElement.getAttribute('name')`), 'showDismissed');
  });

  test('Cmd or Ctrl and the middle button open a new tab, and leave this page alone', async () => {
    await fresh('/');
    const modifier = process.platform === 'darwin' ? 4 : 2;
    for (const how of [{ modifiers: modifier }, { button: 'middle' as const }]) {
      const opened = nextPage();
      await tab.click('.nav-tabs a[href="/findings"]', how);
      const info = await opened;
      await sleep(300);
      assert.equal(await path(), '/', `${JSON.stringify(how)} moved this page`);
      assert.equal(await sameDocument(), true);
      await chrome.send('Target.closeTarget', { targetId: info.targetId });
    }
  });

  test('a page from another version of the dashboard loads in full', async () => {
    await fresh('/');
    // Every page the server sends now names another shell, as after an upgrade.
    await tab.send('Fetch.enable', { patterns: [{ urlPattern: '*/limits*', requestStage: 'Response' }] });
    const stop = chrome.on(async (m) => {
      if (m.method !== 'Fetch.requestPaused' || m.sessionId !== tab.sessionId) return;
      const { requestId } = m.params as { requestId: string };
      const body = await tab.send('Fetch.getResponseBody', { requestId }) as { body: string; base64Encoded: boolean };
      const text = (body.base64Encoded ? Buffer.from(body.body, 'base64').toString('utf8') : body.body)
        .replace(/<meta name="tt-shell" content="[^"]*">/, '<meta name="tt-shell" content="0.0.0-older">');
      await tab.send('Fetch.fulfillRequest', {
        requestId, responseCode: 200,
        responseHeaders: [{ name: 'content-type', value: 'text/html; charset=utf-8' }],
        body: Buffer.from(text).toString('base64'),
      });
    });
    try {
      const loaded = chrome.next('Page.loadEventFired', tab.sessionId, 10_000);
      await tab.click('.nav-tabs a[href="/limits"]');
      await loaded;
      assert.equal(await path(), '/limits');
      assert.equal(await tab.evaluate<boolean>(`window.__doc === undefined`), true, 'swapped a page of another shell in');
    } finally {
      stop();
      await tab.send('Fetch.disable');
    }
  });
});

describe('folder tabs and page scripts', opts, () => {
  test('a folder tab switches on the spot, with no request', async () => {
    await fresh('/spend');
    const urls = await tab.requestsDuring(async () => {
      await tab.evaluate(`window.__sheet = new Promise((r) => document.addEventListener('tt:sheet', (e) => r(e.detail.sheet), { once: true })); true`);
      await tab.click('.spend-breakdown .ftabs a[data-sheet="features"]');
      assert.equal(await within<string>('window.__sheet', 'no tt:sheet'), 'features');
    });
    assert.deepEqual(urls.filter((u) => u.startsWith(base) && !u.includes('/static/')), [], 'the tab asked the server');
    const state = await tab.evaluate<{ shown: string[]; current: string | null; path: string; window: string | null }>(`({
      shown: [...document.querySelectorAll('.spend-breakdown > [data-sheet-for]')].filter((s) => !s.hidden).map((s) => s.dataset.sheetFor),
      current: document.querySelector('.spend-breakdown .ftabs a[data-sheet="features"]').getAttribute('aria-current'),
      path: location.pathname + location.search,
      window: document.querySelector('.seg-group a[href^="/spend?days=7"]').getAttribute('href'),
    })`);
    assert.deepEqual(state.shown, ['features']);
    assert.equal(state.current, 'page');
    assert.equal(state.path, '/spend?days=30&by=features');
    // The window links keep the tab, as the server would have drawn them.
    assert.equal(state.window, '/spend?days=7&by=features');
  });

  test('Today’s Running total / By hour switch stays on the client', async () => {
    await fresh('/');
    const urls = await tab.requestsDuring(() => tab.click('.trail-card .segs [data-trail-view="hours"]'));
    assert.deepEqual(urls.filter((u) => u.startsWith(base) && !u.includes('/static/')), []);
    assert.equal(await tab.evaluate<boolean>(`!document.getElementById('hour-view').hidden`), true);
  });

  test('page scripts start on each page and stop when it goes', async () => {
    await fresh('/');
    const first = await tab.evaluate<number>(`window.__ttPage.cleanups.length`);
    const inits = await tab.evaluate<number>(`window.__ttPage.inits.length`);
    for (let i = 0; i < 3; i++) {
      await swapByClick('.nav-tabs a[href="/spend"]');
      await swapByClick('.nav-tabs a[href="/"]');
    }
    const now = await tab.evaluate<{ cleanups: number; inits: number; trails: number; todayJs: number }>(`({
      cleanups: window.__ttPage.cleanups.length,
      inits: window.__ttPage.inits.length,
      trails: document.querySelectorAll('#day-trail svg').length,
      todayJs: document.querySelectorAll('script[src="/static/today.js"]').length,
    })`);
    assert.equal(now.trails, 1, 'Today’s trail not drawn once');
    // The first page's own script must not be added, and run, a second time.
    assert.equal(now.todayJs, 1, 'today.js added again');
    assert.equal(now.inits, inits, 'a page script started twice');
    assert.equal(now.cleanups, first, 'cleanups pile up across pages');
  });

  test('a script a swapped-in page needs loads, once', async () => {
    await fresh('/findings');
    await swapByClick('.nav-gear');
    await swapByClick('.nav-tabs a[href="/"]');
    await swapByClick('.nav-gear');
    const s = await tab.evaluate<{ scripts: number; wired: boolean }>(`({
      scripts: [...document.scripts].filter((x) => x.getAttribute('src') === '/static/settings.js' && x.closest('#main') === null).length,
      wired: !!document.getElementById('llm-form'),
    })`);
    assert.equal(s.scripts, 1, 'settings.js added more than once');
    assert.equal(s.wired, true);
  });
});

describe('a change within the page leaves it where it was', opts, () => {
  const bottomOf = (sel: string) => tab.evaluate<number>(`Math.round(document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect().bottom)`);
  /** Scroll so `sel` sits `y` px down the screen; where its lower edge is then. */
  async function placeAt(sel: string, y: number): Promise<number> {
    await tab.evaluate(`window.scrollTo(0, scrollY + document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect().top - ${y}); true`);
    await sleep(50);
    return bottomOf(sel);
  }

  test('a folder tab keeps its strip on the spot, rather than jumping to #detail', async () => {
    let href: string | null = null;
    for (const from of ['/', '/spend']) {
      await fresh(from);
      href = await tab.evaluate<string | null>(`(() => { const a = document.querySelector('#main a[href^="/feature/"]'); return a && a.getAttribute('href').split('#')[0]; })()`);
      if (href) break;
    }
    assert.ok(href, 'no feature page linked');
    await fresh(href);
    const strip = '.ent-folder .ftabs';
    const at = await placeAt(strip, 420);
    const swap = await armSwap();
    await tab.click(`${strip} a:not([aria-current])`);
    assert.match(await swap.done(), /[?&]tab=/);
    assert.equal(await sameDocument(), true);
    assert.ok(Math.abs((await bottomOf(strip)) - at) <= 1, `the strip moved from ${at} to ${await bottomOf(strip)}`);
  });

  test('a shorter sheet doesn’t pull the page up under the reader', async () => {
    await fresh('/spend');
    const strip = '.spend-breakdown .ftabs';
    const at = await placeAt(strip, 300);
    const y = await tab.evaluate<number>(`Math.round(scrollY)`);
    await tab.click(`${strip} a[data-sheet="prs"]`);
    await sleep(100);
    assert.equal(await tab.evaluate<number>(`Math.round(scrollY)`), y, 'the page scrolled');
    assert.equal(await bottomOf(strip), at);
  });

  test('a Spend filter changes the page in place: no load, no fade, its row and the keyboard stay', async () => {
    const motion = (value: string) => tab.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value }] });
    try {
      await motion('no-preference');
      await fresh('/spend');
      await tab.evaluate(`window.__fades = 0;
        const a = Element.prototype.animate;
        Element.prototype.animate = function (...x) { if (this.id === 'main') window.__fades++; return a.apply(this, x); };
        true`);
      const row = '.spend-filters';
      const at = await placeAt(row, 160);
      let swap = await armSwap();
      await tab.click('.seg-window a[href^="/spend?days=7"]');
      assert.equal(await swap.done(), '/spend?days=7');
      assert.equal(await bottomOf(row), at, 'the filter row moved');
      assert.equal(await tab.evaluate<string>(`document.activeElement.closest('.seg-window') ? document.activeElement.textContent.trim() : ''`), '7 days');
      // Custom…: the popover closes, and its button stays put with the keyboard on it.
      await tab.click('.seg-custom');
      swap = await armSwap();
      await tab.click('.range-go');
      assert.match(await swap.done(), /^\/spend\?from=/);
      assert.equal(await bottomOf(row), at, 'the filter row moved');
      assert.equal(await tab.evaluate<boolean>(`document.activeElement === document.querySelector('.seg-custom')`), true);
      assert.equal(await sameDocument(), true);
      assert.equal(await tab.evaluate<number>(`window.__fades`), 0, 'the page faded in as if loaded again');
    } finally {
      await tab.send('Emulation.setEmulatedMedia', { features: [] });
    }
  });
});

describe('fetching ahead, motion and no script', opts, () => {
  test('a pointer resting on a link fetches it ahead, and the click uses it', async () => {
    await fresh('/');
    const findings = (urls: string[]) => urls.filter((u) => u === `${base}/findings`).length;
    const hover = await tab.requestsDuring(async () => {
      const box = await tab.evaluate<{ x: number; y: number }>(`(() => { const r = document.querySelector('.nav-tabs a[href="/findings"]').getBoundingClientRect(); return { x: r.left + 5, y: r.top + 5 }; })()`);
      await tab.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y });
    });
    assert.equal(findings(hover), 1, 'not fetched ahead on hover');
    const press = await tab.requestsDuring(async () => {
      assert.equal(await swapByClick('.nav-tabs a[href="/findings"]'), '/findings');
    });
    assert.equal(findings(press), 0, 'the click fetched the page again');
  });

  test('a pointer passing over a link fetches nothing', async () => {
    await fresh('/');
    // Over and off in one task, so a slow machine can't stretch the pass
    // past the hover wait.
    const urls = await tab.requestsDuring(() => tab.evaluate(`(() => {
      const a = document.querySelector('.nav-tabs a[href="/findings"]');
      a.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: document.body }));
      a.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }));
      return true;
    })()`));
    assert.deepEqual(urls.filter((u) => u.startsWith(`${base}/findings`)), []);
  });

  test('a touch fetches the link ahead as it starts', async () => {
    await fresh('/');
    const urls = await tab.requestsDuring(() => tab.evaluate(`document.querySelector('.nav-tabs a[href="/limits"]').dispatchEvent(new Event('touchstart', { bubbles: true })); true`));
    assert.deepEqual(urls.filter((u) => u.startsWith(`${base}/limits`)), [`${base}/limits`]);
  });

  test('the new page fades in, and appears at once under reduced motion', async () => {
    // Counts fades on <main>, and view transitions, which must not be used:
    // while one runs, every click goes to the document.
    const count = `window.__vt = 0; window.__fades = 0;
      const vt = document.startViewTransition;
      if (vt) document.startViewTransition = function (cb) { window.__vt++; return vt.call(document, cb); };
      const a = Element.prototype.animate;
      Element.prototype.animate = function (...x) { if (this.id === 'main') window.__fades++; return a.apply(this, x); };
      true`;
    // Both halves pin the setting. Unpinned, the page follows the OS, and the
    // release gate's macOS runner reports reduced motion: no fade there.
    const motion = (value: 'no-preference' | 'reduce') =>
      tab.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value }] });
    try {
      await motion('no-preference');
      await fresh('/');
      await tab.evaluate(count);
      await swapByClick('.nav-tabs a[href="/limits"]');
      assert.deepEqual(await tab.evaluate(`[window.__vt, window.__fades]`), [0, 1]);
      await motion('reduce');
      await fresh('/');
      await tab.evaluate(count);
      await swapByClick('.nav-tabs a[href="/limits"]');
      assert.deepEqual(await tab.evaluate(`[window.__vt, window.__fades]`), [0, 0]);
    } finally {
      await tab.send('Emulation.setEmulatedMedia', { features: [] });
    }
  });

  test('a click straight after a swap still lands', async () => {
    await fresh('/');
    assert.equal(await swapByClick('.nav-tabs a[href="/spend"]'), '/spend');
    // No pause: the new page is still fading in.
    assert.equal(await swapByClick('.nav-tabs a[href="/"]'), '/');
    assert.equal(await sameDocument(), true);
  });

  test('without script, links and folder tabs load their pages', async () => {
    await tab.send('Emulation.setScriptExecutionDisabled', { value: true });
    try {
      await tab.goto(`${base}/spend`);
      const loaded = chrome.next('Page.loadEventFired', tab.sessionId, 10_000);
      await tab.click('.spend-breakdown .ftabs a[data-sheet="prs"]');
      await loaded;
      const shown = await tab.evaluate<string[]>(`[...document.querySelectorAll('.spend-breakdown > [data-sheet-for]')].filter((s) => !s.hidden).map((s) => s.dataset.sheetFor)`);
      assert.deepEqual(shown, ['prs']);
      assert.match(await path(), /[?&]by=prs/);
    } finally {
      await tab.send('Emulation.setScriptExecutionDisabled', { value: false });
    }
  });
});
