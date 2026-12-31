import { TOOL_NAMES, untitledReason } from '../lib/other-tools.js';
import type { FeatureDetailVM } from '../data/feature.js';
import { COST_PER_PR_CAVEAT, type CostPerPr } from '../data/pr-receipts.js';
import type { RailFindings } from '../data/today-rail.js';
import type { PrStanding } from '../../lib/attribution.js';
import { paint, STRIPED_SENTINEL } from '../lib/feature-colors.js';
import { sessionCommitsUnknown } from '../data/shipped-state.js';
import { money } from '../ui/day-trail-svg.js';
import { featureChartLabel, featureChartSvg, featureDaysHtml, featureLegendHtml, isFeatureChart, type FeatureActivityPayload } from '../ui/feature-activity-svg.js';
import { html, jsonForScriptTag, raw, type SafeHtml } from '../ui/html.js';
import { COMMIT_LIST_NOTE, commitList, monthDay } from './commit-list.js';
import { branchName, columns, delta, figures, folder, masthead, pickTab, track, type Fig, type FolderTab, type Step } from './entity.js';
import { honestCount, inferred, notFetched, notRecorded } from './honest.js';
import { prReceiptHref, receiptLink, sessionReceiptHref } from './receipt.js';
import { renderRailFindings } from './today-rail.js';

// A feature on the entity template (render/entity.ts): what it is and what
// it led to, its figures, then folder tabs (what shipped, its sessions, its
// commits) beside a rail with its cost and activity, its topics and what's
// worth a look. What shipped opens first.

export const FEATURE_TABS = ['shipped', 'sessions', 'commits'] as const;
export type FeatureTab = (typeof FEATURE_TABS)[number];

export function featureTab(v: unknown): FeatureTab {
  return pickTab(v, FEATURE_TABS, 'shipped');
}

export type FeatureView = {
  // The page's window; costs open their receipts for it.
  days?: number;
  // When there was no spend in the window asked for: the one asked for.
  widenedFrom?: number;
  tab?: FeatureTab;
  all?: boolean;
  findings?: RailFindings | null;
};

/** Rows a sheet shows before its fold. */
export const SESSION_ROWS = 10;
export const COMMIT_ROWS = 20;

// Same lifecycle glyphs as the project page (◇ opened / ✓ closed / ☾ stale).
const FEATURE_STATUS: Record<FeatureDetailVM['status'], { glyph: string; label: string }> = {
  opened: { glyph: '◇', label: 'opened' },
  closed: { glyph: '✓', label: 'closed' },
  stale: { glyph: '☾', label: 'stale' },
};

// How a PR comes to count for a feature: one of its sessions made the PR's
// commits. Shown beside every "shipped" claim, so a claim that's wrong
// (a PR made in another worktree, say) at least shows how it was made.
export const SHIPPED_BASIS = "linked by its sessions' commits";

export function renderFeature(vm: FeatureDetailVM, opts: FeatureView = {}): string {
  const tab = opts.tab ?? 'shipped';
  const here = `/feature/${encodeURIComponent(vm.featureKey)}`;
  const findings = opts.findings ?? null;
  return html`<div class="ent-page">
  ${mast(vm, opts)}
  ${figs(vm, opts)}
  ${columns(
    [folder('Feature detail', tabs(vm, opts, tab), tabNote(vm, tab), sheet(vm, opts, tab))],
    [activity(vm, opts), topics(vm), findings && findings.items.length > 0 ? raw(renderRailFindings(findings, { here })) : null]
  )}
</div>`.value;
}

function tabHref(opts: FeatureView, tab: FeatureTab, extra: Record<string, string> = {}): string {
  const q = new URLSearchParams({ ...(opts.days ? { days: String(opts.days) } : {}), ...(tab === 'shipped' ? {} : { tab }), ...extra });
  const s = q.toString();
  return `${s ? `?${s}` : '?'}#detail`;
}

// --- Masthead --------------------------------------------------------------------

