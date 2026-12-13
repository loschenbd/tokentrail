// Every control on every page is big enough to tap, measured in real Chrome
// on the demo ledger. Skips without Chrome.
//
// A target's size is its hit area: every point that taps it, found by
// hit-testing outward from its middle, so padding and min-height count, and
// a form control's label counts (a tap on the label focuses the control).
//
// - Above the phone width the floor is 24 px, WCAG 2.5.8: a target is 24 px
//   both ways, or a 24 px circle on its middle touches no other target and
//   no other small target's circle.
// - On a phone the floor is a fingertip's 44 px, with the same spacing rule
//   at 44 px. Controls that sit close together get the full 44; a lone link
//   may stay smaller, because a near miss there taps nothing.
// - A link inside a line of text is exempt, as in WCAG: that text's line
//   height sets its size.
// - A target whose middle taps something else fails: nobody can tap it.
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
import { demoCacheReports, demoLimits, seedDemoLedger } from '../../src/demo/ledger.js';
import { buildServer } from '../../src/dashboard/server.js';
import { DEMO_HEALTH } from '../../src/dashboard/lib/trail-health.js';
import { BREAKPOINTS } from '../../src/dashboard/tokens.js';
import { CHROME, openTab, startChrome, type Chrome } from '../fixtures/chrome-pipe.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3') as typeof DatabaseType;

