import { tipAttr } from '../ui/chart-tip.js';
import { isoDayLong } from '../ui/day-label.js';
import { money } from '../ui/day-trail-svg.js';
import { escapeHtml } from '../ui/html.js';

// A project's daily cost as bars, on a y scale of round steps (1, 2 or 5
// × 10ⁿ) up to the first step at or above the tallest day. The bars and grid
// are an SVG stretched to its box; the labels are HTML placed by percentage
// beside and under it, so they keep their size at every width. Each day with
// spend carries its tip (client/chart-tip.ts shows it on hover, tap and the
// arrow keys) on a hit area the plot's height, so the pointer only has to be
// over the day.

export type VelocityDay = { date: string; total: number };

/** 1, 2 or 5 × 10ⁿ: the smallest at or above `raw`. */
export function roundStep(raw: number): number {
  const r = Math.max(raw, 0.01);
  const pow = 10 ** Math.floor(Math.log10(r));
  for (const m of [1, 2, 5]) if (m * pow >= r - 1e-9) return m * pow;
  return 10 * pow;
}

/** The y axis: round steps from 0 to the first at or above the tallest day;
 *  the smallest step that needs no more than six of them. */
export function velocityTicks(max: number): number[] {
  if (max <= 0) return [0];
  const step = roundStep(max / 6);
  const top = Math.ceil(max / step - 1e-9) * step;
  const out: number[] = [];
  for (let v = 0; v <= top + step / 2; v += step) out.push(Math.round(v * 100) / 100);
  return out;
}

/** Which days get a date under them: every 7th back from the last, and the
 *  first when no other mark sits within 5 days of it (the first label runs
 *  rightward from the edge, so it needs more room than the others). */
export function velocityMarks(n: number): number[] {
  const marks = new Set<number>();
  for (let i = n - 1; i >= 0; i -= 7) marks.add(i);
  if (n > 0 && ![...marks].some((i) => i > 0 && i < 6)) marks.add(0);
  return [...marks].sort((a, b) => a - b);
}

// Each day is a 10-unit slot in a 100-unit-tall drawing.
const SLOT = 10;
const BAR = 7;

export function renderVelocityChart(opts: {
  days: readonly VelocityDay[];
  color: string;
  peakDate?: string | null;
  label?: string;
}): string {
  const label = opts.label ?? 'Daily cost';
  // Trim leading zero-spend days so the chart doesn't open with a dead gap.
  let first = 0;
  while (first < opts.days.length - 1 && opts.days[first]!.total <= 0) first++;
  const days = opts.days.slice(first);
  if (days.length === 0) {
    return `<div class="vel" role="img" aria-label="${escapeHtml(label)}: no spend"></div>`;
  }

  const most = Math.max(...days.map((d) => d.total));
  const ticks = velocityTicks(most);
  const top = ticks[ticks.length - 1]! || 1;
  const w = days.length * SLOT;
  const pct = (v: number) => (100 - (v / top) * 100).toFixed(2);

  const grid = ticks
    .map((t) => `<line class="vel-grid" x1="0" x2="${w}" y1="${pct(t)}" y2="${pct(t)}" vector-effect="non-scaling-stroke" />`)
    .join('');
  const peakFill = darken(opts.color, 0.15);
  const bars = days
    .map((d, i) => {
      if (d.total <= 0) return '';
      const h = Math.max(0.6, (d.total / top) * 100);
      const peak = opts.peakDate === d.date;
      // data-lift="fill": these bars carry the project hue, and a fill
      // attribute has no backgroundColor for liftDomBands to rewrite. Each
      // rect keeps its own base, so the peak keeps its darker step across
      // theme flips.
      const tip = tipAttr({ h: isoDayLong(d.date), rows: [[money(d.total), 'spent']], ...(peak ? { note: 'The most in a day' } : {}) });
      return `<g class="vel-day"${tip}><rect class="vel-hit" x="${i * SLOT}" y="0" width="${SLOT}" height="100"/>`
        + `<rect class="vel-bar" x="${i * SLOT + (SLOT - BAR) / 2}" y="${(100 - h).toFixed(2)}" width="${BAR}" height="${h.toFixed(2)}" fill="${escapeHtml(peak ? peakFill : opts.color)}" data-lift="fill"/></g>`;
    })
    .join('');

  // The labels are placed absolutely; an invisible copy of the widest sizes the column.
  const widest = ticks.map((t) => money(t)).sort((a, b) => b.length - a.length)[0]!;
  const yLabels = `<b class="vel-w">${widest}</b>` + ticks.map((t) => `<span style="top:${pct(t)}%">${money(t)}</span>`).join('');
  const xLabels = velocityMarks(days.length)
    .map((i) => {
      const left = ((i + 0.5) / days.length) * 100;
      // The ends sit inside the plot rather than centred past its edge.
      const edge = left < 8 ? ' class="vel-start"' : left > 92 ? ' class="vel-end"' : '';
      return `<span${edge} style="left:${left.toFixed(2)}%">${shortDate(days[i]!.date)}</span>`;
    })
    .join('');

  // A chart the keyboard reaches (one tab stop; the arrows step the days and
  // a live region reads each), so a labelled group rather than an image.
  return `<div class="vel" data-chart role="group" aria-label="${escapeHtml(`${label}; the most in a day ${money(most)}`)}">`
    + `<div class="vel-y" aria-hidden="true">${yLabels}</div>`
    + `<div class="vel-plot"><svg class="vel-svg" viewBox="0 0 ${w} 100" preserveAspectRatio="none" aria-hidden="true">${grid}${bars}</svg>`
    + `<div class="vel-x" aria-hidden="true">${xLabels}</div></div></div>`;
}

function shortDate(iso: string): string {
  // iso is yyyy-mm-dd; parse without a timezone shift.
  const [, m, d] = iso.split('-').map(Number);
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${MONTHS[(m ?? 1) - 1]} ${d ?? 1}`;
}
function darken(hex: string, amount: number): string {
  const h = hex.replace('#', '');
  const ch = (i: number) => Math.max(0, Math.round(parseInt(h.slice(i, i + 2), 16) * (1 - amount))).toString(16).padStart(2, '0');
  return `#${ch(0)}${ch(2)}${ch(4)}`;
}
