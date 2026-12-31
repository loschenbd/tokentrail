import { COST_PER_PR_CAVEAT, type CostPerPr } from '../data/pr-receipts.js';
import {
  CALENDAR_LEVELS,
  FORECAST_WEEKS,
  WINDOW_PRESETS,
  type CalendarDay,
  type CalendarVM,
  type CalendarWeek,
  type MonthTrailVM,
  type SpendHeadVM,
  type SpendWindow,
} from '../data/spend.js';
import { SPEND_TABS, type SpendTab } from '../data/spend-breakdown.js';
import type { PrStripVM, StripPr, StripRow } from '../data/spend-prs.js';
import type { SourceScope } from '../data/scoped-rollup.js';
import { tipAttr, type ChartTip } from '../ui/chart-tip.js';
import { money } from '../ui/day-trail-svg.js';
import { html, raw, type SafeHtml } from '../ui/html.js';
import { monthTrailSvg, near, nearRange } from '../ui/month-trail-svg.js';
import { STRIP_WIDTHS, axisShown, labelAnchor, labelSpan, placeRow, textPx, type Anchor, type StripFit } from '../ui/pr-strip-layout.js';
import { DELTA_FLOOR_USD } from './entity.js';
import { prReceiptHref } from './receipt.js';

export { near };

// Spend: a sentence for the window and where the month is heading, the
// filter row, the month as a calendar ledger beside its running total, and
// what each PR merged in the window cost.

const SOURCE_NAMES: Record<SourceScope, string> = { all: 'All', claude: 'Claude Code', copilot: 'Copilot', codex: 'Codex', cursor: 'Cursor' };
const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

/** A Spend address: its window, its source, and the calendar's month when it isn't the current one. */
export function spendHref(o: { window: SpendWindow; scope?: SourceScope; month?: string | null; by?: SpendTab | null }): string {
  const w = o.window;
  const q = new URLSearchParams(w.kind === 'range' ? { from: w.from, to: w.to } : { days: w.kind === 'month' ? 'month' : String(w.days) });
  if (o.scope && o.scope !== 'all') q.set('source', o.scope);
  if (o.month) q.set('month', o.month);
  // The breakdown's first tab is the default, so its address leaves it out.
  if (o.by && o.by !== SPEND_TABS[0]) q.set('by', o.by);
  return `/spend?${q.toString()}`;
}

function monthName(month: string, withYear = false): string {
  return new Date(`${month}-01T12:00:00Z`).toLocaleDateString('en-GB', { month: 'long', ...(withYear ? { year: 'numeric' } : {}), timeZone: 'UTC' });
}

/**
 * "1–11 December", "12 November – 11 December", "12 December 2025 – 11
 * December 2026". Given `thisYear`, a range in another year names it:
 * "1–30 September 2025".
 */
export function rangeLabel(from: string, to: string, thisYear?: string): string {
  const day = (d: string) => Number(d.slice(8));
  const past = thisYear !== undefined && to.slice(0, 4) !== thisYear;
  if (from === to) return `${day(to)} ${monthName(to.slice(0, 7), past)}`;
  if (from.slice(0, 7) === to.slice(0, 7)) return `${day(from)}–${day(to)} ${monthName(to.slice(0, 7), past)}`;
  const withYear = from.slice(0, 4) !== to.slice(0, 4);
  return `${day(from)} ${monthName(from.slice(0, 7), withYear)} – ${day(to)} ${monthName(to.slice(0, 7), withYear || past)}`;
}

/** A custom range in a segment's room: "12 Nov – 3 Dec", "1–30 Sept", "3 Dec"; years only for another year than `thisYear`. */
export function shortRange(from: string, to: string, thisYear: string): string {
  const fmt = (d: string, o: Intl.DateTimeFormatOptions) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { ...o, timeZone: 'UTC' });
  const crossYear = from.slice(0, 4) !== to.slice(0, 4);
  const year = (show: boolean): Intl.DateTimeFormatOptions => (show ? { year: 'numeric' } : {});
  const end = fmt(to, { day: 'numeric', month: 'short', ...year(crossYear || to.slice(0, 4) !== thisYear) });
  if (from === to) return end;
  if (from.slice(0, 7) === to.slice(0, 7)) return `${Number(from.slice(8))}–${end}`;
  return `${fmt(from, { day: 'numeric', month: 'short', ...year(crossYear) })} – ${end}`;
}

/** A custom range in a sentence: "on 3 December", "from 1 to 30 September 2025", "from 12 November to today". */
export function rangeWords(from: string, to: string, today: string): string {
  const year = today.slice(0, 4);
  const crossYear = from.slice(0, 4) !== to.slice(0, 4);
  const end = to === today ? 'today' : `${Number(to.slice(8))} ${monthName(to.slice(0, 7), crossYear || to.slice(0, 4) !== year)}`;
  if (from === to) return to === today ? 'today' : `on ${end}`;
  if (to !== today && from.slice(0, 7) === to.slice(0, 7)) return `from ${Number(from.slice(8))} to ${end}`;
  return `from ${Number(from.slice(8))} ${monthName(from.slice(0, 7), crossYear)} to ${end}`;
}

function pct(share: number): string {
  const p = Math.round(share * 100);
  return p === 0 && share > 0 ? 'under 1%' : `${p}%`;
}

