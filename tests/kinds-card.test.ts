import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { kindsCard } from '../src/dashboard/render/kinds-card.js';
import { parseTip, type ChartTip } from '../src/dashboard/ui/chart-tip.js';

// "Where it went" on the session and PR pages, on made-up figures.

const unescape = (s: string) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const segments = (html: string): Array<{ kind: string; tip: ChartTip }> =>
  [...html.matchAll(/<i data-kind="(\w+)" style="--g:[\d.]+" data-tip="([^"]*)">/g)].map((m) => ({ kind: m[1]!, tip: parseTip(unescape(m[2]!))! }));

const rows = [
  { kind: 'cacheRead' as const, tokens: 1_200_000, usd: 6 },
  { kind: 'cacheWrite' as const, tokens: 300_000, usd: 3 },
  { kind: 'output' as const, tokens: 40_000, usd: 1 },
  { kind: 'input' as const, tokens: 500, usd: 0 },
];

describe('kindsCard', () => {
  test('the bar is a chart the keyboard reaches: a labelled group', () => {
    const html = kindsCard({ rows, unsplitUsd: 0, totalUsd: 10 }).value;
    assert.match(html, /<div class="sp-kbar ct-inset" data-chart role="group" aria-label="Where the cost went: Cache reads \$6\.00, Cache writes \$3\.00, Output \$1\.00\.">/);
  });

  test('a segment per kind with a cost, each telling its kind, its cost, its share and what it was', () => {
    const html = kindsCard({ rows, unsplitUsd: 0, totalUsd: 10 }, 1.25).value;
    assert.deepEqual(segments(html), [
      { kind: 'cacheRead', tip: { h: 'Cache reads', rows: [['$6.00', 'cost', 'var(--series-1)'], ['60%', 'of the cost']], note: '1.2M tokens read back from the cache' } },
      { kind: 'cacheWrite', tip: { h: 'Cache writes', rows: [['$3.00', 'cost', 'var(--series-2)'], ['30%', 'of the cost']], note: '$1.25 of it rewrote a cache that had lapsed' } },
      { kind: 'output', tip: { h: 'Output', rows: [['$1.00', 'cost', 'var(--series-3)'], ['10%', 'of the cost']], note: '40k tokens written by the model' } },
    ]);
    assert.doesNotMatch(html, /title="|<title>/);
  });

  test('cost the rate card could not split: a share of what it did split', () => {
    const html = kindsCard({ rows: rows.slice(0, 2), unsplitUsd: 5, totalUsd: 14 }).value;
    const [read] = segments(html);
    assert.deepEqual(read!.tip.rows?.[1], ['67%', 'of the $9.00 split by kind']);
  });

  test("each tip's swatch is the colour the stylesheet paints that kind's segment", () => {
    const css = readFileSync(new URL('../src/dashboard/static/dashboard.css', import.meta.url), 'utf8');
    const all = ['cacheRead', 'cacheWrite', 'output', 'input', 'webSearch'] as const;
    const html = kindsCard({ rows: all.map((kind) => ({ kind, tokens: 1, usd: 1 })), unsplitUsd: 0, totalUsd: 5 }).value;
    for (const { kind, tip } of segments(html)) {
      const painted = new RegExp(`\\[data-kind="${kind}"\\] \\{ --kc: ([^;]+); \\}`).exec(css)?.[1];
      assert.equal(tip.rows?.[0]?.[2], painted, kind);
    }
    assert.equal(segments(html).length, all.length);
  });

  test('a sliver under 1% says so rather than 0%', () => {
    const html = kindsCard({ rows: [{ kind: 'cacheRead', tokens: 1, usd: 999 }, { kind: 'webSearch', tokens: 1, usd: 1 }], unsplitUsd: 0, totalUsd: 1000 }).value;
    assert.deepEqual(segments(html)[1]!.tip.rows?.[1], ['<1%', 'of the cost']);
  });
});
