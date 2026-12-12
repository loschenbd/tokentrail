import { escapeHtml } from './html.js';
import { money, niceStep } from './day-trail-svg.js';
import { smoothPath, type Pt } from './smooth-path.js';
import type { TurnChartPayload } from '../client/payload-types.js';

// A session's cost, turn by turn, as an SVG string. Two panels share one x
// axis, never two y axes: the running total above, as a step line with ◆ for
// commits and a mark for each PR merged; each turn's cost below, as a bar
// stacked by kind of token. Turns sit in equal slots, and an idle gap past
// the 5-minute cache folds to a narrow break with its length written over
// it. Under the bars, a lane of subagent and Workflow runs. Pure, so the
// server draws it once at desktop width (the page works without script) and
// the browser draws it again at the element's real width; on a phone it
// keeps only each turn's cost, since the figures above already say the total.

export type { TurnChartPayload };

/** The kinds bottom to top, drawn as series 1–5; what the rate card doesn't split sits on top in grey. */
export const TURN_KINDS = ['cache reads', 'cache writes', 'output', 'fresh input', 'web searches'] as const;

/** Below this width the chart keeps only each turn's cost. */
export const SMALL_W = 560;
/** A folded gap is at most this wide. */
export const BREAK_MAX = 44;
/** Turn numbers sit at least this far apart. */
const LABEL_GAP = 28;
/** Rows of the agents lane; a run past them shares the emptiest row, unlabelled. */
const LANE_ROWS = 3;
const LANE_H = 24;
/** Width of a 12px label, a little generous. */
const textW = (s: string) => s.length * 6.6;

export type TurnLayout = {
  W: number;
  H: number;
  small: boolean;
  L: number;
  R: number;
  /** The running total's panel; empty (A0 === A1) when small. */
  A0: number;
  A1: number;
  /** The per-turn panel. */
  B0: number;
  B1: number;
  /** Each turn's slot: its left edge, its width, and the bar inside it. */
  xs: number[];
  slot: number;
  bw: number;
  /** Width of a folded gap. */
  breakW: number;
  maxA: number;
  maxB: number;
  stepA: number;
  stepB: number;
  /** The agents lane: its top, its rows, and each run's row and label side. */
  laneY: number;
  laneRows: number;
  runs: Array<{ x0: number; x1: number; row: number; label: 'right' | 'left' | null }>;
};

