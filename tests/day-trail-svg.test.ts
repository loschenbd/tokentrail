import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { clock, dayTrailSvg, money, niceStep, type DayTrailPayload } from '../src/dashboard/ui/day-trail-svg.js';
import { cubics, pointAt, yAt } from './fixtures/svg-curve.js';

const flat = (v: number) => Array.from({ length: 25 }, () => v);
const ramp = (to: number) => Array.from({ length: 25 }, (_, i) => (i < 9 ? 0 : i >= 18 ? to : (to * (i - 9)) / 9));

function payload(over: Partial<DayTrailPayload> = {}): DayTrailPayload {
  return {
    nowH: 14.5,
    totalUsd: 120,
    line: [[0, 0], [9, 0], [9, 40], [13, 40], [13, 120], [14.5, 120]],
    band: { days: 8, p25: ramp(60), median: ramp(90), p75: ramp(140) },
    projection: { usd: 180, low: 150, high: 230 },
    merges: [],
    rebuilds: [],
    label: 'Running total of today’s spend: $120 <at> 14:30.',
    ...over,
  };
}

const count = (s: string, re: RegExp) => (s.match(re) ?? []).length;
/** The y of every label line set just right of midnight (x = W − R + 8), in drawing order. */
const rightYs = (svg: string, width: number) => {
  const x = (width - (width < 520 ? 80 : 108) + 8).toFixed(1);
  return [...svg.matchAll(new RegExp(`<text(?: class="[^"]*")? x="${x}" y="([\\d.]+)">`, 'g'))].map((m) => Number(m[1]));
};

