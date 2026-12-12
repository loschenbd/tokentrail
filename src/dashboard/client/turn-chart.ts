// The session page's turn chart in the browser. The server already drew it
// at desktop width; this draws it again at the element's real width (so 12px
// labels stay 12px on a phone) and whenever that width changes. It brings one
// turn into focus at a time: under the mouse, on a tap, or with J and K from
// anywhere on the page (and the arrow keys, Home and End once the chart has
// focus). The card beside it says what the turn cost and why; a click, Enter
// or the card's link opens the turn's calls. The Turns sheet's row for the
// turn, when it's on the page, lights up with it.
import {
  turnAt,
  turnCardHtml,
  turnChartSvg,
  turnFocus,
  turnLayout,
  turnRows,
  turnSpoken,
  type TurnChartPayload,
  type TurnLayout,
} from '../ui/turn-chart-svg.js';
import { go, onPage } from './page.js';

function main(): (() => void) | void {
  const node = document.getElementById('turn-chart');
  const dataNode = document.getElementById('turn-chart-data');
  const card = document.getElementById('turn-chart-card');
  const live = document.getElementById('turn-chart-live');
  const wrap = node ? node.parentElement : null;
  if (!node || !dataNode || !card || !wrap) return;
  let payload: TurnChartPayload | null = null;
  try { payload = JSON.parse(dataNode.textContent || 'null'); } catch (e) { return; }
  if (!payload || !Array.isArray(payload.turns) || payload.turns.length === 0) return;
  const p: TurnChartPayload = payload;
  const chart: HTMLElement = node;
  const tip: HTMLElement = card;

  let lay: TurnLayout = turnLayout(p, chart.getBoundingClientRect().width || 1120);
  let drawnAt = 0;
  let sel = -1;
  // 'hover': the mouse is over the turn, and a click opens it. 'pinned': a
  // tap or a key chose it, and the card carries a link.
  let mode: 'hover' | 'pinned' = 'hover';
  let lastPointer = 'mouse';
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const hrefOf = (i: number): string => {
    const u = new URL(p.callsHref, window.location.href);
    u.searchParams.set('turn', String(p.turns[i].n));
    u.hash = 'detail';
    return u.pathname + u.search + u.hash;
  };

  const place = (): void => {
    // A narrow chart has no room beside the turn: the card sits under it.
    const docked = lay.small;
    tip.classList.toggle('is-docked', docked);
    tip.classList.toggle('is-pinned', mode === 'pinned');
    if (docked) { tip.style.left = ''; tip.style.top = ''; return; }
    const k = chart.getBoundingClientRect().width / lay.W;
    const room = wrap.clientWidth;
    const w = tip.offsetWidth;
    const h = tip.offsetHeight;
    const mid = (lay.xs[sel] + lay.slot / 2) * k;
    let left = mid + 18 + w <= room ? mid + 18 : mid - 18 - w;
    left = Math.max(0, Math.min(room - w, left));
    const top = Math.max(0, Math.min(wrap.clientHeight - h, lay.B0 * k - h / 2));
    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(top)}px`;
  };

  const paint = (): void => {
    const f = sel >= 0 ? turnFocus(p, lay, sel) : { wash: '', marks: '' };
    const wash = chart.querySelector('.tc-wash');
    const marks = chart.querySelector('.tc-focus');
    if (wash) wash.innerHTML = f.wash;
    if (marks) marks.innerHTML = f.marks;
    document.querySelectorAll('.sp-turns tr.is-focus').forEach((r) => r.classList.remove('is-focus'));
    if (sel < 0) {
      tip.hidden = true;
      return;
    }
    // The turn's row and the subagent rows under it light together.
    for (const r of turnRows(document.getElementById(`turn-${p.turns[sel].n}`))) r.classList.add('is-focus');
    tip.innerHTML = turnCardHtml(p, sel, mode === 'pinned' ? hrefOf(sel) : null);
    tip.hidden = false;
    place();
  };

  const draw = (): void => {
    const w = Math.round(chart.getBoundingClientRect().width);
    if (w <= 0 || w === drawnAt) return;
    drawnAt = w;
    chart.innerHTML = turnChartSvg(p, w);
    lay = turnLayout(p, w);
    // The narrow form has no running total: the notes and legend follow it.
    const section = wrap.closest('.tc-card');
    if (section) section.classList.toggle('is-small', lay.small);
    paint();
  };

  const choose = (i: number, how: 'hover' | 'pinned'): void => {
    if (i === sel && how === mode) return;
    sel = i;
    mode = how;
    paint();
  };

  const step = (d: number): void => {
    const n = p.turns.length;
    const next = sel < 0 ? (d > 0 ? 0 : n - 1) : Math.max(0, Math.min(n - 1, sel + d));
    choose(next, 'pinned');
    if (live) live.textContent = turnSpoken(p, next);
    const r = wrap.getBoundingClientRect();
    if (r.bottom < 0 || r.top > window.innerHeight) wrap.scrollIntoView({ block: 'nearest', behavior: reduced ? 'auto' : 'smooth' });
  };

  const xOf = (e: MouseEvent): number => {
    const svg = chart.querySelector('svg');
    if (!svg) return -1;
    const r = svg.getBoundingClientRect();
    return ((e.clientX - r.left) * lay.W) / (r.width || 1);
  };

  chart.addEventListener('pointerdown', (e) => { lastPointer = e.pointerType || 'mouse'; });
  chart.addEventListener('pointermove', (e) => {
    if (e.pointerType !== 'mouse') return;
    lastPointer = 'mouse';
    choose(turnAt(lay, xOf(e)), 'hover');
  });
  chart.addEventListener('pointerleave', (e) => {
    if (e.pointerType === 'mouse' && mode === 'hover') choose(-1, 'hover');
  });
  chart.addEventListener('click', (e) => {
    const i = turnAt(lay, xOf(e));
    if (i < 0) return;
    // A tap shows the card with its link; a click goes straight to the calls.
    if (lastPointer === 'mouse') go(hrefOf(i));
    else choose(i, 'pinned');
  });

  wrap.tabIndex = 0;
  wrap.setAttribute('role', 'group');
  wrap.setAttribute('aria-label', 'Turns: J and K or the arrow keys step through them, Enter opens one’s calls');
  wrap.setAttribute('aria-describedby', 'tc-keys');
  document.querySelectorAll<HTMLElement>('.tc-js').forEach((el) => { el.hidden = false; });

  // J and K work from anywhere on the page, so they listen on the document,
  // and stop with the page.
  const stop = new AbortController();
  document.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
    const t = e.target instanceof HTMLElement ? e.target : null;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    const inChart = t === wrap;
    const key = e.key;
    if (key === 'j' || key === 'J' || (inChart && key === 'ArrowRight')) step(1);
    else if (key === 'k' || key === 'K' || (inChart && key === 'ArrowLeft')) step(-1);
    else if (inChart && key === 'Home') { sel = -1; step(1); }
    else if (inChart && key === 'End') { sel = -1; step(-1); }
    else if (inChart && key === 'Enter' && sel >= 0) go(hrefOf(sel));
    else if (key === 'Escape' && sel >= 0 && (inChart || mode === 'pinned')) choose(-1, 'hover');
    else return;
    e.preventDefault();
  }, { signal: stop.signal });

  draw();
  let frame = 0;
  window.addEventListener('resize', () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(draw);
  }, { signal: stop.signal });
  return () => { cancelAnimationFrame(frame); stop.abort(); };
}

onPage(main);
