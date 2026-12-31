import { TOOL_NAMES, untitledReason } from '../lib/other-tools.js';
import { PER_PR_METHOD_TEXT, PRICE_BASIS_TEXT, type PrStanding } from '../../lib/attribution.js';
import type { PrReceiptVM } from '../data/receipt.js';
import { isGithubSlug } from '../data/shipped-state.js';
import type { RailFindings } from '../data/today-rail.js';
import { html, raw, type SafeHtml } from '../ui/html.js';
import { commitList, monthDay } from './commit-list.js';
import { branchName, columns, figures, folder, masthead, pickTab, track, type FolderTab, type Step } from './entity.js';
import { notRecorded } from './honest.js';
import { kindsCard } from './kinds-card.js';
import { prReceiptHref, receiptLink, sessionReceiptHref, shortTitle, tokens, usd } from './receipt.js';
import { escapeHtml } from './shell.js';
import { renderRailFindings } from './today-rail.js';

// One merged PR and what it cost to make, on the entity template
// (render/entity.ts): how far it got, its figures, then folder tabs (the
// sessions behind it, the commits that cut their spend, how the figure was
// made) beside a rail that says where the cost went, what it counted toward
// and what's worth a look in its sessions.

export const PR_TABS = ['sessions', 'commits', 'basis'] as const;
export type PrTab = (typeof PR_TABS)[number];

/** Sessions shown before the rest fold into one line. */
export const PR_SESSION_ROWS = 10;

export const prTab = (v: unknown): PrTab => pickTab(v, PR_TABS, 'sessions');

export type PrPageView = {
  vm: PrReceiptVM;
  tab: PrTab;
  /** Every session, not just the first PR_SESSION_ROWS. */
  all: boolean;
  /** What's worth a look in its sessions. */
  findings: RailFindings | null;
};

export function renderPrPage(v: PrPageView): string {
  const vm = v.vm;
  return html`<div class="ent-page">
  ${mast(vm)}
  ${figs(vm)}
  ${columns(
    [folder('PR detail', tabs(v), tabNote(v), sheet(v))],
    [
      kindsCard(vm.kinds),
      counted(vm),
      v.findings && v.findings.items.length > 0 ? raw(renderRailFindings(v.findings, { here: prReceiptHref(vm.repo, vm.number) })) : null,
    ]
  )}
</div>`.value;
}

// --- Masthead and track ------------------------------------------------------

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
}

function stateText(vm: PrReceiptVM): string | null {
  if (vm.state === 'merged') return vm.mergedAt ? `merged ${monthDay(vm.mergedAt)}` : 'merged';
  if (vm.state === 'open') return 'open';
  if (vm.state === 'closed') return 'closed without a merge';
  return null;
}

function mast(vm: PrReceiptVM): SafeHtml {
  const state = stateText(vm);
  const gh = vm.url && isGithubSlug(vm.repo) ? vm.url : null;
  const basis = vm.priceBasis === 'vendor-recorded' ? 'estimated from the recorded cost' : 'estimated';
  const sessions = plural(vm.sessions.length, 'session');
  const scope = vm.feature
    ? html` Only their spend on <a href="${`/feature/${encodeURIComponent(vm.feature.key)}${vm.days ? `?days=${vm.days}` : ''}`}">${vm.feature.name}</a>${vm.days ? ` in the last ${vm.days} days` : ''} counts here; <a href="${prReceiptHref(vm.repo, vm.number)}">count all of it</a>.`
    : null;
  return masthead({
    meta: html`PR #${vm.number} · ${vm.repo}${state ? ` · ${state}` : ''}${gh ? html` · <a href="${gh}" target="_blank" rel="noopener">On GitHub</a>` : null} <span class="est">${basis}</span>`,
    title: vm.title ? html`${vm.title}` : raw(notRecorded('GitHub gave no title for this PR, or it was never fetched.', `PR #${vm.number}`)),
    deck: html`<p class="deck">What it cost to make: the spend of the ${sessions} that made its commits, up to each commit and its merge.${scope}</p>`,
    track: track(prSteps(vm), 'How far it got'),
  });
}

