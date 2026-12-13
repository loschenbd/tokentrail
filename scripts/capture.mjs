#!/usr/bin/env node
// Re-shoots the README screenshots from `tokentrail demo`, so they only ever
// show the made-up ledger. With --site, the marketing site's set instead.
//
//   npm run capture               docs/screenshots/*.webp, light and dark
//   npm run capture -- --site     marketing/static/screenshots/*.png
//   --out <dir>                   write somewhere else (to look before replacing)
//   --tz <zone>                   shoot in this IANA time zone instead of UTC
//
// Needs Chrome or Chromium (CHROME_PATH to pick one). Drives it headless over
// the DevTools pipe, so there is nothing to install. Shoots in UTC, with
// fresh demo data built for the moment it runs. Today's trail ends at that
// moment, so a shot taken late in the day ends at the chart's right edge:
// --tz picks a zone where it's mid-afternoon (at 23:30 UTC, America/Phoenix
// is 16:30).

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const site = args.includes('--site');
const outArg = args.includes('--out') ? args[args.indexOf('--out') + 1] : null;
const outDir = resolve(outArg ?? (site ? join(root, 'marketing', 'static', 'screenshots') : join(root, 'docs', 'screenshots')));
const port = Number(args.includes('--port') ? args[args.indexOf('--port') + 1] : 5899);
const tz = args.includes('--tz') ? args[args.indexOf('--tz') + 1] : 'UTC';
try {
  new Intl.DateTimeFormat('en', { timeZone: tz });
} catch {
  console.error(`--tz ${tz}: not a time zone (try America/Phoenix or Europe/Berlin).`);
  process.exit(1);
}

const DESKTOP = { width: 1440, height: 900, scale: 1 };
const PHONE = { width: 390, height: 844, scale: 2, mobile: true };
const SITE_DESKTOP = { width: 1200, height: 953, scale: 1 };
const SITE_PHONE = { width: 390, height: 844, scale: 1, mobile: true };

// README: each shot in light and dark, as <name>-light.webp and <name>-dark.webp.
const README_SHOTS = [
  { name: 'spend', path: '/spend', ...DESKTOP },
  // A shipped feature: its merged PR, what it cost, and the sessions behind it.
  { name: 'feature', path: '/feature/saved-searches', ...DESKTOP },
  // Its biggest session's receipt, opened from that session's cost on the Sessions tab.
  { name: 'receipt', path: '/feature/saved-searches?tab=sessions', follow: '.fp-ses-amt a.receipt-link', ...DESKTOP },
  { name: 'today-phone', path: '/', ...PHONE },
];

// Marketing site: light only, the file names its page already uses.
const SITE_SHOTS = [
  { name: 'daily-overview', path: '/', ...SITE_DESKTOP },
  { name: 'daily-overview-mobile', path: '/', ...SITE_PHONE },
  { name: 'feature-detail', path: '/feature/saved-searches', ...SITE_DESKTOP },
  { name: 'feature-detail-mobile', path: '/feature/saved-searches', ...SITE_PHONE },
  { name: 'worth-a-look', path: '/findings', ...SITE_DESKTOP },
  { name: 'worth-a-look-mobile', path: '/findings', ...SITE_PHONE },
  // The trail map settles after three reveal cycles.
  { name: 'welcome-wizard', path: '/welcome', waitFor: '.trail-map.settled', timeoutMs: 90_000, ...SITE_DESKTOP },
  { name: 'welcome-wizard-mobile', path: '/welcome', waitFor: '.trail-map.settled', timeoutMs: 90_000, ...SITE_PHONE },
];

const CHROME = process.env.CHROME_PATH || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].find((p) => existsSync(p));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Start `tokentrail demo` in a temp folder; resolves to its base URL. */
function startDemo(dir) {
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', join(root, 'src', 'index.ts'), 'demo', '--no-open', '--port', String(port), '--dir', join(dir, 'demo')],
    { cwd: root, env: { ...process.env, TZ: tz }, stdio: ['ignore', 'pipe', 'inherit'] }
  );
  return new Promise((resolveUrl, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error('The demo did not start within 60 s.')), 60_000);
    child.stdout.on('data', (d) => {
      out += String(d);
      const m = out.match(/Serving the demo on (http:\/\/\S+)/);
      if (m) {
        clearTimeout(timer);
        resolveUrl({ child, url: new URL(m[1]) });
      }
    });
    child.on('exit', (code) => reject(new Error(`The demo exited (${code}) before serving:\n${out}`)));
  });
}

