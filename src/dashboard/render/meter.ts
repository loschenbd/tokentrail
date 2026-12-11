import type { MeterAudit, MeterWeek } from '../../services/meter-audit.js';
import type { PlanFit } from '../../services/plan-fit.js';
import { escapeHtml } from './shell.js';

// /meter: the meter audit as a page. One row per weekly window; the bar is
// $/point against the best week shown, so a week that bought less reads as
// a shorter bar. Same numbers as `tokentrail meter`.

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

function row(w: MeterWeek, best: number): string {
  const width = w.usdPerPoint !== null && best > 0 ? Math.max(2, (w.usdPerPoint / best) * 100) : 0;
  // A name and its share stay on one line (&nbsp;); the list wraps at the dots.
  const models = w.models.filter((m) => m.share >= 0.005).slice(0, 3).map((m) => `${escapeHtml(m.model)}&nbsp;${Math.round(m.share * 100)}%`).join(' · ') || '—';
  const entry = w.entrypoints.filter((e) => e.share >= 0.005).map((e) => `${escapeHtml(e.entrypoint)}&nbsp;${Math.round(e.share * 100)}%`).join(' · ') || '—';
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
        <div class="meter-bar"><div class="meter-bar-fill" style="width:${width.toFixed(1)}%"></div></div>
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
  <div class="card plan-fit plan-fit-${f.verdict}">
    <div class="label">Plan fit · estimated</div>
    <p class="plan-fit-summary">${escapeHtml(f.summary)}</p>
    <div class="plan-fit-stats">${stats.map((s) => `<span>${s}</span>`).join('')}</div>
    <ul class="plan-fit-caveats meter-muted">${f.caveats.map((c) => `<li>${escapeHtml(c)}</li>`).join('')}</ul>
  </div>`;
}

export function renderMeter(a: MeterAudit, fit: PlanFit | null = null): string {
  const card = fit ? renderPlanFitCard(fit) : '';
  if (a.weeks.length === 0) {
    return `
<div class="single-col">${card}
  <div class="card">
    <div class="label">Meter audit</div>
    <div class="hero">No weekly readings yet.</div>
    <p class="meter-muted">The daemon records your Claude subscription limits every few minutes. The audit needs at least one week of them.</p>
  </div>
</div>`;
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
<div class="single-col meter-page">${card}
  <div class="card">
    <div class="label">Meter audit · estimated, at API prices</div>
    <div class="hero">What a point of the weekly limit bought</div>
    ${finding}
    <div class="meter-scroll">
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
  </div>
</div>`;
}
