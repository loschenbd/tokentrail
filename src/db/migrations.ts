import type Database from 'better-sqlite3';
import { SCHEMA_STATEMENTS } from './schema.js';
import { healLocalRepoIdentities } from './repo-heal.js';
import { repriceCodexEvents, repriceUsageEvents } from './reprice.js';
import { ROLLUP_MARK_STATEMENTS } from './rollup-marks.js';
import { backfillLimitWeeks } from '../services/limit-readings.js';

export function runMigrations(db: Database.Database): void {
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  // The dashboard daemon and the scheduled pipeline share this DB from
  // separate processes — wait out short write locks instead of throwing
  // SQLITE_BUSY immediately.
  db.pragma('busy_timeout = 5000');
  // Default autocheckpoint (1000 pages ≈ 4 MB) let the WAL sit near 5 MB
  // under the per-minute pipeline. Checkpoint more eagerly; writes are
  // small and bursty, so the extra fsyncs are cheap.
  db.pragma('wal_autocheckpoint = 256');
  const tx = db.transaction(() => {
    for (const stmt of SCHEMA_STATEMENTS) {
      db.exec(stmt);
    }
    // Idempotent ALTER TABLE — SQLite doesn't support ADD COLUMN IF NOT
    // EXISTS, so we probe pragma_table_info and skip when present.
    addColumnIfMissing(db, 'usage_events', 'project_dir', 'TEXT');
    addColumnIfMissing(db, 'sessions', 'feature_override_name', 'TEXT');
    addColumnIfMissing(db, 'feature_rollups', 'commit_summary', 'TEXT');
    addColumnIfMissing(db, 'session_commits', 'repo', 'TEXT');
    addColumnIfMissing(db, 'feature_rollups', 'body_synced_at', 'TEXT');
    addColumnIfMissing(db, 'feature_rollups', 'session_ids', 'TEXT');
    addColumnIfMissing(db, 'feature_rollups', 'project_key', 'TEXT');
    // The forked skill (`context: fork`) that started a subagent, from its session's Skill result.
    addColumnIfMissing(db, 'agents', 'skill', 'TEXT');
    // Expression-based unique index for project_key; matches ON CONFLICT in rollup.ts.
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_feature_rollups_unique
      ON feature_rollups (date, COALESCE(project_key, ''), feature_key)`);
    // Legacy unique index will remain on old DBs; new index provides project-aware dedup.
    // Idempotent backfill: early-version session_commits rows landed with
    // repo=NULL because the commits-backfill code path predated the
    // local/<basename> fallback. Borrow repo from the most-frequent
    // usage_events.repo for the same session_id. Re-running is a no-op
    // since the WHERE filters out non-NULL rows.
    db.exec(`
      UPDATE session_commits
      SET repo = (
        SELECT repo FROM usage_events ue
        WHERE ue.session_id = session_commits.session_id
          AND ue.repo IS NOT NULL
        GROUP BY ue.repo
        ORDER BY COUNT(*) DESC
        LIMIT 1
      )
      WHERE repo IS NULL
        AND EXISTS (
          SELECT 1 FROM usage_events ue
          WHERE ue.session_id = session_commits.session_id
            AND ue.repo IS NOT NULL
        )
    `);
    // Cluster failure backoff: a feature whose LLM call keeps failing on
    // the same session-set fingerprint retries on an exponential schedule
    // instead of every rollup (which kept the local model loaded 24/7).
    addColumnIfMissing(db, 'feature_cluster_runs', 'failed_hash', 'TEXT');
    addColumnIfMissing(db, 'feature_cluster_runs', 'fail_count', 'INTEGER NOT NULL DEFAULT 0');
    addColumnIfMissing(db, 'feature_cluster_runs', 'last_failed_at', 'TEXT');
    // Mainline feature inference columns (2026-06-29 spec)
    addColumnIfMissing(db, 'usage_events', 'inferred_feature_key', 'TEXT');
    addColumnIfMissing(db, 'usage_events', 'inferred_feature_name', 'TEXT');
    addColumnIfMissing(db, 'usage_events', 'inference_source', 'TEXT');
    // Create index after columns exist
    db.exec(`CREATE INDEX IF NOT EXISTS idx_usage_events_inferred_feature
      ON usage_events (inferred_feature_key)`);
    // The repo-identity heal (below) self-joins usage_events on
    // project_dir, and knownSlugForDir filters on it during ingest.
    // Without this index the heal is a full-table scan per local/* repo —
    // ~10s of CPU on EVERY process startup at 35k events.
    db.exec(`CREATE INDEX IF NOT EXISTS idx_usage_events_project_dir
      ON usage_events (project_dir)`);
    // Every Today poll that misses its cache splits Copilot's dollars out of
    // the Claude line (dashboard/data/sources.ts). Through the timestamp
    // index that read visits every call of the last 30 days; this index
    // holds Copilot's calls alone, so it is empty, and the read free, when
    // Copilot isn't in use.
    db.exec(`CREATE INDEX IF NOT EXISTS idx_usage_events_copilot
      ON usage_events (timestamp) WHERE source = 'copilot'`);
    // The same for Codex.
    db.exec(`CREATE INDEX IF NOT EXISTS idx_usage_events_codex
      ON usage_events (timestamp) WHERE source = 'codex'`);
    // The usual band (dashboard/data/day-trail.ts) sums eight days' costs by
    // hour on every Today poll. With the cost beside the timestamp, those
    // reads come from the index alone and never visit the calls' rows, which
    // lie scattered through the table: a cold daemon's first poll read about
    // 880 pages for them, and reads about 170 with it. Partial, so only a
    // query that says estimated_cost_usd > 0 can use it: every other read on
    // a range of timestamps keeps idx_usage_events_timestamp and its plan.
    db.exec(`CREATE INDEX IF NOT EXISTS idx_usage_events_timestamp_cost
      ON usage_events (timestamp, estimated_cost_usd) WHERE estimated_cost_usd > 0`);
    // The 1-hour-TTL share of cache_write_tokens, which bills at a higher
    // rate. Rows ingested before this column existed hold 0 until ingest
    // re-reads their transcript (INGEST_SCAN_VERSION 3).
    addColumnIfMissing(db, 'usage_events', 'cache_write_1h_tokens', 'INTEGER NOT NULL DEFAULT 0');
    // Billing modifiers read from the transcript's usage block, so stored
    // events can be repriced exactly: usage.speed ('fast' bills at the
    // fast-mode rate), usage.inference_geo ('us' bills 1.1x),
    // server_tool_use.web_search_requests ($10 per 1,000), the refusal
    // category when stop_reason was 'refusal' ('none' for a null one), and
    // usage.iterations when it records more than one billed attempt.
    addColumnIfMissing(db, 'usage_events', 'speed', 'TEXT');
    addColumnIfMissing(db, 'usage_events', 'inference_geo', 'TEXT');
    addColumnIfMissing(db, 'usage_events', 'web_search_requests', 'INTEGER NOT NULL DEFAULT 0');
    addColumnIfMissing(db, 'usage_events', 'refusal_category', 'TEXT');
    addColumnIfMissing(db, 'usage_events', 'iterations_json', 'TEXT');
    // Which subagent made the call (null on the main thread), its type, and
    // the Workflow run it was part of. See the agents table.
    addColumnIfMissing(db, 'usage_events', 'agent_id', 'TEXT');
    addColumnIfMissing(db, 'usage_events', 'agent_type', 'TEXT');
    addColumnIfMissing(db, 'usage_events', 'workflow_id', 'TEXT');
    // How Claude Code was started: 'cli' (interactive) or 'sdk-cli'
    // (`claude -p`, the Agent SDK). Null on rows read before scan v5.
    addColumnIfMissing(db, 'usage_events', 'entrypoint', 'TEXT');
    // What the turn's tool calls did, for retry loops (ingest scan v8): a
    // bit set, 1 when a call failed and 2 when one succeeded, NULL with no
    // result recorded. tool_error_sig is a hash of the failed call (the
    // least, when several failed), never its input.
    addColumnIfMissing(db, 'usage_events', 'tool_outcome', 'INTEGER');
    addColumnIfMissing(db, 'usage_events', 'tool_error_sig', 'TEXT');
    // How a commit was credited to its session: 'trailer' (a Claude-Session
    // trailer naming the session) or 'activity' (made in the session's repo
    // while it was working). NULL on rows from before this column.
    addColumnIfMissing(db, 'session_commits', 'link_source', 'TEXT');
    // The title Claude Code gives a session from its work (an ai-title line
    // in the transcript, ingest scan v9), the latest one read. sessions.title
    // stays the first prompt.
    addColumnIfMissing(db, 'sessions', 'ai_title', 'TEXT');
    // An anomaly's life across rollups (services/anomalies-db.ts): when it
    // was first and last detected, when it stopped being detected, came
    // back or grew more severe, the extra a mechanical fix would have saved,
    // the sessions behind it, and a snooze. Rows from before this kept no
    // history; they start from their insert time.
    addColumnIfMissing(db, 'anomalies', 'first_seen_at', 'TEXT');
    addColumnIfMissing(db, 'anomalies', 'last_seen_at', 'TEXT');
    addColumnIfMissing(db, 'anomalies', 'resolved_at', 'TEXT');
    addColumnIfMissing(db, 'anomalies', 'reopened_at', 'TEXT');
    addColumnIfMissing(db, 'anomalies', 'severity', 'TEXT');
    addColumnIfMissing(db, 'anomalies', 'raised_at', 'TEXT');
    addColumnIfMissing(db, 'anomalies', 'extra_usd', 'REAL');
    addColumnIfMissing(db, 'anomalies', 'evidence_json', 'TEXT');
    addColumnIfMissing(db, 'anomalies', 'snoozed_until', 'TEXT');
    db.exec(`
      UPDATE anomalies SET first_seen_at = COALESCE(first_seen_at, strftime('%Y-%m-%dT%H:%M:%SZ', created_at)),
                           last_seen_at  = COALESCE(last_seen_at, strftime('%Y-%m-%dT%H:%M:%SZ', created_at))
      WHERE first_seen_at IS NULL OR last_seen_at IS NULL
    `);
    // git stash entries are commits too ("index on main: …", "untracked
    // files on main: …"); older scans picked them up through refs/stash and
    // their subjects could read as squash-merged PRs. GLOB is
    // case-sensitive and the abbreviated sha git writes after the colon
    // keeps real subjects ("Index on email: …") out. Idempotent.
    const sha7 = '[0-9a-f]'.repeat(7);
    db.exec(`
      DELETE FROM session_commits
      WHERE subject GLOB 'index on *: ${sha7}*'
         OR subject GLOB 'untracked files on *: ${sha7}*'
         OR subject GLOB 'WIP on *: ${sha7}*'
    `);
    // Marks for the rollup's changed dates (see rollup-marks.ts). Last, so
    // every column the triggers name exists.
    for (const stmt of ROLLUP_MARK_STATEMENTS) db.exec(stmt);
  });
  // Immediate: the write lock first, waited for under busy_timeout. Deferred,
  // the reads above took a snapshot, and when another process committed before
  // the first write, SQLite refused the write at once (SQLITE_BUSY): the
  // daemon's rollup child died of it beside the commits backfill.
  tx.immediate();
  try {
    backfillLimitWeeks(db);
  } catch (err) {
    console.error(`Limit weeks backfill skipped: ${err instanceof Error ? err.message : String(err)}`);
  }
  // Reprice stored events when the rate book (config/pricing.ts plus the
  // model_rates table) changes. A fingerprint lookup on every other startup.
  try {
    const repriced = repriceUsageEvents(db) + repriceCodexEvents(db);
    if (repriced > 0) {
      console.log(`Repriced ${repriced} events at the current rate card.`);
    }
  } catch (err) {
    console.error(`Repricing skipped: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    const healResult = db.transaction(() => healLocalRepoIdentities(db))();
    if (healResult.healed.length > 0) {
      const detail = healResult.healed.map((h) => `${h.from} -> ${h.to}`).join(', ');
      console.log(`Merged ${healResult.healed.length} local repo identit${healResult.healed.length === 1 ? 'y' : 'ies'}: ${detail}`);
    }
    for (const a of healResult.ambiguous) {
      console.log(`Skipped ${a}: could not prove a single remote identity; left as-is.`);
    }
  } catch (err) {
    console.error(`Repo identity heal skipped: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function addColumnIfMissing(
  db: Database.Database,
  table: string,
  column: string,
  type: string
): void {
  const cols = db
    .prepare(`PRAGMA table_info(${table})`)
    .all() as Array<{ name: string }>;
  if (cols.some((c) => c.name === column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
}
