// Idempotent CREATE TABLE statements. Run on every startup via migrations.ts.

export const SCHEMA_STATEMENTS: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS usage_events (
    id                    TEXT PRIMARY KEY,
    session_id            TEXT NOT NULL,
    timestamp             TEXT NOT NULL,
    repo                  TEXT,
    branch                TEXT,
    commit_sha            TEXT,
    model                 TEXT NOT NULL,
    input_tokens          INTEGER NOT NULL DEFAULT 0,
    output_tokens         INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens     INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens    INTEGER NOT NULL DEFAULT 0,
    estimated_cost_usd    REAL NOT NULL DEFAULT 0,
    source                TEXT NOT NULL DEFAULT 'jsonl',
    created_at            TEXT NOT NULL DEFAULT (datetime('now'))
  )`,

  `CREATE INDEX IF NOT EXISTS idx_usage_events_session
    ON usage_events (session_id)`,

  `CREATE INDEX IF NOT EXISTS idx_usage_events_repo_branch
    ON usage_events (repo, branch)`,

  `CREATE INDEX IF NOT EXISTS idx_usage_events_timestamp
    ON usage_events (timestamp)`,

  `CREATE TABLE IF NOT EXISTS work_units (
    id                    TEXT PRIMARY KEY,
    repo                  TEXT NOT NULL,
    branch                TEXT NOT NULL,
    pr_number             INTEGER,
    pr_title              TEXT,
    pr_labels             TEXT,
    github_issue          INTEGER,
    feature_key           TEXT NOT NULL,
    feature_name          TEXT NOT NULL,
    notion_page_id        TEXT,
    status                TEXT DEFAULT 'active',
    first_seen_at         TEXT NOT NULL,
    last_seen_at          TEXT NOT NULL,
    github_enriched_at    TEXT,
    UNIQUE(repo, branch)
  )`,

  `CREATE INDEX IF NOT EXISTS idx_work_units_feature_key
    ON work_units (feature_key)`,

  `CREATE TABLE IF NOT EXISTS feature_rollups (
    id                    TEXT PRIMARY KEY,
    date                  TEXT NOT NULL,
    project_key           TEXT,            -- reserved for future use; current rollup writes leave it NULL
    feature_key           TEXT NOT NULL,
    feature_name          TEXT NOT NULL,
    repo                  TEXT,
    branches              TEXT,
    total_input_tokens    INTEGER NOT NULL DEFAULT 0,
    total_output_tokens   INTEGER NOT NULL DEFAULT 0,
    total_cost_usd        REAL NOT NULL DEFAULT 0,
    sessions_count        INTEGER NOT NULL DEFAULT 0,
    notion_page_id        TEXT,
    synced_to_notion_at   TEXT,
    created_at            TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at            TEXT NOT NULL DEFAULT (datetime('now'))
  )`,

  // Note: the expression-based UNIQUE INDEX on
  // (date, COALESCE(project_key, ''), feature_key) is created in
  // migrations.ts AFTER addColumnIfMissing('project_key') runs, so
  // legacy DBs (which pre-date the project_key column) don't fail
  // startup on `no such column: project_key`.
  `CREATE INDEX IF NOT EXISTS idx_feature_rollups_date
    ON feature_rollups (date)`,

  // Per-session metadata. Derived from JSONL — title = first user prompt
  // text (truncated). Used by \`tokentrail sessions\` to scan high-cost
  // sessions and decide whether to label them with a feature override.
  `CREATE TABLE IF NOT EXISTS sessions (
    session_id    TEXT PRIMARY KEY,
    title         TEXT,
    project_dir   TEXT,
    first_seen_at TEXT,
    last_seen_at  TEXT,
    feature_override TEXT
  )`,

  // Commits authored in a session's time window inside its project dir
  // (or the nearest git root). Populated by \`tokentrail commits --backfill\`
  // and exposed in \`tokentrail sessions\` to surface what was being built.
  `CREATE TABLE IF NOT EXISTS session_commits (
    session_id   TEXT NOT NULL,
    commit_sha   TEXT NOT NULL,
    subject      TEXT,
    body         TEXT,
    authored_at  TEXT,
    author_email TEXT,
    branch       TEXT,
    PRIMARY KEY (session_id, commit_sha)
  )`,

  `CREATE INDEX IF NOT EXISTS idx_session_commits_session
    ON session_commits (session_id)`,

  `CREATE INDEX IF NOT EXISTS idx_session_commits_sha
    ON session_commits (commit_sha)`,

  // Where each session (subagents included) actually worked, read from the
  // transcript lines during ingest: kind 'cwd' (the line's working
  // directory), 'branch' (its gitBranch) and 'remote' (the claude.ai session
  // id a remote_session_change attachment named, which is what Claude Code
  // writes into Claude-Session: commit trailers). first_at/last_at bound
  // when the session was seen with that value.
  `CREATE TABLE IF NOT EXISTS session_git_signals (
    session_id  TEXT NOT NULL,
    kind        TEXT NOT NULL,
    value       TEXT NOT NULL,
    first_at    TEXT NOT NULL,
    last_at     TEXT NOT NULL,
    PRIMARY KEY (session_id, kind, value)
  )`,

  `CREATE INDEX IF NOT EXISTS idx_session_git_signals_value
    ON session_git_signals (kind, value)`,

  // Watermark for \`tokentrail commits --backfill\`: a session is scanned
  // again when it has new activity (last_seen_at moved), new git signals,
  // or the scan logic changed (version).
  `CREATE TABLE IF NOT EXISTS session_commit_scans (
    session_id    TEXT PRIMARY KEY,
    scanned_at    TEXT NOT NULL,
    last_seen_at  TEXT,
    signals_key   TEXT NOT NULL DEFAULT '',
    version       INTEGER NOT NULL
  )`,

  // PRs whose head branch matched a (repo, branch) seen in a session's
  // commits. Populated by \`tokentrail prs --backfill\`. One session can
  // have multiple PRs across repos.
  `CREATE TABLE IF NOT EXISTS session_prs (
    session_id   TEXT NOT NULL,
    repo         TEXT NOT NULL,
    pr_number    INTEGER NOT NULL,
    pr_title     TEXT,
    pr_url       TEXT,
    pr_state     TEXT,
    head_branch  TEXT,
    merged_at    TEXT,
    PRIMARY KEY (session_id, repo, pr_number)
  )`,

  `CREATE INDEX IF NOT EXISTS idx_session_prs_session
    ON session_prs (session_id)`,

  // Anomalies are derived from feature_rollups + usage_events at rollup time.
  // Recomputed from scratch each rollup run except for rows with a non-null
  // dismissed_at, which are preserved.
  `CREATE TABLE IF NOT EXISTS anomalies (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    kind            TEXT NOT NULL,
    date            TEXT NOT NULL,
    feature_key     TEXT,
    session_id      TEXT,
    amount          REAL NOT NULL,
    baseline        REAL NOT NULL,
    multiplier      REAL NOT NULL,
    reason          TEXT NOT NULL,
    dismissed_at    TEXT,
    created_at      TEXT NOT NULL DEFAULT (datetime('now'))
  )`,

  `CREATE INDEX IF NOT EXISTS idx_anomalies_date ON anomalies (date)`,
  `CREATE INDEX IF NOT EXISTS idx_anomalies_active ON anomalies (dismissed_at)`,

  // Expression-based UNIQUE index. SQLite treats NULLs as distinct in plain
  // UNIQUE constraints, which means a dismissed `spike_day` (both feature_key
  // and session_id are NULL) would silently duplicate on the next rollup
  // recompute. COALESCE-to-empty-string is the standard workaround. Any
  // ON CONFLICT clause writing to this table MUST use the same expressions
  // in its conflict target — see src/services/anomalies-db.ts.
  `CREATE UNIQUE INDEX IF NOT EXISTS uniq_anomalies_dedupe
     ON anomalies (kind, date, COALESCE(feature_key, ''), COALESCE(session_id, ''))`,

  // Topic clusters per feature. One row per (feature_key, cluster_name).
  // Replaced wholesale per feature when re-clustered.
  `CREATE TABLE IF NOT EXISTS feature_clusters (
    id              TEXT PRIMARY KEY,
    feature_key     TEXT NOT NULL,
    cluster_name    TEXT NOT NULL,
    session_ids     TEXT NOT NULL,
    session_count   INTEGER NOT NULL DEFAULT 0,
    total_usd       REAL NOT NULL DEFAULT 0,
    rank            INTEGER NOT NULL DEFAULT 0,
    computed_at     TEXT NOT NULL DEFAULT (datetime('now'))
  )`,

  `CREATE INDEX IF NOT EXISTS idx_feature_clusters_feature
     ON feature_clusters (feature_key)`,

  // Tracks the last clustering attempt per feature so we can skip features
  // whose session set hasn't changed since the previous run. computed_at is
  // the time we last called the LLM; session_count + session_id_hash form
  // the fingerprint used by the rollup to decide whether to re-cluster.
  `CREATE TABLE IF NOT EXISTS feature_cluster_runs (
    feature_key      TEXT PRIMARY KEY,
    session_count    INTEGER NOT NULL,
    session_id_hash  TEXT NOT NULL,
    computed_at      TEXT NOT NULL DEFAULT (datetime('now')),
    failed_hash      TEXT,
    fail_count       INTEGER NOT NULL DEFAULT 0,
    last_failed_at   TEXT
  )`,

  // Per-branch git-history merge detection. Populated by
  // `tokentrail merges --backfill` — for each (repo, branch) we have
  // session activity on, we check whether the branch's tip commit is
  // reachable from origin/main (or origin/master). When merged_at is
  // not NULL, the branch graph treats the branch as merged even if
  // session_prs has no row (e.g. direct CLI merge without a PR, or a
  // repo the GitHub token can't see). Only catches ancestor-preserving
  // merges (regular merge / fast-forward) — squash and rebase create
  // new SHAs that break the ancestry signal.
  `CREATE TABLE IF NOT EXISTS branch_merges (
    repo         TEXT NOT NULL,
    branch       TEXT NOT NULL,
    merged_at    TEXT,
    source_sha   TEXT,
    detected_at  TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (repo, branch)
  )`,

  // --- Mainline feature inference (2026-06-29 spec) ---
  // mainline_inference_runs table created here (no column dependencies).
  // Index on inferred_feature_key is created in migrations.ts after columns
  // are added, since CREATE INDEX IF NOT EXISTS fails if the column doesn't
  // exist yet.
  `CREATE TABLE IF NOT EXISTS mainline_inference_runs (
    session_id        TEXT PRIMARY KEY,
    ran_at            TEXT NOT NULL,
    events_relabeled  INTEGER NOT NULL,
    llm_calls         INTEGER NOT NULL DEFAULT 0,
    commit_set_hash   TEXT NOT NULL
  )`,

  // One row per subagent run (a Claude Code transcript under
  // <session>/subagents/), so reports can name a run by what it was asked
  // to do. Its usage is in usage_events under the parent session_id, with
  // agent_id set.
  `CREATE TABLE IF NOT EXISTS agents (
    agent_id      TEXT PRIMARY KEY,
    session_id    TEXT NOT NULL,
    workflow_id   TEXT,
    agent_type    TEXT,
    description   TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_agents_session ON agents (session_id)`,

  // Claude subscription usage readings, one row per window when its
  // percentage or reset changes (or hourly), written by the daemon's limits
  // monitor. The weekly forecast reads the pace from them.
  `CREATE TABLE IF NOT EXISTS limit_readings (
    window      TEXT NOT NULL,
    fetched_at  TEXT NOT NULL,
    pct         REAL NOT NULL,
    resets_at   TEXT,
    PRIMARY KEY (window, fetched_at)
  )`,

  // One row per weekly limit window, kept after limit_readings ages out
  // (60 days) so the meter audit can compare weeks for as long as the
  // ledger keeps events. week_key is the reset rounded to the hour
  // (resets_at wobbles by seconds); pct is the highest weekly reading in
  // the window; claude_code_share the latest share Anthropic reported.
  `CREATE TABLE IF NOT EXISTS limit_weeks (
    week_key           TEXT PRIMARY KEY,
    resets_at          TEXT NOT NULL,
    pct                REAL NOT NULL,
    claude_code_share  REAL,
    updated_at         TEXT NOT NULL
  )`,

  // Small key/value store for one-off migration state, e.g. which
  // rate-book fingerprint stored costs were computed with.
  `CREATE TABLE IF NOT EXISTS app_meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,

  // Claude rates learned after release: from Anthropic's pricing page
  // (`tokentrail pricing refresh`, source 'anthropic-docs') or set by hand
  // ('manual'). Merged over config/pricing.ts by src/lib/rate-book.ts.
  // effective_from '' means "since the model existed"; prompt_over 0 is the
  // base tier.
  `CREATE TABLE IF NOT EXISTS model_rates (
    model           TEXT NOT NULL,
    prompt_over     INTEGER NOT NULL DEFAULT 0,
    effective_from  TEXT NOT NULL DEFAULT '',
    source          TEXT NOT NULL,
    label           TEXT NOT NULL,
    input           REAL NOT NULL,
    output          REAL NOT NULL,
    cache_write_5m  REAL NOT NULL,
    cache_write_1h  REAL NOT NULL,
    cache_read      REAL NOT NULL,
    fast_input      REAL,
    fast_output     REAL,
    recorded_at     TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (model, prompt_over, effective_from, source)
  )`,

  // Per-file ingest watermarks. Ingest skips JSONL files whose (size,
  // mtime) match the last successful scan; scan_version lets a parser
  // change force a full re-read (bump INGEST_SCAN_VERSION in ingest.ts).
  `CREATE TABLE IF NOT EXISTS ingest_file_state (
    path          TEXT PRIMARY KEY,
    size          INTEGER NOT NULL,
    mtime_ms      INTEGER NOT NULL,
    scan_version  INTEGER NOT NULL
  )`,

  // Tool calls a read saw without their result (it was still running, or
  // a later read has it), so ingest can mark the call's turn when the
  // result arrives. sig is a hash of the call (jsonl-reader toolSignature),
  // never its input. Calls older than the retry-loop window are dropped.
  `CREATE TABLE IF NOT EXISTS tool_calls_open (
    tool_use_id   TEXT PRIMARY KEY,
    event_id      TEXT NOT NULL,
    sig           TEXT NOT NULL,
    at            TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS cursor_code_attribution (
    commit_hash    TEXT PRIMARY KEY,
    repo           TEXT,
    branch         TEXT NOT NULL,
    ai_lines       INTEGER NOT NULL DEFAULT 0,
    composer_lines INTEGER NOT NULL DEFAULT 0,
    tab_lines      INTEGER NOT NULL DEFAULT 0,
    human_lines    INTEGER NOT NULL DEFAULT 0,
    ai_pct         REAL,
    committed_at   TEXT,
    message        TEXT,
    scored_at      INTEGER NOT NULL,
    source         TEXT NOT NULL DEFAULT 'cursor'
  )`,

  `CREATE INDEX IF NOT EXISTS idx_cursor_attr_repo_branch
    ON cursor_code_attribution (repo, branch)`,

  `CREATE TABLE IF NOT EXISTS cursor_usage (
    id                 INTEGER PRIMARY KEY CHECK (id = 1),
    cycle_start        TEXT,
    cycle_end          TEXT,
    membership_type    TEXT,
    plan_used          REAL,
    plan_limit         REAL,
    plan_pct_used      REAL,
    ondemand_enabled   INTEGER,
    ondemand_used      REAL,
    metered_usd        REAL,
    events_scanned     INTEGER,
    events_total       INTEGER,
    truncated          INTEGER NOT NULL DEFAULT 0,
    fetched_at         TEXT NOT NULL,
    stale              INTEGER NOT NULL DEFAULT 0
  )`,

  `CREATE TABLE IF NOT EXISTS cursor_ingest_state (
    key            TEXT PRIMARY KEY,
    last_scored_at INTEGER NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS cursor_daily_cost (
    date        TEXT PRIMARY KEY,
    usd         REAL NOT NULL DEFAULT 0,
    updated_at  TEXT NOT NULL
  )`,

  // Cursor's metered dollars by quarter hour, for Today's trail: at is the
  // quarter's start as an ISO timestamp. A quarter hour because every time
  // zone's midnight falls on one. Unlike cursor_daily_cost, rows outlive
  // their billing cycle, so a usual Thursday can be read from past ones.
  `CREATE TABLE IF NOT EXISTS cursor_slot_cost (
    at          TEXT PRIMARY KEY,
    usd         REAL NOT NULL DEFAULT 0,
    updated_at  TEXT NOT NULL
  )`,

  // Watermark for GitHub Copilot ingest. last_row_id is the highest
  // assistant_usage_events.id (a global AUTOINCREMENT in Copilot's
  // ~/.copilot/session-store.db) we've ingested; the next run reads only
  // rows with a larger id. Copilot usage lands in usage_events with
  // source='copilot'.
  `CREATE TABLE IF NOT EXISTS copilot_ingest_state (
    key          TEXT PRIMARY KEY,
    last_row_id  INTEGER NOT NULL
  )`,

  // The prompts typed in a session's main thread (ingest scan v9), one row
  // per Claude Code promptId. A turn is a prompt and every call after it up
  // to the next one, subagents' included: calls are matched to turns by
  // time when a page asks (data/session-turns.ts), so no event row records
  // its turn. The prompt is kept to its first 1,000 characters.
  `CREATE TABLE IF NOT EXISTS session_turns (
    session_id  TEXT NOT NULL,
    prompt_id   TEXT NOT NULL,
    at          TEXT NOT NULL,
    prompt      TEXT,
    PRIMARY KEY (session_id, prompt_id)
  )`,

  `CREATE INDEX IF NOT EXISTS idx_session_turns_at ON session_turns (session_id, at)`,
];