describe('dayTrailSvg', () => {
  test('draws the band, the projection with its range, the line and now', () => {
    const svg = dayTrailSvg(payload(), 780);
    assert.equal(count(svg, /class="dt-band"/g), 1);
    assert.equal(count(svg, /class="dt-fan"/g), 1);
    assert.equal(count(svg, /class="dt-proj"/g), 1);
    assert.equal(count(svg, /class="dt-line"/g), 1);
    assert.equal(count(svg, /class="dt-dot"/g), 1);
    assert.match(svg, />now · \$120</);
    assert.match(svg, />≈ \$180</);
    assert.match(svg, />\$60–\$140</);
    assert.match(svg, /viewBox="0 0 780 270"/);
  });

  test('the aria label is the sentence it was given, escaped', () => {
    const svg = dayTrailSvg(payload(), 780);
    assert.match(svg, /role="img" aria-label="Running total of today’s spend: \$120 &lt;at&gt; 14:30\."/);
  });

  test('no band for a weekday that spends under $1, no projection that adds under $1', () => {
    const svg = dayTrailSvg(payload({
      band: { days: 3, p25: flat(0), median: flat(0.2), p75: flat(0.5) },
      projection: { usd: 120.4, low: 120, high: 121 },
    }), 780);
    assert.equal(count(svg, /dt-band|dt-fan|dt-proj|usual|by midnight/g), 0);
    assert.equal(count(svg, /class="dt-line"/g), 1);
  });

  test('PRs merged: a diamond and its number each; close ones lift their label', () => {
    const svg = dayTrailSvg(payload({
      merges: [
        { h: 10, usd: 40, repo: 'acme/atlas', number: 12, title: 'Cache <tiles>' },
        { h: 10.2, usd: 40, repo: 'acme/atlas', number: 13, title: null },
      ],
    }), 780);
    assert.equal(count(svg, /<g class="dt-merge">/g), 2);
    assert.match(svg, /<title>#12 Cache &lt;tiles&gt;, merged at 10:00<\/title>/);
    const ys = [...svg.matchAll(/class="dt-pr" x="[\d.]+" y="([\d.]+)"/g)].map((m) => Number(m[1]));
    assert.equal(ys.length, 2);
    assert.equal(ys[0]! - ys[1]!, 16, 'the second label sits a line above the first');
  });

  test('caches rebuilt: a ring each, the costliest three priced, none priced on a phone', () => {
    const rebuilds = [1, 5, 3, 4, 2].map((c, i) => ({ h: 9 + i, usd: 40, costUsd: c, cause: 'idle_long' as const, sessionId: 's' }));
    const wide = dayTrailSvg(payload({ rebuilds }), 780);
    assert.equal(count(wide, /<circle class="dt-rebuild"/g), 5);
    assert.deepEqual([...wide.matchAll(/class="dt-rb"[^>]*>([^<]+)</g)].map((m) => m[1]), ['$5.00', '$3.00', '$4.00']);
    assert.match(wide, /<title>Cache rebuilt at 09:00, after over an hour idle, or a resume: \$1\.00<\/title>/);
    const phone = dayTrailSvg(payload({ rebuilds }), 340);
    assert.equal(count(phone, /<circle class="dt-rebuild"/g), 5);
    assert.equal(count(phone, /class="dt-rb"/g), 0);
  });

  test('the right-hand labels never overlap and stay inside the plot', () => {
    // The usual band ends where the projection does: their labels would sit on each other.
    for (const width of [780, 340]) {
      const svg = dayTrailSvg(payload({
        band: { days: 8, p25: ramp(170), median: ramp(180), p75: ramp(190) },
        projection: { usd: 180, low: 170, high: 190 },
      }), width);
      const ys = rightYs(svg, width);
      assert.equal(ys.length, 4, `four label lines at ${width}`);
      const firsts = [ys[0]!, ys[2]!].sort((a, b) => a - b);
      assert.ok(firsts[1]! - firsts[0]! >= 36 - 1e-6, `labels ${firsts.join(', ')} too close at ${width}`);
      const height = width < 520 ? 230 : 270;
      for (const y of ys) assert.ok(y >= 26 && y <= height - 28, `label at ${y} outside the plot at ${width}`);
    }
  });

  test('the running total is one smooth curve: flat while nothing is spent, never dipping, ending on the dot', () => {
    // Spend at 09:00 ($40) and 13:00 (to $120); now 14:30. The day is framed
    // from 06:00, so X(h) = 52 + (h − 6) / 18 × 620 at 780 wide.
    const X = (h: number) => 52 + ((h - 6) / 18) * 620;
    const svg = dayTrailSvg(payload(), 780);
    assert.doesNotMatch(svg, /<polyline/);
    const d = /<path class="dt-line" d="([^"]+)"/.exec(svg)![1]!;
    assert.doesNotMatch(d, /[LHV]/, 'no straight or vertical pieces');
    const pieces = cubics(d);
    for (const c of pieces) assert.ok(c.p3[0] > c.p0[0], 'every piece moves right: no vertical risers');
    // Flat (control points and all) before 08:30, from 09:30 to 12:30 and from 13:30 on.
    const flatYs = (from: number, to: number) => pieces
      .filter((c) => c.p0[0] >= X(from) - 0.05 && c.p3[0] <= X(to) + 0.05)
      .map((c) => [c.p0[1], c.c1[1], c.c2[1], c.p3[1]]);
    for (const [from, to] of [[6, 8.5], [9.5, 12.5], [13.5, 14.5]] as const) {
      const ys = flatYs(from, to);
      assert.ok(ys.length > 0, `pieces between ${from} and ${to}`);
      assert.equal(new Set(ys.flat()).size, 1, `flat from ${from} to ${to}`);
    }
    // Never dips (SVG y grows downward), even mid-rise.
    let prev = Infinity;
    for (let x = X(6); x <= X(14.5); x += 2) {
      const y = yAt(pieces, Math.min(x, X(14.5)));
      assert.ok(y <= prev + 0.05, `the line dips at x ${x.toFixed(1)}`);
      prev = y;
    }
    const dot = /class="dt-dot" cx="([\d.]+)" cy="([\d.]+)"/.exec(svg)!;
    assert.deepEqual(pieces[pieces.length - 1]!.p3, [Number(dot[1]), Number(dot[2])], 'the line ends on the dot');
  });

  test('the line never jumps up in its last few pixels: the last piece spans at least a quarter hour', () => {
    const X = (h: number) => 52 + ((h - 6) / 18) * 620;
    for (const nowH of [14.5, 14.55, 14.6, 14.74, 14.76, 14.99]) {
      const svg = dayTrailSvg(payload({ nowH, line: [[0, 0], [9, 0], [9, 40], [14.52, 40], [14.52, 120], [nowH, 120]] }), 780);
      const pieces = cubics(/<path class="dt-line" d="([^"]+)"/.exec(svg)![1]!);
      const last = pieces[pieces.length - 1]!;
      assert.ok(last.p3[0] - last.p0[0] >= X(6.25) - X(6) - 0.1, `now ${nowH}: the last piece is ${(last.p3[0] - last.p0[0]).toFixed(1)} px`);
    }
  });

  test('marks along the line sit on the curve, even mid-rise', () => {
    const svg = dayTrailSvg(payload({
      rebuilds: [{ h: 8.8, usd: 40, costUsd: 2, cause: 'idle_short', sessionId: 's' }, { h: 11, usd: 40, costUsd: 1, cause: 'other', sessionId: 's' }],
      // Mid-rise, where the curve (eased over the half hour) isn't yet at the PR's own total.
      merges: [{ h: 12.8, usd: 120, repo: 'acme/atlas', number: 7, title: null }],
    }), 780);
    const pieces = cubics(/<path class="dt-line" d="([^"]+)"/.exec(svg)![1]!);
    const marks = [
      ...[...svg.matchAll(/class="dt-rebuild" cx="([\d.]+)" cy="([\d.]+)"/g)].map((m) => [Number(m[1]), Number(m[2])]),
      ...[...svg.matchAll(/rotate\(45 ([\d.]+) ([\d.]+)\)/g)].map((m) => [Number(m[1]), Number(m[2])]),
    ];
    assert.equal(marks.length, 3);
    // How far each mark's centre is from the drawn line (coordinates are
    // rounded to 0.1 px, so within a fifth of a pixel is on it).
    const gap = (x: number, y: number) => Math.min(...pieces.flatMap((c) =>
      Array.from({ length: 1001 }, (_, i) => { const [px, py] = pointAt(c, i / 1000); return Math.hypot(px - x, py - y); })));
    for (const [x, y] of marks) assert.ok(gap(x!, y!) <= 0.2, `mark at (${x}, ${y}) is ${gap(x!, y!).toFixed(2)} px off the line`);
  });

  test('the usual band is bounded by two smooth curves', () => {
    const svg = dayTrailSvg(payload(), 780);
    const d = /<path class="dt-band" d="([^"]+)"/.exec(svg)![1]!;
    assert.match(d, /^M[^C]+C/);
    assert.equal(d.match(/L/g)!.length, 1, 'one straight drop at midnight, from the top edge to the bottom');
    assert.match(d, /Z$/);
    assert.equal(d.match(/C/g)!.length, 36, '18 hours along the top, 18 back along the bottom');
  });

  test('frames the day from an hour before anything happened, never later than 06:00', () => {
    const early = dayTrailSvg(payload({ line: [[0, 0], [3.5, 0], [3.5, 10], [14.5, 10]], totalUsd: 10, band: null, projection: null }), 780);
    assert.match(early, />03:00</);
    assert.doesNotMatch(early, />00:00<\/text><text[^>]*>03:00/);
    const late = dayTrailSvg(payload({ band: null, projection: null }), 780);
    assert.match(late, />06:00</);
    assert.doesNotMatch(late, />03:00</);
  });
});

describe('chart helpers', () => {
  test('niceStep picks 1, 2, 2.5 or 5 times a power of ten', () => {
    assert.equal(niceStep(0.3), 0.5);
    assert.equal(niceStep(13), 20);
    assert.equal(niceStep(22), 25);
    assert.equal(niceStep(40), 50);
    assert.equal(niceStep(51), 100);
  });

  test('money shows cents only under $10, or when asked', () => {
    assert.equal(money(0), '$0');
    assert.equal(money(6.96), '$6.96');
    assert.equal(money(13.4), '$13');
    assert.equal(money(1240), '$1,240');
    assert.equal(money(2, true), '$2.00');
  });

  test('clock never shows a minute that has not come yet', () => {
    assert.equal(clock(14 + 59.7 / 60), '14:59');
    assert.equal(clock(9), '09:00');
    assert.equal(clock(24), '00:00');
  });
});
