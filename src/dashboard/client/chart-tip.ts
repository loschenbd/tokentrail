// One tooltip for every chart on the page (ui/chart-tip.ts has the contract).
// A chart is an element with [data-chart]; its marks carry [data-tip], and a
// line chart's <svg> can carry [data-cross] to snap a crosshair to.
//
// - Mouse: the nearest mark within 12px shows its tip; elsewhere over a line
//   chart, the crosshair snaps to the nearest point. A click on a mark with a
//   link opens it.
// - Touch: a tap pins the nearest mark within 24px (a finger is wider), and the
//   pinned tip carries the link; a second tap on the same mark opens it.
//   Dragging sideways across a line chart scrubs the crosshair (the chart is
//   touch-action: pan-y, so up and down still scroll the page).
// - Keyboard: a chart is one tab stop. The arrow keys step through its marks
//   (a line chart: its points), Home and End go to the ends, Enter opens the
//   link, Escape closes. Each step is read out through a live region.
// Charts added after start-up (a fetched fragment, a chart drawn in the
// browser) become tab stops as they arrive, and an open tip follows its
// mark: when a chart rewrites the mark's data-tip (or the svg's data-cross),
// the tip shows the new text where it is.
// Text goes in with textContent only, and links stay on this dashboard
// (parseTip drops anything else).
import { go as goTo } from './page.js';
import { darkFor } from './palette.js';
import { isDark } from './theme.js';
import {
  nearestBox,
  nearestX,
  parseCross,
  parseTip,
  placeTip,
  stepIndex,
  tipText,
  type Box,
  type ChartCross,
  type ChartTip,
} from '../ui/chart-tip.js';

const SVGNS = 'http://www.w3.org/2000/svg';
const MOUSE_REACH = 12;
const TOUCH_REACH = 24;
const TAP_SLOP = 10;

type Hit = {
  chart: Element;
  tip: ChartTip;
  /** The [data-tip] element, or null for a crosshair point. */
  mark: Element | null;
  svg: SVGSVGElement | null;
  /** The crosshair point, or the mark's place among the chart's marks. */
  i: number;
};

type Open = Hit & { how: 'hover' | 'pin' | 'key' };

const chartOf = (t: EventTarget | null): Element | null => (t instanceof Element ? t.closest('[data-chart]') : null);

const toBox = (r: DOMRect): Box => ({ l: r.left, t: r.top, r: r.right, b: r.bottom });

// Parsed once per value: a chart that redraws its line gets its new points.
const crosses = new WeakMap<Element, { raw: string | null; cross: ChartCross | null }>();
function crossOf(svg: SVGSVGElement): ChartCross | null {
  const raw = svg.getAttribute('data-cross');
  const got = crosses.get(svg);
  if (got && got.raw === raw) return got.cross;
  const cross = parseCross(raw);
  crosses.set(svg, { raw, cross });
  return cross;
}

/**
 * A swatch's colour now. Palette variables follow the theme themselves; a hex
 * is lifted for dark mode as palette.ts lifts the chart's own inline colours,
 * so the swatch matches its bar. The tip is outside that lift (.chart-tooltip).
 */
function swatchColor(sw: string): string {
  if (sw[0] !== '#') return sw;
  const hex = (sw.length === 4 ? `#${sw[1]}${sw[1]}${sw[2]}${sw[2]}${sw[3]}${sw[3]}` : sw).toLowerCase();
  return isDark() ? darkFor(hex) : hex;
}

/** A point in the SVG's own units, on the screen. */
function onScreen(svg: SVGSVGElement, x: number, y: number): DOMPoint | null {
  const m = svg.getScreenCTM();
  return m ? new DOMPoint(x, y).matrixTransform(m) : null;
}

/** The chart's marks that are on the page, in the order they're drawn. */
function marksOf(chart: Element): Array<{ el: Element; box: Box }> {
  const out: Array<{ el: Element; box: Box }> = [];
  chart.querySelectorAll('[data-tip]').forEach((el) => {
    const r = el.getBoundingClientRect();
    if (r.width > 0 || r.height > 0) out.push({ el, box: toBox(r) });
  });
  return out;
}

function crossSvg(chart: Element): SVGSVGElement | null {
  const svg = chart.querySelector('svg[data-cross]');
  return svg instanceof SVGSVGElement && crossOf(svg) ? svg : null;
}

function crossHit(chart: Element, svg: SVGSVGElement, i: number): Hit | null {
  const c = crossOf(svg);
  const p = c?.pts[i];
  return c && p ? { chart, tip: p[2], mark: null, svg, i } : null;
}

function markHit(chart: Element, el: Element, i: number): Hit | null {
  const tip = parseTip(el.getAttribute('data-tip'));
  return tip ? { chart, tip, mark: el, svg: null, i } : null;
}

