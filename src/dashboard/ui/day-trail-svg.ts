import { escapeHtml } from './html.js';
import { smoothAt, smoothPath, smoothSegments, type Pt } from './smooth-path.js';
import type { DayTrailPayload, TrailRebuildMark } from '../client/payload-types.js';

// Today's trail as an SVG string: the running total against a usual-weekday
// band, a dashed projection to midnight with its range, ◆ for PRs merged and
// ○ for caches rebuilt. Pure, so the server draws it once at desktop width
// (the page works without JavaScript) and the browser draws it again at the
// element's real width, where 12px labels stay 12px on a phone.

export type { DayTrailPayload };

// How often the running total is sampled for its curve, in hours. Spend
// arrives in steps, one a call; sampled each half hour, the line rises
// smoothly through the half hour its calls fell in.
export const TRAIL_SAMPLE_H = 0.5;

const CAUSE: Record<TrailRebuildMark['cause'], string> = {
  idle_long: 'after over an hour idle, or a resume',
  idle_short: 'after 5 to 60 minutes idle',
  trimmed: 'right after the context was compacted',
  other: 'with no pause (a model or setting change)',
};

export function dayTrailSvg(p: DayTrailPayload, width: number): string {
  const W = Math.max(300, Math.round(width));
  const small = W < 520;
  const H = small ? 230 : 270;
  const L = small ? 42 : 52;
  const R = small ? 80 : 108;
  const T = 26;
  const B = 28;

  // Start an hour before anything happened, today or on a usual day, and no
  // later than 06:00, so every day is framed alike.
  let first = Infinity;
  for (const [h, v] of p.line) if (v > 0) { first = Math.min(first, h); break; }
  if (p.band) {
    const i = p.band.p75.findIndex((v) => v > 0);
    if (i > 0) first = Math.min(first, i - 1);
  }
  const x0 = Number.isFinite(first) ? Math.max(0, Math.min(6, Math.floor(first) - 1)) : 6;
  const x1 = 24;

  const top = Math.max(p.totalUsd, p.projection?.high ?? 0, p.band?.p75[24] ?? 0, 1);
  const step = niceStep(top / 3);
  const yMax = Math.ceil((top * 1.04) / step) * step;
  const X = (h: number) => L + ((Math.max(x0, h) - x0) / (x1 - x0)) * (W - L - R);
  const Y = (v: number) => T + (1 - v / yMax) * (H - T - B);
  const f = (n: number) => n.toFixed(1);
  const out: string[] = [];

  for (let v = 0; v <= yMax + 1e-9; v += step) {
    out.push(`<line class="dt-grid" x1="${L}" x2="${W - R}" y1="${f(Y(v))}" y2="${f(Y(v))}"/>`);
    out.push(`<text x="${L - 8}" y="${f(Y(v) + 4)}" text-anchor="end">${money(v)}</text>`);
  }
  const every = small ? 6 : 3;
  for (let h = Math.ceil(x0 / every) * every; h <= x1; h += every) {
    out.push(`<text x="${f(X(h))}" y="${H - 6}" text-anchor="middle">${String(h % 24).padStart(2, '0')}:00</text>`);
  }

  // The usual band, and where it ends. A weekday that usually spends under
  // $1 all day has no band worth drawing: a flat line along $0.
  const rightLabels: Array<{ y: number; lines: Array<[string, string]> }> = [];
  if (p.band && p.band.p75[24]! >= 1) {
    const hrs: number[] = [];
    for (let h = Math.floor(x0); h <= 24; h++) hrs.push(h);
    // Each edge a smooth curve through its hours: along the top, then back
    // along the bottom.
    const upper: Pt[] = hrs.map((h) => [X(h), Y(p.band!.p75[h]!)]);
    const lower: Pt[] = hrs.map((h) => [X(h), Y(p.band!.p25[h]!)]);
    out.push(`<path class="dt-band" d="${smoothPath(upper)}L${f(X(24))} ${f(Y(p.band.p25[24]!))}${smoothSegments(lower, true)}Z"/>`);
    rightLabels.push({
      y: Y((p.band.p25[24]! + p.band.p75[24]!) / 2),
      lines: [['dt-usual', 'usual'], ['', `${money(p.band.p25[24]!)}–${money(p.band.p75[24]!)}`]],
    });
  }

  const nowX = X(p.nowH);
  const nowY = Y(p.totalUsd);
  // The projection, when the rest of a usual day adds at least a dollar.
  if (p.projection && p.nowH < 24 && p.projection.usd - p.totalUsd >= 1) {
    const pr = p.projection;
    out.push(`<polygon class="dt-fan" points="${f(nowX)},${f(nowY)} ${f(X(24))},${f(Y(pr.high))} ${f(X(24))},${f(Y(pr.low))}"/>`);
    out.push(`<line class="dt-proj" x1="${f(nowX)}" y1="${f(nowY)}" x2="${f(X(24))}" y2="${f(Y(pr.usd))}"/>`);
    rightLabels.push({ y: Y(pr.usd), lines: [['lbl', `≈ ${money(pr.usd)}`], ['', 'by midnight']] });
  }
  // Keep the right-hand labels apart (two lines each, 16px a line) and
  // inside the plot, clear of the hour labels under it.
  const lo = T + 12;
  const hi = H - B - 22;
  const GAP = 36;
  rightLabels.sort((a, b) => a.y - b.y);
  // Down from the top, each at least a label below the one above; then up
  // from the bottom, so the last one isn't pushed under the plot.
  rightLabels.forEach((lab, i) => {
    lab.y = Math.min(hi, Math.max(lo, lab.y, i > 0 ? rightLabels[i - 1]!.y + GAP : -Infinity));
  });
  for (let i = rightLabels.length - 2; i >= 0; i--) {
    rightLabels[i]!.y = Math.min(rightLabels[i]!.y, rightLabels[i + 1]!.y - GAP);
  }
  for (const lab of rightLabels) {
    lab.lines.forEach(([cls, text], i) => {
      out.push(`<text${cls ? ` class="${cls}"` : ''} x="${f(X(24) + 8)}" y="${f(lab.y + i * 16)}">${escapeHtml(text)}</text>`);
    });
  }

  out.push(`<line class="dt-now" x1="${f(nowX)}" x2="${f(nowX)}" y1="${T}" y2="${H - B}"/>`);
  // The running total as a smooth curve through its half-hourly samples and
  // the dot. It stays flat while nothing is spent, so a quiet morning never
  // reads as a slow climb, and never dips. The last sample before now is
  // dropped when it's under a quarter hour from now, so the line doesn't
  // jump up in its last few pixels.
  const trail: Pt[] = [];
  for (let h = x0; h < p.nowH - TRAIL_SAMPLE_H / 2; h += TRAIL_SAMPLE_H) trail.push([X(h), Y(runningAt(p.line, h))]);
  trail.push([nowX, nowY]);
  out.push(`<path class="dt-line" d="${smoothPath(trail)}"/>`);
  // Marks along the line sit on the curve where it passes their time.
  const onLine = (h: number) => smoothAt(trail, X(h));

  // Caches rebuilt: rings on the line, the costliest three priced below.
  const priced = new Set([...p.rebuilds].sort((a, b) => b.costUsd - a.costUsd).slice(0, 3));
  for (const r of p.rebuilds) {
    const cx = X(r.h);
    const cy = onLine(r.h);
    out.push(`<circle class="dt-rebuild" cx="${f(cx)}" cy="${f(cy)}" r="5"><title>Cache rebuilt at ${clock(r.h)}, ${CAUSE[r.cause]}: ${money(r.costUsd, true)}</title></circle>`);
    if (!small && priced.has(r)) out.push(`<text class="dt-rb" x="${f(cx + 8)}" y="${f(cy + 17)}">${money(r.costUsd, true)}</text>`);
  }

  // PRs merged: diamonds with their number above. Labels close together step up.
  let lastX = -Infinity;
  let lift = 0;
  for (const m of p.merges) {
    const cx = X(m.h);
    const cy = onLine(m.h);
    lift = cx - lastX < 34 ? (lift === 0 ? 16 : 0) : 0;
    lastX = cx;
    const name = `#${m.number}${m.title ? ` ${m.title}` : ''}`;
    out.push(`<g class="dt-merge"><title>${escapeHtml(name)}, merged at ${clock(m.h)}</title>`
      + `<rect x="${f(cx - 5)}" y="${f(cy - 5)}" width="10" height="10" transform="rotate(45 ${f(cx)} ${f(cy)})"/>`
      + `<line x1="${f(cx)}" y1="${f(cy - 8)}" x2="${f(cx)}" y2="${f(cy - 24 - lift)}"/>`
      + `<text class="dt-pr" x="${f(cx)}" y="${f(cy - 29 - lift)}" text-anchor="middle">#${m.number}</text></g>`);
  }

  out.push(`<circle class="dt-dot" cx="${f(nowX)}" cy="${f(nowY)}" r="5.5"/>`);
  const anchor = nowX > W - R - 40 ? 'end' : nowX < L + 40 ? 'start' : 'middle';
  out.push(`<text class="dt-nowlbl" x="${f(nowX)}" y="${T - 10}" text-anchor="${anchor}">now · ${money(p.totalUsd)}</text>`);

  return `<svg class="day-trail-chart" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${escapeHtml(p.label)}">${out.join('')}</svg>`;
}

/** 1, 2, 2.5 or 5 times a power of ten, at least `raw`. */
export function niceStep(raw: number): number {
  const r = Math.max(raw, 0.01);
  const pow = 10 ** Math.floor(Math.log10(r));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * pow >= r) return m * pow;
  return 10 * pow;
}

/** "$310", "$1,240"; cents under $10, or always with `cents`. */
export function money(n: number, cents = false): string {
  if (cents || (n > 0 && n < 10 && n % 1 !== 0)) return `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return `$${Math.round(n).toLocaleString('en-US')}`;
}

/** The running total at hour h: the last point of the line at or before it. */
function runningAt(line: ReadonlyArray<readonly [number, number]>, h: number): number {
  let v = 0;
  for (const [x, y] of line) {
    if (x > h + 1e-9) break;
    v = y;
  }
  return v;
}

export function clock(h: number): string {
  // Floor, not round: 14:59:40 is still 14:59, never a minute in the future.
  const mins = Math.floor(h * 60 + 1e-6);
  return `${String(Math.floor(mins / 60) % 24).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
}