function budgetClause(spent: number, forecast: number, budget: number): string {
  const b = money(budget);
  if (spent >= budget) return `, already past the ${b} budget`;
  if (forecast > budget) return `, over the ${b} budget`;
  if (forecast > budget * 0.9) return `, just inside the ${b} budget`;
  return `, inside the ${b} budget`;
}

function headline(vm: SpendHeadVM): string {
  const m = vm.month;
  const name = monthName(m.month);
  const first =
    vm.window.kind === 'month'
      ? `${money(vm.totalUsd)} in ${name} so far.`
      : vm.window.kind === 'range'
      ? `${money(vm.totalUsd)} ${rangeWords(vm.from, vm.to, vm.today)}.`
      : vm.window.days === 1
        ? `${money(vm.totalUsd)} today.`
        : `${money(vm.totalUsd)} in the last ${vm.window.days} days.`;
  // The budget is measured on its own count, hidden projects included, as
  // Today and the menu bar show it. The page's own figures leave them out, so
  // where hidden projects change a figure the sentence gives both.
  const counted = m.budgetCount ?? { spentUsd: m.spentUsd, forecastUsd: m.forecast?.usd ?? null };
  if (m.forecast) {
    const ends = `${first} At your usual pace ${vm.window.kind === 'month' ? 'the month' : name} ends near ${near(m.forecast.usd)}`;
    if (!m.budgetUsd) return `${ends}.`;
    if (counted.forecastUsd === null) return `${ends}. ${usedSentence(name, counted.spentUsd, m.budgetUsd, money(counted.spentUsd) !== money(m.spentUsd))}`;
    const clause = budgetClause(counted.spentUsd, counted.forecastUsd, m.budgetUsd);
    if (near(counted.forecastUsd) === near(m.forecast.usd)) return `${ends}${clause}.`;
    return `${ends}, or ${near(counted.forecastUsd)} counting hidden projects${clause}.`;
  }
  if (m.budgetUsd) return `${first} ${usedSentence(name, counted.spentUsd, m.budgetUsd, money(counted.spentUsd) !== money(m.spentUsd))}`;
  return first;
}

function usedSentence(name: string, spent: number, budget: number, hiddenCounted: boolean): string {
  return `${name} has used ${pct(spent / budget)} of the ${money(budget)} budget${hiddenCounted ? ', counting hidden projects' : ''}.`;
}

/**
 * The window's merges, and what they cost when the cost per PR counts any:
 * "9 PRs merged, at a median of $34 each." Only PRs merged long enough ago
 * with no revert seen count, so a window of new PRs says none count yet.
 */
export function mergedSentence(merged: number, c: CostPerPr | null | undefined): string {
  if (merged === 0) return 'No PRs merged.';
  const n = `${merged.toLocaleString('en-US')} PR${merged === 1 ? '' : 's'} merged`;
  if (!c) return `${n}.`;
  if (c.prsCounted === 0 || c.medianUsd === null) return `${n}, none ${c.prsSettling > 0 ? 'yet ' : ''}counted in the cost per PR.`;
  const usd = dollars(c.medianUsd);
  if (c.prsCounted === merged) return merged === 1 ? `${n}, at ${usd}.` : `${n}, at a median of ${usd} each.`;
  return c.prsCounted === 1
    ? `${n}; the one that counts toward the cost per PR took ${usd}.`
    : `${n}; the ${c.prsCounted} that count toward the cost per PR took a median of ${usd} each.`;
}

function deck(vm: SpendHeadVM, projectDays: number, perPr?: CostPerPr | null): SafeHtml {
  const parts: SafeHtml[] = [];
  if (vm.top) {
    const who = html`<a href="${`/project/${encodeURIComponent(vm.top.key)}?days=${projectDays}`}">${vm.top.name}</a>`;
    const s = vm.top.share;
    parts.push(s >= 0.995 ? html`${who} took all of it.` : s > 0.5 ? html`${who} took more than half.` : html`${who} took the most, ${pct(s)}.`);
  }
  parts.push(html`${mergedSentence(vm.merged, perPr)}`);
  const f = vm.month.forecast;
  if (f) {
    const from = f.historyDays >= FORECAST_WEEKS * 7 ? `the last ${FORECAST_WEEKS} weeks` : `the ${f.historyDays} days so far`;
    parts.push(html`The forecast counts weekdays and weekends apart, from ${from}: likely ${near(f.lowUsd)} to ${near(f.highUsd)}.`);
  } else {
    parts.push(html`Too little history yet to forecast the month.`);
  }
  return html`${parts.map((p, i) => html`${i > 0 ? ' ' : ''}${p}`)}`;
}

/** The masthead. `projectDays` reaches back to the window's start, for the project link; `perPr` the window's cost per PR. */
export function renderSpendHead(vm: SpendHeadVM, projectDays: number, perPr?: CostPerPr | null): SafeHtml {
  const scope = vm.scope === 'all' ? null : html` · ${SOURCE_NAMES[vm.scope]}`;
  return html`<div class="mast spend-mast">
  <p class="meta">${rangeLabel(vm.from, vm.to, vm.today.slice(0, 4))}${scope} <span class="est">${vm.scope === 'codex' ? 'API-equivalent estimate' : 'estimated'}</span></p>
  <h1>${headline(vm)}</h1>
  <p class="deck">${deck(vm, projectDays, perPr)}</p>
</div>`;
}