/** What's at a screen point: a mark within reach, else the line chart's nearest point. */
function hitAt(chart: Element, x: number, y: number, reach: number): Hit | null {
  const marks = marksOf(chart);
  const i = nearestBox(marks.map((m) => m.box), x, y, reach);
  if (i >= 0) {
    const hit = markHit(chart, marks[i]!.el, i);
    if (hit) return hit;
  }
  const svg = crossSvg(chart);
  const c = svg ? crossOf(svg) : null;
  if (!svg || !c) return null;
  const ends = [c.pts[0]!, c.pts[c.pts.length - 1]!].map((p) => onScreen(svg, p[0], p[1]));
  const top = onScreen(svg, c.pts[0]![0], c.y0);
  const bottom = onScreen(svg, c.pts[0]![0], c.y1);
  if (!ends[0] || !ends[1] || !top || !bottom) return null;
  if (x < ends[0].x - reach || x > ends[1].x + reach || y < top.y - reach || y > bottom.y + reach) return null;
  const xs = c.pts.map((p) => onScreen(svg, p[0], p[1])?.x ?? -Infinity);
  return crossHit(chart, svg, nearestX(xs, x));
}

const same = (a: Hit | null, b: Hit | null): boolean =>
  !!a && !!b && a.chart === b.chart && a.mark === b.mark && a.svg === b.svg && a.i === b.i;

