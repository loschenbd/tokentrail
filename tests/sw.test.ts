import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serviceWorkerJs } from '../src/dashboard/sw.js';
import { buildServer } from '../src/dashboard/server.js';
import { closeDb } from '../src/db/db.js';

describe('serviceWorkerJs', () => {
  test('caches static, versions the cache, and never caches api/html', () => {
    const src = serviceWorkerJs();
    assert.match(src, /addEventListener\(['"]install['"]/);
    assert.match(src, /addEventListener\(['"]fetch['"]/);
    assert.match(src, /tt-static-v\d+\.\d+\.\d+/, 'cache name must embed the semver');
    assert.match(src, /method\s*!==\s*['"]GET['"]/, 'fetch handler must bypass non-GET requests');
    assert.match(src, /startsWith\(\s*['"]\/static\/['"]\s*\)/, 'fetch handler must gate caching on the /static/ path prefix');
    // Network-first: fetch is attempted first, cache is only the offline
    // fallback (via .catch → caches.match). Guards against regressing to
    // cache-first, which pins users to stale bundles after an upgrade.
    assert.match(src, /\.catch\(\s*\(\)\s*=>\s*caches\.match/, 'fetch handler must fall back to cache only on network failure (network-first)');
  });
});

// Runs the worker's source against an in-memory Cache Storage and a fetch
// stub, and dispatches fetch events the way a browser would.
function runWorker(network: (url: string) => Promise<Response>) {
  const listeners = new Map<string, (e: unknown) => void>();
  const stores = new Map<string, Map<string, Response>>();
  const store = (name: string) => {
    if (!stores.has(name)) stores.set(name, new Map());
    return stores.get(name)!;
  };
  const caches = {
    open: async (name: string) => ({
      put: async (key: string, res: Response) => void store(name).set(key, res),
      match: async (key: string) => store(name).get(key)?.clone(),
      addAll: async () => {},
    }),
    keys: async () => [...stores.keys()],
    delete: async (name: string) => stores.delete(name),
    match: async () => undefined,
  };
  const self = {
    addEventListener: (type: string, fn: (e: unknown) => void) => listeners.set(type, fn),
    location: { origin: 'http://127.0.0.1:7777' },
    skipWaiting: () => {},
    clients: { claim: () => {} },
  };
  new Function('self', 'caches', 'fetch', serviceWorkerJs())(self, caches, (req: { url: string }) => network(req.url));
  async function request(path: string, mode = 'navigate', headers: Record<string, string> = {}): Promise<Response | undefined> {
    let responded: Promise<Response> | undefined;
    const waits: Promise<unknown>[] = [];
    listeners.get('fetch')!({
      request: { url: `http://127.0.0.1:7777${path}`, method: 'GET', mode, headers: new Headers(headers) },
      respondWith: (p: Promise<Response>) => { responded = p; },
      waitUntil: (p: Promise<unknown>) => void waits.push(p),
    });
    const res = responded && (await responded);
    await Promise.all(waits);
    return res;
  }
  return { request, stores };
}

const page = (body: string) =>
  new Response(`<!doctype html><html><body><main id="main">${body}</main></body></html>`, {
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });
const down = async (): Promise<Response> => { throw new TypeError('Failed to fetch'); };

describe('the offline page', () => {
  test('while the dashboard answers, pages come from the network untouched', async () => {
    const sw = runWorker(async () => page('<p>live</p>'));
    const res = await sw.request('/');
    assert.equal(await res!.text(), '<!doctype html><html><body><main id="main"><p>live</p></main></body></html>');
  });

  test('when it stops answering, the last Today comes back, marked with its time', async () => {
    let online = true;
    const sw = runWorker(async (url) => (online ? page(`<p>today at ${new URL(url).pathname}</p>`) : down()));
    await sw.request('/');
    online = false;
    const res = await sw.request('/');
    assert.equal(res!.status, 200);
    assert.match(res!.headers.get('content-type')!, /text\/html/);
    const body = await res!.text();
    assert.match(
      body,
      /<main id="main"><p class="offline-note" role="status">Offline: this is Today as it stood at \d\d:\d\d\. It updates once the dashboard answers again\.<\/p><p>today at \/<\/p>/,
    );
  });

  test('any other page offline gets Today, saying why', async () => {
    let online = true;
    const sw = runWorker(async () => (online ? page('<p>today</p>') : down()));
    await sw.request('/');
    online = false;
    const body = await (await sw.request('/spend'))!.text();
    assert.match(body, /This page needs the dashboard, so here is Today instead\.<\/p><p>today<\/p>/);
  });

  test('only a plain Today is kept: not other pages, not a redirecting old link', async () => {
    let online = true;
    const sw = runWorker(async (url) => (online ? page(`<p>${new URL(url).pathname}${new URL(url).search}</p>`) : down()));
    await sw.request('/spend');
    await sw.request('/?days=7');
    online = false;
    const body = await (await sw.request('/'))!.text();
    assert.match(body, /The dashboard isn’t answering/);
    assert.doesNotMatch(body, /\/spend|days=7/);
  });

  test('with nothing kept, a short page says the dashboard isn’t answering', async () => {
    const sw = runWorker(down);
    const res = await sw.request('/');
    const body = await res!.text();
    assert.match(body, /<h1 class="hero">The dashboard isn’t answering<\/h1>/);
    assert.match(body, /<link rel="stylesheet" href="\/static\/dashboard.css">/);
  });

  test('Today fetched by the router to swap it in is kept too; other fetches are not', async () => {
    let online = true;
    const sw = runWorker(async (url) => (online ? page(`<p>${new URL(url).pathname}${new URL(url).search}</p>`) : down()));
    // A plain fetch of Today (not the router's) is left alone.
    assert.equal(await sw.request('/', 'cors'), undefined);
    assert.equal(await sw.request('/spend', 'cors', { 'x-tt-swap': '1' }), undefined, 'only Today is the worker’s');
    const live = await sw.request('/', 'cors', { 'x-tt-swap': '1' });
    assert.equal(await live!.text(), '<!doctype html><html><body><main id="main"><p>/</p></main></body></html>');
    online = false;
    const body = await (await sw.request('/'))!.text();
    assert.match(body, /Offline: this is Today as it stood at \d\d:\d\d\..*<p>\/<\/p>/);
  });

  test('API calls are never answered from a cache', async () => {
    const sw = runWorker(down);
    assert.equal(await sw.request('/api/today', 'cors'), undefined, 'the worker must not respond to /api/*');
  });
});

describe('GET /sw.js', () => {
  test('serves the worker at root scope with no-cache and the versioned cache name', async () => {
    const original = process.env.TRACKER_DB_PATH;
    process.env.TRACKER_DB_PATH = join(mkdtempSync(join(tmpdir(), 'tt-sw-')), 'test.db');
    const app = buildServer({ defaultDays: 30, authToken: null });
    try {
      const res = await app.inject({ method: 'GET', url: '/sw.js' });
      assert.equal(res.statusCode, 200);
      assert.match(res.headers['content-type'] as string, /text\/javascript/);
      assert.match(res.headers['cache-control'] as string, /no-cache/);
      assert.match(res.body, /tt-static-v\d+\.\d+\.\d+/);
    } finally {
      await app.close();
      closeDb();
      process.env.TRACKER_DB_PATH = original;
    }
  });
});
