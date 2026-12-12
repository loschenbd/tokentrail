import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import type DatabaseType from 'better-sqlite3';
import { getDb } from '../db/db.js';
import { COSTS_CHANGED_KEY, ROLLUP_BUILT_KEY } from '../db/reprice.js';
import { getConfig } from '../lib/config.js';
import { aggregateFeatureBuckets } from '../lib/feature-aggregate.js';
import { packageVersion } from '../lib/version.js';
import { computeAndPersistAnomalies } from '../services/anomalies-db.js';
import { recomputeClusters } from '../services/clustering.js';

/** Why a rollup rebuilt every date instead of the ones writes touched. */
export type FullReason =
  | 'asked' // --full
  | 'first' // no rows built under these marks yet
  | 'shape' // another version, time zone, home folder or attribution config
  | 'costs' // a reprice since the last rollup
  | 'unplaced' // an event whose timestamp SQLite can't read
  | 'hourly' // the hourly rebuild, in case a write ever slips past the marks
  | 'many'; // more dates touched than a rebuild costs

export type RollupScope = { full: true; reason: FullReason } | { full: false; dates: string[] };

export type RollupSummary = {
  rowsUpserted: number;
  rowsDeleted: number;
  scope: RollupScope;
};

/** The shape the rows were last rebuilt in full under (see rollupShape). */
export const ROLLUP_SHAPE_KEY = 'rollup_shape';
/** When the rows were last rebuilt in full. */
export const ROLLUP_FULL_AT_KEY = 'rollup_full_at';

const FULL_EVERY_MS = 60 * 60_000;
/** Past this many dates a full rebuild costs about the same. */
const MAX_DATES = 31;

const REASON_TEXT: Record<FullReason, string> = {
  asked: 'as asked',
  first: 'the first under changed-date rollups',
  shape: 'the version, time zone or attribution settings changed',
  costs: 'costs were repriced',
  unplaced: 'an event has a time SQLite cannot read',
  hourly: 'the hourly rebuild',
  many: 'writes touched many dates',
};

export type ShapeParts = {
  version: string;
  tz: string;
  home: string;
  config: Record<string, unknown>;
};

/**
 * What every rollup row depends on besides the database: the code (by
 * version), the time zone that files events under local dates, the home
 * folder project buckets are read against, and the attribution settings. A
 * change rebuilds every date. A sha256, so the settings never land in the
 * database as text.
 */
export function rollupShape(parts: ShapeParts = shapeParts()): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function shapeParts(): ShapeParts {
  const c = getConfig();
  const offset = (month: number) => new Date(2000, month, 1).getTimezoneOffset();
  return {
    version: packageVersion() ?? 'unknown',
    tz: `${Intl.DateTimeFormat().resolvedOptions().timeZone}|${offset(0)}|${offset(6)}`,
    home: homedir(),
    config: {
      featureOverrides: c.featureOverrides,
      extraBranchPatterns: c.extraBranchPatterns,
      extraMainlineBranches: c.extraMainlineBranches,
      extraProjectsParentDirs: c.extraProjectsParentDirs,
    },
  };
}

/** Whether a rollup has anything to do: marked writes, or a reprice since the last one. */
export function rollupPending(db: DatabaseType.Database): boolean {
  const row = db
    .prepare(
      `SELECT EXISTS (SELECT 1 FROM rollup_dirty)
           OR COALESCE((SELECT value FROM app_meta WHERE key = ?), '')
              > COALESCE((SELECT value FROM app_meta WHERE key = ?), '') AS pending`
    )
    .get(COSTS_CHANGED_KEY, ROLLUP_BUILT_KEY) as { pending: number };
  return row.pending === 1;
}

function meta(db: DatabaseType.Database, key: string): string | null {
  return (db.prepare(`SELECT value FROM app_meta WHERE key = ?`).get(key) as { value: string } | undefined)?.value ?? null;
}