export function initChartTips(): void {
  let tipEl: HTMLDivElement | null = null;
  let live: HTMLDivElement | null = null;
  let open: Open | null = null;
  let hideTimer = 0;

  const ensure = (): HTMLDivElement => {
    if (tipEl) return tipEl;
    tipEl = document.createElement('div');
    tipEl.className = 'chart-tooltip ct-tip';
    tipEl.id = 'ct-tip';
    tipEl.setAttribute('role', 'tooltip');
    tipEl.hidden = true;
    live = document.createElement('div');
    live.className = 'sr-only';
    live.setAttribute('aria-live', 'polite');
    document.body.append(tipEl, live);
    return tipEl;
  };

  // A chart is one tab stop, and says how to step through it: the charts on
  // the page now, and any added later.
  let hint: HTMLSpanElement | null = null;
  const warned = new WeakSet<Element>();
  const enroll = (c: Element): void => {
    if (!(c instanceof HTMLElement || c instanceof SVGElement)) return;
    if (c instanceof SVGElement && !warned.has(c)) {
      warned.add(c);
      console.warn('[chart-tip] data-chart belongs on an HTML element around the chart, not on the <svg> (ui/chart-tip.ts):', c);
    }
    if (!hint) {
      hint = document.createElement('span');
      hint.id = 'ct-hint';
      hint.className = 'sr-only';
      hint.textContent = 'Arrow keys step through the chart. Enter opens, Escape closes.';
      document.body.append(hint);
    }
    if (!c.hasAttribute('tabindex')) c.tabIndex = 0;
    if (!c.hasAttribute('aria-describedby')) c.setAttribute('aria-describedby', 'ct-hint');
  };
  document.querySelectorAll('[data-chart]').forEach(enroll);
  new MutationObserver((records) => {
    for (const r of records) r.addedNodes.forEach((n) => {
      if (!(n instanceof Element)) return;
      if (n.matches('[data-chart]')) enroll(n);
      n.querySelectorAll('[data-chart]').forEach(enroll);
    });
  }).observe(document.body, { childList: true, subtree: true });

  // The open tip's mark (or line chart), watched for a new data-tip (or
  // data-cross): the tip refills where it is, and closes if the mark now
  // says nothing.
  const follow = new MutationObserver(() => {
    if (!open || !tipEl) return;
    const hit = open.mark ? markHit(open.chart, open.mark, open.i) : open.svg ? crossHit(open.chart, open.svg, open.i) : null;
    if (!hit) {
      hide();
      return;
    }
    open = { ...hit, how: open.how };
    if (hit.svg) drawCross(hit.svg, hit.i);
    fill(tipEl, hit.tip, open.how === 'pin');
    place();
  });

  const clearMarks = (): void => {
    follow.disconnect();
    if (!open) return;
    open.mark?.classList.remove('is-tip');
    open.svg?.querySelector(':scope > .ct-cross')?.remove();
  };

  const drawCross = (svg: SVGSVGElement, i: number): void => {
    const c = crossOf(svg);
    const p = c?.pts[i];
    if (!c || !p) return;
    let g = svg.querySelector<SVGGElement>(':scope > .ct-cross');
    if (!g) {
      g = document.createElementNS(SVGNS, 'g');
      g.setAttribute('class', 'ct-cross');
      g.setAttribute('aria-hidden', 'true');
      g.append(document.createElementNS(SVGNS, 'line'), document.createElementNS(SVGNS, 'ellipse'));
      svg.append(g);
    }
    const [line, dot] = [g.firstElementChild!, g.lastElementChild!];
    line.setAttribute('x1', String(p[0]));
    line.setAttribute('x2', String(p[0]));
    line.setAttribute('y1', String(c.y0));
    line.setAttribute('y2', String(c.y1));
    // A round dot 4.5 screen pixels across, however the SVG is scaled: an
    // ellipse, because preserveAspectRatio="none" scales x and y apart.
    const ctm = svg.getScreenCTM();
    dot.setAttribute('cx', String(p[0]));
    dot.setAttribute('cy', String(p[1]));
    dot.setAttribute('rx', String(4.5 / (Math.abs(ctm?.a ?? 1) || 1)));
    dot.setAttribute('ry', String(4.5 / (Math.abs(ctm?.d ?? 1) || 1)));
  };

  const fill = (el: HTMLDivElement, t: ChartTip, pinned: boolean): void => {
    const add = <K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text: string, parent: HTMLElement = el) => {
      const n = document.createElement(tag);
      n.className = cls;
      n.textContent = text;
      parent.append(n);
      return n;
    };
    el.replaceChildren();
    if (t.h) add('div', 'ct-h', t.h);
    for (const row of t.rows ?? []) {
      const r = add('div', 'ct-row', '');
      if (row[2]) add('span', 'ct-sw', '', r).style.background = swatchColor(row[2]);
      add('b', 'ct-v', row[0], r);
      if (row[1]) add('span', 'ct-l', row[1], r);
    }
    if (t.note) add('div', 'ct-note', t.note);
    if (pinned && t.href) {
      const a = add('a', 'ct-go', `${t.go ?? 'Open'} →`);
      a.href = t.href;
    }
  };

  const targetBox = (o: Hit): Box | null => {
    if (o.mark) return o.mark.isConnected ? toBox(o.mark.getBoundingClientRect()) : null;
    const p = o.svg && o.svg.isConnected ? crossOf(o.svg)?.pts[o.i] : null;
    const s = p && o.svg ? onScreen(o.svg, p[0], p[1]) : null;
    return s ? { l: s.x, t: s.y, r: s.x, b: s.y } : null;
  };

  const place = (): void => {
    if (!open || !tipEl) return;
    const b = targetBox(open);
    if (!b) {
      hide();
      return;
    }
    const { left, top } = placeTip(b, tipEl.offsetWidth, tipEl.offsetHeight, window.innerWidth, window.innerHeight, open.mark ? 'above' : 'beside');
    tipEl.style.left = `${Math.round(left)}px`;
    tipEl.style.top = `${Math.round(top)}px`;
  };

  function hide(): void {
    window.clearTimeout(hideTimer);
    clearMarks();
    open = null;
    if (tipEl) tipEl.hidden = true;
  }
  const hideSoon = (): void => {
    window.clearTimeout(hideTimer);
    hideTimer = window.setTimeout(hide, 80);
  };

  const show = (hit: Hit, how: Open['how']): void => {
    window.clearTimeout(hideTimer);
    if (open && same(open, hit) && open.how === how) return;
    const el = ensure();
    if (!same(open, hit)) {
      clearMarks();
      if (hit.mark) hit.mark.classList.add('is-tip');
      if (hit.svg) drawCross(hit.svg, hit.i);
    }
    open = { ...hit, how };
    follow.disconnect();
    if (hit.mark) follow.observe(hit.mark, { attributes: true, attributeFilter: ['data-tip'] });
    else if (hit.svg) follow.observe(hit.svg, { attributes: true, attributeFilter: ['data-cross'] });
    fill(el, hit.tip, how === 'pin');
    el.classList.toggle('is-pinned', how === 'pin');
    el.hidden = false;
    place();
  };

  const go = (href: string | undefined): boolean => {
    if (!href) return false;
    goTo(href);
    return true;
  };

  // ── Mouse ───────────────────────────────────────────────────────────────
  let frame = 0;
  let last: PointerEvent | null = null;
  const onMove = (e: PointerEvent): void => {
    const chart = chartOf(e.target);
    if (!chart) {
      if (open?.how === 'hover') hideSoon();
      return;
    }
    const hit = hitAt(chart, e.clientX, e.clientY, e.pointerType === 'touch' ? TOUCH_REACH : MOUSE_REACH);
    if (hit) show(hit, e.pointerType === 'touch' ? 'pin' : 'hover');
    else if (open?.how === 'hover') hideSoon();
  };
  document.addEventListener('pointermove', (e) => {
    if (e.pointerType === 'touch' && !scrub) return;
    last = e;
    if (!frame) frame = requestAnimationFrame(() => {
      frame = 0;
      if (last) onMove(last);
    });
  }, { passive: true });
  document.addEventListener('mouseout', (e) => {
    if (!e.relatedTarget && open?.how === 'hover') hideSoon();
  });

  // ── Touch (and pen taps) ────────────────────────────────────────────────
  let down: { x: number; y: number; type: string; chart: Element | null } | null = null;
  let scrub = false;
  let wasTap = false;
  document.addEventListener('pointerdown', (e) => {
    down = { x: e.clientX, y: e.clientY, type: e.pointerType, chart: chartOf(e.target) };
    scrub = e.pointerType === 'touch' && !!down.chart && !!crossSvg(down.chart);
  }, true);
  document.addEventListener('pointercancel', () => {
    scrub = false;
    down = null;
  }, true);
  document.addEventListener('pointerup', (e) => {
    const d = down;
    down = null;
    scrub = false;
    wasTap = false;
    if (!d || d.type === 'mouse') return;
    const moved = Math.hypot(e.clientX - d.x, e.clientY - d.y) > TAP_SLOP;
    if (moved) return; // a scrub leaves its tip pinned; a scroll was cancelled
    wasTap = true;
    if (tipEl && e.target instanceof Node && tipEl.contains(e.target)) return; // the pinned tip's link
    const hit = d.chart ? hitAt(d.chart, e.clientX, e.clientY, TOUCH_REACH) : null;
    if (!hit) {
      if (open) hide();
      return;
    }
    // A second tap on what's pinned opens it (or closes a tip with no link).
    if (open && open.how === 'pin' && same(open, hit)) {
      if (!go(hit.tip.href)) hide();
      return;
    }
    show(hit, 'pin');
  }, true);

  // A tap already did its work above; a mouse click on a mark opens its link.
  document.addEventListener('click', (e) => {
    const chart = chartOf(e.target);
    if (!chart) return;
    if (wasTap) {
      // Keep the browser from following a mark that is itself a link: the
      // tap pinned it, and the tip (or a second tap) carries the link.
      if (e.target instanceof Element && e.target.closest('[data-tip]')?.closest('a')) e.preventDefault();
      wasTap = false;
      return;
    }
    if (e.target instanceof Element && e.target.closest('a')) return; // a real link opens itself
    const hit = hitAt(chart, e.clientX, e.clientY, MOUSE_REACH);
    if (hit?.mark && hit.tip.href) {
      e.preventDefault();
      go(hit.tip.href);
    }
  });

  // ── Keyboard ────────────────────────────────────────────────────────────
  const STEP_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End']);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (open) {
        hide();
        e.preventDefault();
      }
      return;
    }
    const chart = e.target instanceof Element && e.target.matches('[data-chart]') ? e.target : null;
    if (!chart || e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key === 'Enter') {
      if (open && open.chart === chart && go(open.tip.href)) e.preventDefault();
      return;
    }
    if (!STEP_KEYS.has(e.key)) return;
    e.preventDefault();
    const cur = open && open.chart === chart && open.how === 'key' ? open.i : -1;
    const svg = crossSvg(chart);
    let hit: Hit | null = null;
    if (svg) {
      // A line chart steps through its points; their tips name the marks near them.
      const pts = crossOf(svg)!.pts;
      const boxes = pts.map((p) => {
        const s = onScreen(svg, p[0], p[1]);
        return s ? { l: s.x, t: s.y, r: s.x, b: s.y } : { l: 0, t: 0, r: 0, b: 0 };
      });
      const keyFor = e.key === 'ArrowUp' ? 'ArrowLeft' : e.key === 'ArrowDown' ? 'ArrowRight' : e.key;
      hit = crossHit(chart, svg, stepIndex(boxes, cur, keyFor));
    } else {
      const marks = marksOf(chart);
      const i = stepIndex(marks.map((m) => m.box), cur, e.key);
      hit = i >= 0 ? markHit(chart, marks[i]!.el, i) : null;
    }
    if (!hit) return;
    show(hit, 'key');
    if (live) live.textContent = tipText(hit.tip);
  });
  document.addEventListener('focusout', (e) => {
    if (open?.how !== 'key') return;
    const next = e.relatedTarget;
    if (!(next instanceof Node) || !open.chart.contains(next)) hide();
  });

  // ── Scroll and resize ───────────────────────────────────────────────────
  // A hover tip goes with the pointer; a pinned or keyboard tip follows its mark.
  window.addEventListener('scroll', () => {
    if (!open) return;
    if (open.how === 'hover') hide();
    else place();
  }, { capture: true, passive: true });
  window.addEventListener('resize', hide);
  // The marks it points at are about to go with the page, or a sheet.
  document.addEventListener('tt:beforeswap', hide);
}
