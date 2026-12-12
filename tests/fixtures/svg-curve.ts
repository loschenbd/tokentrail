// Reads a path made of M and C commands (as smooth-path.ts writes them) back
// into cubic pieces, so a test can ask where the drawn line is.

export type Cubic = { p0: [number, number]; c1: [number, number]; c2: [number, number]; p3: [number, number] };

export function cubics(d: string): Cubic[] {
  const out: Cubic[] = [];
  let at: [number, number] = [0, 0];
  for (const [, cmd, args] of d.matchAll(/([MC])([^MC]*)/g)) {
    const n = args!.trim().split(/[\s,]+/).filter(Boolean).map(Number);
    if (cmd === 'M') { at = [n[0]!, n[1]!]; continue; }
    for (let i = 0; i + 5 < n.length; i += 6) {
      const piece: Cubic = { p0: at, c1: [n[i]!, n[i + 1]!], c2: [n[i + 2]!, n[i + 3]!], p3: [n[i + 4]!, n[i + 5]!] };
      out.push(piece);
      at = piece.p3;
    }
  }
  return out;
}

/** The point at t (0–1) along one piece. */
export function pointAt(c: Cubic, t: number): [number, number] {
  const u = 1 - t;
  const a = u * u * u, b = 3 * u * u * t, e = 3 * u * t * t, g = t * t * t;
  return [a * c.p0[0] + b * c.c1[0] + e * c.c2[0] + g * c.p3[0], a * c.p0[1] + b * c.c1[1] + e * c.c2[1] + g * c.p3[1]];
}

/** The drawn line's y at x: the piece that spans x, found by bisection on t. */
export function yAt(pieces: Cubic[], x: number): number {
  const c = pieces.find((p) => Math.min(p.p0[0], p.p3[0]) <= x && x <= Math.max(p.p0[0], p.p3[0]));
  if (!c) throw new Error(`no piece of the line spans x = ${x}`);
  const rising = c.p3[0] >= c.p0[0];
  let lo = 0, hi = 1;
  for (let i = 0; i < 50; i++) {
    const mid = (lo + hi) / 2;
    if ((pointAt(c, mid)[0] < x) === rising) lo = mid; else hi = mid;
  }
  return pointAt(c, (lo + hi) / 2)[1];
}