/** Branch → commits → PR → merged → counted in a cost per PR, each done, under way, or not yet. */
export function prSteps(vm: PrReceiptVM): Step[] {
  const steps: Step[] = [];
  steps.push({ state: 'done', text: vm.branch ? html`Branch<small>${branchName(vm.branch)}</small>` : html`Branch<small>not on record</small>` });
  steps.push(vm.commits.length > 0
    ? { state: 'done', text: html`${plural(vm.commits.length, 'commit')}` }
    : { state: 'todo', text: html`No commits<small>in these sessions</small>` });
  if (vm.state === 'open') steps.push({ state: 'now', text: html`PR #${vm.number}<small>open</small>` });
  else if (vm.state === 'closed') steps.push({ state: 'done', text: html`PR #${vm.number}<small>closed unmerged</small>` });
  else steps.push({ state: 'done', text: html`PR #${vm.number}` });
  if (vm.state !== 'merged') {
    steps.push({ state: 'todo', text: html`Not merged` });
    return steps;
  }
  steps.push({ state: 'done', text: vm.mergedAt ? html`Merged<small>${monthDay(vm.mergedAt)}</small>` : html`Merged` });
  steps.push(countedStep(vm.standing, vm.survivalDays));
  return steps;
}

function countedStep(s: PrStanding | null, days: number): Step {
  if (s?.outcome === 'survived') return { state: 'done', text: html`Counted<small>in the cost per PR</small>` };
  if (s?.outcome === 'reverted') return { state: 'todo', text: html`Left out<small>reverted</small>` };
  if (s?.outcome === 'revert') return { state: 'todo', text: html`Left out<small>a revert</small>` };
  return { state: 'now', text: html`Counted<small>after ${days} days</small>` };
}

// --- Figures ------------------------------------------------------------------

function sharePct(part: number, whole: number): string {
  if (whole <= 0) return '—';
  const pct = (part / whole) * 100;
  return pct > 0 && pct < 1 ? '<1%' : `${Math.round(pct)}%`;
}

/** Whether a cost per PR counts it, as a figure and the reason under it. */
export function standing(s: PrStanding | null, days: number): { v: string; note: string } {
  if (!s) return { v: 'not yet', note: `counts once merged ${days} days with no revert` };
  if (s.outcome === 'survived') return { v: 'counted', note: `merged ${s.daysIn} days ago, no revert seen` };
  if (s.outcome === 'settling') {
    const ago = s.daysIn === null ? 'merge date unknown' : s.daysIn === 0 ? 'merged today' : `merged ${plural(s.daysIn, 'day')} ago`;
    return { v: 'not yet', note: `${ago}; counts at ${days} days` };
  }
  if (s.outcome === 'reverted') return { v: 'left out', note: `reverted after merge${s.revertedBy ? ` (${s.revertedBy.slice(0, 8)})` : ''}` };
  return { v: 'left out', note: 'it reverts another PR' };
}

function scopeWords(vm: PrReceiptVM): string {
  return `${vm.feature ? ` on ${vm.feature.name}` : ''}${vm.days ? ` in ${vm.days} days` : ''}`;
}

function figs(vm: PrReceiptVM): SafeHtml {
  const merged = vm.state === 'merged';
  const commitNote = vm.commits.length === 0
    ? 'its merge alone cuts the spend'
    : merged
      ? vm.mergedAt ? `then merged ${monthDay(vm.mergedAt)}` : 'then merged'
      : 'not merged';
  const st = standing(vm.standing, vm.survivalDays);
  return figures('PR figures', [
    { k: 'Cost to make', v: usd(vm.totalUsd), note: `over ${plural(vm.calls, 'call')}` },
    { k: 'Sessions', v: vm.sessions.length.toLocaleString('en-US'), note: `on ${plural(vm.activeDays, 'day')}` },
    { k: 'Commits', v: vm.commits.length.toLocaleString('en-US'), note: commitNote },
    { k: 'Of their spend', v: sharePct(vm.totalUsd, vm.scopeUsd), note: `of the ${usd(vm.scopeUsd)} these sessions spent${scopeWords(vm)}` },
    { k: 'Cost per PR', v: st.v, note: st.note },
  ]);
}

