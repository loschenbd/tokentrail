import { SPEND_OUTCOME_TEXT, SPEND_OUTCOMES, type SpendOutcome } from '../../lib/attribution.js';
import type { Unknown } from '../data/shipped-state.js';
import {
  BUILT_TABS,
  type BuiltFeature,
  type BuiltTab,
  type OutcomeSlice,
  type TokenKind,
  type WhatItBuilt,
} from '../data/what-it-built.js';
import { colorForProject } from '../lib/feature-colors.js';
import { money } from '../ui/day-trail-svg.js';
import { tipAttr, type ChartTip } from '../ui/chart-tip.js';
import { html, raw, type SafeHtml } from '../ui/html.js';
import { inferred, notFetched } from './honest.js';
import { prReceiptHref, receiptLink, tokens, usd } from './receipt.js';

// Today's "What it built": one bar that places every dollar of the day in an
// outcome (shipped, in flight, exploring, main & unplaced), then folder tabs
// that cut the same dollars by feature, project, model and token kind. The
// tabs are links (?by=…#built), so the page works without script and a cut
// can be bookmarked; every sheet is drawn, so with script a tab switches
// with no request.

export type BuiltView = {
  built: WhatItBuilt;
  by: BuiltTab;
  /** Project hues from the 30-day ranking, so a project keeps its colour. */
  colors: Readonly<Record<string, string>>;
  /** Whether GitHub was asked about PRs; null when it was. */
  prs: Unknown | null;
};

/** The period a sheet covers, in its captions, column heads and receipt links.
 *  Today's sheets cover the day; Spend's cover its window. */
export type SheetPeriod = {
  /** "Today's", "The window's" */
  possessive: string;
  /** "today", "the window" */
  noun: string;
  /** The receipt pages' query for the same period ("days=1"), or null when a receipt wouldn't show the same figure. */
  receipt: string | null;
  /** Rows shown before the rest fold into one line. */
  rows?: number;
};
export const TODAY_PERIOD: SheetPeriod = { possessive: "Today's", noun: 'today', receipt: 'days=1' };

/** Rows shown before the rest fold into one line. */
export const BUILT_ROWS = 6;
/** Under this share of the day a slice's label leaves the row under the bar
 *  for the line below it: there's no room to say it in place. */
export const LABEL_MIN_SHARE = 0.16;

const TAB_TEXT: Record<BuiltTab, string> = {
  features: 'Features',
  projects: 'Projects',
  models: 'Models',
  kinds: 'Token kinds',
};

const KIND_TEXT: Record<TokenKind, { name: string; how: string }> = {
  cacheRead: { name: 'Cache reads', how: 'Context read back from the prompt cache, at a fraction of the input price.' },
  cacheWrite: { name: 'Cache writes', how: 'Context written to the prompt cache, for 5 minutes or an hour.' },
  output: { name: 'Output', how: 'What the model wrote: replies, code and tool calls.' },
  input: { name: 'Fresh input', how: 'New context sent without the cache.' },
  webSearch: { name: 'Web searches', how: 'Searches the model ran, priced per request.' },
};

/** Parse ?by=; anything else is the first tab. */
export function builtTab(v: unknown): BuiltTab {
  return typeof v === 'string' && (BUILT_TABS as readonly string[]).includes(v) ? (v as BuiltTab) : 'features';
}

export function renderWhatItBuilt(v: BuiltView): string {
  const b = v.built;
  if (b.totalUsd <= 0) {
    return html`<section class="card built" id="built" aria-labelledby="built-h">
  <div class="built-head"><h2 class="label" id="built-h">What it built</h2></div>
  <p class="muted">Nothing spent yet today, so nothing to place.</p>
</section>`.value;
  }
  return html`<section class="built" id="built" aria-labelledby="built-h">
  <div class="card built-top">
    <div class="built-head"><h2 class="label" id="built-h">What it built</h2><span class="built-aside">${money(b.totalUsd)} today, every dollar placed</span></div>
    ${renderFlow(b, v.prs)}
  </div>
  ${renderTabs(b, v.by)}
  ${sheetSet(BUILT_TABS, v.by, (t) => renderSheet(v, t))}
</section>`.value;
}