// --- The filter row --------------------------------------------------------------

function segment(label: string, id: string, items: Array<{ text: string; href: string; on: boolean }>, extra?: SafeHtml, cls?: string): SafeHtml {
  return html`<div class="${`seg-group${cls ? ` ${cls}` : ''}`}" role="group" aria-labelledby="${id}"><span class="seg-label" id="${id}">${label}</span><span class="seg">${items.map(
    (i) => html`<a href="${i.href}"${raw(i.on ? ' aria-current="true"' : '')}>${i.text}</a>`
  )}${extra ?? null}</span></div>`;
}

function windowText(w: Exclude<SpendWindow, { kind: 'range' }>): string {
  return w.kind === 'month' ? 'This month' : w.days === 1 ? '1 day' : `${w.days} days`;
}

/** The custom range form's id: the Custom… button opens it as a popover. */
export const RANGE_FORM_ID = 'spend-range';

/** "15 October", or "15 October 2025" in another year. */
function dayWords(ymd: string, thisYear: string): string {
  return `${Number(ymd.slice(8))} ${monthName(ymd.slice(0, 7), ymd.slice(0, 4) !== thisYear)}`;
}

/**
 * Custom…: two days in a popover (no script: the button's popovertarget
 * opens it, and Escape or a click outside closes it). It starts on the
 * window shown, and keeps the source and the breakdown's tab; the calendar
 * goes to the range's last month, so the month isn't kept.
 */
function rangeForm(o: FilterOptions): SafeHtml {
  const thisYear = o.today.slice(0, 4);
  const keep = [
    o.scope !== 'all' ? html`<input type="hidden" name="source" value="${o.scope}">` : null,
    o.by && o.by !== SPEND_TABS[0] ? html`<input type="hidden" name="by" value="${o.by}">` : null,
  ];
  const start = o.firstDate ? html` The ledger starts on ${dayWords(o.firstDate, thisYear)}.` : null;
  return html`<div class="range-pop" id="${RANGE_FORM_ID}" popover role="dialog" aria-labelledby="spend-range-h">
  <form method="get" action="/spend">
    <p class="range-h" id="spend-range-h">Custom range</p>
    <div class="range-fields">
      <label class="range-field"><span>From</span><input type="date" name="from" value="${o.from}" max="${o.today}" required autofocus></label>
      <label class="range-field"><span>To</span><input type="date" name="to" value="${o.to}" max="${o.today}" required></label>
    </div>${keep}
    <p class="range-note">Fixed dates: a link to them shows the same days tomorrow. Up to two years at a time.${start}</p>
    <div class="range-actions"><button type="button" class="range-cancel" popovertarget="${RANGE_FORM_ID}" popovertargetaction="hide">Cancel</button><button type="submit" class="range-go">Show these days</button></div>
  </form>
</div>`;
}

type FilterOptions = {
  window: SpendWindow;
  scope: SourceScope;
  scopes: readonly SourceScope[];
  month?: string | null;
  by?: SpendTab | null;
  /** The window's first and last day, for the custom range to start on. */
  from: string;
  to: string;
  today: string;
  /** The ledger's first day, named under the range's days. */
  firstDate: string | null;
};

/**
 * Window and source, as one row of links above what they change. A window
 * the row doesn't offer (an old ?days=14 link) shows as its own, selected.
 * Custom… opens a form for any two days; while a custom range is shown, the
 * button names it and is the one selected.
 */
export function renderSpendFilters(o: FilterOptions): SafeHtml {
  const w = o.window;
  const windows: Array<Exclude<SpendWindow, { kind: 'range' }>> = [{ kind: 'days', days: 7 }, { kind: 'days', days: 30 }, { kind: 'month' }, { kind: 'days', days: 90 }, { kind: 'days', days: 365 }];
  if (w.kind === 'days' && !(WINDOW_PRESETS as readonly number[]).includes(w.days)) windows.push(w);
  const same = (a: SpendWindow) => (a.kind === 'month' ? w.kind === 'month' : a.kind === 'days' && w.kind === 'days' && w.days === a.days);
  const custom = html`<button type="button" class="seg-custom" popovertarget="${RANGE_FORM_ID}"${raw(w.kind === 'range' ? ' aria-current="true"' : '')}>${
    w.kind === 'range' ? html`<span class="sr-only">Custom range, </span>${shortRange(w.from, w.to, o.today.slice(0, 4))}` : 'Custom…'
  }</button>`;
  const window = segment(
    'Window',
    'spend-window',
    windows.map((x) => ({ text: windowText(x), href: spendHref({ window: x, scope: o.scope, month: o.month, by: o.by }), on: same(x) })),
    custom,
    'seg-window'
  );
  const source =
    o.scopes.length > 1
      ? segment('Source', 'spend-source', o.scopes.map((s) => ({ text: SOURCE_NAMES[s], href: spendHref({ window: w, scope: s, month: o.month, by: o.by }), on: s === o.scope })))
      : null;
  return html`<div class="spend-filters">${window}${source}</div>${rangeForm(o)}`;
}

// --- The calendar ledger ---------------------------------------------------------

/** One diamond, with the count beside it past one: it fits a phone's narrow day at a legible size. */
function marks(n: number): string {
  return n === 1 ? '◆' : `◆${n}`;
}

