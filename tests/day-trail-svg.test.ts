import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { clock, dayTrailSvg, money, niceStep, type DayTrailPayload } from '../src/dashboard/ui/day-trail-svg.js';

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
