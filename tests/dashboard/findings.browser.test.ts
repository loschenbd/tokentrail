// Findings in real Chrome over the fictional demo ledger: a group's fold
// opens, dismissing a finding redraws the page so its groups and counts
// catch up, and "Show dismissed" follows the page the router swapped in.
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
import { FINDINGS_SHOWN } from '../../src/dashboard/render/worth-a-look.js';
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
  settingsDir = mkdtempSync(join(tmpdir(), 'tt-findings-'));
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

/** Poll an in-page expression until it's true, for up to 10 s. */
async function until(expr: string, what: string): Promise<void> {
  const end = Date.now() + 10_000;
  while (Date.now() < end) {
    if (await tab.evaluate<boolean>(`!!(${expr})`)) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(`${what} within 10 s`);
}

/**
 * Pin motion: the router swaps through a view transition only without
 * reduced motion, and a CI runner's Chrome may report either. Each test
 * names the one it runs under, so both paths are covered on any machine.
 */
const motion = (value: 'no-preference' | 'reduce') =>
  tab.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value }] });

const sameDocument = () => tab.evaluate<boolean>(`window.__doc === 'first'`);
const rowsIn = (group: string) =>
  tab.evaluate<string[]>(`[...document.querySelectorAll('.fgroup[data-group="${group}"] [data-anomaly-id]')].map((r) => r.dataset.anomalyId)`);

describe('Findings in the browser', { skip, timeout: 60_000 }, () => {
  test('a group past its first few folds the rest, and the fold opens', async () => {
    await motion('no-preference');
    await tab.goto(`${base}/findings`);
    await tab.evaluate(`window.__doc = 'first'; true`);
    const fyi = '.fgroup[data-group="fyi"]';
    const hiddenBefore = await tab.evaluate<boolean>(`document.querySelector('${fyi} .tail-body').hidden`);
    assert.equal(hiddenBefore, true);
    await tab.click(`${fyi} [data-tail-toggle]`);
    const after = await tab.evaluate<{ hidden: boolean; expanded: string | null }>(`({
      hidden: document.querySelector('${fyi} .tail-body').hidden,
      expanded: document.querySelector('${fyi} [data-tail-toggle]').getAttribute('aria-expanded'),
    })`);
    assert.deepEqual(after, { hidden: false, expanded: 'true' });
    assert.ok((await rowsIn('fyi')).length > FINDINGS_SHOWN);
  });

  test('dismissing a finding fades it, then the page is drawn again with its groups caught up', async () => {
    const [first, ...rest] = await rowsIn('habit');
    assert.ok(first, 'the demo has a habit to dismiss');
    const dismissed = () => tab.evaluate<number>(`Number(/\\((\\d+)\\)/.exec(document.querySelector('.show-dismissed-toggle').textContent)[1])`);
    const before = await dismissed();
    await tab.evaluate(`window.__heading = document.querySelector('#main h1').textContent; true`);
    await tab.click(`[data-anomaly-id="${first}"] [data-action="dismiss"]`);
    await until(`!document.querySelector('[data-anomaly-id="${first}"]') && document.querySelector('#main h1').textContent !== window.__heading`, 'the page redrawn without it');
    assert.deepEqual(await rowsIn('habit'), rest);
    assert.equal(await sameDocument(), true, 'drawn in place, not loaded in full');
    assert.equal(await dismissed(), before + 1);
  });

  test('"Show dismissed" swapped in, with reduced motion: a dismissed finding stays listed, to restore', async () => {
    await motion('reduce');
    await tab.click('.show-dismissed-toggle input');
    await until(`document.querySelector('main [data-show-dismissed]')`, 'the page with dismissed findings');
    assert.equal(await sameDocument(), true, 'the toggle swapped the page in');
    const [id] = await rowsIn('fix');
    assert.ok(id, 'the demo has a finding to fix');
    // A row that stays listed isn't faded out first. Only the flag from the
    // swapped-in page, not the first load's <body>, says it stays.
    await tab.evaluate(`window.__faded = false;
      new MutationObserver(() => { const r = document.querySelector('[data-anomaly-id="${id}"]'); if (r && r.style.opacity === '0') window.__faded = true; })
        .observe(document.querySelector('[data-anomaly-id="${id}"]'), { attributes: true, attributeFilter: ['style'] }); true`);
    await tab.click(`[data-anomaly-id="${id}"] [data-action="dismiss"]`);
    await until(`document.querySelector('.fgroup[data-group="set-aside"] [data-anomaly-id="${id}"] [data-action="restore"]')`, 'the finding set aside, with Restore');
    assert.equal(await tab.evaluate<boolean>('window.__faded'), false, 'the row faded out as if it were leaving the page');
    await tab.click(`[data-anomaly-id="${id}"] [data-action="restore"]`);
    await until(`document.querySelector('.fgroup[data-group="fix"] [data-anomaly-id="${id}"]')`, 'the finding back among those to fix');
    assert.equal(await sameDocument(), true);
  });
});
