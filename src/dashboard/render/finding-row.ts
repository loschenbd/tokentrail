// A finding as a row: a mark, what happened, what it's worth, and what to do.
// Today's rail and the session, feature, project and PR pages draw the short
// row; the Findings page draws the full one, which adds when it was seen, the
// rule that fired, the sessions behind it, and mute.
import { ANOMALY_KINDS, ROLLING_KINDS } from '../../../config/anomaly.js';
import type { WorthALookItem } from '../data/worth-a-look.js';
import {
  NO_BASELINE_MULT,
  findingDetail,
  findingHref,
  findingRule,
  findingSessions,
  findingTitle,
  kindName,
  openText,
  shortDay,
} from '../lib/finding-words.js';
import { html, raw, type SafeHtml } from '../ui/html.js';
import { usd } from './receipt.js';

/** A mark per kind of finding, so a list of them scans by shape. */
export const FINDING_GLYPH: Record<string, string> = {
  cache_rebuild: '↻',
  retry_loop: '⟲',
  runaway_agent: '⤒',
  spike_day: '▴',
  burning_feature: '▴',
  hot_session: '▴',
  meter_drift: '≈',
  run_out: '◔',
  use_it_or_lose_it: '◔',
  reset: '↺',
};

export const glyphOf = (kind: string): string => FINDING_GLYPH[kind] ?? '◇';

/** The figure beside a finding: what a fix would have saved, or how far
 *  past the usual it ran. Nothing when it has neither. */
export function findingValue(f: { extraUsd: number | null; multiplier: number }): string {
  const v = findingFigure(f);
  if (!v) return '';
  const title = v.priced ? 'Estimated: what a mechanical fix would have saved' : 'Against the usual';
  return `<span class="v num" title="${title}">${v.text}</span>`;
}

/** The figure as text ("$9.80", "3.2×"), and whether it's dollars; null when there's none. */
export function findingFigure(f: { extraUsd: number | null; multiplier: number }): { text: string; priced: boolean } | null {
  if (f.extraUsd !== null && f.extraUsd > 0) return { text: usd(f.extraUsd), priced: true };
  if (f.multiplier > 1 && f.multiplier < NO_BASELINE_MULT) return { text: `${f.multiplier.toFixed(1)}×`, priced: false };
  return null;
}

const SNOOZE_TITLE = 'Hide it for 7 days; it comes back on its own';
const DISMISS_TITLE = 'Set it aside for good; Show dismissed brings it back';

/** Snooze a week and Dismiss: they post to /api/anomalies/:id/… (client/dashboard.ts). */
export function setAsideButtons(): SafeHtml {
  return html`<button type="button" class="anomaly-action" data-action="snooze" title="${SNOOZE_TITLE}">Snooze a week</button><button type="button" class="anomaly-action" data-action="dismiss">Dismiss</button>`;
}

const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/** "High · new · 7 Dec", with muted and snoozed when they apply. Each part
 *  holds together; the line wraps between them. */
function meta(f: WorthALookItem): SafeHtml {
  const when = ROLLING_KINDS.has(f.kind) ? `the 7 days to ${shortDay(f.date)}` : shortDay(f.date);
  const parts = [
    cap(f.severity),
    f.state === 'ongoing' ? null : f.state,
    when,
    f.muted ? 'muted' : null,
    f.snoozedUntil ? `snoozed to ${shortDay(f.snoozedUntil)}` : null,
  ].filter((p): p is string => p !== null);
  return html`${parts.map((p, i) => html`${i > 0 ? ' · ' : ''}<span>${p}</span>`)}`;
}

/** Several sessions: each, by what it added, costliest first. One is the Open link. */
function sessionsLine(f: WorthALookItem): SafeHtml | null {
  const list = findingSessions(f);
  if (list.length < 2) return null;
  const links = list.map((s, i) => {
    const text = s.extraUsd !== null ? usd(s.extraUsd) : `session ${i + 1}`;
    const label = s.extraUsd !== null ? `Open the session that added ${usd(s.extraUsd)}` : `Open session ${i + 1}`;
    return html`<a href="/session/${encodeURIComponent(s.sessionId)}" aria-label="${label}">${text}</a>`;
  });
  return html`<span class="d ss">In ${list.length} sessions: ${links.map((l, i) => html`${i > 0 ? ', ' : ''}${l}`)}.</span>`;
}

/** Restore a set-aside one; otherwise snooze and dismiss. Then mute or unmute its kind. */
function fullActions(f: WorthALookItem): SafeHtml {
  const own = f.dismissed
    ? html`<button type="button" class="anomaly-action" data-action="restore" title="Bring it back to the open list">Restore</button>`
    : setAsideButtons();
  // Only today's kinds can be muted; a row from an older version's kind can't.
  if (!(ANOMALY_KINDS as readonly string[]).includes(f.kind)) return own;
  const name = kindName(f.kind).toLowerCase();
  const kind = f.muted
    ? html`<button type="button" class="anomaly-action" data-action="unmute" data-kind="${f.kind}" title="Count ${name} in the menu bar and Today again">Unmute ${name}</button>`
    : html`<button type="button" class="anomaly-action" data-action="mute" data-kind="${f.kind}" title="Leave every finding of this kind out of the menu bar, Today and notifications">Mute ${name}</button>`;
  return html`${own}${kind}`;
}

/** One finding on the Findings page. */
export function renderFindingRow(f: WorthALookItem): SafeHtml {
  const href = findingHref(f);
  const sessions = findingSessions(f).length;
  const detail = findingDetail(f);
  const rule = findingRule(f.kind);
  const open = href ? html`<a href="${href}">${openText(href, sessions)}</a>` : null;
  const cls = `find find-full${f.dismissed ? ' dismissed' : ''}`;
  return html`<div class="${cls}" data-anomaly-id="${f.id}" data-severity="${f.severity}">
  <span class="g" aria-hidden="true">${glyphOf(f.kind)}</span><span class="t">${findingTitle(f)}</span>${raw(findingValue(f))}
  <span class="m">${meta(f)}</span>
  ${detail ? html`<span class="d">${detail}</span>` : null}
  ${sessionsLine(f)}
  ${f.fix ? html`<span class="d fx"><b>Fix:</b> ${f.fix}</span>` : null}
  ${rule ? html`<span class="d r">Rule, ${kindName(f.kind).toLowerCase()}: ${rule}</span>` : null}
  <span class="acts">${open}<span class="acts-set">${fullActions(f)}</span></span>
</div>`;
}
