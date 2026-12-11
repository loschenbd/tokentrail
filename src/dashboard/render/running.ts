import type { RunningSession } from '../data/running.js';
import { inferred } from './honest.js';
import { usd } from './receipt.js';
import { escapeHtml } from './shell.js';

// The "Running now" card on the Overview. The countdowns tick in the browser
// (dashboard.js reads data-expires), and the card itself is fetched again
// from /fragment/running each minute, so new sessions appear without a reload.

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

export function renderRunning(list: RunningSession[]): string {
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
      : ` · <span class="rn-if-warm">rebuild ≈ ${usd(c.rebuildUsd)} if it lapses</span><span class="rn-if-lapsed">the next call rewrites it: ≈ ${usd(c.rebuildUsd)}</span>`;
    const title = s.title ? escapeHtml(shorten(s.title, 90)) : '<span class="muted">Untitled session</span>';
    const feature = s.feature ? `<a href="${escapeHtml(s.feature.href)}">${escapeHtml(s.feature.name)}</a> · ` : '';
    return `<li class="rn-row${c.warm ? '' : ' rn-lapsed'}">
      <div class="rn-top"><a class="rn-title" href="${escapeHtml(s.href)}">${title}</a><span class="rn-amt">${usd(s.usd)}</span></div>
      <div class="rn-meta">${feature}${usd(s.lastHourUsd)} in the last hour · ${cache}${rebuild}</div>
    </li>`;
  });
  return `<div class="card running-card" id="running-card">
    <div class="label">Running now <span class="muted rn-est">· estimated</span></div>
    <ul class="rn-list">${rows.join('')}</ul>
  </div>`;
}
