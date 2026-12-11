import type { SessionTrail } from '../data/session-trail.js';
import { idleText } from '../data/session-trail.js';
import { inferred } from './honest.js';
import { escapeHtml, jsonForScriptTag } from './shell.js';
import type { SessionTrailPayload } from '../client/payload-types.js';

// The trail card at the top of /session/:id. The chart and lanes are drawn by
// static/session-trail.js from the JSON below; the notes list says the same
// things in words, so the gaps and rebuilds read without script and on a phone.

const NOTES_SHOWN = 6;

function hhmm(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
}

export function renderSessionTrail(trail: SessionTrail, opts: { filtered?: boolean } = {}): string {
  const notes: string[] = [];
  for (const g of trail.gaps) {
    notes.push(`<li class="st-note st-note-gap"><span class="st-glyph" aria-hidden="true">┆┆</span> idle ${escapeHtml(idleText(g.ms))} · ${escapeHtml(hhmm(g.from))} → ${escapeHtml(hhmm(g.to))} <span class="muted">(collapsed)</span></li>`);
  }
  for (const r of trail.rebuilds) {
    // Why the cache was gone is read from the pause before the call, so it's inferred.
    const why = inferred(escapeHtml(r.text), 'The cause is inferred from the pause before this call and the size of the prompt it rewrote.');
    notes.push(`<li class="st-note st-note-rebuild"><span class="st-glyph" aria-hidden="true">↻</span> ${escapeHtml(hhmm(r.at))} · ${escapeHtml(r.thread)} · ${why}</li>`);
  }
  const shown = notes.slice(0, NOTES_SHOWN).join('');
  const rest = notes.length > NOTES_SHOWN
    ? `<li class="st-note-more"><details><summary>${notes.length - NOTES_SHOWN} more</summary><ul class="st-notes">${notes.slice(NOTES_SHOWN).join('')}</ul></details></li>`
    : '';

  const unit = trail.mode === 'minute' ? `cost per minute (${trail.calls.toLocaleString('en-US')} calls, summed by minute)` : 'cost per call';
  // A receipt opened from a feature lists only its calls; the trail is the whole session.
  const whole = opts.filtered ? ' · all of this session' : '';
  // The page script reads only what it draws; titles and paths stay out.
  const payload: SessionTrailPayload = {
    mode: trail.mode,
    start: trail.start,
    tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
    knots: trail.knots,
    gaps: trail.gaps.map((g) => ({ at: g.at, width: g.width, ms: g.ms, from: g.from, to: g.to, label: idleText(g.ms) })),
    points: trail.points.map((p) => [p.t, p.c, round4(p.main), round4(p.agents), p.calls]),
    rebuilds: trail.rebuilds.map((r) => ({ t: r.t, c: r.c, text: r.text, thread: r.thread })),
    agents: trail.agents.map((a) => ({ ...a, usd: round4(a.usd) })),
    workflows: trail.workflows.map((w) => ({ ...w, usd: round4(w.usd) })),
    commits: trail.commits.map((c) => ({ t: c.t, c: c.c, sha: c.sha.slice(0, 7), subject: c.subject ?? '' })),
    prs: trail.prs.map((p) => ({ t: p.t, c: p.c, number: p.number, title: p.title ?? '', url: p.url })),
  };
  const open = trail.openPrs.length
    ? `<div class="st-open muted">Not merged yet: ${trail.openPrs.map((p) => (p.url ? `<a href="${escapeHtml(p.url)}">#${p.number}</a>` : `#${p.number}`)).join(', ')}</div>`
    : '';

  return `<div class="card st-card">
    <div class="st-head">
      <div class="label">Trail <span class="muted">· ${escapeHtml(unit)}${whole} · <span data-trail-scale>idle over 2 h collapsed</span></span></div>
      <button type="button" class="st-toggle" data-trail-toggle aria-pressed="false">Wall clock</button>
    </div>
    <div class="st-legend" aria-hidden="true">
      <span><i class="st-sw st-sw-main"></i>main thread</span>
      ${trail.points.some((p) => p.agents > 0) ? '<span><i class="st-sw st-sw-agents"></i>subagents</span>' : ''}
      ${trail.rebuilds.length ? '<span><b class="st-glyph">↻</b>cache rebuild</span>' : ''}
      ${trail.gaps.length ? '<span><b class="st-glyph">┆┆</b>idle gap</span>' : ''}
    </div>
    <div id="session-trail" class="st-chart"></div>
    <div id="session-trail-lanes" class="st-lanes"></div>
    <div id="session-trail-tip" class="st-tip" hidden></div>
    <script type="application/json" id="session-trail-data">${jsonForScriptTag(payload)}</script>
    ${open}
    ${notes.length ? `<ul class="st-notes">${shown}${rest}</ul>` : ''}
  </div>`;
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}
