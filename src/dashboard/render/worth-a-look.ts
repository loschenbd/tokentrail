// Findings: what the checks turned up, grouped by how actionable it is (Fix
// now, Habits, FYI), the most at stake first. Each finding says what
// happened, what it's worth, the rule that fired and what to do; the page
// says when the checks last ran, so "calm" can't mean "not running". When the
// trail itself isn't keeping up, that comes first.
import { FINDING_GROUPS, type FindingGroup } from '../../../config/anomaly.js';
import { groupFindings, type WorthALookItem, type WorthALookVM } from '../data/worth-a-look.js';
import type { TrailHealth } from '../lib/trail-health.js';
import { GROUP_NAMES } from '../lib/finding-words.js';
import { money } from '../ui/day-trail-svg.js';
import { html, raw, type SafeHtml } from '../ui/html.js';
import { renderFindingRow } from './finding-row.js';
import { SUBMIT_ON_CHANGE } from './shell.js';

/** A group shows this many, and folds the rest. */
export const FINDINGS_SHOWN = 5;

const GROUP_WHAT: Record<FindingGroup, string> = {
  fix: 'Something keeps failing and costs money each time. A change today stops it.',
  habit: 'A way of working that costs money again and again.',
  fyi: 'Spend moved. Nothing is broken, and it may be work worth doing.',
};

const GROUP_EMPTY: Record<FindingGroup, string> = {
  fix: 'Nothing to fix.',
  habit: 'No habit stands out.',
  fyi: 'Spend is close to usual.',
};

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
const dollars = (n: number): string => (n < 100 ? money(n, n % 1 !== 0) : money(n));
const savedBy = (items: readonly WorthALookItem[]): number => items.reduce((s, i) => s + (i.extraUsd ?? 0), 0);

const clock = (d: Date): string => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;

/** "Checked at 14:20", "Checked 9 Dec, 14:20", or that the checks haven't run. */
export function checkedText(iso: string | null, now: Date): string {
  const t = iso ? new Date(iso) : null;
  if (!t || Number.isNaN(t.getTime())) return 'Not checked yet';
  if (t.toDateString() === now.toDateString()) return `Checked at ${clock(t)}`;
  return `Checked ${t.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}, ${clock(t)}`;
}

function listWords(parts: string[]): string {
  if (parts.length <= 1) return parts.join('');
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

function headline(g: ReturnType<typeof groupFindings>): string {
  const parts: string[] = [];
  if (g.fix.length > 0) parts.push(`${g.fix.length} to fix now`);
  if (g.habit.length > 0) parts.push(`${plural(g.habit.length, 'habit')} worth changing`);
  if (g.fyi.length > 0) parts.push(`${plural(g.fyi.length, 'change')} in spend to know about`);
  if (parts.length === 0) return 'The trail is calm.';
  const s = listWords(parts);
  return `${s.charAt(0).toUpperCase()}${s.slice(1)}.`;
}

function deck(g: ReturnType<typeof groupFindings>, vm: WorthALookVM): string {
  const open = g.fix.length + g.habit.length + g.fyi.length;
  if (open === 0) {
    return vm.checkedAt
      ? 'No findings are open. The checks run each time the ledger is rolled up.'
      : 'The checks run with the first rollup; nothing has been checked yet.';
  }
  const saved = savedBy([...g.fix, ...g.habit]);
  const save = saved > 0 ? `A mechanical fix would have saved about ${dollars(saved)}. ` : '';
  return `${save}Each finding says which rule fired. Snooze one for a week, or dismiss it if it was expected.`;
}

/** The trail's own problems, worst first, when there are any. */
function healthBlock(health: TrailHealth | null | undefined): SafeHtml | null {
  const issues = health?.issues ?? [];
  if (issues.length === 0) return null;
  return html`<section class="card health-block" id="trail-health" aria-labelledby="th-h" data-state="${health!.state}">
  <h2 class="label" id="th-h">Trail health</h2>
  ${issues.map((i) => html`<div class="health-issue" data-level="${i.level}">
    <span class="t">${i.label}</span>
    <span class="d">${i.detail}</span>
    ${i.fix ? html`<span class="d fx"><b>Fix:</b> ${i.fix}</span>` : null}
  </div>`)}
</section>`;
}

function fold(rows: readonly WorthALookItem[]): SafeHtml {
  const head = rows.slice(0, FINDINGS_SHOWN);
  const tail = rows.slice(FINDINGS_SHOWN);
  return html`${head.map(renderFindingRow)}${tail.length > 0
    ? html`<button class="tail-toggle" type="button" data-tail-toggle aria-expanded="false"><span class="tail-toggle-label">+ ${tail.length} more</span><span class="tail-toggle-caret">›</span></button>
<div class="tail-body" hidden>${tail.map(renderFindingRow)}</div>`
    : null}`;
}

function groupSection(group: FindingGroup, rows: readonly WorthALookItem[]): SafeHtml {
  const id = `fg-${group}`;
  const saved = group === 'fyi' ? 0 : savedBy(rows);
  const sum = rows.length === 0
    ? null
    : saved > 0
      ? html`<span class="fg-sum"><span class="num">~${dollars(saved)}</span> a fix would have saved</span>`
      : html`<span class="fg-sum">${plural(rows.length, 'finding')}</span>`;
  return html`<section class="card fgroup" data-group="${group}" aria-labelledby="${id}">
  <div class="rail-h"><h2 id="${id}">${GROUP_NAMES[group]}</h2>${sum}</div>
  <p class="fg-what">${GROUP_WHAT[group]}</p>
  ${rows.length === 0 ? html`<p class="muted fg-empty">${GROUP_EMPTY[group]}</p>` : fold(rows)}
</section>`;
}

export function renderWorthALook(vm: WorthALookVM, opts: { health?: TrailHealth | null; now?: Date } = {}): string {
  const now = opts.now ?? new Date();
  const g = groupFindings(vm.items);
  // A GET form back to this page; the router swaps the page in as it changes.
  const toggle = html`<form method="get" action="/findings" class="show-dismissed-toggle">
    <label><input type="checkbox" name="showDismissed" value="1"${raw(vm.showDismissed ? ' checked' : '')} onchange="${SUBMIT_ON_CHANGE}"> Show dismissed (${vm.dismissedCount})</label>
  </form>`;
  const setAside = vm.showDismissed && g.setAside.length > 0
    ? html`<section class="card fgroup" data-group="set-aside" aria-labelledby="fg-aside">
  <div class="rail-h"><h2 id="fg-aside">Set aside</h2><span class="fg-sum">${plural(g.setAside.length, 'finding')}</span></div>
  <p class="fg-what">Dismissed or snoozed. Restore one to bring it back.</p>
  ${g.setAside.map(renderFindingRow)}
</section>`
    : null;
  return html`<div class="findings-page"${raw(vm.showDismissed ? ' data-show-dismissed="1"' : '')}>
<div class="mast find-mast">
  <p class="meta">${checkedText(vm.checkedAt, now)} <span class="est">estimated</span></p>
  <h1>${headline(g)}</h1>
  <p class="deck">${deck(g, vm)}</p>
</div>
${healthBlock(opts.health)}
<div class="find-tools">${toggle}</div>
<div class="fgroups">
${FINDING_GROUPS.map((k) => groupSection(k, g[k]))}
${setAside}
</div>
</div>`.toString();
}