let app: FastifyInstance;
let settingsDir: string;
let home: string;
const realHome = process.env.HOME;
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
  // Chrome starts first, so it keeps the real home folder: given the empty
  // one below, macOS Chrome can stop on a keychain dialog nobody can answer.
  chrome = startChrome();
  // An empty home folder leaves every welcome step to do, each with its button.
  home = mkdtempSync(join(tmpdir(), 'tt-targets-home-'));
  process.env.HOME = home;
  settingsDir = mkdtempSync(join(tmpdir(), 'tt-targets-browser-'));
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
  // As `tokentrail demo` serves it: the header's health dot, the limit
  // gauges and Running now's cache countdowns all draw.
  app = buildServer({
    defaultDays: 30, authToken: null, freshen: false,
    limits: async () => demoLimits(db),
    cacheReports: demoCacheReports(db),
    health: () => DEMO_HEALTH,
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  Object.assign(pages, {
    today: '/',
    spend: '/spend',
    findings: '/findings',
    limits: '/limits',
    settings: '/settings',
    welcome: '/welcome',
    feature: '/feature/saved-searches',
    session: await firstLink(['/', '/spend'], /href="(\/session\/[^"]+)"/),
    pr: await firstLink(['/spend', '/feature/saved-searches'], /href="(\/pr\/[^"]+)"/),
    project: await firstLink(['/spend', '/'], /href="(\/project\/[^"]+)"/),
  });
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
  process.env.HOME = realHome;
  rmSync(settingsDir, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

type Report = { measured: number; exempt: number; failures: string[] };

// Runs in the page. Plain JavaScript in a string, so the test runner's
// transform can't add helpers the page doesn't have.
const MEASURE = String.raw`(floor) => {
  const TARGETS = 'a[href], button, summary, input:not([type=hidden]), select, textarea, [role=tab], [role=link], [role=button]';
  const isTarget = (el) => el.matches(TARGETS);
  // The target a point taps: the nearest target around it, or a label's control.
  const ownerAt = (x, y) => {
    for (let el = document.elementFromPoint(x, y); el && el !== document.body; el = el.parentElement) {
      if (isTarget(el)) return el;
      if (el.tagName === 'LABEL') return el.control;
    }
    return null;
  };
  // Inside a closed <details>, only its summary shows.
  const inClosedDetails = (el) => {
    for (let d = el.closest('details'); d; d = d.parentElement && d.parentElement.closest('details')) {
      if (d.open) continue;
      const s = d.querySelector(':scope > summary');
      if (!s || !s.contains(el)) return true;
    }
    return false;
  };
  const shown = (el) => {
    if (el.closest('[hidden], .sr-only, [aria-hidden=true]') || inClosedDetails(el)) return false;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none') return false;
    const r = el.getBoundingClientRect();
    return r.width >= 1 && r.height >= 1 && r.right + scrollX > 0 && r.bottom + scrollY > 0;
  };
  // In a line of text: text outside any target shares a line with the link.
  const inText = (el) => {
    if (el.tagName !== 'A' || getComputedStyle(el).display !== 'inline') return false;
    let block = el.parentElement;
    while (block && getComputedStyle(block).display.startsWith('inline')) block = block.parentElement;
    if (!block) return false;
    const lines = [...el.getClientRects()];
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!n.textContent.trim() || n.parentElement.closest(TARGETS + ', label')) continue;
      range.selectNodeContents(n);
      for (const t of range.getClientRects()) {
        if (t.width >= 1 && lines.some((l) => t.top < l.bottom - 2 && t.bottom > l.top + 2)) return true;
      }
    }
    return false;
  };
  const name = (el) => {
    const cls = typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\s+/)[0] : '';
    const text = (el.textContent || el.value || el.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 28);
    return el.tagName.toLowerCase() + (el.type && el.tagName === 'INPUT' ? '[' + el.type + ']' : '') + cls + (text ? ' "' + text + '"' : '');
  };
  const targets = [];
  const failures = [];
  let exempt = 0;
  for (const el of document.querySelectorAll(TARGETS)) {
    if (!shown(el)) continue;
    if (inText(el)) { exempt++; continue; }
    el.scrollIntoView({ block: 'center', inline: 'center' });
    // A link that wraps is measured from its first line: the middle of its
    // whole box can fall between the lines.
    const r = el.getClientRects()[0] || el.getBoundingClientRect();
    let L = r.left, T = r.top, R = r.right, B = r.bottom;
    for (const lab of el.labels || []) {
      const lr = lab.getBoundingClientRect();
      L = Math.min(L, lr.left); T = Math.min(T, lr.top); R = Math.max(R, lr.right); B = Math.max(B, lr.bottom);
    }
    let cx = (r.left + r.right) / 2;
    const cy = (r.top + r.bottom) / 2;
    const atMiddle = ownerAt(cx, cy);
    if (atMiddle !== el) {
      if (!atMiddle || !el.contains(atMiddle)) { failures.push(name(el) + ': its middle taps something else'); continue; }
      // A target inside this one (a cost in a row) takes the middle: measure
      // from the nearest point on the line that taps this one.
      let best = null;
      for (let x = r.left + 1; x < r.right; x += 2) {
        if (ownerAt(x, cy) === el && (best === null || Math.abs(x - cx) < Math.abs(best - cx))) best = x;
      }
      if (best === null) { failures.push(name(el) + ': the controls inside it cover it'); continue; }
      cx = best;
    }
    // Walk out from the middle until a point stops tapping this target, then
    // find that edge to a fraction of a pixel.
    const reach = (dx, dy) => {
      let n = 0;
      while (n < 80 && ownerAt(cx + dx * (n + 1), cy + dy * (n + 1)) === el) n++;
      if (n === 80) return n;
      let lo = n, hi = n + 1;
      for (let i = 0; i < 6; i++) {
        const m = (lo + hi) / 2;
        if (ownerAt(cx + dx * m, cy + dy * m) === el) lo = m; else hi = m;
      }
      return lo;
    };
    const box = {
      l: Math.min(L, cx - reach(-1, 0)) + scrollX, r: Math.max(R, cx + reach(1, 0)) + scrollX,
      t: Math.min(T, cy - reach(0, -1)) + scrollY, b: Math.max(B, cy + reach(0, 1)) + scrollY,
    };
    targets.push({ el, box, small: box.r - box.l < floor - 0.5 || box.b - box.t < floor - 0.5 });
  }
  // WCAG 2.5.8's spacing rule, at this floor.
  const mid = (b) => [(b.l + b.r) / 2, (b.t + b.b) / 2];
  const distToBox = (x, y, b) => Math.hypot(Math.max(b.l - x, 0, x - b.r), Math.max(b.t - y, 0, y - b.b));
  for (const t of targets) {
    if (!t.small) continue;
    const [x, y] = mid(t.box);
    const crowd = targets.find((o) => o !== t && (distToBox(x, y, o.box) < floor / 2 - 0.01
      || (o.small && Math.hypot(x - mid(o.box)[0], y - mid(o.box)[1]) < floor - 0.01)));
    if (crowd) {
      const w = Math.round(t.box.r - t.box.l), h = Math.round(t.box.b - t.box.t);
      failures.push(name(t.el) + ' is ' + w + '×' + h + ' px, and ' + name(crowd.el) + ' is within ' + floor / 2 + ' px of its middle');
    }
  }
  return { measured: targets.length, exempt, failures };
}`;

async function measure(path: string, width: number): Promise<Report> {
  const mobile = width <= BREAKPOINTS.phone;
  await tab.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: mobile ? 2 : 1, mobile });
  await tab.goto(base + path);
  return tab.evaluate<Report>(`(${MEASURE})(${mobile ? 44 : 24})`);
}

