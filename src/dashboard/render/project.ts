import { TOOL_NAMES, untitledReason } from '../lib/other-tools.js';
import type { ProjectDetailVM } from '../data/project.js';
import type { BranchLifecycle } from '../data/branches.js';
import type { RailFindings } from '../data/today-rail.js';
import { paint, shadeForFeature } from '../lib/feature-colors.js';
import { isoDayLong } from '../ui/day-label.js';
import { money } from '../ui/day-trail-svg.js';
import { html, raw, type SafeHtml } from '../ui/html.js';
import { COMMIT_LIST_NOTE, commitList, monthDay } from './commit-list.js';
import { columns, delta, figures, folder, masthead, pickTab, type FolderTab } from './entity.js';
import { inferred, notRecorded } from './honest.js';
import { prReceiptHref, receiptLink, sessionReceiptHref, shortTitle } from './receipt.js';
import { renderSparkline } from './sparkline.js';
import { renderRailFindings } from './today-rail.js';
import { renderVelocityChart } from './velocity.js';

// A project on the entity template (render/entity.ts): what it is and where
// most of it went, its figures, its daily cost, then folder tabs (its
// features, its branches and commits, its sessions, its PRs) beside a rail
// of what's worth a look and what isn't attributed yet.

export const PROJECT_TABS = ['features', 'branches', 'sessions', 'prs'] as const;
export type ProjectTab = (typeof PROJECT_TABS)[number];

export function projectTab(v: unknown): ProjectTab {
  return pickTab(v, PROJECT_TABS, 'features');
}

export type ProjectPageView = {
  vm: ProjectDetailVM;
  tab: ProjectTab;
  // Every row of the open sheet, not its first few.
  all: boolean;
  findings: RailFindings;
};

/** Rows a sheet shows before its fold. */
export const SHEET_ROWS = 10;

// Glyphs for a feature's lifecycle status, a distinct mark per state: an
// open waypoint (opened), a check (closed: a PR merged), a resting moon (stale).
export const FEATURE_STATUS: Record<'opened' | 'closed' | 'stale', { glyph: string; label: string }> = {
  opened: { glyph: '◇', label: 'opened' },
  closed: { glyph: '✓', label: 'closed' },
  stale: { glyph: '☾', label: 'stale' },
};

export function renderProject(v: ProjectPageView): string {
  const vm = v.vm;
  const here = `/project/${encodeURIComponent(vm.projectKey)}`;
  // Canonical color from the VM; never re-resolve locally, or this page
  // could disagree with Spend and the menu bar when hue rotation kicks in.
  return html`<div class="ent-page project-page" data-project-key="${vm.projectKey}" data-project-color="${vm.color}">
  ${mast(vm)}
  ${figs(vm)}
  ${velocity(vm)}
  ${columns(
    [folder('Project detail', tabs(v), tabNote(v), sheet(v))],
    [v.findings.items.length > 0 ? raw(renderRailFindings(v.findings, { here })) : null, unattributed(vm)]
  )}
</div>`.value;
}

function windowDays(vm: ProjectDetailVM): number {
  return vm.dailySeries.length;
}

function tabHref(v: ProjectPageView, tab: ProjectTab, extra: Record<string, string> = {}): string {
  const q = new URLSearchParams({ days: String(windowDays(v.vm)), ...(tab === 'features' ? {} : { tab }), ...extra });
  return `?${q.toString()}#detail`;
}

// --- Masthead and figures ------------------------------------------------------

function where(projectKey: string): string {
  if (projectKey.startsWith('repo:')) return projectKey.slice(5);
  if (projectKey.startsWith('local:')) return 'a local repo';
  return 'work outside a repo';
}

function mast(vm: ProjectDetailVM): SafeHtml {
  const top = vm.features[0];
  const share = top && vm.totalUsd > 0 ? Math.round((top.totalUsd / vm.totalUsd) * 100) : 0;
  const deck = top && vm.features.length > 1
    ? html`<p class="deck">The most went to <a href="${featureHref(top.featureKey, vm)}">${top.featureName || top.featureKey}</a>: ${money(top.totalUsd)}, ${share}% of it.</p>`
    : null;
  return masthead({
    meta: html`Project · ${where(vm.projectKey)} · last ${windowDays(vm)} days <span class="est">estimated</span>`,
    title: html`${vm.projectName}`,
    deck,
  });
}

