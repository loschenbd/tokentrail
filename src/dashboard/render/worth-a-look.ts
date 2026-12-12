import type { WorthALookVM } from '../data/worth-a-look.js';
import { ANOMALY_KINDS } from '../../../config/anomaly.js';
import { SUBMIT_ON_CHANGE, escapeHtml } from './shell.js';

export function renderWorthALook(vm: WorthALookVM): string {
  const activeCount = vm.items.filter((i) => !i.dismissed).length;

  // Toggle: a GET form that posts back to the same page with ?showDismissed.
  // A plain checkbox that submits as it changes; the router swaps the page in.
  const toggleChecked = vm.showDismissed ? ' checked' : '';
  const toggleHtml = `
    <form method="get" action="/findings" class="show-dismissed-toggle">
      <label>
        <input type="checkbox" name="showDismissed" value="1"${toggleChecked} onchange="${SUBMIT_ON_CHANGE}">
        Show dismissed (${vm.dismissedCount})
      </label>
    </form>
  `;

  if (vm.items.length === 0) {
    const headline = vm.showDismissed
      ? 'Trail is calm — no anomalies recorded.'
      : 'Trail is calm — no active anomalies.';
    return `
<div class="single-col">
  <div class="card">
    <div class="row-between">
      <div class="label">Findings</div>
      ${toggleHtml}
    </div>
    <div class="hero">${escapeHtml(headline)}</div>
  </div>
</div>
    `;
  }

  const rows = vm.items.map((a) => renderRow(a)).join('');
  const summary = vm.showDismissed
    ? `${activeCount} active · ${vm.dismissedCount} dismissed`
    : `${activeCount} active`;

  return `
<div class="single-col">
  <div class="card">
    <div class="row-between">
      <div class="label">Findings · ${summary}</div>
      ${toggleHtml}
    </div>
    ${rows}
  </div>
</div>
  `;
}

function renderRow(a: WorthALookVM['items'][number]): string {
  const href = a.featureKey
    ? `/feature/${encodeURIComponent(a.featureKey)}`
    : a.kind === 'meter_drift' ? '/limits' : null;
  const sessionLink = (id: string) =>
    `<a class="sha" href="/session/${encodeURIComponent(id)}">${escapeHtml(id.slice(0, 8))}…</a>`;
  const sessions = a.sessions.length > 0 ? a.sessions : a.sessionId ? [a.sessionId] : [];
  const target = href
    ? `<a href="${escapeHtml(href)}">${escapeHtml(a.featureKey ?? 'meter audit')}</a>`
    : sessions.slice(0, 3).map(sessionLink).join(' ');
  const dismissedClass = a.dismissed ? ' dismissed' : '';
  // Severity and where it is in its life, under the kind: "high · new".
  const status = [
    a.severity,
    a.state === 'ongoing' ? null : a.state,
    a.muted ? 'muted' : null,
    a.snoozedUntil ? `snoozed to ${a.snoozedUntil.slice(0, 10)}` : null,
  ]
    .filter(Boolean)
    .join(' · ');
  const fix = a.fix ? `<br><span class="muted">${escapeHtml(a.fix)}</span>` : '';
  return `
    <div class="anomaly-row anomaly-full${dismissedClass}" data-anomaly-id="${a.id}" data-severity="${a.severity}">
      <span class="anomaly-date">${escapeHtml(a.date)}</span>
      <span class="anomaly-kind">${escapeHtml(a.kind)}<br>${escapeHtml(status)}</span>
      <span class="anomaly-target">${target}</span>
      <span class="anomaly-reason">${escapeHtml(a.reason)}${fix}</span>
      <span class="anomaly-actions">${actionsFor(a)}</span>
    </div>
  `;
}

// Dismiss, snooze or restore this finding; mute or unmute its kind. A
// set-aside row (dismissed or snoozed) only comes back: restore clears both.
function actionsFor(a: WorthALookVM['items'][number]): string {
  const kind = escapeHtml(a.kind);
  const button = (action: string, label: string, title: string, extra = '') =>
    `<button type="button" class="anomaly-action" data-action="${action}"${extra} title="${escapeHtml(title)}">${label}</button>`;
  const own = a.dismissed
    ? [button('restore', 'restore', 'Bring it back to the active list')]
    : [
        button('dismiss', 'dismiss', 'Set it aside for good; Show dismissed brings it back'),
        button('snooze', 'snooze 7d', 'Hide it for 7 days; it comes back on its own'),
      ];
  // Only today's kinds can be muted; a row from an older version's kind can't.
  if (!(ANOMALY_KINDS as readonly string[]).includes(a.kind)) return own.join('');
  const kindAction = a.muted
    ? button('unmute', 'unmute kind', `Count ${a.kind} findings in the menu bar and Today again`, ` data-kind="${kind}"`)
    : button('mute', 'mute kind', `Leave every ${a.kind} finding out of the menu bar, Today and notifications`, ` data-kind="${kind}"`);
  return [...own, kindAction].join('');
}