/** Whole dollars, as a ledger at a glance reads: "<$1" for a few cents, never "$0". */
export function dollars(usd: number): string {
  return usd > 0 && usd < 0.5 ? '<$1' : `$${Math.round(usd).toLocaleString('en-US')}`;
}

/** A day's dollars, with a shorter form for narrow screens once it reaches four figures. */
function amount(usd: number): SafeHtml {
  if (usd < 1000) return html`<b>${dollars(usd)}</b>`;
  // From $10k the full figure fits a cell at no width, and even "$24.1k"
  // spills on the narrowest phones: whole thousands everywhere, the exact
  // figure kept for a screen reader and in the day's tip.
  if (usd >= 10_000) {
    const k = `$${Math.round(usd / 1000).toLocaleString('en-US')}k`;
    return html`<b class="cal-big"><span class="cal-full">${dollars(usd)}</span><span class="cal-short" aria-hidden="true">${k}</span></b>`;
  }
  const short = `$${(Math.round(usd / 100) / 10).toLocaleString('en-US')}k`;
  return html`<b><span class="cal-full">${dollars(usd)}</span><span class="cal-short" aria-hidden="true">${short}</span></b>`;
}

type DayLinks = { scope: SourceScope; thisYear: string; by?: SpendTab | null };

/** A day's tip: its date, what it cost, what merged, and Spend for that one day. */
function dayTip(d: CalendarDay, o: DayLinks): ChartTip {
  const date = new Date(`${d.date}T12:00:00Z`);
  const weekday = WEEKDAYS[(date.getUTCDay() + 6) % 7]!;
  const rows: Array<[string, string]> = [[money(d.usd ?? 0), d.today ? 'so far today' : 'spent']];
  if (d.merged > 0) rows.push([d.merged.toLocaleString('en-US'), d.merged === 1 ? 'PR merged' : 'PRs merged']);
  return {
    h: `${weekday} ${d.day} ${monthName(d.date.slice(0, 7), d.date.slice(0, 4) !== o.thisYear)}${d.today ? ', today' : ''}`,
    rows,
    href: spendHref({ window: { kind: 'range', from: d.date, to: d.date }, scope: o.scope, by: o.by }),
    go: 'Open the day',
  };
}

function dayCell(d: CalendarDay | null, o: DayLinks): SafeHtml {
  if (!d) return html`<td role="cell" class="cal-out"></td>`;
  const merged = d.merged > 0 ? html`<span class="cal-m" aria-hidden="true">${marks(d.merged)}</span>` : null;
  const said = [d.merged > 0 ? `${d.merged} PR${d.merged === 1 ? '' : 's'} merged` : '', d.today ? 'today' : ''].filter(Boolean).join(', ');
  const sr = said ? html`<span class="sr-only">, ${said}</span>` : null;
  const today = raw(d.today ? ' aria-current="date"' : '');
  if (d.usd === null) return html`<td role="cell" class="cal-day cal-ahead"${today}><span class="cal-n">${d.day}</span>${merged}${sr}</td>`;
  const spent = d.usd > 0 ? amount(d.usd) : html`<b><span aria-hidden="true">—</span><span class="sr-only">nothing spent</span></b>`;
  // The calendar is a chart: each day so far says itself when pointed at, and opens that day.
  const tip = dayTip(d, o);
  return html`<td role="cell" class="cal-day" data-level="${d.level}"${today}${raw(tipAttr(tip))} data-href="${tip.href}"><span class="cal-n">${d.day}</span>${merged}${spent}${sr}</td>`;
}

function weekCell(w: CalendarWeek): SafeHtml {
  if (!w.started) return html`<td role="cell" class="cal-wk cal-wk-ahead"></td>`;
  const merged = w.merged > 0 ? html`<span><span aria-hidden="true">◆</span> ${w.merged} merged</span>` : null;
  let soFar: SafeHtml | null = null;
  if (w.soFar) {
    const by = `by ${WEEKDAYS[w.soFar.throughWeekday]!.slice(0, 3)}`;
    const last = w.soFar.lastWeekUsd;
    if (last < DELTA_FLOOR_USD) soFar = html`<span>${dollars(last)} last week ${by}</span>`;
    else {
      const p = Math.round(((w.usd - last) / last) * 100);
      soFar =
        p === 0
          ? html`<span>same as last week ${by}</span>`
          : html`<span><span class="${p > 0 ? 'up' : 'down'}">${p > 0 ? '+' : '−'}${Math.abs(p).toLocaleString('en-US')}%</span> on last week ${by}</span>`;
    }
  }
  return html`<td role="cell" class="cal-wk"><span class="cal-wk-l" aria-hidden="true">Week</span><b>${dollars(w.usd)}</b>${merged}${soFar}</td>`;
}

/**
 * The masthead and the filter row under it; the month's calendar beside its
 * running total; then what each PR merged in the window cost.
 */
