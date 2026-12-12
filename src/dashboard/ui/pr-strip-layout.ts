// Where the PR strip's marks and labels go (render/spend.ts renderPrStrip).
// Each PR is a dot on a log scale of cost; dots that would touch step onto
// another of a few lanes. A row with more PRs at about one cost than there
// are lanes is counted in bars instead, a bar for each band of cost, so a
// heavy month never piles dots on each other.
//
// Positions are fractions of the track (CSS places them), so what fits is
// checked at the narrowest track a layout is drawn for: the strip is drawn
// twice, wide and narrow, and CSS shows the one that fits its card. A dot or
// label clear of its neighbours at the narrowest is clear at any width.
// Pure, so tests run it.

/** A dot's diameter, and the least distance between the centres of two dots in one lane: the dot and its ring. */
export const DOT_PX = 14;
export const DOT_PITCH_PX = 16;
/** The lanes a dot can step onto, in px from the middle of the dots: the middle first, then outwards. */
export const LANES = [0, -11, 11, -22, 22] as const;
/** The narrowest track each layout is drawn for. */
export const STRIP_WIDTHS = { wide: 600, narrow: 230 } as const;
export type StripFit = keyof typeof STRIP_WIDTHS;
/** A bar's band of cost, at the layout's narrowest: wide enough to point at with a 2px gap between bars. */
export const BIN_PX = 12;

export type RowMarks =
  | { kind: 'dots'; dots: Array<{ i: number; p: number; dy: number }> }
  | { kind: 'bars'; bins: Array<{ p: number; w: number; members: number[] }> };

/** Where a fraction of the track is, in px from its left edge: a dot at either end stays whole. */
export function trackX(p: number, trackPx: number): number {
  return DOT_PX / 2 + p * (trackPx - DOT_PX);
}

/** A label's width in px: 0.6em a character is generous for the sans. */
export function textPx(s: string, px = 12): number {
  return s.length * px * 0.6;
}

/**
 * A row's PRs at positions `ps` (0–1 along the scale, by index), on a track
 * at least `trackPx` wide: dots, cheapest first, each on the first lane
 * where it clears every dot so far by a dot's pitch, centre to centre (the
 * lanes are closer than a dot is wide, so a dot in the next lane counts
 * too); or, when one finds no lane, bars counting the PRs in each band of
 * cost. Cheapest first, the last dot in each lane is the nearest one.
 */
export function placeRow(ps: readonly number[], trackPx: number): RowMarks {
  const usable = trackPx - DOT_PX;
  const order = ps.map((p, i) => ({ p, i })).sort((a, b) => a.p - b.p || a.i - b.i);
  const last: number[] = LANES.map(() => -Infinity);
  const dots: Array<{ i: number; p: number; dy: number }> = [];
  const clears = (p: number, lane: number) =>
    LANES.every((dy, k) => Math.hypot((p - last[k]!) * usable, dy - LANES[lane]!) >= DOT_PITCH_PX - 1e-9);
  for (const { p, i } of order) {
    const lane = LANES.findIndex((_, k) => clears(p, k));
    if (lane < 0) return { kind: 'bars', bins: bins(ps, usable) };
    last[lane] = p;
    dots.push({ i, p, dy: LANES[lane]! });
  }
  return { kind: 'dots', dots };
}

function bins(ps: readonly number[], usable: number): Array<{ p: number; w: number; members: number[] }> {
  const n = Math.max(1, Math.floor(usable / BIN_PX));
  const by = new Map<number, number[]>();
  ps.forEach((p, i) => {
    const k = Math.min(n - 1, Math.max(0, Math.floor(p * n)));
    by.set(k, [...(by.get(k) ?? []), i]);
  });
  return [...by.entries()].sort((a, b) => a[0] - b[0]).map(([k, members]) => ({ p: k / n, w: 1 / n, members }));
}

export type Anchor = 'mid' | 'start' | 'end';

/** A label's left and right in px, set centred on p, from just left of it, or to just right of it (as the CSS sets it). */
export function labelSpan(p: number, w: number, anchor: Anchor, trackPx: number): { l: number; r: number } {
  const x = trackX(p, trackPx);
  const l = anchor === 'mid' ? x - w / 2 : anchor === 'start' ? x - DOT_PX / 2 : x + DOT_PX / 2 - w;
  return { l, r: l + w };
}

/** How a label of `w` px at p stays inside the track: centred if it can, else from its left or right; null if it can't. */
export function labelAnchor(p: number, w: number, trackPx: number): Anchor | null {
  for (const a of ['mid', 'start', 'end'] as const) {
    const s = labelSpan(p, w, a, trackPx);
    if (s.l >= 0 && s.r <= trackPx) return a;
  }
  return null;
}

/** Which of the axis's labels (centred on their ticks) to show: both ends, then each between that clears those shown by 6px. */
export function axisShown(ps: readonly number[], ws: readonly number[], trackPx: number): boolean[] {
  const span = (i: number) => ({ l: trackX(ps[i]!, trackPx) - ws[i]! / 2 - 3, r: trackX(ps[i]!, trackPx) + ws[i]! / 2 + 3 });
  const shown = ps.map((_, i) => i === 0 || i === ps.length - 1);
  const kept = shown.flatMap((on, i) => (on ? [span(i)] : []));
  for (let i = 1; i < ps.length - 1; i++) {
    const s = span(i);
    if (kept.some((k) => s.l < k.r && k.l < s.r)) continue;
    kept.push(s);
    shown[i] = true;
  }
  return shown;
}
