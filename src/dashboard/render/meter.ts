import type { MeterAudit, MeterWeek } from '../../services/meter-audit.js';
import type { PlanFit } from '../../services/plan-fit.js';
import { tipAttr, type ChartTip } from '../ui/chart-tip.js';
import { escapeHtml } from './shell.js';

// /limits: the meter audit as a page. One row per weekly window; the bar is
// $/point against the best week shown, so a week that bought less reads as
// a shorter bar, and its tip says so. The table is one chart, its bars the
// marks. Same numbers as `tokentrail meter`.

const usd = (n: number): string =>
  `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const day = (iso: string): string => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
const pct = (n: number | null): string => (n === null ? '—' : `${Math.round(n)}%`);

function compact(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(0)}k`;
  return String(Math.round(n));
}

/** A week's $ / point bar, as a tip: what a point bought, from what, and what the bar is measured against. */
export function weekTip(w: MeterWeek, best: number): ChartTip {
  const points = `${w.points.toFixed(1)}`;
  const pointsLabel = w.pointsBasis === 'whole_week' ? 'points used (the whole week)' : 'points used';
  const rows: NonNullable<ChartTip['rows']> = w.usdPerPoint === null
    ? [['—', 'no points used to divide by'], [usd(w.costUsd), 'estimated cost']]
    : [[usd(w.usdPerPoint), 'of Claude Code use a point'], [points, pointsLabel], [usd(w.costUsd), 'estimated cost']];
  let note: string | undefined;
  if (w.usdPerPoint !== null && best > 0) {
    const rel = w.usdPerPoint / best;
    note = rel >= 1
      ? 'The best week shown: the other bars are measured against it.'
      : `The bar: ${rel < 0.01 ? '<1' : Math.min(99, Math.round(rel * 100))}% of the best week shown (${usd(best)} a point).`;
  }
  return { h: `Week to ${day(w.resetsAt)}${w.closed ? '' : ', so far'}`, rows, ...(note ? { note } : {}) };
}

function row(w: MeterWeek, best: number): string {
  const width = w.usdPerPoint !== null && best > 0 ? Math.max(2, (w.usdPerPoint / best) * 100) : 0;
  // A name and its share stay on one line, hyphens included (a model id
  // breaks at them otherwise); the list wraps at the dots.
  const models = w.models.filter((m) => m.share >= 0.005).slice(0, 3).map((m) => `<span class="nw">${escapeHtml(m.model)}&nbsp;${Math.round(m.share * 100)}%</span>`).join(' · ') || '—';
  const entry = w.entrypoints.filter((e) => e.share >= 0.005).map((e) => `<span class="nw">${escapeHtml(e.entrypoint)}&nbsp;${Math.round(e.share * 100)}%</span>`).join(' · ') || '—';
  const events = w.events
    .map((e) => `<div class="meter-event">${escapeHtml(day(e.date + 'T12:00:00Z'))}: ${escapeHtml(e.text)}${e.source === 'reported' ? ' <span class="meter-muted">(reported)</span>' : ''}</div>`)
    .join('');
  return `
    <tr class="${w.closed ? '' : 'meter-open'}">
      <td class="meter-week">${escapeHtml(day(w.resetsAt))}${w.closed ? '' : ' <span class="meter-muted">so far</span>'}</td>
      <td class="num">${pct(w.pct)}</td>
      <td class="num">${pct(w.claudeCodeShare)}</td>
      <td class="num">${w.points.toFixed(1)}${w.pointsBasis === 'whole_week' ? '<span class="meter-muted">*</span>' : ''}</td>
      <td class="num">${usd(w.costUsd)}</td>
      <td class="meter-bar-cell">
        <div class="meter-bar"${tipAttr(weekTip(w, best))}><div class="meter-bar-fill" style="width:${width.toFixed(1)}%"></div></div>
        <span class="num">${w.usdPerPoint === null ? '—' : usd(w.usdPerPoint)}</span>
      </td>
      <td class="num">${w.tokensPerPoint === null ? '—' : compact(w.tokensPerPoint)}</td>
      <td class="num">${w.cacheWrite1hShare === null ? '—' : `${Math.round(w.cacheWrite1hShare * 100)}%`}</td>
      <td class="meter-mix">${models}<div class="meter-muted">${entry}</div>${events}</td>
    </tr>`;
}