export function renderSpendTop(o: {
  head: SpendHeadVM;
  calendar: CalendarVM;
  trail?: MonthTrailVM;
  prs?: PrStripVM;
  /** Why a budget the settings hold isn't drawn on the trail, if it isn't. */
  budgetNote?: string | null;
  scopes: readonly SourceScope[];
  /** The calendar's month when it was asked for, so the filters keep it. */
  month: string | null;
  /** Days back from today to the window's start, for links to pages that take a number of days ending today. */
  days: number;
  /** The breakdown's tab, so the filters and the calendar keep it. */
  by?: SpendTab | null;
}): SafeHtml {
  const { head, calendar } = o;
  const thisYear = head.today.slice(0, 4);
  const cal = renderCalendar(calendar, { window: head.window, scope: head.scope, thisYear, by: o.by });
  const row = o.trail
    ? html`<div class="spend-row">${cal}${renderMonthTrail(o.trail, { thisYear, budgetNote: o.budgetNote ?? null })}</div>`
    : cal;
  return html`${renderSpendHead(head, o.days, o.prs?.cost)}
${renderSpendFilters({ window: head.window, scope: head.scope, scopes: o.scopes, month: o.month, by: o.by, from: head.from, to: head.to, today: head.today, firstDate: head.firstDate })}
${row}
${o.prs ? renderPrStrip(o.prs, { scope: head.scope, thisYear }) : null}`;
}

// --- The month's trail -------------------------------------------------------------

function ordinal(n: number): string {
  const s = n % 100 >= 11 && n % 100 <= 13 ? 'th' : (['th', 'st', 'nd', 'rd'][n % 10] ?? 'th');
  return `${n}${s}`;
}

/** What the trail shows, in a sentence, for screen readers. */
export function monthTrailLabel(t: MonthTrailVM): string {
  const name = monthName(t.month);
  const budget = t.budgetUsd ? `, against a ${money(t.budgetUsd)} budget` : '';
  if (t.today === null) return `${name}'s estimated spend, added up day by day: ${money(t.totalUsd)} by the ${ordinal(t.days)}${budget}.`;
  const so = `Running total of ${name}'s estimated spend: ${money(t.totalUsd)} by the ${ordinal(t.today)}`;
  if (!t.forecast) return `${so}${budget}.`;
  const f = t.forecast;
  return `${so}, heading for about ${near(f.usd)}, likely ${near(f.lowUsd)} to ${near(f.highUsd)}, by the ${ordinal(t.days)}${budget}.`;
}

export function renderMonthTrail(t: MonthTrailVM, o: { thisYear: string; budgetNote: string | null }): SafeHtml {
  const name = monthName(t.month, t.month.slice(0, 4) !== o.thisYear);
  const aside = t.budgetUsd ? html`<span class="cal-key">budget ${money(t.budgetUsd)}</span>` : null;
  const notes: SafeHtml[] = [];
  if (t.forecast) {
    const from = t.forecast.historyDays >= FORECAST_WEEKS * 7 ? `your last ${FORECAST_WEEKS} weeks` : `the ${t.forecast.historyDays} days so far`;
    notes.push(html`Forecast from ${from}, weekdays and weekends counted apart: likely ${nearRange(t.forecast.lowUsd, t.forecast.highUsd)}.`);
  } else if (t.today !== null) {
    notes.push(html`Too little history yet to forecast the month.`);
  }
  if (t.budgetUsd) notes.push(html`<a href="/settings#budget">Change the budget</a>`);
  else if (o.budgetNote) notes.push(html`${o.budgetNote} <a href="/settings#budget">Budget settings</a>`);
  else notes.push(html`<a href="/settings#budget">Set a monthly budget</a>`);
  return html`<section class="card month-trail-card" id="month-trail" aria-labelledby="mt-h">
  <div class="cal-head"><h2 class="label" id="mt-h">${name}’s trail</h2>${aside}</div>
  <div class="month-trail" data-chart role="group" aria-label="${name}’s trail">${raw(monthTrailSvg(t, { label: monthTrailLabel(t), monthName: monthName(t.month) }))}</div>
  <p class="b-note">${notes.map((n, i) => html`${i > 0 ? ' ' : ''}${n}`)}</p>
</section>`;
}

// --- What each PR cost ---------------------------------------------------------------

const STRIP_ROWS: ReadonlyArray<{ row: StripRow; name: string }> = [
  { row: 'counted', name: 'Counted' },
  { row: 'settling', name: 'Settling' },
  { row: 'left-out', name: 'Left out' },
];

/** "fernwood/atlas" → "atlas #209": the repo's last part, as the dashboard names projects. */
function prName(p: StripPr): string {
  return `${p.project.name} #${p.number}`;
}

function shortDate(ymd: string): string {
  return new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
}

function standingText(p: StripPr, survivalDays: number): string {
  const s = p.standing;
  if (!s) return 'Left out: not shipped';
  if (s.outcome === 'survived') return p.usd === null ? 'Not counted: no figure' : 'Counted';
  if (s.outcome === 'settling') {
    const when = s.daysIn === null ? '' : s.daysIn === 0 ? ', merged today' : `, merged ${s.daysIn} day${s.daysIn === 1 ? '' : 's'} ago`;
    return `Settling${when}; counts after ${survivalDays} days`;
  }
  return s.outcome === 'reverted' ? 'Left out: reverted after merge' : 'Left out: a revert';
}

function colorOf(p: StripPr): string {
  return p.project.slot ? `var(--series-${p.project.slot})` : 'var(--series-other)';
}

