import { SPEND_TABS, type SpendBreakdownVM, type SpendTab } from '../data/spend-breakdown.js';
import type { PrStripVM } from '../data/spend-prs.js';
import { daysBetween, type SpendWindow } from '../data/spend.js';
import type { SourceScope } from '../data/scoped-rollup.js';
import type { BuiltProject } from '../data/what-it-built.js';
import { tipAttr } from '../ui/chart-tip.js';
import { money } from '../ui/day-trail-svg.js';
import { html, raw, type SafeHtml } from '../ui/html.js';
import { DELTA_FLOOR_DAYS, DELTA_FLOOR_USD } from './entity.js';
import { receiptLink, usd } from './receipt.js';
import { prTable, rangeLabel, spendHref } from './spend.js';
import { featuresSheet, fold, kindsSheet, modelsSheet, outcomeMini, sheetSet, sheetStripAttrs, type SheetPeriod } from './what-it-built.js';

// The foot of Spend: the window's spend cut five ways, as folder tabs
// (?by=…#breakdown) so the page works without script and a cut can be
// bookmarked. Every sheet is drawn, so with script a tab switches with no
// request. Projects are small multiples: each one's spend by day on one
// shared scale, what it built, and how it compares with the days before.

const TAB_TEXT: Record<SpendTab, string> = {
  projects: 'Projects',
  features: 'Features',
  prs: 'PRs',
  models: 'Models',
  kinds: 'Token kinds',
};

/** Repository projects drawn before the rest fold into one line. */
export const PROJECT_ROWS = 8;
/** Features listed before the rest fold into one line. */
export const FEATURE_ROWS = 12;
/** Past this many days the small multiples draw a bar a week, not a day. */
export const DAILY_BARS_MAX = 120;

export type BreakdownView = {
  vm: SpendBreakdownVM;
  by: SpendTab;
  window: SpendWindow;
  scope: SourceScope;
  /** The calendar's month when it was asked for, so the tabs keep it. */
  month: string | null;
  /**
   * The receipt pages' days for the same days as the window, or null when
   * no receipt can show them: receipts count back from today, so a custom
   * range that ends earlier has none.
   */
  receiptDays: number | null;
  prs: PrStripVM;
};

/** A project with a repository: one the small multiples draw. The rest (folders outside git, sessions with no project) go in one line under them. */
export function inRepository(key: string): boolean {
  return key.startsWith('repo:') || key.startsWith('local:');
}

export function renderSpendBreakdown(v: BreakdownView): SafeHtml {
  const { vm } = v;
  const range = rangeLabel(vm.from, vm.to, vm.thisYear);
  const head = html`<div class="built-head"><h2 class="label" id="bd-h">Where it went</h2><span class="built-aside">${range}</span></div>`;
  if (!vm.built) {
    return html`<section class="card built spend-breakdown" id="breakdown" aria-labelledby="bd-h">${head}
  <p class="muted">Cursor reports one figure a day, with no projects, models or tokens behind it, so there is nothing to break down.</p>
</section>`;
  }
  if (vm.built.totalUsd <= 0) {
    return html`<section class="card built spend-breakdown" id="breakdown" aria-labelledby="bd-h">${head}
  <p class="muted">Nothing spent in these days, so nothing to break down.</p>
</section>`;
  }
  return html`<section class="built spend-breakdown" id="breakdown" aria-labelledby="bd-h">
  ${head}
  ${renderTabs(v)}
  ${sheetSet(SPEND_TABS, v.by, (t) => renderSheet(v, t))}
</section>`;
}

function renderTabs(v: BreakdownView): SafeHtml {
  const b = v.vm.built!;
  const count: Record<SpendTab, number | null> = {
    projects: b.projects.length,
    features: b.features.length,
    prs: v.prs.prs.length,
    models: b.models.length,
    kinds: null,
  };
  const tabs = SPEND_TABS.map((t) => {
    const on = t === v.by;
    const n = count[t];
    const href = `${spendHref({ window: v.window, scope: v.scope, month: v.month, by: t })}#breakdown`;
    return html`<a class="ftab" href="${href}" data-sheet="${t}"${on ? raw(' aria-current="page"') : ''}>${TAB_TEXT[t]}${n !== null ? html` <span class="n">${n}</span>` : ''}</a>`;
  });
  return html`<nav class="ftabs" aria-label="Break the window's spend down by"${sheetStripAttrs('by', SPEND_TABS[0])}><div class="ftabs-strip">${tabs}</div><span class="ftabs-note">Sorted by cost</span></nav>`;
}

