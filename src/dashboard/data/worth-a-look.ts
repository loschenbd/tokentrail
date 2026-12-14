import type DatabaseType from 'better-sqlite3';
import {
  hiddenFeatureKeys,
  anomalyVisiblePredicate,
  shownAnomalyPredicate,
  setAsideAnomaly,
} from '../lib/hidden-projects.js';
import { anomalyState, fixFor, type AnomalyState } from '../../services/anomalies.js';
import { FINDINGS_CHECKED_KEY } from '../../services/anomalies-db.js';
import { CURRENT_DAYS, type FindingGroup, type Severity } from '../../../config/anomaly.js';
import { findingGroup, impactUsd } from '../lib/finding-words.js';

export type WorthALookItem = {
  id: number;
  kind: string;
  date: string;
  featureKey: string | null;
  sessionId: string | null;
  amount: number;
  // What the amount was compared with: a usual day, week, session or run.
  baseline: number;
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
  // The stored evidence, read back (sessions, counts, the run's brief).
  evidence: Record<string, unknown> | null;
  // Its kind is muted: the menu bar and Today leave it out.
  muted: boolean;
  // Fix now, Habits or FYI.
  group: FindingGroup;
  // The dollars it's ranked on (finding-words impactUsd).
  impactUsd: number;
  // Dated within CURRENT_DAYS, or raised or reopened within them: still going on.
  current: boolean;
};

export type WorthALookVM = {
  showDismissed: boolean;
  // Dismissed or snoozed, and not settled.
  dismissedCount: number;
  // When the checks last ran (ISO), or null before the first.
  checkedAt: string | null;
  items: WorthALookItem[];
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
  baseline: number | null;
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

/** yyyy-mm-dd in local time. */
const localDay = (d: Date): string =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

export function buildWorthALook(
  db: DatabaseType.Database,
  opts: BuildWorthALookOptions = { showDismissed: false }
): WorthALookVM {
  const hiddenKeys = hiddenFeatureKeys(db, opts.hidden ?? []);
  const visibleSql = anomalyVisiblePredicate(hiddenKeys);
  const now = opts.now ?? new Date();
  const muted = new Set(opts.muted ?? []);

  const dismissedCount = (db
    .prepare(`SELECT COUNT(*) AS n FROM anomalies WHERE ${setAsideAnomaly(now)} AND resolved_at IS NULL AND ${visibleSql}`)
    .get() as { n: number }).n;
  const checkedAt = (db.prepare(`SELECT value FROM app_meta WHERE key = ?`).get(FINDINGS_CHECKED_KEY) as { value: string } | undefined)?.value ?? null;

  // Active rows always; dismissed and snoozed rows only when requested.
  // ORDER BY `dismissedInt ASC` puts active (0) before set-aside (1) and
  // tie-breaks by date desc then multiplier desc within each group.
  const whereClause = `WHERE ${shownAnomalyPredicate(hiddenKeys, { includeDismissed: opts.showDismissed, now })}`;
  const rows = db
    .prepare(`
      SELECT id, kind, date,
             feature_key AS featureKey,
             session_id  AS sessionId,
             ROUND(amount, 2)     AS amount,
             baseline,
             ROUND(multiplier, 2) AS multiplier,
             reason,
             CASE WHEN ${setAsideAnomaly(now)} THEN 1 ELSE 0 END AS dismissedInt,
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

  const evidenceOf = (r: Row): Record<string, unknown> | null => {
    if (!r.evidenceJson) return null;
    try {
      const v = JSON.parse(r.evidenceJson) as unknown;
      return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };
  const sessionsOf = (ev: Record<string, unknown> | null): string[] =>
    Array.isArray(ev?.sessions)
      ? (ev.sessions as Array<{ sessionId?: unknown } | null>).map((s) => s?.sessionId).filter((s): s is string => typeof s === 'string')
      : [];
  const fromDay = localDay(new Date(now.getTime() - (CURRENT_DAYS - 1) * 86_400_000));
  const since = now.getTime() - CURRENT_DAYS * 86_400_000;
  const recent = (iso: string | null) => iso !== null && Date.parse(iso) >= since;

  return {
    showDismissed: opts.showDismissed,
    dismissedCount,
    checkedAt,
    items: rows.map((r) => {
      const evidence = evidenceOf(r);
      const baseline = r.baseline ?? 0;
      return {
        id: r.id,
        kind: r.kind,
        date: r.date,
        featureKey: r.featureKey,
        sessionId: r.sessionId,
        amount: r.amount,
        baseline,
        reason: r.reason,
        multiplier: r.multiplier,
        dismissed: r.dismissedInt === 1,
        snoozedUntil: r.snoozedUntil !== null && Date.parse(r.snoozedUntil) > now.getTime() ? r.snoozedUntil : null,
        severity: r.severity ?? 'low',
        state: anomalyState(r, now),
        extraUsd: r.extraUsd,
        fix: fixFor(r.kind, evidence),
        sessions: sessionsOf(evidence),
        evidence,
        muted: muted.has(r.kind),
        group: findingGroup(r.kind),
        impactUsd: impactUsd({ kind: r.kind, amount: r.amount, baseline, extraUsd: r.extraUsd }),
        current: r.date.slice(0, 10) >= fromDay || recent(r.raised_at) || recent(r.reopened_at),
      };
    }),
  };
}

export type FindingGroups = Record<FindingGroup, WorthALookItem[]> & {
  // Dismissed or snoozed, shown only with Show dismissed.
  setAside: WorthALookItem[];
};

/**
 * The page's groups: Fix now, Habits and FYI, each with what's still going
 * on first, then the dollars at stake, then the latest. Set-aside findings
 * wait apart at the end.
 */
export function groupFindings(items: readonly WorthALookItem[]): FindingGroups {
  const out: FindingGroups = { fix: [], habit: [], fyi: [], setAside: [] };
  const ranked = [...items].sort((a, b) =>
    Number(b.current) - Number(a.current)
    || b.impactUsd - a.impactUsd
    || b.date.localeCompare(a.date)
    || b.multiplier - a.multiplier
    || a.id - b.id);
  for (const i of ranked) (i.dismissed ? out.setAside : out[i.group]).push(i);
  return out;
}
