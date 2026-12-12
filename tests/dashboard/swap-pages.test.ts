// What the server draws for the router (client/router.ts), over the
// fictional demo ledger:
// - folder tabs with every sheet drawn, so a tab switches with no request;
// - styles and scripts with an ETag, so a page loaded in full asks for each
//   one again and gets a 304 instead of the file.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type DatabaseType from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { runMigrations } from '../../src/db/migrations.js';
import { _setDbForTest } from '../../src/db/db.js';
import { _setSettingsDirForTest } from '../../src/lib/settings.js';
import { runRollup } from '../../src/commands/rollup.js';
import { seedDemoLedger } from '../../src/demo/ledger.js';
import { buildServer } from '../../src/dashboard/server.js';
import { BUILT_TABS } from '../../src/dashboard/data/what-it-built.js';
import { SPEND_TABS } from '../../src/dashboard/data/spend-breakdown.js';
import { etagFor, matchesEtag } from '../../src/dashboard/lib/etag.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3') as typeof DatabaseType;

let app: FastifyInstance;
let settingsDir: string;

before(async () => {
  settingsDir = mkdtempSync(join(tmpdir(), 'tt-swap-'));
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
});

after(() => {
  _setDbForTest(null);
  _setSettingsDirForTest(null);
  rmSync(settingsDir, { recursive: true, force: true });
});

const page = async (url: string): Promise<string> => {
  const res = await app.inject({ url });
  assert.equal(res.statusCode, 200, url);
  return res.body;
};

/** The sheets drawn in a section, and which of them shows. */
function sheets(body: string, sectionId: string): { all: string[]; shown: string[] } {
  const start = body.indexOf(`id="${sectionId}"`);
  assert.ok(start > 0, `no #${sectionId}`);
  const section = body.slice(start, body.indexOf('</section>', start));
  const all = [...section.matchAll(/<div class="fsheet" data-sheet-for="([^"]+)"( hidden)?>/g)];
  return { all: all.map((m) => m[1]!), shown: all.filter((m) => !m[2]).map((m) => m[1]!) };
}

describe('folder tabs draw every sheet', () => {
  test('Today: every cut is drawn, the asked-for one shows', async () => {
    assert.deepEqual(sheets(await page('/'), 'built'), { all: [...BUILT_TABS], shown: ['features'] });
    assert.deepEqual(sheets(await page('/?by=models'), 'built'), { all: [...BUILT_TABS], shown: ['models'] });
  });

  test('Spend: every cut is drawn, the asked-for one shows', async () => {
    assert.deepEqual(sheets(await page('/spend'), 'breakdown'), { all: [...SPEND_TABS], shown: ['projects'] });
    assert.deepEqual(sheets(await page('/spend?days=30&by=prs'), 'breakdown'), { all: [...SPEND_TABS], shown: ['prs'] });
  });

  test('each tab names its sheet and stays a link that works without script', async () => {
    const body = await page('/spend');
    const strip = body.match(/<nav class="ftabs"[^>]*>[\s\S]*?<\/nav>/)?.[0] ?? '';
    assert.match(strip, /data-sheet-param="by" data-sheet-default="projects"/);
    for (const t of SPEND_TABS) {
      assert.match(strip, new RegExp(`<a class="ftab" href="/spend\\?[^"]*#breakdown" data-sheet="${t}"`), t);
    }
    const today = (await page('/')).match(/<nav class="ftabs"[^>]*>[\s\S]*?<\/nav>/)?.[0] ?? '';
    assert.match(today, /data-sheet-param="by" data-sheet-default="features"/);
    assert.match(today, /<a class="ftab" href="\?by=projects#built" data-sheet="projects">/);
  });

  test('drawing every sheet puts no id on the page twice', async () => {
    for (const url of ['/', '/spend', '/spend?days=7&by=features']) {
      const ids = [...(await page(url)).matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]!);
      const twice = ids.filter((id, i) => ids.indexOf(id) !== i);
      assert.deepEqual(twice, [], `${url}: ids drawn twice`);
    }
  });
});

describe('styles and scripts revalidate', () => {
  test('a tag on each, and a 304 with no body when the browser has it', async () => {
    for (const url of ['/static/dashboard.css', '/static/tokens.css', '/static/dashboard.js', '/static/uPlot.iife.min.js']) {
      const first = await app.inject({ url });
      assert.equal(first.statusCode, 200, url);
      const etag = String(first.headers.etag ?? '');
      assert.match(etag, /^"[\w-]+"$/, `${url}: no ETag`);
      assert.equal(first.headers['cache-control'], 'no-cache', url);
      const again = await app.inject({ url, headers: { 'if-none-match': etag } });
      assert.equal(again.statusCode, 304, `${url}: not a 304`);
      assert.equal(again.body, '', `${url}: a 304 with a body`);
      const stale = await app.inject({ url, headers: { 'if-none-match': '"stale"' } });
      assert.equal(stale.statusCode, 200, `${url}: a stale tag got a 304`);
    }
  });

  test('the tag follows the bytes; a weak or listed tag still matches', () => {
    assert.equal(etagFor('a'), etagFor(Buffer.from('a')));
    assert.notEqual(etagFor('a'), etagFor('b'));
    const t = etagFor('a');
    assert.equal(matchesEtag(`W/${t}`, t), true);
    assert.equal(matchesEtag(`"x", ${t}`, t), true);
    assert.equal(matchesEtag('*', t), true);
    assert.equal(matchesEtag(undefined, t), false);
    assert.equal(matchesEtag('"x"', t), false);
  });
});
