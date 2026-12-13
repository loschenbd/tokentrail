import { escapeHtml } from './html.js';

// What every chart's marks say when they're pointed at, tapped or reached
// with the keyboard, and the pure parts of finding and placing it. The
// renderers (server and browser) write a mark's tip into a data-tip
// attribute; client/chart-tip.ts reads it and shows it, with textContent
// only. Pure, so the server and the browser share it and tests run it.
//
// A chart is an HTML element with data-chart around the marks (a <div>, a
// <figure>, a <span>), never the <svg> itself: the ring and focus styles
// select `[data-chart] svg …`, and browsers ring a focused svg after a tap.
// The client warns in the console when it finds an svg[data-chart].

/** A mark's tip. Values lead, labels follow. */
export type ChartTip = {
  /** The first line: when or what, e.g. "14:32" or "#12 Cache tiles". */
  h?: string;
  /**
   * Value-first rows: [value, label], or [value, label, swatch]. A swatch is
   * the colour its mark paints, in the form that follows the theme
   * (lib/feature-colors.ts themed): a palette variable (`var(--series-3)`), or
   * `light-dark(#rrggbb, #rrggbb)` for a hue off the palette. A plain `#rgb` /
   * `#rrggbb` is accepted too, and shows as that colour in both themes.
   */
  rows?: Array<[string, string] | [string, string, string]>;
  /** A plain sentence under the rows. */
  note?: string;
  /** Where a click goes, on this dashboard; a pinned tip offers it as a link. */
  href?: string;
  /** The pinned tip's link text (default "Open"). */
  go?: string;
};

/** A line chart's crosshair, in the SVG's own units: the plot's top and bottom, and the points it snaps to. */
export type ChartCross = { y0: number; y1: number; pts: Array<[number, number, ChartTip]> };

/** A rectangle in screen pixels. */
export type Box = { l: number; t: number; r: number; b: number };

/** ` data-tip="…"`, for a mark's opening tag. */
export function tipAttr(t: ChartTip): string {
  return ` data-tip="${escapeHtml(JSON.stringify(t))}"`;
}

/** ` data-cross="…"`, for a line chart's <svg>. */
export function crossAttr(c: ChartCross): string {
  return ` data-cross="${escapeHtml(JSON.stringify(c))}"`;
}

