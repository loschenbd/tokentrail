// Which hours of the ledger changed since the last rollup.
//
// The rollup redoes only the dates that writes touched, so every write that
// can move a feature_rollups row has to leave a mark. Triggers make that
// independent of the code doing the writing: ingest, a reprice, the repo
// identity heal, hook snapshots, mainline inference, enrich, `label`.
//
// A mark is the UTC hour of an event's timestamp (YYYY-MM-DDTHH), never a
// local date: the writer may run under another TZ than the rollup (a hook
// started with TZ=UTC, say), and the rollup turns hours into its own local
// dates. A timestamp SQLite can't read marks 'full', which rebuilds every
// date rather than failing the writer's statement.
//
// The rollup reads usage_events joined to work_units (repo, branch) and
// sessions (session_id), and session_commits for each bucket's sessions.
// The triggers watch exactly the columns that join and aggregate read, and
// fire only when a value changed.

const hour = (ts: string) => `COALESCE(strftime('%Y-%m-%dT%H', ${ts}), 'full')`;

const markEvent = (row: 'NEW' | 'OLD') =>
  `INSERT OR IGNORE INTO rollup_dirty (hour) VALUES (${hour(`${row}.timestamp`)});`;

const markSession = (id: string) =>
  `INSERT OR IGNORE INTO rollup_dirty (hour)
     SELECT DISTINCT ${hour('timestamp')} FROM usage_events WHERE session_id = ${id};`;

const markBranch = (repo: string, branch: string) =>
  `INSERT OR IGNORE INTO rollup_dirty (hour)
     SELECT DISTINCT ${hour('timestamp')} FROM usage_events WHERE repo = ${repo} AND branch = ${branch};`;

const changed = (cols: string[]) => cols.map((c) => `OLD.${c} IS NOT NEW.${c}`).join(' OR ');

const EVENT_COLUMNS = [
  'timestamp',
  'session_id',
  'repo',
  'branch',
  'project_dir',
  'inferred_feature_key',
  'inferred_feature_name',
  'input_tokens',
  'output_tokens',
  'estimated_cost_usd',
];
const WORK_UNIT_COLUMNS = ['repo', 'branch', 'feature_key', 'feature_name'];
const SESSION_COLUMNS = ['session_id', 'feature_override', 'feature_override_name'];
const COMMIT_COLUMNS = ['session_id', 'subject', 'authored_at'];

/** Idempotent; run after every column these triggers name exists. */
export const ROLLUP_MARK_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS rollup_dirty (hour TEXT PRIMARY KEY) WITHOUT ROWID`,

  `CREATE TRIGGER IF NOT EXISTS rollup_dirty_event_insert AFTER INSERT ON usage_events
   BEGIN ${markEvent('NEW')} END`,
  `CREATE TRIGGER IF NOT EXISTS rollup_dirty_event_update AFTER UPDATE OF ${EVENT_COLUMNS.join(', ')} ON usage_events
   WHEN ${changed(EVENT_COLUMNS)}
   BEGIN ${markEvent('OLD')} ${markEvent('NEW')} END`,
  `CREATE TRIGGER IF NOT EXISTS rollup_dirty_event_delete AFTER DELETE ON usage_events
   BEGIN ${markEvent('OLD')} END`,

  `CREATE TRIGGER IF NOT EXISTS rollup_dirty_work_unit_insert AFTER INSERT ON work_units
   BEGIN ${markBranch('NEW.repo', 'NEW.branch')} END`,
  `CREATE TRIGGER IF NOT EXISTS rollup_dirty_work_unit_update AFTER UPDATE OF ${WORK_UNIT_COLUMNS.join(', ')} ON work_units
   WHEN ${changed(WORK_UNIT_COLUMNS)}
   BEGIN ${markBranch('OLD.repo', 'OLD.branch')} ${markBranch('NEW.repo', 'NEW.branch')} END`,
  `CREATE TRIGGER IF NOT EXISTS rollup_dirty_work_unit_delete AFTER DELETE ON work_units
   BEGIN ${markBranch('OLD.repo', 'OLD.branch')} END`,

  `CREATE TRIGGER IF NOT EXISTS rollup_dirty_session_insert AFTER INSERT ON sessions
   WHEN NEW.feature_override IS NOT NULL OR NEW.feature_override_name IS NOT NULL
   BEGIN ${markSession('NEW.session_id')} END`,
  `CREATE TRIGGER IF NOT EXISTS rollup_dirty_session_update AFTER UPDATE OF ${SESSION_COLUMNS.join(', ')} ON sessions
   WHEN ${changed(SESSION_COLUMNS)}
   BEGIN ${markSession('OLD.session_id')} ${markSession('NEW.session_id')} END`,
  `CREATE TRIGGER IF NOT EXISTS rollup_dirty_session_delete AFTER DELETE ON sessions
   WHEN OLD.feature_override IS NOT NULL OR OLD.feature_override_name IS NOT NULL
   BEGIN ${markSession('OLD.session_id')} END`,

  `CREATE TRIGGER IF NOT EXISTS rollup_dirty_commit_insert AFTER INSERT ON session_commits
   BEGIN ${markSession('NEW.session_id')} END`,
  `CREATE TRIGGER IF NOT EXISTS rollup_dirty_commit_update AFTER UPDATE OF ${COMMIT_COLUMNS.join(', ')} ON session_commits
   WHEN ${changed(COMMIT_COLUMNS)}
   BEGIN ${markSession('OLD.session_id')} ${markSession('NEW.session_id')} END`,
  `CREATE TRIGGER IF NOT EXISTS rollup_dirty_commit_delete AFTER DELETE ON session_commits
   BEGIN ${markSession('OLD.session_id')} END`,
];
