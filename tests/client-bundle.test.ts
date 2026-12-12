import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';

import {
  CLIENT_ENTRIES,
  bundleClientEntry,
  clientEntryFor,
  writeClientBundles,
} from '../src/dashboard/client-bundle.js';
import { buildServer } from '../src/dashboard/server.js';

// A page with none of the script's elements: every lookup misses. Each
// bundle must load and run its startup against this without throwing,
// because every page loads dashboard.js whether or not it has a chart.
function emptyPage() {
  const listeners: Record<string, Array<() => void>> = {};
  const noop = () => {};
  const media = { matches: false, addEventListener: noop };
  const document = {
    addEventListener: (type: string, fn: () => void) => { (listeners[type] ??= []).push(fn); },
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
    documentElement: { getAttribute: () => null, setAttribute: noop, removeAttribute: noop },
    body: { dataset: {} },
    hidden: false,
  };
  const window = { addEventListener: noop, matchMedia: () => media, location: { search: '', origin: 'http://127.0.0.1' } };
  const context = vm.createContext({
    document,
    window,
    location: window.location,
    localStorage: { getItem: () => null, setItem: noop },
    navigator: {},
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    // Every browser the dashboard supports has one; on an empty page nothing
    // changes, so it never calls back.
    MutationObserver: class { observe() {} disconnect() {} },
    setTimeout, clearTimeout, setInterval, clearInterval,
    URL, URLSearchParams, console,
  });
  return { context, fire: (type: string) => (listeners[type] ?? []).forEach((fn) => fn()) };
}

describe('client bundles', () => {
  test('clientEntryFor maps only the page scripts', () => {
    assert.equal(clientEntryFor('dashboard.js'), 'dashboard');
    assert.equal(clientEntryFor('trail-map.js'), 'trail-map');
    assert.equal(clientEntryFor('uPlot.iife.min.js'), null);
    assert.equal(clientEntryFor('dashboard.css'), null);
    assert.equal(clientEntryFor('../dashboard.js'), null);
  });

  // settings.js is loaded only by the Settings page, whose form it expects.
  const PAGE_BOUND = new Set(['settings']);

  for (const entry of CLIENT_ENTRIES) {
    const what = PAGE_BOUND.has(entry) ? 'compiles' : 'starts on an empty page';
    test(`${entry}: bundles to a self-contained script that ${what}`, async () => {
      const code = await bundleClientEntry(entry);
      assert.ok(code.length > 1000, 'bundle is suspiciously small');
      assert.doesNotMatch(code, /^\s*(import|export)\s/m, 'module syntax left in the bundle');
      assert.doesNotMatch(code, /\brequire\(/, 'a Node require leaked into the bundle');
      const script = new vm.Script(code, { filename: `${entry}.js` });
      if (PAGE_BOUND.has(entry)) return;
      const page = emptyPage();
      script.runInContext(page.context);
      page.fire('DOMContentLoaded');
    });
  }

  test('writeClientBundles writes one file per entry', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tt-bundles-'));
    try {
      await writeClientBundles(dir);
      assert.deepEqual(readdirSync(dir).sort(), CLIENT_ENTRIES.map((e) => `${e}.js`).sort());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('the server bundles page scripts from source when no build is present', async () => {
    const app = buildServer({ defaultDays: 30, authToken: null, freshen: false });
    try {
      for (const entry of CLIENT_ENTRIES) {
        const res = await app.inject({ url: `/static/${entry}.js` });
        assert.equal(res.statusCode, 200, `${entry}.js`);
        assert.match(String(res.headers['content-type']), /^application\/javascript/);
        assert.ok(res.body.length > 1000, `${entry}.js came back nearly empty`);
      }
      // Still an allowlist: a name that isn't a page script is not bundled.
      const miss = await app.inject({ url: '/static/payload-types.js' });
      assert.equal(miss.statusCode, 404);
    } finally {
      await app.close();
    }
  });
});