export function turnLayout(p: TurnChartPayload, width: number): TurnLayout {
  const W = Math.max(300, Math.round(width));
  const small = W < SMALL_W;
  const L = small ? 46 : 56;
  const R = small ? 14 : 84;
  const A0 = 30;
  const A1 = small ? A0 : 140;
  const B0 = small ? A0 : 184;
  const B1 = B0 + (small ? 150 : 172);
  const n = Math.max(1, p.turns.length);
  const plotW = W - L - R;

  const gaps = p.turns.filter((t, i) => i > 0 && t.idle !== null).length;
  const breakW = gaps > 0 ? Math.min(BREAK_MAX, (plotW * 0.3) / gaps) : 0;
  const slot = (plotW - gaps * breakW) / n;
  const xs: number[] = [];
  let x = L;
  p.turns.forEach((t, i) => {
    if (i > 0 && t.idle !== null) x += breakW;
    xs.push(x);
    x += slot;
  });
  const bw = slot >= 6 ? Math.min(slot - Math.max(2, slot * 0.25), 24) : Math.max(1, slot * 0.8);

  const topA = Math.max(p.totalUsd, 0.01);
  const stepA = niceStep(topA / 3);
  const maxA = Math.max(stepA, Math.ceil((topA * 1.02) / stepA) * stepA);
  const topB = Math.max(0.01, ...p.turns.map((t) => t.usd));
  const stepB = niceStep(topB / 3);
  const maxB = Math.max(stepB, Math.ceil(topB / stepB - 1e-9) * stepB);

  // The lane: each run in the first row with room for it and its label;
  // past the last row, in the row that frees up first, without a label.
  const laneY = B1 + 34;
  const ends: number[] = [];
  const runs = p.runs.map((r) => {
    const a = xs[r.from] ?? L;
    const b = (xs[r.to] ?? L) + slot;
    const mid = (a + b) / 2;
    const x0 = Math.min(a + 2, mid - 2);
    const x1 = Math.max(b - 2, mid + 2);
    const lw = textW(runText(r)) + 8;
    const side: 'right' | 'left' | null = x1 + lw <= W - 2 ? 'right' : x0 - lw >= L ? 'left' : null;
    const span = (s: typeof side) => (s === 'right' ? [x0, x1 + lw] : s === 'left' ? [x0 - lw, x1] : [x0, x1]);
    for (const s of side ? [side, null] : [null]) {
      const [from, to] = span(s);
      let row = ends.findIndex((e) => e + 6 <= from!);
      if (row < 0 && ends.length < LANE_ROWS) row = ends.push(-Infinity) - 1;
      if (row >= 0) {
        ends[row] = to!;
        return { x0, x1, row, label: s };
      }
    }
    const row = ends.indexOf(Math.min(...ends));
    ends[row] = Math.max(ends[row]!, x1);
    return { x0, x1, row, label: null };
  });
  const laneRows = ends.length;
  const H = laneRows > 0 ? laneY + laneRows * LANE_H + 2 : B1 + 26;

  return { W, H, small, L, R, A0, A1, B0, B1, xs, slot, bw, breakW, maxA, maxB, stepA, stepB, laneY, laneRows, runs };
}

const yA = (lay: TurnLayout, v: number) => lay.A1 - (v / lay.maxA) * (lay.A1 - lay.A0);
const yB = (lay: TurnLayout, v: number) => lay.B1 - (v / lay.maxB) * (lay.B1 - lay.B0);
const f = (n: number) => n.toFixed(1);

function runText(r: TurnChartPayload['runs'][number]): string {
  return `${r.label} · ${money(r.usd, true)}`;
}

/** The turn whose slot is nearest x (in the chart's own units). */
export function turnAt(lay: TurnLayout, x: number): number {
  const n = lay.xs.length;
  if (n === 0) return -1;
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lay.xs[mid]! <= x) lo = mid;
    else hi = mid - 1;
  }
  // In the folded gap after a turn: whichever side is closer.
  if (lo < n - 1 && x > lay.xs[lo]! + lay.slot) {
    const after = x - (lay.xs[lo]! + lay.slot);
    const before = lay.xs[lo + 1]! - x;
    if (before < after) return lo + 1;
  }
  return lo;
}

