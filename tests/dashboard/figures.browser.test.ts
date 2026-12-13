// The figure tiles under each page's masthead (Today, a session, a PR, a
// feature, a project), laid out in real Chrome at each band of the width
// scale: rows stay balanced (never four tiles over one), tiles line up in
// columns, the tile that starts a row draws no rule on its left, and no
// figure overflows its tile. Skips without Chrome.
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
import { BREAKPOINTS } from '../../src/dashboard/tokens.js';
import { CHROME, openTab, startChrome, type Chrome } from '../fixtures/chrome-pipe.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3') as typeof DatabaseType;

let app: FastifyInstance;
let settingsDir: string;
let base = '';
let chrome: Chrome;
let tab: Awaited<ReturnType<typeof openTab>>;
const pages: Record<string, string> = {};

const skip = CHROME ? false : 'no Chrome or Chromium found (set CHROME_PATH)';

/** The first link to a page of this kind, on the first of these pages that has one. */
async function firstLink(froms: string[], re: RegExp): Promise<string> {
  for (const from of froms) {
    const m = re.exec((await app.inject({ method: 'GET', url: from })).body);
    if (m) return m[1]!.replace(/&amp;/g, '&');
  }
  throw new Error(`no ${re} on ${froms.join(' or ')}`);
}

before(async () => {
  if (skip) return;
  settingsDir = mkdtempSync(join(tmpdir(), 'tt-figures-browser-'));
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
  pages.today = '/';
  pages.session = await firstLink(['/', '/spend'], /href="(\/session\/[^"]+)"/);
  pages.pr = await firstLink(['/spend', '/feature/saved-searches'], /href="(\/pr\/[^"]+)"/);
  pages.feature = '/feature/saved-searches';
  pages.project = await firstLink(['/spend', '/'], /href="(\/project\/[^"]+)"/);
  chrome = startChrome();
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
  rmSync(settingsDir, { recursive: true, force: true });
});

type Tile = { left: number; top: number; rule: string; overflows: boolean };

/** The page's figure tiles, grouped into rows by their top edge. */
async function rows(path: string, width: number): Promise<Tile[][]> {
  const mobile = width <= BREAKPOINTS.phone;
  await tab.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: mobile ? 2 : 1, mobile });
  await tab.goto(base + path);
  const tiles = await tab.evaluate<Tile[]>(`(() => {
    const figs = document.querySelector('main .figs');
    if (!figs) return [];
    return [...figs.querySelectorAll(':scope > .fig')].map((t) => {
      const r = t.getBoundingClientRect();
      return {
        left: Math.round(r.left), top: Math.round(r.top),
        rule: getComputedStyle(t).borderLeftWidth,
        overflows: [...t.querySelectorAll('.k, b, em')].some((e) => e.scrollWidth > e.clientWidth + 1),
      };
    });
  })()`);
  const out: Tile[][] = [];
  for (const t of tiles) {
    const row = out.at(-1);
    if (row && Math.abs(row[0]!.top - t.top) <= 2) row.push(t);
    else out.push([t]);
  }
  return out;
}

// One width inside each band of the scale, and its edges.
const WIDTHS = [390, BREAKPOINTS.phone + 1, 760, 800, BREAKPOINTS.squeeze, BREAKPOINTS.squeeze + 1, 1280];

describe('figure tiles', { skip }, () => {
  test('the pages under test have figure rows of four and five tiles', async () => {
    const counts: Record<string, number> = {};
    for (const [name, path] of Object.entries(pages)) counts[name] = (await rows(path, 1280)).flat().length;
    for (const name of ['session', 'pr', 'feature']) assert.equal(counts[name], 5, `${name}: ${counts[name]} tiles`);
    assert.equal(counts.project, 4, `project: ${counts.project} tiles`);
    assert.ok(counts.today! >= 3, `today: ${counts.today} tiles`);
  });

  for (const width of WIDTHS) {
    test(`at ${width}px rows are balanced, line up, start without a rule and don't overflow`, async () => {
      for (const [name, path] of Object.entries(pages)) {
        const r = await rows(path, width);
        const sizes = r.map((row) => row.length);
        const where = `${name} at ${width}px (${sizes.join('+')})`;
        assert.ok(r.length > 0, `${where}: no figures`);
        // Each row holds as many tiles as the first, or one fewer at the end.
        for (const [i, n] of sizes.entries()) {
          const ok = n === sizes[0] || (i === sizes.length - 1 && n >= sizes[0]! - 1);
          assert.ok(ok, `${where}: unbalanced rows`);
        }
        // A tile under another starts where that one starts.
        for (let i = 1; i < r.length; i++) {
          r[i]!.forEach((t, j) => assert.ok(Math.abs(t.left - r[0]![j]!.left) <= 1, `${where}: row ${i + 1} tile ${j + 1} is out of column`));
        }
        for (const [i, row] of r.entries()) assert.equal(row[0]!.rule, '0px', `${where}: row ${i + 1} starts with a rule on its left`);
        r.flat().forEach((t, i) => assert.ok(!t.overflows, `${where}: tile ${i + 1} overflows`));
        if (width > BREAKPOINTS.squeeze && name !== 'today') assert.equal(r.length, 1, `${where}: above the squeeze the tiles sit in one row`);
      }
    });
  }
});
