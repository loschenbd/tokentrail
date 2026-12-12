import type { DayTrail } from '../data/day-trail.js';
import type { Gauge, TodayFigures } from '../data/today-figures.js';
import { html, jsonForScriptTag, raw, type SafeHtml } from '../ui/html.js';
import { tipAttr, type ChartTip } from '../ui/chart-tip.js';
import { clock, dayTrailSvg, money, type DayTrailPayload } from '../ui/day-trail-svg.js';
import { atHour } from '../data/day-trail.js';
import { near, nearRange } from '../ui/month-trail-svg.js';

// The top of Today: the day in a sentence, the figures that say whether it's
// normal, and the trail that shows where it's heading.

const WORDS = ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
const inWords = (n: number) => (n < WORDS.length ? WORDS[n]! : String(n));

/** "$37–$86", or one figure when both ends read the same. */
function range(low: number, high: number): string {
  const a = money(low);
  const b = money(high);
  return a === b ? a : `${a}–${b}`;
}

/** Today has already spent more than a usual same weekday does all day: past
 *  the top of the usual range (the 75th percentile) at midnight. */
export function pastUsualDay(t: Pick<DayTrail, 'band' | 'totalUsd'>): boolean {
  const allDay = t.band?.p75[24];
  return allDay !== undefined && t.totalUsd >= 1 && t.totalUsd > allDay;
}

/** "$184 so far today, on pace for about $310 by midnight." */
export function headline(t: DayTrail): string {
  if (t.totalUsd <= 0) return 'Nothing spent yet today.';
  const so = `${money(t.totalUsd)} so far today`;
  if (t.projection && projectionAdds(t)) return `${so}, on pace for about ${money(t.projection.usd)} by midnight.`;
  // A pace that adds nothing says nothing (a usual day is done by this hour),
  // but a day already past a whole usual one is worth saying.
  if (pastUsualDay(t)) return `${so}, already past a usual ${t.weekday}.`;
  return `${so}.`;
}

/** Where today's spend went most: a project, and its biggest feature when it has a name. */
export type DeckTop = { project: string; feature: string | null; share: number };

/** How today compares with a usual same weekday, where most of it went, and what merged. */
export function deck(t: DayTrail, top: DeckTop | null = null): string {
  const parts: string[] = [];
  const day = `a usual ${t.weekday}`;
  if (!t.usualByNow) {
    parts.push(`There aren't enough ${t.weekday}s in the ledger yet to say what's usual.`);
  } else if (t.band && pastUsualDay(t) && !projectionAdds(t)) {
    // The headline already says "past a usual Thursday": give the whole day.
    const p25 = t.band.p25[24]!;
    const p75 = t.band.p75[24]!;
    parts.push(p75 < 1 ? `${cap(day)} spends under $1 all day.` : `${cap(day)} comes to ${range(p25, p75)} all day.`);
  } else {
    const { low, high } = t.usualByNow;
    const usual = range(low, high);
    if (high < 1) {
      parts.push(t.totalUsd >= 1
        ? `That's above ${day}, which has spent under $1 by this hour.`
        : `${cap(day)} has spent under $1 by this hour too.`);
    } else if (t.totalUsd > high) parts.push(`That's above ${day}, which has reached ${usual} by now.`);
    else if (t.totalUsd < low) parts.push(`That's below ${day}, which has reached ${usual} by now.`);
    else parts.push(`That's in line with ${day}, which has reached ${usual} by now.`);
  }
  const n = t.merges.length;
  const merged = n > 0 ? `${inWords(n)} PR${n === 1 ? '' : 's'} merged` : '';
  if (top && top.share >= 0.2) {
    const where = top.feature ? `${top.feature} in ${top.project}` : top.project;
    const lead = top.share >= 0.5 ? 'Most of it went to' : 'The largest share went to';
    parts.push(`${lead} ${where}${merged ? `, and ${merged}` : ''}.`);
  } else if (merged) {
    parts.push(`${cap(merged)} today.`);
  }
  return parts.join(' ');
}

export function renderMasthead(t: DayTrail, now: Date, top: DeckTop | null = null): SafeHtml {
  const when = now.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' });
  return html`<div class="mast">
  <p class="meta">${when}, ${clock(t.nowH)} <span class="est">estimated at list prices</span></p>
  <h1>${headline(t)}</h1>
  <p class="deck">${deck(t, top)}</p>
</div>`;
}

/** A projection worth drawing adds at least a dollar: a usual day may be done by now. */
export function projectionAdds(t: Pick<DayTrail, 'projection' | 'totalUsd'>): boolean {
  return t.projection !== null && t.projection.usd - t.totalUsd >= 1;
}

/** A gauge is a chart of one mark: the group says it in a sentence, the mark's tip says what each part means. */
function gauge(g: Gauge, label: string, tip: ChartTip): SafeHtml {
  const style = [`--p:${g.pct}%`, g.pace !== null ? `--pace:${g.pace}%` : '', g.forecast !== null ? `--f:${Math.min(100, g.forecast)}%` : '']
    .filter(Boolean)
    .join(';');
  return html`<div class="gauge-chart" data-chart role="group" aria-label="${label}"><div class="gauge${g.forecast !== null && g.forecast > 100 ? ' hot' : ''}" style="${style}" aria-hidden="true"${raw(tipAttr(tip))}><i></i>${g.forecast !== null ? raw('<s></s>') : ''}${g.pace !== null ? raw('<u></u>') : ''}</div></div>`;
}

