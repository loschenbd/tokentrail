import {
  CALENDAR_LEVELS,
  FORECAST_WEEKS,
  WINDOW_PRESETS,
  type CalendarDay,
  type CalendarVM,
  type CalendarWeek,
  type SpendHeadVM,
  type SpendWindow,
} from '../data/spend.js';
import type { SourceScope } from '../data/scoped-rollup.js';
import { money } from '../ui/day-trail-svg.js';
import { html, raw, type SafeHtml } from '../ui/html.js';
import { DELTA_FLOOR_USD } from './entity.js';

// The top of Spend: a sentence for the window and where the month is
// heading, the filter row, and the month as a calendar ledger.

const SOURCE_NAMES: Record<SourceScope, string> = { all: 'All', claude: 'Claude Code', copilot: 'Copilot', cursor: 'Cursor' };
const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

/** A Spend address: its window, its source, and the calendar's month when it isn't the current one. */
export function spendHref(o: { window: SpendWindow; scope?: SourceScope; month?: string | null }): string {
  const q = new URLSearchParams({ days: o.window.kind === 'month' ? 'month' : String(o.window.days) });
  if (o.scope && o.scope !== 'all') q.set('source', o.scope);
  if (o.month) q.set('month', o.month);
  return `/spend?${q.toString()}`;
}

function monthName(month: string, withYear = false): string {
  return new Date(`${month}-01T12:00:00Z`).toLocaleDateString('en-GB', { month: 'long', ...(withYear ? { year: 'numeric' } : {}), timeZone: 'UTC' });
}

/** "1–11 December", "12 November – 11 December", "12 December 2025 – 11 December 2026". */
export function rangeLabel(from: string, to: string): string {
  const day = (d: string) => Number(d.slice(8));
  if (from === to) return `${day(to)} ${monthName(to.slice(0, 7))}`;
  if (from.slice(0, 7) === to.slice(0, 7)) return `${day(from)}–${day(to)} ${monthName(to.slice(0, 7))}`;
  const withYear = from.slice(0, 4) !== to.slice(0, 4);
  return `${day(from)} ${monthName(from.slice(0, 7), withYear)} – ${day(to)} ${monthName(to.slice(0, 7), withYear)}`;
}

/** A forecast is a rough figure: to the dollar under $100, the ten under $1,000, then the hundred. */
export function near(usd: number): string {
  const unit = usd < 100 ? 1 : usd < 1000 ? 10 : 100;
  return money(Math.round(usd / unit) * unit);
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
      : vm.window.days === 1
        ? `${money(vm.totalUsd)} today.`
        : `${money(vm.totalUsd)} in the last ${vm.window.days} days.`;
  if (m.forecast) {
    const budget = m.budgetUsd ? budgetClause(m.spentUsd, m.forecast.usd, m.budgetUsd) : '';
    return `${first} At your usual pace ${vm.window.kind === 'month' ? 'the month' : name} ends near ${near(m.forecast.usd)}${budget}.`;
  }
  if (m.budgetUsd) return `${first} ${name} has used ${pct(m.spentUsd / m.budgetUsd)} of the ${money(m.budgetUsd)} budget.`;
  return first;
}

function deck(vm: SpendHeadVM, projectDays: number): SafeHtml {
  const parts: SafeHtml[] = [];
  if (vm.top) {
    const who = html`<a href="${`/project/${encodeURIComponent(vm.top.key)}?days=${projectDays}`}">${vm.top.name}</a>`;
    const s = vm.top.share;
    parts.push(s >= 0.995 ? html`${who} took all of it.` : s > 0.5 ? html`${who} took more than half.` : html`${who} took the most, ${pct(s)}.`);
  }
  parts.push(html`${vm.merged === 0 ? 'No PRs' : `${vm.merged.toLocaleString('en-US')} PR${vm.merged === 1 ? '' : 's'}`} merged.`);
  const f = vm.month.forecast;
  if (f) {
    const from = f.historyDays >= FORECAST_WEEKS * 7 ? `the last ${FORECAST_WEEKS} weeks` : `the ${f.historyDays} days so far`;
    parts.push(html`The forecast counts weekdays and weekends apart, from ${from}: likely ${near(f.lowUsd)} to ${near(f.highUsd)}.`);
  } else {
    parts.push(html`Too little history yet to forecast the month.`);
  }
  return html`${parts.map((p, i) => html`${i > 0 ? ' ' : ''}${p}`)}`;
}

/** The masthead. `projectDays` is the window in days, for the project link. */
export function renderSpendHead(vm: SpendHeadVM, projectDays: number): SafeHtml {
  const scope = vm.scope === 'all' ? null : html` · ${SOURCE_NAMES[vm.scope]}`;
  return html`<div class="mast spend-mast">
  <p class="meta">${rangeLabel(vm.from, vm.to)}${scope} <span class="est">estimated</span></p>
  <h1>${headline(vm)}</h1>
  <p class="deck">${deck(vm, projectDays)}</p>
</div>`;
}

// --- The filter row --------------------------------------------------------------

function segment(label: string, id: string, items: Array<{ text: string; href: string; on: boolean }>): SafeHtml {
  return html`<div class="seg-group" role="group" aria-labelledby="${id}"><span class="seg-label" id="${id}">${label}</span><span class="seg">${items.map(
    (i) => html`<a href="${i.href}"${raw(i.on ? ' aria-current="true"' : '')}>${i.text}</a>`
  )}</span></div>`;
}