function mast(vm: FeatureDetailVM, opts: FeatureView): SafeHtml {
  // Its shade of its project's colour, as its bar on the project page.
  const swatch = vm.color === STRIPED_SENTINEL
    ? html`<span class="swatch swatch--striped ent-swatch" aria-hidden="true"></span>`
    : html`<span class="swatch ent-swatch" style="${paint('background', vm.color)}" aria-hidden="true"></span>`;
  const st = FEATURE_STATUS[vm.status];
  const p = vm.provenance;
  const name = p?.inferred ? raw(inferred(escapeText(vm.featureName), p.how)) : html`${vm.featureName}`;
  const notes: string[] = [];
  if (opts.widenedFrom && opts.days) {
    notes.push(`No spend on this feature in the last ${opts.widenedFrom} days, so this shows the last ${opts.days}.`);
  }
  if (p?.inferred) notes.push(p.how);
  const where = vm.project ? html` · ${vm.project.projectName}` : null;
  const span = opts.days ? html` · last ${opts.days} days` : null;
  return masthead({
    meta: html`Feature${where}${span} <span class="est">estimated</span>`,
    title: html`${swatch}${name} <span class="${`fp-status fp-status-${vm.status}`}" title="${st.label}" aria-label="${st.label}">${st.glyph}</span>`,
    deck: notes.length > 0 ? html`<p class="deck">${notes.map((n, i) => html`${i > 0 ? html`<br>` : null}${n}`)}</p>` : null,
    track: track(featureTrackSteps(vm)),
  });
}

const MAINLINE = /^(main|master|trunk|develop)$/;

/** Branch → commits → PRs → merged, each done, under way, or not yet. */
export function featureTrackSteps(vm: Pick<FeatureDetailVM, 'branches' | 'commitCount' | 'mergedPrCount' | 'openPrCount'>): Step[] {
  const steps: Step[] = [];
  const own = vm.branches.filter((b) => !MAINLINE.test(b));
  const main = vm.branches.find((b) => MAINLINE.test(b));
  if (own.length === 1) steps.push({ state: 'done', text: html`Branch<small>${branchName(own[0]!)}</small>` });
  else if (own.length > 1) steps.push({ state: 'done', text: html`${own.length} branches` });
  else if (main) steps.push({ state: 'done', text: html`Main line<small>${main}</small>` });
  else steps.push({ state: 'todo', text: html`No branch` });
  steps.push(vm.commitCount > 0
    ? { state: 'done', text: html`${vm.commitCount.toLocaleString('en-US')} ${vm.commitCount === 1 ? 'commit' : 'commits'}` }
    : { state: 'todo', text: html`No commits` });
  // On a main line the commits are the end of it: there's no PR to wait for.
  if (own.length === 0 && main && vm.mergedPrCount === 0 && vm.openPrCount === 0) return steps;
  const open = vm.openPrCount > 0 ? html`<small>${vm.openPrCount} open</small>` : null;
  if (vm.mergedPrCount > 0) steps.push({ state: 'done', text: html`${vm.mergedPrCount} ${vm.mergedPrCount === 1 ? 'PR' : 'PRs'}${open}` });
  else if (vm.openPrCount > 0) steps.push({ state: 'now', text: html`${vm.openPrCount} ${vm.openPrCount === 1 ? 'PR' : 'PRs'}<small>open</small>` });
  else steps.push({ state: 'todo', text: html`No PR yet` });
  steps.push(vm.mergedPrCount > 0
    ? { state: 'done', text: html`Merged<small>${SHIPPED_BASIS}</small>` }
    : { state: 'todo', text: html`Not merged` });
  return steps;
}

// --- Figures ---------------------------------------------------------------------

