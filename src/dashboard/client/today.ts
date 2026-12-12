// Today's trail in the browser. The server already drew the chart at desktop
// width; this draws it again at the element's real width, so the labels stay
// 12px on a phone, and again whenever that width changes. It also wires the
// "Running total / By hour" switch, which stays hidden without JavaScript.
// It starts again on each page the router swaps in (page.ts).
import { dayTrailSvg, type DayTrailPayload } from '../ui/day-trail-svg.js';
import { onPage } from './page.js';

function main(): (() => void) | void {
  const node = document.getElementById('day-trail');
  const dataNode = document.getElementById('day-trail-data');
  if (!node || !dataNode) return;
  let payload: DayTrailPayload | null = null;
  try { payload = JSON.parse(dataNode.textContent || 'null'); } catch (e) { return; }
  if (!payload || !Array.isArray(payload.line)) return;
  const p: DayTrailPayload = payload;

  let drawnAt = 0;
  const draw = () => {
    const w = Math.round(node.getBoundingClientRect().width);
    if (w <= 0 || w === drawnAt) return;
    drawnAt = w;
    node.innerHTML = dayTrailSvg(p, w);
  };
  draw();
  let frame = 0;
  const stop = new AbortController();
  window.addEventListener('resize', () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(draw);
  }, { signal: stop.signal });
  const cleanup = (): void => { cancelAnimationFrame(frame); stop.abort(); };

  const hours = document.getElementById('hour-view');
  const segs = document.querySelector<HTMLElement>('.trail-card .segs');
  // The legend names the trail's marks; the hour bars have none of them.
  const legend = document.querySelector<HTMLElement>('.trail-card .legend');
  if (!hours || !segs) return cleanup;
  const buttons = Array.from(segs.querySelectorAll<HTMLButtonElement>('[data-trail-view]'));
  segs.hidden = false;
  for (const b of buttons) {
    b.addEventListener('click', () => {
      const view = b.dataset.trailView;
      for (const o of buttons) o.setAttribute('aria-pressed', String(o === b));
      node.hidden = view !== 'trail';
      hours.hidden = view !== 'hours';
      if (legend) legend.hidden = view !== 'trail';
      if (view === 'trail') { drawnAt = 0; draw(); }
    });
  }
  return cleanup;
}

onPage(main);
