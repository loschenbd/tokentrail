import type DatabaseType from 'better-sqlite3';
import {
  eventsVisiblePredicate,
  hiddenFeatureKeys,
  repoVisiblePredicate,
} from '../dashboard/lib/hidden-projects.js';
import {
  envelope,
  openDbFor,
  patternsFor,
  printCsv,
  printJson,
  round4,
  toCsv,
  type OutputFormat,
  printHiddenNote,
} from '../lib/output-format.js';

export type SessionsOptions = {
  top?: number;
  outsideOnly?: boolean;
  feature?: string;
  format?: OutputFormat;
};

export type SessionRow = {
  sessionId: string;
  // Local date of the first event, YYYY-MM-DD ('' when unknown).
  date: string;
  firstSeenAt: string | null;
  title: string | null;
  projectDir: string | null;
  repo: string | null;
  branch: string | null;
  featureKey: string | null;
  labelKey: string | null;
  labelName: string | null;
  costUsd: number;
  events: number;
  commitCount: number;
  firstCommitSubject: string | null;
  prCount: number;
  subagentCostUsd: number;
  subagentRuns: number;
  workflowCostUsd: number;
  workflowRuns: number;
  mainThreadCostUsd: number;
};

/** The costliest sessions, with their dominant (repo, branch) and feature. */
export function buildSessions(
  db: DatabaseType.Database,
  opts: { top: number; outsideOnly?: boolean; feature?: string; hidden?: string[] }
): SessionRow[] {
  const top = Math.max(1, opts.top);
  const hidden = opts.hidden ?? [];

  // Join sessions to their dominant (repo, branch) and rollup-feature.
  // A single session might span multiple branches (rare) — we pick the
  // one with the most events to label it.
  const filterClauses: string[] = [];
  if (opts.outsideOnly) {
    filterClauses.push(`(e.repo IS NULL OR e.repo = '')`);
  }
  if (opts.feature) {
    // Match against the session's override OR its work-unit-derived key,
    // so the filter agrees with what `tokentrail report` uses as the
    // bucket name.
    filterClauses.push(
      `(COALESCE(s.feature_override, '') LIKE '%' || @feature || '%'
        OR COALESCE(w.feature_key, '') LIKE '%' || @feature || '%')`
    );
  }
  if (hidden.length > 0) {
    filterClauses.push(eventsVisiblePredicate(hidden, hiddenFeatureKeys(db, hidden), 'e'));
    filterClauses.push(repoVisiblePredicate(hidden, 's.project_dir'));
  }
  const where = filterClauses.length ? `WHERE ${filterClauses.join(' AND ')}` : '';

  const rows = db
    .prepare(
      `SELECT
         e.session_id,
         s.title,
         s.project_dir,
         s.feature_override AS override_key,
         s.feature_override_name AS override_name,
         e.repo,
         e.branch,
         w.feature_key,
         SUM(e.estimated_cost_usd) AS cost,
         COUNT(*) AS events,
         COALESCE(SUM(CASE WHEN e.agent_id IS NOT NULL AND e.workflow_id IS NULL
                           THEN e.estimated_cost_usd END), 0) AS subagent_cost,
         COUNT(DISTINCT CASE WHEN e.workflow_id IS NULL THEN e.agent_id END) AS subagent_runs,
         COALESCE(SUM(CASE WHEN e.workflow_id IS NOT NULL THEN e.estimated_cost_usd END), 0) AS workflow_cost,
         COUNT(DISTINCT e.workflow_id) AS workflow_runs,
         MIN(e.timestamp) AS first_seen_at,
         (SELECT COUNT(*) FROM session_commits c WHERE c.session_id = e.session_id) AS commit_count,
         (SELECT c.subject FROM session_commits c WHERE c.session_id = e.session_id
            ORDER BY c.authored_at LIMIT 1) AS first_commit_subject,
         (SELECT COUNT(*) FROM session_prs p WHERE p.session_id = e.session_id) AS pr_count
       FROM usage_events e
       -- LEFT: a call whose session has no row yet (Copilot, the session-end
       -- hook) still counts toward its session, just without a title.
       LEFT JOIN sessions s ON s.session_id = e.session_id
       LEFT JOIN work_units w ON w.repo = e.repo AND w.branch = e.branch
       ${where}
       GROUP BY e.session_id
       ORDER BY cost DESC
       LIMIT @top`
    )
    .all({ top, feature: opts.feature ?? '' }) as Array<{
    session_id: string;
    title: string | null;
    project_dir: string | null;
    repo: string | null;
    branch: string | null;
    feature_key: string | null;
    override_key: string | null;
    override_name: string | null;
    cost: number;
    events: number;
    first_seen_at: string | null;
    commit_count: number;
    first_commit_subject: string | null;
    pr_count: number;
    subagent_cost: number;
    subagent_runs: number;
    workflow_cost: number;
    workflow_runs: number;
  }>;

  return rows.map((r) => ({
    sessionId: r.session_id,
    date: (r.first_seen_at ?? '').slice(0, 10),
    firstSeenAt: r.first_seen_at,
    title: r.title,
    projectDir: r.project_dir,
    repo: r.repo,
    branch: r.branch,
    featureKey: r.feature_key,
    labelKey: r.override_key,
    labelName: r.override_name,
    costUsd: r.cost ?? 0,
    events: r.events,
    commitCount: r.commit_count,
    firstCommitSubject: r.first_commit_subject,
    prCount: r.pr_count,
    subagentCostUsd: r.subagent_cost,
    subagentRuns: r.subagent_runs,
    workflowCostUsd: r.workflow_cost,
    workflowRuns: r.workflow_runs,
    mainThreadCostUsd: (r.cost ?? 0) - r.subagent_cost - r.workflow_cost,
  }));
}

