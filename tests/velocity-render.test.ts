import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { renderVelocityChart, roundStep, velocityMarks, velocityTicks } from '../src/dashboard/render/velocity.js';
import { parseTip, type ChartTip } from '../src/dashboard/ui/chart-tip.js';

const day = (n: number, total: number) => ({ date: `2026-06-${String(n).padStart(2, '0')}`, total });
/** An attribute value as the browser hands it back. */
const unescape = (s: string) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const tipsOf = (html: string, cls: string): ChartTip[] =>
  [...html.matchAll(new RegExp(`class="${cls}" data-tip="([^"]*)"`, 'g'))].map((m) => parseTip(unescape(m[1]!))!);

describe('the y scale', () => {
  test('round steps are 1, 2 or 5 × 10ⁿ, the smallest at or above', () => {
    assert.deepEqual([0.3, 1, 1.5, 3, 7, 12, 20, 36, 250].map(roundStep), [0.5, 1, 2, 5, 10, 20, 20, 50, 500]);
  });

  test('ticks run from 0 to the first step at or above the tallest day, six at most', () => {
    assert.deepEqual(velocityTicks(215), [0, 50, 100, 150, 200, 250]);
    assert.deepEqual(velocityTicks(101), [0, 20, 40, 60, 80, 100, 120]);
    assert.deepEqual(velocityTicks(1351), [0, 500, 1000, 1500]);
    assert.deepEqual(velocityTicks(4), [0, 1, 2, 3, 4]);
    assert.deepEqual(velocityTicks(0), [0]);
    for (const max of [3, 17, 99, 101, 640, 9999]) {
      const t = velocityTicks(max);
      assert.ok(t[t.length - 1]! >= max && t[t.length - 2]! < max, `${max}: ${t}`);
      assert.ok(t.length - 1 <= 7, `${max}: ${t.length - 1} steps`);
    }
  });
});

describe('the dates under it', () => {
  test('every 7th day back from the last', () => {
    assert.deepEqual(velocityMarks(30), [1, 8, 15, 22, 29]);
    assert.deepEqual(velocityMarks(7), [0, 6]);
  });

  test('the first day too, unless another date sits within five days of it', () => {
    assert.deepEqual(velocityMarks(22), [0, 7, 14, 21]);
    assert.deepEqual(velocityMarks(27), [5, 12, 19, 26]);
    assert.deepEqual(velocityMarks(28), [0, 6, 13, 20, 27]);
    assert.deepEqual(velocityMarks(1), [0]);
    assert.deepEqual(velocityMarks(0), []);
  });
});

describe('renderVelocityChart', () => {
  test('no spend: an empty, labelled figure', () => {
    assert.equal(renderVelocityChart({ days: [], color: '#4a7fb5' }), '<div class="vel" role="img" aria-label="Daily cost: no spend"></div>');
  });

  test('a bar per day with spend, in a stretched drawing that opens at the first day with spend', () => {
    const html = renderVelocityChart({ days: [day(1, 0), day(2, 0), day(3, 50), day(4, 0), day(5, 20)], color: '#4a7fb5' });
    assert.match(html, /<svg class="vel-svg" viewBox="0 0 30 100" preserveAspectRatio="none" aria-hidden="true">/);
    assert.equal((html.match(/<rect class="vel-bar"/g) ?? []).length, 2);
    assert.match(html, /<rect class="vel-bar" x="1\.5" y="0\.00" width="7" height="100\.00" style="fill:#4a7fb5;fill:light-dark\(#4a7fb5, #[0-9a-f]{6}\)"\/>/);
    assert.doesNotMatch(html, /Jun 1|Jun 2/);
  });

  test('each bar tells its day and its spend on hover, tap or the arrow keys; no browser title tooltips', () => {
    const html = renderVelocityChart({ days: [day(1, 0), day(2, 0), day(3, 50), day(4, 0), day(5, 20)], color: '#4a7fb5' });
    assert.deepEqual(tipsOf(html, 'vel-day'), [
      { h: 'Wed, Jun 3', rows: [['$50', 'spent']] },
      { h: 'Fri, Jun 5', rows: [['$20', 'spent']] },
    ]);
    assert.doesNotMatch(html, /<title>|title="/);
    // The pointer only has to be over the day: a hit area the plot's height, the slot's width.
    assert.match(html, /<g class="vel-day" data-tip="[^"]*"><rect class="vel-hit" x="20" y="0" width="10" height="100"\/><rect class="vel-bar" x="21\.5"/);
  });

  test('the labels are HTML, so they keep their size at any width', () => {
    const html = renderVelocityChart({ days: Array.from({ length: 30 }, (_, i) => day(i + 1, i === 15 ? 215 : 10)), color: '#4a7fb5' });
    assert.doesNotMatch(html, /<text\b/);
    // An invisible copy of the longest label sizes the column.
    assert.match(html, /<div class="vel-y" aria-hidden="true"><b class="vel-w">\$\d{3}<\/b><span style="top:100\.00%">\$0<\/span>.*<span style="top:0\.00%">\$250<\/span><\/div>/);
    assert.match(html, /<span class="vel-start" style="left:5\.00%">Jun 2<\/span><span style="left:28\.33%">Jun 9<\/span>/);
    assert.match(html, /<span class="vel-end" style="left:98\.33%">Jun 30<\/span>/);
    assert.equal((html.match(/class="vel-grid"[^>]*vector-effect="non-scaling-stroke"/g) ?? []).length, 6);
  });

  test('the peak is a darker step of the hue, and its tooltip says so', () => {
    const html = renderVelocityChart({ days: [day(1, 100), day(2, 200)], color: '#4a7fb5', peakDate: '2026-06-02' });
    // Each bar's light colour, then its dark one: the peak's darker step has its own.
    const fills = [...html.matchAll(/<rect class="vel-bar"[^>]*style="fill:(#[0-9a-f]{6});fill:light-dark\(\1, (#[0-9a-f]{6})\)"/g)].map((m) => [m[1], m[2]]);
    assert.deepEqual(fills.map((f) => f[0]), ['#4a7fb5', '#3f6c9a']);
    assert.notEqual(fills[0]![1], fills[1]![1], 'the peak lost its own dark step');
    assert.deepEqual(tipsOf(html, 'vel-day')[1], { h: 'Tue, Jun 2', rows: [['$200', 'spent']], note: 'The most in a day' });
  });

  test('a chart the keyboard can reach: a labelled group, one tab stop, named for what it shows', () => {
    const html = renderVelocityChart({ days: [day(1, 100), day(2, 200)], color: '#4a7fb5', label: 'Daily cost, last 2 days' });
    assert.match(html, /^<div class="vel" data-chart role="group" aria-label="Daily cost, last 2 days; the most in a day \$200">/);
  });
});
