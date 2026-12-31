import { crossAttr, tipAttr, type ChartCross, type ChartTip } from './chart-tip.js';
import { escapeHtml } from './html.js';
import { smoothAt, smoothPath, smoothSegments, type Pt } from './smooth-path.js';
import type { DayTrailPayload, TrailMerge, TrailRebuildMark } from '../client/payload-types.js';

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

// On a busy day marks crowd the line: diamonds closer than MERGE_GAP pixels
// (rings: REBUILD_GAP) to the first of a run share one mark, and its tip lists
// them. Labels go only where they collide with nothing, the biggest bunches
// first, up to a few; every mark's tip says the rest.
const MERGE_GAP = 22;
const REBUILD_GAP = 14;
const TIP_ROWS = 12;
// More bunches than this and the marks would hide the line: they move into
// two lanes under the hours instead (LANES_H tall), where nothing is labelled
// but the lanes' counts, and the gap between bunches can be tighter.
const ON_LINE_MAX = { wide: 12, small: 6 };
const LANES_H = 40;
const LANE_GAP = 16;

type LabelBox = { l: number; r: number; t: number; b: number };
const collides = (a: LabelBox, b: LabelBox) => a.l < b.r && b.l < a.r && a.t < b.b && b.t < a.b;
/** A label's width: 0.6em a character is generous for the sans's digits. */
const textW = (s: string, px: number) => s.length * px * 0.6;

/** Marks within `gap` pixels of the first of a run share it. */
function bunch<T extends { h: number }>(items: readonly T[], x: (h: number) => number, gap: number): T[][] {
  const runs: T[][] = [];
  for (const it of [...items].sort((a, b) => a.h - b.h)) {
    const run = runs[runs.length - 1];
    if (run && x(it.h) - x(run[0]!.h) < gap) run.push(it);
    else runs.push([it]);
  }
  return runs;
}
const meanH = (run: ReadonlyArray<{ h: number }>) => run.reduce((s, m) => s + m.h, 0) / run.length;
const short = (s: string, max = 70) => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s);
const prHref = (repo: string, n: number) => {
  const at = repo.indexOf('/');
  const path = at > 0 ? `${encodeURIComponent(repo.slice(0, at))}/${encodeURIComponent(repo.slice(at + 1))}` : encodeURIComponent(repo);
  return `/pr/${path}/${n}`;
};
const more = (n: number) => (n > TIP_ROWS ? `+${n - TIP_ROWS} more` : undefined);

function mergeTip(run: TrailMerge[]): ChartTip {
  const m = run[0]!;
  if (run.length === 1) {
    return {
      h: `#${m.number}${m.title ? ` ${short(m.title)}` : ''}`,
      rows: [[clock(m.h), 'merged'], [money(m.usd), 'spent by then']],
      href: prHref(m.repo, m.number),
      go: 'Open the PR',
    };
  }
  return {
    h: `${run.length} PRs merged, ${clock(m.h)}–${clock(run[run.length - 1]!.h)}`,
    rows: run.slice(0, TIP_ROWS).map((x) => [`#${x.number}`, x.title ? short(x.title) : ''] as [string, string]),
    note: more(run.length),
  };
}

function rebuildTip(run: TrailRebuildMark[]): ChartTip {
  const r = run[0]!;
  if (run.length === 1) {
    return {
      h: `Cache rebuilt at ${clock(r.h)}`,
      rows: [[money(r.costUsd, true), CAUSE[r.cause]]],
      href: `/session/${encodeURIComponent(r.sessionId)}`,
      go: 'Open the session',
    };
  }
  const sum = run.reduce((s, x) => s + x.costUsd, 0);
  return {
    h: `${run.length} caches rebuilt, ${clock(r.h)}–${clock(run[run.length - 1]!.h)}`,
    rows: run.slice(0, TIP_ROWS).map((x) => [money(x.costUsd, true), `${clock(x.h)} · ${CAUSE[x.cause]}`] as [string, string]),
    note: [`${money(sum, true)} in all`, more(run.length)].filter(Boolean).join('. '),
  };
}

/** What happened on the trail after hour `a` up to `b`, for the crosshair (and so the keyboard) to say. */
function happened(p: DayTrailPayload, a: number, b: number): string | undefined {
  const ms = p.merges.filter((m) => m.h > a && m.h <= b);
  const rs = p.rebuilds.filter((r) => r.h > a && r.h <= b);
  const parts: string[] = [];
  if (ms.length) {
    const names = ms.slice(0, 6).map((m) => `#${m.number}`).join(', ');
    parts.push(`${names}${ms.length > 6 ? ` and ${ms.length - 6} more` : ''} merged`);
  }
  if (rs.length) {
    const sum = rs.reduce((s, r) => s + r.costUsd, 0);
    parts.push(`${rs.length} cache${rs.length > 1 ? 's' : ''} rebuilt (${money(sum, true)})`);
  }
  return parts.length ? parts.join('. ') : undefined;
}

