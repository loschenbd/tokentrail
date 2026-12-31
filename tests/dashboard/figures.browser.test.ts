// The figure tiles under each page's masthead (a session, a PR, a feature, a
// project), laid out in real Chrome at each band of the width scale: rows stay
// balanced (never four tiles over one), tiles line up in columns, the tile
// that starts a row draws no rule on its left, and no figure overflows its
// tile. Then Today's table by tool, at the same widths. Skips without Chrome.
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
  // Two more tools with spend today, so Today draws all four.
  const midnight = new Date();
  midnight.setHours(0, 0, 0, 0);
  db.prepare(`INSERT INTO usage_events (id, session_id, timestamp, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, estimated_cost_usd, source)
    VALUES ('cx1', 'cx', ?, 'gpt-5.5', 1000, 200, 0, 0, 1234.56, 'codex')`).run(midnight.toISOString());
  db.prepare(`INSERT INTO cursor_slot_cost (at, usd, updated_at) VALUES (?, 4.5, 'x')`).run(midnight.toISOString());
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
  });

  test("Today's table by tool fits at every width, and a row puts its tool on the chart alone", async () => {
    for (const width of WIDTHS) {
      const mobile = width <= BREAKPOINTS.phone;
      await tab.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: mobile ? 2 : 1, mobile });
      await tab.goto(base + '/');
      const at = await tab.evaluate<{ rows: number; page: number; spill: string[]; short: number }>(`(() => {
        const card = document.querySelector('.tool-spend');
        const edge = card.getBoundingClientRect().right;
        const cells = [...card.querySelectorAll('th, td')].filter((c) => c.getBoundingClientRect().width > 0);
        return {
          rows: card.querySelectorAll('tbody tr').length,
          page: document.documentElement.scrollWidth,
          spill: cells.filter((c) => !c.querySelector('.sr-only') && (c.scrollWidth > c.clientWidth + 1 || c.getBoundingClientRect().right > edge)).map((c) => c.textContent.trim()),
          short: Math.min(...[...card.querySelectorAll('button.tool-pick')].map((b) => b.getBoundingClientRect().height)),
        };
      })()`);
      assert.equal(at.rows, 5, `${width}px: four tools and their total`);
      assert.ok(at.page <= width, `${width}px: the page is ${at.page}px wide`);
      assert.deepEqual(at.spill, [], `${width}px: cells spill`);
      assert.ok(at.short >= 44, `${width}px: a row's button is ${at.short}px tall`);
    }
    type Seen = { title: string; pressed: string[]; tools: boolean; total: boolean; all: boolean; lines: number; focus: string };
    const see = (act: string) => tab.evaluate<Seen>(`(() => {
      ${act}
      const shown = (s) => { const e = document.querySelector(s); return !!e && e.getBoundingClientRect().height > 0; };
      return {
        title: document.getElementById('trail-h').textContent,
        pressed: [...document.querySelectorAll('.tool-pick[aria-pressed="true"]')].map((b) => b.dataset.tool),
        tools: shown('#tool-trail'), total: shown('#day-trail'), all: shown('.trail-all'),
        lines: document.querySelectorAll('#tool-trail .tt-line').length,
        focus: document.activeElement?.dataset?.tool ?? '',
      };
    })()`);
    const open = await see('');
    assert.deepEqual([open.title, open.tools, open.total, open.all, open.pressed], ["Today's trail", true, false, false, []]);
    assert.ok(open.lines >= 3, `${open.lines} lines`);
    const solo = await see(`document.querySelector('[data-tool-row="cursor"] .now').click();`);
    assert.deepEqual([solo.title, solo.tools, solo.all, solo.pressed, solo.lines], ["Today's trail, Cursor", true, true, ['cursor'], 0]);
    const back = await see(`document.querySelector('.trail-all').click();`);
    assert.deepEqual([back.title, back.all, back.pressed, back.lines, back.focus], ["Today's trail", false, [], open.lines, 'cursor']);
    // The button and its row are one control: a press counts once.
    const keyed = await see(`document.querySelector('[data-tool="codex"]').click();`);
    assert.deepEqual(keyed.pressed, ['codex']);
    const total = await see(`document.querySelector('[data-trail-view="trail"]').click();`);
    assert.deepEqual([total.title, total.tools, total.total, total.pressed], ["Today's trail", false, true, []]);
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
        if (width > BREAKPOINTS.squeeze) assert.equal(r.length, 1, `${where}: above the squeeze the tiles sit in one row`);
      }
    });
  }
});