function figs(vm: FeatureDetailVM, opts: FeatureView): SafeHtml {
  const { commits: commitsUnknown, prs: prsUnknown } = vm.knowledge;
  const before = opts.days ? `the ${opts.days} days before` : 'the period before';
  const total = money(vm.totalUsd);
  const list: Fig[] = [
    {
      k: 'Cost',
      v: opts.days ? raw(receiptLink(`/receipt/feature/${encodeURIComponent(vm.featureKey)}?days=${opts.days}`, escapeText(total))) : total,
      note: delta(vm.totalUsd, vm.priorUsd, vm.priorActiveDays, before),
    },
    {
      k: vm.mergedPrCount === 1 ? 'PR shipped' : 'PRs shipped',
      v: raw(honestCount(vm.mergedPrCount, prsUnknown)),
      note: [vm.mergedPrCount > 0 ? SHIPPED_BASIS : '', vm.openPrCount > 0 ? `${vm.openPrCount} open` : ''].filter(Boolean).join('; ') || null,
    },
    {
      k: vm.commitCount === 1 ? 'Commit' : 'Commits',
      v: raw(honestCount(vm.commitCount, commitsUnknown)),
      note: [
        vm.mergedPrCount > 0 ? 'a merged PR counts once' : '',
        vm.releaseCount > 0 ? `${vm.releaseCount} ${vm.releaseCount === 1 ? 'release' : 'releases'}` : '',
      ].filter(Boolean).join('; ') || null,
    },
    {
      k: vm.sessionCount === 1 ? 'Session' : 'Sessions',
      v: vm.sessionCount.toLocaleString('en-US'),
      note: `on ${vm.activeDays} ${vm.activeDays === 1 ? 'day' : 'days'}`,
    },
  ];
  // A per-PR cost over an incomplete PR count would overstate it.
  const cpp = vm.costPerPr && vm.costPerPr.medianUsd !== null && !prsUnknown ? vm.costPerPr : null;
  if (cpp) {
    list.push({
      k: 'Per PR',
      v: `~${perUnit(cpp.medianUsd!)}`,
      note: `${cpp.prsCounted === 1 ? 'one PR' : `median of ${cpp.prsCounted}`} merged ${cpp.survivalDays}+ days ago`,
    });
  } else if (vm.costPerCommit !== null && !commitsUnknown) {
    list.push({ k: 'Per commit', v: `~${perUnit(vm.costPerCommit)}`, note: 'its cost over its commits' });
  }
  return figures('Feature figures', list);
}

// --- Folder ----------------------------------------------------------------------

function tabs(vm: FeatureDetailVM, opts: FeatureView, current: FeatureTab): FolderTab[] {
  // A count that isn't the whole story yet (PRs not looked up) shows none.
  const items: Array<[FeatureTab, string, number | null]> = [
    ['shipped', 'What shipped', vm.knowledge.prs ? null : vm.mergedPrCount],
    ['sessions', 'Sessions', vm.sessions.length],
    ['commits', 'Commits', vm.knowledge.commits ? null : vm.commitCount],
  ];
  return items.map(([t, text, n]) => ({ href: tabHref(opts, t), text, n, current: t === current }));
}

function tabNote(vm: FeatureDetailVM, tab: FeatureTab): SafeHtml | null {
  if (tab === 'shipped') {
    const range = shippedRange(vm);
    return range ? html`${range}` : null;
  }
  if (tab === 'sessions') return html`Most spent here first`;
  return html`Newest first`;
}

function sheet(vm: FeatureDetailVM, opts: FeatureView, tab: FeatureTab): SafeHtml {
  switch (tab) {
    case 'shipped':
      return shippedSheet(vm, opts.days);
    case 'sessions':
      return sessionsSheet(vm, opts);
    case 'commits':
      return commitsSheet(vm, opts);
  }
}

function fold(opts: FeatureView, tab: FeatureTab, total: number, shown: number, rows: number, noun: [string, string], restUsd: number | null): SafeHtml | null {
  if (total > shown) {
    const rest = total - shown;
    return html`<div class="b-fold"><span>${rest} more ${rest === 1 ? noun[0] : noun[1]}${restUsd !== null ? `, ${money(restUsd)}` : ''}</span><a href="${tabHref(opts, tab, { all: '1' })}">Show all ${total}</a></div>`;
  }
  if (opts.all && total > rows) {
    return html`<div class="b-fold"><span>All ${total} ${noun[1]}</span><a href="${tabHref(opts, tab)}">Show the first ${rows}</a></div>`;
  }
  return null;
}

function noCommitsYet(vm: FeatureDetailVM): string {
  const k = vm.knowledge.commits;
  return !k
    ? 'No commits in this window.'
    : k.kind === 'not-recorded'
      ? `Not recorded: ${k.reason}`
      : `Commits not fetched yet: ${k.reason}`;
}

