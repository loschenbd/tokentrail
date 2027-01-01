import type { DayTrail } from '../data/day-trail.js';
import type { TodayFigures } from '../data/today-figures.js';
import { html, jsonForScriptTag, raw, type SafeHtml } from '../ui/html.js';
import { clock, dayTrailSvg, money, type DayTrailPayload } from '../ui/day-trail-svg.js';
import { toolTrailSvg, toolsToday } from '../ui/tool-trail-svg.js';
import { gauge, gaugeLabel, limitTip, resets } from './gauge.js';
import { atHour, thin, toolAdds } from '../data/day-trail.js';
import { TOOL_KEYS, TOOL_LABELS, toolColor, toolIcon } from '../lib/tools.js';
import { near, nearRange } from '../ui/month-trail-svg.js';

// The top of Today: the day in a sentence, what each tool cost beside Claude's
// limits, and the trail that shows where it's heading.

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

const pct = (n: number) => `${Math.round(n)}%`;

function delta(now: number, then: number, suffix: string): SafeHtml {
  if (then <= 0) return now > 0 ? html`nothing ${suffix}` : html`nothing either way`;
  const d = Math.round(((now - then) / then) * 100);
  if (d === 0) return html`level with ${suffix}`;
  return html`<span class="${d > 0 ? 'up' : 'down'}">${d > 0 ? '+' : '−'}${Math.abs(d)}%</span> on ${suffix}`;
}

/** What each tool cost today, this week and this month, then Claude's plan limits beside it. */
export function renderFigures(t: DayTrail, f: TodayFigures, now: Date): SafeHtml {
  const limits = renderLimitsCard(f, now);
  return html`<div class="today-top${limits ? '' : ' alone'}">${renderToolTable(t, f, now)}${limits ?? ''}</div>`;
}

function renderToolTable(t: DayTrail, f: TodayFigures, now: Date): SafeHtml {
  const m = f.month;
  const today = new Map(t.tools.map((x) => [x.key, x]));
  const listed = TOOL_KEYS
    .map((key) => ({ key, usd: today.get(key)?.totalUsd ?? 0, week: f.tools.find((x) => x.key === key)?.weekUsd ?? 0, month: f.tools.find((x) => x.key === key)?.monthUsd ?? 0 }))
    .filter((x) => x.usd > 0 || x.week > 0 || x.month > 0)
    .sort((a, b) => b.usd - a.usd || b.month - a.month);
  const rows = listed.map((x) => {
    // A row opens its tool's own trail, when there's one to draw. The browser
    // turns the button on; without JavaScript it's just the name.
    const name = html`${raw(toolIcon(x.key, 18, 'table'))}<span>${TOOL_LABELS[x.key]}</span>`;
    const pick = listed.length > 1 && today.has(x.key);
    return html`<tr${raw(pick ? ` data-tool-row="${x.key}"` : '')}>
      <th scope="row">${pick ? html`<button type="button" class="tool-pick" data-tool="${x.key}" aria-pressed="false" title="Show ${TOOL_LABELS[x.key]} on its own in Today’s trail" disabled>${name}</button>` : html`<span class="tool-pick">${name}</span>`}</th>
      <td class="shr" aria-hidden="true">${x.usd > 0 && t.totalUsd > 0 ? html`<i style="width:${Math.max(1, Math.min(100, Math.round((x.usd / t.totalUsd) * 100)))}%;background:${toolColor(x.key)}"></i>` : ''}</td>
      <td class="now">${money(x.usd)}</td><td>${money(x.week)}</td><td>${money(x.month)}</td></tr>`;
  });
  // One tool alone is its own total.
  const total = listed.length === 1 ? '' : html`<tr class="tot"><th scope="row"><span class="tool-pick"><i class="all-key" aria-hidden="true"></i><span>All tools</span></span></th><td class="shr" aria-hidden="true"></td><td class="now">${money(t.totalUsd)}</td><td>${money(f.week.usd)}</td><td>${money(m.usd)}</td></tr>`;
  return html`<section class="card tool-spend" aria-labelledby="tools-h">
  <h2 id="tools-h" class="label">Spend by tool</h2>
  <table><thead><tr><th scope="col"><span class="sr-only">Tool</span></th><th class="shr" aria-hidden="true"></th><th scope="col">Today</th><th scope="col">This week</th><th scope="col">${m.label}</th></tr></thead>
  <tbody>${rows}${total}</tbody></table>
  <p class="tool-note">This week: ${delta(f.week.usd, f.week.lastWeekUsd, `last week by ${f.week.weekday}`)}.</p>
  <p class="tool-note">${monthNote(f, now)}</p>
</section>`;
}

/** The month against its budget, or against last month by the same day. */
function monthNote(f: TodayFigures, now: Date): SafeHtml {
  const m = f.month;
  if (m.budget) {
    const b = m.budget;
    const so = m.usd > b.usd
      ? html`<span class="up">${m.label} is ${money(m.usd - b.usd)} over its ${money(b.usd)} budget</span>`
      : html`${m.label} has used ${money(m.usd)} of its ${money(b.usd)} budget`;
    if (!b.forecast) return html`${so}. Not enough history yet to forecast.`;
    // Rounded as Spend rounds it, so the two pages name the same figure. Late
    // in the month both ends of the range can read the same: then it says nothing.
    const { usd, lowUsd, highUsd } = b.forecast;
    return html`${so}, heading for about ${near(usd)}${near(lowUsd) === near(highUsd) ? '' : `, likely ${nearRange(lowUsd, highUsd)}`}.`;
  }
  return m.lastMonth ? html`${m.label}: ${delta(m.usd, m.lastMonth.usd, `${m.lastMonth.label} by the ${ordinal(now.getDate())}`)}.` : html``;
}

