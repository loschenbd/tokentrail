import type { TodayVM } from '../data/today.js';
import type { DayTrail } from '../data/day-trail.js';
import type { TodayFigures } from '../data/today-figures.js';
import type { PrCost, RailFindings } from '../data/today-rail.js';
import type { BuiltTab, WhatItBuilt } from '../data/what-it-built.js';
import { escapeHtml } from './shell.js';
import { receiptLink, sessionReceiptHref } from './receipt.js';
import { renderFigures, renderMasthead, renderTrailCard, type DeckTop, type Stall } from './today-head.js';
import { renderLedgerEmpty } from './ledger-empty.js';
import { renderRailFindings, renderShippedToday } from './today-rail.js';
import { renderWhatItBuilt } from './what-it-built.js';
import { tipAttr, type ChartTip } from '../ui/chart-tip.js';
import { money } from '../ui/day-trail-svg.js';
import { paint, themed } from '../lib/feature-colors.js';

/** The right-hand rail: Running now (already rendered, as /fragment/running
 *  serves it), the findings worth a look, and each merged PR's cost. */
export type TodayRail = { running: string; findings: RailFindings; costs: ReadonlyMap<string, PrCost> };

/** The top of the page (the day in a sentence, its figures and its trail),
 *  what the day's spend built and which cut of it is open, and the rail. */
export type TodayHead = {
  trail: DayTrail;
  figures: TodayFigures;
  now: Date;
  built: { built: WhatItBuilt; by: BuiltTab };
  rail: TodayRail;
  /** Set when the trail's capture has stalled. */
  stall?: Stall | null;
};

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
  const quiet = isEmpty(vm);
  // Four ways to have nothing to show, each said as itself: an empty ledger
  // gets the onboarding (as Spend does); a quiet day keeps the figures and
  // says so; a stalled capture says so above the headline (renderMasthead);
  // and a dashboard that doesn't answer gets the service worker's last Today.
  if (quiet && head.figures.firstDate === null) return renderLedgerEmpty();
  const main = quiet
    ? renderQuietDay()
    : `${renderTrailCard(head.trail, renderHourBars(vm.hourly))}

    ${renderWhatItBuilt({ ...head.built, colors: vm.projectColors, prs: vm.shipped.knowledge?.prs ?? null })}

    <div class="card">
      <div class="label">Sessions today · ${vm.sessions.length}</div>
      ${renderSessions(vm.sessions)}
    </div>`;
  return `
${renderMasthead(head.trail, head.now, deckTop(vm), head.stall ?? null)}
${renderFigures(head.trail, head.figures, head.now)}
<div class="layout today-layout">
  <section class="main-col">
    ${main}
  </section>

  <aside class="side-col">
    <div id="running-slot" class="running-slot">${head.rail.running}</div>
    ${renderRailFindings(head.rail.findings)}
    ${renderShippedToday(vm.shipped, head.rail.costs)}
  </aside>
</div>
  `;
}

type Hour = TodayVM['hourly'][number];

/** Rows a by-hour tip lists projects in, after the hour's total. */
const HOUR_TIP_PROJECTS = 3;

/** A project hue as a tip's swatch, in the theme-following form its bar
 *  segment paints (themed): a palette variable, or light-dark() for a
 *  long-tail hue. Nothing for a colour that isn't one. */
function tipSwatch(hex: string): string | undefined {
  const t = themed(hex);
  return /^(var|light-dark)\(/.test(t) ? t : undefined;
}

const hourCost = (n: number) => (n > 0 && n < 0.01 ? '<$0.01' : money(n));
const share = (part: number, whole: number) => {
  const p = whole > 0 ? (part / whole) * 100 : 0;
  return p > 0 && p < 1 ? '<1%' : `${Math.round(p)}%`;
};

/** An hour's tip: when, its total, then its biggest projects with their swatches. Null for an hour with no spend. */
export function hourTip(h: Hour): ChartTip | null {
  if (!(h.usd > 0)) return null;
  const hh = (n: number) => `${String(n % 24).padStart(2, '0')}:00`;
  const projects = [...h.projects].sort((a, b) => b.usd - a.usd);
  const rows: NonNullable<ChartTip['rows']> = [[hourCost(h.usd), 'this hour']];
  for (const p of projects.slice(0, HOUR_TIP_PROJECTS)) {
    const sw = tipSwatch(p.color);
    const label = `${p.name} · ${share(p.usd, h.usd)}`;
    rows.push(sw ? [hourCost(p.usd), label, sw] : [hourCost(p.usd), label]);
  }
  const rest = projects.slice(HOUR_TIP_PROJECTS);
  const note = rest.length ? `+${rest.length} more: ${hourCost(rest.reduce((s, p) => s + p.usd, 0))}` : undefined;
  return { h: `${hh(h.hour)}–${hh(h.hour + 1)}`, rows, ...(note ? { note } : {}) };
}

// The trail card's "By hour" view: each hour's spend, stacked by project. One
// chart: each hour with spend is a mark whose tip says the hour.
export function renderHourBars(hourly: readonly Hour[]): string {
  const max = Math.max(...hourly.map((h) => h.usd), 0.01);
  const bars = hourly
    .map((h) => {
      // Column height encodes the hour's total; each stacked segment is a
      // project, sized by its share of the hour and painted its project color
      // (segments arrive sorted desc, biggest sits at the base via column-reverse).
      const colHeight = Math.round((h.usd / max) * 100);
      const segs =
        h.usd > 0 && h.projects.length > 0
          ? h.projects
              .map((p) => `<span class="hour-seg" style="flex:${p.usd};${paint('background', p.color)}"></span>`)
              .join('')
          : '';
      const tip = hourTip(h);
      return `<div class="hour-bar"${tip ? tipAttr(tip) : ''}><div class="hour-col" style="height:${colHeight}%">${segs}</div></div>`;
    })
    .join('');
  return `<div class="strip">
  <div class="hour-bars" data-chart role="group" aria-label="Today’s spend by hour">${bars}</div>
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

/** A day with nothing spent yet, in a ledger that has days before it. */
function renderQuietDay(): string {
  return `<div class="card quiet-day">
      <div class="label">Today's trail</div>
      <p>No Claude Code calls yet today. The trail starts with the first one; <a href="/spend">Spend</a> has the days before.</p>
    </div>`;
}