/**
 * Every sheet of a set of folder tabs, with only the chosen one shown. The
 * tabs stay links (?by=…), so without script each one loads its page; with
 * it, the router shows the sheet on the spot, with no request
 * (client/router.ts). Sheets carry no ids, so drawing them all is safe.
 */
export function sheetSet<T extends string>(tabs: readonly T[], on: T, draw: (t: T) => SafeHtml): SafeHtml {
  return html`${tabs.map((t) => html`<div class="fsheet" data-sheet-for="${t}"${raw(t === on ? '' : ' hidden')}>${draw(t)}</div>`)}`;
}

/** What the router needs on a tab strip to keep the shown tab in the page's other links. */
export function sheetStripAttrs(param: string, fallback: string): SafeHtml {
  return raw(` data-sheet-param="${param}" data-sheet-default="${fallback}"`);
}

// --- The outcome bar --------------------------------------------------------

/** A segment's tip: its dollars and share, what it counts, what the outcome means. */
function flowTip(s: OutcomeSlice, ofWhole: number, prs: Unknown | null): ChartTip {
  const t = SPEND_OUTCOME_TEXT[s.outcome];
  const rows: NonNullable<ChartTip['rows']> = [[money(s.usd), `${shareText(ofWhole)} of today`]];
  const n = s.count;
  if (s.outcome === 'shipped') {
    if (n > 0) rows.push([String(n), n === 1 ? 'PR merged' : 'PRs merged']);
    if (s.gitMerges > 0) rows.push([String(s.gitMerges), s.gitMerges === 1 ? 'branch merged in git' : 'branches merged in git']);
  } else if (s.outcome === 'in-flight') {
    rows.push([String(n), n === 1 ? 'branch, no merge on record' : 'branches, no merge on record']);
  }
  // Its first sentence: the "not all checked" pill by the label has the how-to.
  const unsure = s.outcome === 'in-flight' && prs ? ` Not all checked: ${prs.reason.replace(/(?<=\.)\s.*$/s, '')}` : '';
  return { h: t.label, rows, note: `${t.how}${unsure}` };
}