/** Claude's plan limits, or null when none are read. */
function renderLimitsCard(f: TodayFigures, now: Date): SafeHtml | null {
  const rows: SafeHtml[] = [];
  if (f.weekly) {
    const g = f.weekly.gauge;
    const vs = g.pace === null ? null : Math.round(g.pace - g.pct);
    const pace = vs === null ? '' : vs > 0 ? `<span class="ok">${vs} points under pace</span>` : vs < 0 ? `<span class="up">${-vs} points over pace</span>` : 'on pace';
    const asOf = f.weekly.stale && f.weekly.fetchedAt ? new Date(f.weekly.fetchedAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : null;
    const as = asOf ? ` · as of ${asOf}` : '';
    const when = resets(f.weekly.resetsAt, now);
    rows.push(html`<div class="lim"><div class="lim-h"><span>This week</span><b>${pct(g.pct)} used</b></div>${gauge(g, gaugeLabel(g, 'the weekly limit'), limitTip('Weekly limit', g, when, { asOf }))}<p>${raw([pace, when].filter(Boolean).join(' · '))}${as}</p></div>`);
  }
  if (f.session) {
    const g = f.session.gauge;
    const when = resets(f.session.resetsAt, now);
    rows.push(html`<div class="lim"><div class="lim-h"><span>5-hour window</span><b>${pct(g.pct)} used</b></div>${gauge(g, gaugeLabel(g, 'the 5-hour window'), limitTip('5-hour window', g, when, { noReset: 'No window open' }))}<p>${when || 'no window open'}</p></div>`);
  }
  return rows.length === 0 ? null : html`<section class="card claude-limits" aria-labelledby="limits-h"><h2 id="limits-h" class="label">Claude limits</h2>${rows}</section>`;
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
    tools: t.tools.map((x) => ({ key: x.key, totalUsd: x.totalUsd, line: thin(x.line, t.nowH), band: x.band, projection: x.projection })),
  };
  // With two tools or more in the day, the chart opens split by tool.
  const split = toolsToday(payload);
  const byTool = split.length > 1;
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
    rows.push(html`<tr><td>${at === h ? clock(at) : `now, ${clock(at)}`}</td><td class="r">${money(v)}</td><td class="r">${t.band ? range(atHour(t.band.p25, at), atHour(t.band.p75, at)) : '—'}</td>${byTool ? split.map((x) => html`<td class="r">${money(lineAt(x.line, at))}</td>`) : ''}</tr>`);
  }

  return html`<section class="card trail-card" aria-labelledby="trail-h">
  <div class="trail-head">
    <h2 id="trail-h" class="label">Today's trail<span id="trail-tool"></span></h2>
    <button type="button" class="trail-all" hidden>Show all tools</button>
    <div class="segs" role="group" aria-label="Chart" hidden>
      ${byTool
        ? html`<button type="button" data-trail-view="trail" aria-pressed="false">Total</button><button type="button" data-trail-view="tools" aria-pressed="true">By tool</button>`
        : html`<button type="button" data-trail-view="trail" aria-pressed="true">Running total</button>`}<button type="button" data-trail-view="hours" aria-pressed="false">By hour</button>
    </div>
  </div>
  <div id="day-trail" class="day-trail" data-chart role="group" aria-label="Today’s trail"${raw(byTool ? ' hidden' : '')}>${raw(dayTrailSvg(payload, 780))}</div>
  ${t.tools.length > 0 ? html`<div id="tool-trail" class="day-trail" data-chart role="group" aria-label="Today’s trail by tool"${raw(byTool ? '' : ' hidden')}>${byTool ? raw(toolTrailSvg(payload, 780)) : ''}</div>` : ''}
  <div id="hour-view" hidden>${raw(byHour)}</div>
  <ul class="legend" data-for="trail"${raw(byTool ? ' hidden' : '')}>${legend}</ul>
  ${byTool ? html`<ul class="legend" data-for="tools">${
    projectionAdds(t) || split.some(toolAdds) ? html`<li><span class="lg-fan"></span>where each is likely to end today</li>` : ''
  }</ul>` : ''}
  ${t.tools.length > 0 ? html`<ul class="legend" data-for="solo" hidden><li data-if="band"><span class="lg-usual"></span>its usual ${t.weekday}</li><li data-if="fan"><span class="lg-fan"></span>where it's likely to end today</li></ul>` : ''}
  <details class="trail-table"><summary>Show as a table</summary>
    <table class="ledger"><thead><tr><th>Time</th><th class="r">Today</th><th class="r">A usual ${t.weekday}</th>${byTool ? split.map((x) => html`<th class="r">${TOOL_LABELS[x.key]}</th>`) : ''}</tr></thead><tbody>${rows}</tbody></table>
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