const pct = (n: number) => `${Math.round(n)}%`;

/** A plan limit's tip: the figure and the fill are what's used, the tick is a steady pace, then when it resets. */
function limitTip(name: string, g: Gauge, when: string, opts: { asOf?: string | null; noReset?: string } = {}): ChartTip {
  const rows: NonNullable<ChartTip['rows']> = [[pct(g.pct), 'used: the figure, and the fill']];
  if (g.pace !== null) rows.push([pct(g.pace), 'where a steady pace would be now: the tick']);
  const note = [when ? cap(when) : opts.noReset, opts.asOf ? `As of ${opts.asOf}` : null].filter(Boolean).join('. ');
  return { h: name, rows, ...(note ? { note: `${note}.` } : {}) };
}

/** The budget's tip: spend against it, a steady pace through the cycle, the forecast, and when the cycle resets. */
function budgetTip(m: TodayFigures['month'], b: NonNullable<TodayFigures['month']['budget']>): ChartTip {
  const g = b.gauge;
  const rows: NonNullable<ChartTip['rows']> = [[money(m.usd), `of ${money(b.usd)} spent (${pct(g.pct)}): the figure, and the fill`]];
  if (g.pace !== null) rows.push([pct(g.pace), 'of the cycle gone, where a steady pace would be: the tick']);
  if (b.forecast) rows.push([`≈ ${near(b.forecast.usd)}`, `by the cycle’s end, likely ${nearRange(b.forecast.lowUsd, b.forecast.highUsd)}: the hatching`]);
  const day = new Date(`${b.resetsOn}T00:00:00`);
  const resets = Number.isFinite(day.getTime()) ? `Resets ${day.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })}. ` : '';
  const over = g.forecast !== null && g.forecast > 100 ? 'On pace to pass the budget. ' : '';
  return { h: `${m.label === 'This cycle' ? 'This cycle’s' : m.label} budget`, rows, note: `${resets}${over}Estimated.` };
}

function delta(now: number, then: number, suffix: string): SafeHtml {
  if (then <= 0) return now > 0 ? html`nothing ${suffix}` : html`nothing either way`;
  const d = Math.round(((now - then) / then) * 100);
  if (d === 0) return html`level with ${suffix}`;
  return html`<span class="${d > 0 ? 'up' : 'down'}">${d > 0 ? '+' : '−'}${Math.abs(d)}%</span> on ${suffix}`;
}

function resets(iso: string | null, now: Date): string {
  if (!iso) return '';
  const d = new Date(iso);
  const time = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  const sameDay = d.toDateString() === now.toDateString();
  return sameDay ? `resets at ${time}` : `resets ${d.toLocaleDateString('en-GB', { weekday: 'short' })} ${time}`;
}