function renderFlow(b: WhatItBuilt, prs: Unknown | null): SafeHtml {
  const slices = b.flow.filter((s) => s.usd > 0);
  const share = (s: OutcomeSlice) => s.usd / b.totalUsd;
  const sentence = slices.map((s) => `${SPEND_OUTCOME_TEXT[s.outcome].label} ${money(s.usd)}`).join(', ');
  // One chart: each segment is a mark, and its tip names it, so a slice too
  // thin to label in place still says itself on hover, a tap or a key.
  const segs = slices.map(
    (s) => html`<i class="flow-seg" data-outcome="${s.outcome}" style="--g:${grow(share(s))}"${raw(tipAttr(flowTip(s, share(s), prs)))}></i>`
  );
  const labels = slices.map((s) => {
    const small = share(s) < LABEL_MIN_SHARE;
    return html`<div class="flow-label${small ? ' is-small' : ''}" style="--g:${grow(share(s))}">${flowLabel(s, prs)}</div>`;
  });
  const smalls = slices.filter((s) => share(s) < LABEL_MIN_SHARE);
  const more = smalls.length
    ? html`<p class="flow-more">${smalls.map((s, i) => html`${i > 0 ? ' · ' : ''}<span class="flow-key" data-outcome="${s.outcome}" aria-hidden="true"></span>${SPEND_OUTCOME_TEXT[s.outcome].label} <b>${money(s.usd)}</b>`)}</p>`
    : null;
  return html`<div class="flow ct-inset" data-chart role="group" aria-label="${`Today's spend by outcome: ${sentence}.`}">${segs}</div>
    <div class="flow-labels">${labels}</div>
    ${more}`;
}

function flowLabel(s: OutcomeSlice, prs: Unknown | null): SafeHtml {
  const t = SPEND_OUTCOME_TEXT[s.outcome];
  // The name says what the outcome means on hover, focus or a tap.
  const name = html`<span class="hv flow-def" tabindex="0" data-why="${t.how}">${t.label}<span class="sr-only">: ${t.how}</span></span>`;
  return html`<b>${money(s.usd)}</b><span class="flow-name"><span class="flow-key" data-outcome="${s.outcome}" aria-hidden="true"></span>${name}</span><span class="flow-detail">${flowDetail(s, prs)}</span>`;
}

function flowDetail(s: OutcomeSlice, prs: Unknown | null): SafeHtml {
  const n = s.count;
  switch (s.outcome) {
    case 'shipped': {
      const parts = [
        n > 0 ? `${n} ${n === 1 ? 'PR' : 'PRs'} merged` : '',
        s.gitMerges > 0 ? `${s.gitMerges} ${s.gitMerges === 1 ? 'branch' : 'branches'} merged in git` : '',
      ].filter(Boolean);
      return html`${parts.join(', ')}`;
    }
    case 'in-flight': {
      // Until today's sessions are looked up, a merge may not be on record yet.
      const branches = n === 1 ? '1 branch' : `${n} branches`;
      return prs
        ? html`${branches}, no merge on record ${raw(notFetched(prs.reason, 'not all checked'))}`
        : html`${branches}, no merge on record`;
    }
    case 'exploring':
      return html`no branch of its own`;
    case 'main':
      return html`no topic or branch`;
  }
}

// --- Folder tabs ------------------------------------------------------------

function renderTabs(b: WhatItBuilt, by: BuiltTab): SafeHtml {
  const count: Record<BuiltTab, number | null> = {
    features: b.features.length,
    projects: b.projects.length,
    models: b.models.length,
    kinds: null,
  };
  const tabs = BUILT_TABS.map((t) => {
    const on = t === by;
    const n = count[t];
    return html`<a class="ftab" href="?by=${t}#built" data-sheet="${t}"${on ? raw(' aria-current="page"') : ''}>${TAB_TEXT[t]}${n !== null ? html` <span class="n">${n}</span>` : ''}</a>`;
  });
  return html`<nav class="ftabs" aria-label="Break today's spend down by"${sheetStripAttrs('by', BUILT_TABS[0])}><div class="ftabs-strip">${tabs}</div><span class="ftabs-note">Sorted by cost</span></nav>`;
}

// --- Sheets -----------------------------------------------------------------

function renderSheet(v: BuiltView, by: BuiltTab): SafeHtml {
  switch (by) {
    case 'features':
      return featuresSheet(v);
    case 'projects':
      return projectsSheet(v);
    case 'models':
      return modelsSheet(v.built);
    case 'kinds':
      return kindsSheet(v.built);
  }
}

type SheetInput = Pick<BuiltView, 'built' | 'colors'>;

function colorOf(v: SheetInput, projectKey: string): string {
  return v.colors[projectKey] ?? colorForProject(projectKey);
}

/** A project hue as a dot or a share fill. `swatch` is what the dark-mode
 *  lift (client/palette.ts liftDomBands) looks for. */
function hue(color: string, cls: string, width?: string): SafeHtml {
  return html`<i class="swatch ${cls}" style="${`background:${color}${width ? `;width:${width}` : ''}`}" aria-hidden="true"></i>`;
}

export function featuresSheet(v: SheetInput, p: SheetPeriod = TODAY_PERIOD): SafeHtml {
  const list = v.built.features;
  const top = list[0]?.usd || 1;
  const max = p.rows ?? BUILT_ROWS;
  const rows = list.slice(0, max).map((f) => {
    const color = colorOf(v, f.projectKey);
    const href = `/feature/${encodeURIComponent(f.key)}`;
    const name = f.inferred ? raw(inferred(html`${f.name}`.value, f.inferred.how, { inLink: true })) : html`${f.name}`;
    const ofWhole = f.usd / v.built.totalUsd;
    const tip: ChartTip = {
      h: f.name,
      rows: [[usd(f.usd), `${shareText(ofWhole)} of ${p.noun}`], [String(f.sessions), f.sessions === 1 ? 'session' : 'sessions']],
      note: barNote(f.usd / top, 'feature'),
    };
    return html`<tr>
      <td><div class="b-name">${hue(color, 'b-dot')}<div><a href="${href}">${name}</a><span class="b-sub">${f.projectName} · ${f.branch ?? placeOf(f)}</span><span class="b-pill-phone">${outcomePill(f)}</span></div></div></td>
      <td class="b-desk">${outcomePill(f)}</td>
      <td class="b-wide b-share-cell">${share(hue(color, 'b-fill', pct(f.usd / top)), ofWhole, tip)}</td>
      <td class="r">${p.receipt ? raw(receiptLink(`/receipt/feature/${encodeURIComponent(f.key)}?${p.receipt}`, usd(f.usd))) : usd(f.usd)}</td>
      <td class="r b-wide">${f.sessions}</td>
    </tr>`;
  });
  return html`${sheetChart(`${p.possessive} spend by feature`, html`<table class="b-ledger">
    <caption class="sr-only">${p.possessive} spend by feature, costliest first</caption>
    <thead><tr><th scope="col">Feature</th><th scope="col" class="b-desk">Outcome</th><th scope="col" class="b-wide">Share of ${p.noun}</th><th scope="col" class="r">Cost</th><th scope="col" class="r b-wide">Sessions</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>`)}${fold(list.slice(max).map((f) => ({ name: f.name, usd: f.usd })))}`;
}

/** A sheet is one chart: its share bars are the marks, and the table stays a table inside it. */
function sheetChart(label: string, table: SafeHtml): SafeHtml {
  return html`<div class="b-chart" data-chart role="group" aria-label="${label}">${table}</div>`;
}

/** What a share bar's length says: it's measured against the sheet's costliest row. */
function barNote(rel: number, noun: string): string {
  if (rel >= 1) return `The costliest ${noun}: the other bars are measured against it.`;
  const p = rel * 100;
  return `The bar: ${p < 1 ? '<1' : Math.min(99, Math.round(p))}% of the costliest ${noun}.`;
}

const PLACE_TEXT: Record<BuiltFeature['place'], string> = {
  'main-line': 'main line',
  'outside-git': 'outside git',
  unplaced: 'unplaced',
};

function placeOf(f: BuiltFeature): string {
  if (f.outcome === 'exploring') return 'no branch of its own';
  return PLACE_TEXT[f.place];
}

function outcomePill(f: BuiltFeature): SafeHtml {
  if (f.pr?.state === 'merged') {
    return f.pr.number === null
      ? html`<span class="pill b-pill" data-outcome="shipped" title="Git history shows the branch merged, with no PR">merged in git</span>`
      : html`<a class="pill b-pill" data-outcome="shipped" href="${prReceiptHref(f.pr.repo, f.pr.number)}">merged · #${f.pr.number}</a>`;
  }
  if (f.pr?.state === 'open') return html`<span class="pill b-pill" data-outcome="in-flight">open · PR #${f.pr.number}</span>`;
  const text: Record<SpendOutcome, string> = {
    shipped: 'merged',
    'in-flight': 'open · no PR yet',
    exploring: 'exploring',
    main: PLACE_TEXT[f.place],
  };
  return html`<span class="pill b-pill" data-outcome="${f.outcome}">${text[f.outcome]}</span>`;
}

