import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { clock, dayTrailSvg, money, niceStep, type DayTrailPayload } from '../src/dashboard/ui/day-trail-svg.js';
import { cubics, pointAt, yAt } from './fixtures/svg-curve.js';
import { parseCross, parseTip, type ChartTip } from '../src/dashboard/ui/chart-tip.js';

/** An attribute value as the browser hands it back. */
const unescape = (s: string) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
/** Every tip on marks of one class, in drawing order. */
const tipsOf = (svg: string, cls: string): ChartTip[] =>
  [...svg.matchAll(new RegExp(`class="${cls}"[^>]*? data-tip="([^"]*)"`, 'g'))].map((m) => parseTip(unescape(m[1]!))!);
/** Each label of one class as a box, from its x, y, anchor and an honest width per character. */
const labelBoxes = (svg: string, cls: string, px: number) =>
  [...svg.matchAll(new RegExp(`<text class="${cls}" x="([\\d.]+)" y="([\\d.]+)"(?: text-anchor="(\\w+)")?>([^<]*)<`, 'g'))].map((m) => {
    const x = Number(m[1]);
    const y = Number(m[2]);
    const w = unescape(m[4]!).length * px * 0.6;
    const l = m[3] === 'middle' ? x - w / 2 : m[3] === 'end' ? x - w : x;
    return { l, r: l + w, t: y - px, b: y + 3, text: unescape(m[4]!) };
  });
