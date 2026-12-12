import { PER_PR_METHOD_TEXT, PRICE_BASIS_TEXT, type PriceBasis } from '../../lib/attribution.js';
import type { TodayVM } from '../data/today.js';
import type { PrCost, RailFinding, RailFindings } from '../data/today-rail.js';
import { prKey } from '../data/feature-shipped.js';
import { countInWords, notFetched, notRecorded } from './honest.js';
import { prReceiptHref, usd } from './receipt.js';
import { escapeHtml } from './shell.js';
import { findingValue, glyphOf, setAsideButtons } from './finding-row.js';
import { openText } from '../lib/finding-words.js';

// Today's right-hand rail, under Running now: the findings worth a look and
// what shipped today, each PR with what it cost to make.

export { findingValue } from './finding-row.js';

/**
 * The findings card. On a session's page (`sessionId`) it is headed "Worth a
 * look here", and a finding's link to that same session is left off: you're
 * on it.
 */
/** `here`: the page's own path when the rail is a session's, feature's or
 *  project's; its findings then don't link back to it. */
export function renderRailFindings(f: RailFindings, opts: { here?: string } = {}): string {
  const here = opts.here ?? null;
  const title = here ? 'Worth a look here' : 'Findings';
  const aside = f.active === 0 || here
    ? ''
    : `<a class="rail-aside" href="/findings">${f.fresh > 0 ? `${f.fresh} new` : `${f.active} open`}</a>`;
  const body = f.items.length === 0
    ? '<p class="muted rail-empty">Nothing needs a look. The trail is calm.</p>'
    : f.items
        .map((a) => {
          const open = a.href && a.href !== here ? `<a href="${escapeHtml(a.href)}">${openText(a.href, a.sessions)}</a>` : '';
          return `<div class="find" data-anomaly-id="${a.id}">
        <span class="g" aria-hidden="true">${glyphOf(a.kind)}</span><span class="t">${escapeHtml(a.title)}</span>${findingValue(a)}
        ${a.detail ? `<span class="d">${escapeHtml(a.detail)}</span>` : ''}
        ${a.fix ? `<span class="d">${escapeHtml(a.fix)}</span>` : ''}
        <span class="acts">${open}<span class="acts-set">${setAsideButtons()}</span></span>
      </div>`;
        })
        .join('');
  const more = f.active > f.items.length
    ? `<div class="footer-link"><a href="/findings">All ${f.active} findings</a></div>`
    : '';
  return `<section class="card find-card" aria-labelledby="find-h">
    <div class="rail-h"><h2 class="label" id="find-h">${title}</h2>${aside}</div>
    ${body}
    ${more}
  </section>`;
}

const BASIS_SHORT: Record<PriceBasis, string> = {
  'list-price': 'list price on the day',
  'vendor-recorded': "the tool's recorded cost",
  mixed: "list price and the tool's recorded cost",
};

function clock(iso: string): string {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function repoName(repo: string): string {
  return repo.split('/').pop() || repo;
}

/** One sentence for the day's shipping, every count honest:
 *  "2 PRs merged and 5 commits. 1 PR open, not merged yet." */
export function shippedSentence(shipped: TodayVM['shipped']): string {
  const k = shipped.knowledge ?? { commits: null, prs: null };
  const merged = shipped.mergedCount ?? shipped.prCount;
  const prs = countInWords(merged, { one: 'PR merged', many: 'PRs merged', bare: 'PRs' }, k.prs, { capital: true });
  const commits = countInWords(shipped.commitCount, { one: 'commit', many: 'commits' }, k.commits);
  return `${prs} and ${commits}.${openTail(shipped.prCount - merged)}`;
}

/** " 1 PR open, not merged yet." after the sentence, when there are any. */
function openTail(open: number): string {
  return open > 0 ? ` ${open} ${open === 1 ? 'PR' : 'PRs'} open, not merged yet.` : '';
}

export function renderShippedToday(shipped: TodayVM['shipped'], costs: ReadonlyMap<string, PrCost>): string {
  const k = shipped.knowledge ?? { commits: null, prs: null };
  const merged = shipped.merged ?? [];
  const mergedCount = shipped.mergedCount ?? shipped.prCount;
  const open = shipped.prCount - mergedCount;
  const head = `<div class="rail-h"><h2 class="label" id="ship-h">Shipped today</h2></div>`;
  let body: string;
  if (mergedCount === 0 && shipped.commitCount === 0) {
    // Nothing to list: say why in one line, whether we looked or not.
    const why = k.commits?.kind === 'not-fetched'
      ? `Today's commits ${notFetched(k.commits.reason, 'not checked yet')}.`
      : k.commits?.kind === 'not-recorded'
        ? escapeHtml(`Not recorded: ${k.commits.reason}`)
        : 'Nothing shipped yet. The trail is still being walked.';
    body = `<p class="muted rail-empty">${why}${openTail(open)}</p>`;
  } else {
    const rows = merged.length > 0
      ? merged.map((p) => {
          const cost = costs.get(prKey(p.repo, p.number));
          const figure = cost
            ? `<span class="num">≈ ${usd(cost.usd)}</span>`
            : `<span class="ship-none">${notRecorded('No session spend joined to the commits in this PR.', 'cost unknown')}</span>`;
          const how = cost?.basis
            ? `Session-joined: ${PER_PR_METHOD_TEXT}. Priced at ${PRICE_BASIS_TEXT[cost.basis]}.`
            : `Session-joined: ${PER_PR_METHOD_TEXT}.`;
          const basis = cost?.basis ? `joined by session, ${BASIS_SHORT[cost.basis]}` : 'joined by session';
          return `<li>
        <a href="${escapeHtml(prReceiptHref(p.repo, p.number))}"><b>#${p.number} ${escapeHtml(p.title)}</b></a>${figure}
        <span class="basis">${escapeHtml(repoName(p.repo))} · merged ${clock(p.at)} · <span class="hv" tabindex="0" data-why="${escapeHtml(how)}">${escapeHtml(basis)}</span></span>
      </li>`;
        })
      : shipped.items
          .filter((i) => i.kind === 'commit')
          .map((i) => `<li class="ship-commit"><span>${escapeHtml(i.title)}</span></li>`);
    body = `<p class="ship-sum">${shippedSentence(shipped)}</p>
    <ul class="ship-list">${rows.join('')}</ul>`;
  }
  return `<section class="card shipped-card" aria-labelledby="ship-h">
    ${head}
    ${body}
  </section>`;
}
