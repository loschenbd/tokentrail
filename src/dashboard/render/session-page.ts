import { PRICE_BASIS_TEXT } from '../../lib/attribution.js';
import { PROMPT_MAX } from '../../services/jsonl-reader.js';
import type { SessionReceiptVM } from '../data/receipt.js';
import type { SessionPageVM, SessionTrack, SessionTurn } from '../data/session-page.js';
import { idleText } from '../data/session-trail.js';
import type { TokenKind } from '../data/token-kinds.js';
import { html, raw, type SafeHtml } from '../ui/html.js';
import { columns, figures as figureStrip, folder, masthead as entityMasthead, track, type FolderTab, type Step } from './entity.js';
import { notRecorded } from './honest.js';
import { receiptQuery, renderAttribution, renderCalls, renderSlices, sessionCallsNotes, shortTitle, tokens, usd } from './receipt.js';
import { renderRailFindings } from './today-rail.js';
import { renderTurnChart } from './turn-chart.js';

// One session, on the entity template (render/entity.ts): its title and
// first prompt, what it led to, its figures, how its cost built up turn by
// turn, then folder tabs (its turns, its calls with their trail, how it was
// attributed) beside a rail that says where the cost went, what it counted
// toward and what's worth a look.

export const SESSION_TABS = ['turns', 'calls', 'attribution'] as const;
export type SessionTab = (typeof SESSION_TABS)[number];

/** Turns shown before the rest fold into one line. */
export const TURN_ROWS = 10;
/** The first prompt shown in the deck before "Show the full prompt". */
export const DECK_CHARS = 240;
/** A title made from the prompt, when Claude Code gave none. */
export const TITLE_CHARS = 90;

export type SessionPageView = {
  page: SessionPageVM;
  /** The receipt under the page's filter: the Calls and Attribution sheets. */
  receipt: SessionReceiptVM;
  tab: SessionTab;
  /** Turns by cost (the default) or in the order they came. */
  order: 'cost' | 'time';
  /** Every turn, not just the first TURN_ROWS. */
  all: boolean;
  /** The calls' trail (render/session-trail.ts), drawn in the Calls sheet; '' on the others. */
  trail: string;
};

/** The sheet a page opens on: the calls when they're filtered or no turns are on record. */
export function defaultSessionTab(page: SessionPageVM, filtered: boolean): SessionTab {
  return filtered || page.turns === null ? 'calls' : 'turns';
}

/** Parse ?tab=; anything else, or Turns with none on record, is the default. */
export function sessionTab(v: unknown, page: SessionPageVM, filtered: boolean): SessionTab {
  const asked = typeof v === 'string' && (SESSION_TABS as readonly string[]).includes(v) ? (v as SessionTab) : null;
  if (asked && !(asked === 'turns' && page.turns === null)) return asked;
  return defaultSessionTab(page, filtered);
}

/** The page's heading: Claude Code's title, else the prompt cut short. */
export function sessionTitle(page: SessionPageVM): string | null {
  if (page.head.aiTitle) return page.head.aiTitle;
  return page.head.prompt ? shortTitle(page.head.prompt, TITLE_CHARS) : null;
}

export function renderSessionPage(v: SessionPageView): string {
  const here = `/session/${encodeURIComponent(v.page.sessionId)}`;
  return html`<div class="ent-page">
  ${masthead(v.page)}
  ${figures(v.page)}
  ${raw(renderTurnChart(v.page, {
    callsHref: tabHref(v, 'calls'),
    tableHref: tabHref(v, 'turns', { order: 'time', all: '1' }),
    filtered: Boolean(v.receipt.filter),
  }))}
  ${columns(
    [folder('Session detail', tabs(v), tabNote(v), sheet(v))],
    [kinds(v.page), counted(v.page), v.page.findings.items.length > 0 ? raw(renderRailFindings(v.page.findings, { here })) : null]
  )}
</div>`.value;
}

// --- Masthead and track ------------------------------------------------------