/** The receipt pages' query for the window's days, or null when a receipt wouldn't show the same figure. */
function receiptQuery(v: BreakdownView): string | null {
  // Receipts count every source, so a source's figure doesn't open one.
  return v.scope === 'all' && v.receiptDays !== null ? `days=${v.receiptDays}` : null;
}

function period(v: BreakdownView): SheetPeriod {
  return { possessive: "The window's", noun: 'the window', receipt: receiptQuery(v), rows: FEATURE_ROWS };
}

function renderSheet(v: BreakdownView, by: SpendTab): SafeHtml {
  const b = v.vm.built!;
  switch (by) {
    case 'projects':
      return projectsSheet(v);
    case 'features':
      return featuresSheet({ built: b, colors: v.vm.colors }, period(v));
    case 'prs':
      return prsSheet(v);
    case 'models':
      return modelsSheet(b, period(v));
    case 'kinds':
      return kindsSheet(b, period(v));
  }
}

function prsSheet(v: BreakdownView): SafeHtml {
  const s = v.prs;
  if (s.prs.length === 0) return html`<p class="muted">No PRs merged in these days.</p>`;
  const note = v.scope !== 'all' ? html`<p class="b-note">A PR's figure counts every source: a PR has no single one.</p>` : null;
  return html`${prTable(s, 'b-ledger', v.vm.thisYear)}${note}<p class="b-note">What each PR cost to make: the spend of its sessions up to its merge. Estimated.</p>`;
}

// --- Projects as small multiples --------------------------------------------

/** One bar of a small multiple: a day, or a week once the window is long. */
export type BarSpan = { from: string; to: string; future: boolean };

/** The bars the small multiples draw for the window, oldest first. */
export function barSpans(vm: Pick<SpendBreakdownVM, 'days' | 'today'>): BarSpan[] {
  const past = vm.days.filter((d) => d <= vm.today);
  const future = vm.days.filter((d) => d > vm.today).map((d) => ({ from: d, to: d, future: true }));
  if (past.length <= DAILY_BARS_MAX) return [...past.map((d) => ({ from: d, to: d, future: false })), ...future];
  // Weeks counted back from today, so the last bar is a whole week ending today.
  const spans: BarSpan[] = [];
  for (let end = past.length; end > 0; end -= 7) {
    const start = Math.max(0, end - 7);
    spans.unshift({ from: past[start]!, to: past[end - 1]!, future: false });
  }
  return spans;
}

function spanUsd(p: BuiltProject, s: BarSpan): number {
  if (s.future) return 0;
  let sum = 0;
  for (const [d, usd] of Object.entries(p.byDay)) if (d >= s.from && d <= s.to) sum += usd;
  return sum;
}

function dayLabel(ymd: string): string {
  return new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
}

function spanLabel(s: BarSpan): string {
  return s.from === s.to ? dayLabel(s.from) : `${dayLabel(s.from)} – ${dayLabel(s.to)}`;
}

const BAR_H = 40;
const STEP = 10;

/**
 * A project's spend in each span, as bars on the scale every project shares.
 * The row is a chart: each bar says its day (or week), the project and its
 * spend, keyed by `color`, the project's own.
 */