// --- Folder tabs and sheets -------------------------------------------------

/** A sheet of this page, the feature and window it's narrowed to kept. */
function tabHref(vm: PrReceiptVM, tab: PrTab, extra: Record<string, string> = {}): string {
  const q = new URLSearchParams();
  if (vm.feature) q.set('feature', vm.feature.key);
  if (vm.days) q.set('days', String(vm.days));
  q.set('tab', tab);
  for (const [k, v] of Object.entries(extra)) q.set(k, v);
  return `?${q.toString()}#detail`;
}

function tabs(v: PrPageView): FolderTab[] {
  const items: Array<[PrTab, string, number | null]> = [
    ['sessions', 'Sessions', v.vm.sessions.length],
    ['commits', 'Commits', v.vm.commits.length],
    ['basis', 'Basis', null],
  ];
  return items.map(([t, text, n]) => ({ href: tabHref(v.vm, t), text, n, current: t === v.tab }));
}

function tabNote(v: PrPageView): SafeHtml | null {
  if (v.tab === 'sessions') return html`Most spent first · a cost opens its calls`;
  if (v.tab === 'commits') return html`Oldest first`;
  return null;
}

function sheet(v: PrPageView): SafeHtml {
  switch (v.tab) {
    case 'sessions':
      return sessionsSheet(v);
    case 'commits':
      return commitsSheet(v.vm);
    case 'basis':
      return basisSheet(v.vm);
  }
}

function sessionsSheet(v: PrPageView): SafeHtml {
  const vm = v.vm;
  const filter = { pr: { repo: vm.repo, number: vm.number }, ...(vm.feature ? { featureKey: vm.feature.key } : {}), ...(vm.days ? { days: vm.days } : {}) };
  const shown = v.all ? vm.sessions : vm.sessions.slice(0, PR_SESSION_ROWS);
  const rows = shown.map((s) => {
    const href = sessionReceiptHref(s.sessionId, filter);
    const name = s.title
      ? html`${shortTitle(s.title, 90)}`
      : raw(s.tool ? notRecorded(untitledReason(s.tool), `${TOOL_NAMES[s.tool]} session`) : notRecorded('Claude Code wrote no title for this session.', 'Untitled session'));
    const when = monthDay(s.first) === monthDay(s.last) ? monthDay(s.first) : `${monthDay(s.first)}–${monthDay(s.last)}`;
    return html`<tr><td><span class="b-name"><span><a href="${`/session/${encodeURIComponent(s.sessionId)}`}">${name}</a><span class="b-sub">${when} · ${plural(s.calls, 'call')}</span></span></span></td><td class="r">${raw(receiptLink(href, escapeHtml(usd(s.usd))))}</td></tr>`;
  });
  const rest = vm.sessions.slice(shown.length);
  const fold = rest.length > 0
    ? html`<div class="b-fold"><span>${plural(rest.length, 'more session', 'more sessions')}, ${usd(rest.reduce((a, s) => a + s.usd, 0))}</span><a href="${tabHref(vm, 'sessions', { all: '1' })}">Show all ${vm.sessions.length}</a></div>`
    : null;
  return html`<table class="b-ledger">
  <caption class="sr-only">The sessions behind this PR, most spent first</caption>
  <thead><tr><th scope="col">Session</th><th scope="col" class="r">Toward this PR</th></tr></thead>
  <tbody>${rows}</tbody>
</table>${fold}<p class="b-note">The part of each session's spend that led to this PR's commits and merge. A cost opens those calls; the title opens the whole session.</p>`;
}

