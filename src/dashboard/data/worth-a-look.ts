import type DatabaseType from 'better-sqlite3';
import {
  hiddenFeatureKeys,
  anomalyVisiblePredicate,
  shownAnomalyPredicate,
  SET_ASIDE_ANOMALY,
} from '../lib/hidden-projects.js';
import { anomalyState, fixFor, type AnomalyState } from '../../services/anomalies.js';
import type { Severity } from '../../../config/anomaly.js';

export type WorthALookVM = {
  showDismissed: boolean;
  // Dismissed or snoozed, and not settled.
  dismissedCount: number;
  items: Array<{
    id: number;
    kind: string;
    date: string;
    featureKey: string | null;
    sessionId: string | null;
    amount: number;
    reason: string;
    multiplier: number;
    dismissed: boolean;
    snoozedUntil: string | null;
    severity: Severity;
    state: AnomalyState;
    // Mechanical waste only: what a mechanical fix would have saved.
    extraUsd: number | null;
    fix: string | null;
    // The sessions behind a finding that spans several (cache rebuilds), costliest first.
    sessions: string[];
    // Its kind is muted: the menu bar and Today leave it out.
    muted: boolean;
  }>;
};

export type BuildWorthALookOptions = {
  showDismissed: boolean;
  hidden?: string[];
  // settings.json mutedAnomalyKinds.
  muted?: string[];
  now?: Date;
};

type Row = {
  id: number;
  kind: string;
  date: string;
  featureKey: string | null;
  sessionId: string | null;
  amount: number;
  multiplier: number;
  reason: string;
  dismissedInt: number;
  snoozedUntil: string | null;
  severity: Severity | null;
  extraUsd: number | null;
  evidenceJson: string | null;
  first_seen_at: string | null;
  raised_at: string | null;
  reopened_at: string | null;
  resolved_at: string | null;
};

export function buildWorthALook(
  db: DatabaseType.Database,
  opts: BuildWorthALookOptions = { showDismissed: false }
): WorthALookVM {
  const hiddenKeys = hiddenFeatureKeys(db, opts.hidden ?? []);
  const visibleSql = anomalyVisiblePredicate(hiddenKeys);
  const now = opts.now ?? new Date();
  const muted = new Set(opts.muted ?? []);

  const dismissedCount = (db
    .prepare(`SELECT COUNT(*) AS n FROM anomalies WHERE ${SET_ASIDE_ANOMALY} AND resolved_at IS NULL AND ${visibleSql}`)
    .get() as { n: number }).n;

  // Active rows always; dismissed and snoozed rows only when requested.
  // ORDER BY `dismissedInt ASC` puts active (0) before set-aside (1) and
  // tie-breaks by date desc then multiplier desc within each group.
  const whereClause = `WHERE ${shownAnomalyPredicate(hiddenKeys, { includeDismissed: opts.showDismissed })}`;
  const rows = db
    .prepare(`
      SELECT id, kind, date,
             feature_key AS featureKey,
             session_id  AS sessionId,
             ROUND(amount, 2)     AS amount,
             ROUND(multiplier, 2) AS multiplier,
             reason,
             CASE WHEN ${SET_ASIDE_ANOMALY} THEN 1 ELSE 0 END AS dismissedInt,
             snoozed_until AS snoozedUntil,
             severity,
             extra_usd     AS extraUsd,
             evidence_json AS evidenceJson,
             first_seen_at, raised_at, reopened_at, resolved_at
      FROM anomalies
      ${whereClause}
      ORDER BY dismissedInt ASC, date DESC, multiplier DESC
    `)
    .all() as Row[];

  const evidenceOf = (r: Row): Record<string, unknown> | null =>
    r.evidenceJson ? (JSON.parse(r.evidenceJson) as Record<string, unknown>) : null;
  const sessionsOf = (ev: Record<string, unknown> | null): string[] =>
    Array.isArray(ev?.sessions)
      ? (ev.sessions as Array<{ sessionId?: unknown }>).map((s) => s.sessionId).filter((s): s is string => typeof s === 'string')
      : [];

  return {
    showDismissed: opts.showDismissed,
    dismissedCount,
    items: rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      date: r.date,
      featureKey: r.featureKey,
      sessionId: r.sessionId,
      amount: r.amount,
      reason: r.reason,
      multiplier: r.multiplier,
      dismissed: r.dismissedInt === 1,
      snoozedUntil: r.snoozedUntil !== null && Date.parse(r.snoozedUntil) > now.getTime() ? r.snoozedUntil : null,
      severity: r.severity ?? 'low',
      state: anomalyState(r, now),
      extraUsd: r.extraUsd,
      fix: fixFor(r.kind, evidenceOf(r)),
      sessions: sessionsOf(evidenceOf(r)),
      muted: muted.has(r.kind),
    })),
  };
}