export function projectBars(p: BuiltProject, spans: BarSpan[], top: number, color = 'var(--series-other)'): SafeHtml {
  const w = spans.length * STEP;
  const weekly = spans.some((s) => s.from !== s.to);
  const vals = spans.map((s) => spanUsd(p, s));
  const bars = spans.map((s, i) => {
    const x = i * STEP + 1.5;
    if (s.future) return html`<rect class="mp-future" x="${x}" y="${BAR_H - 2}" width="7" height="2"></rect>`;
    const v = vals[i]!;
    if (v <= 0) return null;
    const h = Math.max(1.5, (v / top) * (BAR_H - 2));
    const tip = raw(tipAttr({ h: spanLabel(s), rows: [[money(v), p.name, color]] }));
    return html`<rect x="${x}" y="${(BAR_H - h).toFixed(2)}" width="7" height="${h.toFixed(2)}"${tip}></rect>`;
  });
  const spent = vals.filter((v) => v > 0).length;
  const past = spans.filter((s) => !s.future).length;
  let most = -1;
  vals.forEach((v, i) => { if (v > 0 && (most < 0 || v > vals[most]!)) most = i; });
  const unit = weekly ? 'week' : 'day';
  const label = most < 0
    ? `${p.name} by ${unit}: nothing spent.`
    : `${p.name} by ${unit}: spent in ${spent} of ${past} ${unit}s, most ${weekly ? 'in the week of' : 'on'} ${spanLabel({ ...spans[most]!, to: weekly ? spans[most]!.from : spans[most]!.to })}, ${money(vals[most]!)}.`;
  // The chart is a box around the svg, as for the month's trail: Chrome rings
  // a focused svg even when a tap focused it, and a box only for the keyboard.
  return html`<div class="mp-chart" data-chart role="group" aria-label="${p.name}, each ${unit}"><svg class="mp-svg" viewBox="0 0 ${w} ${BAR_H}" preserveAspectRatio="none" role="img" aria-label="${label}"><line class="mp-base" x1="0" x2="${w}" y1="${BAR_H - 0.5}" y2="${BAR_H - 0.5}" vector-effect="non-scaling-stroke"></line>${bars}</svg></div>`;
}

function prevMonthName(from: string): string {
  const [y, m] = from.split('-').map(Number) as [number, number];
  const d = new Date(Date.UTC(m === 1 ? y - 1 : y, (m + 10) % 12, 15));
  return d.toLocaleDateString('en-GB', { month: 'long', timeZone: 'UTC' });
}

/** The comparison's column head: "vs November" for this month, else "vs the 30 days before" (or "the day before"). */
export function priorHead(window: SpendWindow, from: string, to: string): string {
  if (window.kind === 'month') return `vs ${prevMonthName(from)}`;
  const n = daysBetween(from, to) + 1;
  return n === 1 ? 'vs the day before' : `vs the ${n} days before`;
}

/** How a project compares with the days before, in two short lines, by the rule the entity pages use (render/entity.ts delta). */
export function projectDelta(nowUsd: number, prior: { usd: number; days: number } | undefined): SafeHtml {
  if (!prior || prior.usd <= 0) return html`<b>new</b><span>nothing before</span>`;
  if (prior.usd < DELTA_FLOOR_USD || prior.days < DELTA_FLOOR_DAYS) return html`<b>—</b><span>${money(prior.usd)} before</span>`;
  const pct = Math.round(((nowUsd - prior.usd) / prior.usd) * 100);
  if (pct === 0) return html`<b>same</b><span>from ${money(prior.usd)}</span>`;
  const sign = pct > 0 ? '+' : '−';
  return html`<b class="${pct > 0 ? 'up' : 'down'}">${sign}${Math.abs(pct).toLocaleString('en-US')}%</b><span>from ${money(prior.usd)}</span>`;
}

function share(x: number): string {
  const p = x * 100;
  return p > 0 && p < 1 ? 'under 1%' : `${Math.round(p)}%`;
}

function slotColor(vm: SpendBreakdownVM, key: string): string {
  const slot = vm.slots[key];
  return slot ? `var(--series-${slot})` : 'var(--series-other)';
}

/** "3 PRs merged · 1 open", from the strip (merged in the window) and the features (a PR still open from their branch). */
export function prWords(projectKey: string, v: BreakdownView): string {
  const merged = v.prs.prs.filter((p) => p.project.key === projectKey).length;
  const open = v.vm.built!.features.filter((f) => f.projectKey === projectKey && f.pr?.state === 'open').length;
  const parts = [merged > 0 ? `${merged} ${merged === 1 ? 'PR' : 'PRs'} merged` : '', open > 0 ? `${open} open` : ''].filter(Boolean);
  return parts.length ? parts.join(' · ') : 'no PR merged';
}

