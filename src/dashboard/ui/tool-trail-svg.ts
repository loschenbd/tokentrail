import type { ToolKey, ToolTrailPayload, DayTrailPayload } from '../client/payload-types.js';
import { TOOL_LABELS, toolColor, toolIcon } from '../lib/tools.js';
import { crossAttr, type ChartCross } from './chart-tip.js';
import { TRAIL_SAMPLE_H, clock, dayTrailSvg, money, niceStep, runningAt } from './day-trail-svg.js';
import { escapeHtml } from './html.js';
import { smoothPath, type Pt } from './smooth-path.js';

// Today's trail by tool: one line for each in its company's colour and one for
// them all, each with a fan out to where it's likely to end the day. The
// usual bands stay off it: five of them, overlapping, would say nothing.
// Choosing one tool draws the ordinary trail for it alone, band and all.
// Pure, like day-trail-svg: drawn on the server, then again at real width.

const TOTAL = 'var(--color-accent)';
/** The smallest usual day and rise one tool's own chart draws, in dollars. */
export const SOLO_LEAST = 0.05;

type Series = { key: ToolKey | 'all'; name: string; color: string; totalUsd: number; line: Array<[number, number]>; projection: DayTrailPayload['projection'] };

/** The tools the chart has a line for: those with spend today. */
export const toolsToday = (p: Pick<DayTrailPayload, 'tools'>): ToolTrailPayload[] => (p.tools ?? []).filter((t) => t.totalUsd > 0);

