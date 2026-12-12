// The session page's trail: cost over the session's own time (uPlot bars),
// idle gaps over 2 h collapsed to a ┆┆ mark, cache rebuilds marked ↻ just past
// the pause that caused them, and lanes for subagents, Workflow runs, commits
// and PRs. The server sends the compressed and the real x for every point, and
// the corners ("knots") that map one onto the other.
import { BREAKPOINTS } from '../tokens.js';
import { escapeHtml } from '../ui/html.js';
import { onPage } from './page.js';
import type { SessionTrailPayload } from './payload-types.js';
import { cssVar } from './theme.js';

const esc = (s: string | number): string => escapeHtml(String(s));

function main(): (() => void) | void {
  const node = document.getElementById('session-trail');
  const dataNode = document.getElementById('session-trail-data');
  const lanesNode = document.getElementById('session-trail-lanes');
  const tip = document.getElementById('session-trail-tip');
  const toggle = document.querySelector('[data-trail-toggle]');
  if (!node || !dataNode || typeof uPlot === 'undefined') return;
  let parsed: SessionTrailPayload | null;
  try { parsed = JSON.parse(dataNode.textContent || 'null'); } catch (e) { return; }
  if (!parsed || !Array.isArray(parsed.points) || parsed.points.length === 0) return;
  const d: SessionTrailPayload = parsed;

  let wall = false;   // false: compressed time; true: the real clock
  let u: uPlot | null = null;
  const MIN = 60000;
  // Shorter on a phone, at the same width the page's layout changes.
  const HEIGHT = () => (window.innerWidth <= BREAKPOINTS.phone ? 180 : 230);

  // Piecewise-linear maps between compressed ms and real epoch ms.
  function interp(v: number, from: 0 | 1, to: 0 | 1): number {
    const k = d.knots;
    if (!k.length) return v;
    if (v <= k[0][from]) return k[0][to] + (v - k[0][from]);
    for (let i = 1; i < k.length; i++) {
      const a = k[i - 1], b = k[i];
      if (v <= b[from]) {
        const span = b[from] - a[from];
        return span === 0 ? a[to] : a[to] + ((v - a[from]) / span) * (b[to] - a[to]);
      }
    }
    const last = k[k.length - 1];
    return last[to] + (v - last[from]);
  }
  const realAt = (x: number) => (wall ? d.start + x : interp(x, 0, 1));
  const xAt = (realMs: number) => (wall ? realMs - d.start : interp(realMs, 1, 0));
  const xOf = (item: { t: number; c: number }) => (wall ? item.t : item.c);

  // Clock times in the server's zone, so the chart agrees with the notes and
  // the receipt below it (a phone elsewhere still reads the ledger's clock).
  const TZ = (function () {
    try { new Intl.DateTimeFormat('en-US', { timeZone: d.tz }); return d.tz; } catch (e) { return undefined; }
  })();
  const partsFmt = new Intl.DateTimeFormat('en-US', { timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  // Local wall time minus UTC, in ms, at the given instant.
  function tzOffset(ms: number): number {
    const p: Record<string, number> = {};
    partsFmt.formatToParts(new Date(ms)).forEach((x) => { p[x.type] = +x.value; });
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
  }
  function dayKey(ms: number): string { return new Date(ms).toLocaleDateString('en-US', { timeZone: TZ }); }
  function fmtClock(ms: number, withDay: boolean): string {
    const dt = new Date(ms);
    const hm = dt.toLocaleTimeString('en-US', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false });
    return withDay ? dt.toLocaleDateString('en-US', { timeZone: TZ, month: 'short', day: 'numeric' }) + '\n' + hm : hm;
  }
  function fmtUsd(n: number): string { return n === 0 ? '$0' : '$' + (n >= 10 ? n.toFixed(0) : n >= 0.01 ? n.toFixed(2) : n.toFixed(4)); }

  // Ticks at round clock times, spaced for the visible span; none inside a collapsed gap.
  const STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 180, 360, 720, 1440, 2880, 10080].map((m) => m * MIN);
  // Round clock times on each active stretch (between collapsed gaps), so the
  // time after a gap is labelled too; a stretch too short for the chart's step
  // takes a finer one. Labels stay at least 56px apart.
  function roundTicks(a: number, b: number, step: number): number[] {
    const off = tzOffset(a);
    const out: number[] = [];
    for (let r = Math.ceil((a + off) / step) * step - off; r <= b && out.length < 60; r += step) out.push(r);
    return out;
  }
  function splits(self: uPlot, _axis: number, min: number, max: number): number[] {
    const width = self.bbox.width / devicePixelRatio || 600;
    const want = Math.max(2, Math.floor(width / 90));
    const base = STEPS.find((s) => (max - min) / s <= want) || STEPS[STEPS.length - 1];
    const r0 = realAt(min), r1 = realAt(max);
    const stretches: Array<[number, number]> = [];
    let from = r0;
    if (!wall) {
      d.gaps.forEach((g) => { stretches.push([from, Date.parse(g.from)]); from = Date.parse(g.to); });
    }
    stretches.push([from, r1]);
    const pxPer = width / (max - min);
    const out: number[] = [];
    stretches.forEach(([a, b]) => {
      const steps = STEPS.filter((s) => s <= base).reverse();
      for (let i = 0; i < steps.length; i++) {
        const ticks = roundTicks(a, b, steps[i]);
        if (!ticks.length) continue;
        ticks.forEach((r) => {
          const x = xAt(r);
          if (!out.length || (x - out[out.length - 1]) * pxPer >= 56) out.push(x);
        });
        break;
      }
    });
    return out;
  }
  function values(_self: uPlot, ticks: number[]): string[] {
    let lastDay = '';
    return ticks.map((x) => {
      const r = realAt(x);
      const day = dayKey(r);
      const label = fmtClock(r, day !== lastDay);
      lastDay = day;
      return label;
    });
  }

  function seriesData(): uPlot.AlignedData {
    const xs: number[] = [], total: number[] = [], main: number[] = [];
    d.points.forEach((p) => {
      xs.push(wall ? p[0] : p[1]);
      main.push(p[2]);
      total.push(p[2] + p[3]);
    });
    return [xs, total, main];
  }

  // Overlays positioned from the chart's own scale, redrawn after every draw.
  function placeOverlays(self: uPlot): void {
    const over = self.over;
    over.querySelectorAll('.st-mark').forEach((el) => el.remove());
    const px = (x: number) => self.valToPos(x, 'x');
    d.gaps.forEach((g) => {
      const x0 = wall ? Date.parse(g.from) - d.start : g.at;
      const x1 = wall ? Date.parse(g.to) - d.start : g.at + g.width;
      const el = document.createElement('button');
      el.type = 'button';
      el.className = 'st-mark st-gap' + (wall ? ' st-gap-wall' : '');
      el.style.left = px(x0) + 'px';
      el.style.width = Math.max(6, px(x1) - px(x0)) + 'px';
      el.setAttribute('aria-label', 'Idle ' + g.label);
      el.dataset.tip = 'Idle ' + g.label + ' · ' + fmtClock(Date.parse(g.from), true).replace('\n', ' ') + ' → ' + fmtClock(Date.parse(g.to), true).replace('\n', ' ');
      if (!wall) el.textContent = '┆┆';
      over.appendChild(el);
    });
    d.rebuilds.forEach((r) => {
      const el = document.createElement('button');
      el.type = 'button';
      el.className = 'st-mark st-rebuild';
      el.style.left = px(xOf(r)) + 'px';
      el.textContent = '↻';
      el.setAttribute('aria-label', 'Cache rebuild: ' + r.text);
      el.dataset.tip = fmtClock(realAt(xOf(r)), true).replace('\n', ' ') + ' · ' + r.thread + '\n' + r.text + '\n(cause inferred from the pause before it)';
      over.appendChild(el);
    });
    placeLanes(self);
  }

  function placeLanes(self: uPlot): void {
    if (!lanesNode) return;
    const left = self.over.offsetLeft;
    const width = self.over.clientWidth;
    const px = (x: number) => Math.max(0, Math.min(width, self.valToPos(x, 'x')));
    const lanes: string[] = [];
    const row = (label: string, items: string, rows?: number) => '<div class="st-lane" style="margin-left:' + left + 'px;width:' + width + 'px"><div class="st-lane-label">' + esc(label) + '</div><div class="st-lane-track" style="height:' + (12 * (rows || 1)) + 'px">' + items + '</div></div>';
    // Runs that overlap in time stack into rows (at most four), so none hides another.
    const runRow = (runs: Array<SessionTrailPayload['agents'][number] & { agents?: number }>, cls: string, label: string): void => {
      if (!runs.length) return;
      const ends: number[] = [];
      const items = runs.slice().sort((a, b) => (wall ? a.t0 - b.t0 : a.c0 - b.c0)).map((r) => {
        const x0 = px(wall ? r.t0 : r.c0), x1 = px(wall ? r.t1 : r.c1);
        let lane = ends.findIndex((e) => e < x0 - 1);
        if (lane === -1) { lane = ends.length < 4 ? ends.length : 3; }
        ends[lane] = Math.max(ends[lane] || 0, x0 + Math.max(4, x1 - x0));
        const what = r.label + (r.agents ? ' · ' + r.agents + ' agents' : '') + ' · ' + r.calls + ' call' + (r.calls === 1 ? '' : 's') + ' · ' + fmtUsd(r.usd) + ' estimated';
        return '<button type="button" class="st-run ' + cls + '" style="left:' + x0.toFixed(1) + 'px;top:' + (2 + lane * 12) + 'px;width:' + Math.max(4, x1 - x0).toFixed(1) + 'px" data-tip="' + esc(what) + '" aria-label="' + esc(what) + '"></button>';
      }).join('');
      lanes.push(row(label, items, ends.length));
    };
    runRow(d.agents, 'st-run-agent', 'Subagents');
    runRow(d.workflows, 'st-run-wf', 'Workflow runs');
    if (d.commits.length) {
      lanes.push(row('Commits', d.commits.map((c) => {
        const what = c.sha + ' ' + c.subject;
        return '<button type="button" class="st-tick" style="left:' + px(xOf(c)).toFixed(1) + 'px" data-tip="' + esc(what) + '" aria-label="Commit ' + esc(what) + '"></button>';
      }).join('')));
    }
    if (d.prs.length) {
      lanes.push(row('Merged PRs', d.prs.map((p) => {
        const what = '#' + p.number + ' ' + p.title + ' · merged ' + fmtClock(realAt(xOf(p)), true).replace('\n', ' ');
        const attrs = 'class="st-pr" style="left:' + px(xOf(p)).toFixed(1) + 'px" data-tip="' + esc(what) + '" aria-label="' + esc(what) + '"';
        return p.url ? '<a ' + attrs + ' href="' + esc(p.url) + '"></a>' : '<span ' + attrs + ' tabindex="0"></span>';
      }).join('')));
    }
    lanesNode.innerHTML = lanes.join('');
    lanesNode.hidden = lanes.length === 0;
  }

  // One tip for bars, marks and lane items: hover on a mouse, tap on touch.
  function showTip(text: string, anchor: Element): void {
    if (!tip) return;
    tip.textContent = text;
    tip.hidden = false;
    const card = tip.offsetParent || document.body;
    const cr = card.getBoundingClientRect();
    const ar = anchor.getBoundingClientRect();
    let x = ar.left - cr.left + ar.width / 2 - tip.offsetWidth / 2;
    x = Math.max(8, Math.min(x, cr.width - tip.offsetWidth - 8));
    tip.style.left = x + 'px';
    tip.style.top = (ar.top - cr.top - tip.offsetHeight - 8) + 'px';
  }
  function hideTip(): void { if (tip) tip.hidden = true; }
  const card = node.closest('.st-card');
  if (card) {
    const tipOf = (e: Event, selector: string): HTMLElement | null =>
      e.target instanceof Element ? e.target.closest<HTMLElement>(selector) : null;
    card.addEventListener('mouseover', (e) => {
      const el = tipOf(e, '[data-tip]');
      if (el) showTip(el.dataset.tip ?? '', el);
    });
    card.addEventListener('focusin', (e) => {
      const el = tipOf(e, '[data-tip]');
      if (el) showTip(el.dataset.tip ?? '', el);
    });
    card.addEventListener('click', (e) => {
      const el = tipOf(e, 'button[data-tip]');
      if (el) showTip(el.dataset.tip ?? '', el);
    });
    card.addEventListener('mouseleave', hideTip);
  }

  function barTip(self: uPlot): void {
    const i = self.cursor.idx;
    if (i == null || i < 0 || !tip) return;
    const p = d.points[i];
    const when = fmtClock(d.start + p[0], true).replace('\n', ' ');
    const head = d.mode === 'minute' ? when + ' · ' + p[4] + ' call' + (p[4] === 1 ? '' : 's') : when;
    const split = p[3] > 0 ? '\nmain ' + fmtUsd(p[2]) + ' · subagents ' + fmtUsd(p[3]) : '';
    tip.textContent = head + '\n' + fmtUsd(p[2] + p[3]) + ' estimated' + split;
    tip.hidden = false;
    const left = self.over.offsetLeft + self.valToPos(self.data[0][i], 'x');
    const cardW = tip.offsetParent ? tip.offsetParent.clientWidth : 600;
    tip.style.left = Math.max(8, Math.min(left - tip.offsetWidth / 2, cardW - tip.offsetWidth - 8)) + 'px';
    tip.style.top = (node!.offsetTop - tip.offsetHeight + 4) + 'px';
  }

  // The x range covers everything drawn on or under the chart, not just the
  // bars: a PR merged days later sits past the last call, after its gap.
  function xRange(): [number, number] {
    const xs = d.points.map((p) => (wall ? p[0] : p[1]));
    d.gaps.forEach((g) => xs.push(wall ? Date.parse(g.to) - d.start : g.at + g.width));
    [...d.commits, ...d.prs, ...d.rebuilds].forEach((m) => xs.push(xOf(m)));
    [...d.agents, ...d.workflows].forEach((r) => xs.push(wall ? r.t1 : r.c1));
    const max = Math.max.apply(null, xs);
    const pad = Math.max(MIN / 2, max * 0.01);
    return [-pad, max + pad];
  }

  function build(): void {
    if (u) { u.destroy(); u = null; }
    const range = xRange();
    const main = cssVar('--color-accent', '#5c7a52');
    const agents = cssVar('--color-warm', '#c08a5a');
    const axis = cssVar('--color-chart-axis', '#524d46');
    const grid = cssVar('--color-chart-grid', 'rgba(60,58,54,0.09)');
    const bars = uPlot.paths.bars!({ size: [0.8, 14, 1.5], align: 0 });
    const opts: uPlot.Options = {
      width: node!.clientWidth || 600,
      height: HEIGHT(),
      legend: { show: false },
      cursor: { drag: { x: false, y: false }, points: { show: false } },
      scales: { x: { time: false, range: () => range } },
      series: [
        {},
        { label: 'subagents', stroke: agents, fill: agents, paths: bars, points: { show: false } },
        { label: 'main thread', stroke: main, fill: main, paths: bars, points: { show: false } },
      ],
      axes: [
        { stroke: axis, grid: { stroke: grid }, splits: splits, values: values, size: 44, space: 80 },
        { stroke: axis, grid: { stroke: grid }, size: 48, values: (_s, ticks) => ticks.map(fmtUsd) },
      ],
      hooks: {
        draw: [placeOverlays],
        setCursor: [barTip],
      },
    };
    u = new uPlot(opts, seriesData(), node!);
    u.over.addEventListener('mouseleave', hideTip);
  }

  if (toggle) {
    toggle.addEventListener('click', () => {
      wall = !wall;
      toggle.setAttribute('aria-pressed', String(wall));
      const scale = document.querySelector('[data-trail-scale]');
      if (scale) scale.textContent = wall ? 'real time, gaps shaded' : 'idle over 2 h collapsed';
      hideTip();
      build();
    });
  }
  let resizeTimer: ReturnType<typeof setTimeout> | undefined;
  const stop = new AbortController();
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => { if (u) u.setSize({ width: node!.clientWidth, height: HEIGHT() }); }, 120);
  }, { signal: stop.signal });
  // uPlot bakes colours into the canvas: rebuild on a theme change too.
  const prior = window.__ttRerenderChart;
  const rerender = function (): void { if (prior) prior(); build(); };
  window.__ttRerenderChart = rerender;
  build();
  // The page is going: the chart, its listeners and its theme hook go with it.
  return () => {
    stop.abort();
    clearTimeout(resizeTimer);
    if (u) { u.destroy(); u = null; }
    if (window.__ttRerenderChart === rerender) window.__ttRerenderChart = prior;
  };
}

onPage(main);
