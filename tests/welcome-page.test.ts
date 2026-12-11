import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { renderFirstLookBlock, renderTrailMap } from '../src/dashboard/render/trail-map.js';
import type { FirstLook } from '../src/commands/welcome.js';

const look = (over: Partial<FirstLook> = {}): FirstLook => ({
  from: '2026-12-05',
  to: '2026-12-11',
  totalUsd: 1234.5,
  sessions: 21,
  projectCount: 1,
  projects: [],
  features: [],
  fact: '12% ($148.14) was spent by subagents your sessions started.',
  ...over,
});

describe('/welcome: the first run’s figure', () => {
  test('the week, as the terminal printed it: range, estimated total, sessions, one fact', () => {
    const html = renderFirstLookBlock(look());
    assert.match(html, /Last 7 days \(Dec 5 – Dec 11\): <strong>\$1,234\.50<\/strong> <span class="first-look-est">estimated<\/span>/);
    assert.match(html, /21 sessions across 1 project\./);
    assert.match(html, /Worth knowing: 12% \(\$148\.14\) was spent by subagents/);
  });

  test('no fact, no fact line; one session reads as one', () => {
    const html = renderFirstLookBlock(look({ fact: null, sessions: 1, projectCount: 3 }));
    assert.doesNotMatch(html, /Worth knowing/);
    assert.match(html, /1 session across 3 projects\./);
  });

  test('nothing priced this week: no block, so the page never leads with $0', () => {
    assert.equal(renderFirstLookBlock(null), '');
    assert.doesNotMatch(renderTrailMap({ mode: 'welcome', firstLook: null }), /first-look/);
  });

  test('sits under the title, above the map', () => {
    const page = renderTrailMap({ mode: 'welcome', firstLook: look() });
    const title = page.indexOf('class="map-title"');
    const figure = page.indexOf('class="first-look"');
    const map = page.indexOf('class="ascii-map"');
    assert.ok(title >= 0 && title < figure && figure < map, 'order should be title, figure, map');
  });

  test('an empty ledger gives no figure at all', async () => {
    const { createRequire } = await import('node:module');
    const Database = createRequire(import.meta.url)('better-sqlite3');
    const { runMigrations } = await import('../src/db/migrations.js');
    const { weekLook } = await import('../src/dashboard/data/first-look.js');
    const db = new Database(':memory:');
    runMigrations(db);
    assert.equal(weekLook(db, [], new Date(2026, 11, 11, 14, 20)), null);
    db.close();
  });

  test('ledger text is escaped', () => {
    assert.match(renderFirstLookBlock(look({ fact: '<img src=x onerror=alert(1)>' })), /&lt;img src=x/);
  });
});
