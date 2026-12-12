import type DatabaseType from 'better-sqlite3';
import { ANOMALY, ROLLING_KINDS, SETTLED_KEEP_DAYS, SEVERITY_RANK, type Severity } from '../../config/anomaly.js';
import { agentRuns } from './agent-costs.js';
import { detectAnomalies, severityOf, type AnomalyInput, type DetectedAnomaly } from './anomalies.js';
import { rebuildCalls } from './context-costs.js';
import { retryLoops } from './retry-loops.js';
import { meterAudit } from './meter-audit.js';

/** app_meta key: when persistAnomalies last ran (ISO). */
export const FINDINGS_CHECKED_KEY = 'findings_checked_at';

// Pull the inputs detectAnomalies needs from feature_rollups + sessions, run
// detection, and record the result in the anomalies table (persistAnomalies).
export function computeAndPersistAnomalies(db: DatabaseType.Database, now: Date = new Date()): {
  active: number;
  preserved: number;
} {
  const input = buildAnomalyInput(db, now);
  return persistAnomalies(db, detectAnomalies(input), { now, weeklySpendUsd: weeklySpend(db) });
}

type StoredRow = {
  id: number;
  kind: string;
  date: string;
  feature_key: string | null;
  session_id: string | null;
  severity: string | null;
  resolved_at: string | null;
  dismissed_at: string | null;
};

/**
 * Record one rollup's detections. An anomaly keeps its row (and id) for as
 * long as it is detected:
 *   - first seen: inserted with first_seen_at;
 *   - seen again: updated, last_seen_at moves; raised_at when its severity rose;
 *   - not seen:   settled (resolved_at), cleared SETTLED_KEEP_DAYS later unless dismissed;
 *   - back again: reopened_at. A dismissed rolling finding returns when it
 *     reopens or rises; a dismissed day stays dismissed.
 * Rolling kinds (ROLLING_KINDS) are one row per kind and scope whose date
 * moves with the window; the rest are one row per day.
 */
