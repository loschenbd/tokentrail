import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pkgRoot } from '../lib/pkg-root.js';
import { SWAP_HEADER } from './ui/swap-rules.js';

// Read the app version from package.json via the shared pkgRoot() walk-up
// (works in dev and from the installed dist/ layout). Falls back to '0.0.0'
// rather than throwing — a service worker should still generate.
function appVersion(): string {
  try {
    return (JSON.parse(readFileSync(join(pkgRoot(), 'package.json'), 'utf8')) as { version: string }).version;
  } catch {
    return '0.0.0';
  }
}

// Network-first for /static/* only. Pages and /api/* always go to the
// network while it answers, so live spend figures are never served stale.
// Network-first (rather than cache-first) means a new release's JS/CSS load
// the moment the daemon is reachable — the cache is a pure offline fallback,
// so users never get pinned to a stale cached bundle after an upgrade.
//
// The one exception is the offline page. Each time Today (/) loads, its
// HTML is kept. When a page can't be reached (the daemon is stopped, or the
// phone is off the tailnet), the last Today is served instead of a browser
// error, with a note saying how old it is. Without a saved Today, a short
// page says the dashboard isn't answering.
export function serviceWorkerJs(): string {
  const cache = `tt-static-v${appVersion()}`;
  return `const CACHE = ${JSON.stringify(cache)};
const PAGES = 'tt-pages';
const SAVED_AT = 'x-tt-saved-at';
const PRECACHE = [
  '/static/dashboard.css', '/static/dashboard.js',
  '/static/uPlot.iife.min.js', '/static/uPlot.min.css',
  '/static/fonts.css', '/static/logo.png',
  '/static/icon-192.png', '/static/icon-512.png',
];
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(PRECACHE)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE && k !== PAGES).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const clock = (ms) => {
  const d = new Date(ms);
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
};
const html = (body) => new Response(body, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
// The last Today, marked as old, or a short page when there is none.
async function offline(path) {
  const saved = await caches.open(PAGES).then((c) => c.match('/'));
  if (!saved) {
    return html('<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
      + '<title>Offline · Tokentrail</title><link rel="stylesheet" href="/static/dashboard.css"></head><body><main id="main">'
      + '<div class="single-col"><div class="card empty-state"><h1 class="hero">The dashboard isn’t answering</h1>'
      + '<p>Tokentrail’s daemon may be stopped, or this device can’t reach it. This page loads again once it answers.</p></div></div>'
      + '</main></body></html>');
  }
  const at = clock(Number(saved.headers.get(SAVED_AT)));
  const where = path === '/' ? '' : ' This page needs the dashboard, so here is Today instead.';
  const note = '<p class="offline-note" role="status">Offline: this is Today as it stood at ' + at + '. It updates once the dashboard answers again.' + esc(where) + '</p>';
  const page = (await saved.text()).replace('<main id="main">', '<main id="main">' + note);
  return html(page);
}
// Keep Today's HTML, stamped with when, for the offline page.
function keepToday(e, url, res) {
  if (res && res.ok && url.pathname === '/' && !url.search && (res.headers.get('content-type') || '').startsWith('text/html')) {
    const copy = res.clone();
    e.waitUntil(copy.text().then((body) => caches.open(PAGES).then((c) => c.put('/', new Response(body, {
      headers: { 'content-type': 'text/html; charset=utf-8', [SAVED_AT]: String(Date.now()) },
    })))));
  }
  return res;
}
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (e.request.mode === 'navigate') {
    e.respondWith(fetch(e.request).then((res) => keepToday(e, url, res)).catch(() => offline(url.pathname)));
    return;
  }
  // The dashboard's router fetches Today to swap it in: keep that copy too.
  // Offline, the fetch fails and the router loads the page in full, which
  // lands on the offline page above.
  if (url.pathname === '/' && !url.search && e.request.headers.get(${JSON.stringify(SWAP_HEADER)})) {
    e.respondWith(fetch(e.request).then((res) => keepToday(e, url, res)));
    return;
  }
  if (!url.pathname.startsWith('/static/')) return; // network-only
  // Network-first: fetch fresh, refresh the cache on success, and fall back to
  // the cached copy only when the network fails (offline).
  e.respondWith(
    fetch(e.request).then((res) => {
      if (res && res.ok) {
        const copy = res.clone();
        e.waitUntil(caches.open(CACHE).then((c) => c.put(e.request, copy)));
      }
      return res;
    }).catch(() => caches.match(e.request))
  );
});
`;
}
