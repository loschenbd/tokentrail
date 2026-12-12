import { tipAttr, type ChartTip } from './chart-tip.js';
import { dayLong, dayNum, dayShort } from './day-label.js';
import { money, niceStep } from './day-trail-svg.js';
import { escapeHtml } from './html.js';
import type { FeatureActivityPayload } from '../client/payload-types.js';

// A feature page's Cost & activity: a bar a day for what it cost, then what
// happened under it, each kind in its own lane so nothing sits on the bars:
// ◆ PRs merged, ticks for commits, and a flag above the plot for each release
// with a line down through the days. Marks that would touch share one, and its
// tip lists them; labels go only where they collide with nothing. Pure, so the
// server draws it once (the page works without JavaScript) and the browser
// draws it again at the element's real width.
//
// Fewer than five active days make a sparse chart, so those features get a
// list of their days instead (featureDaysHtml).

export type { FeatureActivityPayload };
type Ev = FeatureActivityPayload['events'][number];
type Mark = { d: number; ev: Ev };

export const FEATURE_CHART_MIN_DAYS = 5;

/** A chart when the feature spent on five days or more; else the list of its days. */
export function isFeatureChart(p: FeatureActivityPayload): boolean {
  return (p.activeDays || p.dailySeries.length) >= FEATURE_CHART_MIN_DAYS && p.dailySeries.length >= 2;
}

// Marks closer than these (in pixels) share one: a diamond is about 14px
// across, a flag 8, a tick 2 or 3.
const PR_GAP = 18;
const REL_GAP = 14;
const TICK_GAP = 7;
const TIP_ROWS = { pr: 10, commit: 8, release: 8 };
const FONT = 12;

const dayLabel = dayShort;
/** A bunch's heading: "3 PRs merged on Sep 3", or "…, Sep 3–Sep 5". */
const headline = (what: string, run: Mark[]) => {
  const a = run[0]!.d;
  const b = run[run.length - 1]!.d;
  return a === b ? `${run.length} ${what} on ${dayLabel(a)}` : `${run.length} ${what}, ${dayLabel(a)}–${dayLabel(b)}`;
};
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const short = (s: string, max = 70) => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s);
/** A label's width: 0.6em a character is generous for the sans. */
const textW = (s: string, px = FONT) => s.length * px * 0.6;
const f = (n: number) => n.toFixed(1);

type Box = { l: number; r: number; t: number; b: number };
const collides = (a: Box, b: Box) => a.l < b.r && b.l < a.r && a.t < b.b && b.t < a.b;

/** Semver-ish order, so v0.9.0 comes before v0.10.0. */
function cmpVer(a: string, b: string): number {
  const A = a.replace(/^v/, '').split('.').map(Number);
  const B = b.replace(/^v/, '').split('.').map(Number);
  for (let i = 0; i < Math.max(A.length, B.length); i++) {
    const d = (A[i] || 0) - (B[i] || 0);
    if (d) return d;
  }
  return 0;
}

/**
 * Marks within `gap` pixels of the first of a run share it. A run's mark sits
 * at its members' mean, which can land within `gap` of the next run's, so
 * neighbours that close merge until every mark clears the next.
 */
export function bunchRuns<T>(items: readonly T[], x: (t: T) => number, gap: number): T[][] {
  const runs: T[][] = [];
  for (const it of [...items].sort((a, b) => x(a) - x(b))) {
    const run = runs[runs.length - 1];
    if (run && x(it) - x(run[0]!) < gap) run.push(it);
    else runs.push([it]);
  }
  const mid = (r: T[]) => r.reduce((s, t) => s + x(t), 0) / r.length;
  for (let i = 0; i < runs.length - 1;) {
    if (mid(runs[i + 1]!) - mid(runs[i]!) < gap) {
      runs.splice(i, 2, [...runs[i]!, ...runs[i + 1]!]);
      if (i > 0) i--;
    } else i++;
  }
  return runs;
}

function marksOf(p: FeatureActivityPayload, type: string): Mark[] {
  const out: Mark[] = [];
  for (const ev of p.events ?? []) {
    if (ev.type !== type) continue;
    const d = dayNum(ev.date);
    if (d !== null) out.push({ d, ev });
  }
  return out;
}

