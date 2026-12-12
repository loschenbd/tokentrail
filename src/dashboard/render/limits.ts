import type { MeterAudit } from '../../services/meter-audit.js';
import type { PlanFit } from '../../services/plan-fit.js';
import type { BudgetRow, LimitRow, LimitsPageVM } from '../data/limits-page.js';
import { html, raw, type SafeHtml } from '../ui/html.js';
import { money } from '../ui/day-trail-svg.js';
import { near, nearRange } from '../ui/month-trail-svg.js';
import { budgetTip, dayTime, gauge, gaugeLabel, limitTip, resetDay, resets } from './gauge.js';
import { renderMeterAudit, renderPlanFitCard } from './meter.js';

// /limits: how much of the plan is used and where it's heading, then the
// budget, then whether the plan fits and what a point of the limit buys.
// Each limit is a gauge: the fill is what's used, the tick where a steady
// pace through the window would be now, the hatching where this week's pace
// ends it.

const pct = (n: number) => `${Math.round(n)}%`;
const usd = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const clock = (d: Date) => d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

/** "7 points over pace", "12 points under pace", "on pace"; null without a pace. */
export function paceVs(r: Pick<LimitRow, 'gauge'>): { text: string; cls: string } | null {
  const g = r.gauge;
  if (g.pace === null) return null;
  const vs = Math.round(g.pace - g.pct);
  if (vs > 0) return { text: `${vs} points under pace`, cls: 'ok' };
  if (vs < 0) return { text: `${-vs} points over pace`, cls: 'up' };
  return { text: 'on pace', cls: '' };
}

/** When the limits were read: "Limits read at 11:30", "Limits as of 09:05; the last read failed". */
export function readText(vm: LimitsPageVM): string {
  const r = vm.read;
  if (!r) return 'Limits not read';
  if (!r.fetchedAt) return 'Limits read';
  const d = new Date(r.fetchedAt);
  const at = d.toDateString() === vm.now.toDateString() ? clock(d) : `${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}, ${clock(d)}`;
  return r.stale ? `Limits as of ${at}; the last read failed` : `Limits read at ${at}`;
}

/** The page in a sentence: the weekly limit against a steady pace, else whatever is read, else the budget. */
export function headline(vm: LimitsPageVM): string {
  if (vm.weekly) {
    const p = paceVs(vm.weekly);
    const used = `${pct(vm.weekly.gauge.pct)} of the weekly limit used`;
    if (!p) return `${used}.`;
    return p.text === 'on pace' ? `${used}, right on a steady pace.` : `${used}, ${p.text.replace('pace', 'a steady pace')}.`;
  }
  if (vm.session) return `${pct(vm.session.gauge.pct)} of the 5-hour window used.`;
  if (vm.models[0]) return `${pct(vm.models[0].gauge.pct)} of the ${rowName(vm.models[0])} used.`;
  if (vm.budget) return `${money(vm.budget.spentUsd)} of ${theBudget(vm.budget)} spent${vm.budget.figure.forecast ? `, heading for about ${near(vm.budget.figure.forecast.usd)}` : ''}.`;
  return 'No plan limits or budget yet.';
}

/** "the $600 December budget", "this cycle’s $600 budget". */
function theBudget(b: BudgetRow): string {
  return b.name.startsWith('This cycle')
    ? `this cycle’s ${money(b.figure.usd)} budget`
    : `the ${money(b.figure.usd)} ${b.name}`;
}

/** Where the weekly limit is heading at this week's pace. */
function weeklyAhead(r: LimitRow, now: Date): string | null {
  const f = r.forecast;
  if (!f) return null;
  if (f.runsOutAt) {
    const reset = dayTime(r.resetsAt, now);
    return `At this week’s pace it runs out ${dayTime(f.runsOutAt, now)}${reset ? `, before it resets ${reset}` : ''}.`;
  }
  return `At this week’s pace it ends the week near ${pct(f.pct)}.`;
}