export function turnChartSvg(p: TurnChartPayload, width: number): string {
  const lay = turnLayout(p, width);
  const { W, H, small, L, R, A0, A1, B0, B1, xs, slot, bw } = lay;
  const right = W - R;
  const top = small ? B0 : A0;
  const out: string[] = ['<g class="tc-wash"></g>'];
  // Labels in the row above each panel, kept apart: [x0, x1] spans.
  const above: Array<[number, number]> = [];
  const claim = (spans: Array<[number, number]>, a: number, b: number, pad = 6) => {
    if (spans.some(([s, e]) => a < e + pad && b > s - pad)) return false;
    spans.push([a, b]);
    return true;
  };

  // Panel titles and grids.
  if (!small) {
    out.push(`<text class="lbl" x="${L}" y="${A0 - 14}">Running total</text>`);
    claim(above, L, L + textW('Running total'));
    for (let v = 0; v <= lay.maxA + 1e-9; v += lay.stepA) {
      out.push(`<line class="tc-grid" x1="${L}" x2="${right}" y1="${f(yA(lay, v))}" y2="${f(yA(lay, v))}"/>`);
      out.push(`<text x="${L - 8}" y="${f(yA(lay, v) + 4)}" text-anchor="end">${money(v)}</text>`);
    }
  }
  // The narrow form is only this panel, and the card's note already names it.
  const bTitle: Array<[number, number]> = [];
  if (!small) {
    out.push(`<text class="lbl" x="${L}" y="${B0 - 14}">Cost of each turn</text>`);
    claim(bTitle, L, L + textW('Cost of each turn'));
  }
  for (let v = 0; v <= lay.maxB + 1e-9; v += lay.stepB) {
    out.push(`<line class="tc-grid" x1="${L}" x2="${right}" y1="${f(yB(lay, v))}" y2="${f(yB(lay, v))}"/>`);
    out.push(`<text x="${L - 8}" y="${f(yB(lay, v) + 4)}" text-anchor="end">${money(v)}</text>`);
  }

  // Folded idle gaps, through both panels; the lane's runs cross them.
  const bottom = B1 + 4;
  p.turns.forEach((t, i) => {
    if (i === 0 || t.idle === null) return;
    const mid = xs[i]! - lay.breakW / 2;
    if (lay.breakW >= 10) out.push(`<rect class="tc-break" x="${f(xs[i]! - lay.breakW + 3)}" y="${top - 4}" width="${f(lay.breakW - 6)}" height="${f(bottom - top + 4)}" rx="4"/>`);
    out.push(`<path class="tc-gap" d="M${f(mid)} ${top + 2}V${f(bottom - 2)}"><title>${escapeHtml(`${t.idle} idle`)}</title></path>`);
    const text = `${t.idle} idle`;
    const w = textW(text);
    if (claim(above, mid - w / 2, mid + w / 2)) out.push(`<text class="tc-idle" x="${f(mid)}" y="${top - 14}" text-anchor="middle">${escapeHtml(text)}</text>`);
  });

  // The running total: a smooth curve through each turn's end (where its
  // marks sit), broken over each folded gap.
  if (!small && p.turns.length > 0) {
    const runs: Pt[][] = [];
    p.turns.forEach((t, i) => {
      if (i === 0 || t.idle !== null) runs.push([[xs[i]!, yA(lay, i > 0 ? p.turns[i - 1]!.after : 0)]]);
      runs[runs.length - 1]!.push([xs[i]! + slot * 0.85, yA(lay, t.after)]);
    });
    out.push(`<path class="tc-line" d="${runs.map((r) => smoothPath(r)).join('')}"/>`);
    // PRs merged: a line up to the panel's top edge, the number beside it.
    let lastX = -Infinity;
    let lift = 0;
    for (const m of p.merges) {
      const t = p.turns[m.at];
      if (!t) continue;
      const bx = xs[m.at]! + slot * 0.85;
      const by = yA(lay, t.after);
      lift = bx - lastX < 90 ? (lift === 0 ? 16 : 0) : 0;
      lastX = bx;
      const text = `#${m.number} merged`;
      const left = bx - textW(text) - 6 >= L;
      out.push(`<g class="tc-merge"><title>${escapeHtml(`#${m.number}${m.title ? ` ${m.title}` : ''}, merged`)}</title>`
        + `<line x1="${f(bx)}" y1="${f(by - 6)}" x2="${f(bx)}" y2="${A0 - 2}"/>`
        + `<text x="${f(left ? bx - 6 : bx + 6)}" y="${A0 + 10 + lift}" text-anchor="${left ? 'end' : 'start'}">${escapeHtml(text)}</text></g>`);
    }
    // Commits: ◆ where the turn ended.
    p.turns.forEach((t, i) => {
      if (t.commits === 0) return;
      const cx = xs[i]! + slot * 0.85;
      const cy = yA(lay, t.after);
      const what = `${t.commits} ${t.commits === 1 ? 'commit' : 'commits'} in ${t.n === 0 ? 'the calls before the first prompt' : `turn ${t.n}`}`;
      out.push(`<rect class="tc-commit" x="${f(cx - 4.5)}" y="${f(cy - 4.5)}" width="9" height="9" transform="rotate(45 ${f(cx)} ${f(cy)})"><title>${what}</title></rect>`);
    });
    const end = p.turns[p.turns.length - 1]!.after;
    out.push(`<text class="tc-end" x="${f(right + 10)}" y="${f(yA(lay, end) + 5)}">${escapeHtml(total(end))}</text>`);
  }

  // Each turn's cost, stacked by kind from the baseline: one path per kind,
  // the top of each bar rounded, a hairline of card between the pieces. A
  // piece under half a pixel isn't drawn, unless it's all a bar has: then
  // its largest piece stands for it, a pixel tall.
  const paths: string[][] = [[], [], [], [], [], []];
  const gap = bw >= 6 ? 1.5 : 0;
  const px = (v: number) => (v / lay.maxB) * (B1 - B0);
  p.turns.forEach((t, i) => {
    const parts = [...t.k, t.u];
    const x = xs[i]! + (slot - bw) / 2;
    const some = parts.map((v, k) => [v, k] as const).filter(([v]) => v > 0);
    const shown = some.filter(([v]) => px(v) >= 0.5);
    if (shown.length === 0 && some.length > 0) shown.push(some.reduce((a, b) => (b[0] > a[0] ? b : a)));
    let base = 0;
    shown.forEach(([v, k], j) => {
      const isTop = j === shown.length - 1;
      const y0 = yB(lay, base);
      base += v;
      let y1 = yB(lay, base) + (isTop ? 0 : gap);
      if (isTop && y0 - y1 < 1) y1 = y0 - 1;
      if (y0 - y1 < 0.5) return;
      paths[k]!.push(isTop ? roundTop(x, y1, bw, y0) : `M${f(x)} ${f(y0)}V${f(y1)}h${f(bw)}V${f(y0)}Z`);
    });
  });
  paths.forEach((d, k) => {
    if (d.length) out.push(`<path class="tc-k" data-k="${k < 5 ? k + 1 : 'other'}" d="${d.join('')}"/>`);
  });

  // Turn numbers: a lapsed rebuild's first (in clay), then every so many:
  // 1, 3, 5… or 1, 4, 7… while they're close, then 1, 10, 20… or 1, 50, 100….
  const every = niceEvery(LABEL_GAP / Math.max(slot, 0.01));
  const counted = (n: number) => (every <= 3 ? (n - 1) % every === 0 : n === 1 || n % every === 0);
  const below: Array<[number, number]> = [];
  const order = p.turns.map((t, i) => i).sort((a, b) => Number(Boolean(p.turns[b]!.rebuild?.lapsed)) - Number(Boolean(p.turns[a]!.rebuild?.lapsed)) || a - b);
  for (const i of order) {
    const t = p.turns[i]!;
    const lapsed = Boolean(t.rebuild?.lapsed);
    if (t.n === 0 || (!lapsed && !counted(t.n))) continue;
    const cx = xs[i]! + slot / 2;
    const w = textW(String(t.n));
    if (!claim(below, cx - w / 2, cx + w / 2, 12)) continue;
    out.push(`<text${lapsed ? ' class="tc-rb"' : ''} x="${f(cx)}" y="${B1 + 16}" text-anchor="middle">${t.n}</text>`);
  }
  out.push(`<text x="${L - 8}" y="${B1 + 16}" text-anchor="end">turn</text>`);
  // "rebuilt" over a lapsed rebuild's bar, where it fits.
  const tags: Array<[number, number]> = [...bTitle];
  p.turns.forEach((t, i) => {
    if (!t.rebuild?.lapsed) return;
    const cx = xs[i]! + slot / 2;
    const w = textW('rebuilt');
    if (claim(tags, cx - w / 2, cx + w / 2)) out.push(`<text class="tc-rb" x="${f(cx)}" y="${f(Math.max(B0 - 2, yB(lay, t.usd) - 8))}" text-anchor="middle">rebuilt</text>`);
  });

  // The agents lane.
  if (lay.laneRows > 0) {
    if (L - 6 >= textW('agents')) out.push(`<text x="${L - 8}" y="${lay.laneY + 13}" text-anchor="end">agents</text>`);
    p.runs.forEach((r, j) => {
      const at = lay.runs[j]!;
      const y = lay.laneY + at.row * LANE_H;
      const text = runText(r);
      out.push(`<g class="tc-run"><title>${escapeHtml(`${text}, ${r.calls.toLocaleString('en-US')} ${r.calls === 1 ? 'call' : 'calls'}`)}</title>`
        + `<rect x="${f(at.x0)}" y="${y}" width="${f(at.x1 - at.x0)}" height="18" rx="5"/>`
        + (at.label === 'right' ? `<text x="${f(at.x1 + 6)}" y="${y + 13}">${escapeHtml(text)}</text>` : '')
        + (at.label === 'left' ? `<text x="${f(at.x0 - 6)}" y="${y + 13}" text-anchor="end">${escapeHtml(text)}</text>` : '')
        + '</g>');
    });
  }

  out.push('<g class="tc-focus"></g>');
  return `<svg class="tc-svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${escapeHtml(p.label)}">${out.join('')}</svg>`;
}

