import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  crossAttr,
  nearestBox,
  nearestX,
  parseCross,
  parseTip,
  placeTip,
  stepIndex,
  tipAttr,
  tipText,
  type Box,
  type ChartTip,
} from '../src/dashboard/ui/chart-tip.js';

/** What a browser hands back from getAttribute() for an attribute written as `name="…"`. */
function attrValue(html: string, name: string): string {
  const m = html.match(new RegExp(` ${name}="([^"]*)"`));
  assert.ok(m, `no ${name} attribute in ${html}`);
  return m[1]!
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

const box = (l: number, t: number, r: number, b: number): Box => ({ l, t, r, b });

describe('chart tips: what a mark carries', () => {
  test('a tip survives the attribute, quotes, angle brackets and all', () => {
    const tip: ChartTip = {
      h: '#12 Cache <tiles> & "maps"',
      rows: [['$1.79', "cache rebuilt, it's idle"], ['14:32', 'merged', 'var(--series-1)']],
      note: 'a <b>note</b>',
      href: '/pr/acme/atlas/12',
      go: 'Open the PR',
    };
    const html = `<g${tipAttr(tip)}></g>`;
    assert.doesNotMatch(html.slice(2), /<(?!\/g>)/, 'no raw < inside the attribute');
    assert.deepEqual(parseTip(attrValue(html, 'data-tip')), tip);
  });

  test('junk reads as no tip, and bad fields are dropped', () => {
    assert.equal(parseTip(null), null);
    assert.equal(parseTip(''), null);
    assert.equal(parseTip('not json'), null);
    assert.equal(parseTip('[1,2]'), null);
    assert.equal(parseTip('{}'), null, 'a tip with nothing to say is no tip');
    assert.deepEqual(parseTip('{"h":"ok","rows":[[1,2],["$3","fine"],["only one"]],"note":7}'), {
      h: 'ok',
      rows: [['$3', 'fine']],
    });
  });

  test('links stay on this dashboard', () => {
    for (const href of ['javascript:alert(1)', 'https://example.com/', '//example.com/x', 'data:text/html,x', ' /x', '\\\\x']) {
      assert.equal(parseTip(JSON.stringify({ h: 'x', href }))?.href, undefined, href);
    }
    assert.equal(parseTip(JSON.stringify({ h: 'x', href: '/session/abc?turn=3#detail' }))?.href, '/session/abc?turn=3#detail');
  });

  test('a swatch is only ever a palette variable, light-dark() of two hex colours, or a plain hex colour', () => {
    const themed = parseTip(JSON.stringify({
      rows: [
        ['$1', 'long tail', 'light-dark(#7a6a55, #b6a794)'],
        ['$2', 'smuggled', 'light-dark(#7a6a55, #b6a794);background:url(x)'],
        ['$3', 'a var inside', 'light-dark(#7a6a55, var(--x))'],
        ['$4', 'short form', 'light-dark(#abc, #def)'],
      ],
    }))?.rows;
    assert.deepEqual(themed, [['$1', 'long tail', 'light-dark(#7a6a55, #b6a794)'], ['$2', 'smuggled'], ['$3', 'a var inside'], ['$4', 'short form']]);
    const rows = parseTip(JSON.stringify({ rows: [['$1', 'a', 'var(--series-2)'], ['$2', 'b', 'red;background:url(x)']] }))?.rows;
    assert.deepEqual(rows, [['$1', 'a', 'var(--series-2)'], ['$2', 'b']]);
    const hex = parseTip(JSON.stringify({
      rows: [
        ['$1', 'long tail', '#7a6a55'],
        ['$2', 'short form', '#ABC'],
        ['$3', 'named', 'red'],
        ['$4', 'five digits', '#12345'],
        ['$5', 'with alpha', '#7a6a5580'],
        ['$6', 'smuggled', '#7a6a55;background:url(x)'],
        ['$7', 'a function', 'rgb(1,2,3)'],
      ],
    }))?.rows;
    assert.deepEqual(hex, [
      ['$1', 'long tail', '#7a6a55'],
      ['$2', 'short form', '#ABC'],
      ['$3', 'named'],
      ['$4', 'five digits'],
      ['$5', 'with alpha'],
      ['$6', 'smuggled'],
      ['$7', 'a function'],
    ]);
  });

  test('the spoken form reads values first, in order', () => {
    assert.equal(
      tipText({ h: '14:32', rows: [['$120', 'so far'], ['$60–$140', 'usual by now']], note: 'Two PRs merged.' }),
      '14:32. $120 so far. $60–$140 usual by now. Two PRs merged.',
    );
    assert.equal(tipText({ rows: [['$4', '']] }), '$4.');
  });

  test('crosshair points survive the attribute; junk reads as none', () => {
    const cross = { y0: 26, y1: 242, pts: [[52, 200, { h: '09:00', rows: [['$0', 'so far']] }], [80.5, 180, { h: '09:30' }]] as Array<[number, number, ChartTip]> };
    assert.deepEqual(parseCross(attrValue(`<svg${crossAttr(cross)}>`, 'data-cross')), cross);
    assert.equal(parseCross('{"y0":1}'), null);
    assert.equal(parseCross('{"y0":1,"y1":2,"pts":[]}'), null, 'no points, no crosshair');
    assert.deepEqual(parseCross('{"y0":1,"y1":2,"pts":[[1,2,{"h":"a"}],["x",2,{}],[3,4]]}')?.pts, [[1, 2, { h: 'a' }]]);
  });
});

describe('chart tips: which mark is meant', () => {
  test('a point inside a mark picks it; inside two, the smaller', () => {
    const boxes = [box(0, 0, 100, 100), box(40, 40, 50, 50)];
    assert.equal(nearestBox(boxes, 10, 10, 12), 0);
    assert.equal(nearestBox(boxes, 45, 45, 12), 1);
    // The smaller wins even when the bigger one's centre is nearer: a PR's
    // tall mark (diamond, stem and label) over a ring.
    assert.equal(nearestBox([box(0, 0, 100, 100), box(60, 40, 90, 60)], 62, 50, 12), 1);
  });

  test('near a mark counts, up to the reach; past it nothing does', () => {
    const boxes = [box(100, 100, 110, 110), box(200, 100, 210, 110)];
    assert.equal(nearestBox(boxes, 118, 105, 12), 0, '8px right of the first');
    assert.equal(nearestBox(boxes, 190, 105, 12), 1, '10px left of the second');
    assert.equal(nearestBox(boxes, 155, 105, 12), -1, 'halfway: too far from both');
    assert.equal(nearestBox(boxes, 155, 105, 50), 0, 'a longer reach (a finger) finds one');
    assert.equal(nearestBox([], 0, 0, 12), -1);
  });

  test('the crosshair snaps to the nearest x', () => {
    const xs = [10, 20, 30, 40];
    assert.equal(nearestX(xs, -5), 0);
    assert.equal(nearestX(xs, 24), 1);
    assert.equal(nearestX(xs, 26), 2);
    assert.equal(nearestX(xs, 99), 3);
    assert.equal(nearestX([], 5), -1);
  });
});

describe('chart tips: the keyboard', () => {
  // Two rows of three (a calendar's weeks), in the order they're drawn.
  const grid = [box(0, 0, 10, 10), box(20, 0, 30, 10), box(40, 0, 50, 10), box(0, 20, 10, 30), box(20, 20, 30, 30), box(40, 20, 50, 30)];

  test('right and left follow the order the marks are drawn in, and stop at the ends', () => {
    assert.equal(stepIndex(grid, -1, 'ArrowRight'), 0, 'from nothing, the first');
    assert.equal(stepIndex(grid, -1, 'ArrowLeft'), 5, 'from nothing, the last');
    assert.equal(stepIndex(grid, 0, 'ArrowRight'), 1);
    assert.equal(stepIndex(grid, 2, 'ArrowRight'), 3, 'the end of a week, then the next week');
    assert.equal(stepIndex(grid, 5, 'ArrowRight'), 5, 'the end stays put');
    assert.equal(stepIndex(grid, 0, 'ArrowLeft'), 0);
    assert.equal(stepIndex(grid, 4, 'Home'), 0);
    assert.equal(stepIndex(grid, 1, 'End'), 5);
  });

  test('up and down move to the nearest mark in the next row', () => {
    assert.equal(stepIndex(grid, 1, 'ArrowDown'), 4);
    assert.equal(stepIndex(grid, 4, 'ArrowUp'), 1);
    assert.equal(stepIndex(grid, -1, 'ArrowDown'), 0, 'from nothing, the first');
    assert.equal(stepIndex(grid, 0, 'ArrowUp'), 0, 'nothing above: stays');
    assert.equal(stepIndex(grid, 5, 'ArrowDown'), 5, 'nothing below: stays');
  });

  test('other keys leave it where it is', () => {
    assert.equal(stepIndex(grid, 2, 'Tab'), 2);
    assert.equal(stepIndex([], -1, 'ArrowRight'), -1);
  });
});

describe('chart tips: where the tip goes', () => {
  const vw = 400;
  const vh = 800;

  test('above the mark, centred', () => {
    assert.deepEqual(placeTip(box(190, 300, 210, 320), 100, 50, vw, vh), { left: 150, top: 244 });
  });

  test('kept inside the viewport at both edges', () => {
    assert.equal(placeTip(box(0, 300, 10, 320), 100, 50, vw, vh).left, 8);
    assert.equal(placeTip(box(390, 300, 400, 320), 100, 50, vw, vh).left, 292);
  });

  test('below the mark when there is no room above', () => {
    assert.equal(placeTip(box(190, 20, 210, 40), 100, 50, vw, vh).top, 46);
  });

  test('beside a crosshair point: right of it, or left near the edge', () => {
    assert.deepEqual(placeTip(box(100, 300, 100, 300), 120, 60, vw, vh, 'beside'), { left: 114, top: 270 });
    assert.equal(placeTip(box(330, 300, 330, 300), 120, 60, vw, vh, 'beside').left, 196);
    assert.equal(placeTip(box(100, 780, 100, 780), 120, 60, vw, vh, 'beside').top, 732, 'kept above the bottom edge');
  });

  test('a tip wider than the viewport starts at the margin', () => {
    assert.equal(placeTip(box(190, 300, 210, 320), 600, 50, vw, vh).left, 8);
  });
});