// What shipped: merged PRs grouped under their release, newest first; `days`
// (the page's window) turns PR costs into receipt links.
function shippedSheet(vm: FeatureDetailVM, days?: number): SafeHtml {
  if (vm.releases.length === 0) return html`<p class="muted">${noCommitsYet(vm)}</p>`;
  const prsUnknown = vm.knowledge.prs;
  // "(no PR)" only once GitHub was asked; otherwise say the lookup is pending.
  const noPr = !prsUnknown
    ? '(no PR)'
    : prsUnknown.kind === 'not-recorded'
      ? `(PR ${notRecorded(prsUnknown.reason, 'not recorded')})`
      : `(PR ${notFetched(prsUnknown.reason, 'not looked up')})`;
  const groups = vm.releases.map((r) => {
    const tag = r.version
      ? html`<span class="fp-rel-tag">${r.version}</span>`
      : html`<span class="fp-rel-tag fp-rel-unreleased">Unreleased</span>`;
    const meta = [monthDay(r.date), r.changeCommitCount > 0 ? `${r.changeCommitCount} commit${r.changeCommitCount === 1 ? '' : 's'}` : '']
      .filter(Boolean)
      .join(' · ');
    const prs = r.prs.map((p) => {
      const cost = p.estUsd != null && p.estUsd > 0
        ? days
          ? raw(receiptLink(prReceiptHref(p.repo, p.prNumber, { featureKey: vm.featureKey, days }), escapeText(receiptUsd(p.estUsd)), { nested: !!p.url, cls: 'fp-pr-cost' }))
          : html`<span class="fp-pr-cost" title="Estimated spend that led to this PR">${receiptUsd(p.estUsd)}</span>`
        : null;
      const inner = html`<span class="fp-pr-num">#${p.prNumber}</span><span class="fp-pr-title">${p.title}</span>${cost}${standingMark(p.standing, vm.costPerPr?.survivalDays)}<span class="fp-badge-merged">merged</span>`;
      return p.url
        ? html`<a class="fp-pr-row" href="${p.url}" target="_blank" rel="noopener">${inner}</a>`
        : html`<div class="fp-pr-row">${inner}</div>`;
    });
    const extra = r.prs.length === 0 && r.changeCommitCount > 0
      ? html`<div class="fp-rel-extra">${r.changeCommitCount} change commit${r.changeCommitCount === 1 ? '' : 's'} ${raw(noPr)}</div>`
      : null;
    return html`<div class="fp-rel-group">
  <div class="fp-rel-head">${tag}<span class="fp-rel-line"></span><span class="fp-rel-meta">${meta}</span></div>
  ${prs}${extra}
</div>`;
  });
  // The cost per PR never shows without its method, price basis and coverage.
  const cpp = vm.costPerPr && vm.costPerPr.medianUsd !== null && !vm.knowledge.prs ? vm.costPerPr : null;
  return html`${groups}${receiptNote(vm)}${cpp ? html`<p class="b-note">${perPrLabel(cpp)}</p>` : null}<p class="b-note">A PR counts here when it's ${SHIPPED_BASIS}.</p>`;
}

// "Per PR: median of 3 PRs merged 14+ days ago with no revert seen ·
// session-joined · API list prices on the day of use · 64% of this feature's
// spend". With one PR counted it says "Per PR: 1 PR merged ...".
export function perPrLabel(c: CostPerPr): string {
  const counted = c.prsCounted === 1 ? '1 PR' : `median of ${c.prsCounted} PRs`;
  return [
    `Per PR: ${counted} merged ${c.survivalDays}+ days ago with no revert seen`,
    c.method,
    c.priceBasisText,
    `${sharePct(c.coverage.share)} of this feature's spend`,
  ]
    .filter(Boolean)
    .join(' · ');
}

function sharePct(share: number | null): string {
  if (share === null) return '0%';
  const pct = share * 100;
  return pct > 0 && pct < 1 ? '<1%' : `${Math.round(pct)}%`;
}