/** The 1, 2 or 5 times a power of ten at or under `v` (down) or at or over it (up). */
function roundFigure(v: number, dir: 'down' | 'up'): number {
  const p = 10 ** Math.floor(Math.log10(v));
  const m = v / p;
  const steps = [1, 2, 5, 10];
  const pick = dir === 'down' ? [...steps].reverse().find((s) => s <= m + 1e-9)! : steps.find((s) => s >= m - 1e-9)!;
  return Math.round(pick * p * 1e6) / 1e6;
}

/** A log scale from the round figure under the cheapest PR to the one over the dearest, ticked at 1, 2 and 5. */
export function stripScale(values: readonly number[]): { pos: (v: number) => number; ticks: number[] } {
  let lo = roundFigure(Math.min(...values), 'down');
  let hi = roundFigure(Math.max(...values), 'up');
  if (hi <= lo) {
    lo = roundFigure(lo / 2, 'down');
    hi = roundFigure(hi * 2, 'up');
  }
  const span = Math.log10(hi) - Math.log10(lo);
  const pos = (v: number) => Math.min(1, Math.max(0, (Math.log10(v) - Math.log10(lo)) / span));
  const mults = span > 3 ? [1] : [1, 2, 5];
  const ticks: number[] = [];
  for (let k = Math.floor(Math.log10(lo)); k <= Math.ceil(Math.log10(hi)); k++) {
    for (const m of mults) {
      const t = Math.round(m * 10 ** k * 1e6) / 1e6;
      if (t >= lo - 1e-9 && t <= hi + 1e-9) ticks.push(t);
    }
  }
  return { pos, ticks };
}

/** A tip lists this many PRs of a bar, then says how many more. */
const BAR_TIP_ROWS = 8;
/** The tallest bar: the busiest band of cost in any row drawn as bars. */
const BAR_MAX_PX = 56;

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
}

/** clip, but at the last word that fits, so a row never ends in half a word. */
function clipWords(s: string, max: number): string {
  if (s.length <= max) return s;
  const cut = s.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:·–-]+$/, '')}…`;
}

/** A PR's tip: what it is, what it cost, when it merged, how the cost per PR takes it, and its page. */
function prTip(p: StripPr, survivalDays: number): ChartTip {
  return {
    h: `${prName(p)}${p.title ? ` · ${clip(p.title, 60)}` : ''}`,
    rows: [[money(p.usd!), 'to make, estimated'], [shortDate(p.mergedOn), 'merged']],
    note: p.row === 'counted' ? 'Counted in the cost per PR' : standingText(p, survivalDays),
    href: prReceiptHref(p.repo, p.number),
    go: 'Open the PR',
  };
}

/** A bar's tip: how many PRs, the costs they span, and the dearest of them. `ps` is dearest first. */
function barTip(ps: StripPr[], survivalDays: number): ChartTip {
  if (ps.length === 1) return prTip(ps[0]!, survivalDays);
  const lo = money(ps[ps.length - 1]!.usd!);
  const hi = money(ps[0]!.usd!);
  return {
    h: `${ps.length} PRs, ${lo === hi ? `all ${lo}` : `${lo}–${hi}`}`,
    // One line a PR: its project as the legend's swatch, then its number and
    // title, short enough not to wrap in the tip.
    rows: ps.slice(0, BAR_TIP_ROWS).map((p) => [money(p.usd!), clipWords(`#${p.number}${p.title ? ` ${p.title}` : ''}`, 30), colorOf(p)] as [string, string, string]),
    ...(ps.length > BAR_TIP_ROWS ? { note: `+${ps.length - BAR_TIP_ROWS} more in the table below` } : {}),
  };
}

type StripLabel = { text: string; p: number; anchor: Anchor; band: 'top' | 'bot' };

/**
 * The strip as one layout draws it, for tracks at least STRIP_WIDTHS[fit]
 * wide: a row per standing, each PR a dot (or, where they crowd, counted in
 * bars), the median and the dearest PR labelled where they fit, the axis.
 */