function masthead(p: SessionPageVM): SafeHtml {
  const title = sessionTitle(p);
  const prompt = p.head.prompt;
  const h1 = title
    ? html`${title}`
    : raw(p.copilot ? notRecorded('Copilot sessions come in without a title.', 'Copilot session') : notRecorded('Claude Code wrote no title for this session, and no prompt of it is on record.', 'Untitled session'));
  const who = p.copilot ? 'Copilot session' : 'Session';
  const where = p.head.projectName ? ` in ${p.head.projectName}` : '';
  const basis = p.copilot ? 'estimated from the recorded cost' : 'estimated at list prices';
  return entityMasthead({
    meta: html`${who}${where}, ${span(p.head.firstAt, p.head.lastAt)} <span class="est">${basis}</span>`,
    title: h1,
    deck: deck(prompt, Boolean(p.head.aiTitle)),
    track: p.track ? track(trackSteps(p.track)) : null,
  });
}

/** The first prompt under the title: in full behind a disclosure when it's
 *  long, and not at all when the title already is the whole of it. */
function deck(prompt: string | null, titled: boolean): SafeHtml | null {
  if (!prompt) return null;
  const kept = prompt.length >= PROMPT_MAX ? html` <span class="muted">(its first ${PROMPT_MAX.toLocaleString('en-US')} characters)</span>` : null;
  if (!titled) {
    // The heading is the prompt, cut at TITLE_CHARS.
    if (prompt.length <= TITLE_CHARS) return null;
    return html`<details class="sp-prompt"><summary>Show the full prompt</summary><p>${prompt}${kept}</p></details>`;
  }
  if (prompt.length <= DECK_CHARS) return html`<p class="deck sp-deck">“${prompt}”</p>`;
  return html`<p class="deck sp-deck">“${clip(prompt, DECK_CHARS)}”</p>
    <details class="sp-prompt"><summary>Show the full prompt</summary><p>${prompt}${kept}</p></details>`;
}

/** "Thursday 11 December, 09:12–13:47", or both days when it ran past midnight. */
function span(firstAt: string, lastAt: string): string {
  const a = new Date(firstAt);
  const b = new Date(lastAt);
  const dayOf = (d: Date) => d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' });
  if (dayOf(a) === dayOf(b)) return `${dayOf(a)}, ${hhmm(a)}–${hhmm(b)}`;
  return `${dayOf(a)}, ${hhmm(a)} to ${dayOf(b)}, ${hhmm(b)}`;
}