/** The marks for a turn in focus: a wash behind its column, a ring round its bar, a dot on the total. */
export function turnFocus(p: TurnChartPayload, lay: TurnLayout, i: number): { wash: string; marks: string } {
  const t = p.turns[i];
  if (!t) return { wash: '', marks: '' };
  const top = lay.small ? lay.B0 : lay.A0;
  const w = Math.max(6, lay.slot - 2);
  const x = lay.xs[i]! + lay.slot / 2 - w / 2;
  const wash = `<rect class="tc-col" x="${f(x)}" y="${top - 6}" width="${f(w)}" height="${lay.B1 - top + 10}" rx="${Math.min(6, w / 2)}"/>`;
  const bx = lay.xs[i]! + (lay.slot - lay.bw) / 2;
  const y = yB(lay, t.usd);
  let marks = `<rect class="tc-ring" x="${f(bx - 3)}" y="${f(y - 3)}" width="${f(lay.bw + 6)}" height="${f(lay.B1 - y + 5)}" rx="4"/>`;
  if (!lay.small) marks += `<circle class="tc-dot" cx="${f(lay.xs[i]! + lay.slot * 0.85)}" cy="${f(yA(lay, t.after))}" r="4.5"/>`;
  return { wash, marks };
}

/** What the card beside a turn in focus says. `href` (a tap or a keypress) adds a link to its calls. */
export function turnCardHtml(p: TurnChartPayload, i: number, href: string | null): string {
  const t = p.turns[i];
  if (!t) return '';
  const head = t.n === 0 ? 'Before the first prompt' : `Turn ${t.n} · ${t.clock}`;
  const ask = t.n === 0
    ? ''
    : t.ask
      ? `<p class="tc-ask">${escapeHtml(t.ask)}</p>`
      : '<p class="tc-ask muted">An image, with no text</p>';
  const rows: string[] = [];
  const kinds = t.k.map((v, k) => [k === 1 && t.rebuild ? Math.max(0, v - t.rebuild.usd) : v, k] as const);
  if (t.rebuild) {
    const why = t.rebuild.lapsed ? '' : `<span class="tc-why">${escapeHtml(t.rebuild.why)}</span>`;
    rows.push(row('2', `rewrote the cache, ${tok(t.rebuild.tokens)} tok`, t.rebuild.usd, why));
  }
  const ranked = kinds.filter(([v]) => v >= 0.005).sort((a, b) => b[0] - a[0]);
  for (const [v, k] of ranked.slice(0, 3)) rows.push(row(String(k + 1), TURN_KINDS[k]!, v));
  const rest = ranked.slice(3).reduce((a, [v]) => a + v, 0);
  if (rest >= 0.005) rows.push(row('', 'the rest', rest));
  if (t.u >= 0.005) rows.push(row('other', 'not split by kind', t.u));
  const meta = [
    `${t.calls.toLocaleString('en-US')} ${t.calls === 1 ? 'call' : 'calls'}`,
    t.agentsUsd >= 0.005 ? `${money(t.agentsUsd, true)} in subagents` : '',
    t.commits > 0 ? `${t.commits} ${t.commits === 1 ? 'commit' : 'commits'}` : '',
  ].filter(Boolean).join(' · ');
  const act = href
    ? `<a class="tc-open" href="${escapeHtml(href)}">Open its ${t.calls === 1 ? 'call' : `${t.calls.toLocaleString('en-US')} calls`}</a>`
    : '<span class="tc-hint">Click for its calls</span>';
  return `<div class="tc-row"><b>${escapeHtml(head)}</b><span>${t.idle ? escapeHtml(`after ${t.idle} idle`) : ''}</span></div>${ask}`
    + `<hr>${rows.join('')}<hr>`
    + `<div class="tc-row"><span>This turn · total after</span><span class="num"><b>${escapeHtml(money(t.usd, true))}</b> · ${escapeHtml(total(t.after))}</span></div>`
    + `<div class="tc-meta">${escapeHtml(meta)}</div>${act}`;
}

