// Every page is reachable, and every page wears the same frame. Walks the
// dashboard over the fictional demo ledger, following links from Today (the
// home page) the way a reader would. A link to an old address fails the walk:
// it would answer with a redirect, not a page.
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
  ['today', /^\/$/],
  ['spend', /^\/spend$/],
  ['findings', /^\/findings$/],
  ['limits', /^\/limits$/],
  ['settings', /^\/settings$/],
  ['welcome', /^\/welcome$/],
  ['project', /^\/project\/[^/]+$/],
  ['feature', /^\/feature\/[^/]+$/],
  ['session', /^\/session\/[^/]+$/],
  ['project receipt', /^\/receipt\/project\/[^/]+$/],
  ['feature receipt', /^\/receipt\/feature\/[^/]+$/],
  ['PR', /^\/pr\/[^/]+\/[^/]+\/\d+$/],
];
// A session links each call's own page only while its transcript is on disk,
// and this ledger writes none, so the walk can't reach one: those are opened
// directly below.
const DEEP = /^\/(project|feature|session|receipt|pr)\//;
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

  // Breadth-first from Today. One visit per path (queries aside), so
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

  test('every kind of page is reachable from Today by links', () => {
    const reached = new Set([...html.keys()].map(kindOf).filter(Boolean));
    const missing = KINDS.map(([k]) => k).filter((k) => !reached.has(k));
    assert.deepEqual(missing, [], `no link reaches: ${missing.join(', ')}`);
  });

  test('every page wears the same frame: skip link, main nav, gear, footer, one h1', () => {
    for (const [path, page] of html) {
      assert.match(page, /<a class="skip-link" href="#main">/, `${path}: no skip link`);
      assert.match(page, /<main id="main">/, `${path}: no #main`);
      for (const href of ['/', '/spend', '/findings', '/limits']) {
        assert.ok(page.includes(`class="nav-tab`) && page.includes(`href="${href}"`), `${path}: nav lacks ${href}`);
      }
      assert.match(page, /class="nav-gear[^"]*" href="\/settings"/, `${path}: no Settings gear`);
      assert.match(page, /<footer class="site-footer"><a href="\/welcome"/, `${path}: no Welcome in the footer`);
      assert.equal(page.match(/<h1[\s>]/g)?.length, 1, `${path}: wants exactly one h1`);
    }
  });

  // The router (client/router.ts) swaps a page in only when it names the
  // shell on screen and runs no script of its own inside <main>: a script
  // there would not run when swapped in, so the router loads it in full.
  test('every page can be swapped in: it names its shell, and runs no inline script in main', () => {
    const shells = new Set<string>();
    for (const [path, page] of html) {
      const shell = page.match(/<meta name="tt-shell" content="([^"]+)">/);
      assert.ok(shell, `${path}: no tt-shell meta`);
      shells.add(shell[1]!);
      const main = page.slice(page.indexOf('<main id="main">'), page.indexOf('</main>'));
      for (const s of main.matchAll(/<script\b([^>]*)>/g)) {
        const attrs = s[1]!;
        assert.ok(/\ssrc=/.test(attrs) || /type="application\/json"/.test(attrs), `${path}: inline script in main: <script${attrs}>`);
      }
      assert.doesNotMatch(page, /onchange="this\.form\.submit\(\)"/, `${path}: form.submit() skips the submit event; use requestSubmit`);
    }
    assert.equal(shells.size, 1, `pages name different shells: ${[...shells].join(', ')}`);
  });

  // Project and feature hues are worked out once (lib/feature-colors.ts) and
  // painted in a form that follows the theme by itself: a series variable, or
  // a light hex followed at once by its light-dark() pair. Nothing repaints a
  // page when the theme changes, so a bare hex keeps its light colour on the
  // dark ground.
  test('every inline hue on every page follows the theme', () => {
    const bare: string[] = [];
    for (const [path, page] of html) {
      for (const m of page.matchAll(/style="([^"]*)"/g)) {
        const decls = m[1]!.split(';').map((d) => d.trim());
        decls.forEach((d, i) => {
          const hex = /^(background|background-color|fill|stroke)\s*:\s*(#[0-9a-f]{3,8})$/i.exec(d);
          if (hex && !(decls[i + 1] ?? '').startsWith(`${hex[1]}:light-dark(${hex[2]!.toLowerCase()}, #`)) {
            bare.push(`${path}: style="${m[1]}"`);
          }
        });
      }
      for (const m of page.matchAll(/<[a-z]+\b[^>]*\s(?:fill|stroke)="#[0-9a-f]{3,8}"[^>]*>/gi)) {
        bare.push(`${path}: ${m[0]}`);
      }
    }
    assert.deepEqual(bare.slice(0, 5), [], `${bare.length} hues that stay light on dark`);
  });

  test('a feature wears one colour: its bar on its project page is its swatch on its own page', () => {
    let compared = 0;
    for (const [path, page] of html) {
      if (!path.startsWith('/project/')) continue;
      for (const m of page.matchAll(/<a class="pfeat-row" href="(\/feature\/[^"?]+)[^"]*"[\s\S]*?class="pfeat-fill" style="width:[\d.]+%;([^"]*)"/g)) {
        const feature = html.get(m[1]!);
        if (!feature) continue;
        const swatch = /class="swatch ent-swatch" style="([^"]*)"/.exec(feature)?.[1];
        assert.equal(swatch, m[2], `${m[1]}: its swatch differs from its bar on ${path}`);
        compared++;
      }
    }
    assert.ok(compared >= 3, `only ${compared} features compared`);
  });

  test('deeper pages carry a breadcrumb from Spend to themselves', () => {
    const deep = [...html].filter(([path]) => DEEP.test(path));
    assert.ok(deep.length > 10);
    for (const [path, page] of deep) {
      const nav = page.match(/<nav class="crumbs" aria-label="Breadcrumb"><ol>([\s\S]*?)<\/ol><\/nav>/);
      assert.ok(nav, `${path}: no breadcrumb`);
      const items = [...nav[1]!.matchAll(/<li([^>]*)>([\s\S]*?)<\/li>/g)];
      assert.ok(items.length >= 2, `${path}: breadcrumb too short`);
      assert.match(items[0]![2]!, /^<a href="\/spend(\?days=\d+)?">Spend<\/a>$/, `${path}: breadcrumb doesn't start at Spend`);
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
    assert.match(crumbs, new RegExp(`<li><a href="/spend(\\?days=\\d+)?">Spend</a></li><li><a href="${session}">[^<]+</a></li><li aria-current="page">Call</li>`));
  });

  test('a page that isn’t there still wears the frame, with a way back', async () => {
    for (const url of ['/feature/no-such-feature', '/project/no-such-project', '/session/no-such-session']) {
      const res = await app.inject({ url });
      assert.equal(res.statusCode, 404, url);
      assert.match(res.body, /<nav class="crumbs"[^>]*><ol><li><a href="\/spend">Spend<\/a><\/li><li aria-current="page">Not found<\/li>/, `${url}: no way back`);
      assert.match(res.body, /class="nav-tabs"/, `${url}: no nav`);
    }
  });

  test('a main section shows no breadcrumb and marks itself current', () => {
    for (const path of ['/', '/spend', '/findings', '/limits']) {
      const page = html.get(path);
      assert.ok(page, `${path} not reached`);
      assert.equal(page.includes('class="crumbs"'), false, `${path}: section pages need no breadcrumb`);
      assert.ok(page.includes(`class="nav-tab active" href="${path}" aria-current="page"`), `${path}: not marked current`);
    }
  });

  test('old addresses redirect to the page that replaced them, query and all', async () => {
    const cases: Array<[string, string]> = [
      ['/today', '/'],
      ['/worth-a-look', '/findings'],
      ['/worth-a-look?showDismissed=1', '/findings?showDismissed=1'],
      ['/meter', '/limits'],
      // The Overview lived at /: a window or source there means an old Spend link.
      ['/?days=7', '/spend?days=7'],
      ['/?source=claude&days=90', '/spend?source=claude&days=90'],
    ];
    for (const [from, to] of cases) {
      const res = await app.inject({ url: from });
      assert.equal(res.statusCode, 302, `${from}: not redirected`);
      assert.equal(res.headers.location, to, `${from}: redirected to the wrong place`);
    }
  });

  test('/welcome leads with the week the first run showed', () => {
    assert.match(
      html.get('/welcome')!,
      /<section class="first-look"[^>]*>\s*<p class="first-look-figure">Last 7 days \([A-Z][a-z]{2} \d+ – [A-Z][a-z]{2} \d+\): <strong>\$[\d,]+\.\d\d<\/strong>/,
    );
  });

  test('the demo shows no trail-health dot unless it is given one', () => {
    // This server was built with freshen off and no health: nothing to report.
    assert.equal(html.get('/')!.includes('class="trail-health"'), false);
  });
});