// A word before the merged badge when the PR doesn't count toward the cost
// per PR (yet), with the reason on hover.
function standingMark(s: PrStanding | null | undefined, days = 14): SafeHtml | null {
  if (!s || s.outcome === 'survived') return null;
  const mark = (word: string, why: string) => html`<span class="muted" title="${why}">${word}</span>`;
  if (s.outcome === 'settling') {
    const when = s.daysIn === null ? 'Merged' : s.daysIn === 0 ? 'Merged today' : `Merged ${s.daysIn} day${s.daysIn === 1 ? '' : 's'} ago`;
    return mark('new', `${when}; the cost per PR counts it after ${days} days.`);
  }
  if (s.outcome === 'reverted') return mark('reverted', `Reverted after merge${s.revertedBy ? ` by ${s.revertedBy.slice(0, 8)}` : ''}; not in the cost per PR.`);
  return mark('revert', 'This PR reverts another; not in the cost per PR.');
}

// How the per-PR figures were cut, and where the rest of the spend went.
function receiptNote(vm: FeatureDetailVM): SafeHtml | null {
  const r = vm.receipt;
  const c = vm.costPerPr;
  const anyPrCost = vm.releases.some((g) => g.prs.some((p) => (p.estUsd ?? 0) > 0));
  if (!r || (!anyPrCost && r.notShippedUsd <= 0 && r.otherCommitsUsd <= 0)) return null;
  const parts: string[] = [];
  if (anyPrCost) {
    parts.push(
      `PR figures are session-joined: this feature's estimated spend in the sessions that made each PR's commits, up to each commit and its merge${c?.priceBasisText ? `, at ${c.priceBasisText}` : ''}.`
    );
  }
  if (c && anyPrCost) {
    const held =
      c.prsCounted > 0
        ? `: ${c.prsCounted} here, holding ${sharePct(c.coverage.share)} of this feature's spend`
        : c.prsSettling > 0
          ? ': none here yet'
          : ': none here';
    parts.push(`The cost per PR counts PRs merged ${c.survivalDays}+ days ago with no revert seen${held}.`);
    const rest = [
      c.prsSettling > 0 ? `${c.prsSettling} merged in the last ${c.survivalDays} days` : '',
      c.prsReverted > 0 ? `${c.prsReverted} reverted after merge` : '',
      c.prsReverts > 0 ? `${c.prsReverts} ${c.prsReverts === 1 ? 'is a revert' : 'are reverts'}` : '',
    ].filter(Boolean);
    if (rest.length > 0) parts.push(`Not counted: ${rest.join(', ')}.`);
  }
  if (r.otherCommitsUsd > 0) parts.push(`Commits outside merged PRs: ${receiptUsd(r.otherCommitsUsd)}.`);
  if (r.notShippedUsd > 0) {
    parts.push(`After a session's last commit (exploration, review, or work not committed yet): ${receiptUsd(r.notShippedUsd)}.`);
  }
  if (c && c.prsCounted > 0 && !vm.knowledge.prs) parts.push(COST_PER_PR_CAVEAT);
  return html`<div class="fp-receipt">${parts.join(' ')}</div>`;
}

function receiptUsd(usd: number): string {
  return usd < 1 ? '<$1' : `~$${Math.round(usd).toLocaleString('en-US')}`;
}

function shippedRange(vm: FeatureDetailVM): string {
  const versions = vm.releases.map((r) => r.version).filter((v): v is string => !!v);
  if (versions.length === 0) return '';
  const first = versions[versions.length - 1];
  const last = versions[0];
  return first === last ? first! : `${first} → ${last}`;
}

