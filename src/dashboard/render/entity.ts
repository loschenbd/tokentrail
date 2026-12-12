import { money } from '../ui/day-trail-svg.js';
import { html, raw, type SafeHtml } from '../ui/html.js';

// The template a session, a feature and a project share: a masthead (what it
// is, and a track of what it led to beside it), a strip of figures, then
// folder tabs over one sheet beside a rail. The tabs are links
// (?tab=…#detail), so a page works without script and a sheet can be
// bookmarked; only the open sheet is drawn.

export type Step = { state: 'done' | 'now' | 'todo'; text: SafeHtml };

export function masthead(o: { meta: SafeHtml; title: SafeHtml; deck?: SafeHtml | null; track?: SafeHtml | null }): SafeHtml {
  return html`<div class="mast ent-mast">
  <div class="ent-mast-text">
    <p class="meta">${o.meta}</p>
    <h1>${o.title}</h1>
    ${o.deck ?? null}
  </div>
  ${o.track ?? null}
</div>`;
}

/**
 * A branch name under a track step. A step is narrow on a phone, and a step
 * breaks a word anywhere it must; this lets the name wrap after each "/"
 * first (feat/ · saved-searches), so a word is cut only when no part fits.
 */
export function branchName(branch: string): SafeHtml {
  return html`${branch.split('/').map((part, i) => html`${i > 0 ? raw('/<wbr>') : null}${part}`)}`;
}

/** Steps left to right, each done, under way, or not yet; each says so in words too. */
export function track(steps: readonly Step[], label = 'What it led to'): SafeHtml | null {
  if (steps.length === 0) return null;
  return html`<ol class="track" aria-label="${label}">${steps.map(
    (s) => html`<li class="${`step ${s.state}`}"><span class="sr-only">${s.state === 'done' ? 'Done: ' : s.state === 'now' ? 'Under way: ' : 'Not yet: '}</span>${s.text}</li>`
  )}</ol>`;
}

export type Fig = { k: string; v: SafeHtml | string; note?: SafeHtml | string | null };

export function figures(label: string, figs: readonly Fig[]): SafeHtml {
  return html`<section class="figs ent-figs" style="${`--n:${figs.length}`}" aria-label="${label}">${figs.map(
    (f) => html`<div class="fig"><span class="k">${f.k}</span><b>${f.v}</b>${f.note ? html`<em>${f.note}</em>` : null}</div>`
  )}</section>`;
}

export type FolderTab = { href: string; text: string; n?: number | null; current: boolean };

/** The tab strip and its open sheet, landing on #detail. */
export function folder(label: string, tabs: readonly FolderTab[], note: SafeHtml | null, sheet: SafeHtml): SafeHtml {
  const strip = tabs.map(
    (t) => html`<a class="ftab" href="${t.href}"${t.current ? html` aria-current="page"` : null}>${t.text}${t.n !== undefined && t.n !== null ? html` <span class="n">${t.n.toLocaleString('en-US')}</span>` : null}</a>`
  );
  return html`<section class="ent-folder" id="detail" aria-label="${label}">
  <nav class="ftabs" aria-label="${`${label}: views`}"><div class="ftabs-strip">${strip}</div>${note ? html`<span class="ftabs-note">${note}</span>` : null}</nav>
  <div class="fsheet">${sheet}</div>
</section>`;
}

/** Main column and rail; on a phone they run as one column, the main first. */
export function columns(main: readonly (SafeHtml | null)[], rail: readonly (SafeHtml | null)[]): SafeHtml {
  return html`<div class="layout">
  <div class="main-col">${main}</div>
  <div class="side-col">${rail}</div>
</div>`;
}

/** ?tab= when it names one of these, else the fallback. */
export function pickTab<T extends string>(v: unknown, tabs: readonly T[], fallback: T): T {
  return typeof v === 'string' && (tabs as readonly string[]).includes(v) ? (v as T) : fallback;
}

// --- Change on the period before ----------------------------------------------

/** Below this, a period before is too small for a percentage to mean much. */
export const DELTA_FLOOR_USD = 20;
/** …or when it spent on fewer days than this. */
export const DELTA_FLOOR_DAYS = 3;

/**
 * How a period compares with the one before, without a loud percentage off a
 * tiny base: "up 42% on the 30 days before", or, when that period spent under
 * DELTA_FLOOR_USD or on fewer than DELTA_FLOOR_DAYS days, the two figures
 * ("$12 the 30 days before"), or "new this period" when it spent nothing.
 * `before` names the period: "the 30 days before", "last week".
 */
export function delta(now: number, prior: number, priorDays: number, before: string): SafeHtml | null {
  if (prior <= 0) return now > 0 ? html`new this period` : null;
  if (prior < DELTA_FLOOR_USD || priorDays < DELTA_FLOOR_DAYS) return html`${money(prior)} ${before}`;
  const pct = Math.round(((now - prior) / prior) * 100);
  if (pct === 0) return html`about the same as ${before}`;
  return html`<span class="${pct > 0 ? 'up' : 'down'}">${pct > 0 ? 'up' : 'down'} ${Math.abs(pct).toLocaleString('en-US')}%</span> on ${before} (${money(prior)})`;
}
