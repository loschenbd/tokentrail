import type DatabaseType from 'better-sqlite3';
import { buildToday, type TodayPayload } from './api.js';
import { resolveFeature, type FeatureSignals } from '../../lib/feature-aggregate.js';
import { estimateCostUsd } from '../../lib/cost.js';
import type { StatuslineData, StatuslineInput } from '../../lib/statusline.js';

export type StatuslineOptions = {
  now: number;
  // The limits as /api/today serves them (forecast and alerts included);
  // null without a Claude login or before the first reading.
  limits: TodayPayload['limits'];
  hidden: string[];
  baseUrl: string;
};

/**
 * What the statusline shows, from the ledger as it stands. Reads only: the
 * daemon's own debounced freshen keeps the ledger current, and the
 * statusline command never runs ingest.
 */
export function buildStatusline(db: DatabaseType.Database, input: StatuslineInput, opts: StatuslineOptions): StatuslineData {
  let todayUsd: number | null = null;
  try {
    todayUsd = buildToday(db, { hidden: opts.hidden, baseUrl: opts.baseUrl }).todayUsd;
  } catch {
    todayUsd = null;
  }

  let session: StatuslineData['session'] = null;
  let feature: StatuslineData['feature'] = null;
  if (input.sessionId) {
    // Subagent and Workflow events carry the parent's session_id.
    const row = db
      .prepare(
        `SELECT COUNT(*) AS n,
                COALESCE(SUM(estimated_cost_usd), 0) AS usd,
                COALESCE(SUM(CASE WHEN agent_id IS NOT NULL THEN estimated_cost_usd END), 0) AS agentUsd,
                COUNT(DISTINCT agent_id) AS agentRuns
           FROM usage_events WHERE session_id = ?`
      )
      .get(input.sessionId) as { n: number; usd: number; agentUsd: number; agentRuns: number };
    if (row.n > 0) {
      session = { usd: row.usd, agentUsd: row.agentUsd, agentRuns: row.agentRuns };
      // The feature the session's latest event counts toward, by the rollup's own precedence.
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
        .get(input.sessionId) as FeatureSignals | undefined;
      if (latest) feature = resolveFeature(latest);
    }
  }

  // The daemon's limits already hold this run's windows (the route feeds
  // them in first); stdin is the fallback only when the daemon has none.
  const l = opts.limits;
  const fiveHour = l
    ? l.session ? { pct: l.session.pct, resetsAt: l.session.resetsAt } : null
    : input.rateLimits?.session ?? null;
  const forecast = l?.forecast ?? null;
  const projectedPct = forecast?.recent?.projectedPct ?? forecast?.week?.projectedPct ?? null;
  const stdinWeek = input.rateLimits?.weekly ? { ...input.rateLimits.weekly, projectedPct: null } : null;
  const week = l ? (l.weekly ? { pct: l.weekly.pct, resetsAt: l.weekly.resetsAt, projectedPct } : null) : stdinWeek;

  const first = l?.alerts?.[0] ?? null;
  const alert = first ? { kind: first.kind, title: first.title } : null;

  const lastEventAt = (db.prepare(`SELECT MAX(timestamp) AS t FROM usage_events`).get() as { t: string | null }).t;

  return {
    schema: 'tokentrail.statusline.v1',
    estimated: true,
    todayUsd,
    session,
    feature,
    fiveHour,
    week,
    cacheLapseUsd: cacheLapseUsd(input),
    alert,
    lastEventAt,
  };
}

/**
 * What it costs to write the session's cached prefix again instead of
 * reading it: the price of letting the cache go cold. Null without the
 * numbers (prompt_cache needs Claude Code v2.1.251+).
 */
export function cacheLapseUsd(input: StatuslineInput): number | null {
  const tokens = input.cache?.recacheTokens;
  if (!input.model || tokens === null || tokens === undefined || tokens <= 0) return null;
  const zero = { inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0 };
  const write = estimateCostUsd({
    ...zero, model: input.model, cacheWriteTokens: tokens,
    cacheWrite1hTokens: input.cache?.ttl === '1h' ? tokens : 0,
  });
  const read = estimateCostUsd({ ...zero, model: input.model, cacheReadTokens: tokens });
  return Math.max(0, write - read);
}
