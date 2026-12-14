import type { DayTrail } from '../data/day-trail.js';
import type { TodayFigures } from '../data/today-figures.js';
import { html, jsonForScriptTag, raw, type SafeHtml } from '../ui/html.js';
import { clock, dayTrailSvg, money, type DayTrailPayload } from '../ui/day-trail-svg.js';
import { budgetTip, gauge, limitTip, resets } from './gauge.js';
import { atHour } from '../data/day-trail.js';
import { near, nearRange } from '../ui/month-trail-svg.js';
import { FORECAST_MIN_DAYS, FORECAST_WEEKS } from '../data/spend.js';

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

/** The capture-stalled issue from the trail's health, as Today states it. */
export type Stall = { detail: string; fix?: string };

export function renderMasthead(t: DayTrail, now: Date, top: DeckTop | null = null, stall: Stall | null = null): SafeHtml {
  const when = now.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' });
  // A stalled capture first: without it, a quiet day and a broken read look the same.
  const note = stall
    ? html`<p class="stall-note" role="status">Capture has stalled, so today may be missing recent work. ${stall.detail}${stall.fix ? ` ${stall.fix}` : ''}</p>`
    : null;
  return html`<div class="mast">
  ${note}<p class="meta">${when}, ${clock(t.nowH)} <span class="est">estimated at list prices</span></p>
  <h1>${headline(t)}</h1>
  <p class="deck">${deck(t, top)}</p>
</div>`;
}

/** A projection worth drawing adds at least a dollar: a usual day may be done by now. */
export function projectionAdds(t: Pick<DayTrail, 'projection' | 'totalUsd'>): boolean {
  return t.projection !== null && t.projection.usd - t.totalUsd >= 1;
}

const pct = (n: number) => `${Math.round(n)}%`;

/** "December budget", or "This cycle’s budget" for one that doesn't start on the 1st. */
export function budgetName(label: string): string {
  return `${label === 'This cycle' ? 'This cycle’s' : label} budget`;
}

/** "31 Dec", from YYYY-MM-DD; `back` days earlier. */
function shortDay(ymd: string, back = 0): string {
  const d = new Date(Number(ymd.slice(0, 4)), Number(ymd.slice(5, 7)) - 1, Number(ymd.slice(8, 10)) - back);
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}

/** "heading for about $940 by 31 Dec, likely $790–1,100", rounded as Spend's forecast is. */
function heading(f: { usd: number; lowUsd: number; highUsd: number }, by: string): string {
  return `heading for about ${near(f.usd)} by ${by}, likely ${nearRange(f.lowUsd, f.highUsd)}`;
}

const NO_FORECAST = 'not enough history yet to forecast';
const FORECAST_HOW = `The forecast adds a usual day for each day left: the mean of the same kind of day, weekday or weekend, over the last ${FORECAST_WEEKS} weeks. The range is one standard deviation. It waits for ${FORECAST_MIN_DAYS} days of history.`;

function delta(now: number, then: number, suffix: string): SafeHtml {
  if (then <= 0) return now > 0 ? html`nothing ${suffix}` : html`nothing either way`;
  const d = Math.round(((now - then) / then) * 100);
  if (d === 0) return html`level with ${suffix}`;
  return html`<span class="${d > 0 ? 'up' : 'down'}">${d > 0 ? '+' : '−'}${Math.abs(d)}%</span> on ${suffix}`;
}

