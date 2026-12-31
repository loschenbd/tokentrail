// Today's trail in the browser. The server already drew the chart at desktop
// width; this draws it again at the element's real width, so the labels stay
// 12px on a phone, and again whenever that width changes. It also wires the
// chart's switch (total, by tool, by hour) and the "Spend by tool" rows that
// put one tool on the chart alone; both need JavaScript, and wait for it.
// It starts again on each page the router swaps in (page.ts).
import { dayTrailSvg, type DayTrailPayload } from '../ui/day-trail-svg.js';
import { SOLO_LEAST, soloFans, soloTrailSvg, toolTrailSvg } from '../ui/tool-trail-svg.js';
import { TOOL_LABELS, toolColor, type ToolKey } from '../lib/tools.js';
import { onPage } from './page.js';

function main(): (() => void) | void {
  const node = document.getElementById('day-trail');
  const dataNode = document.getElementById('day-trail-data');
  if (!node || !dataNode) return;
  let payload: DayTrailPayload | null = null;
  try { payload = JSON.parse(dataNode.textContent || 'null'); } catch (e) { return; }
  if (!payload || !Array.isArray(payload.line)) return;
  const p: DayTrailPayload = payload;

  const toolNode = document.getElementById('tool-trail');
  const card = node.closest<HTMLElement>('.trail-card');
  const hours = document.getElementById('hour-view');
  const segs = card?.querySelector<HTMLElement>('.segs');
  const all = card?.querySelector<HTMLButtonElement>('.trail-all');
  const named = document.getElementById('trail-tool');
  const legends = Array.from(card?.querySelectorAll<HTMLElement>('.legend') ?? []);
  const buttons = Array.from(segs?.querySelectorAll<HTMLButtonElement>('[data-trail-view]') ?? []);
  const picks = Array.from(document.querySelectorAll<HTMLButtonElement>('.tool-spend [data-tool]'));

  type View = 'trail' | 'tools' | 'hours';
  let view: View = (buttons.find((b) => b.getAttribute('aria-pressed') === 'true')?.dataset.trailView ?? 'trail') as View;
  let solo: ToolKey | null = null;

  let drawnAt = '';
  const draw = () => {
    const on = view === 'tools' ? toolNode : view === 'trail' ? node : null;
    if (!on) return;
    const w = Math.round(on.getBoundingClientRect().width);
    const want = `${view}:${solo ?? ''}:${w}`;
    if (w <= 0 || want === drawnAt) return;
    drawnAt = want;
    on.innerHTML = view === 'trail' ? dayTrailSvg(p, w) : solo ? soloTrailSvg(p, solo, w) : toolTrailSvg(p, w);
  };
  const show = () => {
    for (const b of buttons) b.setAttribute('aria-pressed', String(b.dataset.trailView === view));
    node.hidden = view !== 'trail';
    if (toolNode) {
      toolNode.hidden = view !== 'tools';
      toolNode.classList.toggle('solo', solo !== null);
      toolNode.setAttribute('aria-label', solo ? `Today’s trail, ${TOOL_LABELS[solo]}` : 'Today’s trail by tool');
    }
    if (hours) hours.hidden = view !== 'hours';
    // The legend names the chart's marks; the hour bars have none of them.
    const legend = view === 'tools' && solo ? 'solo' : view;
    for (const l of legends) l.hidden = l.dataset.for !== legend;
    const t = solo ? p.tools?.find((x) => x.key === solo) : undefined;
    if (card && t) {
      card.style.setProperty('--tool', toolColor(t.key));
      const has: Record<string, boolean> = { band: !!t.band && t.band.p75[24]! >= SOLO_LEAST, fan: soloFans(p, t) };
      for (const li of card.querySelectorAll<HTMLElement>('[data-if]')) li.hidden = !has[li.dataset.if!];
    }
    if (named) named.textContent = solo ? `, ${TOOL_LABELS[solo]}` : '';
    if (all) all.hidden = solo === null;
    for (const b of picks) {
      b.setAttribute('aria-pressed', String(b.dataset.tool === solo));
      b.closest('tr')?.classList.toggle('on', b.dataset.tool === solo);
    }
    draw();
  };

  draw();
  let frame = 0;
  const stop = new AbortController();
  window.addEventListener('resize', () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(draw);
  }, { signal: stop.signal });
  const cleanup = (): void => { cancelAnimationFrame(frame); stop.abort(); };

  if (!hours || !segs) return cleanup;
  segs.hidden = false;
  for (const b of buttons) {
    b.addEventListener('click', () => {
      view = b.dataset.trailView as View;
      solo = null;
      show();
    });
  }
  // A row in "Spend by tool" puts its tool on the chart alone; the same row
  // again, or "Show all tools", puts them all back. The whole row takes the
  // click, and its button takes the keyboard.
  const before = view;
  const pick = (key: ToolKey | null) => {
    solo = key === solo ? null : key;
    view = solo ? 'tools' : before;
    show();
  };
  for (const b of picks) {
    b.disabled = false;
    b.closest('tr')?.addEventListener('click', () => pick(b.dataset.tool as ToolKey));
  }
  all?.addEventListener('click', () => {
    const from = picks.find((b) => b.dataset.tool === solo);
    pick(null);
    from?.focus({ preventScroll: true });
  });
  return cleanup;
}

onPage(main);
