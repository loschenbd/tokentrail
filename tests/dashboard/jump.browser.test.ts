// ⌘K end to end, in real Chrome over the fictional demo ledger: the keys
// that open it, the arrow keys and Enter, a result swapped in under the same
// header with the dialog gone, and the /#jump address the menu bar opens.
// Skips without Chrome.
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
const META = 4;

before(async () => {
  if (skip) return;
  settingsDir = mkdtempSync(join(tmpdir(), 'tt-jump-browser-'));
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
  tab = await openTab(chrome);
  // Pinned, so the run doesn't depend on the machine's settings.
  await tab.send('Emulation.setEmulatedMedia', {
    features: [
      { name: 'prefers-reduced-motion', value: 'reduce' },
      { name: 'prefers-color-scheme', value: 'light' },
    ],
  });
});

after(async () => {
  if (skip) return;
  await chrome?.close();
  app?.server.closeAllConnections();
  await app?.close();
  _setDbForTest(null);
  _setSettingsDirForTest(null);
  rmSync(settingsDir, { recursive: true, force: true });
});

// ── In-page helpers ─────────────────────────────────────────────────────────

/** Load a page in full, and mark its document so a later full load shows. */
async function fresh(path: string): Promise<void> {
  await tab.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 600 });
  await tab.goto(base + path);
  await tab.evaluate(`window.__doc = 'first'; true`);
}

/** Wait until an expression in the page is truthy. */
async function until(expr: string, what: string, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await tab.evaluate<boolean>(`Boolean(${expr})`)) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail(`timed out waiting for ${what}`);
}

/** A key as the keyboard sends it: a character, or a named key. */
async function press(key: string, modifiers = 0): Promise<void> {
  const named: Record<string, { code: string; vk: number }> = {
    Enter: { code: 'Enter', vk: 13 },
    Escape: { code: 'Escape', vk: 27 },
    ArrowDown: { code: 'ArrowDown', vk: 40 },
    ArrowUp: { code: 'ArrowUp', vk: 38 },
  };
  const n = named[key];
  const code = n?.code ?? (key === '/' ? 'Slash' : `Key${key.toUpperCase()}`);
  const vk = n?.vk ?? (key === '/' ? 191 : key.toUpperCase().charCodeAt(0));
  const text = n || modifiers ? undefined : key;
  await tab.send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key, code, windowsVirtualKeyCode: vk, modifiers, ...(text ? { text } : {}) });
  await tab.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk, modifiers });
}

const typeText = (text: string) => tab.send('Input.insertText', { text });
const isOpen = `document.getElementById('jump-dialog').open`;
const focused = `document.activeElement === document.getElementById('jump-input')`;
const options = `document.querySelectorAll('#jump-list [role="option"]').length`;
const firstLabel = `document.querySelector('#jump-list [role="option"] .jump-item-label')?.textContent`;

describe('⌘K', { skip }, () => {
  test('⌘K opens it with the field focused and recent work listed; ⌘K again closes it', async () => {
    await fresh('/');
    assert.equal(await tab.evaluate(isOpen), false);
    await press('k', META);
    await until(isOpen, 'the dialog to open');
    assert.equal(await tab.evaluate(focused), true);
    await until(`${options} > 0`, 'recent work');
    assert.equal(await tab.evaluate(`document.getElementById('jump-input').getAttribute('aria-expanded')`), 'true');
    await press('k', META);
    await until(`!${isOpen}`, 'the dialog to close');
  });

  test('"/" opens it outside a text field and types nothing; Esc closes it', async () => {
    await fresh('/');
    await press('/');
    await until(isOpen, 'the dialog to open');
    assert.equal(await tab.evaluate(`document.getElementById('jump-input').value`), '');
    await press('Escape');
    await until(`!${isOpen}`, 'Esc to close it');
  });

  test('the arrow keys walk the results and Enter swaps the chosen one in, the dialog gone', async () => {
    await fresh('/');
    await tab.click('[data-jump-open]');
    await until(focused, 'the field to take focus');
    await typeText('saved');
    await until(`${firstLabel} === 'Saved searches'`, 'results for "saved"');
    const second = await tab.evaluate<string>(`document.querySelectorAll('#jump-list [role="option"]')[1].getAttribute('href')`);
    await press('ArrowDown');
    assert.equal(await tab.evaluate(`document.getElementById('jump-input').getAttribute('aria-activedescendant')`), 'jump-o-1');
    assert.equal(await tab.evaluate(`document.getElementById('jump-o-1').getAttribute('aria-selected')`), 'true');
    assert.equal(await tab.evaluate(`document.getElementById('jump-o-0').getAttribute('aria-selected')`), 'false');
    await press('Enter');
    await until(`location.pathname + location.search === ${JSON.stringify(second)}`, `the page at ${second}`);
    assert.equal(await tab.evaluate(isOpen), false);
    assert.equal(await tab.evaluate(`window.__doc`), 'first', 'swapped in, not loaded in full');
  });

  test('Enter before the results catch up opens the first of the new ones', async () => {
    await fresh('/');
    await press('k', META);
    await until(`${options} > 0`, 'recent work');
    await typeText('pr:412');
    await press('Enter');
    await until(`location.pathname === '/pr/fernwood/atlas/412'`, 'PR #412’s page');
    assert.equal(await tab.evaluate(isOpen), false);
  });

  test('a click on a result swaps it in; the button still opens it on the new page', async () => {
    await fresh('/spend');
    await tab.click('[data-jump-open]');
    await until(focused, 'the field to take focus');
    await typeText('atlas');
    await until(`${firstLabel} === 'atlas'`, 'results for "atlas"');
    await tab.click('#jump-o-0');
    await until(`location.pathname === '/project/repo%3Afernwood%2Fatlas'`, 'the atlas project page');
    assert.equal(await tab.evaluate(isOpen), false);
    assert.equal(await tab.evaluate(`window.__doc`), 'first');
    await tab.click('[data-jump-open]');
    await until(isOpen, 'the dialog to open again');
    await press('Escape');
  });

  test('nothing found says so', async () => {
    await fresh('/');
    await press('k', META);
    await until(focused, 'the field to take focus');
    await typeText('zzzz');
    await until(`document.getElementById('jump-hint').textContent.includes('Nothing on the trail matches')`, 'the empty answer');
    assert.equal(await tab.evaluate(options), 0);
    assert.equal(await tab.evaluate(`document.getElementById('jump-input').getAttribute('aria-expanded')`), 'false');
    await press('Escape');
  });

  test('/#jump opens it on arrival and takes #jump off the address', async () => {
    await tab.goto(`${base}/spend#jump`);
    await until(isOpen, 'the dialog to open');
    assert.equal(await tab.evaluate(`location.hash`), '');
    assert.equal(await tab.evaluate(`location.pathname`), '/spend');
    await press('Escape');
  });
});