function hhmm(d: Date): string {
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** Branch → commits → PR → merged, each step done, under way, or not yet. */
export function trackSteps(t: SessionTrack): Step[] {
  const steps: Step[] = [];
  if (t.branch) steps.push({ state: 'done', text: html`Branch<small>${t.branch}</small>` });
  else if (t.mainline) steps.push({ state: 'done', text: html`Main line<small>${t.mainline}</small>` });
  else steps.push({ state: 'todo', text: html`No branch` });
  steps.push(t.commits > 0
    ? { state: 'done', text: html`${t.commits.toLocaleString('en-US')} ${t.commits === 1 ? 'commit' : 'commits'}` }
    : { state: 'todo', text: html`No commits` });
  // On a main line the commits are the end of it: there's no PR to wait for.
  if (!t.branch && t.mainline && t.prs.length === 0) return steps;
  const pr = t.prs.find((p) => p.state === 'merged') ?? t.prs.find((p) => p.state === 'open') ?? t.prs[0];
  if (!pr) steps.push({ state: 'todo', text: html`No PR yet` });
  else if (pr.state === 'merged') steps.push({ state: 'done', text: html`PR #${pr.number}` });
  else if (pr.state === 'open') steps.push({ state: 'now', text: html`PR #${pr.number}<small>open</small>` });
  else steps.push({ state: 'done', text: html`PR #${pr.number}<small>closed unmerged</small>` });
  const merged = pr?.state === 'merged' || t.mergedInGit;
  steps.push(merged ? { state: 'done', text: html`Merged${pr?.state === 'merged' ? null : html`<small>in git</small>`}` } : { state: 'todo', text: html`Not merged` });
  return steps;
}

// --- Figures ------------------------------------------------------------------

const ORDINAL = ['', 'the', '2nd', '3rd', '4th', '5th'];

function figures(p: SessionPageVM): SafeHtml {
  const f = p.figures;
  const rank = f.rank ? `${ORDINAL[f.rank.place] ?? `${f.rank.place}th`} most expensive ${f.rank.when}` : `over ${f.calls.toLocaleString('en-US')} ${f.calls === 1 ? 'call' : 'calls'}`;
  const pauses = f.pauses === 0 ? 'no pause over 5 min' : `${f.pauses} ${f.pauses === 1 ? 'pause' : 'pauses'} over 5 min`;
  const runs = f.agentRuns === 0 ? 'no subagents' : `plus ${f.agentRuns} subagent ${f.agentRuns === 1 ? 'run' : 'runs'}`;
  const turns = f.turns === null
    ? { k: 'Calls', v: f.calls.toLocaleString('en-US'), note: `${f.agentRuns === 0 ? 'no subagents' : `${f.agentRuns} subagent ${f.agentRuns === 1 ? 'run' : 'runs'}`}; prompts not on record` }
    : { k: 'Turns', v: f.turns.toLocaleString('en-US'), note: runs };
  const rebuilt = f.lapsed > 0
    ? html`<span class="up">${usd(f.lapsedUsd)}</span> rewriting a lapsed cache`
    : f.rebuilds > 0
      ? html`none after a pause`
      : html`the cache held throughout`;
  return figureStrip('Session figures', [
    { k: 'Cost', v: usd(f.usd), note: rank },
    { k: 'Active', v: duration(f.activeMs), note: `of ${duration(f.spanMs)}; ${pauses}` },
    turns,
    { k: 'Cache hit', v: f.cacheHit === null ? '—' : html`${Math.round(f.cacheHit * 100)}<small>%</small>`, note: 'of input tokens read from cache' },
    { k: 'Rebuilds', v: f.rebuilds.toLocaleString('en-US'), note: rebuilt },
  ]);
}

/** "3h 28m", "42m", "<1m". */
export function duration(ms: number): string {
  const m = Math.round(ms / 60_000);
  if (m < 1) return '<1m';
  const h = Math.floor(m / 60);
  if (h === 0) return `${m}m`;
  return m % 60 === 0 ? `${h}h` : `${h}h ${m % 60}m`;
}

// --- Folder tabs and sheets -------------------------------------------------

function tabHref(v: SessionPageView, tab: SessionTab, extra: Record<string, string> = {}): string {
  return `${receiptQuery(v.receipt.filter?.query ?? {}, { tab, ...extra })}#detail`;
}

function tabs(v: SessionPageView): FolderTab[] {
  const r = v.receipt;
  const turns = v.page.turns ? v.page.turns.filter((t) => t.n > 0).length : null;
  const items: Array<[SessionTab, string, number | null]> = [
    ...(turns !== null ? [['turns', 'Turns', turns] as [SessionTab, string, number]] : []),
    ['calls', 'Calls', r.filter ? r.shownCalls : r.sessionCalls],
    ['attribution', 'Attribution', null],
  ];
  return items.map(([t, text, n]) => ({ href: tabHref(v, t), text, n, current: t === v.tab }));
}

function tabNote(v: SessionPageView): SafeHtml | null {
  if (v.tab === 'turns') {
    return v.order === 'cost'
      ? html`Most expensive first · <a href="${tabHref(v, 'turns', { order: 'time', ...(v.all ? { all: '1' } : {}) })}">in order</a>`
      : html`In order · <a href="${tabHref(v, 'turns', v.all ? { all: '1' } : {})}">most expensive first</a>`;
  }
  if (v.tab === 'calls') return html`Oldest first · open one for its rate and transcript`;
  return null;
}

function sheet(v: SessionPageView): SafeHtml {
  switch (v.tab) {
    case 'turns':
      return turnsSheet(v);
    case 'calls':
      return html`${raw(v.trail)}${raw(sessionCallsNotes(v.receipt))}${raw(renderCalls(v.receipt))}`;
    case 'attribution': {
      const parts = renderAttribution(v.receipt) + renderSlices(v.receipt);
      return parts ? raw(parts) : html`<p class="muted">None of this session's calls are attributed yet.</p>`;
    }
  }
}

/** Turns by cost, or in order; the costliest TURN_ROWS unless all are asked for. */
export function orderTurns(turns: readonly SessionTurn[], order: 'cost' | 'time'): SessionTurn[] {
  return [...turns].sort((a, b) => (order === 'cost' ? b.usd - a.usd || a.n - b.n : a.n - b.n));
}

function turnsSheet(v: SessionPageView): SafeHtml {
  const all = orderTurns(v.page.turns ?? [], v.order);
  const shown = v.all ? all : all.slice(0, TURN_ROWS);
  const rest = all.slice(shown.length);
  const rows = shown.map((t) => turnRows(v, t));
  const keep: Record<string, string> = v.order === 'time' ? { order: 'time' } : {};
  const fold = rest.length > 0
    ? html`<div class="b-fold"><span>${rest.length} more ${rest.length === 1 ? 'turn' : 'turns'}, ${usd(rest.reduce((a, t) => a + t.usd, 0))}</span><a href="${tabHref(v, 'turns', { ...keep, all: '1' })}">Show all ${all.length}</a></div>`
    : v.all && all.length > TURN_ROWS
      ? html`<div class="b-fold"><span>All ${all.length} turns</span><a href="${tabHref(v, 'turns', keep)}">Show the first ${TURN_ROWS}</a></div>`
      : null;
  return html`<table class="b-ledger sp-turns">
    <caption class="sr-only">${v.order === 'cost' ? "This session's turns, most expensive first" : "This session's turns, in order"}</caption>
    <thead><tr><th scope="col" class="sp-tn">Turn</th><th scope="col">What you asked</th><th scope="col" class="r b-wide">Tokens in → out</th><th scope="col" class="b-wide">Cache</th><th scope="col" class="r">Cost</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>${fold}<p class="b-note">A turn is a prompt and every call after it, up to the next, its subagents' included. A cost opens the turn's calls.</p>`;
}

function turnRows(v: SessionPageView, t: SessionTurn): SafeHtml {
  const ask = t.n === 0
    ? html`<span class="muted">Before the first prompt on record</span>`
    : t.prompt
      ? html`<b>${clip(t.prompt, 140)}</b>`
      : html`<span class="muted">An image, with no text</span>`;
  const sub: SafeHtml[] = [];
  if (t.lapsedGapMs !== null) sub.push(html`<span class="pill sp-rebuilt">cache rebuilt</span> ${idleText(t.lapsedGapMs)} idle before it`);
  else if (t.rebuilds > 0) sub.push(html`<span class="pill sp-rebuilt">cache rebuilt</span>`);
  sub.push(html`${t.calls.toLocaleString('en-US')} ${t.calls === 1 ? 'call' : 'calls'}`);
  const href = `/session/${encodeURIComponent(v.page.sessionId)}${tabHref(v, 'calls', { turn: String(t.n) })}`;
  const row = html`<tr id="${`turn-${t.n}`}">
      <td class="sp-tn">${t.n === 0 ? '—' : t.n}</td>
      <td class="sp-ask">${ask}<span class="b-sub">${sub.map((s, i) => html`${i > 0 ? ' · ' : ''}${s}`)}</span></td>
      <td class="r b-wide">${tokens(t.tokensIn)} → ${tokens(t.tokensOut)}</td>
      <td class="b-wide">${hit(t.cacheHit)}</td>
      <td class="r"><a href="${href}">${usd(t.usd)}</a></td>
    </tr>`;
  const agents = t.agents.map(
    (a) => html`<tr class="sp-agent">
      <td class="sp-tn"></td>
      <td>↳ ${a.label}${a.brief ? html`, “${clip(a.brief, 80)}”` : null}: ${a.calls.toLocaleString('en-US')} ${a.calls === 1 ? 'call' : 'calls'}</td>
      <td class="b-wide"></td><td class="b-wide"></td>
      <td class="r">${usd(a.usd)}</td>
    </tr>`
  );
  return html`${row}${agents}`;
}

function hit(h: number | null): SafeHtml {
  if (h === null) return html`<span class="muted">—</span>`;
  const p = Math.round(h * 100);
  return html`<span class="sp-hit" style="${`--h:${p}%`}"><i aria-hidden="true"></i>${p}%</span>`;
}

// --- Rail ---------------------------------------------------------------------

const KIND_NAME: Record<TokenKind, string> = {
  cacheRead: 'Cache reads',
  cacheWrite: 'Cache writes',
  output: 'Output',
  input: 'Fresh input',
  webSearch: 'Web searches',
};

function kindNote(p: SessionPageVM, kind: TokenKind, n: number): string {
  switch (kind) {
    case 'cacheRead':
      return `${tokens(n)} tokens read back from the cache`;
    case 'cacheWrite':
      return p.figures.lapsedUsd > 0 ? `${usd(p.figures.lapsedUsd)} of it rewrote a cache that had lapsed` : `${tokens(n)} tokens written to the cache`;
    case 'output':
      return `${tokens(n)} tokens written by the model`;
    case 'input':
      return `${tokens(n)} tokens sent without the cache`;
    case 'webSearch':
      return `${n.toLocaleString('en-US')} ${n === 1 ? 'search' : 'searches'}`;
  }
}

function kinds(p: SessionPageVM): SafeHtml {
  const rows = p.kinds.rows.filter((k) => k.usd > 0 || k.tokens > 0);
  const split = rows.reduce((a, k) => a + k.usd, 0);
  const sentence = rows.filter((k) => k.usd > 0).map((k) => `${KIND_NAME[k.kind]} ${usd(k.usd)}`).join(', ');
  const bar = split > 0
    ? html`<div class="sp-kbar" role="img" aria-label="${`Where the cost went: ${sentence}.`}">${rows.filter((k) => k.usd > 0).map(
        (k) => html`<i data-kind="${k.kind}" style="${`--g:${(k.usd / split).toFixed(4)}`}"></i>`
      )}</div>`
    : null;
  const unsplit = p.kinds.unsplitUsd > 0
    ? html`<p class="b-note">${usd(p.kinds.unsplitUsd)} came from models the rate card doesn't price, so it isn't split by kind.</p>`
    : null;
  return html`<section class="card" aria-labelledby="kinds-h">
  <div class="rail-h"><h2 class="label" id="kinds-h">Where it went</h2><span class="rail-aside">${usd(p.kinds.totalUsd)}</span></div>
  ${bar}
  <ul class="sp-klist">${rows.map(
    (k) => html`<li data-kind="${k.kind}"><i class="sp-sw" aria-hidden="true"></i><span>${KIND_NAME[k.kind]}</span><b>${usd(k.usd)}</b><span class="b-sub">${kindNote(p, k.kind, k.tokens)}</span></li>`
  )}</ul>
  ${unsplit}
</section>`;
}

function counted(p: SessionPageVM): SafeHtml | null {
  const c = p.counted;
  if (!c) return null;
  const feature = c.featureKey.startsWith('__') ? html`${c.featureName}` : html`<a href="${`/feature/${encodeURIComponent(c.featureKey)}`}">${c.featureName}</a>`;
  const others = c.others.length > 0
    ? html`<p class="b-note">${c.others.reduce((a, o) => a + o.calls, 0).toLocaleString('en-US')} of its calls counted toward ${c.others.length === 1 ? 'another feature' : 'other features'}: ${c.others.slice(0, 3).map(
        (o, i) => html`${i > 0 ? ', ' : ''}${o.featureKey.startsWith('__') ? html`${o.featureName}` : html`<a href="${`/feature/${encodeURIComponent(o.featureKey)}`}">${o.featureName}</a>`} (${usd(o.usd)})`
      )}${c.others.length > 3 ? ` and ${c.others.length - 3} more` : ''}. The Attribution tab has each.</p>`
    : null;
  return html`<section class="card" aria-labelledby="counted-h">
  <div class="rail-h"><h2 class="label" id="counted-h">Counted toward</h2><span class="${c.inferred ? 'pill idle' : 'pill'}">${c.inferred ? 'inferred' : 'certain'}</span></div>
  <dl class="sp-dl">
    <dt>Feature</dt><dd>${feature}${p.head.projectName && p.head.projectName !== c.featureName ? ` in ${p.head.projectName}` : ''}</dd>
    <dt>Method</dt><dd>${c.how}</dd>
    <dt>Coverage</dt><dd>${c.calls.toLocaleString('en-US')} of ${c.totalCalls.toLocaleString('en-US')} calls</dd>
    <dt>Price</dt><dd>${PRICE_BASIS_TEXT[c.basis]}</dd>
  </dl>
  ${others}
</section>`;
}

function clip(s: string, max: number): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}
