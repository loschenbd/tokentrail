import type { MonthTrailVM } from '../data/spend.js';
import { money, niceStep } from './day-trail-svg.js';
import { escapeHtml } from './html.js';
import { smoothPath } from './smooth-path.js';

// The month's trail as an SVG string: the running total day by day (a smooth
// curve through each day's end, never dipping between them), the
// budget as a line, and for the month under way a dashed line and a fan to
// the month's end. Drawn once, on the server, at the width of Spend's side
// column. The calendar beside it holds each day's figure as a table, so the
// chart only has to show the shape.

/** The width it's drawn at: Spend's side column, less the card's padding. */
export const MONTH_TRAIL_W = 360;

/** A forecast is a rough figure: to the dollar under $100, the ten under $1,000, then the hundred. */
export function near(usd: number): string {
  const unit = usd < 100 ? 1 : usd < 1000 ? 10 : 100;
  return money(Math.round(usd / unit) * unit);
}

function axisMoney(v: number): string {
  return v >= 1000 ? `$${(v / 1000).toLocaleString('en-US', { maximumFractionDigits: 1 })}k` : money(v);
}

/** "$750–1,100": a forecast's range, its second figure without the sign. */
export function nearRange(low: number, high: number): string {
  return `${near(low)}–${near(high).slice(1)}`;
}

export function monthTrailSvg(t: MonthTrailVM, o: { label: string; monthName: string }): string {
  const W = MONTH_TRAIL_W;
  const H = 250;
  const L = 44;
  const R = 86;
  const T = 22;
  const B = 26;
  const f = (n: number) => n.toFixed(1);
  const fc = t.forecast;
  const top = Math.max(t.totalUsd, fc?.highUsd ?? 0, t.budgetUsd ?? 0, 1);
  const step = niceStep(top / 3);
  const yMax = Math.ceil((top * 1.04) / step) * step;
  const X = (d: number) => L + (d / Math.max(1, t.days)) * (W - L - R);
  const Y = (v: number) => T + (1 - v / yMax) * (H - T - B);
  const out: string[] = [];

  for (let v = 0; v <= yMax + 1e-9; v += step) {
    out.push(`<line class="dt-grid" x1="${L}" x2="${W - R}" y1="${f(Y(v))}" y2="${f(Y(v))}"/>`);
    out.push(`<text x="${L - 8}" y="${f(Y(v) + 4)}" text-anchor="end">${axisMoney(v)}</text>`);
  }
  for (const d of [1, 8, 15, 22, 29]) {
    if (d <= t.days) out.push(`<text x="${f(X(d))}" y="${H - 6}" text-anchor="middle">${d}</text>`);
  }

  // Each day's running total on hover, over the whole column the day spans.
  for (const [d, v] of t.line) {
    if (d === 0) continue;
    const said = `${d} ${o.monthName}: ${money(v)} by the end of the day`;
    out.push(`<rect class="mt-hit" x="${f(X(d - 1))}" y="${T}" width="${f(X(d) - X(d - 1))}" height="${H - T - B}"><title>${escapeHtml(said)}</title></rect>`);
  }

  // Labels down the right edge, kept clear of each other.
  const right: Array<{ y: number; lines: Array<[string, string]> }> = [];
  if (t.budgetUsd) {
    const y = Y(t.budgetUsd);
    out.push(`<line class="mt-budget" x1="${L}" x2="${W - R}" y1="${f(y)}" y2="${f(y)}"/>`);
    right.push({ y: y + 4, lines: [[`${money(t.budgetUsd)} budget`, 'mt-budget-l']] });
  }
  const last = t.line[t.line.length - 1]!;
  if (fc && t.today !== null) {
    const x0 = X(t.today);
    const y0 = Y(t.totalUsd);
    out.push(`<polygon class="dt-fan" points="${f(x0)},${f(y0)} ${f(X(t.days))},${f(Y(fc.highUsd))} ${f(X(t.days))},${f(Y(fc.lowUsd))}"/>`);
    out.push(`<line class="dt-proj" x1="${f(x0)}" y1="${f(y0)}" x2="${f(X(t.days))}" y2="${f(Y(fc.usd))}"/>`);
    right.push({ y: Y(fc.usd) + 4, lines: [[`≈ ${near(fc.usd)}`, 'lbl'], [nearRange(fc.lowUsd, fc.highUsd), '']] });
  } else if (t.today === null && last[0] === t.days) {
    right.push({ y: Y(last[1]) + 4, lines: [[money(last[1]), 'lbl']] });
  }
  right.sort((a, b) => a.y - b.y);
  for (let i = 1; i < right.length; i++) {
    const prev = right[i - 1]!;
    const floor = prev.y + prev.lines.length * 16 + 2;
    if (right[i]!.y < floor) right[i]!.y = floor;
  }
  for (const lab of right) {
    lab.lines.forEach(([text, cls], i) => {
      out.push(`<text${cls ? ` class="${cls}"` : ''} x="${f(W - R + 8)}" y="${f(lab.y + i * 16)}">${escapeHtml(text)}</text>`);
    });
  }

  out.push(`<path class="dt-line" d="${smoothPath(t.line.map(([d, v]) => [X(d), Y(v)]))}"/>`);
  if (t.today !== null) {
    const x = X(t.today);
    const y = Y(t.totalUsd);
    out.push(`<circle class="dt-dot" cx="${f(x)}" cy="${f(y)}" r="5"/>`);
    // Under the line, where the fan isn't; on the left of the dot late in the month.
    const late = t.today > t.days * 0.6;
    out.push(`<text class="lbl" x="${f(late ? x - 8 : x + 8)}" y="${f(Math.min(H - B - 4, y + 18))}"${late ? ' text-anchor="end"' : ''}>${money(t.totalUsd)}</text>`);
  }
  return `<svg class="day-trail-chart month-trail-chart" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${escapeHtml(o.label)}">${out.join('')}</svg>`;
}
