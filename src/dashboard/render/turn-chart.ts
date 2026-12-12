import type { TurnChartPayload, TurnChartTurn } from '../client/payload-types.js';
import type { SessionPageVM, SessionTurn } from '../data/session-page.js';
import { TOKEN_KINDS } from '../data/token-kinds.js';
import { idleText } from '../ui/idle-text.js';
import { html, jsonForScriptTag, raw, type SafeHtml } from '../ui/html.js';
import { money } from '../ui/day-trail-svg.js';
import { TURN_KINDS, turnChartSvg } from '../ui/turn-chart-svg.js';

// The session page's turn chart: how its cost built up, turn by turn. The
// server draws it at desktop width so the page reads without script; the
// browser (client/turn-chart.ts) draws it again at its real width and adds
// the card, the keys and the taps. Its payload carries the start of each
// prompt for that card, so it reads the turns the session page built and
// nothing else, and it stays on this page.

/** The width the server draws at: the page's content column. */
export const CHART_W = 1120;
/** How much of a prompt the card shows. */
export const ASK_CHARS = 110;

const WHY: Record<NonNullable<SessionTurn['rebuild']>['cause'], string> = {
  idle_long: 'the 1-hour cache had lapsed',
  idle_short: 'the 5-minute cache had lapsed',
  trimmed: 'the context was compacted',
  other: 'no pause: a model or setting change',
};

export function turnChartPayload(page: SessionPageVM, callsHref: string): TurnChartPayload | null {
  const turns = page.turns;
  if (!turns || turns.length === 0) return null;
  const out: TurnChartTurn[] = turns.map((t) => ({
    n: t.n,
    clock: hhmm(new Date(t.startMs)),
    usd: t.usd,
    after: t.afterUsd,
    k: TOKEN_KINDS.map((k) => t.kinds[k]) as TurnChartTurn['k'],
    u: t.unsplitUsd,
    calls: t.calls,
    idle: t.idleMs !== null ? idleText(t.idleMs) : null,
    rebuild: t.rebuild
      ? { lapsed: t.lapsedGapMs !== null, why: WHY[t.rebuild.cause], tokens: t.rebuild.tokens, usd: t.rebuild.usd }
      : null,
    commits: t.commits,
    agentsUsd: round2(t.agents.reduce((a, r) => a + r.usd, 0)),
    ask: t.n === 0 || !t.prompt ? null : clip(t.prompt, ASK_CHARS),
  }));
  const totalUsd = out[out.length - 1]!.after;
  const numbered = out.filter((t) => t.n > 0).length;
  const top = out.reduce((a, t) => (t.usd > a.usd ? t : a), out[0]!);
  const lapsed = out.filter((t) => t.rebuild?.lapsed);
  const lapsedUsd = lapsed.reduce((a, t) => a + t.rebuild!.usd, 0);
  const label = `Each of ${numbered} ${numbered === 1 ? 'turn' : 'turns'} and what it cost, adding up to an estimated ${money(totalUsd, true)}.`
    + (top.usd > 0 ? ` The costliest was ${top.n === 0 ? 'the calls before the first prompt' : `turn ${top.n}`}, at ${money(top.usd, true)}.` : '')
    + (lapsed.length > 0 ? ` ${lapsed.length} ${lapsed.length === 1 ? 'turn' : 'turns'} after an idle gap rewrote the cache, for ${money(lapsedUsd, true)}.` : '');
  return {
    totalUsd,
    turns: out,
    runs: page.runs.map((r) => ({ from: r.from, to: r.to, label: r.count > 1 ? `${r.kind} ×${r.count}` : r.kind, calls: r.calls, usd: r.usd })),
    merges: page.merges.map((m) => ({ at: m.turn, number: m.number, title: m.title ?? '' })),
    callsHref,
    label,
  };
}

export function renderTurnChart(page: SessionPageVM, o: { callsHref: string; tableHref: string; filtered: boolean }): string {
  const p = turnChartPayload(page, o.callsHref);
  if (!p) return '';
  const swatches: SafeHtml[] = TURN_KINDS.flatMap((name, k) =>
    p.turns.some((t) => t.k[k]! > 0) ? [html`<li><i class="tc-sw" data-k="${String(k + 1)}" aria-hidden="true"></i>${name}</li>`] : []
  );
  if (p.turns.some((t) => t.u > 0)) swatches.push(html`<li><i class="tc-sw" data-k="other" aria-hidden="true"></i>not split by kind</li>`);
  const marks: SafeHtml[] = [];
  if (p.turns.some((t) => t.commits > 0)) marks.push(html`<li class="tc-wide"><i class="tc-dia" aria-hidden="true"></i>commit</li>`);
  if (p.runs.length > 0) marks.push(html`<li><i class="tc-sw tc-sw-run" aria-hidden="true"></i>subagent run</li>`);
  return html`<section class="card tc-card" aria-labelledby="tc-h">
  <div class="tc-head">
    <h2 class="label" id="tc-h">How the cost built up <span class="muted">· estimated${o.filtered ? ' · all of this session' : ''}</span></h2>
    <p class="tc-keys" id="tc-keys"><span class="tc-wide">Running total above, each turn's cost below, idle gaps folded.<span class="tc-js" hidden> <kbd>J</kbd> <kbd>K</kbd> step through turns.</span></span><span class="tc-narrow">Each turn's cost, idle gaps folded.<span class="tc-js" hidden> Tap a bar for its calls.</span></span></p>
  </div>
  <div class="tc-wrap">
    <div id="turn-chart" class="tc-chart">${raw(turnChartSvg(p, CHART_W))}</div>
    <div id="turn-chart-card" class="tc-tip" hidden></div>
  </div>
  <p id="turn-chart-live" class="sr-only" aria-live="polite"></p>
  <ul class="legend tc-legend">${swatches}${marks}<li><a href="${o.tableHref}">Show as a table</a></li></ul>
  <script type="application/json" id="turn-chart-data">${raw(jsonForScriptTag(p))}</script>
</section>`.value;
}

function hhmm(d: Date): string {
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function clip(s: string, max: number): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length <= max ? one : `${one.slice(0, max - 1).trimEnd()}…`;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
