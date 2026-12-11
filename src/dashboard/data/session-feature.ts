import type DatabaseType from 'better-sqlite3';
import { resolveFeature, type FeatureSignals } from '../../lib/feature-aggregate.js';

/**
 * The feature a session's latest event counts toward, by the rollup's own
 * precedence (a session label, a stored feature, the branch, the folder).
 * Reads the event row directly, so it's right before the next rollup runs.
 * Subagent and Workflow events carry the parent's session_id.
 */
export function sessionFeature(db: DatabaseType.Database, sessionId: string): { key: string; name: string } | null {
  const latest = db
    .prepare(
      `SELECT e.repo, e.branch, e.project_dir,
              COALESCE(e.inferred_feature_key, w.feature_key)   AS feature_key,
              COALESCE(e.inferred_feature_name, w.feature_name) AS feature_name,
              s.feature_override      AS override_key,
              s.feature_override_name AS override_name
         FROM usage_events e
         LEFT JOIN work_units w ON w.repo = e.repo AND w.branch = e.branch
         LEFT JOIN sessions s ON s.session_id = e.session_id
        WHERE e.session_id = ?
        ORDER BY e.timestamp DESC LIMIT 1`
    )
    .get(sessionId) as FeatureSignals | undefined;
  return latest ? resolveFeature(latest) : null;
}
