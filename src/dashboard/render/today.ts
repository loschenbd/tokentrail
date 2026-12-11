import type { TodayVM } from '../data/today.js';
import type { DayTrail } from '../data/day-trail.js';
import type { TodayFigures } from '../data/today-figures.js';
import { escapeHtml, jsonForScriptTag } from './shell.js';
import { renderProjectRows } from './project-rows.js';
import { honestCount, notFetched } from './honest.js';
import { receiptLink, sessionReceiptHref } from './receipt.js';
import { renderFigures, renderMasthead, renderTrailCard, type DeckTop } from './today-head.js';
import type { BurnPathsPayload, HourBurnPayload } from '../client/payload-types.js';

/** The top of the page: the day in a sentence, its figures and its trail. */
export type TodayHead = { trail: DayTrail; figures: TodayFigures; now: Date };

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
<div class="layout">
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
    <div class="card">
      <div class="label">Shipped today</div>
      ${renderShipped(vm.shipped)}
    </div>

    <div class="card">
      <div class="label">Findings</div>
      ${vm.anomalies.length === 0 ? '<div class="muted">No anomalies today.</div>' : renderAnomalies(vm.anomalies)}
      ${vm.anomalies.length > 0 ? '<div class="footer-link"><a href="/findings">See all →</a></div>' : ''}
    </div>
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

function renderShipped(shipped: TodayVM['shipped']): string {
  const k = shipped.knowledge ?? { commits: null, prs: null };
  if (shipped.prCount === 0 && shipped.commitCount === 0) {
    if (k.commits?.kind === 'not-fetched') {
      return `<div class="muted">Today's commits ${notFetched(k.commits.reason, 'not fetched yet')}</div>`;
    }
    if (k.commits?.kind === 'not-recorded') return `<div class="muted">${escapeHtml(`Not recorded: ${k.commits.reason}`)}</div>`;
    return '<div class="muted">Nothing shipped yet — the trail\'s still being walked.</div>';
  }
  const head = `<div class="kicker">${honestCount(shipped.prCount, k.prs)} PR${shipped.prCount === 1 ? '' : 's'} · ${honestCount(shipped.commitCount, k.commits)} commit${shipped.commitCount === 1 ? '' : 's'}</div>`;
  const rows = shipped.items
    .map((i) =>
      i.kind === 'pr'
        ? `<div class="pr-row"><span class="muted">${escapeHtml(i.state ?? 'pr')}</span> <span class="subject">${escapeHtml(i.title)}</span></div>`
        : `<div class="commit-row"><span class="subject">${escapeHtml(i.title)}</span></div>`
    )
    .join('');
  return head + rows;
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

function renderAnomalies(items: TodayVM['anomalies']): string {
  return items
    .slice(0, 5)
    .map(
      (a) =>
        `<div class="anomaly-row"><span class="anomaly-date">${escapeHtml(a.date)}</span><span class="anomaly-reason">${escapeHtml(a.reason)}</span></div>`
    )
    .join('');
}