function deck(vm: LimitsPageVM): SafeHtml {
  const parts: Array<SafeHtml | string> = [];
  if (vm.weekly) {
    const ahead = weeklyAhead(vm.weekly, vm.now);
    if (ahead) parts.push(ahead);
  }
  if (vm.weekly && vm.session) {
    const when = resets(vm.session.resetsAt, vm.now);
    parts.push(`The 5-hour window is at ${pct(vm.session.gauge.pct)}${when ? ` and ${when}` : ''}.`);
  }
  const ledByLimits = vm.read !== null;
  if (ledByLimits && vm.budget) {
    const b = vm.budget;
    parts.push(`${b.name}: ${money(b.spentUsd)} of ${money(b.figure.usd)}${b.figure.forecast ? `, heading for about ${near(b.figure.forecast.usd)}` : ''}.`);
  }
  if (!vm.read) parts.push(html`Plan limits aren’t being read. <code>tokentrail network claude-limits on</code> turns them on, with Claude Code signed in on this Mac.`);
  if (!vm.read && !vm.budget) parts.push(html`A monthly budget is set in <a href="/settings#budget">Settings</a>.`);
  return html`${parts.map((p, i) => html`${i ? ' ' : ''}${p}`)}`;
}

/** A row's name as shown: a model's cap says it's weekly. */
function rowName(r: LimitRow): string {
  return r.kind === 'model' ? `${r.name} weekly cap` : r.name;
}

/** Where each pace ends the window, in a few words: "out Sun 12:25" or "near 92%". */
function ends(runsOutAt: string | null, pctAt: number, now: Date): string {
  return runsOutAt ? `out ${dayTime(runsOutAt, now)}` : `near ${pct(pctAt)}`;
}

function limitRow(r: LimitRow, vm: LimitsPageVM): SafeHtml {
  const when = resets(r.resetsAt, vm.now);
  const p = paceVs(r);
  const asOf = vm.read?.stale && vm.read.fetchedAt ? clock(new Date(vm.read.fetchedAt)) : null;
  const tip = limitTip(rowName(r), r.gauge, when, { asOf, noReset: 'No window open' });
  const of = r.kind === 'weekly' ? 'the weekly limit' : r.kind === 'session' ? 'the 5-hour window' : `the ${rowName(r)}`;
  const reset = when || (r.kind === 'session' ? 'no window open' : '');
  const line = [p ? html`<span class="nw ${p.cls}">${p.text}</span>` : null, reset ? html`<span class="nw">${reset}</span>` : null].filter(Boolean);
  const f = r.forecast;
  const ahead = f
    ? `At this week’s pace: ${ends(f.runsOutAt, f.pct, vm.now)}${f.recentPct !== null ? `; at the last day’s: ${ends(f.recentRunsOutAt, f.recentPct, vm.now)}` : ''}.`
    : null;
  return html`<div class="lim-row">
    <div class="lim-top"><span class="lim-name">${rowName(r)}</span><b class="num">${Math.round(r.gauge.pct)}<small>%</small></b></div>
    ${gauge(r.gauge, gaugeLabel(r.gauge, of), tip)}
    <p class="lim-line">${line.map((x, i) => html`${i ? ' · ' : ''}${x}`)}</p>
    ${ahead ? html`<p class="lim-line">${ahead}</p>` : null}
  </div>`;
}

function budgetRow(b: BudgetRow, vm: LimitsPageVM): SafeHtml {
  const f = b.figure;
  const ahead = f.forecast
    ? `heading for about ${near(f.forecast.usd)}, likely ${nearRange(f.forecast.lowUsd, f.forecast.highUsd)}`
    : 'not enough history yet to forecast';
  const day = resetDay(f.resetsOn);
  return html`<div class="lim-row">
    <div class="lim-top"><span class="lim-name">${b.name}</span><b class="num">${money(b.spentUsd)}<small> of ${money(f.usd)}</small></b></div>
    ${gauge(f.gauge, gaugeLabel(f.gauge, 'the budget').replace(' used', ' spent'), budgetTip(b.name, b.spentUsd, f))}
    <p class="lim-line">${f.gauge.forecast !== null && f.gauge.forecast > 100 ? html`<span class="up">${ahead}</span>` : ahead}${day ? html` · <span class="nw">resets ${day}</span>` : ''}</p>
  </div>`;
}