function projectsSheet(v: BuiltView): SafeHtml {
  const list = v.built.projects;
  const rows = list.slice(0, BUILT_ROWS).map((p) => {
    const color = colorOf(v, p.key);
    // Its segments are marks of the sheet's chart.
    const mini = outcomeMini(p.byOutcome, p.usd, { name: p.name, own: false });
    const href = p.key.startsWith('__') ? null : `/project/${encodeURIComponent(p.key)}`;
    return html`<tr>
      <td><div class="b-name">${hue(color, 'b-dot')}<div>${href ? html`<a href="${href}">${p.name}</a>` : html`${p.name}`}<span class="b-sub">${p.features} ${p.features === 1 ? 'feature' : 'features'}</span></div></div></td>
      <td class="b-wide b-share-cell">${mini}</td>
      <td class="r">${href ? raw(receiptLink(`/receipt/project/${encodeURIComponent(p.key)}?days=1`, usd(p.usd))) : usd(p.usd)}</td>
      <td class="r b-wide">${p.sessions}</td>
    </tr>`;
  });
  return html`${sheetChart("Today's spend by project", html`<table class="b-ledger">
    <caption class="sr-only">Today's spend by project, costliest first, with what each project's spend built</caption>
    <thead><tr><th scope="col">Project</th><th scope="col" class="b-wide">What it built</th><th scope="col" class="r">Cost</th><th scope="col" class="r b-wide">Sessions</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>`)}${fold(list.slice(BUILT_ROWS).map((p) => ({ name: p.name, usd: p.usd })))}`;
}