const overlaps = (a: { l: number; r: number; t: number; b: number }, b: typeof a) => a.l < b.r && b.l < a.r && a.t < b.b && b.t < a.b;
const noneOverlap = (boxes: Array<{ l: number; r: number; t: number; b: number; text?: string }>) => {
  for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
    assert.ok(!overlaps(boxes[i]!, boxes[j]!), `labels ${boxes[i]!.text} and ${boxes[j]!.text} overlap`);
  }
};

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

  test('PRs merged apart: a diamond and its number each, and a tip that opens the PR', () => {
    const svg = dayTrailSvg(payload({
      merges: [
        { h: 10, usd: 40, repo: 'acme/atlas', number: 12, title: 'Cache <tiles>' },
        { h: 13, usd: 120, repo: 'acme/atlas', number: 13, title: null },
      ],
    }), 780);
    assert.equal(count(svg, /<g class="dt-merge"/g), 2);
    assert.deepEqual(labelBoxes(svg, 'dt-pr', 13).map((b) => b.text), ['#12', '#13']);
    const [a, b] = tipsOf(svg, 'dt-merge');
    assert.equal(a!.h, '#12 Cache <tiles>');
    assert.deepEqual(a!.rows?.[0], ['10:00', 'merged']);
    assert.equal(a!.href, '/pr/acme/atlas/12');
    assert.equal(b!.h, '#13');
  });

  test('PRs merged close together share one diamond, and its tip lists them', () => {
    const merges = [12, 13, 14].map((number, i) => ({ h: 10 + i * 0.1, usd: 40, repo: 'acme/atlas', number, title: number === 12 ? 'Cache tiles' : null }));
    const svg = dayTrailSvg(payload({ merges }), 780);
    assert.equal(count(svg, /<g class="dt-merge"/g), 1);
    assert.deepEqual(labelBoxes(svg, 'dt-pr', 13).map((b) => b.text), ['3 PRs']);
    const [tip] = tipsOf(svg, 'dt-merge');
    assert.equal(tip!.h, '3 PRs merged, 10:00–10:12');
    assert.deepEqual(tip!.rows, [['#12', 'Cache tiles'], ['#13', ''], ['#14', '']]);
    assert.equal(tip!.href, undefined, 'a bundle has no one page to open');
  });

  test('a busy day keeps its marks on the line, its labels apart and clear of "now"', () => {
    const merges = Array.from({ length: 9 }, (_, i) => ({ h: 9 + i * 0.6, usd: 40 + i * 9, repo: 'acme/atlas', number: 100 + i, title: null }));
    const svg = dayTrailSvg(payload({ merges, totalUsd: 140, nowH: 14.5, line: [[0, 0], [9, 40], [14.5, 140]] }), 780);
    assert.doesNotMatch(svg, /class="dt-lane/, 'no lanes yet');
    const labels = labelBoxes(svg, 'dt-pr', 13);
    assert.ok(labels.length >= 4 && labels.length <= 8, `${labels.length} labels`);
    noneOverlap([...labels, ...labelBoxes(svg, 'dt-nowlbl', 12)]);
    for (const b of labels) assert.ok(b.t >= 0, `label ${b.text} is above the chart`);
  });

  test('a heavy day moves its marks off the line into two lanes under the hours, and every PR is still in a tip', () => {
    const merges = Array.from({ length: 44 }, (_, i) => ({ h: 9 + i * 0.2, usd: 40 + i * 2, repo: 'acme/atlas', number: 100 + i, title: null }));
    const rebuilds = Array.from({ length: 30 }, (_, i) => ({ h: 8.8 + i * 0.3, usd: 40 + i * 3, costUsd: 1 + (i % 7) * 0.3, cause: 'idle_short' as const, sessionId: 's' }));
    for (const width of [1100, 780, 340]) {
      const H = width < 520 ? 230 : 270;
      const svg = dayTrailSvg(payload({ merges, rebuilds, totalUsd: 140, nowH: 18.5, line: [[0, 0], [9, 40], [18.5, 140]] }), width);
      assert.match(svg, new RegExp(`viewBox="0 0 ${width} ${H + 40}"`), 'taller by the lanes');
      assert.equal(count(svg, /class="dt-pr"|class="dt-rb"/g), 0, 'no labels on the line');
      const mergeYs = new Set([...svg.matchAll(/rotate\(45 [\d.]+ ([\d.]+)\)/g)].map((m) => m[1]));
      const ringYs = new Set([...svg.matchAll(/class="dt-rebuild" cx="[\d.]+" cy="([\d.]+)"/g)].map((m) => m[1]));
      assert.deepEqual([...mergeYs], [(H + 12).toFixed(1)], 'every diamond in the PR lane');
      assert.deepEqual([...ringYs], [(H + 30).toFixed(1)], 'every ring in the rebuild lane');
      assert.deepEqual(labelBoxes(svg, 'dt-lane-cap', 12).map((b) => b.text), ['44 PRs', '30 rebuilt']);
      const named = tipsOf(svg, 'dt-merge').flatMap((t) => (t.rows ?? []).map((r) => r[0]).concat(t.h?.match(/^#\d+/) ?? []));
      assert.deepEqual(new Set(named.filter((n) => n.startsWith('#'))), new Set(merges.map((m) => `#${m.number}`)), `at ${width}px`);
      const rebuilt = tipsOf(svg, 'dt-rebuild').reduce((n, t) => n + (t.rows?.length ?? 0), 0);
      assert.equal(rebuilt, 30, `every rebuild in a tip at ${width}px`);
    }
  });

  test('caches rebuilt apart: a ring each, the costliest three priced, none priced on a phone', () => {
    const rebuilds = [1, 5, 3, 4, 2].map((c, i) => ({ h: 9 + i * 1.3, usd: 40, costUsd: c, cause: 'idle_long' as const, sessionId: 'abc' }));
    const wide = dayTrailSvg(payload({ rebuilds }), 780);
    assert.equal(count(wide, /<circle class="dt-rebuild"/g), 5);
    assert.deepEqual(labelBoxes(wide, 'dt-rb', 12).map((b) => b.text), ['$5.00', '$3.00', '$4.00']);
    const [first] = tipsOf(wide, 'dt-rebuild');
    assert.equal(first!.h, 'Cache rebuilt at 09:00');
    assert.deepEqual(first!.rows, [['$1.00', 'after over an hour idle, or a resume']]);
    assert.equal(first!.href, '/session/abc');
    const phone = dayTrailSvg(payload({ rebuilds }), 340);
    assert.equal(count(phone, /<circle class="dt-rebuild"/g), 5);
    assert.equal(count(phone, /class="dt-rb"/g), 0);
  });

  test('rebuilds close together share one ring, priced as their sum, and prices never collide', () => {
    const close = [1.2, 0.4, 0.9].map((c, i) => ({ h: 10 + i * 0.05, usd: 40, costUsd: c, cause: 'idle_short' as const, sessionId: `s${i}` }));
    const svg = dayTrailSvg(payload({ rebuilds: close }), 780);
    assert.equal(count(svg, /<circle class="dt-rebuild"/g), 1);
    assert.deepEqual(labelBoxes(svg, 'dt-rb', 12).map((b) => b.text), ['$2.50 (3)']);
    const [tip] = tipsOf(svg, 'dt-rebuild');
    assert.equal(tip!.h, '3 caches rebuilt, 10:00–10:06');
    assert.deepEqual(tip!.rows?.[0], ['$1.20', '10:00 · after 5 to 60 minutes idle']);

    const several = Array.from({ length: 10 }, (_, i) => ({ h: 9 + i * 0.5, usd: 40 + i * 8, costUsd: 1 + (i % 7) * 0.3, cause: 'idle_short' as const, sessionId: 's' }));
    const busy = dayTrailSvg(payload({ rebuilds: several, totalUsd: 140, nowH: 14.5, line: [[0, 0], [9, 40], [14.5, 140]] }), 780);
    assert.doesNotMatch(busy, /class="dt-lane/, 'still on the line');
    const prices = labelBoxes(busy, 'dt-rb', 12);
    assert.ok(prices.length >= 1 && prices.length <= 3);
    noneOverlap(prices);
  });

  test('no mark uses the browser’s own title tooltip', () => {
    const svg = dayTrailSvg(payload({
      merges: [{ h: 10, usd: 40, repo: 'acme/atlas', number: 12, title: null }],
      rebuilds: [{ h: 11, usd: 40, costUsd: 2, cause: 'other', sessionId: 's' }],
    }), 780);
    assert.equal(count(svg, /<title>/g), 0);
  });

  test('the crosshair: every half hour up to now, then the projection to midnight', () => {
    const svg = dayTrailSvg(payload({
      merges: [10.1, 10.2].map((h, i) => ({ h, usd: 40, repo: 'acme/atlas', number: 12 + i, title: null })),
      rebuilds: [{ h: 13.2, usd: 120, costUsd: 1.5, cause: 'trimmed', sessionId: 's' }],
    }), 780);
    const m = /<svg [^>]*data-cross="([^"]*)"/.exec(svg);
    assert.ok(m, 'the svg carries its crosshair');
    const cross = parseCross(unescape(m[1]!))!;
    assert.equal(cross.y0, 26);
    assert.equal(cross.y1, 270 - 28);
    const xs = cross.pts.map((p) => p[0]);
    assert.ok(xs.every((x, i) => i === 0 || x > xs[i - 1]!), 'left to right');
    const byH = new Map(cross.pts.map((p) => [p[2].h, p[2]]));
    assert.deepEqual(byH.get('09:00')?.rows?.[0], ['$40', 'so far']);
    assert.deepEqual(byH.get('09:00')?.rows?.[1], ['$0', 'usual by then'], 'no "$0–$0"');
    assert.deepEqual(byH.get('14:00')?.rows?.[1], ['$33–$78', 'usual by then']);
    assert.match(byH.get('10:30')?.note ?? '', /#12, #13 merged/);
    assert.match(byH.get('13:30')?.note ?? '', /1 cache rebuilt \(\$1\.50\)/);
    assert.deepEqual(byH.get('now, 14:30')?.rows?.[0], ['$120', 'so far']);
    const last = cross.pts[cross.pts.length - 1]![2];
    assert.equal(last.h, 'midnight');
    assert.deepEqual(last.rows, [['≈ $180', 'by midnight'], ['$150–$230', 'likely']]);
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