function featureHref(featureKey: string, vm: ProjectDetailVM): string {
  return `/feature/${encodeURIComponent(featureKey)}?days=${windowDays(vm)}`;
}

function figs(vm: ProjectDetailVM): SafeHtml {
  const win = windowDays(vm);
  const counts = { opened: 0, closed: 0, stale: 0 };
  for (const f of vm.features) counts[f.status]++;
  const featureNote = [
    counts.closed > 0 ? `${counts.closed} shipped` : '',
    counts.opened > 0 ? `${counts.opened} open` : '',
    counts.stale > 0 ? `${counts.stale} gone quiet` : '',
  ].filter(Boolean).join(', ');
  const merged = vm.prs.filter((p) => p.state === 'merged').length;
  const open = vm.prs.filter((p) => p.state === 'open').length;
  const prNote = vm.prs.length === 0
    ? 'no PRs linked'
    : [merged > 0 ? `${merged} ${merged === 1 ? 'PR' : 'PRs'} merged` : '', open > 0 ? `${open} open` : ''].filter(Boolean).join(', ') || 'no PRs merged';
  return figures('Project figures', [
    {
      k: 'Cost',
      v: raw(receiptLink(`/receipt/project/${encodeURIComponent(vm.projectKey)}?days=${win}`, money(vm.totalUsd))),
      note: delta(vm.totalUsd, vm.priorUsd, vm.priorActiveDays, `the ${win} days before`),
    },
    {
      k: 'Per day',
      v: money(vm.avgUsdPerDay),
      note: vm.peakDay ? `the most was ${money(vm.peakDay.totalUsd)}, on ${monthDay(vm.peakDay.date)}` : null,
    },
    { k: 'Features', v: vm.featureCount.toLocaleString('en-US'), note: featureNote || null },
    { k: 'Sessions', v: vm.sessionCount.toLocaleString('en-US'), note: prNote },
  ]);
}

// --- Daily cost ----------------------------------------------------------------

function velocity(vm: ProjectDetailVM): SafeHtml | null {
  if (vm.dailySeries.length === 0 || vm.totalUsd <= 0) return null;
  const ws = vm.weekStats;
  const chart = renderVelocityChart({
    days: vm.dailySeries.map((d) => ({ date: d.date, total: d.total })),
    color: vm.color,
    peakDate: vm.peakDay?.date ?? null,
    label: `Daily cost, last ${windowDays(vm)} days`,
  });
  const week = (k: string, now: number, prior: number, priorDays: number, before: string) => {
    const d = delta(now, prior, priorDays, before);
    return html`<div class="vel-week"><dt>${k}</dt><dd><b>${money(now)}</b>${d ? html` <span class="vel-delta">${d}</span>` : null}</dd></div>`;
  };
  return html`<section class="card vel-card" aria-labelledby="vel-h">
  <div class="rail-h"><h2 class="label" id="vel-h">Daily cost</h2><span class="rail-aside">last ${windowDays(vm)} days</span></div>
  <div class="vel-chart">${raw(chart)}</div>
  <dl class="vel-weeks">
    ${week('This week', ws.thisWeekUsd, ws.lastWeekUsd, ws.lastWeekDays, 'last week')}
    ${week('Last week', ws.lastWeekUsd, ws.priorWeekUsd, ws.priorWeekDays, 'the week before')}
  </dl>
</section>`;
}

// --- Folder ----------------------------------------------------------------------

function tabs(v: ProjectPageView): FolderTab[] {
  const vm = v.vm;
  const items: Array<[ProjectTab, string, number | null]> = [
    ['features', 'Features', vm.features.length],
    ['branches', 'Branches', vm.branchGraph?.branches.length ?? 0],
    ['sessions', 'Sessions', vm.sessions.length],
    ['prs', 'PRs', vm.prs.length],
  ];
  return items.map(([t, text, n]) => ({ href: tabHref(v, t), text, n, current: t === v.tab }));
}

