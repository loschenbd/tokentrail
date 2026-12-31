import type DatabaseType from 'better-sqlite3';
import { attribute, type Attribution } from './attribution.js';
import { bucketFromProjectDir } from './project-dir.js';
import { localDay } from './local-day.js';

// A (date, feature) bucket aggregated from usage_events. This is the single
// source of truth for "usage_events → feature attribution", shared by the
// rollup writer (feature_rollups) and the source-scoped overview so the two
// can never disagree. Attribution precedence lives here and nowhere else:
// per-session override > inferred/work_units feature > repo+branch attribute()
// > project_dir bucket > untracked.
export type FeatureBucket = {
  date: string;
  featureKey: string;
  featureName: string;
  repos: Set<string>;
  branches: Set<string>;
  sessionIds: Set<string>;
  inTokens: number;
  outTokens: number;
  cost: number;
};

// Which harnesses map to which usage_events.source values. Claude Code writes
// both 'jsonl' (log tail) and 'hook' (session-end hook); Copilot writes
// 'copilot' and Codex 'codex'. Cursor is NOT in usage_events (separate metered tables) and is
// handled by the scoped-rollup layer, not here.
export type UsageSource = 'claude' | 'copilot' | 'codex';
export const SOURCE_VALUES: Record<UsageSource, string[]> = {
  claude: ['jsonl', 'hook'],
  copilot: ['copilot'],
  codex: ['codex'],
};

// The attribution inputs of a usage_events row, as aggregateFeatureBuckets
// selects them (joined to work_units and sessions the same way everywhere).
export type FeatureSignals = {
  repo: string | null;
  branch: string | null;
  project_dir: string | null;
  feature_key: string | null;
  feature_name: string | null;
  override_key: string | null;
  override_name: string | null;
};

/** One event's feature, by the precedence above. */
export function resolveFeature(r: FeatureSignals): { key: string; name: string } {
  const { key, name } = resolveFeatureWithLevel(r);
  return { key, name };
}

/** Which level of the precedence named the feature. 'feature' is a stored
 *  feature (a main-branch topic or a work unit); 'branch' carries the
 *  attribute() step that matched. explainStep words them for the pages. */
export type ResolvedFeature = {
  key: string;
  name: string;
  level: 'session-label' | 'feature' | 'branch' | 'folder' | 'untracked';
  source?: Attribution['source'];
};

export function resolveFeatureWithLevel(r: FeatureSignals): ResolvedFeature {
  // Per-session override beats everything else. This is how you label
  // sessions that don't map cleanly to repo+branch — e.g. exploratory
  // work outside any git repo, or a feature you didn't branch for.
  if (r.override_key) return { key: r.override_key, name: r.override_name ?? r.override_key, level: 'session-label' };
  if (r.feature_key && r.feature_name) return { key: r.feature_key, name: r.feature_name, level: 'feature' };
  if (r.branch && r.repo) {
    const a = attribute({ repo: r.repo, branch: r.branch });
    return { key: a.featureKey, name: a.featureName, level: 'branch', source: a.source };
  }
  if (r.project_dir) {
    const b = bucketFromProjectDir(r.project_dir);
    return { key: b.featureKey, name: b.featureName, level: 'folder' };
  }
  return { key: 'untracked', name: 'Untracked sessions', level: 'untracked' };
}

// The priced events of these sessions that count toward one feature, by
// session, on or after `sinceDateSql` (a fixed SQL date expression, never user
// input). Same attribution as the buckets, so they add up to the rollups.
export function featureEventsBySession(
  db: DatabaseType.Database,
  sessionIds: readonly string[],
  featureKey: string,
  sinceDateSql: string
): Map<string, Array<{ atMs: number; usd: number; source: string }>> {
  const out = new Map<string, Array<{ atMs: number; usd: number; source: string }>>();
  if (sessionIds.length === 0) return out;
  const since = localDay((db.prepare(`SELECT ${sinceDateSql} AS d`).get() as { d: string }).d).start;
  const rows = db
    .prepare(
      `SELECT e.session_id                              AS session_id,
              e.timestamp                               AS timestamp,
              e.estimated_cost_usd                      AS usd,
              e.source                                  AS source,
              COALESCE(e.repo, '')                      AS repo,
              COALESCE(e.branch, '')                    AS branch,
              COALESCE(e.project_dir, '')               AS project_dir,
              COALESCE(e.inferred_feature_key, w.feature_key)   AS feature_key,
              COALESCE(e.inferred_feature_name, w.feature_name) AS feature_name,
              s.feature_override                        AS override_key,
              s.feature_override_name                   AS override_name
         FROM usage_events e
         LEFT JOIN work_units w ON w.repo = e.repo AND w.branch = e.branch
         LEFT JOIN sessions s ON s.session_id = e.session_id
        WHERE e.session_id IN (SELECT value FROM json_each(?))
          AND e.estimated_cost_usd > 0
          AND e.timestamp >= ?`
    )
    .all(JSON.stringify([...new Set(sessionIds)]), since) as Array<
    FeatureSignals & { session_id: string; timestamp: string; usd: number; source: string }
  >;
  const memo = new Map<string, string>();
  for (const r of rows) {
    const k = [r.repo, r.branch, r.project_dir, r.feature_key, r.feature_name, r.override_key, r.override_name].join('\u0000');
    let key = memo.get(k);
    if (key === undefined) {
      key = resolveFeature(r).key;
      memo.set(k, key);
    }
    if (key !== featureKey) continue;
    const list = out.get(r.session_id) ?? [];
    list.push({ atMs: Date.parse(r.timestamp), usd: r.usd, source: r.source });
    out.set(r.session_id, list);
  }
  return out;
}