export function toolTrailSvg(p: DayTrailPayload, width: number): string {
  const W = Math.max(300, Math.round(width));
  const small = W < 520;
  const H = small ? 280 : 330;
  const L = small ? 42 : 52;
  const R = small ? 88 : 152;
  const T = 26;
  const B = 28;
  const f = (n: number) => n.toFixed(1);

  const adds = (s: Pick<Series, 'projection' | 'totalUsd'>, least: number) => !!s.projection && p.nowH < 24 && s.projection.high - s.totalUsd >= least;
  const series: Series[] = [
    { key: 'all', name: 'All tools', color: TOTAL, totalUsd: p.totalUsd, line: p.line, projection: p.projection && p.projection.usd - p.totalUsd >= 1 && p.nowH < 24 ? p.projection : null },
    ...toolsToday(p).map((t): Series => ({
      key: t.key, name: TOOL_LABELS[t.key], color: toolColor(t.key), totalUsd: t.totalUsd, line: t.line, projection: adds(t, SOLO_LEAST) ? t.projection : null,
    })),
  ];

  let first = Infinity;
  for (const [h, v] of p.line) if (v > 0) { first = h; break; }
  const x0 = Number.isFinite(first) ? Math.max(0, Math.min(6, Math.floor(first) - 1)) : 6;
  const top = Math.max(1, ...series.map((s) => Math.max(s.totalUsd, s.projection?.high ?? 0)));
  const step = niceStep(top / 3);
  const yMax = Math.ceil((top * 1.04) / step) * step;
  const X = (h: number) => L + ((Math.max(x0, h) - x0) / (24 - x0)) * (W - L - R);
  const Y = (v: number) => T + (1 - v / yMax) * (H - T - B);
  const nowX = X(p.nowH);
  const endX = X(24);
  const out: string[] = [];

  for (let v = 0; v <= yMax + 1e-9; v += step) {
    out.push(`<line class="dt-grid" x1="${L}" x2="${W - R}" y1="${f(Y(v))}" y2="${f(Y(v))}"/>`);
    out.push(`<text x="${L - 8}" y="${f(Y(v) + 4)}" text-anchor="end">${money(v)}</text>`);
  }
  const every = small ? 6 : 3;
  for (let h = Math.ceil(x0 / every) * every; h <= 24; h += every) {
    out.push(`<text x="${f(X(h))}" y="${H - 6}" text-anchor="middle">${String(h % 24).padStart(2, '0')}:00</text>`);
  }

  // Every fan before any line, so none covers one.
  for (const s of series) {
    if (!s.projection) continue;
    out.push(`<polygon class="tt-fan" style="fill:${s.color}" points="${f(nowX)},${f(Y(s.totalUsd))} ${f(endX)},${f(Y(s.projection.high))} ${f(endX)},${f(Y(s.projection.low))}"/>`);
  }
  out.push(`<line class="dt-now" x1="${f(nowX)}" x2="${f(nowX)}" y1="${T}" y2="${H - B}"/>`);
  out.push(`<text class="dt-nowlbl" x="${f(nowX)}" y="${T - 10}" text-anchor="${nowX > endX - 40 ? 'end' : nowX < L + 40 ? 'start' : 'middle'}">now · ${clock(p.nowH)}</text>`);

  // The same half-hour samples as the total's own chart. The biggest is drawn
  // last, on top, where small tools' lines run together along the bottom.
  const sampled: number[] = [];
  for (let h = x0; h < p.nowH - TRAIL_SAMPLE_H / 2; h += TRAIL_SAMPLE_H) sampled.push(h);
  for (const s of [...series].reverse()) {
    const y = Y(s.totalUsd);
    const pts: Pt[] = [...sampled.map((h): Pt => [X(h), Y(runningAt(s.line, h))]), [nowX, y]];
    const end = s.projection ? Y(s.projection.usd) : y;
    out.push(`<line class="${s.projection ? 'tt-proj' : 'tt-flat'}" style="stroke:${s.color}" x1="${f(nowX)}" y1="${f(y)}" x2="${f(endX)}" y2="${f(end)}"/>`);
    out.push(`<path class="tt-line" style="stroke:${s.color}" d="${smoothPath(pts)}"/>`);
    out.push(`<circle class="tt-dot" style="fill:${s.color}" cx="${f(nowX)}" cy="${f(y)}" r="4.6"/>`);
  }

  // Labels at the right, each beside its line's end, or as near as the ones
  // around it leave room for, with a stroke back to the end it moved from.
  // A phone has room for the mark and the figure; the table names the marks.
  const GAP = 20;
  const labels = series
    .map((s) => { const y0 = Y(s.projection?.usd ?? s.totalUsd); return { s, y0, y: y0 }; })
    .sort((a, b) => b.y0 - a.y0 || a.s.totalUsd - b.s.totalUsd);
  let floor = H - B - 4;
  for (const l of labels) {
    l.y = Math.min(l.y, floor);
    floor = l.y - GAP;
  }
  // The stack rose past the top: push it back down from there.
  let ceil = T + 6;
  for (const l of [...labels].reverse()) {
    l.y = Math.max(l.y, ceil);
    ceil = l.y + GAP;
  }
  for (const { s, y0, y } of labels) {
    if (Math.abs(y - y0) > 3) out.push(`<path class="tt-lead" style="stroke:${s.color}" d="M${f(endX + 2)} ${f(y0)}L${f(endX + 9)} ${f(y)}"/>`);
    out.push(s.key === 'all'
      ? `<line class="tt-key" x1="${f(endX + 13)}" x2="${f(endX + 25)}" y1="${f(y)}" y2="${f(y)}"/>`
      : toolIcon(s.key, 15, 'trail', { x: endX + 12, y: y - 7.5 }));
    const usd = s.projection ? `≈ ${money(s.projection.usd)}` : money(s.totalUsd);
    out.push(`<text class="lbl" x="${f(endX + 32)}" y="${f(y + 4.5)}">${small ? '' : `${s.key === 'claude' ? 'Claude' : s.name} `}${usd}</text>`);
  }
  if (series.some((s) => s.projection)) out.push(`<text x="${W}" y="${T - 10}" text-anchor="end">by midnight</text>`);

  // The crosshair says every tool at that hour, and past now where each is heading.
  const rowsAt = (usd: (s: Series) => number, approx: boolean): Array<[string, string, string]> =>
    series.map((s) => [`${approx && s.projection ? '≈ ' : ''}${money(usd(s))}`, s.name, s.color]);
  const pts: ChartCross['pts'] = sampled.map((h) => [
    Number(f(X(h))), Number(f(Y(runningAt(p.line, h)))), { h: clock(h), rows: rowsAt((s) => runningAt(s.line, h), false) },
  ]);
  pts.push([Number(f(nowX)), Number(f(Y(p.totalUsd))), { h: `now, ${clock(p.nowH)}`, rows: rowsAt((s) => s.totalUsd, false) }]);
  if (series.some((s) => s.projection)) {
    const all = series[0]!;
    pts.push([Number(f(endX)), Number(f(Y(all.projection?.usd ?? all.totalUsd))), { h: 'midnight, projected', rows: rowsAt((s) => s.projection?.usd ?? s.totalUsd, true) }]);
  }
  const label = `Running total of today's estimated spend by tool: ${series.map((s) => `${s.name} ${money(s.totalUsd)}${s.projection ? `, heading for about ${money(s.projection.usd)}` : ''}`).join('; ')}.`;
  return `<svg class="day-trail-chart tool-trail-chart" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${escapeHtml(label)}"${crossAttr({ y0: T, y1: H - B, pts })}>${out.join('')}</svg>`;
}

/** Whether one tool's own trail draws a projection: day-trail-svg's own test. */
export const soloFans = (p: Pick<DayTrailPayload, 'nowH'>, t: Pick<ToolTrailPayload, 'projection' | 'totalUsd'>): boolean =>
  !!t.projection && p.nowH < 24 && t.projection.usd - t.totalUsd >= SOLO_LEAST;

/** One tool's own trail: the day's chart, scaled to it, with its usual band. */
export function soloTrailSvg(p: DayTrailPayload, key: ToolKey, width: number): string {
  const t = p.tools?.find((x) => x.key === key);
  if (!t) return '';
  const label = `Running total of today's estimated ${TOOL_LABELS[key]} spend: ${money(t.totalUsd)} at ${clock(p.nowH)}.`;
  return dayTrailSvg({ nowH: p.nowH, totalUsd: t.totalUsd, line: t.line, band: t.band, projection: t.projection, merges: [], rebuilds: [], label }, width, SOLO_LEAST);
}
