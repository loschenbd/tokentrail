import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { smoothAt, smoothPath, smoothSegments, type Pt } from '../src/dashboard/ui/smooth-path.js';
import { cubics, pointAt, yAt } from './fixtures/svg-curve.js';

// A seeded random run of points, x always increasing, so a failure repeats.
function points(seed: number, n: number, rising: boolean): Pt[] {
  let s = seed;
  const rnd = () => ((s = (s * 1664525 + 1013904223) % 2 ** 32) / 2 ** 32);
  const out: Pt[] = [];
  let x = 0;
  let y = rising ? 0 : 50;
  for (let i = 0; i < n; i++) {
    out.push([x, y]);
    x += 2 + rnd() * 30;
    // Some flat stretches, some big jumps, as spend comes.
    const step = rnd() < 0.3 ? 0 : rnd() < 0.15 ? 40 * rnd() : 4 * rnd();
    y = rising ? y + step : y + (rnd() < 0.5 ? -1 : 1) * step;
  }
  return out;
}

describe('smooth lines (monotone cubic)', () => {
  test('passes through every point, as drawn and as smoothAt reads it', () => {
    const pts = points(7, 40, true);
    const pieces = cubics(smoothPath(pts));
    assert.equal(pieces.length, pts.length - 1);
    pieces.forEach((c, i) => {
      assert.deepEqual(c.p0, pts[i]!.map((v) => Number(v.toFixed(1))));
      assert.deepEqual(c.p3, pts[i + 1]!.map((v) => Number(v.toFixed(1))));
    });
    for (const [x, y] of pts) assert.ok(Math.abs(smoothAt(pts, x) - y) < 1e-9);
  });

  test('a running total never dips or overshoots: between two points the line stays between them', () => {
    for (const seed of [1, 2, 3, 4, 5]) {
      for (const rising of [true, false]) {
        const pts = points(seed, 60, rising);
        for (let i = 0; i < pts.length - 1; i++) {
          const [x0, y0] = pts[i]!;
          const [x1, y1] = pts[i + 1]!;
          const lo = Math.min(y0, y1) - 1e-9;
          const hi = Math.max(y0, y1) + 1e-9;
          let prev = y0;
          for (let k = 1; k <= 40; k++) {
            const y = smoothAt(pts, x0 + ((x1 - x0) * k) / 40);
            assert.ok(y >= lo && y <= hi, `seed ${seed}: between points ${i} and ${i + 1} the line left [${y0}, ${y1}] (${y})`);
            assert.ok(y1 >= y0 ? y >= prev - 1e-9 : y <= prev + 1e-9, `seed ${seed}: the line turned back between points ${i} and ${i + 1}`);
            prev = y;
          }
        }
      }
    }
  });

  test('the end pieces don\'t overshoot either: a steep start that levels off, a flat start that climbs', () => {
    for (const pts of [[[0, 0], [10, 10], [20, 10]], [[0, 0], [10, 0], [20, 10]], [[0, 0], [10, 10], [20, 10.2], [30, 10.4]]] as Pt[][]) {
      const top = Math.max(...pts.map(([, y]) => y));
      for (let x = 0; x <= pts[pts.length - 1]![0]; x += 0.25) {
        const y = smoothAt(pts, x);
        assert.ok(y >= -1e-9 && y <= top + 1e-9, `${JSON.stringify(pts)}: ${y.toFixed(3)} at x ${x}`);
      }
      for (const c of cubics(smoothPath(pts))) {
        for (let k = 0; k <= 100; k++) {
          const y = pointAt(c, k / 100)[1];
          assert.ok(y >= -0.05 && y <= top + 0.05, `${JSON.stringify(pts)}: drawn ${y.toFixed(3)}`);
        }
      }
    }
  });

  test('a flat stretch is exactly flat, control points and all', () => {
    const pts: Pt[] = [[0, 100], [10, 100], [20, 100], [30, 60], [40, 60], [50, 60], [60, 10]];
    const pieces = cubics(smoothPath(pts));
    for (const i of [0, 1, 3, 4]) {
      const c = pieces[i]!;
      const y = c.p0[1];
      for (const p of [c.c1, c.c2, c.p3]) assert.equal(p[1], y, `piece ${i} bends off its flat`);
    }
  });

  test('the drawn path is the curve smoothAt reads, so marks placed with it sit on the line', () => {
    const pts = points(11, 30, true);
    const pieces = cubics(smoothPath(pts));
    for (const c of pieces) {
      for (const t of [0.13, 0.5, 0.87]) {
        const [x, y] = pointAt(c, t);
        assert.ok(Math.abs(smoothAt(pts, x) - y) < 0.12, `at x ${x.toFixed(2)}: drawn ${y.toFixed(2)}, read ${smoothAt(pts, x).toFixed(2)}`);
      }
    }
  });

  test('reversed, the segments trace the same curve back from the last point', () => {
    const pts = points(3, 12, true);
    const fwd = cubics(smoothPath(pts));
    const last = pts[pts.length - 1]!;
    const back = cubics(`M${last[0].toFixed(1)} ${last[1].toFixed(1)}${smoothSegments(pts, true)}`);
    assert.equal(back.length, fwd.length);
    back.forEach((c, i) => {
      const f = fwd[fwd.length - 1 - i]!;
      assert.deepEqual([c.p0, c.c1, c.c2, c.p3], [f.p3, f.c2, f.c1, f.p0]);
    });
    // And yAt reads either direction alike.
    assert.ok(Math.abs(yAt(back, 50) - yAt(fwd, 50)) < 1e-6);
  });

  test('two points are a straight piece; one point or none draws nothing to curve', () => {
    assert.equal(smoothPath([[0, 0], [30, 30]]), 'M0.0 0.0C10.0 10.0 20.0 20.0 30.0 30.0');
    assert.equal(smoothPath([[5, 5]]), 'M5.0 5.0');
    assert.equal(smoothPath([]), '');
  });

  test('a point at the same x as the one before replaces it, as on a running total', () => {
    assert.equal(smoothPath([[0, 0], [10, 0], [10, 20], [20, 20]]), smoothPath([[0, 0], [10, 20], [20, 20]]));
  });
});