function stripFit(fit: StripFit, s: PrStripVM, priced: StripPr[], scale: ReturnType<typeof stripScale>): SafeHtml {
  const W = STRIP_WIDTHS[fit];
  const { pos, ticks } = scale;
  const c = s.cost;
  const top = priced[0]!;
  const rows = STRIP_ROWS.map(({ row, name }) => {
    const prs = priced.filter((p) => p.row === row).sort((a, b) => a.usd! - b.usd!);
    return prs.length === 0 && row !== 'counted' ? null : { row, name, prs, marks: placeRow(prs.map((p) => pos(p.usd!)), W) };
  }).filter((r) => r !== null);
  // One height for a bar's count in every row, so rows compare.
  const most = Math.max(1, ...rows.flatMap((r) => (r.marks.kind === 'bars' ? r.marks.bins.map((b) => b.members.length) : [])));
  const dotted: StripPr[] = [];

  const drawn = rows.map(({ row, name, prs, marks }) => {
    const sub =
      row === 'counted'
        ? prs.length === 0
          ? 'none yet'
          : prs.length === 1
            ? `1 PR · ${dollars(prs[0]!.usd!)}`
            : `${prs.length} PRs · median ${dollars(c.medianUsd ?? 0)}`
        : row === 'settling'
          ? `${prs.length} merged in the last ${c.survivalDays} days`
          : `${prs.length} reverted, or a revert`;
    // Labels above the dots, or below when that's taken: the median first,
    // then the dearest PR; each only where it fits inside the track.
    const labels: StripLabel[] = [];
    const place = (text: string, p: number, bands: Array<'top' | 'bot'>) => {
      const anchor = labelAnchor(p, textPx(text), W);
      if (!anchor) return;
      const span = labelSpan(p, textPx(text), anchor, W);
      const band = bands.find((b) => !labels.some((l) => {
        const o = labelSpan(l.p, textPx(l.text), l.anchor, W);
        return l.band === b && span.l < o.r + 6 && o.l < span.r + 6;
      }));
      if (band) labels.push({ text, p, anchor, band });
    };
    const withMedian = row === 'counted' && prs.length > 1 && c.medianUsd !== null;
    if (withMedian) place('median', pos(c.medianUsd!), ['top']);
    if (top.row === row) place(`${prName(top)} · ${dollars(top.usd!)}`, pos(top.usd!), ['top', 'bot']);

    let markHtml: SafeHtml[];
    if (marks.kind === 'dots') {
      markHtml = marks.dots.map(({ i, p, dy }) => {
        const pr = prs[i]!;
        dotted.push(pr);
        const href = prReceiptHref(pr.repo, pr.number);
        return html`<i class="prs-dot"${raw(tipAttr(prTip(pr, c.survivalDays)))} data-href="${href}" style="${`--p:${p.toFixed(4)};--dy:${dy}px;--c:${colorOf(pr)}`}"></i>`;
      });
    } else {
      markHtml = marks.bins.map((b) => {
        const members = b.members.map((i) => prs[i]!).sort((x, y) => y.usd! - x.usd!);
        const h = Math.max(2, Math.round((members.length / most) * BAR_MAX_PX * 10) / 10);
        const href = members.length === 1 ? html` data-href="${prReceiptHref(members[0]!.repo, members[0]!.number)}"` : null;
        return html`<i class="prs-bar"${raw(tipAttr(barTip(members, c.survivalDays)))}${href} style="${`--p:${b.p.toFixed(4)};--w:${b.w.toFixed(4)};--h:${h}px`}"></i>`;
      });
    }
    const median = withMedian ? html`<i class="prs-med" style="${`--p:${pos(c.medianUsd!).toFixed(4)}`}"></i>` : null;
    const cls = ['prs-track', prs.length === 0 ? 'prs-none' : '', labels.some((l) => l.band === 'top') ? 'has-top' : '', labels.some((l) => l.band === 'bot') ? 'has-bot' : ''].filter(Boolean).join(' ');
    const track = html`<div class="${cls}" aria-hidden="true">${ticks.map((t) => html`<i class="prs-tick" style="${`--p:${pos(t).toFixed(4)}`}"></i>`)}${median}${markHtml}${labels.map(
      (l) => html`<span class="prs-lbl" data-anchor="${l.anchor}" data-band="${l.band}" style="${`--p:${l.p.toFixed(4)}`}">${l.text}</span>`
    )}</div>`;
    return html`<div class="prs-row" data-row="${row}"><div class="prs-rl"><b>${name}</b><span>${sub}</span></div>${track}</div>`;
  });

  const shown = axisShown(ticks.map((t) => pos(t)), ticks.map((t) => textPx(money(t))), W);
  const axis = html`<div class="prs-row prs-axis" aria-hidden="true"><div class="prs-rl"></div><div class="prs-track">${ticks.map((t, i) =>
    shown[i] ? html`<span style="${`--p:${pos(t).toFixed(4)}`}">${money(t)}</span>` : null
  )}</div></div>`;
  const usds = priced.map((p) => p.usd!);
  const said = priced.length === 1
    ? `What each PR cost: 1 PR, ${dollars(usds[0]!)}`
    : `What each PR cost: ${priced.length} PRs from ${dollars(Math.min(...usds))} to ${dollars(Math.max(...usds))}, on a log scale`;

  // The legend names the projects drawn as dots: bars have no one colour.
  const seen = new Map<string, StripPr>();
  for (const p of dotted) if (!seen.has(p.project.key)) seen.set(p.project.key, p);
  const keyed = [...seen.values()].sort((a, b) => (a.project.slot ?? 99) - (b.project.slot ?? 99) || a.project.name.localeCompare(b.project.name));
  const legend = keyed.length
    ? html`<ul class="legend prs-legend" aria-hidden="true">${keyed.map((p) => html`<li><span class="sw" style="${`--c:${colorOf(p)}`}"></span>${p.project.name}</li>`)}</ul>`
    : null;
  const barsNote = rows.some((r) => r.marks.kind === 'bars')
    ? html`<p class="b-note">Where PRs are too many to draw one by one, a bar counts the PRs at about that cost: the taller, the more.</p>`
    : null;
  return html`<div class="prs-fit" data-fit="${fit}"><div class="prs-strip" data-chart role="group" aria-label="${said}">${drawn}${axis}</div>${legend}${barsNote}</div>`;
}