// Aggregate usage_events into (date, feature_key) buckets. Pass `source` to
// scope to a single harness; omit for all sources (the rollup writer's path).
export function aggregateFeatureBuckets(
  db: DatabaseType.Database,
  opts: { source?: UsageSource; dates?: string[] } = {}
): Map<string, FeatureBucket> {
  const where: string[] = [];
  const params: unknown[] = [];
  // Optional source filter. Interpolated from a fixed whitelist (never user
  // input), so no injection surface.
  if (opts.source) {
    const vals = SOURCE_VALUES[opts.source].map((v) => `'${v}'`).join(', ');
    where.push(`e.source IN (${vals})`);
  }
  // Optional local dates (YYYY-MM-DD), for the rollup's changed dates, as
  // timestamp bounds (local-day.ts): the same rows as their dates, through
  // the index.
  if (opts.dates) {
    if (opts.dates.length === 0) return new Map();
    const ranges = dayRanges(opts.dates);
    where.push(`(${ranges.map(() => '(e.timestamp >= ? AND e.timestamp < ?)').join(' OR ')})`);
    for (const r of ranges) params.push(r.start, r.end);
  }
  const sourceClause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';

  const rows = db
    .prepare(
      `SELECT
         date(e.timestamp, 'localtime')          AS date,
         COALESCE(e.repo, '')                    AS repo,
         COALESCE(e.branch, '')                  AS branch,
         COALESCE(e.project_dir, '')             AS project_dir,
         COALESCE(e.inferred_feature_key, w.feature_key)   AS feature_key,
         COALESCE(e.inferred_feature_name, w.feature_name) AS feature_name,
         s.feature_override                       AS override_key,
         s.feature_override_name                  AS override_name,
         SUM(e.input_tokens)                      AS in_tokens,
         SUM(e.output_tokens)                     AS out_tokens,
         SUM(e.estimated_cost_usd)                AS cost,
         COUNT(DISTINCT e.session_id)             AS sessions,
         GROUP_CONCAT(DISTINCT e.session_id)       AS session_ids
       FROM usage_events e
       LEFT JOIN work_units w
         ON w.repo = e.repo AND w.branch = e.branch
       LEFT JOIN sessions s
         ON s.session_id = e.session_id
       ${sourceClause}
       GROUP BY date(e.timestamp, 'localtime'), e.repo, e.branch, e.project_dir,
                COALESCE(e.inferred_feature_key, w.feature_key),
                COALESCE(e.inferred_feature_name, w.feature_name),
                s.feature_override, s.feature_override_name`
    )
    .all(...params) as Array<{
    date: string;
    repo: string;
    branch: string;
    project_dir: string;
    feature_key: string | null;
    feature_name: string | null;
    override_key: string | null;
    override_name: string | null;
    in_tokens: number;
    out_tokens: number;
    cost: number;
    sessions: number;
    session_ids: string | null;
  }>;

  const buckets = new Map<string, FeatureBucket>();
  for (const r of rows) {
    const { key, name } = resolveFeature(r);
    const id = `${r.date}::${key}`;
    let b = buckets.get(id);
    if (!b) {
      b = {
        date: r.date,
        featureKey: key,
        featureName: name,
        repos: new Set(),
        branches: new Set(),
        sessionIds: new Set(),
        inTokens: 0,
        outTokens: 0,
        cost: 0,
      };
      buckets.set(id, b);
    }
    if (r.repo) b.repos.add(r.repo);
    if (r.branch) b.branches.add(r.branch);
    if (r.session_ids) {
      for (const sid of r.session_ids.split(',')) {
        if (sid) b.sessionIds.add(sid);
      }
    }
    b.inTokens += r.in_tokens ?? 0;
    b.outTokens += r.out_tokens ?? 0;
    b.cost += r.cost ?? 0;
  }
  return buckets;
}