function windowText(w: SpendWindow): string {
  return w.kind === 'month' ? 'This month' : w.days === 1 ? '1 day' : `${w.days} days`;
}

/**
 * Window and source, as one row of links above what they change. A window
 * the row doesn't offer (an old ?days=14 link) shows as its own, selected.
 */
export function renderSpendFilters(o: { window: SpendWindow; scope: SourceScope; scopes: readonly SourceScope[]; month?: string | null }): SafeHtml {
  const w = o.window;
  const windows: SpendWindow[] = [{ kind: 'days', days: 7 }, { kind: 'days', days: 30 }, { kind: 'month' }, { kind: 'days', days: 90 }, { kind: 'days', days: 365 }];
  if (w.kind === 'days' && !(WINDOW_PRESETS as readonly number[]).includes(w.days)) windows.push(w);
  const same = (a: SpendWindow) => (a.kind === 'month' ? w.kind === 'month' : w.kind === 'days' && w.days === a.days);
  const window = segment(
    'Window',
    'spend-window',
    windows.map((x) => ({ text: windowText(x), href: spendHref({ window: x, scope: o.scope, month: o.month }), on: same(x) }))
  );
  const source =
    o.scopes.length > 1
      ? segment('Source', 'spend-source', o.scopes.map((s) => ({ text: SOURCE_NAMES[s], href: spendHref({ window: w, scope: s, month: o.month }), on: s === o.scope })))
      : null;
  return html`<div class="spend-filters">${window}${source}</div>`;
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
  const short = `$${(Math.round(usd / 100) / 10).toLocaleString('en-US')}k`;
  return html`<b><span class="cal-full">${dollars(usd)}</span><span class="cal-short" aria-hidden="true">${short}</span></b>`;
}

function dayCell(d: CalendarDay | null): SafeHtml {
  if (!d) return html`<td role="cell" class="cal-out"></td>`;
  const merged = d.merged > 0 ? html`<span class="cal-m" aria-hidden="true">${marks(d.merged)}</span>` : null;
  const said = [d.merged > 0 ? `${d.merged} PR${d.merged === 1 ? '' : 's'} merged` : '', d.today ? 'today' : ''].filter(Boolean).join(', ');
  const sr = said ? html`<span class="sr-only">, ${said}</span>` : null;
  const today = raw(d.today ? ' aria-current="date"' : '');
  if (d.usd === null) return html`<td role="cell" class="cal-day cal-ahead"${today}><span class="cal-n">${d.day}</span>${merged}${sr}</td>`;
  const spent = d.usd > 0 ? amount(d.usd) : html`<b><span aria-hidden="true">—</span><span class="sr-only">nothing spent</span></b>`;
  return html`<td role="cell" class="cal-day" data-level="${d.level}"${today}><span class="cal-n">${d.day}</span>${merged}${spent}${sr}</td>`;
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

/** The masthead, the filter row under it, then the month's calendar. */
export function renderSpendTop(o: {
  head: SpendHeadVM;
  calendar: CalendarVM;
  scopes: readonly SourceScope[];
  /** The calendar's month when it was asked for, so the filters keep it. */
  month: string | null;
  /** The window in days, for links to pages that take a number of days. */
  days: number;
}): SafeHtml {
  const { head, calendar } = o;
  return html`${renderSpendHead(head, o.days)}
${renderSpendFilters({ window: head.window, scope: head.scope, scopes: o.scopes, month: o.month })}
${renderCalendar(calendar, { window: head.window, scope: head.scope, thisYear: head.to.slice(0, 4) })}`;
}

export function renderCalendar(cal: CalendarVM, o: { window: SpendWindow; scope: SourceScope; thisYear: string }): SafeHtml {
  const name = monthName(cal.month, cal.month.slice(0, 4) !== o.thisYear);
  const link = (m: string, text: string, rel: string) =>
    html`<a href="${`${spendHref({ window: o.window, scope: o.scope, month: m })}#calendar`}" rel="${rel}">${text}</a>`;
  const nav =
    cal.prev || cal.next
      ? html`<nav class="cal-nav" aria-label="Months">${cal.prev ? link(cal.prev, `‹ ${monthName(cal.prev)}`, 'prev') : null}${cal.next ? link(cal.next, `${monthName(cal.next)} ›`, 'next') : null}</nav>`
      : null;
  const legend = html`<p class="cal-legend"><span>less</span>${Array.from({ length: CALENDAR_LEVELS }, (_, i) => html`<i data-level="${i + 1}"></i>`)}<span>more · steps of ${money(cal.step)}</span></p>`;
  return html`<section class="card cal-card" id="calendar" aria-labelledby="cal-h">
  <div class="cal-head"><h2 class="label" id="cal-h">${name}, day by day</h2>${nav}<span class="cal-key"><span aria-hidden="true">◆</span> marks a merged PR</span></div>
  <table class="cal" role="table">
    <caption class="sr-only">What each day of ${monthName(cal.month, true)} cost, and each week, estimated</caption>
    <thead role="rowgroup"><tr role="row">${WEEKDAYS.map((d) => html`<th role="columnheader" scope="col"><abbr title="${d}">${d.slice(0, 3)}</abbr></th>`)}<th role="columnheader" scope="col" class="cal-wk">Week</th></tr></thead>
    <tbody role="rowgroup">${cal.weeks.map((w) => html`<tr role="row">${w.days.map(dayCell)}${weekCell(w)}</tr>`)}</tbody>
  </table>
  ${legend}
</section>`;
}