/** Headless Chrome, spoken to over --remote-debugging-pipe (fds 3 and 4). */
function startChrome(profile) {
  const proc = spawn(
    CHROME,
    ['--headless=new', '--remote-debugging-pipe', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
      '--hide-scrollbars', '--force-color-profile=srgb', '--disable-extensions', 'about:blank'],
    { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] }
  );
  const toChrome = proc.stdio[3];
  const fromChrome = proc.stdio[4];
  let buf = Buffer.alloc(0);
  let nextId = 0;
  const pending = new Map();
  const listeners = new Set();
  fromChrome.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    let end;
    while ((end = buf.indexOf(0)) !== -1) {
      const msg = JSON.parse(buf.subarray(0, end).toString('utf8'));
      buf = buf.subarray(end + 1);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { ok, fail } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) fail(new Error(`${msg.error.message} (${msg.error.code})`));
        else ok(msg.result);
      } else {
        for (const l of listeners) l(msg);
      }
    }
  });
  const send = (method, params = {}, sessionId) =>
    new Promise((ok, fail) => {
      const id = ++nextId;
      pending.set(id, { ok, fail });
      toChrome.write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0');
    });
  const next = (method, sessionId) =>
    new Promise((ok) => {
      const l = (m) => {
        if (m.method === method && m.sessionId === sessionId) {
          listeners.delete(l);
          ok(m.params);
        }
      };
      listeners.add(l);
    });
  return { proc, send, next };
}

async function main() {
  if (!CHROME) throw new Error('No Chrome or Chromium found. Set CHROME_PATH.');
  const work = mkdtempSync(join(tmpdir(), 'tokentrail-capture-'));
  let demo = null;
  let chrome = null;
  try {
    const started = await startDemo(work);
    demo = started.child;
    const base = started.url.origin;
    chrome = startChrome(join(work, 'chrome'));
    const { send, next } = chrome;
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId: s } = await send('Target.attachToTarget', { targetId, flatten: true });
    await send('Page.enable', {}, s);
    await send('Runtime.enable', {}, s);
    await send('Emulation.setTimezoneOverride', { timezoneId: tz }, s);

    const evaluate = async (expression) => {
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, s);
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value;
    };
    const go = async (url) => {
      const loaded = next('Page.loadEventFired', s);
      await send('Page.navigate', { url }, s);
      await loaded;
    };
    // The one-time token link sets the session cookie, as the CLI's link does.
    await go(started.url.href);

    mkdirSync(outDir, { recursive: true });
    const jobs = site
      ? SITE_SHOTS.map((shot) => ({ shot, theme: 'light', file: `${shot.name}.png` }))
      : README_SHOTS.flatMap((shot) => ['light', 'dark'].map((theme) => ({ shot, theme, file: `${shot.name}-${theme}.webp` })));

    for (const { shot, theme, file } of jobs) {
      await send('Emulation.setDeviceMetricsOverride', { width: shot.width, height: shot.height, deviceScaleFactor: shot.scale, mobile: !!shot.mobile }, s);
      await send('Emulation.setTouchEmulationEnabled', { enabled: !!shot.mobile }, s);
      await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] }, s);
      let url = base + shot.path;
      if (shot.follow) {
        await go(url);
        url = await evaluate(`document.querySelector(${JSON.stringify(shot.follow)})?.href ?? null`);
        if (!url) throw new Error(`${shot.name}: nothing matches ${shot.follow} on ${shot.path}`);
      }
      await go(url);
      if (shot.waitFor) {
        const deadline = Date.now() + (shot.timeoutMs ?? 10_000);
        while (!(await evaluate(`!!document.querySelector(${JSON.stringify(shot.waitFor)})`))) {
          if (Date.now() > deadline) throw new Error(`${shot.name}: ${shot.waitFor} never appeared`);
          await sleep(500);
        }
      }
      await evaluate('document.fonts.ready.then(() => true)');
      await sleep(700); // charts draw on the next frames
      const webp = file.endsWith('.webp');
      const { data } = await send('Page.captureScreenshot', webp ? { format: 'webp', quality: 90 } : { format: 'png' }, s);
      writeFileSync(join(outDir, file), Buffer.from(data, 'base64'));
      console.log(`  ${join(outDir, file).replace(root + '/', '')}`);
    }
  } finally {
    chrome?.proc.kill();
    demo?.kill('SIGTERM');
    await sleep(300);
    rmSync(work, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
