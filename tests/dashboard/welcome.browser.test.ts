// The welcome page's setup checklist, laid out in real Chrome: on a phone a
// row's button moves under its label instead of squeezing it to a word a
// line, and the command "Show command" reveals sits on a line of its own.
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
let home: string;
const realHome = process.env.HOME;
let base = '';
let chrome: Chrome;
let tab: Awaited<ReturnType<typeof openTab>>;

const skip = CHROME ? false : 'no Chrome or Chromium found (set CHROME_PATH)';

before(async () => {
  if (skip) return;
  // Chrome starts first, so it keeps the real home folder: given the empty
  // one below, macOS Chrome can stop on a keychain dialog nobody can answer.
  chrome = startChrome();
  // The checklist reads what's installed under the home folder; an empty one
  // leaves every step to do, each with its button, on any machine.
  home = mkdtempSync(join(tmpdir(), 'tt-welcome-home-'));
  process.env.HOME = home;
  settingsDir = mkdtempSync(join(tmpdir(), 'tt-welcome-browser-'));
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
  tab = await openTab(chrome);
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
  process.env.HOME = realHome;
  rmSync(settingsDir, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

type Box = { top: number; bottom: number; left: number; right: number };
type Row = { key: string; dot: Box; label: Box; labelLines: number; button: Box | null; buttonLines: number; row: Box; overflows: boolean };

/** Each checklist row: its label's and button's boxes, and how many lines each one's text takes. */
async function rows(): Promise<Row[]> {
  return tab.evaluate<Row[]>(`(() => {
    const box = (el) => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right }; };
    const lines = (el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return new Set([...range.getClientRects()].filter((r) => r.width > 0).map((r) => Math.round(r.top))).size;
    };
    return [...document.querySelectorAll('.tt-row')].map((row) => {
      const label = row.querySelector('.tt-label');
      const button = row.querySelector('.tt-action, .tt-show');
      return {
        key: row.dataset.row,
        dot: box(row.querySelector('.tt-dot')),
        label: box(label), labelLines: lines(label),
        button: button ? box(button) : null, buttonLines: button ? lines(button) : 0,
        row: box(row), overflows: row.scrollWidth > row.clientWidth + 1,
      };
    });
  })()`);
}

async function at(width: number, height: number, mobile: boolean): Promise<void> {
  await tab.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile });
  await tab.goto(base + '/welcome');
}

describe('welcome checklist layout', { skip }, () => {
  test('every step is left to do, so every row has its button', async () => {
    await at(1280, 900, false);
    const all = await rows();
    assert.deepEqual(all.map((r) => r.key), ['cli', 'menubarApp', 'daemon', 'skills', 'hook']);
    assert.deepEqual(all.filter((r) => r.button).map((r) => r.key), ['menubarApp', 'daemon', 'skills', 'hook']);
  });

  test('on a desktop each button sits on its label’s line', async () => {
    await at(1280, 900, false);
    for (const r of (await rows()).filter((x) => x.button)) {
      assert.equal(r.labelLines, 1, `${r.key}: label on ${r.labelLines} lines`);
      const mid = (r.button!.top + r.button!.bottom) / 2;
      assert.ok(mid > r.label.top && mid < r.label.bottom, `${r.key}: button off its label’s line`);
    }
  });

  test('on a phone a label stays beside its dot, nothing squeezes it, and a button that can’t fit moves under it', async () => {
    await at(390, 844, true);
    for (const r of (await rows()).filter((x) => x.button)) {
      assert.equal(r.buttonLines, 1, `${r.key}: button text on ${r.buttonLines} lines`);
      // A label wraps only when it's longer than the row beside its dot: then
      // it spans the row, and its button waits on the next line.
      if (r.labelLines > 1) {
        assert.ok(r.labelLines <= 2, `${r.key}: label on ${r.labelLines} lines`);
        assert.ok(r.label.right >= r.row.right - 2, `${r.key}: label squeezed onto ${r.labelLines} lines beside its button`);
        assert.ok(r.button!.top >= r.label.bottom - 1, `${r.key}: button beside a wrapped label`);
      }
      const dotMid = (r.dot.top + r.dot.bottom) / 2;
      assert.ok(dotMid > r.label.top && dotMid < r.label.bottom && r.dot.right <= r.label.left, `${r.key}: the dot is left on a line of its own`);
      assert.ok(!r.overflows, `${r.key}: the row runs past its box`);
      const beside = r.button!.left >= r.label.right - 1;
      const under = r.button!.top >= r.label.bottom - 1;
      assert.ok(beside || under, `${r.key}: button overlaps its label`);
    }
  });

  test('on a phone a wrapped label keeps “(per repo)” on one line', async () => {
    await at(390, 844, true);
    const lines = await tab.evaluate<number>(`(() => {
      const text = document.querySelector('[data-row="hook"] .tt-label').firstChild;
      const at = text.data.indexOf('(per');
      const range = document.createRange();
      range.setStart(text, at);
      range.setEnd(text, text.data.length);
      return new Set([...range.getClientRects()].filter((r) => r.width > 0).map((r) => Math.round(r.top))).size;
    })()`);
    assert.equal(lines, 1, '“(per repo)” is split across lines');
  });

  for (const [name, width, height, mobile] of [['a phone', 390, 844, true], ['a desktop', 1280, 900, false]] as const) {
    test(`on ${name} the command Show command reveals sits under the label, inside the row`, async () => {
      await at(width, height, mobile);
      await tab.click('.tt-show[data-show="hook"]');
      const cmd = await tab.evaluate<{ cmd: Box; label: Box; row: Box } | null>(`(() => {
        const row = document.querySelector('[data-row="hook"]');
        const cmd = row && row.querySelector('.tt-cmd');
        if (!cmd) return null;
        const box = (el) => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right }; };
        return { cmd: box(cmd), label: box(row.querySelector('.tt-label')), row: box(row) };
      })()`);
      assert.ok(cmd, 'Show command revealed nothing');
      assert.ok(cmd!.cmd.top >= cmd!.label.bottom - 1, 'the command sits beside the label, not under it');
      assert.ok(cmd!.cmd.left >= cmd!.label.left - 1, 'the command starts left of the label');
      assert.ok(cmd!.cmd.right <= cmd!.row.right + 1, 'the command runs past its row');
    });
  }
});