// Sessions: a row each, most spent here first; open one for its commits and PRs.
function sessionsSheet(vm: FeatureDetailVM, opts: FeatureView): SafeHtml {
  if (vm.sessions.length === 0) return html`<p class="muted">No sessions in this window.</p>`;
  const days = opts.days;
  const denom = vm.totalUsd > 0 ? vm.totalUsd : 1;
  const shown = opts.all ? vm.sessions : vm.sessions.slice(0, SESSION_ROWS);
  const rows = shown.map((s, i) => {
    const detailsId = `session-${i}-details`;
    const pct = Math.max(2, Math.min(100, (s.cost / denom) * 100));
    // Counts are HTML (honest-state markers), so each part is escaped here.
    const gitUnknown = sessionCommitsUnknown(s.gitState);
    const commitsPart = gitUnknown?.kind === 'not-recorded' && s.commits.length === 0
      ? `${notRecorded(gitUnknown.reason)} commits`
      : `${honestCount(s.commits.length, gitUnknown)} commit${s.commits.length === 1 ? '' : 's'}`;
    const prsPart = gitUnknown?.kind === 'not-recorded' && s.prs.length === 0
      ? `${notRecorded(gitUnknown.reason)} PRs`
      : `${honestCount(s.prs.length, gitUnknown ?? (s.commits.length > 0 ? vm.knowledge.prs : null))} PR${s.prs.length === 1 ? '' : 's'}`;
    const meta = [escapeText(monthDay(s.date)), commitsPart, prsPart, escapeText(s.sessionId.slice(0, 8))].filter(Boolean).join(' · ');
    const title = s.title
      ? html`${s.title.slice(0, 140)}`
      : raw(s.tool ? notRecorded(untitledReason(s.tool), `${TOOL_NAMES[s.tool]} session`) : notRecorded('Claude Code wrote no title for this session.', '(no title)'));
    const cost = `$${s.cost.toFixed(s.cost < 1 ? 2 : 0)}`;
    return html`<div class="fp-ses-row" id="${`session-${s.sessionId}`}" data-expand-target="${detailsId}">
  <div class="fp-ses-main"><span class="fp-ses-caret">▶</span><span class="fp-ses-title">${title}</span></div>
  <div class="fp-ses-amt">${days ? raw(receiptLink(sessionReceiptHref(s.sessionId, { featureKey: vm.featureKey, days }), escapeText(cost))) : cost}</div>
  <div class="fp-ses-bar-wrap"><div class="fp-ses-bar"><i style="${`width:${pct.toFixed(1)}%`}"></i></div><span class="fp-ses-meta">${raw(meta)}</span></div>
</div>
<div class="fp-ses-detail" id="${detailsId}">
  ${sessionCommits(s.commits)}${sessionPrs(s.prs)}${s.commits.length === 0 && s.prs.length === 0 ? html`<div class="muted">No commits or PRs linked to this session.</div>` : null}
  <div class="fp-ses-open"><a href="${`/session/${encodeURIComponent(s.sessionId)}`}">Open the session</a></div>
</div>`;
  });
  const restUsd = vm.sessions.slice(shown.length).reduce((a, s) => a + s.cost, 0);
  return html`${rows}${fold(opts, 'sessions', vm.sessions.length, shown.length, SESSION_ROWS, ['session', 'sessions'], restUsd)}<p class="b-note">A session's cost is what it spent on this feature; the bar is its share of the ${money(vm.totalUsd)}. A cost opens its receipt.</p>`;
}

function sessionCommits(commits: FeatureDetailVM['sessions'][number]['commits']): SafeHtml | null {
  if (commits.length === 0) return null;
  return html`<div class="fp-sub-label">Commits</div>${commits.map((c) => {
    const short = c.sha.slice(0, 8);
    const sha = isGithubSlug(c.repo)
      ? html`<a class="fp-sha" href="${`https://github.com/${c.repo}/commit/${c.sha}`}" target="_blank" rel="noopener">${short}</a>`
      : html`<span class="fp-sha">${short}</span>`;
    return html`<div class="fp-commit-row">${sha} <span class="fp-commit-subject">${c.subject}</span></div>`;
  })}`;
}