export function renderPrStrip(s: PrStripVM, o: { scope: SourceScope; thisYear?: string }): SafeHtml | null {
  if (!s.anyPrs) return null;
  const range = rangeLabel(s.from, s.to, o.thisYear);
  const head = html`<div class="cal-head"><h2 class="label" id="prs-h">What each PR cost</h2><span class="cal-key">PRs merged ${range}, estimated</span></div>`;
  if (s.prs.length === 0) {
    return html`<section class="card prs-card" id="prs" aria-labelledby="prs-h">${head}<p class="muted">No PRs merged ${range}.</p></section>`;
  }
  const c = s.cost;
  const priced = s.prs.filter((p) => p.usd !== null);
  const unknown = s.prs.filter((p) => p.usd === null);
  const parts: SafeHtml[] = [];

  if (priced.length > 0) {
    // Drawn for a wide track and a narrow one; CSS shows the one that fits.
    const scale = stripScale(priced.map((p) => p.usd!));
    parts.push(stripFit('wide', s, priced, scale), stripFit('narrow', s, priced, scale));
  }

  const note: string[] = [
    `Each figure is session-joined: the estimated spend of the sessions that made the PR's commits, up to each commit and its merge${c.priceBasisText ? `, at ${c.priceBasisText}` : ''}.`,
    `The cost per PR counts PRs merged ${c.survivalDays}+ days ago with no revert seen${c.prsCounted > 0 && c.medianUsd !== null ? `: here ${c.prsCounted === 1 ? `one, at ${dollars(c.medianUsd)}` : `a median of ${dollars(c.medianUsd)} over ${c.prsCounted}`}` : ''}.`,
  ];
  if (o.scope !== 'all') note.push(`A PR's figure counts every source: a PR has no single one.`);
  if (c.prsCounted > 0) note.push(COST_PER_PR_CAVEAT);
  parts.push(html`<p class="b-note">${note.join(' ')}</p>`);

  if (unknown.length > 0) {
    const one = unknown.length === 1;
    parts.push(
      html`<p class="b-note">${one ? '1 merged PR' : `${unknown.length} merged PRs`} had no session spend before ${one ? 'its' : 'their'} merge, so ${one ? 'it shows' : 'they show'} as unknown, not $0: ${unknown.map(
        (p, i) => html`${i > 0 ? ', ' : ''}<a href="${prReceiptHref(p.repo, p.number)}">${prName(p)}</a>`
      )}.</p>`
    );
  }

  parts.push(html`<details class="trail-table"><summary>Show as a table</summary>
    ${prTable(s, undefined, o.thisYear)}
  </details>`);

  return html`<section class="card prs-card" id="prs" aria-labelledby="prs-h">${head}${parts}</section>`;
}

/** Every PR merged in the window, dearest first: the strip as a table, and Spend's PRs tab. */
export function prTable(s: PrStripVM, cls?: string, thisYear?: string): SafeHtml {
  const range = rangeLabel(s.from, s.to, thisYear);
  return html`<table${cls ? html` class="${cls}"` : null}><caption class="sr-only">PRs merged ${range}, what each cost to make, estimated, and whether the cost per PR counts it</caption>
      <thead><tr><th scope="col">PR</th><th scope="col">Merged</th><th scope="col" class="r">Cost</th><th scope="col">In the cost per PR</th></tr></thead>
      <tbody>${s.prs.map(
        (p) => html`<tr><td><a href="${prReceiptHref(p.repo, p.number)}">${prName(p)}</a>${p.title ? html` <span class="muted">${p.title}</span>` : null}</td><td>${shortDate(p.mergedOn)}</td><td class="r">${p.usd === null ? 'unknown' : dollars(p.usd)}</td><td>${standingText(p, s.cost.survivalDays)}</td></tr>`
      )}</tbody>
    </table>`;
}

export function renderCalendar(cal: CalendarVM, o: { window: SpendWindow; scope: SourceScope; thisYear: string; by?: SpendTab | null }): SafeHtml {
  const name = monthName(cal.month, cal.month.slice(0, 4) !== o.thisYear);
  const link = (m: string, text: string, rel: string) =>
    html`<a href="${`${spendHref({ window: o.window, scope: o.scope, month: m, by: o.by })}#calendar`}" rel="${rel}">${text}</a>`;
  const nav =
    cal.prev || cal.next
      ? html`<nav class="cal-nav" aria-label="Months">${cal.prev ? link(cal.prev, `‹ ${monthName(cal.prev)}`, 'prev') : null}${cal.next ? link(cal.next, `${monthName(cal.next)} ›`, 'next') : null}</nav>`
      : null;
  const legend = html`<p class="cal-legend"><span>less</span>${Array.from({ length: CALENDAR_LEVELS }, (_, i) => html`<i data-level="${i + 1}"></i>`)}<span>more · steps of ${money(cal.step)}</span></p>`;
  return html`<section class="card cal-card" id="calendar" aria-labelledby="cal-h">
  <div class="cal-head"><h2 class="label" id="cal-h">${name}, day by day</h2>${nav}<span class="cal-key"><span aria-hidden="true">◆</span> marks a merged PR</span></div>
  <table class="cal" role="table" data-chart>
    <caption class="sr-only">What each day of ${monthName(cal.month, true)} cost, and each week, estimated</caption>
    <thead role="rowgroup"><tr role="row">${WEEKDAYS.map((d) => html`<th role="columnheader" scope="col"><abbr title="${d}">${d.slice(0, 3)}</abbr></th>`)}<th role="columnheader" scope="col" class="cal-wk">Week</th></tr></thead>
    <tbody role="rowgroup">${cal.weeks.map((w) => html`<tr role="row">${w.days.map((d) => dayCell(d, o))}${weekCell(w)}</tr>`)}</tbody>
  </table>
  ${legend}
</section>`;
}
