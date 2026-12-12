import type { Gauge } from '../data/today-figures.js';
import { html, raw, type SafeHtml } from '../ui/html.js';
import { tipAttr, type ChartTip } from '../ui/chart-tip.js';
import { money } from '../ui/day-trail-svg.js';
import { near, nearRange } from '../ui/month-trail-svg.js';

// A gauge with a pace tick: the fill is what's used, the tick is where a
// steady pace through the window would be now, and a hatched stretch runs
// out to the forecast. Today's figures and the Limits page draw the same one.

const pct = (n: number) => `${Math.round(n)}%`;
const cap = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1) : s);

/** A gauge is a chart of one mark: the group says it in a sentence, the mark's tip says what each part means. */
export function gauge(g: Gauge, label: string, tip: ChartTip): SafeHtml {
  const style = [`--p:${g.pct}%`, g.pace !== null ? `--pace:${g.pace}%` : '', g.forecast !== null ? `--f:${Math.min(100, g.forecast)}%` : '']
    .filter(Boolean)
    .join(';');
  return html`<div class="gauge-chart" data-chart role="group" aria-label="${label}"><div class="gauge${g.forecast !== null && g.forecast > 100 ? ' hot' : ''}" style="${style}" aria-hidden="true"${raw(tipAttr(tip))}><i></i>${g.forecast !== null ? raw('<s></s>') : ''}${g.pace !== null ? raw('<u></u>') : ''}</div></div>`;
}

/** The gauge's sentence for a screen reader: how much is used, and where a steady pace would be. */
export function gaugeLabel(g: Gauge, of: string): string {
  return `${pct(g.pct)} of ${of} used${g.pace !== null ? `; a steady pace would be at ${pct(g.pace)}` : ''}`;
}

/** A plan limit's tip: the figure and the fill are what's used, the tick is a steady pace, then when it resets. */
export function limitTip(name: string, g: Gauge, when: string, opts: { asOf?: string | null; noReset?: string } = {}): ChartTip {
  const rows: NonNullable<ChartTip['rows']> = [[pct(g.pct), 'used: the figure, and the fill']];
  if (g.pace !== null) rows.push([pct(g.pace), 'where a steady pace would be now: the tick']);
  if (g.forecast !== null) rows.push([`≈ ${pct(g.forecast)}`, 'by the reset at this week’s pace: the hatching']);
  const note = [when ? cap(when) : opts.noReset, opts.asOf ? `As of ${opts.asOf}` : null].filter(Boolean).join('. ');
  return { h: name, rows, ...(note ? { note: `${note}.` } : {}) };
}

export type BudgetFigure = {
  usd: number;
  forecast: { usd: number; lowUsd: number; highUsd: number } | null;
  /** The day the next cycle starts, YYYY-MM-DD. */
  resetsOn: string;
  gauge: Gauge;
};

/** A budget's tip: spend against it, a steady pace through the cycle, the forecast, and when the cycle resets. */
export function budgetTip(name: string, spentUsd: number, b: BudgetFigure): ChartTip {
  const g = b.gauge;
  const rows: NonNullable<ChartTip['rows']> = [[money(spentUsd), `of ${money(b.usd)} spent (${pct(g.pct)}): the figure, and the fill`]];
  if (g.pace !== null) rows.push([pct(g.pace), 'of the cycle gone, where a steady pace would be: the tick']);
  if (b.forecast) rows.push([`≈ ${near(b.forecast.usd)}`, `by the cycle’s end, likely ${nearRange(b.forecast.lowUsd, b.forecast.highUsd)}: the hatching`]);
  const resets = resetDay(b.resetsOn);
  const over = g.forecast !== null && g.forecast > 100 ? 'On pace to pass the budget. ' : '';
  return { h: name, rows, note: `${resets ? `Resets ${resets}. ` : ''}${over}Estimated.` };
}

/** "resets at 13:42" today, "resets Mon 02:00" on another day; empty without a time. */
export function resets(iso: string | null, now: Date): string {
  const at = dayTime(iso, now);
  return at ? `resets ${at}` : '';
}

/** "at 13:42" today, "Mon 02:00" on another day; empty without a time. */
export function dayTime(iso: string | null, now: Date): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '';
  const time = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === now.toDateString() ? `at ${time}` : `${d.toLocaleDateString('en-GB', { weekday: 'short' })} ${time}`;
}

/** "Fri 1 Jan", for a YYYY-MM-DD local day; empty when it doesn't parse. */
export function resetDay(ymd: string): string {
  const day = new Date(`${ymd}T00:00:00`);
  return Number.isFinite(day.getTime()) ? day.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' }) : '';
}