function tabNote(v: ProjectPageView): SafeHtml | null {
  switch (v.tab) {
    case 'features':
      return html`Most spent first`;
    case 'branches':
      return html`Most spent first`;
    case 'sessions':
      return html`Most expensive first`;
    case 'prs':
      return html`Open first, then the latest merged`;
  }
}

function sheet(v: ProjectPageView): SafeHtml {
  switch (v.tab) {
    case 'features':
      return featuresSheet(v.vm);
    case 'branches':
      return branchesSheet(v.vm);
    case 'sessions':
      return sessionsSheet(v);
    case 'prs':
      return prsSheet(v);
  }
}

function fold(v: ProjectPageView, total: number, shown: number, noun: [string, string], restUsd: number | null): SafeHtml | null {
  if (total > shown) {
    const rest = total - shown;
    return html`<div class="b-fold"><span>${rest} more ${rest === 1 ? noun[0] : noun[1]}${restUsd !== null ? `, ${money(restUsd)}` : ''}</span><a href="${tabHref(v, v.tab, { all: '1' })}">Show all ${total}</a></div>`;
  }
  if (v.all && total > SHEET_ROWS) {
    return html`<div class="b-fold"><span>All ${total} ${noun[1]}</span><a href="${tabHref(v, v.tab)}">Show the first ${SHEET_ROWS}</a></div>`;
  }
  return null;
}

// Features: the folded list the project page has always had, each a magnitude
// bar (width: share of the leader; label: share of the total).
const FEATURE_FOLD_USD = 10;

function featuresSheet(vm: ProjectDetailVM): SafeHtml {
  if (vm.features.length === 0) return html`<p class="muted">No features in this window.</p>`;
  const denom = vm.totalUsd > 0 ? vm.totalUsd : 1;
  const leader = vm.features[0]!.totalUsd || 1;
  // Rows of $10 or more stay open; if that leaves fewer than 5, the top 8 do.
  let visible = vm.features.filter((f) => f.totalUsd >= FEATURE_FOLD_USD).length;
  if (visible < 5) visible = Math.min(8, vm.features.length);
  const head = vm.features.slice(0, visible);
  const tail = vm.features.slice(visible);

  const row = (f: ProjectDetailVM['features'][number], i: number): SafeHtml => {
    const share = Math.round((f.totalUsd / denom) * 100);
    const barPct = Math.max((f.totalUsd / leader) * 100, 1.5);
    const shade = shadeForFeature(vm.color, f.featureKey);
    const rawName = f.featureName || f.featureKey;
    const name = rawName.length > 40 ? `${rawName.slice(0, 39)}…` : rawName;
    const st = FEATURE_STATUS[f.status] ?? FEATURE_STATUS.opened;
    // The row says its name, spend and share already; a title adds the name
    // only when it's been shortened. (No tip on the bar: it would add nothing.)
    const title = name !== rawName && !f.provenance?.inferred ? html` title="${rawName}"` : null;
    return html`<a class="pfeat-row" href="${featureHref(f.featureKey, vm)}"${title}>
  <span class="pfeat-rank">${i + 1}</span>
  <span class="pfeat-name"><span class="${`pfeat-status pfeat-status-${f.status}`}" title="${st.label}" aria-label="${st.label}">${st.glyph}</span>${f.provenance?.inferred ? raw(inferred(escapeText(name), f.provenance.how, { inLink: true })) : name}</span>
  <span class="pfeat-meta">${f.sessionCount} sess · last ${monthDay(f.lastActive)}</span>
  <span class="pfeat-barline">
    <span class="pfeat-track"><span class="pfeat-fill" style="${`width:${barPct.toFixed(1)}%;${paint('background', shade)}`}"></span></span>
    <span class="pfeat-amt">${raw(receiptLink(`/receipt/feature/${encodeURIComponent(f.featureKey)}?days=${windowDays(vm)}`, `<b>${escapeText(money(f.totalUsd))}</b>`, { nested: true }))} · ${share}%</span>
  </span>
</a>`;
  };

  let tailBlock: SafeHtml | null = null;
  if (tail.length > 0) {
    const sum = tail.reduce((s, f) => s + f.totalUsd, 0);
    const label = tail.every((f) => f.totalUsd < FEATURE_FOLD_USD)
      ? `+ ${tail.length} more under $${FEATURE_FOLD_USD} · ${money(sum)} total`
      : `+ ${tail.length} more · ${money(sum)} total`;
    tailBlock = html`<button class="tail-toggle" type="button" data-tail-toggle aria-expanded="false"><span class="tail-toggle-label">${label}</span><span class="tail-toggle-caret">›</span></button>
<div class="tail-body" hidden>${tail.map((f, i) => row(f, visible + i))}</div>`;
  }
  return html`<div class="pfeat-list">${head.map((f, i) => row(f, i))}</div>${tailBlock}<p class="b-note">◇ open · ✓ a PR merged · ☾ quiet for a while. A cost opens its receipt.</p>`;
}

