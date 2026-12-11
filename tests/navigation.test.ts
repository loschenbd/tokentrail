// Every page is reachable, and every page wears the same frame. Walks the
// dashboard over the fictional demo ledger, following links from the
// Overview the way a reader would.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type DatabaseType from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { runMigrations } from '../src/db/migrations.js';
import { _setDbForTest } from '../src/db/db.js';
import { _setSettingsDirForTest } from '../src/lib/settings.js';
import { runRollup } from '../src/commands/rollup.js';
import { seedDemoLedger } from '../src/demo/ledger.js';
import { buildServer } from '../src/dashboard/server.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3') as typeof DatabaseType;

// Pages a reader can land on, by the shape of their path.
const KINDS: Array<[string, RegExp]> = [
  ['today', /^\/today$/],
  ['overview', /^\/$/],
  ['worth-a-look', /^\/worth-a-look$/],
  ['meter', /^\/meter$/],
  ['settings', /^\/settings$/],
  ['welcome', /^\/welcome$/],
  ['project', /^\/project\/[^/]+$/],
  ['feature', /^\/feature\/[^/]+$/],
  ['session', /^\/session\/[^/]+$/],
  ['project receipt', /^\/receipt\/project\/[^/]+$/],
  ['feature receipt', /^\/receipt\/feature\/[^/]+$/],
  ['PR receipt', /^\/receipt\/pr$/],
];
// A session links each call's own page only while its transcript is on disk,
// and this ledger writes none, so the walk can't reach one: those are opened
// directly below.
const DEEP = /^\/(project|feature|session|receipt)\//;
const kindOf = (path: string) => KINDS.find(([, re]) => re.test(path))?.[0];

let app: FastifyInstance;
let db: DatabaseType.Database;
let settingsDir: string;
const pages = new Map<string, string>(); // path → the first URL that reached it → its HTML
const html = new Map<string, string>();
const failures: string[] = [];

before(async () => {
  settingsDir = mkdtempSync(join(tmpdir(), 'tt-nav-'));
  _setSettingsDirForTest(settingsDir);
  db = new Database(':memory:');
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

  // Breadth-first from the Overview. One visit per path (queries aside), so
  // the walk stays small: the receipts' filter links all share a path.
  const queue = ['/'];
  while (queue.length && pages.size < 400) {
    const url = queue.shift()!;
    const path = url.split('?')[0]!;
    if (pages.has(path)) continue;
    const res = await app.inject({ url });
    pages.set(path, url);
    if (res.statusCode !== 200 || !String(res.headers['content-type']).startsWith('text/html')) {
      failures.push(`${url} → ${res.statusCode} ${res.headers['content-type']}`);
      continue;
    }
    html.set(path, res.body);
    for (const m of res.body.matchAll(/href="(\/[^"#]*)/g)) {
      const next = m[1]!.replace(/&amp;/g, '&');
      if (/^\/(static|api)\/|^\/(manifest\.webmanifest|sw\.js)$/.test(next)) continue;
      if (!pages.has(next.split('?')[0]!)) queue.push(next);
    }
  }
});

after(() => {
  _setDbForTest(null);
  _setSettingsDirForTest(null);
  rmSync(settingsDir, { recursive: true, force: true });
});

describe('dashboard navigation over the demo ledger', () => {
  test('every link leads to a page that renders', () => {
    assert.deepEqual(failures, []);
    assert.ok(html.size > 20, `only ${html.size} pages reached`);
  });

  test('every kind of page is reachable from the Overview by links', () => {
    const reached = new Set([...html.keys()].map(kindOf).filter(Boolean));
    const missing = KINDS.map(([k]) => k).filter((k) => !reached.has(k));
    assert.deepEqual(missing, [], `no link reaches: ${missing.join(', ')}`);
  });

  test('every page wears the same frame: skip link, main nav, gear, footer, one h1', () => {
    for (const [path, page] of html) {
      assert.match(page, /<a class="skip-link" href="#main">/, `${path}: no skip link`);
      assert.match(page, /<main id="main">/, `${path}: no #main`);
      for (const href of ['/today', '/', '/worth-a-look', '/meter']) {
        assert.ok(page.includes(`class="nav-tab`) && page.includes(`href="${href}"`), `${path}: nav lacks ${href}`);
      }
      assert.match(page, /class="nav-gear[^"]*" href="\/settings"/, `${path}: no Settings gear`);
      assert.match(page, /<footer class="site-footer"><a href="\/welcome"/, `${path}: no Welcome in the footer`);
      assert.equal(page.match(/<h1[\s>]/g)?.length, 1, `${path}: wants exactly one h1`);
    }
  });

  test('deeper pages carry a breadcrumb from the Overview to themselves', () => {
    const deep = [...html].filter(([path]) => DEEP.test(path));
    assert.ok(deep.length > 10);
    for (const [path, page] of deep) {
      const nav = page.match(/<nav class="crumbs" aria-label="Breadcrumb"><ol>([\s\S]*?)<\/ol><\/nav>/);
      assert.ok(nav, `${path}: no breadcrumb`);
      const items = [...nav[1]!.matchAll(/<li([^>]*)>([\s\S]*?)<\/li>/g)];
      assert.ok(items.length >= 2, `${path}: breadcrumb too short`);
      assert.match(items[0]![2]!, /^<a href="\/(\?days=\d+)?">Overview<\/a>$/, `${path}: breadcrumb doesn't start at the Overview`);
      assert.match(items.at(-1)![1]!, /aria-current="page"/, `${path}: last crumb isn't the page`);
      assert.doesNotMatch(items.at(-1)![2]!, /<a /, `${path}: last crumb links to itself`);
      // Middle steps link up the trail.
      for (const mid of items.slice(1, -1)) assert.match(mid[2]!, /^<a href="\//, `${path}: middle crumb has no link`);
    }
  });

  test('a call’s breadcrumb goes back through its session', async () => {
    const call = db.prepare(`SELECT session_id AS sid, id FROM usage_events ORDER BY id LIMIT 1`).get() as { sid: string; id: string };
    const session = `/session/${encodeURIComponent(call.sid)}`;
    const res = await app.inject({ url: `${session}/call/${encodeURIComponent(call.id)}` });
    assert.equal(res.statusCode, 200);
    const crumbs = res.body.match(/<nav class="crumbs"[\s\S]*?<\/nav>/)?.[0] ?? '';
    assert.match(crumbs, new RegExp(`<li><a href="/(\\?days=\\d+)?">Overview</a></li><li><a href="${session}">[^<]+</a></li><li aria-current="page">Call</li>`));
  });

  test('a page that isn’t there still wears the frame, with a way back', async () => {
    for (const url of ['/feature/no-such-feature', '/project/no-such-project', '/session/no-such-session']) {
      const res = await app.inject({ url });
      assert.equal(res.statusCode, 404, url);
      assert.match(res.body, /<nav class="crumbs"[^>]*><ol><li><a href="\/">Overview<\/a><\/li><li aria-current="page">Not found<\/li>/, `${url}: no way back`);
      assert.match(res.body, /class="nav-tabs"/, `${url}: no nav`);
    }
  });

  test('a main section shows no breadcrumb and marks itself current', () => {
    for (const path of ['/today', '/', '/worth-a-look', '/meter']) {
      const page = html.get(path);
      assert.ok(page, `${path} not reached`);
      assert.equal(page.includes('class="crumbs"'), false, `${path}: section pages need no breadcrumb`);
      assert.ok(page.includes(`class="nav-tab active" href="${path}" aria-current="page"`), `${path}: not marked current`);
    }
  });
});