/** Local days as timestamp ranges, runs of consecutive days merged. */
function dayRanges(dates: string[]): Array<{ start: string; end: string }> {
  const ranges: Array<{ start: string; end: string }> = [];
  for (const d of [...new Set(dates)].sort()) {
    const day = localDay(d);
    const last = ranges[ranges.length - 1];
    if (last && last.end === day.start) last.end = day.end;
    else ranges.push({ ...day });
  }
  return ranges;
}

// Usage aggregated finer than a rollup: per (local date, source, model,
// feature), optionally per session too. Same attribution as the rollup, so a
// feature's total here matches feature_rollups for the same days.
export type UsageDetailRow = {
  date: string;
  source: string;
  model: string;
  featureKey: string;
  featureName: string;
  sessionId: string | null;
  repos: Set<string>;
  branches: Set<string>;
  projectDirs: Set<string>;
  sessionIds: Set<string>;
  events: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cost: number;
};

export function aggregateUsageDetail(
  db: DatabaseType.Database,
  opts: {
    // Inclusive local-date bounds, YYYY-MM-DD.
    fromDate?: string;
    toDate?: string;
    bySession?: boolean;
    // Extra usage_events filter over alias `e` (e.g. hidden projects).
    visibleSql?: string;
  } = {}
): UsageDetailRow[] {
  const where: string[] = [opts.visibleSql ?? '1=1'];
  const params: Record<string, string> = {};
  // Local days as timestamp bounds, so the filter can use the index.
  if (opts.fromDate) {
    where.push(`e.timestamp >= @fromTs`);
    params.fromTs = localDay(opts.fromDate).start;
  }
  if (opts.toDate) {
    where.push(`e.timestamp < @toTs`);
    params.toTs = localDay(opts.toDate).end;
  }
  const sessionCol = opts.bySession ? 'e.session_id' : 'NULL';
  const rows = db
    .prepare(
      `SELECT
         date(e.timestamp, 'localtime')          AS date,
         e.source                                AS source,
         e.model                                 AS model,
         ${sessionCol}                           AS session_key,
         COALESCE(e.repo, '')                    AS repo,
         COALESCE(e.branch, '')                  AS branch,
         COALESCE(e.project_dir, '')             AS project_dir,
         COALESCE(e.inferred_feature_key, w.feature_key)   AS feature_key,
         COALESCE(e.inferred_feature_name, w.feature_name) AS feature_name,
         s.feature_override                       AS override_key,
         s.feature_override_name                  AS override_name,
         COUNT(*)                                 AS events,
         SUM(e.input_tokens)                      AS input_tokens,
         SUM(e.output_tokens)                     AS output_tokens,
         SUM(e.cache_read_tokens)                 AS cache_read_tokens,
         SUM(e.cache_write_tokens)                AS cache_write_tokens,
         SUM(e.estimated_cost_usd)                AS cost,
         GROUP_CONCAT(DISTINCT e.session_id)      AS session_ids
       FROM usage_events e
       LEFT JOIN work_units w
         ON w.repo = e.repo AND w.branch = e.branch
       LEFT JOIN sessions s
         ON s.session_id = e.session_id
       WHERE ${where.join(' AND ')}
       GROUP BY date(e.timestamp, 'localtime'), e.source, e.model, ${sessionCol},
                e.repo, e.branch, e.project_dir,
                COALESCE(e.inferred_feature_key, w.feature_key),
                COALESCE(e.inferred_feature_name, w.feature_name),
                s.feature_override, s.feature_override_name`
    )
    .all(params) as Array<FeatureSignals & {
    date: string;
    source: string;
    model: string;
    session_key: string | null;
    events: number;
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    cache_write_tokens: number;
    cost: number;
    session_ids: string | null;
  }>;

  const out = new Map<string, UsageDetailRow>();
  for (const r of rows) {
    const { key: featureKey, name: featureName } = resolveFeature(r);
    const id = [r.date, r.source, r.model, featureKey, r.session_key ?? ''].join('\u0000');
    let d = out.get(id);
    if (!d) {
      d = {
        date: r.date,
        source: r.source,
        model: r.model,
        featureKey,
        featureName,
        sessionId: r.session_key,
        repos: new Set(),
        branches: new Set(),
        projectDirs: new Set(),
        sessionIds: new Set(),
        events: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        cost: 0,
      };
      out.set(id, d);
    }
    if (r.repo) d.repos.add(r.repo);
    if (r.branch) d.branches.add(r.branch);
    if (r.project_dir) d.projectDirs.add(r.project_dir);
    for (const sid of (r.session_ids ?? '').split(',')) if (sid) d.sessionIds.add(sid);
    d.events += r.events;
    d.inputTokens += r.input_tokens ?? 0;
    d.outputTokens += r.output_tokens ?? 0;
    d.cacheReadTokens += r.cache_read_tokens ?? 0;
    d.cacheWriteTokens += r.cache_write_tokens ?? 0;
    d.cost += r.cost ?? 0;
  }
  return [...out.values()];
}