export function renderFigures(t: DayTrail, f: TodayFigures, now: Date): SafeHtml {
  const figs: SafeHtml[] = [];
  const usual = t.usualByNow;
  figs.push(html`<div class="fig"><span class="k">Today</span><b class="num">${money(t.totalUsd)}</b><em>${
    usual ? `usual by now: ${range(usual.low, usual.high)}` : 'no usual day yet'
  }</em></div>`);
  figs.push(html`<div class="fig"><span class="k">This week</span><b class="num">${money(f.week.usd)}</b><em>${delta(f.week.usd, f.week.lastWeekUsd, `last week by ${f.week.weekday}`)}</em></div>`);

  if (f.weekly) {
    const g = f.weekly.gauge;
    const vs = g.pace === null ? null : Math.round(g.pace - g.pct);
    const pace = vs === null ? '' : vs > 0 ? `<span class="ok">${vs} points under pace</span>` : vs < 0 ? `<span class="up">${-vs} points over pace</span>` : 'on pace';
    const asOf = f.weekly.stale && f.weekly.fetchedAt ? new Date(f.weekly.fetchedAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : null;
    const as = asOf ? ` · as of ${asOf}` : '';
    const when = resets(f.weekly.resetsAt, now);
    figs.push(html`<div class="fig"><span class="k">Weekly limit</span><b class="num">${Math.round(g.pct)}<small>%</small></b>${gauge(g, `${pct(g.pct)} of the weekly limit used${g.pace !== null ? `; a steady pace would be at ${pct(g.pace)}` : ''}`, limitTip('Weekly limit', g, when, { asOf }))}<em>${raw([pace, when].filter(Boolean).join(' · '))}${as}</em></div>`);
  }
  if (f.session) {
    const g = f.session.gauge;
    const when = resets(f.session.resetsAt, now);
    figs.push(html`<div class="fig"><span class="k">5-hour window</span><b class="num">${Math.round(g.pct)}<small>%</small></b>${gauge(g, `${pct(g.pct)} of the 5-hour window used${g.pace !== null ? `; a steady pace would be at ${pct(g.pace)}` : ''}`, limitTip('5-hour window', g, when, { noReset: 'No window open' }))}<em>${when || 'no window open'}</em></div>`);
  }

  const m = f.month;
  if (m.budget) {
    const b = m.budget;
    figs.push(html`<div class="fig"><span class="k">${m.label}</span><b class="num">${money(m.usd)}<small> of ${money(b.usd)}</small></b>${gauge(b.gauge, `${pct(b.gauge.pct)} of the budget spent${b.gauge.pace !== null ? `; a steady pace would be at ${pct(b.gauge.pace)}` : ''}`, budgetTip(m, b))}<em>${
      b.forecast ? `heading for about ${near(b.forecast.usd)}, likely ${nearRange(b.forecast.lowUsd, b.forecast.highUsd)}` : 'not enough history yet to forecast'
    }</em></div>`);
  } else {
    figs.push(html`<div class="fig"><span class="k">${m.label}</span><b class="num">${money(m.usd)}</b><em>${
      m.lastMonth ? delta(m.usd, m.lastMonth.usd, `${m.lastMonth.label} by the ${ordinal(now.getDate())}`) : ''
    }</em></div>`);
  }
  return html`<section class="figs" aria-label="Key figures">${figs}</section>`;
}

/** The sentence a screen reader hears for the chart. */
export function trailLabel(t: DayTrail): string {
  const parts = [`Running total of today's estimated spend: ${money(t.totalUsd)} at ${clock(t.nowH)}`];
  if (t.usualByNow) {
    const { low, high } = t.usualByNow;
    const rel = t.totalUsd > high ? 'above' : t.totalUsd < low ? 'below' : 'within';
    parts.push(`${rel} the usual ${t.weekday} band of ${money(low)} to ${money(high)} at this hour`);
  }
  if (t.projection && projectionAdds(t)) parts.push(`heading for about ${money(t.projection.usd)} by midnight`);
  return `${parts.join(', ')}.`;
}

export function renderTrailCard(t: DayTrail, byHour: string): SafeHtml {
  const payload: DayTrailPayload = {
    nowH: t.nowH, totalUsd: t.totalUsd, line: t.line, band: t.band, projection: t.projection,
    merges: t.merges, rebuilds: t.rebuilds, label: trailLabel(t),
  };
  const legend: SafeHtml[] = [html`<li><span class="lg-line"></span>today</li>`];
  if (t.band && t.band.p75[24]! >= 1) legend.push(html`<li><span class="lg-band"></span>a usual ${t.weekday} (middle half of the last ${t.band.days})</li>`);
  if (projectionAdds(t)) legend.push(html`<li><span class="lg-proj"></span>if the rest of today goes the usual way</li>`);
  if (t.merges.length) legend.push(html`<li><span class="lg-pr" aria-hidden="true">◆</span>PR merged</li>`);
  if (t.rebuilds.length) legend.push(html`<li><span class="lg-rb"></span>cache rebuilt (its cost)</li>`);

  // The table: the running total at each hour so far, beside the usual range.
  const rows: SafeHtml[] = [];
  for (let h = 1; h <= Math.min(24, Math.ceil(t.nowH)); h++) {
    const at = h > t.nowH ? t.nowH : h;
    const v = lineAt(t.line, at);
    if (v <= 0 && (!t.band || t.band.p75[h]! <= 0)) continue;
    rows.push(html`<tr><td>${at === h ? clock(at) : `now, ${clock(at)}`}</td><td class="r">${money(v)}</td><td class="r">${t.band ? range(atHour(t.band.p25, at), atHour(t.band.p75, at)) : '—'}</td></tr>`);
  }

  return html`<section class="card trail-card" aria-labelledby="trail-h">
  <div class="trail-head">
    <h2 id="trail-h" class="label">Today's trail</h2>
    <div class="segs" role="group" aria-label="Chart" hidden>
      <button type="button" data-trail-view="trail" aria-pressed="true">Running total</button><button type="button" data-trail-view="hours" aria-pressed="false">By hour</button>
    </div>
  </div>
  <div id="day-trail" class="day-trail" data-chart role="group" aria-label="Today’s trail">${raw(dayTrailSvg(payload, 780))}</div>
  <div id="hour-view" hidden>${raw(byHour)}</div>
  <ul class="legend">${legend}</ul>
  <details class="trail-table"><summary>Show as a table</summary>
    <table class="ledger"><thead><tr><th>Time</th><th class="r">Today</th><th class="r">A usual ${t.weekday}</th></tr></thead><tbody>${rows}</tbody></table>
  </details>
  <script type="application/json" id="day-trail-data">${raw(jsonForScriptTag(payload))}</script>
</section>`;
}

function lineAt(line: Array<[number, number]>, h: number): number {
  let v = 0;
  for (const [x, y] of line) {
    if (x > h + 1e-9) break;
    v = y;
  }
  return v;
}

function ordinal(n: number): string {
  const s = n % 100 >= 11 && n % 100 <= 13 ? 'th' : (['th', 'st', 'nd', 'rd'][n % 10] ?? 'th');
  return `${n}${s}`;
}

function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