export function modelsSheet(b: WhatItBuilt, p: SheetPeriod = TODAY_PERIOD): SafeHtml {
  const top = b.models[0]?.usd || 1;
  const rows = b.models.map((m) => {
    const ofWhole = m.usd / b.totalUsd;
    const tip: ChartTip = {
      h: m.model === 'unknown' ? 'Model not recorded' : m.model,
      rows: [[usd(m.usd), `${shareText(ofWhole)} of ${p.noun}`], [m.calls.toLocaleString('en-US'), m.calls === 1 ? 'call' : 'calls'], [tokens(m.tokens), 'tokens']],
      note: barNote(m.usd / top, 'model'),
    };
    return html`<tr>
      <td>${m.model === 'unknown' ? html`<span class="muted">Model not recorded</span>` : html`<code class="b-model">${m.model}</code>`}</td>
      <td class="r b-wide">${m.calls.toLocaleString('en-US')}</td>
      <td class="r">${tokens(m.tokens)}</td>
      <td class="b-wide b-share-cell">${share(neutralFill(m.usd / top), ofWhole, tip)}</td>
      <td class="r">${usd(m.usd)}</td>
    </tr>`;
  });
  return sheetChart(`${p.possessive} spend by model`, html`<table class="b-ledger">
    <caption class="sr-only">${p.possessive} spend by model, costliest first</caption>
    <thead><tr><th scope="col">Model</th><th scope="col" class="r b-wide">Calls</th><th scope="col" class="r">Tokens</th><th scope="col" class="b-wide">Share of ${p.noun}</th><th scope="col" class="r">Cost</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>`);
}

export function kindsSheet(b: WhatItBuilt, p: SheetPeriod = TODAY_PERIOD): SafeHtml {
  const rows = [...b.kinds.rows].sort((x, y) => y.usd - x.usd);
  const split = rows.reduce((a, k) => a + k.usd, 0);
  const top = rows[0]?.usd || 1;
  const body = rows.map((k) => {
    const t = KIND_TEXT[k.kind];
    const ofWhole = split > 0 ? k.usd / split : 0;
    const searches = k.kind === 'webSearch';
    const tip: ChartTip = {
      h: t.name,
      rows: [[usd(k.usd), `${shareText(ofWhole)} of the cost`], searches ? [k.tokens.toLocaleString('en-US'), k.tokens === 1 ? 'search' : 'searches'] : [tokens(k.tokens), 'tokens']],
      note: barNote(k.usd / top, 'kind'),
    };
    return html`<tr>
      <td><div class="b-kind">${t.name}<span class="b-sub">${t.how}</span></div></td>
      <td class="r">${searches ? `${k.tokens.toLocaleString('en-US')} ${k.tokens === 1 ? 'search' : 'searches'}` : tokens(k.tokens)}</td>
      <td class="b-wide b-share-cell">${share(neutralFill(k.usd / top), ofWhole, tip)}</td>
      <td class="r">${usd(k.usd)}</td>
    </tr>`;
  });
  const unsplit = b.kinds.unsplitUsd > 0
    ? html`<p class="b-note">${usd(b.kinds.unsplitUsd)} of ${p.noun} came from models the rate card doesn't price, so it isn't split by kind.</p>`
    : null;
  return html`${sheetChart(`${p.possessive} tokens by kind`, html`<table class="b-ledger">
    <caption class="sr-only">${p.possessive} tokens by kind, and the part of the cost each carried</caption>
    <thead><tr><th scope="col">Kind</th><th scope="col" class="r">Tokens</th><th scope="col" class="b-wide">Share of the cost</th><th scope="col" class="r">Cost</th></tr></thead>
    <tbody>${body}</tbody>
  </table>`)}${unsplit}<p class="b-note">Each call's cost is split by the rate card's prices for its tokens. Estimated.</p>`;
}

