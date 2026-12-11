import { escapeHtml } from './shell.js';
import type { Unknown } from '../data/shipped-state.js';

// Honest states: five kinds of value never look alike.
//
//   value          rendered as-is
//   real zero      "0" / "$0", as a value: we looked and there was none
//   not recorded   "—", muted: the data doesn't exist (no repo, transcript gone)
//   not fetched    a dashed "not fetched" pill: it exists, we haven't asked yet
//   inferred       dotted underline: a name or figure worked out, not given
//
// Each non-value carries its reason in data-why; dashboard.js shows it on
// hover, keyboard focus, or a tap. The reason is also in the accessible name,
// so screen readers and no-JS views get it too.

function why(reason: string): string {
  return `data-why="${escapeHtml(reason)}"`;
}

/** "—" for data that doesn't exist. */
export function notRecorded(reason: string, text = '—'): string {
  return `<span class="hv hv-none" tabindex="0" ${why(`Not recorded: ${reason}`)}><span aria-hidden="true">${escapeHtml(text)}</span><span class="sr-only">Not recorded: ${escapeHtml(reason)}</span></span>`;
}

/** A dashed pill for data Tokentrail hasn't fetched yet. */
export function notFetched(reason: string, text = 'not fetched'): string {
  return `<span class="hv hv-unfetched" tabindex="0" ${why(`Not fetched: ${reason}`)}>${escapeHtml(text)}<span class="sr-only">: ${escapeHtml(reason)}</span></span>`;
}

/** A trailing "+?" after a count that may be missing some, e.g. "3 +?". */
export function partial(reason: string): string {
  return `<span class="hv hv-partial" tabindex="0" ${why(`Maybe more: ${reason}`)}><span aria-hidden="true">+?</span><span class="sr-only">maybe more: ${escapeHtml(reason)}</span></span>`;
}

/** Wrap already-escaped HTML that was inferred, with how on hover. Inside a
 *  link it only decorates (no focus stop, no tap capture), so the row still
 *  opens; the destination page explains in full. */
export function inferred(html: string, how: string, opts: { inLink?: boolean } = {}): string {
  const focus = opts.inLink ? '' : ' tabindex="0"';
  return `<span class="hv hv-inferred"${focus} ${why(how)}>${html}<span class="sr-only"> (${escapeHtml(how)})</span></span>`;
}

/** A count, honestly: the number when it's complete, a pill when nothing is
 *  known, the number plus "+?" when some of it is still to fetch. */
export function honestCount(n: number, unknown: Unknown | null): string {
  if (!unknown) return String(n);
  if (unknown.kind === 'not-recorded') return n > 0 ? String(n) : notRecorded(unknown.reason);
  return n > 0 ? `${n}${partial(unknown.reason)}` : notFetched(unknown.reason);
}