export async function runSessions(opts: SessionsOptions): Promise<void> {
  const format = opts.format ?? 'text';
  const db = openDbFor(format);
  const top = Math.max(1, opts.top ?? 20);
  const hidden = patternsFor(format);
  const rows = buildSessions(db, { top, outsideOnly: opts.outsideOnly, feature: opts.feature, hidden });

  if (format === 'json') {
    printJson(
      envelope(
        'sessions',
        {
          command: 'sessions',
          top,
          filters: { outsideOnly: Boolean(opts.outsideOnly), feature: opts.feature ?? null },
          sessions: rows.map((r) => ({
            ...r,
            costUsd: round4(r.costUsd),
            subagentCostUsd: round4(r.subagentCostUsd),
            workflowCostUsd: round4(r.workflowCostUsd),
            mainThreadCostUsd: round4(r.mainThreadCostUsd),
          })),
        },
        { hiddenPatterns: hidden.length }
      )
    );
    return;
  }
  if (format === 'csv') {
    printCsv(
      toCsv(
        `# tokentrail sessions · top ${top} by cost${opts.feature ? ` · feature=${opts.feature}` : ''}${opts.outsideOnly ? ' · outside repos only' : ''} · costs are estimated`,
        [
          { header: 'session_id', value: (r: SessionRow) => r.sessionId },
          { header: 'date', value: (r) => r.date },
          { header: 'cost_usd', value: (r) => round4(r.costUsd) },
          { header: 'main_thread_usd', value: (r) => round4(r.mainThreadCostUsd) },
          { header: 'subagent_usd', value: (r) => round4(r.subagentCostUsd) },
          { header: 'subagent_runs', value: (r) => r.subagentRuns },
          { header: 'workflow_usd', value: (r) => round4(r.workflowCostUsd) },
          { header: 'workflow_runs', value: (r) => r.workflowRuns },
          { header: 'events', value: (r) => r.events },
          { header: 'repo', value: (r) => r.repo },
          { header: 'branch', value: (r) => r.branch },
          { header: 'project_dir', value: (r) => r.projectDir },
          { header: 'feature_key', value: (r) => r.featureKey },
          { header: 'label_key', value: (r) => r.labelKey },
          { header: 'commits', value: (r) => r.commitCount },
          { header: 'prs', value: (r) => r.prCount },
          { header: 'title', value: (r) => r.title },
        ],
        rows
      )
    );
    return;
  }
  renderSessions(rows);
  printHiddenNote(hidden.length);
}

function renderSessions(rows: SessionRow[]): void {
  if (rows.length === 0) {
    console.log('No sessions match.');
    return;
  }

  console.log(`Top ${rows.length} session${rows.length === 1 ? '' : 's'} by cost:`);
  console.log('─'.repeat(96));
  for (const r of rows) {
    const cost = '$' + r.costUsd.toFixed(2);
    const bucket = r.repo
      ? `${r.repo}#${r.branch ?? '?'}`
      : trimHome(r.projectDir) ?? '(no project dir)';
    const title = r.title ?? '(no first prompt)';
    const labelTag = r.labelKey ? `  [label: ${r.labelKey}]` : '';
    console.log(`${r.date}  ${cost.padStart(10)}  ${bucket}${labelTag}`);
    console.log(`           ${r.sessionId.slice(0, 8)}…  ${title}`);
    if (r.commitCount > 0 && r.firstCommitSubject) {
      const more = r.commitCount > 1 ? ` (+${r.commitCount - 1} more)` : '';
      console.log(`           commits: ${r.firstCommitSubject}${more}`);
    }
    const agentParts: string[] = [];
    if (r.subagentRuns > 0) {
      agentParts.push(`${r.subagentRuns} subagent${r.subagentRuns === 1 ? '' : 's'} $${r.subagentCostUsd.toFixed(2)}`);
    }
    if (r.workflowRuns > 0) {
      agentParts.push(`${r.workflowRuns} workflow${r.workflowRuns === 1 ? '' : 's'} $${r.workflowCostUsd.toFixed(2)}`);
    }
    if (agentParts.length > 0) {
      console.log(`           agents: ${agentParts.join(' · ')} (main thread $${r.mainThreadCostUsd.toFixed(2)})`);
    }
    if (r.prCount > 0) {
      console.log(`           PRs: ${r.prCount} linked`);
    }
    console.log('');
  }
}

function trimHome(p: string | null): string | null {
  if (!p) return null;
  const home = process.env.HOME ?? '';
  if (home && p.startsWith(home + '/')) return '~' + p.slice(home.length);
  if (home && p === home) return '~';
  return p;
}
