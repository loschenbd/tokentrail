import type { FeatureDetailVM } from '../data/feature.js';
import { COST_PER_PR_CAVEAT, type CostPerPr } from '../data/pr-receipts.js';
import type { PrStanding } from '../../lib/attribution.js';
import { escapeHtml, jsonForScriptTag } from './shell.js';
import { colorFor, STRIPED_SENTINEL } from '../lib/feature-colors.js';
import { honestCount, inferred, notFetched, notRecorded } from './honest.js';
import { sessionCommitsUnknown } from '../data/shipped-state.js';
import { prReceiptHref, receiptLink, sessionReceiptHref } from './receipt.js';

// Same lifecycle glyphs as the project page (◇ opened / ✓ closed / ☾ stale).
const FEATURE_STATUS: Record<FeatureDetailVM['status'], { glyph: string; label: string }> = {
  opened: { glyph: '◇', label: 'opened' },
  closed: { glyph: '✓', label: 'closed' },
  stale: { glyph: '☾', label: 'stale' },
};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function monthDay(iso: string | null): string {
  if (!iso) return '';
  const d = iso.slice(0, 10).split('-');
  if (d.length !== 3) return '';
  const m = Number(d[1]) - 1;
  return `${MONTHS[m] ?? ''} ${Number(d[2])}`.trim();
}

export function renderFeature(vm: FeatureDetailVM, opts: { widenedFrom?: number; days?: number } = {}): string {
  const color = colorFor(vm.featureKey);
  const swatch = color === STRIPED_SENTINEL
    ? '<span class="swatch swatch--striped" style="vertical-align:middle"></span>'
    : `<span class="swatch" style="background:${color};vertical-align:middle"></span>`;
  const st = FEATURE_STATUS[vm.status];

  return `
<div class="fp-page">

  ${renderHeader(vm, swatch, st, opts)}

  <div class="fp-grid">
    <div class="fp-main">
      ${renderShipped(vm, opts.days)}
      ${renderLedger(vm, opts.days)}
    </div>
    <div class="fp-rail">
      ${renderActivity(vm)}
      ${renderTopics(vm)}
    </div>
  </div>
</div>
  `;
}

// ① Statement header — computed stats, honest efficiency chips, no fake delta.
function renderHeader(
  vm: FeatureDetailVM,
  swatch: string,
  st: { glyph: string; label: string },
  opts: { widenedFrom?: number; days?: number }
): string {
  const days = opts.days;
  const chips: string[] = [];
  // `v` is HTML: counts may carry an honest-state marker.
  const chip = (v: string, k: string, eff = false) =>
    `<span class="fp-chip${eff ? ' fp-chip-eff' : ''}"><b>${v}</b><span class="fp-chip-k">${k}</span></span>`;
  const { commits: commitsUnknown, prs: prsUnknown } = vm.knowledge;
  chips.push(chip(honestCount(vm.mergedPrCount, prsUnknown), vm.mergedPrCount === 1 ? 'PR shipped' : 'PRs shipped'));
  chips.push(chip(honestCount(vm.commitCount, commitsUnknown), vm.commitCount === 1 ? 'commit' : 'commits'));
  if (vm.releaseCount > 0) chips.push(chip(String(vm.releaseCount), vm.releaseCount === 1 ? 'release' : 'releases'));
  chips.push(chip(String(vm.sessionCount), vm.sessionCount === 1 ? 'session' : 'sessions'));
  // A per-PR cost over an incomplete PR count would overstate it.
  const cpp = vm.costPerPr && vm.costPerPr.medianUsd !== null && !prsUnknown ? vm.costPerPr : null;
  if (cpp) chips.push(chip(`~${perUnit(cpp.medianUsd!)}`, 'median / PR', true));
  if (vm.costPerCommit !== null && !commitsUnknown) chips.push(chip(`~${perUnit(vm.costPerCommit)}`, '/ commit', true));

  const p = vm.provenance;
  const name = p?.inferred ? inferred(escapeHtml(vm.featureName), p.how) : `<span>${escapeHtml(vm.featureName)}</span>`;
  const notes: string[] = [];
  if (opts.widenedFrom && opts.days) {
    notes.push(`No spend on this feature in the last ${opts.widenedFrom} days, so this shows the last ${opts.days}.`);
  }
  if (p?.inferred) notes.push(p.how);
  const note = notes.length > 0 ? `<div class="fp-note">${notes.map((n) => escapeHtml(n)).join('<br>')}</div>` : '';
  // The cost per PR never shows without its method, price basis and coverage.
  const perPr = cpp ? `<div class="fp-note fp-per-pr">${escapeHtml(perPrLabel(cpp))}</div>` : '';

  const delta = vm.deltaPct === null
    ? ''
    : `<span class="fp-delta ${vm.deltaPct >= 0 ? 'up' : 'down'}">${vm.deltaPct >= 0 ? '▲' : '▼'} ${Math.abs(vm.deltaPct)}% vs prior</span>`;

  return `
  <div class="card fp-header">
    <div class="fp-eyebrow">${escapeHtml(vm.featureKey)}${vm.branches.length === 0 ? '' : ' · ' + vm.branches.map((b) => escapeHtml(b)).join(', ')}</div>
    <div class="fp-name">${swatch}${name}<span class="fp-status fp-status-${vm.status}" aria-label="${st.label}" title="${st.label}">${st.glyph}</span></div>
    <div class="fp-total">${days ? receiptLink(`/receipt/feature/${encodeURIComponent(vm.featureKey)}?days=${days}`, `$${vm.totalUsd.toFixed(0)}`) : `$${vm.totalUsd.toFixed(0)}`}<span class="fp-est">estimated</span>${delta}</div>
    <div class="fp-chips">${chips.join('')}</div>
    ${perPr}
    ${note}
  </div>`;
}