/** One sentence for a screen reader as the focus moves. */
export function turnSpoken(p: TurnChartPayload, i: number): string {
  const t = p.turns[i];
  if (!t) return '';
  const head = t.n === 0 ? 'Before the first prompt' : `Turn ${t.n} of ${p.turns.filter((x) => x.n > 0).length}, ${t.clock}`;
  const idle = t.idle ? `, after ${t.idle} idle` : '';
  const rebuilt = t.rebuild ? `, rewrote the cache for ${money(t.rebuild.usd, true)}` : '';
  return `${head}${idle}: ${money(t.usd, true)}${rebuilt}. Total after it ${total(t.after)}. Enter opens its calls.`;
}

function row(k: string, text: string, v: number, sub = ''): string {
  return `<div class="tc-row"><span><i class="tc-sw" data-k="${k}"></i>${escapeHtml(text)}${sub}</span><span class="num">${escapeHtml(money(v, true))}</span></div>`;
}

function roundTop(x: number, y1: number, w: number, y0: number): string {
  const r = Math.min(3, w / 2, y0 - y1);
  return `M${f(x)} ${f(y0)}V${f(y1 + r)}Q${f(x)} ${f(y1)} ${f(x + r)} ${f(y1)}H${f(x + w - r)}Q${f(x + w)} ${f(y1)} ${f(x + w)} ${f(y1 + r)}V${f(y0)}Z`;
}

/** Label every 1, 2, 3, 5, 10, 20, 25, 50, 100… turns: the first of those at least `raw`. */
export function niceEvery(raw: number): number {
  for (const m of [1, 2, 3, 5]) if (m >= raw) return m;
  let pow = 10;
  for (;;) {
    for (const m of [1, 2, 2.5, 5]) if (m * pow >= raw) return m * pow;
    pow *= 10;
  }
}

/** A running total: cents under $1,000. */
function total(n: number): string {
  return n >= 1000 ? money(n) : money(n, true);
}

function tok(n: number): string {
  return n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
}

/** The Turns sheet's rows for one turn: its own row and the subagent rows
 *  (Workflow, Task, …) drawn under it, so a focus marks them together. */
export type RowLike = { nextElementSibling: RowLike | null; classList: { contains(c: string): boolean } };
export function turnRows<T extends RowLike>(row: T | null): T[] {
  const out: T[] = [];
  for (let r: RowLike | null = row; r; r = r.nextElementSibling) {
    if (r !== row && !r.classList.contains('sp-agent')) break;
    out.push(r as T);
  }
  return out;
}
