import type DatabaseType from 'better-sqlite3';
import { homedir } from 'node:os';
import { attribute, explainStep, type FeatureStep, type StepExplanation } from '../../lib/attribution.js';
import { resolveFeatureWithLevel, type FeatureSignals } from '../../lib/feature-aggregate.js';
import { localDay } from '../../lib/local-day.js';

// How each feature on a page got its name: the attribution step behind most
// of its spend in the window. Pages mark inferred names (a dotted underline,
// with the explanation on hover) so a branch-name guess doesn't read like a
// PR title.

export type FeatureProvenance = StepExplanation & { step: FeatureStep };

/** An event's attribution inputs, plus what the step logic needs to tell a
 *  topic from a work unit and a PR title from a branch guess. */
export type SignalRow = FeatureSignals & {
  topic_key: string | null;
  wu_pr_title: string | null;
  wu_pr_labels: string | null;
};
type Row = SignalRow & { usd: number };

// The columns and joins that give an event its feature, as the rollup reads
// them (aggregateFeatureBuckets). Receipts select the same, so a receipt's
// attribution is the one the totals used.
export const SIGNAL_COLUMNS = `COALESCE(e.repo, '')                              AS repo,
              COALESCE(e.branch, '')                            AS branch,
              COALESCE(e.project_dir, '')                       AS project_dir,
              COALESCE(e.inferred_feature_key, w.feature_key)   AS feature_key,
              COALESCE(e.inferred_feature_name, w.feature_name) AS feature_name,
              s.feature_override                                AS override_key,
              s.feature_override_name                           AS override_name,
              e.inferred_feature_key                            AS topic_key,
              w.pr_title                                        AS wu_pr_title,
              w.pr_labels                                       AS wu_pr_labels`;
export const SIGNAL_JOINS = `FROM usage_events e
         LEFT JOIN work_units w ON w.repo = e.repo AND w.branch = e.branch
         LEFT JOIN sessions s ON s.session_id = e.session_id`;

/** `sinceDateSql` is a fixed SQL date expression, never user input. */
export function featureProvenance(
  db: DatabaseType.Database,
  featureKeys: readonly string[],
  sinceDateSql: string,
  opts: { sessionIds?: readonly string[] } = {}
): Map<string, FeatureProvenance> {
  const out = new Map<string, FeatureProvenance>();
  if (featureKeys.length === 0) return out;
  const wanted = new Set(featureKeys);
  // The first local day, as the timestamp it starts at, so the filter can use
  // the timestamp index.
  const since = localDay((db.prepare(`SELECT ${sinceDateSql} AS d`).get() as { d: string }).d).start;
  const rows = db
    .prepare(
      `SELECT ${SIGNAL_COLUMNS},
              SUM(e.estimated_cost_usd)                         AS usd
         ${SIGNAL_JOINS}
        WHERE e.timestamp >= ?
          ${opts.sessionIds ? 'AND e.session_id IN (SELECT value FROM json_each(?))' : ''}
        GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9, 10`
    )
    .all(since, ...(opts.sessionIds ? [JSON.stringify([...new Set(opts.sessionIds)])] : [])) as Row[];

  // Spend per (feature, step, context), so the dominant way wins.
  const best = new Map<string, { usd: number; p: FeatureProvenance }>();
  const tally = new Map<string, number>();
  for (const r of rows) {
    const res = resolveFeatureWithLevel(r);
    if (!wanted.has(res.key)) continue;
    const step = stepOf(r, res.level, res.source, res.key);
    const ctx = { branch: r.branch || null, folder: r.project_dir ? tildify(r.project_dir) : null };
    const id = `${res.key}\u0000${step}\u0000${step === 'folder' ? ctx.folder : ctx.branch}`;
    const usd = (tally.get(id) ?? 0) + (r.usd ?? 0);
    tally.set(id, usd);
    const cur = best.get(res.key);
    if (!cur || usd > cur.usd) best.set(res.key, { usd, p: { step, ...explainStep(step, ctx) } });
  }
  for (const [k, v] of best) out.set(k, v.p);
  return out;
}

export function stepOf(
  r: SignalRow,
  level: ReturnType<typeof resolveFeatureWithLevel>['level'],
  source: ReturnType<typeof resolveFeatureWithLevel>['source'],
  key: string
): FeatureStep {
  switch (level) {
    case 'session-label':
      return 'session-label';
    case 'feature': {
      if (r.topic_key) return 'topic';
      // A work unit's name came from attribute() with its PR's title and labels.
      if (!r.repo || !r.branch) return 'branch-slug';
      return attribute({ repo: r.repo, branch: r.branch, prTitle: r.wu_pr_title, prLabels: parseLabels(r.wu_pr_labels) }).source;
    }
    case 'branch':
      return source ?? 'branch-slug';
    case 'folder':
      return key === 'outside:scratch' ? 'scratch' : 'folder';
    case 'untracked':
      return 'untracked';
  }
}

export function parseLabels(json: string | null): string[] {
  if (!json) return [];
  try {
    const v = JSON.parse(json) as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function tildify(dir: string): string {
  const home = homedir();
  return dir === home || dir.startsWith(home + '/') ? '~' + dir.slice(home.length) : dir;
}