export function persistAnomalies(
  db: DatabaseType.Database,
  detected: DetectedAnomaly[],
  opts: { now: Date; weeklySpendUsd: number }
): { active: number; preserved: number } {
  const now = opts.now.toISOString();
  const scope = (r: { kind: string; feature_key: string | null; session_id: string | null }) =>
    `${r.kind}\u0000${r.feature_key ?? ''}\u0000${r.session_id ?? ''}`;

  const tx = db.transaction(() => {
    const stored = db
      .prepare(`SELECT id, kind, date, feature_key, session_id, severity, resolved_at, dismissed_at FROM anomalies ORDER BY date DESC, id DESC`)
      .all() as StoredRow[];
    const byDay = new Map<string, StoredRow>();
    const byScope = new Map<string, StoredRow>();
    for (const r of stored) {
      byDay.set(`${scope(r)}\u0000${r.date}`, r);
      if (!byScope.has(scope(r))) byScope.set(scope(r), r);
    }

    const insert = db.prepare(`
      INSERT INTO anomalies (kind, date, feature_key, session_id, amount, baseline, multiplier, reason,
                             severity, extra_usd, evidence_json, first_seen_at, last_seen_at)
      VALUES (@kind, @date, @feature_key, @session_id, @amount, @baseline, @multiplier, @reason,
              @severity, @extra_usd, @evidence_json, @now, @now)
    `);
    const update = db.prepare(`
      UPDATE anomalies SET
        date = @date, amount = @amount, baseline = @baseline, multiplier = @multiplier, reason = @reason,
        severity = @severity, extra_usd = @extra_usd, evidence_json = @evidence_json,
        last_seen_at = @now, resolved_at = NULL,
        reopened_at = CASE WHEN @reopened THEN @now ELSE reopened_at END,
        raised_at   = CASE WHEN @raised THEN @now ELSE raised_at END,
        dismissed_at = CASE WHEN @undismiss THEN NULL ELSE dismissed_at END
      WHERE id = @id
    `);
    const seen = new Set<number>();
    for (const a of detected) {
      const severity = severityOf(a.impact_usd, opts.weeklySpendUsd);
      const rolling = ROLLING_KINDS.has(a.kind);
      const row = rolling ? byScope.get(scope(a)) : byDay.get(`${scope(a)}\u0000${a.date}`);
      const values = {
        kind: a.kind,
        date: a.date,
        feature_key: a.feature_key,
        session_id: a.session_id,
        amount: a.amount,
        baseline: a.baseline,
        multiplier: Number.isFinite(a.multiplier) ? a.multiplier : 9999,
        reason: a.reason,
        severity,
        extra_usd: a.extra_usd,
        evidence_json: a.evidence ? JSON.stringify(a.evidence) : null,
        now,
      };
      if (!row || seen.has(row.id)) {
        const id = Number(insert.run(values).lastInsertRowid);
        seen.add(id);
        continue;
      }
      seen.add(row.id);
      const reopened = row.resolved_at !== null;
      const raised = !reopened && SEVERITY_RANK[severity] > SEVERITY_RANK[(row.severity ?? 'low') as Severity];
      update.run({
        ...values,
        id: row.id,
        reopened: reopened ? 1 : 0,
        raised: raised ? 1 : 0,
        undismiss: rolling && row.dismissed_at !== null && (reopened || raised) ? 1 : 0,
      });
    }

    const settle = db.prepare(`UPDATE anomalies SET resolved_at = ? WHERE id = ?`);
    for (const r of stored) {
      if (!seen.has(r.id) && r.resolved_at === null) settle.run(now, r.id);
    }
    const keepFrom = new Date(opts.now.getTime() - SETTLED_KEEP_DAYS * 86_400_000).toISOString();
    db.prepare(`DELETE FROM anomalies WHERE resolved_at IS NOT NULL AND resolved_at < ? AND dismissed_at IS NULL`).run(keepFrom);
    // When the checks last ran, so the Findings page's "calm" can't mean "not running".
    db.prepare(
      `INSERT INTO app_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    ).run(FINDINGS_CHECKED_KEY, now);
  });
  tx();

  const active = (db.prepare(`SELECT COUNT(*) AS n FROM anomalies WHERE dismissed_at IS NULL AND resolved_at IS NULL`).get() as { n: number }).n;
  const preserved = (db.prepare(`SELECT COUNT(*) AS n FROM anomalies WHERE dismissed_at IS NOT NULL`).get() as { n: number }).n;
  return { active, preserved };
}

// A typical week's spend: the last four weeks' rollups, averaged.
function weeklySpend(db: DatabaseType.Database): number {
  const r = db
    .prepare(`SELECT COALESCE(SUM(total_cost_usd), 0) AS total FROM feature_rollups WHERE date >= date('now', 'localtime', '-27 days')`)
    .get() as { total: number };
  return r.total / 4;
}

function buildAnomalyInput(db: DatabaseType.Database, now: Date): AnomalyInput {
  // Daily totals: sum cost across all rollups per date.
  const dailyTotals = db
    .prepare(`SELECT date, SUM(total_cost_usd) AS total FROM feature_rollups GROUP BY date ORDER BY date`)
    .all() as Array<{ date: string; total: number }>;

  // Per-feature weekly: this-week (last 7 days) vs prior-week (8-14 days ago).
  const featureWeekly = db
    .prepare(`
      WITH bounds AS (
        SELECT date('now', '-13 days') AS prior_start,
               date('now', '-7 days')  AS prior_end,
               date('now', '-6 days')  AS this_start,
               date('now')             AS this_end
      )
      SELECT
        feature_key                                                                  AS featureKey,
        COALESCE(SUM(CASE WHEN date >= (SELECT prior_start FROM bounds) AND date <  (SELECT this_start FROM bounds) THEN total_cost_usd ELSE 0 END), 0) AS priorWeek,
        COALESCE(SUM(CASE WHEN date >= (SELECT this_start  FROM bounds) AND date <= (SELECT this_end   FROM bounds) THEN total_cost_usd ELSE 0 END), 0) AS thisWeek
      FROM feature_rollups
      GROUP BY feature_key
      HAVING thisWeek > 0 OR priorWeek > 0
    `)
    .all() as Array<{ featureKey: string; priorWeek: number; thisWeek: number }>;

  // Sessions: trailing 30 days, with cost + branch + override flag.
  // Note: e.branch is bare-column under GROUP BY; SQLite returns one arbitrary
  // branch per session, which is fine for the labeled-branch suppression check —
  // any matched branch is enough.
  const sessions = db
    .prepare(`
      SELECT
        s.session_id                                AS sessionId,
        date(s.first_seen_at)                       AS date,
        COALESCE(SUM(e.estimated_cost_usd), 0)      AS cost,
        e.branch                                    AS branch,
        CASE WHEN s.feature_override IS NOT NULL THEN 1 ELSE 0 END AS hasOverride
      FROM sessions s
      LEFT JOIN usage_events e ON e.session_id = s.session_id
      WHERE date(s.first_seen_at) >= date('now', '-30 days')
      GROUP BY s.session_id
    `)
    .all() as Array<{
      sessionId: string;
      date: string;
      cost: number;
      branch: string | null;
      hasOverride: 0 | 1;
    }>;

  // Labeled work-unit branches: any work_unit that came from a manual label
  // (i.e. feature_key matches a sessions.feature_override).
  const labeledRows = db
    .prepare(`
      SELECT DISTINCT branch
      FROM work_units
      WHERE feature_key IN (SELECT DISTINCT feature_override FROM sessions WHERE feature_override IS NOT NULL)
        AND branch IS NOT NULL
    `)
    .all() as Array<{ branch: string }>;
  const labeledWorkUnitBranches = new Set(labeledRows.map((r) => r.branch));

  return {
    dailyTotals,
    featureWeekly,
    sessions: sessions.map((s) => ({
      sessionId: s.sessionId,
      date: s.date,
      cost: s.cost,
      branch: s.branch,
      hasOverride: s.hasOverride === 1,
    })),
    labeledWorkUnitBranches,
    agentRuns: agentRuns(db, new Date(now.getTime() - ANOMALY.runawayAgent.windowDays * 86_400_000).toISOString()),
    meter: meterComparison(db),
    rebuilds: rebuildCalls(db, { since: new Date(now.getTime() - ANOMALY.cacheRebuild.windowDays * 86_400_000), now }),
    retryLoops: retryLoops(db, { since: new Date(now.getTime() - ANOMALY.retryLoop.windowDays * 86_400_000), now }),
    today: localDay(now),
  };
}

function localDay(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// Never lets the audit break the other anomalies (an older DB, say).
function meterComparison(db: DatabaseType.Database) {
  try {
    return meterAudit(db, { weeks: 6 }).comparison;
  } catch {
    return null;
  }
}