/** `least` is the smallest usual day and the smallest rise worth drawing, in
 *  dollars: $1 for the whole day, cents for one tool on its own. */
export function dayTrailSvg(p: DayTrailPayload, width: number, least = 1): string {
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

  const top = Math.max(p.totalUsd, p.projection?.high ?? 0, p.band?.p75[24] ?? 0, least);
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
  // `least` all day has no band worth drawing: a flat line along $0.
  const rightLabels: Array<{ y: number; lines: Array<[string, string]> }> = [];
  if (p.band && p.band.p75[24]! >= least) {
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
  // The projection, when the rest of a usual day adds at least that much.
  const projected = !!p.projection && p.nowH < 24 && p.projection.usd - p.totalUsd >= least;
  if (projected) {
    const pr = p.projection!;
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
  const sampled: number[] = [];
  for (let h = x0; h < p.nowH - TRAIL_SAMPLE_H / 2; h += TRAIL_SAMPLE_H) {
    sampled.push(h);
    trail.push([X(h), Y(runningAt(p.line, h))]);
  }
  trail.push([nowX, nowY]);
  out.push(`<path class="dt-line" d="${smoothPath(trail)}"/>`);
  // Marks along the line sit on the curve where it passes their time.
  const onLine = (h: number) => smoothAt(trail, X(h));

  // The labels already placed, which nothing may overlap: "now" first.
  const nowText = `now · ${money(p.totalUsd)}`;
  const anchor = nowX > W - R - 40 ? 'end' : nowX < L + 40 ? 'start' : 'middle';
  const nowW = textW(nowText, 12);
  const nowL = anchor === 'end' ? nowX - nowW : anchor === 'middle' ? nowX - nowW / 2 : nowX;
  const taken: LabelBox[] = [{ l: nowL - 4, r: nowL + nowW + 4, t: T - 22, b: T - 7 }];

  // A heavy day's marks go into lanes under the hours; a lighter day's sit on the line.
  const lanes = bunch(p.merges, X, MERGE_GAP).length + bunch(p.rebuilds, X, REBUILD_GAP).length > (small ? ON_LINE_MAX.small : ON_LINE_MAX.wide);
  const mergeY = (h: number) => (lanes ? H + 12 : onLine(h));
  const ringY = (h: number) => (lanes ? H + 30 : onLine(h));
  if (lanes) {
    const caps: Array<[number, string, string]> = [[H + 12, `${p.merges.length} PR${p.merges.length === 1 ? '' : 's'}`, 'dt-lane-pr'], [H + 30, `${p.rebuilds.length} rebuilt`, 'dt-lane-rb']];
    for (const [y, text, cls] of caps) {
      out.push(`<line class="dt-lane ${cls}" x1="${L}" x2="${f(X(24))}" y1="${f(y)}" y2="${f(y)}"/>`);
      out.push(`<text class="dt-lane-cap" x="${f(X(24) + 8)}" y="${f(y + 4)}">${escapeHtml(text)}</text>`);
    }
  }

  // PRs merged: one diamond per bunch. On the line, its label (the number,
  // or "3 PRs") goes above on a stem, a line higher if the first height is
  // taken, or not at all; the biggest bunches choose first.
  const mergeRuns = bunch(p.merges, X, lanes ? LANE_GAP : MERGE_GAP);
  const mergeLabel = new Map<number, { y: number; text: string }>();
  const byWeight = mergeRuns.map((_, i) => i).sort((a, b) => mergeRuns[b]!.length - mergeRuns[a]!.length || a - b);
  for (const i of byWeight) {
    if (lanes || mergeLabel.size >= (small ? 3 : 8)) break;
    const run = mergeRuns[i]!;
    const h = meanH(run);
    const cx = X(h);
    const cy = onLine(h);
    const text = run.length === 1 ? `#${run[0]!.number}` : `${run.length} PRs`;
    const w = textW(text, 13);
    for (const lift of [0, 16]) {
      const y = cy - 29 - lift;
      const box = { l: cx - w / 2 - 3, r: cx + w / 2 + 3, t: y - 13, b: y + 3 };
      if (box.t < 2 || taken.some((b) => collides(b, box))) continue;
      taken.push(box);
      mergeLabel.set(i, { y, text });
      break;
    }
  }

  // Caches rebuilt: one ring per bunch; the costliest three bunches priced
  // below and right of their ring (above, if below is taken), where they fit.
  const rebuildRuns = bunch(p.rebuilds, X, lanes ? LANE_GAP : REBUILD_GAP);
  const runCost = (run: TrailRebuildMark[]) => run.reduce((s, r) => s + r.costUsd, 0);
  const priceLabel = new Map<number, { x: number; y: number; text: string }>();
  if (!small && !lanes) {
    const dearest = rebuildRuns.map((_, i) => i).sort((a, b) => runCost(rebuildRuns[b]!) - runCost(rebuildRuns[a]!) || a - b).slice(0, 3);
    for (const i of dearest) {
      const run = rebuildRuns[i]!;
      const h = meanH(run);
      const cx = X(h);
      const cy = onLine(h);
      const text = run.length === 1 ? money(run[0]!.costUsd, true) : `${money(runCost(run), true)} (${run.length})`;
      const w = textW(text, 12);
      for (const y of [cy + 17, cy - 9]) {
        const box = { l: cx + 6, r: cx + 10 + w, t: y - 12, b: y + 3 };
        if (box.t < 2 || box.b > H - B + 6 || taken.some((b) => collides(b, box))) continue;
        taken.push(box);
        priceLabel.set(i, { x: cx + 8, y, text });
        break;
      }
    }
  }
  rebuildRuns.forEach((run, i) => {
    const h = meanH(run);
    const cx = X(h);
    const cy = ringY(h);
    out.push(`<circle class="dt-rebuild" cx="${f(cx)}" cy="${f(cy)}" r="${run.length > 1 ? 6 : 5}"${tipAttr(rebuildTip(run))}/>`);
    const lab = priceLabel.get(i);
    if (lab) out.push(`<text class="dt-rb" x="${f(lab.x)}" y="${f(lab.y)}">${escapeHtml(lab.text)}</text>`);
  });
  mergeRuns.forEach((run, i) => {
    const h = meanH(run);
    const cx = X(h);
    const cy = mergeY(h);
    const s = run.length > 1 ? 6 : 5;
    const lab = mergeLabel.get(i);
    out.push(`<g class="dt-merge"${tipAttr(mergeTip(run))}>`
      + `<rect x="${f(cx - s)}" y="${f(cy - s)}" width="${2 * s}" height="${2 * s}" transform="rotate(45 ${f(cx)} ${f(cy)})"/>`
      + (lab
        ? `<line x1="${f(cx)}" y1="${f(cy - 8)}" x2="${f(cx)}" y2="${f(lab.y + 5)}"/>`
          + `<text class="dt-pr" x="${f(cx)}" y="${f(lab.y)}" text-anchor="middle">${escapeHtml(lab.text)}</text>`
        : '')
      + '</g>');
  });

  out.push(`<circle class="dt-dot" cx="${f(nowX)}" cy="${f(nowY)}" r="5.5"/>`);
  out.push(`<text class="dt-nowlbl" x="${f(nowX)}" y="${T - 10}" text-anchor="${anchor}">${escapeHtml(nowText)}</text>`);

  // The crosshair: each half-hour sample and now, saying the running total,
  // the usual range by then and what happened since the last point; then,
  // when the projection is drawn, its line on to midnight.
  const showBand = !!p.band && p.band.p75[24]! >= least;
  const usualBy = (h: number): [string, string] => {
    const at = (a: number[]) => {
      const i = Math.min(23, Math.floor(h));
      return a[i]! + (a[i + 1]! - a[i]!) * (h - i);
    };
    const lo = at(p.band!.p25);
    const hi = at(p.band!.p75);
    return [hi < least / 2 ? '$0' : `${money(lo)}–${money(hi)}`, 'usual by then'];
  };
  const pts: ChartCross['pts'] = [];
  const hours = [...sampled, p.nowH];
  hours.forEach((h, k) => {
    const isNow = k === hours.length - 1;
    const rows: Array<[string, string]> = [[money(isNow ? p.totalUsd : runningAt(p.line, h)), 'so far']];
    if (showBand) rows.push(usualBy(h));
    const note = happened(p, k === 0 ? -Infinity : hours[k - 1]!, h);
    pts.push([Number(f(trail[k]![0])), Number(f(trail[k]![1])), { h: isNow ? `now, ${clock(h)}` : clock(h), rows, ...(note ? { note } : {}) }]);
  });
  if (projected) {
    const pr = p.projection!;
    const lerp = (to: number, h: number) => p.totalUsd + (to - p.totalUsd) * ((h - p.nowH) / (24 - p.nowH));
    for (let h = Math.ceil((p.nowH + TRAIL_SAMPLE_H / 2) / TRAIL_SAMPLE_H) * TRAIL_SAMPLE_H; h <= 24 + 1e-9; h += TRAIL_SAMPLE_H) {
      const end = h > 24 - 1e-9;
      pts.push([Number(f(X(h))), Number(f(Y(lerp(pr.usd, h)))), {
        h: end ? 'midnight' : `${clock(h)}, projected`,
        rows: [[`≈ ${money(lerp(pr.usd, h))}`, end ? 'by midnight' : 'by then'], [`${money(lerp(pr.low, h))}–${money(lerp(pr.high, h))}`, 'likely']],
      }]);
    }
  }
  const cross = crossAttr({ y0: T, y1: H - B, pts });

  const SH = H + (lanes ? LANES_H : 0);
  return `<svg class="day-trail-chart" viewBox="0 0 ${W} ${SH}" width="${W}" height="${SH}" role="img" aria-label="${escapeHtml(p.label)}"${cross}>${out.join('')}</svg>`;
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
export function runningAt(line: ReadonlyArray<readonly [number, number]>, h: number): number {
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