function commitsSheet(vm: PrReceiptVM): SafeHtml {
  const merged = vm.state === 'merged' && vm.mergedAt ? `Merged ${monthDay(vm.mergedAt)}. ` : '';
  if (vm.commits.length === 0) {
    return html`<p class="muted">None of these sessions made a commit of this PR, so its merge alone cuts their spend.</p><p class="b-note">${merged}Each call counts toward the first commit or merge that came after it.</p>`;
  }
  const lines = vm.commits.map((c) => ({ kind: 'commit' as const, at: c.at, sha: c.sha, subject: c.subject ?? '', repo: vm.repo }));
  return html`${commitList(lines)}<p class="b-note">${merged}Each call counts toward the first of these commits, or the merge, that came after it.</p>`;
}

function basisSheet(vm: PrReceiptVM): SafeHtml {
  const st = standing(vm.standing, vm.survivalDays);
  const rows = vm.models.map(
    (m) => html`<tr><td class="pr-model">${m.model}</td><td class="r">${m.calls.toLocaleString('en-US')}</td><td class="r b-wide">${tokens(m.input)}</td><td class="r b-wide">${tokens(m.output)}</td><td class="r b-wide">${tokens(m.cacheWrite)}</td><td class="r b-wide">${tokens(m.cacheRead)}</td><td class="r">${usd(m.usd)}</td></tr>`
  );
  return html`<dl class="sp-dl pr-basis">
  <dt>Method</dt><dd>Session-joined: ${PER_PR_METHOD_TEXT}.</dd>
  <dt>Price</dt><dd>${vm.priceBasis ? PRICE_BASIS_TEXT[vm.priceBasis] : 'no priced calls'}</dd>
  <dt>Coverage</dt><dd>${vm.calls.toLocaleString('en-US')} of these sessions' ${plural(vm.scopeCalls, 'call')}${scopeWords(vm)}, ${sharePct(vm.totalUsd, vm.scopeUsd)} of their ${usd(vm.scopeUsd)}.${vm.calls < vm.scopeCalls ? ' The rest went to other commits, or came after the last one.' : ''}</dd>
  <dt>Cost per PR</dt><dd>${st.v === 'counted' ? 'Counted' : st.v === 'left out' ? 'Left out' : 'Not yet counted'}: ${st.note}. A cost per PR counts a PR once it has been merged ${vm.survivalDays} days with no revert seen.</dd>
</dl>
<table class="b-ledger pr-models">
  <caption class="sr-only">Its calls by model</caption>
  <thead><tr><th scope="col">Model</th><th scope="col" class="r">Calls</th><th scope="col" class="r b-wide">Input</th><th scope="col" class="r b-wide">Output</th><th scope="col" class="r b-wide">Cache write</th><th scope="col" class="r b-wide">Cache read</th><th scope="col" class="r">Cost</th></tr></thead>
  <tbody>${rows}</tbody>
</table>`;
}

// --- Rail ---------------------------------------------------------------------

function counted(vm: PrReceiptVM): SafeHtml | null {
  if (vm.features.length === 0) return null;
  const link = (f: { key: string; name: string }) =>
    f.key.startsWith('__') ? html`${f.name}` : html`<a href="${`/feature/${encodeURIComponent(f.key)}`}">${f.name}</a>`;
  const [first, ...rest] = vm.features;
  const features = rest.length === 0
    ? link(first!)
    : html`${vm.features.slice(0, 3).map((f, i) => html`${i > 0 ? ', ' : ''}${link(f)} (${usd(f.usd)})`)}${vm.features.length > 3 ? ` and ${vm.features.length - 3} more` : ''}`;
  const project = vm.project && !vm.project.projectKey.startsWith('feature:')
    ? html`<dt>Project</dt><dd><a href="${`/project/${encodeURIComponent(vm.project.projectKey)}`}">${vm.project.projectName}</a></dd>`
    : null;
  return html`<section class="card" aria-labelledby="pr-counted-h">
  <div class="rail-h"><h2 class="label" id="pr-counted-h">Counted toward</h2></div>
  <dl class="sp-dl">
    <dt>${vm.features.length === 1 ? 'Feature' : 'Features'}</dt><dd>${features}</dd>
    ${project}
    <dt>Price</dt><dd>${vm.priceBasis ? PRICE_BASIS_TEXT[vm.priceBasis] : 'no priced calls'}</dd>
  </dl>
</section>`;
}