// A phone, the phone band's top edge, a tablet in the squeeze band, a desktop.
const WIDTHS = [390, BREAKPOINTS.phone, 800, 1280];

/** The phone floor's measurement of a small page made for it. */
async function measureHtml(body: string): Promise<Report> {
  await tab.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 900, deviceScaleFactor: 2, mobile: true });
  const doc = `<!doctype html><meta name="viewport" content="width=device-width"><body style="font: 16px/1.25 sans-serif">${body}`;
  await tab.goto(`data:text/html;charset=utf-8,${encodeURIComponent(doc)}`);
  return tab.evaluate<Report>(`(${MEASURE})(44)`);
}

// Each case passes or fails by design; null means it passes.
const CASES: Array<{ name: string; body: string; fails: RegExp | null }> = [
  {
    name: "a checkbox's label counts toward it, so a neighbour beside the box is fine",
    body: '<a href="#" style="display:inline-flex;align-items:center;height:44px;width:60px">Help</a>'
      + '<label style="display:inline-flex;align-items:center;height:44px;margin-left:4px"><input type="checkbox"> Remember me</label>',
    fails: null,
  },
  {
    name: 'two small buttons one above the other fail',
    body: '<button style="height:20px">Snooze</button><br><button style="height:20px;margin-top:4px">Dismiss</button>',
    fails: /Snooze[^]*Dismiss|Dismiss[^]*Snooze/,
  },
  { name: 'min-height counts', body: '<button style="min-height:44px">Snooze</button><br><button style="min-height:44px">Dismiss</button>', fails: null },
  { name: 'a small link with nothing near it passes', body: '<a href="#" style="display:inline-block;height:20px">Welcome</a>', fails: null },
  // Close enough that only the exemption passes them.
  { name: 'links in a sentence are exempt', body: '<p style="width:300px">See <a href="#">one</a>, <a href="#">two</a> or <a href="#">six</a> for more.</p>', fails: null },
  {
    name: 'a small cost inside a row link fails',
    body: '<a href="#" style="display:flex;justify-content:space-between;align-items:center;height:30px;width:300px">Feature <span role="link" tabindex="0">$5</span></a>',
    fails: /span "\$5"/,
  },
  {
    name: 'a control under something else fails',
    body: '<button style="height:44px;width:80px">Hidden</button><div style="position:absolute;left:0;top:0;width:200px;height:100px;background:#fff"></div>',
    fails: /middle taps something else/,
  },
];

describe('measuring a tap target', { skip }, () => {
  for (const c of CASES) {
    test(c.name, async () => {
      const r = await measureHtml(c.body);
      if (c.fails) assert.match(r.failures.join('\n'), c.fails);
      else assert.deepEqual(r.failures, []);
    });
  }
});

describe('tap targets', { skip }, () => {
  for (const width of WIDTHS) {
    const floor = width <= BREAKPOINTS.phone ? 44 : 24;
    test(`at ${width}px every control is ${floor} px or has ${floor / 2} px clear around its middle`, async () => {
      const failures: string[] = [];
      for (const [name, path] of Object.entries(pages)) {
        const r = await measure(path, width);
        // The measuring itself still finds the page's controls.
        assert.ok(r.measured >= 8, `${name} at ${width}px: measured only ${r.measured} controls`);
        assert.ok(r.exempt < r.measured, `${name} at ${width}px: ${r.exempt} links exempt as text, against ${r.measured} measured`);
        failures.push(...r.failures.map((f) => `${name}: ${f}`));
      }
      assert.deepEqual(failures, [], `at ${width}px:\n  ${failures.join('\n  ')}`);
    });
  }
});