function setMeta(db: DatabaseType.Database, key: string, value: string): void {
  db.prepare(
    `INSERT INTO app_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).run(key, value);
}

/** Every date, or only the local dates the marked hours fall on. */
function planScope(db: DatabaseType.Database, o: { full: boolean; now: Date; shape: string }): RollupScope {
  if (o.full) return { full: true, reason: 'asked' };
  const shape = meta(db, ROLLUP_SHAPE_KEY);
  if (shape === null) return { full: true, reason: 'first' };
  if (shape !== o.shape) return { full: true, reason: 'shape' };
  if ((meta(db, COSTS_CHANGED_KEY) ?? '') > (meta(db, ROLLUP_BUILT_KEY) ?? '')) return { full: true, reason: 'costs' };
  if (db.prepare(`SELECT 1 FROM rollup_dirty WHERE hour = 'full'`).get()) return { full: true, reason: 'unplaced' };
  const fullAt = Date.parse(meta(db, ROLLUP_FULL_AT_KEY) ?? '');
  if (!(o.now.getTime() - fullAt < FULL_EVERY_MS)) return { full: true, reason: 'hourly' };
  // An hour can straddle local midnight (a half-hour zone), so both ends count.
  const dates = (
    db
      .prepare(
        `SELECT date(hour || ':00:00Z', 'localtime') AS d FROM rollup_dirty
         UNION
         SELECT date(hour || ':59:59Z', 'localtime') FROM rollup_dirty
         ORDER BY d`
      )
      .all() as Array<{ d: string | null }>
  )
    .map((r) => r.d)
    .filter((d): d is string => d !== null);
  if (dates.length > MAX_DATES) return { full: true, reason: 'many' };
  return { full: false, dates };
}

// Aggregate usage_events into feature_rollups grouped by (date, feature_key).
//
// Join strategy:
//   - Events with a known (repo, branch) join to work_units for the
//     authoritative feature_key/feature_name.
//   - Events without a work_units row fall back to a synthetic attribution
//     derived from (repo|null, branch|null) so usage never silently disappears.
//
// Only the dates writes touched since the last run are redone: triggers mark
// the hours of every write the rows depend on (see db/rollup-marks.ts), and
// the run turns them into local dates. Every date is rebuilt when the marks
// can't be trusted to cover a change (see FullReason). `full` asks for that.
//
// Re-running is safe: rollups are upserted by (date, feature_key). The
// upsert's WHERE clause skips rows whose values are unchanged, so
// updated_at moves only when the numbers actually moved — which is also
// what keeps `sync` from re-pushing untouched rows to Notion.
// `cluster` gates the LLM-backed topic clustering step. It defaults to true
// so the explicit paths (run-all, the `rollup` CLI, the infer-mainline SSE)
// keep clustering. The dashboard's passive freshen loop passes false: that
// path fires on every menubar poll (~60s), and clustering there would mean a
// menubar tick could trigger an LLM call — pinning a local Ollama model in
// memory once the backend is set to ollama. Clustering is not time-sensitive,
// so it belongs only on the explicit/manual refresh paths.
export async function runRollup(
  opts: {
    cluster?: boolean;
    full?: boolean;
    now?: Date;
    /** Tests only: runs inside the read snapshot, after planning, as another process's write would. */
    duringRead?: () => void;
  } = {}
): Promise<RollupSummary> {
  const shouldCluster = opts.cluster ?? true;
  const db = getDb();
  const now = opts.now ?? new Date();
  const shape = rollupShape();

  // Stamped before the read: a reprice that commits after this run is newer
  // than the stamp, so the dashboard rebuilds again rather than missing it.
  const readAt = now.toISOString();

  const upsert = db.prepare(`
    INSERT INTO feature_rollups (
      id, date, feature_key, feature_name, repo, branches,
      total_input_tokens, total_output_tokens, total_cost_usd, sessions_count,
      commit_summary, session_ids
    ) VALUES (
      @id, @date, @feature_key, @feature_name, @repo, @branches,
      @total_input_tokens, @total_output_tokens, @total_cost_usd, @sessions_count,
      @commit_summary, @session_ids
    )
    ON CONFLICT(date, COALESCE(project_key, ''), feature_key) DO UPDATE SET
      feature_name        = excluded.feature_name,
      repo                = excluded.repo,
      branches            = excluded.branches,
      total_input_tokens  = excluded.total_input_tokens,
      total_output_tokens = excluded.total_output_tokens,
      total_cost_usd      = excluded.total_cost_usd,
      sessions_count      = excluded.sessions_count,
      commit_summary      = excluded.commit_summary,
      session_ids         = excluded.session_ids,
      updated_at          = datetime('now')
    WHERE feature_rollups.feature_name        IS NOT excluded.feature_name
       OR feature_rollups.repo                IS NOT excluded.repo
       OR feature_rollups.branches            IS NOT excluded.branches
       OR feature_rollups.total_input_tokens  IS NOT excluded.total_input_tokens
       OR feature_rollups.total_output_tokens IS NOT excluded.total_output_tokens
       OR feature_rollups.total_cost_usd      IS NOT excluded.total_cost_usd
       OR feature_rollups.sessions_count      IS NOT excluded.sessions_count
       OR feature_rollups.commit_summary      IS NOT excluded.commit_summary
       OR feature_rollups.session_ids         IS NOT excluded.session_ids
  `);

  const commitsForSessions = db.prepare(
    `SELECT c.subject, c.authored_at FROM session_commits c
     WHERE c.session_id IN (SELECT value FROM json_each(?))
     ORDER BY c.authored_at`
  );

  // Delete any rollup whose (date, feature_key) no longer appears in this
  // run — handles attribution-rule changes that move past usage from one
  // bucket to another (e.g. an event re-bucketed from "untracked" to
  // "outside:foo"). We keep upsert semantics so notion_page_id and
  // synced_to_notion_at survive on rows that still exist. A changed-dates
  // run only judges the dates it redid.
  const deleteStale = db.prepare(`
    DELETE FROM feature_rollups
    WHERE (date || '::' || feature_key) NOT IN (SELECT value FROM json_each(@alive))
  `);
  const deleteStaleOnDates = db.prepare(`
    DELETE FROM feature_rollups
    WHERE date IN (SELECT value FROM json_each(@dates))
      AND (date || '::' || feature_key) NOT IN (SELECT value FROM json_each(@alive))
  `);

  const writes = () => (db.prepare(`SELECT n FROM rollup_writes WHERE id = 1`).get() as { n: number } | undefined)?.n ?? 0;
  const plan = () => {
    const scope = planScope(db, { full: opts.full ?? false, now, shape });
    return { scope, buckets: aggregateFeatureBuckets(db, scope.full ? {} : { dates: scope.dates }) };
  };
  // Planned and aggregated in a read snapshot, which holds up no writer: a
  // full rebuild's read takes most of a second on a large ledger, and the
  // daemon's ingest would wait it out. The writes then go in one immediate
  // transaction, which first checks the triggers' write count. If anything
  // the rollup reads changed since the snapshot, it plans again under the
  // lock, so a mark is never cleared for a write this run didn't see.
  const read = db.transaction(() => {
    const seen = writes();
    const planned = plan();
    opts.duringRead?.();
    return { seen, ...planned };
  })();
  const { scope, rowsUpserted, rowsDeleted } = db.transaction(() => {
    const { scope, buckets } = writes() === read.seen ? read : plan();
    let rowsUpserted = 0;
    const alive = JSON.stringify([...buckets.values()].map((b) => `${b.date}::${b.featureKey}`));
    const rowsDeleted = scope.full
      ? deleteStale.run({ alive }).changes
      : deleteStaleOnDates.run({ alive, dates: JSON.stringify(scope.dates) }).changes;
    for (const b of buckets.values()) {
      const reposCsv = [...b.repos].sort().join(',');
      const branchesCsv = [...b.branches].sort().join(',');
      const commitSummary = buildCommitSummary(
        commitsForSessions.all(JSON.stringify([...b.sessionIds])) as Array<{
          subject: string;
          authored_at: string;
        }>
      );
      const result = upsert.run({
        id: randomUUID(),
        date: b.date,
        feature_key: b.featureKey,
        feature_name: b.featureName,
        repo: reposCsv || null,
        branches: branchesCsv,
        total_input_tokens: b.inTokens,
        total_output_tokens: b.outTokens,
        total_cost_usd: round2(b.cost),
        sessions_count: b.sessionIds.size,
        commit_summary: commitSummary,
        session_ids: [...b.sessionIds].sort().join(','),
      });
      if (result.changes > 0) rowsUpserted++;
    }
    db.prepare(`DELETE FROM rollup_dirty`).run();
    // Lets the dashboard tell when a reprice happened after this run.
    setMeta(db, ROLLUP_BUILT_KEY, readAt);
    if (scope.full) {
      setMeta(db, ROLLUP_FULL_AT_KEY, readAt);
      setMeta(db, ROLLUP_SHAPE_KEY, shape);
    }
    return { scope, rowsUpserted, rowsDeleted };
  }).immediate();

  // Verification: rollup total should equal event-level total.
  const a = (db.prepare(`SELECT SUM(estimated_cost_usd) AS s FROM usage_events`).get() as { s: number | null }).s ?? 0;
  const b = (db.prepare(`SELECT SUM(total_cost_usd) AS s FROM feature_rollups`).get() as { s: number | null }).s ?? 0;
  const deletedSuffix = rowsDeleted > 0 ? `, ${rowsDeleted} stale removed` : '';
  const scopeText = scope.full
    ? `every date rebuilt: ${REASON_TEXT[scope.reason]}`
    : `${scope.dates.length} date${scope.dates.length === 1 ? '' : 's'} redone`;
  console.log(
    `Rollup written: ${rowsUpserted} (date, feature) row${rowsUpserted === 1 ? '' : 's'}` +
      `${deletedSuffix} (${scopeText}). ` +
      `Total: $${b.toFixed(2)} (events: $${a.toFixed(2)}; ` +
      `delta: $${Math.abs(b - a).toFixed(2)}).`
  );

  const anomalyResult = computeAndPersistAnomalies(db);
  console.log(
    `Anomalies: ${anomalyResult.active} active` +
      (anomalyResult.preserved > 0 ? `, ${anomalyResult.preserved} dismissed preserved` : '') +
      '.'
  );

  // Topic clustering: cheap when nothing has changed (it short-circuits per
  // feature on session-set fingerprint), so it's safe to run on every explicit
  // rollup. Skipped on the passive freshen path (cluster=false) so a menubar
  // poll never triggers an LLM call — see the note on runRollup's signature.
  if (shouldCluster) {
    try {
      const clusters = await recomputeClusters(db);
      if (clusters.featuresConsidered > 0) {
        console.log(
          `Clusters: ${clusters.featuresClustered} feature${clusters.featuresClustered === 1 ? '' : 's'} re-clustered, ` +
            `${clusters.featuresSkipped} unchanged` +
            (clusters.featuresFailed > 0 ? `, ${clusters.featuresFailed} failed` : '') +
            (clusters.featuresBackedOff > 0 ? `, ${clusters.featuresBackedOff} backing off` : '') +
            ` (${clusters.llmCalls} LLM call${clusters.llmCalls === 1 ? '' : 's'}).`
        );
      }
    } catch (err) {
      console.error(
        'Cluster step failed (rollup itself still wrote):',
        err instanceof Error ? err.message : err
      );
    }
  }

  return { rowsUpserted, rowsDeleted, scope };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

// Build a compact commit summary for a rollup bucket. Dedupe subjects
// (sessions in the same bucket often share commits across resume points),
// cap at 5 + "N more" suffix, total ~1000 chars to stay under Notion's
// Rich Text per-block limits.
function buildCommitSummary(
  commits: Array<{ subject: string; authored_at: string }>
): string | null {
  if (commits.length === 0) return null;
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const c of commits) {
    const s = c.subject?.trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    unique.push(s);
  }
  if (unique.length === 0) return null;
  const shown = unique.slice(0, 5);
  const tail = unique.length > shown.length ? ` … (+${unique.length - shown.length} more)` : '';
  let out = shown.map((s) => `• ${s}`).join('\n') + tail;
  if (out.length > 1800) out = out.slice(0, 1797) + '…';
  return out;
}