// ② What shipped — merged PRs grouped under their release, newest first.
// `days` (the page's window) turns PR costs into receipt links.
function renderShipped(vm: FeatureDetailVM, days?: number): string {
  if (vm.releases.length === 0) {
    const k = vm.knowledge.commits;
    const empty = !k
      ? 'No commits in this window.'
      : k.kind === 'not-recorded'
        ? `Not recorded: ${k.reason}`
        : `Commits not fetched yet: ${k.reason}`;
    return `
  <div class="card">
    <div class="label">What shipped</div>
    <div class="muted">${escapeHtml(empty)}</div>
  </div>`;
  }
  const range = shippedRange(vm);
  const groups = vm.releases.map((r) => {
    const tag = r.version
      ? `<span class="fp-rel-tag">${escapeHtml(r.version)}</span>`
      : `<span class="fp-rel-tag fp-rel-unreleased">Unreleased</span>`;
    const meta = [monthDay(r.date), r.changeCommitCount > 0 ? `${r.changeCommitCount} commit${r.changeCommitCount === 1 ? '' : 's'}` : '']
      .filter(Boolean)
      .join(' · ');
    const prs = r.prs
      .map((p) => {
        const cost = p.estUsd != null && p.estUsd > 0
          ? days
            ? receiptLink(prReceiptHref(p.repo, p.prNumber, { featureKey: vm.featureKey, days }), escapeHtml(receiptUsd(p.estUsd)), { nested: !!p.url, cls: 'fp-pr-cost' })
            : `<span class="fp-pr-cost" title="Estimated spend that led to this PR">${escapeHtml(receiptUsd(p.estUsd))}</span>`
          : '';
        const inner = `<span class="fp-pr-num">#${p.prNumber}</span><span class="fp-pr-title">${escapeHtml(p.title)}</span>${cost}${standingMark(p.standing, vm.costPerPr?.survivalDays)}<span class="fp-badge-merged">merged</span>`;
        return p.url
          ? `<a class="fp-pr-row" href="${escapeHtml(p.url)}" target="_blank" rel="noopener">${inner}</a>`
          : `<div class="fp-pr-row">${inner}</div>`;
      })
      .join('');
    // "(no PR)" only once GitHub was asked; otherwise say the lookup is pending.
    const prsUnknown = vm.knowledge.prs;
    const noPr = !prsUnknown
      ? '(no PR)'
      : prsUnknown.kind === 'not-recorded'
        ? `(PR ${notRecorded(prsUnknown.reason, 'not recorded')})`
        : `(PR ${notFetched(prsUnknown.reason, 'not looked up')})`;
    const extra = r.prs.length === 0 && r.changeCommitCount > 0
      ? `<div class="fp-rel-extra">${r.changeCommitCount} change commit${r.changeCommitCount === 1 ? '' : 's'} ${noPr}</div>`
      : '';
    return `
      <div class="fp-rel-group">
        <div class="fp-rel-head">${tag}<span class="fp-rel-line"></span><span class="fp-rel-meta">${escapeHtml(meta)}</span></div>
        ${prs}${extra}
      </div>`;
  });
  return `
  <div class="card">
    <div class="label">What shipped${range ? ` <span class="fp-zone-note">${escapeHtml(range)}</span>` : ''}</div>
    ${groups.join('')}
    ${renderReceiptNote(vm)}
  </div>`;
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
function standingMark(s: PrStanding | null | undefined, days = 14): string {
  if (!s || s.outcome === 'survived') return '';
  const mark = (word: string, why: string) => `<span class="muted" title="${escapeHtml(why)}">${word}</span>`;
  if (s.outcome === 'settling') {
    const when = s.daysIn === null ? 'Merged' : s.daysIn === 0 ? 'Merged today' : `Merged ${s.daysIn} day${s.daysIn === 1 ? '' : 's'} ago`;
    return mark('new', `${when}; the cost per PR counts it after ${days} days.`);
  }
  if (s.outcome === 'reverted') return mark('reverted', `Reverted after merge${s.revertedBy ? ` by ${s.revertedBy.slice(0, 8)}` : ''}; not in the cost per PR.`);
  return mark('revert', 'This PR reverts another; not in the cost per PR.');
}

// How the per-PR figures were cut, and where the rest of the spend went.
function renderReceiptNote(vm: FeatureDetailVM): string {
  const r = vm.receipt;
  const c = vm.costPerPr;
  const anyPrCost = vm.releases.some((g) => g.prs.some((p) => (p.estUsd ?? 0) > 0));
  if (!r || (!anyPrCost && r.notShippedUsd <= 0 && r.otherCommitsUsd <= 0)) return '';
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
  return `<div class="fp-receipt">${escapeHtml(parts.join(' '))}</div>`;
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

// ③ Cost & activity — adaptive: client renders a full daily chart (≥5 active
// days) or an event strip (sparse). Data handed off as a JSON payload.
function renderActivity(vm: FeatureDetailVM): string {
  const payload = { activeDays: vm.activeDays, dailySeries: vm.dailySeries, events: vm.events };
  return `
  <div class="card">
    <div class="label">Cost &amp; activity</div>
    <div id="feature-activity" data-feature-activity style="width:100%"></div>
    <script type="application/json" id="feature-activity-data">${jsonForScriptTag(payload)}</script>
  </div>`;
}

// ④ Sessions ledger — trace-waterfall rows, collapsed, expand → commits + PRs.
function renderLedger(vm: FeatureDetailVM, days?: number): string {
  if (vm.sessions.length === 0) {
    return `
  <div class="card">
    <div class="label">Sessions</div>
    <div class="muted">No sessions in window.</div>
  </div>`;
  }
  const denom = vm.totalUsd > 0 ? vm.totalUsd : 1;
  const rows = vm.sessions
    .map((s, i) => {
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
      const meta = [escapeHtml(monthDay(s.date)), commitsPart, prsPart, escapeHtml(s.sessionId.slice(0, 8))]
        .filter(Boolean)
        .join(' · ');
      const title = s.title
        ? escapeHtml(s.title.slice(0, 140))
        : s.copilot
          ? notRecorded('Copilot sessions come in without a title.', 'Copilot session')
          : notRecorded('Claude Code wrote no title for this session.', '(no title)');
      return `
        <div class="fp-ses-row" id="session-${escapeHtml(s.sessionId)}" data-expand-target="${detailsId}">
          <div class="fp-ses-main"><span class="fp-ses-caret">▶</span><span class="fp-ses-title">${title}</span></div>
          <div class="fp-ses-amt">${days ? receiptLink(sessionReceiptHref(s.sessionId, { featureKey: vm.featureKey, days }), `$${s.cost.toFixed(s.cost < 1 ? 2 : 0)}`) : `$${s.cost.toFixed(0)}`}</div>
          <div class="fp-ses-bar-wrap"><div class="fp-ses-bar"><i style="width:${pct.toFixed(1)}%"></i></div><span class="fp-ses-meta">${meta}</span></div>
        </div>
        <div class="fp-ses-detail" id="${detailsId}">
          ${renderCommitsBlock(s.commits)}
          ${renderPrsBlock(s.prs)}
          ${s.commits.length === 0 && s.prs.length === 0 ? '<div class="muted">No commits or PRs linked to this session.</div>' : ''}
        </div>`;
    })
    .join('');
  const note = vm.sessions.length > 1
    ? `<div class="fp-rel-extra" style="padding-left:10px">Bar = share of the $${vm.totalUsd.toFixed(0)} feature total; session cost is what it spent on this feature.</div>`
    : '';
  return `
  <div class="card">
    <div class="label">Sessions <span class="fp-zone-note">ranked by cost</span></div>
    ${rows}
    ${note}
  </div>`;
}

// ⑤ Topics — part-to-whole, horizontal bars, capped at 5 rows + "Other".
function renderTopics(vm: FeatureDetailVM): string {
  if (vm.clusters.length === 0) return '';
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
  const lead = shown[0]?.totalUsd ?? 1;
  const rows = shown.map((c) => topicRow(c.name, c.totalUsd, c.totalUsd / (lead || 1), c.totalUsd / denom));
  if (other) {
    rows.push(topicRow(`Other · ${other.count}`, other.totalUsd, other.totalUsd / (lead || 1), other.totalUsd / denom));
  }
  return `
  <div class="card">
    <div class="label">Topics</div>
    ${rows.join('')}
  </div>`;
}

function topicRow(name: string, usd: number, widthFrac: number, shareFrac: number): string {
  const w = Math.max(2, Math.min(100, widthFrac * 100));
  return `
    <div class="fp-topic-row">
      <span class="fp-topic-name">${escapeHtml(name)}</span>
      <span class="fp-topic-bar"><i style="width:${w.toFixed(1)}%"></i></span>
      <span class="fp-topic-meta">$${usd.toFixed(0)} · ${Math.round(shareFrac * 100)}%</span>
    </div>`;
}

function isGithubSlug(repo: string | null): repo is string {
  if (!repo) return false;
  if (repo.startsWith('local/')) return false;
  const parts = repo.split('/');
  return parts.length === 2 && parts[0]!.length > 0 && parts[1]!.length > 0;
}

function renderCommitsBlock(commits: FeatureDetailVM['sessions'][number]['commits']): string {
  if (commits.length === 0) return '';
  return `<div class="fp-sub-label">Commits</div>` + commits
    .map((c) => {
      const shaShort = c.sha.slice(0, 8);
      const url = isGithubSlug(c.repo) ? `https://github.com/${c.repo}/commit/${c.sha}` : null;
      const sha = url
        ? `<a class="fp-sha" href="${escapeHtml(url)}" target="_blank" rel="noopener">${shaShort}</a>`
        : `<span class="fp-sha">${shaShort}</span>`;
      return `<div class="fp-commit-row">${sha} <span class="fp-commit-subject">${escapeHtml(c.subject)}</span></div>`;
    })
    .join('');
}

function renderPrsBlock(prs: FeatureDetailVM['sessions'][number]['prs']): string {
  if (prs.length === 0) return '';
  return `<div class="fp-sub-label">Pull Requests</div>` + prs
    .map(
      (p) => `<div class="fp-commit-row"><a class="fp-sha" href="${escapeHtml(p.url)}" target="_blank" rel="noopener">#${p.prNumber}</a> <span class="fp-commit-subject">${escapeHtml(p.title)}</span> <span class="muted">[${escapeHtml(p.state)}]</span></div>`
    )
    .join('');
}

// A rate under a dollar keeps its cents: "~$0" would read as free.
function perUnit(usd: number): string {
  return usd < 1 ? `$${usd.toFixed(2)}` : `$${usd.toFixed(0)}`;
}