/** The plan-fit card that opens the page: the verdict, the figures behind it, the caveats. */
export function renderPlanFitCard(f: PlanFit): string {
  const stats = [
    f.plan ? `${escapeHtml(f.plan.name)} · ${usd(f.plan.usdPerMonth)} a month` : escapeHtml(f.planName ?? 'Plan not read yet'),
    `Claude Code, last ${f.windowDays} days: ${usd(f.apiEquivalentUsd)} at API prices`
      + (f.valueMultiple !== null ? ` (${f.valueMultiple.toFixed(1)}×)` : ''),
    f.busiestPct !== null ? `Busiest week ${pct(f.busiestPct)}` : null,
    f.weeks.length ? `${f.weeksOver90} of ${f.weeks.length} weeks over 90%` : null,
  ].filter(Boolean);
  return `
  <section class="card lim-card plan-fit plan-fit-${f.verdict}" aria-labelledby="fit-h">
    <div class="rail-h"><h2 id="fit-h">Plan fit</h2><span class="lim-sum">estimated</span></div>
    <p class="plan-fit-summary">${escapeHtml(f.summary)}</p>
    <div class="plan-fit-stats">${stats.map((s) => `<span>${s}</span>`).join('')}</div>
    <ul class="plan-fit-caveats meter-muted">${f.caveats.map((c) => `<li>${escapeHtml(c)}</li>`).join('')}</ul>
  </section>`;
}

/** The meter audit card: what a point of the weekly limit bought, week by week. */
export function renderMeterAudit(a: MeterAudit): string {
  if (a.weeks.length === 0) {
    return `
  <section class="card lim-card" id="meter-audit" aria-labelledby="audit-h">
    <div class="rail-h"><h2 id="audit-h">Meter audit</h2></div>
    <p class="lim-empty">No weekly readings yet. The daemon records your Claude subscription limits every few minutes; the audit needs at least one week of them.</p>
  </section>`;
  }
  const best = Math.max(0, ...a.weeks.map((w) => w.usdPerPoint ?? 0));
  const c = a.comparison;
  const finding = c
    ? `<p class="meter-finding${c.drift ? ' meter-drift' : ''}">The week to ${escapeHtml(day(c.week.resetsAt))} bought ${usd(c.week.usdPerPoint!)} of Claude Code use a point, `
      + `${Math.round(Math.abs(c.change) * 100)}% ${c.change < 0 ? 'less' : 'more'} than the median of the ${c.baselineWeeks} weeks before (${usd(c.baselineUsdPerPoint)}).`
      + (c.drift ? " Check the model mix and cache columns first: Anthropic doesn't publish how it weighs tokens." : '')
      + '</p>'
    : '<p class="meter-muted">A comparison needs three finished weeks with a few points used.</p>';
  const whole = a.weeks.some((w) => w.pointsBasis === 'whole_week')
    ? '<p class="meter-muted">* Points of the whole week: no product breakdown was reported, so claude.ai use counts too and $/point reads low.</p>'
    : '';
  return `
  <section class="card lim-card" id="meter-audit" aria-labelledby="audit-h">
    <div class="rail-h"><h2 id="audit-h">Meter audit: what a point of the weekly limit bought</h2><span class="lim-sum">estimated, at API prices</span></div>
    ${finding}
    <div class="meter-scroll" data-chart role="group" aria-label="What a point bought, by week">
    <table class="meter-table">
      <thead><tr>
        <th>Week to</th><th class="num">Used</th><th class="num">Claude Code share</th><th class="num">Points</th>
        <th class="num">Est. cost</th><th>$ / point</th><th class="num">Tokens / point</th><th class="num">1h cache writes</th><th>Models · entry points</th>
      </tr></thead>
      <tbody>${a.weeks.map((w) => row(w, best)).join('')}</tbody>
    </table>
    </div>
    ${whole}
    <p class="meter-muted">Evidence pack: <code>tokentrail meter --markdown</code> or <code>--csv</code>. Other machines' use isn't counted.</p>
  </section>`;
}