export function renderFigures(t: DayTrail, f: TodayFigures, now: Date): SafeHtml {
  const figs: SafeHtml[] = [];
  // What each figure counts, folded under the row: one entry per figure shown.
  const defs: Array<[string, string]> = [];
  const usual = t.usualByNow;
  figs.push(html`<div class="fig"><span class="k">Today</span><b class="num">${money(t.totalUsd)}</b><em>${
    usual ? `usual by now: ${range(usual.low, usual.high)}` : 'no usual day yet'
  }</em></div>`);
  defs.push(['Today', `Spend since midnight, estimated at list prices. “Usual by now” is the middle half of ${t.band ? `the last ${t.band.days}` : 'recent'} ${t.weekday}s at the same hour.`]);
  figs.push(html`<div class="fig"><span class="k">This week</span><b class="num">${money(f.week.usd)}</b><em>${delta(f.week.usd, f.week.lastWeekUsd, `last week by ${f.week.weekday}`)}</em></div>`);
  defs.push(['This week', 'Since Monday at midnight, against last week up to the same moment.']);

  if (f.weekly) {
    const g = f.weekly.gauge;
    const vs = g.pace === null ? null : Math.round(g.pace - g.pct);
    const pace = vs === null ? '' : vs > 0 ? `<span class="ok">${vs} points under pace</span>` : vs < 0 ? `<span class="up">${-vs} points over pace</span>` : 'on pace';
    const asOf = f.weekly.stale && f.weekly.fetchedAt ? new Date(f.weekly.fetchedAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : null;
    const as = asOf ? ` · as of ${asOf}` : '';
    const when = resets(f.weekly.resetsAt, now);
    figs.push(html`<div class="fig"><span class="k">Weekly limit</span><b class="num">${Math.round(g.pct)}<small>%</small></b>${gauge(g, `${pct(g.pct)} of the weekly limit used${g.pace !== null ? `; a steady pace would be at ${pct(g.pace)}` : ''}`, limitTip('Weekly limit', g, when, { asOf }))}<em>${raw([pace, when].filter(Boolean).join(' · '))}${as}</em></div>`);
    defs.push(['Weekly limit', 'How much of your plan’s weekly limit is used, as Claude reports it. The tick is where a steady pace through the week would be now.']);
  }
  if (f.session) {
    const g = f.session.gauge;
    const when = resets(f.session.resetsAt, now);
    figs.push(html`<div class="fig"><span class="k">5-hour window</span><b class="num">${Math.round(g.pct)}<small>%</small></b>${gauge(g, `${pct(g.pct)} of the 5-hour window used${g.pace !== null ? `; a steady pace would be at ${pct(g.pace)}` : ''}`, limitTip('5-hour window', g, when, { noReset: 'No window open' }))}<em>${when || 'no window open'}</em></div>`);
    defs.push(['5-hour window', 'How much of the current five-hour usage window is used, as Claude reports it. The tick is where a steady pace through the window would be now.']);
  }

  const m = f.month;
  if (m.budget) {
    const b = m.budget;
    figs.push(html`<div class="fig"><span class="k">${m.label}</span><b class="num">${money(m.usd)}<small> of ${money(b.usd)}</small></b>${gauge(b.gauge, `${pct(b.gauge.pct)} of the budget spent${b.gauge.pace !== null ? `; a steady pace would be at ${pct(b.gauge.pace)}` : ''}`, budgetTip(budgetName(m.label), m.usd, b))}<em>${
      b.forecast ? heading(b.forecast, shortDay(b.resetsOn, 1)) : NO_FORECAST
    }</em></div>`);
    defs.push([m.label, `Spend in this budget cycle, against the monthly budget set in Settings. The tick is how much of the cycle has gone, and the hatching is the forecast. ${FORECAST_HOW}`]);
  } else {
    // The forecast line is drawn when the figures carry one, or say why not.
    const fc = m.forecast === undefined ? null : html`<em>${m.forecast ? heading(m.forecast, shortDay(m.forecast.ends)) : NO_FORECAST}</em>`;
    figs.push(html`<div class="fig"><span class="k">${m.label}</span><b class="num">${money(m.usd)}</b><em>${
      m.lastMonth ? delta(m.usd, m.lastMonth.usd, `${m.lastMonth.label} by the ${ordinal(now.getDate())}`) : ''
    }</em>${fc}</div>`);
    defs.push([m.label, `This calendar month so far${m.lastMonth ? `, against ${m.lastMonth.label} up to the same day` : ''}. ${FORECAST_HOW}`]);
  }
  return html`<section class="figs" aria-label="Key figures">${figs}</section>
<details class="fig-defs"><summary>What these figures count</summary><dl>${defs.map(([k, v]) => html`<dt>${k}</dt><dd>${v}</dd>`)}</dl></details>`;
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