function projectsSheet(v: BreakdownView): SafeHtml {
  const { vm } = v;
  const b = vm.built!;
  const repos = b.projects.filter((p) => inRepository(p.key));
  const loose = b.projects.filter((p) => !inRepository(p.key));
  const shown = repos.slice(0, PROJECT_ROWS);
  const spans = barSpans(vm);
  // One scale for every project, so a tall bar means the same dollars in every row.
  let top = 0;
  for (const p of shown) for (const s of spans) top = Math.max(top, spanUsd(p, s));
  top = top || 1;
  const weekly = spans.some((s) => s.from !== s.to);
  const receipt = receiptQuery(v);
  const rows = shown.map((p) => {
    const c = slotColor(vm, p.key);
    const href = `/project/${encodeURIComponent(p.key)}`;
    const cost = receipt ? raw(receiptLink(`/receipt/project/${encodeURIComponent(p.key)}?${receipt}`, usd(p.usd))) : usd(p.usd);
    return html`<tr style="${`--c:${c}`}">
      <td><div class="b-name"><i class="swatch b-dot" style="${`background:${c}`}" aria-hidden="true"></i><div><a href="${href}">${p.name}</a><span class="b-sub">${p.features} ${p.features === 1 ? 'feature' : 'features'}</span></div></div></td>
      <td>${projectBars(p, spans, top, c)}</td>
      <td class="r mp-cost"><b>${cost}</b><span>${share(p.usd / b.totalUsd)}</span></td>
      <td class="b-wide">${outcomeMini(p.byOutcome, p.usd)}<span class="b-sub">${prWords(p.key, v)}</span></td>
      ${vm.prior ? html`<td class="r b-wide mp-vs">${projectDelta(p.usd, vm.prior.byProject[p.key])}</td>` : null}
    </tr>`;
  });
  const table = shown.length
    ? html`<table class="b-ledger mp-ledger">
    <caption class="sr-only">The window's spend by project, costliest first: each project's spend by ${weekly ? 'week' : 'day'} on one shared scale, its share, what it built${vm.prior ? ', and the change on the days before' : ''}</caption>
    <thead><tr><th scope="col" class="mp-name-h">Project</th><th scope="col">Each ${weekly ? 'week' : 'day'}<span class="mp-range">, ${rangeLabel(vm.from, vm.to, vm.thisYear)}</span></th><th scope="col" class="r mp-cost-h">Cost</th><th scope="col" class="b-wide mp-built-h">What it built</th>${vm.prior ? html`<th scope="col" class="r b-wide mp-vs-h">${priorHead(v.window, vm.from, vm.to)}</th>` : null}</tr></thead>
    <tbody>${rows}</tbody>
  </table>`
    : null;
  const rest = fold(repos.slice(PROJECT_ROWS).map((p) => ({ name: p.name, usd: p.usd })));
  const looseLine = loose.length ? notInRepo(loose) : null;
  const partial = vm.prior?.partFrom
    ? html`<p class="b-note">The ledger starts on ${dayLabel(vm.prior.partFrom)}, partway through the days before, so the change runs against fewer days.</p>`
    : null;
  return html`${table}${rest}${looseLine}${partial}`;
}

function notInRepo(loose: BuiltProject[]): SafeHtml {
  const sum = loose.reduce((a, p) => a + p.usd, 0);
  const sessions = loose.reduce((a, p) => a + p.sessions, 0);
  const names = loose.map((p, i) => html`${i > 0 ? ', ' : ''}<a href="${`/project/${encodeURIComponent(p.key)}`}">${p.name}</a>`);
  return html`<div class="b-fold mp-loose"><span>Not in a repository: ${sessions} ${sessions === 1 ? 'session' : 'sessions'}, in ${names}</span><span class="num">${usd(sum)}</span></div>`;
}
