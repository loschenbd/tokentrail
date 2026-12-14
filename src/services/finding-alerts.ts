import type DatabaseType from 'better-sqlite3';
import type { AnomalyKind } from '../../config/anomaly.js';
import { currentAnomalyPredicate } from '../dashboard/lib/hidden-projects.js';

// Findings worth a notification, worked out by the daemon so the menu-bar
// app only has to remember what it has shown. Each alert is one change in a
// finding's life (services/anomalies-db.ts): first seen, grown more
// severe, or back after it settled. Its id names that change, so a client
// notifies once per id; the app also waits an hour between notifications
// and folds what arrives meanwhile into one.
//
// Only what the menu bar counts (currentAnomalyPredicate): medium or high,
// not muted, dismissed, snoozed, settled or on a hidden project. Only fresh
// changes: one older than a day is old news, and the menu shows it anyway.
//
// The copy is private on purpose: a notification can show on a shared
// screen or a locked one, so it names the kind and severity only, never a
// dollar figure, a project, a session or the finding's reason.

export const FINDING_ALERT_FRESH_HOURS = 24;

// Every kind needs a label, so none reaches a notification as a bare id.
export const FINDING_LABELS: Record<AnomalyKind, string> = {
  spike_day: 'A spending spike',
  burning_feature: 'A fast-burning feature',
  hot_session: 'A costly session',
  runaway_agent: 'A runaway agent',
  meter_drift: 'Meter drift',
  cache_rebuild: 'Cache rebuilds',
  retry_loop: 'Retry loops',
};

export type FindingAlertEvent = 'new' | 'raised' | 'reopened';

export type FindingAlert = {
  // `<anomaly id>:<event>:<when>`: one per change.
  id: string;
  event: FindingAlertEvent;
  severity: 'medium' | 'high';
  title: string;
  body: string;
};

const TITLES: Record<FindingAlertEvent, string> = {
  new: 'New finding',
  raised: 'A finding grew',
  reopened: 'A finding is back',
};

type Row = {
  id: number;
  kind: AnomalyKind;
  severity: 'medium' | 'high';
  first_seen_at: string | null;
  raised_at: string | null;
  reopened_at: string | null;
};

export function findingAlerts(
  db: DatabaseType.Database,
  opts: { hiddenKeys: string[]; muted: string[]; now: Date },
): FindingAlert[] {
  const rows = db
    .prepare(`SELECT id, kind, severity, first_seen_at, raised_at, reopened_at FROM anomalies
              WHERE ${currentAnomalyPredicate(opts.hiddenKeys, opts.muted, opts.now)}`)
    .all() as Row[];
  const since = opts.now.getTime() - FINDING_ALERT_FRESH_HOURS * 3_600_000;
  const out: Array<FindingAlert & { at: string }> = [];
  for (const r of rows) {
    // The latest change wins. The stamps share one ISO format, so they
    // compare as strings.
    const changes: Array<[FindingAlertEvent, string | null]> = [
      ['new', r.first_seen_at],
      ['raised', r.raised_at],
      ['reopened', r.reopened_at],
    ];
    let event: FindingAlertEvent | null = null;
    let at = '';
    for (const [e, t] of changes) {
      if (t !== null && t > at) [event, at] = [e, t];
    }
    if (event === null || Date.parse(at) < since) continue;
    const label = FINDING_LABELS[r.kind] ?? 'A finding';
    out.push({
      id: `${r.id}:${event}:${at}`,
      event,
      severity: r.severity,
      title: TITLES[event],
      body: event === 'raised' ? `${label} is now ${r.severity} severity.` : `${label}, ${r.severity} severity.`,
      at,
    });
  }
  out.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  return out.map(({ at: _at, ...a }) => a);
}
