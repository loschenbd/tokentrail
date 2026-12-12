import type { ChartTip } from './chart-tip.js';

// What a "Running now" cache bar says when it's pointed at, tapped or reached
// with the keyboard. The server writes it into the bar's data-tip, and
// dashboard.js writes it again as the countdown ticks, from the same inputs
// (the bar's data-cache). Pure, so both share it and tests run it.
//
// The tip counts in whole minutes and says the time the cache lapses: an open
// tip isn't redrawn each second, so it says nothing a second makes wrong.

/** What the tip needs, as render/running.ts writes it into data-cache. */
export type CacheTipInput = {
  expiresAt: string;
  ttlMs: number;
  basis: 'inferred' | 'reported';
  /** When the inferred clock started: the last main-thread call. */
  from: string;
  /** Writing the cache again, less reading it; null when the model has no rate. */
  rebuildUsd: number | null;
};

const clock = (iso: string): string => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

/** Like the panel's own costs: cents, and never a zero that isn't. */
function cost(n: number): string {
  if (n > 0 && n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** "about 4 min", or "under a minute". */
export function minutesLeft(ms: number): string {
  return ms < 60_000 ? 'under a minute' : `about ${Math.round(ms / 60_000)} min`;
}

export function cacheTip(c: CacheTipInput, warm: boolean, now: number): ChartTip {
  const expires = Date.parse(c.expiresAt);
  const left = expires - now;
  const ttl = c.ttlMs >= 3_600_000 ? '1-hour' : '5-minute';
  const note = c.basis === 'inferred'
    ? `Inferred: a ${ttl} cache, counted from the last call at ${clock(c.from)}.`
    : `A ${ttl} cache, as Claude Code’s statusline reported it.`;
  const rows: NonNullable<ChartTip['rows']> = [];
  if (warm && left > 0) {
    rows.push([minutesLeft(left), 'left']);
    if (c.rebuildUsd !== null) rows.push([`≈ ${cost(c.rebuildUsd)}`, 'to write it again if it lapses']);
    return { h: `Cache warm until ${clock(c.expiresAt)}`, rows, note };
  }
  // Claude Code can report a cache lapsed with time still on its clock: then
  // there's no lapse time to give.
  if (c.rebuildUsd !== null) rows.push([`≈ ${cost(c.rebuildUsd)}`, 'for the next call to write it again']);
  return { h: Number.isFinite(expires) && left <= 0 ? `Cache lapsed at ${clock(c.expiresAt)}` : 'Cache lapsed', ...(rows.length ? { rows } : {}), note };
}