const str = (v: unknown): v is string => typeof v === 'string';
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
// Same-site paths only: no scheme, no //host, no backslashes or spaces.
const LOCAL_HREF = /^\/(?![/\\])[^\s\\]*$/;
const SWATCH = /^(?:var\(--[a-z0-9-]+\)|light-dark\(#[0-9a-f]{6}, #[0-9a-f]{6}\)|#[0-9a-f]{3}|#[0-9a-f]{6})$/i;

function cleanTip(o: unknown): ChartTip | null {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  const src = o as Record<string, unknown>;
  const t: ChartTip = {};
  if (str(src.h) && src.h) t.h = src.h;
  if (Array.isArray(src.rows)) {
    const rows: NonNullable<ChartTip['rows']> = [];
    for (const r of src.rows) {
      if (!Array.isArray(r) || r.length < 2 || !str(r[0]) || !str(r[1])) continue;
      rows.push(str(r[2]) && SWATCH.test(r[2]) ? [r[0], r[1], r[2]] : [r[0], r[1]]);
    }
    if (rows.length) t.rows = rows;
  }
  if (str(src.note) && src.note) t.note = src.note;
  if (!t.h && !t.rows && !t.note) return null;
  if (str(src.href) && LOCAL_HREF.test(src.href)) t.href = src.href;
  if (t.href && str(src.go) && src.go) t.go = src.go;
  return t;
}

/** A data-tip attribute's value as a tip, or null when it says nothing usable. */
export function parseTip(raw: string | null | undefined): ChartTip | null {
  if (!raw) return null;
  try {
    return cleanTip(JSON.parse(raw));
  } catch {
    return null;
  }
}

/** A data-cross attribute's value, or null when there's nothing to snap to. */
export function parseCross(raw: string | null | undefined): ChartCross | null {
  if (!raw) return null;
  let o: unknown;
  try {
    o = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!o || typeof o !== 'object') return null;
  const src = o as Record<string, unknown>;
  if (!num(src.y0) || !num(src.y1) || !Array.isArray(src.pts)) return null;
  const pts: ChartCross['pts'] = [];
  for (const p of src.pts) {
    if (!Array.isArray(p) || !num(p[0]) || !num(p[1])) continue;
    const tip = cleanTip(p[2]);
    if (tip) pts.push([p[0], p[1], tip]);
  }
  return pts.length ? { y0: src.y0, y1: src.y1, pts } : null;
}

/** The tip as one sentence, for the live region the keyboard reads. */
export function tipText(t: ChartTip): string {
  const parts = [t.h, ...(t.rows ?? []).map(([v, l]) => (l ? `${v} ${l}` : v)), t.note];
  return parts
    .filter((s): s is string => !!s && !!s.trim())
    .map((s) => s.trim().replace(/\.$/, ''))
    .join('. ') + '.';
}

/**
 * The mark a point means: one it's inside (the smallest, when marks overlap),
 * else the nearest within `reach` pixels. -1 for none.
 */
export function nearestBox(boxes: Box[], x: number, y: number, reach: number): number {
  let best = -1;
  let bestD = Infinity;
  let bestArea = Infinity;
  let bestC = Infinity;
  boxes.forEach((b, i) => {
    const dx = Math.max(b.l - x, 0, x - b.r);
    const dy = Math.max(b.t - y, 0, y - b.b);
    const d = Math.hypot(dx, dy);
    if (d > reach) return;
    const area = (b.r - b.l) * (b.b - b.t);
    const c = Math.hypot((b.l + b.r) / 2 - x, (b.t + b.b) / 2 - y);
    if (d < bestD || (d === bestD && (area < bestArea || (area === bestArea && c < bestC)))) {
      best = i;
      bestD = d;
      bestArea = area;
      bestC = c;
    }
  });
  return best;
}

/** The index of the x nearest `x`, or -1 when there are none. */
export function nearestX(xs: number[], x: number): number {
  let best = -1;
  let bestD = Infinity;
  xs.forEach((v, i) => {
    const d = Math.abs(v - x);
    if (d < bestD) {
      best = i;
      bestD = d;
    }
  });
  return best;
}

/**
 * The mark a key moves to from `cur` (-1: none yet). Left and right follow the
 * order the marks are drawn in (time on a trail, days on a calendar), Home and
 * End go to the ends, and up and down go to the nearest mark in the next row.
 */
export function stepIndex(boxes: Box[], cur: number, key: string): number {
  const n = boxes.length;
  if (n === 0) return -1;
  switch (key) {
    case 'ArrowRight':
      return cur < 0 ? 0 : Math.min(n - 1, cur + 1);
    case 'ArrowLeft':
      return cur < 0 ? n - 1 : Math.max(0, cur - 1);
    case 'Home':
      return 0;
    case 'End':
      return n - 1;
    case 'ArrowUp':
    case 'ArrowDown': {
      if (cur < 0) return 0;
      const mid = (b: Box) => [(b.l + b.r) / 2, (b.t + b.b) / 2] as const;
      const [cx, cy] = mid(boxes[cur]!);
      const down = key === 'ArrowDown';
      const rows = boxes
        .map((b, i) => ({ i, dx: Math.abs(mid(b)[0] - cx), dy: down ? mid(b)[1] - cy : cy - mid(b)[1] }))
        .filter((c) => c.dy > 1);
      if (!rows.length) return cur;
      const next = Math.min(...rows.map((c) => c.dy));
      return rows.filter((c) => c.dy <= next + 2).sort((a, b) => a.dx - b.dx)[0]!.i;
    }
    default:
      return cur;
  }
}

/**
 * Where a w×h tip goes for a target, in a vw×vh viewport: centred above it
 * (below when the top would clip), or beside it for a crosshair point (right,
 * or left near the edge). Always 8px clear of the viewport's edges.
 */
export function placeTip(
  target: Box,
  w: number,
  h: number,
  vw: number,
  vh: number,
  side: 'above' | 'beside' = 'above',
): { left: number; top: number } {
  const M = 8;
  const clampX = (x: number) => Math.max(M, Math.min(x, vw - w - M));
  const clampY = (y: number) => Math.max(M, Math.min(y, vh - h - M));
  if (side === 'beside') {
    const right = target.r + 14;
    const left = right + w <= vw - M ? right : target.l - 14 - w;
    return { left: clampX(left), top: clampY((target.t + target.b) / 2 - h / 2) };
  }
  const above = target.t - h - 6;
  return {
    left: clampX((target.l + target.r) / 2 - w / 2),
    top: above >= M ? above : target.b + 6,
  };
}