function sessionPrs(prs: FeatureDetailVM['sessions'][number]['prs']): SafeHtml | null {
  if (prs.length === 0) return null;
  return html`<div class="fp-sub-label">Pull requests</div>${prs.map(
    (p) => html`<div class="fp-commit-row"><a class="fp-sha" href="${p.url}" target="_blank" rel="noopener">#${p.prNumber}</a> <span class="fp-commit-subject">${p.title}</span> <span class="muted">${p.state}</span></div>`
  )}`;
}

function commitsSheet(vm: FeatureDetailVM, opts: FeatureView): SafeHtml {
  if (vm.commits.length === 0) return html`<p class="muted">${noCommitsYet(vm)}</p>`;
  const shown = opts.all ? vm.commits : vm.commits.slice(0, COMMIT_ROWS);
  return html`${commitList(shown)}${fold(opts, 'commits', vm.commits.length, shown.length, COMMIT_ROWS, ['line', 'lines'], null)}<p class="b-note">${COMMIT_LIST_NOTE}</p>`;
}

// --- Rail ------------------------------------------------------------------------

// Cost & activity, adaptive: a daily chart (5 or more active days) or a list
// of the days (fewer). The server draws it at a rail's width, so it's there
// without JavaScript; the browser draws the chart again at its real width,
// from the JSON payload (ui/feature-activity-svg.ts draws both).
const RAIL_WIDTH = 420;

function activity(vm: FeatureDetailVM, opts: FeatureView): SafeHtml {
  const payload: FeatureActivityPayload = {
    activeDays: vm.activeDays,
    dailySeries: vm.dailySeries,
    events: vm.events,
    featureKey: vm.featureKey,
    ...(opts.days ? { days: opts.days } : {}),
  };
  const chart = isFeatureChart(payload);
  const body = chart ? featureChartSvg(payload, RAIL_WIDTH) + featureLegendHtml(payload) : featureDaysHtml(payload);
  return html`<section class="card" aria-labelledby="act-h">
  <div class="rail-h"><h2 class="label" id="act-h">Cost &amp; activity</h2><span class="rail-aside">${vm.activeDays} active ${vm.activeDays === 1 ? 'day' : 'days'}</span></div>
  <div id="feature-activity" data-feature-activity${chart ? html` data-chart role="group" aria-label="${featureChartLabel(payload)}"` : null} style="width:100%">${raw(body)}</div>
  <script type="application/json" id="feature-activity-data">${raw(jsonForScriptTag(payload))}</script>
</section>`;
}

// Topics: part-to-whole bars, five rows at most with "Other".
function topics(vm: FeatureDetailVM): SafeHtml | null {
  if (vm.clusters.length === 0) return null;
  const denom = vm.totalUsd > 0 ? vm.totalUsd : 1;
  const sorted = [...vm.clusters].sort((a, b) => b.totalUsd - a.totalUsd);
  const CAP = 5;
  let shown = sorted;
  let other: { totalUsd: number; count: number } | null = null;
  if (sorted.length > CAP) {
    shown = sorted.slice(0, CAP - 1);
    const tail = sorted.slice(CAP - 1);
    other = { totalUsd: tail.reduce((s, c) => s + c.totalUsd, 0), count: tail.length };
  }
  const lead = shown[0]?.totalUsd || 1;
  const row = (name: string, usd: number) => {
    const w = Math.max(2, Math.min(100, (usd / lead) * 100));
    return html`<div class="fp-topic-row"><span class="fp-topic-name">${name}</span><span class="fp-topic-bar"><i style="${`width:${w.toFixed(1)}%`}"></i></span><span class="fp-topic-meta">${money(usd)} · ${Math.round((usd / denom) * 100)}%</span></div>`;
  };
  return html`<section class="card" aria-labelledby="topics-h">
  <div class="rail-h"><h2 class="label" id="topics-h">Topics</h2></div>
  ${shown.map((c) => row(c.name, c.totalUsd))}${other ? row(`Other · ${other.count}`, other.totalUsd) : null}
</section>`;
}

// --- Helpers ---------------------------------------------------------------------

function isGithubSlug(repo: string | null): repo is string {
  if (!repo) return false;
  if (repo.startsWith('local/')) return false;
  const parts = repo.split('/');
  return parts.length === 2 && parts[0]!.length > 0 && parts[1]!.length > 0;
}

// A rate under a dollar keeps its cents: "~$0" would read as free.
function perUnit(usd: number): string {
  return usd < 1 ? `$${usd.toFixed(2)}` : `$${usd.toFixed(0)}`;
}

function escapeText(s: string): string {
  return html`${s}`.value;
}
