// Smooth lines through a chart's points: a monotone cubic (Steffen's method,
// the curve d3 calls curveMonotoneX), drawn as SVG cubic Béziers.
//
// The curve passes through every point and never overshoots one: between two
// points it stays between their values. So a running total never seems to dip
// or to pass its own total, a flat stretch stays exactly flat, and a mark
// placed on a point sits on the line. Pure, so the server and the browser draw
// the same curve.

export type Pt = readonly [x: number, y: number];

type Curve = { xs: number[]; ys: number[]; ms: number[] };

// Points with x strictly increasing; a point at the same x as the one before
// replaces it (the later value wins, as on a running total).
function curve(points: readonly Pt[]): Curve {
  const xs: number[] = [];
  const ys: number[] = [];
  for (const [x, y] of points) {
    if (xs.length > 0 && x <= xs[xs.length - 1]!) {
      if (x === xs[xs.length - 1]) ys[ys.length - 1] = y;
      continue;
    }
    xs.push(x);
    ys.push(y);
  }
  return { xs, ys, ms: tangents(xs, ys) };
}

// The slope at each point. Inside: Steffen's, which is zero wherever the line
// turns or goes flat and never steep enough to overshoot. At the ends: d3's,
// from the end's secant and its neighbour's slope.
function tangents(xs: number[], ys: number[]): number[] {
  const n = xs.length;
  const ms = new Array<number>(n).fill(0);
  if (n < 2) return ms;
  const h: number[] = [];
  const s: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    h.push(xs[i + 1]! - xs[i]!);
    s.push((ys[i + 1]! - ys[i]!) / h[i]!);
  }
  if (n === 2) return [s[0]!, s[0]!];
  for (let i = 1; i < n - 1; i++) {
    const a = s[i - 1]!;
    const b = s[i]!;
    const p = (a * h[i]! + b * h[i - 1]!) / (h[i - 1]! + h[i]!);
    ms[i] = (Math.sign(a) + Math.sign(b)) * Math.min(Math.abs(a), Math.abs(b), 0.5 * Math.abs(p)) || 0;
  }
  ms[0] = (3 * s[0]! - ms[1]!) / 2;
  ms[n - 1] = (3 * s[n - 2]! - ms[n - 2]!) / 2;
  return ms;
}

const f = (n: number) => n.toFixed(1);

function segment(c: Curve, i: number, reverse: boolean): string {
  const { xs, ys, ms } = c;
  const h = xs[i + 1]! - xs[i]!;
  const c1: Pt = [xs[i]! + h / 3, ys[i]! + (ms[i]! * h) / 3];
  const c2: Pt = [xs[i + 1]! - h / 3, ys[i + 1]! - (ms[i + 1]! * h) / 3];
  const [a, b, end]: [Pt, Pt, Pt] = reverse ? [c2, c1, [xs[i]!, ys[i]!]] : [c1, c2, [xs[i + 1]!, ys[i + 1]!]];
  return `C${f(a[0])} ${f(a[1])} ${f(b[0])} ${f(b[1])} ${f(end[0])} ${f(end[1])}`;
}

/** The whole line as path data, starting with M at the first point. */
export function smoothPath(points: readonly Pt[]): string {
  const c = curve(points);
  if (c.xs.length === 0) return '';
  return `M${f(c.xs[0]!)} ${f(c.ys[0]!)}${smoothSegments(points)}`;
}

/**
 * The line's curves only, no M: from the first point to the last, or with
 * `reverse` from the last back to the first (to close an area along it).
 */
export function smoothSegments(points: readonly Pt[], reverse = false): string {
  const c = curve(points);
  const out: string[] = [];
  for (let i = 0; i < c.xs.length - 1; i++) out.push(segment(c, i, reverse));
  return (reverse ? out.reverse() : out).join('');
}

/** The line's y at x, on the drawn curve; the end's y beyond either end. */
export function smoothAt(points: readonly Pt[], x: number): number {
  const { xs, ys, ms } = curve(points);
  const n = xs.length;
  if (n === 0) return 0;
  if (x <= xs[0]!) return ys[0]!;
  if (x >= xs[n - 1]!) return ys[n - 1]!;
  let i = 0;
  while (xs[i + 1]! < x) i++;
  const h = xs[i + 1]! - xs[i]!;
  const t = (x - xs[i]!) / h;
  const t2 = t * t;
  const t3 = t2 * t;
  return (2 * t3 - 3 * t2 + 1) * ys[i]! + (t3 - 2 * t2 + t) * h * ms[i]!
    + (-2 * t3 + 3 * t2) * ys[i + 1]! + (t3 - t2) * h * ms[i + 1]!;
}
