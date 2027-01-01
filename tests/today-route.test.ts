import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type DatabaseType from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { runMigrations } from '../src/db/migrations.js';
import { _setDbForTest } from '../src/db/db.js';
import { _setSettingsDirForTest } from '../src/lib/settings.js';
import { resetConfigCache } from '../src/lib/config.js';
import { DEMO_HIDDEN_PATTERN, seedDemoLedger } from '../src/demo/ledger.js';
import { buildServer } from '../src/dashboard/server.js';
import { shownSheet } from './fixtures/sheets.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3') as typeof DatabaseType;

// Today at / over the demo ledger, with a budget and plan limits, the way
// `tokentrail demo` serves it.
let app: FastifyInstance;
let dir: string;
const env = process.env.TOKENTRAIL_CONFIG;

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'tt-today-route-'));
  _setSettingsDirForTest(dir);
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ monthlyBudgetUsd: 600 }));
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({ hiddenProjects: [DEMO_HIDDEN_PATTERN] }));
  process.env.TOKENTRAIL_CONFIG = join(dir, 'config.json');
  resetConfigCache();
  const db = new Database(':memory:');
  runMigrations(db);
  seedDemoLedger(db, { now: new Date() });
  _setDbForTest(db);
  const soon = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
  const limits = {
    session: { label: '5-hour', pct: 38, resetsAt: soon(2), severity: 'normal' },
    weekly: { label: 'Weekly', pct: 84, resetsAt: soon(60), severity: 'warning' },
    stale: false, fetchedAt: new Date().toISOString(),
  };
  app = buildServer({ defaultDays: 30, authToken: null, freshen: false, limits: async () => limits as never });
});

after(async () => {
  await app.close();
  _setDbForTest(null);
  _setSettingsDirForTest(null);
  if (env === undefined) delete process.env.TOKENTRAIL_CONFIG;
  else process.env.TOKENTRAIL_CONFIG = env;
  resetConfigCache();
  rmSync(dir, { recursive: true, force: true });
});

describe('GET / (Today)', () => {
  test('opens on the day in a sentence, its figures, then the trail', async () => {
    const res = await app.inject({ url: '/' });
    assert.equal(res.statusCode, 200);
    const page = res.body;
    const order = ['<div class="mast">', '<section class="card tool-spend"', '<section class="card trail-card"', '<section class="built" id="built"'];
    const at = order.map((s) => page.indexOf(s));
    assert.ok(at.every((i) => i > 0), `missing: ${order.filter((_, i) => at[i]! < 0).join(', ')}`);
    assert.deepEqual([...at].sort((a, b) => a - b), at, 'in that order');
    assert.match(page, /<h1>\$[\d,.]+ so far today/);
    assert.match(page, /<span class="est">estimated at list prices<\/span>/);
    // Which comparison depends on the hour the test runs: by now, or (once
    // today is past a whole usual day) the whole day.
    assert.match(page, /<p class="deck">(That&#39;s (above|below|in line with) a usual \w+day|A usual \w+day (has spent under \$1|comes to \$[\d,–$]+ all day|spends under \$1 all day))/);
    if (/already past a usual \w+day\./.test(page)) assert.match(page, /<p class="deck">A usual \w+day (comes to|spends under)/);
    // The demo has a usual weekday to draw: it never takes the day off on today's
    // weekday, so the band (drawn when a usual day reaches $1) is always there.
    assert.match(page, /<span class="lg-band"><\/span>a usual \w+day \(middle half of the last 8\)/);
  });

  test('What it built places the same dollars the masthead counts', async () => {
    const page = (await app.inject({ url: '/' })).body;
    const head = /<h1>(\$[\d,.]+) so far today/.exec(page)?.[1];
    const aside = /<span class="built-aside">(\$[\d,.]+) today, every dollar placed<\/span>/.exec(page)?.[1];
    assert.ok(head && aside, 'both figures drawn');
    assert.equal(aside, head);
    assert.match(page, /<a class="ftab" href="\?by=features#built" data-sheet="features" aria-current="page">Features/);
    // The hidden project spends today too, and stays off every tab (all are drawn).
    const built = page.slice(page.indexOf('<section class="built"'), page.indexOf('</section>', page.indexOf('class="fsheet"')));
    assert.doesNotMatch(built, /garden|[Pp]lanner/);
    const projects = (await app.inject({ url: '/?by=projects' })).body;
    assert.doesNotMatch(projects.slice(projects.indexOf('<section class="built"')), /secret-garden/);
  });

  test('?by= opens that cut; a bad one falls back to Features', async () => {
    const models = (await app.inject({ url: '/?by=models' })).body;
    assert.match(models, /href="\?by=models#built" data-sheet="models" aria-current="page">Models/);
    assert.match(shownSheet(models), /<th scope="col">Model<\/th>/);
    assert.match(shownSheet(models), /<code class="b-model">claude-/);
    const kinds = (await app.inject({ url: '/?by=kinds' })).body;
    assert.match(shownSheet(kinds), /<div class="b-kind">Cache reads/);
    const bad = (await app.inject({ url: '/?by=%3Cscript%3E' })).body;
    assert.match(bad, /href="\?by=features#built" data-sheet="features" aria-current="page">Features/);
    // The value is matched against the four tabs, never echoed.
    assert.doesNotMatch(bad, /by=<script|by=%3Cscript|by=&lt;script/i);
  });

  test('the figures carry the budget and both plan limits', async () => {
    const page = (await app.inject({ url: '/' })).body;
    for (const k of ['Today', 'This week']) assert.match(page, new RegExp(`<th scope="col">${k}</th>`));
    for (const k of ['This week', '5-hour window']) assert.match(page, new RegExp(`<div class="lim-h"><span>${k}</span>`));
    assert.match(page, /its \$600 budget/);
    assert.equal((page.match(/<div class="gauge[ "]/g) ?? []).length, 2);
  });

  test('loads its script, and no longer draws the old strip or hero', async () => {
    const page = (await app.inject({ url: '/' })).body;
    assert.match(page, /<script src="\/static\/today\.js">/);
    assert.match(page, /<script type="application\/json" id="day-trail-data">/);
    assert.doesNotMatch(page, /Burn by hour|strip-stat|hero-card/);
    assert.equal((await app.inject({ url: '/static/today.js' })).statusCode, 200);
  });

  test('the masthead reads the same without plan limits', async () => {
    const bare = buildServer({ defaultDays: 30, authToken: null, freshen: false, limits: async () => { throw new Error('keychain locked'); } });
    try {
      const res = await bare.inject({ url: '/' });
      assert.equal(res.statusCode, 200);
      assert.doesNotMatch(res.body, /Claude limits|5-hour window/);
      assert.match(res.body, /<th scope="col">This week<\/th>/);
    } finally {
      await bare.close();
    }
  });
});