/**
 * A project's spend split by outcome, as one small bar that names its parts.
 * Each part is a mark. Inside a chart (`own: false`, as in Today's Projects
 * sheet) its parts join that chart; anywhere else the bar is its own chart.
 */
export function outcomeMini(
  byOutcome: Record<SpendOutcome, number>,
  total: number,
  opts: { name?: string; own?: boolean } = {},
): SafeHtml {
  const parts = SPEND_OUTCOMES.filter((o) => byOutcome[o] > 0);
  const words = parts.map((o) => `${SPEND_OUTCOME_TEXT[o].label} ${money(byOutcome[o])}`).join(', ');
  const tip = (o: SpendOutcome): ChartTip => ({
    h: opts.name ? `${opts.name}: ${SPEND_OUTCOME_TEXT[o].label}` : SPEND_OUTCOME_TEXT[o].label,
    rows: [[money(byOutcome[o]), `${shareText(total > 0 ? byOutcome[o] / total : 0)} of its spend`]],
  });
  const own = opts.own ?? true;
  return html`<span class="b-mini ct-inset"${raw(own ? ' data-chart role="group"' : ' role="img"')} aria-label="${words}">${parts.map(
    (o) => html`<i class="b-mini-seg" data-outcome="${o}" style="--g:${grow(byOutcome[o] / total)}"${raw(tipAttr(tip(o)))}></i>`
  )}</span>`;
}

/** "3 more: a, b, c" and what they come to, for the rows past the fold. */
export function fold(rest: Array<{ name: string; usd: number }>): SafeHtml | null {
  if (rest.length === 0) return null;
  const names = rest.slice(0, 3).map((r) => r.name).join(', ') + (rest.length > 3 ? ', …' : '');
  const sum = rest.reduce((a, r) => a + r.usd, 0);
  return html`<div class="b-fold"><span>${rest.length} more: ${names}</span><span class="num">${usd(sum)}</span></div>`;
}

/** "40%", or "<1%" for a share that isn't nothing. */
function shareText(ofWhole: number): string {
  const p = ofWhole * 100;
  return p > 0 && p < 1 ? '<1%' : `${Math.round(p)}%`;
}

/** A bar sized against the costliest row, beside the row's share of the
 *  whole in words: the bar compares rows, the number is the fact. The track
 *  is the mark: the same size on every row, whatever its fill. */
function share(bar: SafeHtml, ofWhole: number, tip: ChartTip): SafeHtml {
  return html`<span class="b-share"><span class="b-track"${raw(tipAttr(tip))}>${bar}</span><span class="b-pct">${shareText(ofWhole)}</span></span>`;
}

function neutralFill(x: number): SafeHtml {
  return html`<i class="b-fill b-fill-neutral" style="width:${pct(x)}" aria-hidden="true"></i>`;
}

/** A share as a flex-grow: the bar and the labels under it both grow by it,
 *  so a label sits under its own segment, gaps and all. */
function grow(x: number): string {
  return Math.max(0, x).toFixed(4);
}

function pct(x: number): string {
  return `${Math.max(0, Math.min(100, x * 100)).toFixed(2)}%`;
}
