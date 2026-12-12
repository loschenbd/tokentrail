import type { RunningSession } from '../data/running.js';
import { cacheTip, type CacheTipInput } from '../ui/cache-tip.js';
import { tipAttr } from '../ui/chart-tip.js';
import { inferred } from './honest.js';
import { usd } from './receipt.js';
import { escapeHtml } from './shell.js';

// The "Running now" panel, on Today. It's the one live thing on
// a page, so it's glass, not paper. The countdowns, their bars and the bars'
// tips tick in the browser (dashboard.js reads data-expires, data-ttl-ms and
// data-cache), and the panel is fetched again from /fragment/running each
// minute, so new sessions appear without a reload.

/** "4:05" for time left on a cache; "lapsed" at zero. */
export function countdownText(ms: number): string {
  if (ms <= 0) return 'lapsed';
  const s = Math.ceil(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function clock(iso: string): string {
  return new Date(iso).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false });
}

function shorten(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** How long a cache lives, to draw what's left of it as a bar. */
export const TTL_MS = { '5m': 5 * 60_000, '1h': 3_600_000 } as const;
/** Under a minute left: the bar and the countdown turn to the warning ink. */
export const SOON_MS = 60_000;
/** A call this recent means the session is at work right now. */
const ACTIVE_MS = 2 * 60_000;

/** What's left of a cache, as a share of its lifetime: "64%". */
export function cacheShare(msLeft: number, ttl: keyof typeof TTL_MS): string {
  const p = Math.max(0, Math.min(1, msLeft / TTL_MS[ttl]));
  return `${Math.round(p * 1000) / 10}%`;
}

/** "active" while calls are coming in; "quiet 4 min" after. A quiet session
 *  may be waiting on you or running a long tool: the ledger can't tell. */
export function activity(lastCallAt: string, now: number): { text: string; active: boolean } {
  const quiet = now - Date.parse(lastCallAt);
  if (!Number.isFinite(quiet) || quiet < ACTIVE_MS) return { text: 'active', active: true };
  return { text: `quiet ${Math.floor(quiet / 60_000)} min`, active: false };
}

export function renderRunning(list: RunningSession[], now: number = Date.now()): string {
  if (list.length === 0) return '';
  const rows = list.map((s) => {
    const c = s.cache;
    const ttl = c.ttl === '1h' ? '1-hour' : '5-minute';
    const left = `<span class="rn-left" data-expires="${escapeHtml(c.expiresAt)}">${c.warm ? `${countdownText(c.msLeft)} left` : 'lapsed'}</span>`;
    const how =
      c.basis === 'inferred'
        ? `Inferred. A ${ttl} cache, judged from this session's cache writes, counted from its last main-thread call at ${clock(c.from)}. Transcripts don't record when a cache expires.`
        : `As Claude Code's statusline reported it: a ${ttl} cache.`;
    const cache = c.basis === 'inferred'
      ? inferred(`cache ${left}`, how)
      : `<span class="rn-reported" title="${escapeHtml(how)}">cache ${left}</span>`;
    const rebuild = c.rebuildUsd === null
      ? ''
      : `<span class="rn-if-warm">rebuild ≈ ${usd(c.rebuildUsd)} if it lapses</span><span class="rn-if-lapsed">the next call rewrites it: ≈ ${usd(c.rebuildUsd)}</span>`;
    const title = s.title ? escapeHtml(shorten(s.title, 90)) : '<span class="muted">Untitled session</span>';
    const feature = s.feature ? `<a href="${escapeHtml(s.feature.href)}">${escapeHtml(s.feature.name)}</a> · ` : '';
    const act = activity(s.lastCallAt, now);
    const state = [c.warm ? '' : ' rn-lapsed', c.warm && c.msLeft < SOON_MS ? ' rn-soon' : ''].join('');
    // Each bar is a chart of one mark. Its tip, and what dashboard.js needs to
    // write it again as it ticks. The chart is the bar alone, padded to a
    // finger's height: the countdown under it has its own note (data-why),
    // and one pointer shouldn't open both. The panel is fetched again each
    // minute, after the page set up its charts, so it brings its own tab stop
    // and hint.
    const tipIn: CacheTipInput = { expiresAt: c.expiresAt, ttlMs: TTL_MS[c.ttl], basis: c.basis, from: c.from, rebuildUsd: c.rebuildUsd };
    const named = escapeHtml(`Cache countdown: ${s.title ? shorten(s.title, 60) : 'untitled session'}`);
    const bar = `<div class="rn-track" data-chart role="group" aria-label="${named}" tabindex="0" aria-describedby="ct-hint">`
      + `<div class="rn-bar" aria-hidden="true" data-cache="${escapeHtml(JSON.stringify(tipIn))}"${tipAttr(cacheTip(tipIn, c.warm, now))}>`
      + `<i style="--p:${c.warm ? cacheShare(c.msLeft, c.ttl) : '0%'}"></i></div></div>`;
    return `<li class="rn-row${state}" data-ttl-ms="${TTL_MS[c.ttl]}">
      <div class="rn-top"><a class="rn-title" href="${escapeHtml(s.href)}">${title}</a><span class="rn-amt">${usd(s.usd)}</span></div>
      <div class="rn-meta"><span class="pill${act.active ? '' : ' idle'}">${act.text}</span> ${feature}${usd(s.lastHourUsd)} in the last hour</div>
      <div class="rn-cache">${bar}<span class="rn-cache-left">${cache}</span>${rebuild ? `<span class="rn-cost">${rebuild}</span>` : ''}</div>
    </li>`;
  });
  return `<section class="card glass running-card" id="running-card" aria-labelledby="running-h">
    <div class="rail-h"><h2 class="label" id="running-h">Running now <span class="muted rn-est">· estimated</span></h2><span class="pill live">${list.length} live</span></div>
    <ul class="rn-list">${rows.join('')}</ul>
  </section>`;
}
