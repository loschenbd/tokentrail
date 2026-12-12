import { crossAttr, type ChartCross, type ChartTip } from '../ui/chart-tip.js';

export type SparklinePoint = { date: string; totalUsd: number };

// A small line, stretched to its box. With `tip`, each point carries what it
// says and the <svg> a crosshair (client/chart-tip.ts snaps to the nearest
// point on hover and steps through them with the arrow keys); the caller
// wraps it in a [data-chart] element.
export function renderSparkline(opts: {
  points: readonly SparklinePoint[];
  color: string;
  width?: number;
  height?: number;
  ariaLabel?: string;
  tip?: (p: SparklinePoint, i: number) => ChartTip;
}): string {
  const w = opts.width ?? 80;
  const h = opts.height ?? 16;
  const pad = 1;
  const aria = opts.ariaLabel
    ? ` aria-label="${escapeAttr(opts.ariaLabel)}"`
    : ' aria-hidden="true"';
  if (opts.points.length === 0) {
    return `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none"${aria}></svg>`;
  }
  const max = Math.max(1, ...opts.points.map((p) => p.totalUsd));
  const stepX = (w - pad * 2) / Math.max(1, opts.points.length - 1);
  const xy = opts.points.map((p, i): [number, number] => [
    Number((pad + i * stepX).toFixed(1)),
    Number((h - pad - (p.totalUsd / max) * (h - pad * 2)).toFixed(1)),
  ]);
  const pts = xy.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const tip = opts.tip;
  const cross = tip
    ? crossAttr({ y0: pad, y1: h - pad, pts: xy.map(([x, y], i): ChartCross['pts'][number] => [x, y, tip(opts.points[i]!, i)]) })
    : '';
  return `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none"${aria}${cross}>` +
    // stroke via style (not the presentation attr) so callers can pass a
    // themeable CSS var (e.g. var(--color-stripe-fg)) as well as a hex hue.
    `<polyline points="${pts}" fill="none" style="stroke:${escapeAttr(opts.color)}" stroke-width="1.5" />` +
    `</svg>`;
}

function escapeAttr(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