// Branches: the branch table, then the latest work its sessions committed.
function branchesSheet(vm: ProjectDetailVM): SafeHtml {
  const branches = (vm.branchGraph?.branches ?? []).slice().sort((a, b) => b.totalUsd - a.totalUsd);
  const table = branches.length > 0 ? branchTable(branches) : html`<p class="muted">No branches touched ${vm.projectName} in this window.</p>`;
  const list = commitList(vm.commits, { heading: 'Latest commits' });
  return html`${table}${list}${list ? html`<p class="b-note">${COMMIT_LIST_NOTE}</p>` : null}`;
}

const BRANCH_ROWS = 10;

function branchTable(branches: BranchLifecycle[]): SafeHtml {
  const leader = branches[0]?.totalUsd || 1;
  const row = (b: BranchLifecycle): SafeHtml => {
    const barPct = Math.max((b.totalUsd / leader) * 100, 1.2);
    const last = monthDay((b.mergedAt || b.lastEventAt).slice(0, 10));
    const inner = html`<span class="bwork-dot"></span>
  <span class="bwork-name">${b.branch}${b.status === 'merged' ? html`<span class="bwork-tick" aria-label="merged">✓</span>` : null}</span>
  <span class="bwork-last">last ${last}</span>
  <span class="bwork-spend"><span class="bwork-bar"><span class="bwork-fill" style="${`width:${barPct.toFixed(1)}%`}"></span></span><span class="bwork-amt">${money(b.totalUsd)}</span></span>
  <span class="bwork-sess">${b.sessionCount}</span>`;
    // A branch that maps to a feature opens that feature's page.
    const cls = `bwork-row bwork-${b.status}`;
    return b.featureKey
      ? html`<a class="${cls}" href="${`/feature/${encodeURIComponent(b.featureKey)}`}">${inner}</a>`
      : html`<div class="${cls}">${inner}</div>`;
  };
  const tail = branches.slice(BRANCH_ROWS);
  const tailBlock = tail.length > 0
    ? html`<button class="tail-toggle" type="button" data-tail-toggle aria-expanded="false"><span class="tail-toggle-label">+ ${tail.length} more · ${money(tail.reduce((s, b) => s + b.totalUsd, 0))} total</span><span class="tail-toggle-caret">›</span></button>
<div class="tail-body" hidden>${tail.map(row)}</div>`
    : null;
  return html`<div class="bwork">
  <div class="bwork-head"><span></span><span class="bwork-hlabel-l">Branch</span><span class="bwork-hlabel-l">Last active</span><span class="bwork-hlabel">Spend</span><span class="bwork-hlabel">Sessions</span></div>
  ${branches.slice(0, BRANCH_ROWS).map(row)}
  ${tailBlock}
</div>`;
}

