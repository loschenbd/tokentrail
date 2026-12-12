// "Where it went": a cost split by kind of token, as a bar and a list. The
// session page and the PR page draw it in their rails. Each segment of the bar
// carries a tip (client/chart-tip.ts): its kind, cost and share. It reads token counts
// and costs only, never the stored prompts, so it lives apart from
// session-page.ts (tests/session-turns.test.ts names the modules that read those).
import type { KindRow, TokenKind } from '../data/token-kinds.js';
import { tipAttr } from '../ui/chart-tip.js';
import { html, raw, type SafeHtml } from '../ui/html.js';
import { tokens, usd } from './receipt.js';

const KIND_NAME: Record<TokenKind, string> = {
  cacheRead: 'Cache reads',
  cacheWrite: 'Cache writes',
  output: 'Output',
  input: 'Fresh input',
  webSearch: 'Web searches',
};

function kindNote(lapsedUsd: number, kind: TokenKind, n: number): string {
  switch (kind) {
    case 'cacheRead':
      return `${tokens(n)} tokens read back from the cache`;
    case 'cacheWrite':
      return lapsedUsd > 0 ? `${usd(lapsedUsd)} of it rewrote a cache that had lapsed` : `${tokens(n)} tokens written to the cache`;
    case 'output':
      return `${tokens(n)} tokens written by the model`;
    case 'input':
      return `${tokens(n)} tokens sent without the cache`;
    case 'webSearch':
      return `${n.toLocaleString('en-US')} ${n === 1 ? 'search' : 'searches'}`;
  }
}

// The bar's colours, as dashboard.css gives each [data-kind] its --kc.
const KIND_SWATCH: Record<TokenKind, string> = {
  cacheRead: 'var(--series-1)',
  cacheWrite: 'var(--series-2)',
  output: 'var(--series-3)',
  input: 'var(--series-4)',
  webSearch: 'var(--series-5)',
};

function sharePct(part: number, whole: number): string {
  const pct = (part / whole) * 100;
  return pct > 0 && pct < 1 ? '<1%' : `${Math.round(pct)}%`;
}

export function kindsCard(k: { rows: readonly KindRow[]; unsplitUsd: number; totalUsd: number }, lapsedUsd = 0): SafeHtml {
  const rows = k.rows.filter((r) => r.usd > 0 || r.tokens > 0);
  const split = rows.reduce((a, r) => a + r.usd, 0);
  const sentence = rows.filter((r) => r.usd > 0).map((r) => `${KIND_NAME[r.kind]} ${usd(r.usd)}`).join(', ');
  // Each segment's tip: its kind, its cost and its share (of what the rate
  // card split, when it couldn't split it all), and what it was.
  const of = k.unsplitUsd > 0 ? `of the ${usd(split)} split by kind` : 'of the cost';
  const tip = (r: KindRow) => raw(tipAttr({
    h: KIND_NAME[r.kind],
    rows: [[usd(r.usd), 'cost', KIND_SWATCH[r.kind]], [sharePct(r.usd, split), of]],
    note: kindNote(lapsedUsd, r.kind, r.tokens),
  }));
  const bar = split > 0
    ? html`<div class="sp-kbar ct-inset" data-chart role="group" aria-label="${`Where the cost went: ${sentence}.`}">${rows.filter((r) => r.usd > 0).map(
        (r) => html`<i data-kind="${r.kind}" style="${`--g:${(r.usd / split).toFixed(4)}`}"${tip(r)}></i>`
      )}</div>`
    : null;
  const unsplit = k.unsplitUsd > 0
    ? html`<p class="b-note">${usd(k.unsplitUsd)} came from models the rate card doesn't price, so it isn't split by kind.</p>`
    : null;
  return html`<section class="card" aria-labelledby="kinds-h">
  <div class="rail-h"><h2 class="label" id="kinds-h">Where it went</h2><span class="rail-aside">${usd(k.totalUsd)}</span></div>
  ${bar}
  <ul class="sp-klist">${rows.map(
    (r) => html`<li data-kind="${r.kind}"><i class="sp-sw" aria-hidden="true"></i><span>${KIND_NAME[r.kind]}</span><b>${usd(r.usd)}</b><span class="b-sub">${kindNote(lapsedUsd, r.kind, r.tokens)}</span></li>`
  )}</ul>
  ${unsplit}
</section>`;
}