/** "#412 Saved searches" as its number and title. */
function prParts(ev: Ev): [string, string] {
  const m = /^(#\d+)\s*(.*)$/.exec(ev.label);
  return m ? [m[1]!, m[2]!] : [ev.number ? `#${ev.number}` : ev.label, ev.number ? ev.label : ''];
}

function prHref(ev: Ev, p: FeatureActivityPayload): string | undefined {
  if (!ev.repo || !ev.number) return undefined;
  const at = ev.repo.indexOf('/');
  const path = at > 0 ? `${encodeURIComponent(ev.repo.slice(0, at))}/${encodeURIComponent(ev.repo.slice(at + 1))}` : encodeURIComponent(ev.repo);
  const q = new URLSearchParams();
  if (p.featureKey) q.set('feature', p.featureKey);
  if (p.days) q.set('days', String(p.days));
  const s = q.toString();
  return `/pr/${path}/${ev.number}${s ? `?${s}` : ''}`;
}

/** What a PR cost to make, as the What shipped sheet says it. */
const approx = (usd: number) => (usd < 1 ? '<$1' : `~$${Math.round(usd).toLocaleString('en-US')}`);
const more = (n: number, cap: number) => (n > cap ? `+${n - cap} more` : undefined);
const tip = (t: ChartTip): ChartTip => {
  const out: ChartTip = {};
  if (t.h) out.h = t.h;
  if (t.rows && t.rows.length) out.rows = t.rows;
  if (t.note) out.note = t.note;
  if (t.href) {
    out.href = t.href;
    if (t.go) out.go = t.go;
  }
  return out;
};

function prTip(run: Mark[], p: FeatureActivityPayload): ChartTip {
  if (run.length === 1) {
    const { d, ev } = run[0]!;
    const usd = typeof ev.usd === 'number' && ev.usd > 0 ? ev.usd : null;
    const href = prHref(ev, p);
    return tip({
      h: short(ev.label),
      rows: [[dayLabel(d), 'merged'], ...(usd !== null ? [[approx(usd), 'to make'] as [string, string]] : [])],
      ...(href ? { href, go: 'Open the PR' } : {}),
    });
  }
  return tip({
    h: headline('PRs merged', run),
    rows: run.slice(0, TIP_ROWS.pr).map((m) => prParts(m.ev)),
    note: more(run.length, TIP_ROWS.pr),
  });
}

function commitTip(run: Mark[]): ChartTip {
  if (run.length === 1) return tip({ h: short(run[0]!.ev.label), rows: [[dayLabel(run[0]!.d), 'committed']] });
  return tip({
    h: headline('commits', run),
    rows: run.slice(0, TIP_ROWS.commit).map((m) => [dayLabel(m.d), short(m.ev.label, 48)] as [string, string]),
    note: more(run.length, TIP_ROWS.commit),
  });
}

/** Newest first: by day, then by version. */
const newestFirst = (run: Mark[]) => [...run].sort((a, b) => b.d - a.d || cmpVer(b.ev.label, a.ev.label));

function releaseTip(run: Mark[]): ChartTip {
  if (run.length === 1) return tip({ h: run[0]!.ev.label, rows: [[dayLabel(run[0]!.d), 'released']] });
  const sorted = newestFirst(run);
  return tip({
    h: headline('releases', run),
    rows: sorted.slice(0, TIP_ROWS.release).map((m) => [m.ev.label, dayLabel(m.d)] as [string, string]),
    note: more(run.length, TIP_ROWS.release),
  });
}

const countsLine = (prs: number, commits: number, releases: number) =>
  [
    prs ? plural(prs, 'PR merged', 'PRs merged') : '',
    commits ? plural(commits, 'commit', 'commits') : '',
    releases ? plural(releases, 'release', 'releases') : '',
  ].filter(Boolean).join(', ');

/** The chart in a sentence, for the group around it. */
export function featureChartLabel(p: FeatureActivityPayload): string {
  const total = p.dailySeries.reduce((s, d) => s + d.total, 0);
  const days = p.activeDays || p.dailySeries.length;
  const counts = countsLine(marksOf(p, 'pr').length, marksOf(p, 'commit').length, marksOf(p, 'release').length);
  return `Daily cost and activity: ${money(total)} over ${plural(days, 'active day', 'active days')}${counts ? `; ${counts}` : ''}.`;
}

export function featureChartSvg(p: FeatureActivityPayload, width: number): string {
  const W = Math.max(280, Math.round(width));
  const small = W < 420;
  const spend = new Map<number, number>();
  for (const s of p.dailySeries) {
    const d = dayNum(s.date);
    if (d !== null) spend.set(d, (spend.get(d) ?? 0) + (Number(s.total) || 0));
  }
  const prs = marksOf(p, 'pr');
  const commits = marksOf(p, 'commit');
  const releases = marksOf(p, 'release');
  // The days run from the first thing that happened to the last, spend or
  // not: a PR merged the day after the last spend is still on the chart.
  const allDays = [...spend.keys(), ...prs.map((m) => m.d), ...commits.map((m) => m.d), ...releases.map((m) => m.d)];
  if (allDays.length === 0) return '';
  const d0 = Math.min(...allDays);
  const d1 = Math.max(...allDays);
  const span = d1 - d0 + 1;

  const most = Math.max(0, ...spend.values());
  const step = niceStep(most > 0 ? most / 3 : 1);
  const yMax = Math.max(step, Math.ceil((most * 1.04) / step - 1e-9) * step);
  const ticks: number[] = [];
  for (let v = 0; v <= yMax + 1e-9; v += step) ticks.push(v);
  const L = Math.ceil(Math.max(...ticks.map((v) => textW(money(v))))) + 10;
  const R = 10;
  const T = releases.length ? 30 : 12;
  const plotH = small ? 120 : 140;
  const PB = T + plotH;
  // The lanes under the plot, then the dates under everything.
  let y = PB + 4;
  const prY = prs.length ? (y += 14) : null;
  if (prY !== null) y += 4;
  const tickY = commits.length ? (y += 14) : null;
  const dateY = y + 22;
  const H = dateY + 6;

  const innerW = W - L - R;
  const slot = innerW / span;
  const X = (d: number) => L + (d - d0 + 0.5) * slot;
  const Y = (v: number) => PB - (v / yMax) * plotH;
  const out: string[] = [];
  const taken: Box[] = [];

  for (const v of ticks) {
    out.push(`<line class="fp-chart-grid" x1="${L}" x2="${W - R}" y1="${f(Y(v))}" y2="${f(Y(v))}"/>`);
    out.push(`<text class="fp-chart-axis-label" x="${L - 6}" y="${f(Y(v) + 4)}" text-anchor="end">${money(v)}</text>`);
  }

  // Releases: a line down through the plot, under the bars' outlines.
  const relRuns = bunchRuns(releases, (m) => X(m.d), REL_GAP);
  const relX = relRuns.map((run) => run.reduce((s, m) => s + X(m.d), 0) / run.length);
  relX.forEach((x) => out.push(`<line class="fp-chart-rel" x1="${f(x)}" x2="${f(x)}" y1="${T - 22}" y2="${PB}"/>`));

  // A column a day with spend or something happening: its bar, and an
  // invisible hit area the plot's height, so the pointer only has to be over
  // the day, not on a short bar.
  const byDay = new Map<number, { commits: number; prs: number; rels: string[] }>();
  const on = (d: number) => byDay.get(d) ?? (byDay.set(d, { commits: 0, prs: 0, rels: [] }), byDay.get(d)!);
  for (const m of commits) on(m.d).commits++;
  for (const m of prs) on(m.d).prs++;
  for (const m of releases) on(m.d).rels.push(m.ev.label);
  const bw = Math.max(2, Math.min(24, slot * 0.62));
  for (let d = d0; d <= d1; d++) {
    const usd = spend.get(d) ?? 0;
    const ev = byDay.get(d);
    if (usd <= 0 && !ev) continue;
    const rows: Array<[string, string]> = [[money(usd), 'spent']];
    if (ev?.commits) rows.push([String(ev.commits), ev.commits === 1 ? 'commit' : 'commits']);
    if (ev?.prs) rows.push([String(ev.prs), ev.prs === 1 ? 'PR merged' : 'PRs merged']);
    const rels = ev?.rels.slice().sort(cmpVer) ?? [];
    const t = tip({ h: dayLong(d), rows, note: rels.length ? `Released ${rels.join(', ')}` : undefined });
    const x = X(d);
    const h = usd > 0 ? Math.max(1.5, (usd / yMax) * plotH) : 0;
    out.push(`<g class="fp-chart-day"${tipAttr(t)}>`
      + `<rect class="fp-chart-hit" x="${f(x - slot / 2)}" y="${T}" width="${f(slot)}" height="${plotH}"/>`
      + (h > 0 ? `<rect class="fp-chart-bar" x="${f(x - bw / 2)}" y="${f(PB - h)}" width="${f(bw)}" height="${f(h)}" rx="${f(Math.min(2, bw / 2))}"/>` : '')
      + '</g>');
  }

  // PRs merged: a diamond per bunch in the first lane. Labels (the number,
  // or "3 PRs") go beside a diamond where they touch nothing, the biggest
  // bunches and then the latest first, a few at most.
  if (prY !== null) {
    out.push(`<line class="fp-chart-lane" x1="${L}" x2="${W - R}" y1="${prY}" y2="${prY}"/>`);
    const runs = bunchRuns(prs, (m) => X(m.d), PR_GAP);
    const xs = runs.map((run) => run.reduce((s, m) => s + X(m.d), 0) / run.length);
    const half = runs.map((run) => (run.length > 1 ? 6 : 5) * Math.SQRT2);
    const marks: Box[] = xs.map((x, i) => ({ l: x - half[i]!, r: x + half[i]!, t: prY - half[i]!, b: prY + half[i]! }));
    const labels = new Map<number, { x: number; anchor: 'start' | 'end'; text: string }>();
    const order = runs.map((_, i) => i).sort((a, b) => runs[b]!.length - runs[a]!.length || b - a);
    const cap = small ? 3 : 5;
    for (const i of order) {
      if (labels.size >= cap) break;
      const run = runs[i]!;
      const text = run.length === 1 ? prParts(run[0]!.ev)[0] : `${run.length} PRs`;
      const w = textW(text);
      const x = xs[i]!;
      for (const side of ['start', 'end'] as const) {
        const tx = side === 'start' ? x + half[i]! + 4 : x - half[i]! - 4;
        const box = side === 'start'
          ? { l: tx - 2, r: tx + w + 2, t: prY + 4 - FONT, b: prY + 4 + 3 }
          : { l: tx - w - 2, r: tx + 2, t: prY + 4 - FONT, b: prY + 4 + 3 };
        if (box.l < 0 || box.r > W) continue;
        if (marks.some((m, j) => j !== i && collides(m, box)) || taken.some((b) => collides(b, box))) continue;
        taken.push(box);
        labels.set(i, { x: tx, anchor: side, text });
        break;
      }
    }
    runs.forEach((run, i) => {
      const x = xs[i]!;
      const s = run.length > 1 ? 6 : 5;
      out.push(`<g class="fp-chart-di"${tipAttr(prTip(run, p))}><rect x="${f(x - s)}" y="${f(prY - s)}" width="${2 * s}" height="${2 * s}" transform="rotate(45 ${f(x)} ${prY})"/></g>`);
    });
    for (const lab of labels.values()) {
      out.push(`<text class="fp-chart-pr-lbl" x="${f(lab.x)}" y="${prY + 4}"${lab.anchor === 'end' ? ' text-anchor="end"' : ''}>${escapeHtml(lab.text)}</text>`);
    }
  }

  // Commits: a tick per bunch in the next lane, unlabelled; the legend counts them.
  if (tickY !== null) {
    out.push(`<line class="fp-chart-lane" x1="${L}" x2="${W - R}" y1="${tickY}" y2="${tickY}"/>`);
    for (const run of bunchRuns(commits, (m) => X(m.d), TICK_GAP)) {
      const x = run.reduce((s, m) => s + X(m.d), 0) / run.length;
      const w = run.length > 1 ? 3 : 2;
      out.push(`<rect class="fp-chart-tick" x="${f(x - w / 2)}" y="${tickY - 5}" width="${w}" height="10" rx="1"${tipAttr(commitTip(run))}/>`);
    }
  }

  // Releases: a flag a bunch above the plot, named with the newest version
  // ("v0.3.1 +1") beside it where that touches nothing, the latest first.
  const flagBoxes: Box[] = relX.map((x) => ({ l: x - 1, r: x + 9, t: T - 22, b: T - 14 }));
  const relLabels: string[] = [];
  const relCap = small ? 3 : 5;
  const relOrder = relRuns.map((_, i) => i).reverse();
  for (const i of relOrder) {
    if (relLabels.length >= relCap) break;
    const run = relRuns[i]!;
    const text = `${newestFirst(run)[0]!.ev.label}${run.length > 1 ? ` +${run.length - 1}` : ''}`;
    const w = textW(text);
    const x = relX[i]!;
    const base = T - 14;
    for (const side of ['start', 'end'] as const) {
      const tx = side === 'start' ? x + 12 : x - 4;
      const box = side === 'start' ? { l: tx - 2, r: tx + w + 2, t: base - FONT, b: base + 3 } : { l: tx - w - 2, r: tx + 2, t: base - FONT, b: base + 3 };
      if (box.l < 0 || box.r > W) continue;
      if (flagBoxes.some((m, j) => j !== i && collides(m, box)) || taken.some((b) => collides(b, box))) continue;
      taken.push(box);
      relLabels.push(`<text class="fp-chart-rel-lbl" x="${f(tx)}" y="${base}"${side === 'end' ? ' text-anchor="end"' : ''}>${escapeHtml(text)}</text>`);
      break;
    }
  }
  relRuns.forEach((run, i) => {
    const x = relX[i]!;
    out.push(`<path class="fp-chart-flag" d="M${f(x)} ${T - 22}L${f(x + 9)} ${T - 18}L${f(x)} ${T - 14}Z"${tipAttr(releaseTip(run))}/>`);
  });
  out.push(...relLabels);

  // Dates under it all: the last day, and back from it at a stride that
  // leaves room between labels; any that would still touch are left out.
  const strides = [1, 2, 3, 7, 14, 28, 56, 91, 182, 365];
  const room = textW('Sep 30') + 14;
  const stride = strides.find((s) => Math.ceil(span / s) * room <= innerW) ?? 365;
  const dates: Box[] = [];
  for (let d = d1; d >= d0; d -= stride) {
    const text = dayLabel(d);
    const w = textW(text);
    const x = X(d);
    const anchor = x + w / 2 > W - 2 ? 'end' : x - w / 2 < 2 ? 'start' : 'middle';
    const tx = anchor === 'end' ? Math.min(x + w / 2, W - 2) : anchor === 'start' ? Math.max(x - w / 2, 2) : x;
    const l = anchor === 'end' ? tx - w : anchor === 'start' ? tx : tx - w / 2;
    const box = { l: l - 4, r: l + w + 4, t: dateY - FONT, b: dateY + 3 };
    if (dates.some((b) => collides(b, box))) continue;
    dates.push(box);
    out.push(`<text class="fp-chart-axis-label" x="${f(tx)}" y="${dateY}"${anchor === 'middle' ? ' text-anchor="middle"' : anchor === 'end' ? ' text-anchor="end"' : ''}>${text}</text>`);
  }

  return `<svg class="fp-chart" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" aria-hidden="true">${out.join('')}</svg>`;
}

/** What the marks are, with how many of each. */
export function featureLegendHtml(p: FeatureActivityPayload): string {
  const prs = marksOf(p, 'pr').length;
  const commits = marksOf(p, 'commit').length;
  const releases = marksOf(p, 'release').length;
  const items = [
    prs ? `<span><i class="fp-lg-pr"></i> ${plural(prs, 'merged PR', 'merged PRs')}</span>` : '',
    commits ? `<span><i class="fp-lg-commit"></i> ${plural(commits, 'commit', 'commits')}</span>` : '',
    releases ? `<span><i class="fp-lg-rel"></i> ${plural(releases, 'release', 'releases')}</span>` : '',
  ].join('');
  return items ? `<div class="fp-strip-legend">${items}</div>` : '';
}

/**
 * A sparse feature's days, newest first: a cost bar each and what happened
 * that day. On one or two x positions a timeline would read as empty, with
 * its marks piled at the edges.
 */
export function featureDaysHtml(p: FeatureActivityPayload): string {
  if (!p.dailySeries.length) return '<div class="muted" style="padding:16px">No activity in this window yet.</div>';
  const byDay = new Map<string, { commit: number; pr: number; rel: string[] }>();
  for (const e of p.events ?? []) {
    const d = String(e.date).slice(0, 10);
    const b = byDay.get(d) ?? { commit: 0, pr: 0, rel: [] };
    byDay.set(d, b);
    if (e.type === 'commit') b.commit++;
    else if (e.type === 'pr') b.pr++;
    else if (e.type === 'release') b.rel.push(e.label);
  }
  const most = Math.max(1, ...p.dailySeries.map((d) => d.total));
  const days = p.dailySeries.slice().sort((a, b) => (a.date < b.date ? 1 : -1));
  const rows = days.map((d) => {
    const ev = byDay.get(String(d.date).slice(0, 10)) ?? { commit: 0, pr: 0, rel: [] };
    const w = Math.max(2, (d.total / most) * 100);
    const parts: string[] = [];
    if (ev.commit) parts.push(plural(ev.commit, 'commit', 'commits'));
    if (ev.pr) parts.push(plural(ev.pr, 'PR', 'PRs'));
    if (ev.rel.length) {
      const vs = ev.rel.slice().sort(cmpVer);
      parts.push(vs.length === 1 ? vs[0]! : `${vs[0]}–${vs[vs.length - 1]}`);
    }
    const n = dayNum(d.date);
    return '<div class="fp-day"><div class="fp-day-head">'
      + `<span class="fp-day-date">${escapeHtml(n === null ? String(d.date) : dayLabel(n))}</span>`
      + `<span class="fp-day-bar"><i style="width:${w.toFixed(1)}%"></i></span>`
      + `<span class="fp-day-amt">${money(d.total)}</span>`
      + `</div><div class="fp-day-events">${escapeHtml(parts.length ? parts.join(' · ') : 'no commits or PRs')}</div></div>`;
  });
  return `<div class="fp-days">${rows.join('')}</div>`;
}
