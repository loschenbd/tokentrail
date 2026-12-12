import type { TodayVM } from '../data/today.js';
import type { DayTrail } from '../data/day-trail.js';
import type { TodayFigures } from '../data/today-figures.js';
import type { PrCost, RailFindings } from '../data/today-rail.js';
import { escapeHtml, jsonForScriptTag } from './shell.js';
import { renderProjectRows } from './project-rows.js';
import { receiptLink, sessionReceiptHref } from './receipt.js';
import { renderFigures, renderMasthead, renderTrailCard, type DeckTop } from './today-head.js';
import { renderRailFindings, renderShippedToday } from './today-rail.js';
import type { BurnPathsPayload, HourBurnPayload } from '../client/payload-types.js';

/** The right-hand rail: Running now (already rendered, as /fragment/running
 *  serves it), the findings worth a look, and each merged PR's cost. */
export type TodayRail = { running: string; findings: RailFindings; costs: ReadonlyMap<string, PrCost> };

/** The top of the page (the day in a sentence, its figures and its trail)
 *  and the rail beside it. */
export type TodayHead = { trail: DayTrail; figures: TodayFigures; now: Date; rail: TodayRail };

/** Today's biggest project, and its biggest feature when that has a real name. */
export function deckTop(vm: TodayVM): DeckTop | null {
  const p = vm.topProjects[0];
  if (!p || vm.todayUsd <= 0) return null;
  const features = vm.projectFeatureMix.find((m) => m.projectKey === p.key)?.features ?? [];
  const f = [...features].sort((a, b) => b.totalUsd - a.totalUsd)[0];
  const named = f && !/^(unattributed|main|master|other)$/i.test(f.name.trim()) && f.name.trim() !== p.name;
  return { project: p.name, feature: named ? f.name.trim() : null, share: p.totalUsd / vm.todayUsd };
}

export function renderToday(vm: TodayVM, head: TodayHead): string {
  if (isEmpty(vm)) return renderEmptyState();
  return `
${renderMasthead(head.trail, head.now, deckTop(vm))}
${renderFigures(head.trail, head.figures, head.now)}
<div class="layout today-layout">
  <section class="main-col">
    ${renderTrailCard(head.trail, renderHourBars(vm))}

    <div class="card">
      <div class="label">Today's burn paths</div>
      ${renderProjectRows(vm.topProjects, { staticFill: true, emptyMessage: 'No project activity today.', days: 1 })}
    </div>

    <div class="card">
      <div class="label">Sessions today · ${vm.sessions.length}</div>
      ${renderSessions(vm.sessions)}
    </div>
  </section>

  <aside class="side-col">
    <div id="running-slot" class="running-slot">${head.rail.running}</div>
    ${renderRailFindings(head.rail.findings)}
    ${renderShippedToday(vm.shipped, head.rail.costs)}
  </aside>
</div>
<script type="application/json" id="burn-paths-data">${jsonForScriptTag(vm.projectFeatureMix satisfies BurnPathsPayload)}</script>
<script type="application/json" id="hour-burn-data">${jsonForScriptTag(vm.hourly.filter((h) => h.usd > 0) satisfies HourBurnPayload)}</script>
  `;
}

// The trail card's "By hour" view: each hour's spend, stacked by project.
function renderHourBars(vm: TodayVM): string {
  const max = Math.max(...vm.hourly.map((h) => h.usd), 0.01);
  const bars = vm.hourly
    .map((h) => {
      // Column height encodes the hour's total; each stacked segment is a
      // project, sized by its share of the hour and painted its project color
      // (segments arrive sorted desc, biggest sits at the base via column-reverse).
      const colHeight = Math.round((h.usd / max) * 100);
      const segs =
        h.usd > 0 && h.projects.length > 0
          ? h.projects
              .map((p) => `<span class="hour-seg" style="flex:${p.usd};background:${p.color}"></span>`)
              .join('')
          : '';
      return `<div class="hour-bar" data-hour="${h.hour}"><div class="hour-col" style="height:${colHeight}%">${segs}</div></div>`;
    })
    .join('');
  return `<div class="strip">
  <div class="hour-bars">${bars}</div>
  <div class="hour-labels"><span>00:00</span><span>03:00</span><span>06:00</span><span>09:00</span><span>12:00</span><span>15:00</span><span>18:00</span><span>21:00</span></div>
</div>`;
}

function renderSessions(items: TodayVM['sessions']): string {
  if (items.length === 0) return '<div class="muted">No sessions yet today.</div>';
  return items
    .map((s) => {
      const title = s.featureKey
        ? `<a href="/feature/${encodeURIComponent(s.featureKey)}">${escapeHtml(s.title)}</a>`
        : escapeHtml(s.title);
      return `<div class="session-row">
        <span class="session-time">${s.startedAt}–${s.endedAt}</span>
        <span class="session-title">${title} <span class="muted">· ${escapeHtml(s.projectName)}</span></span>
        <span class="session-amt">${receiptLink(sessionReceiptHref(s.sessionId, { days: 1 }), `$${s.usd.toFixed(s.usd < 1 ? 2 : 0)}`)}</span>
      </div>`;
    })
    .join('');
}

function isEmpty(vm: TodayVM): boolean {
  return vm.todayUsd === 0 && vm.sessionsToday === 0 && vm.topProjects.length === 0;
}

function renderEmptyState(): string {
  return `
<div class="single-col">
<div class="card empty-state">
  <div class="hero">No trail today yet</div>
  <p>Nothing's been logged for today's date. Run a Claude Code session and
     refresh, or check <a href="/spend">Spend</a> for the longer trail.</p>
</div>
</div>
  `;
}