/** What else came with the limits: each product's share of the week, usage credits, what a point bought. */
function limitsFoot(vm: LimitsPageVM): SafeHtml | null {
  const lines: SafeHtml[] = [];
  const shares = (vm.breakdown ?? []).filter((s) => s.pct >= 0.5);
  if (shares.length) lines.push(html`<p>Of this week’s use: ${shares.map((s, i) => html`${i ? ', ' : ''}<span class="nw">${s.label} ${pct(s.pct)}</span>`)}.</p>`);
  const c = vm.credits;
  if (c) {
    const reason = c.disabledReason ? ` (${c.disabledReason.replace(/_/g, ' ')})` : '';
    lines.push(html`<p>${c.enabled
      ? c.limitUsd !== null
        ? `Usage credits, the spend past the plan’s limits: ${usd(c.usedUsd)} of ${usd(c.limitUsd)} this month.`
        : `Usage credits, the spend past the plan’s limits: ${usd(c.usedUsd)} this month, with no spend limit set.`
      : `Usage credits, the spend past the plan’s limits, are off${reason}.`}</p>`);
  }
  if (vm.usdPerPoint !== null) {
    lines.push(html`<p>A point of the weekly limit has bought about ${usd(vm.usdPerPoint)} of Claude Code use this week, at API prices${
      vm.usdPerPointWholeWeek ? '. It divides by the whole week’s use, claude.ai included, so it reads low' : ''
    }. <a href="#meter-audit">The meter audit</a> compares weeks.</p>`);
  }
  return lines.length ? html`<div class="lim-foot">${lines}</div>` : null;
}

export function renderLimits(vm: LimitsPageVM, rest: { planFit: PlanFit | null; audit: MeterAudit }): string {
  const rows = [
    vm.weekly ? limitRow(vm.weekly, vm) : null,
    vm.session ? limitRow(vm.session, vm) : null,
    ...vm.models.map((m) => limitRow(m, vm)),
  ].filter((r): r is SafeHtml => r !== null);
  const plan = vm.read?.plan ? html`<span class="lim-sum">${vm.read.plan} plan</span>` : null;
  const limitsCard = html`<section class="card lim-card" aria-labelledby="lim-h">
    <div class="rail-h"><h2 id="lim-h">Plan limits</h2>${plan}</div>
    ${rows.length
      ? html`<div class="lim-rows">${rows}</div>${limitsFoot(vm)}`
      : html`<p class="lim-empty">No limits read. They come from your Claude sign-in every few minutes once plan limits are on: <code>tokentrail network claude-limits on</code>.</p>`}
  </section>`;
  const budgets = [vm.budget, ...vm.sources].filter((b): b is BudgetRow => b !== null);
  const budgetCard = html`<section class="card lim-card" id="budget" aria-labelledby="bud-h">
    <div class="rail-h"><h2 id="bud-h">Budget</h2><span class="lim-sum">estimated</span></div>
    ${budgets.length
      ? html`<div class="lim-rows">${budgets.map((b) => budgetRow(b, vm))}</div>`
      : html`<p class="lim-empty">No monthly budget is set. <a href="/settings#budget">Set one in Settings</a> to see spend against it, with a forecast.</p>`}
  </section>`;
  return html`<div class="limits-page">
  <div class="mast">
    <p class="meta">${readText(vm)} <span class="est">estimated</span></p>
    <h1>${headline(vm)}</h1>
    <p class="deck">${deck(vm)}</p>
  </div>
  ${limitsCard}
  ${budgetCard}
  ${raw(rest.planFit ? renderPlanFitCard(rest.planFit) : '')}
  ${raw(renderMeterAudit(rest.audit))}
</div>`.toString();
}