function sessionsSheet(v: ProjectPageView): SafeHtml {
  const vm = v.vm;
  if (vm.sessions.length === 0) return html`<p class="muted">No sessions in this window.</p>`;
  const all = [...vm.sessions].sort((a, b) => b.cost - a.cost);
  const shown = v.all ? all : all.slice(0, SHEET_ROWS);
  const rows = shown.map((s) => {
    const title = s.title
      ? html`<a href="${`/session/${encodeURIComponent(s.sessionId)}`}">${shortTitle(s.title, 90)}</a>`
      : html`<a href="${`/session/${encodeURIComponent(s.sessionId)}`}">${raw(s.tool ? notRecorded(untitledReason(s.tool), `${TOOL_NAMES[s.tool]} session`) : notRecorded('Claude Code wrote no title for this session.', 'Untitled session'))}</a>`;
    return html`<tr><td><span class="b-name"><span>${title}<span class="b-sub">${monthDay(s.date)} · ${s.sessionId.slice(0, 8)}</span></span></span></td><td class="r">${raw(receiptLink(sessionReceiptHref(s.sessionId), escapeText(money(s.cost))))}</td></tr>`;
  });
  const restUsd = all.slice(shown.length).reduce((a, s) => a + s.cost, 0);
  return html`<table class="b-ledger">
  <caption class="sr-only">This project's sessions, most expensive first</caption>
  <thead><tr><th scope="col">Session</th><th scope="col" class="r">Cost</th></tr></thead>
  <tbody>${rows}</tbody>
</table>${fold(v, all.length, shown.length, ['session', 'sessions'], restUsd)}<p class="b-note">A session's whole cost, work it did elsewhere included, so these can add up to more than the project's.</p>`;
}

function prsSheet(v: ProjectPageView): SafeHtml {
  const vm = v.vm;
  if (vm.prs.length === 0) return html`<p class="muted">No PRs linked to this project's sessions in this window.</p>`;
  const shown = v.all ? vm.prs : vm.prs.slice(0, SHEET_ROWS);
  const rows = shown.map((p) => {
    const title = p.url
      ? html`<a href="${p.url}" target="_blank" rel="noopener">#${p.prNumber}</a> ${p.title}`
      : html`#${p.prNumber} ${p.title}`;
    const cost = p.usd !== null
      ? raw(receiptLink(prReceiptHref(p.repo, p.prNumber, { days: windowDays(vm) }), escapeText(money(p.usd))))
      : html`<span class="muted">—</span>`;
    return html`<tr><td><span class="b-name"><span>${title}<span class="b-sub">${p.repo}${p.mergedAt ? ` · merged ${monthDay(p.mergedAt)}` : ''}</span></span></span></td><td><span class="${`pill${p.state === 'merged' ? '' : ' idle'}`}">${p.state}</span></td><td class="r">${cost}</td></tr>`;
  });
  return html`<table class="b-ledger">
  <caption class="sr-only">This project's PRs</caption>
  <thead><tr><th scope="col">PR</th><th scope="col">State</th><th scope="col" class="r">Cost to make</th></tr></thead>
  <tbody>${rows}</tbody>
</table>${fold(v, vm.prs.length, shown.length, ['PR', 'PRs'], null)}<p class="b-note">What a merged PR cost to make: the spend of the sessions that made its commits, up to each commit and its merge. A dash means it hasn't merged, or no commit links it to a session.</p>`;
}

// --- Rail ----------------------------------------------------------------------

function unattributed(vm: ProjectDetailVM): SafeHtml | null {
  const u = vm.unattributed;
  if (!u) return null;
  // A muted grey line, not the project's hue: reconciling, not spend. Its
  // crosshair steps the days; the group around it is what the keyboard reaches.
  const svg = renderSparkline({
    points: u.sparkline.map((p) => ({ date: p.date, totalUsd: p.usd })),
    color: 'var(--color-stripe-fg)',
    width: 220,
    height: 40,
    tip: (p) => ({ h: isoDayLong(p.date), rows: [[money(p.totalUsd), 'not on a feature']] }),
  });
  return html`<section class="card wr-unatt" aria-labelledby="unatt-h">
  <div class="rail-h"><h2 class="label" id="unatt-h">Not on a feature yet</h2><span class="rail-aside">${money(u.totalUsd)}</span></div>
  <p class="wr-unatt-text">Spend on the main branch that no feature claims yet. <code>infer-mainline</code> sorts it into features.</p>
  <div class="wr-unatt-spark" data-chart role="group" aria-label="Not on a feature yet, by day">${raw(svg)}</div>
  <button class="unatt-cta" type="button" data-project-cta>Run <code>tokentrail infer-mainline</code></button>
  <div class="unatt-cta-status" role="status" aria-live="polite" hidden></div>
</section>`;
}

// --- Helpers ---------------------------------------------------------------------

function escapeText(s: string): string {
  return html`${s}`.value;
}