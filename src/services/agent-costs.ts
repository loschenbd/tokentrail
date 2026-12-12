import type DatabaseType from 'better-sqlite3';
import { median, percentile } from '../lib/stats.js';
import { eventsVisiblePredicate, hiddenFeatureKeys } from '../dashboard/lib/hidden-projects.js';

// What Claude Code subagents and Workflow runs cost. Their usage is stored
// under the parent session with agent_id set (and workflow_id for agents a
// Workflow started); see ingest v4.

export type AgentRunKind = 'subagent' | 'workflow';

export type AgentRun = {
  kind: AgentRunKind;
  // agent_id for a subagent, the wf_… folder name for a Workflow run.
  id: string;
  sessionId: string;
  // Local day of the run's first call.
  date: string;
  cost: number;
  // Agents in the run (1 for a subagent).
  agents: number;
  agentType: string | null;
  // What it was asked to do; for a Workflow run, its first agent's task.
  description: string | null;
  projectDir: string | null;
};

export type RunStats = { cost: number; runs: number; median: number; p99: number };

export type AgentCostSummary = {
  days: number;
  total: number;
  mainThread: number;
  subagents: RunStats;
  workflows: RunStats;
  byType: Array<{ agentType: string; cost: number; runs: number }>;
  topSubagents: AgentRun[];
  topWorkflows: AgentRun[];
};

/**
 * Every subagent and Workflow run with a call on or after `sinceIso`.
 * `visibleSql` is an extra usage_events filter over alias `e` (hidden projects).
 */
export function agentRuns(db: DatabaseType.Database, sinceIso: string, visibleSql = '1=1'): AgentRun[] {
  const subagents = db
    .prepare(
      `SELECT 'subagent' AS kind, e.agent_id AS id, MIN(e.session_id) AS sessionId,
              date(MIN(e.timestamp), 'localtime') AS date, SUM(e.estimated_cost_usd) AS cost,
              1 AS agents, COALESCE(MAX(e.agent_type), MAX(a.agent_type)) AS agentType,
              COALESCE('/' || MAX(a.skill) || ' (forked skill)', MAX(a.description)) AS description,
              MIN(e.project_dir) AS projectDir
       FROM usage_events e
       LEFT JOIN agents a ON a.agent_id = e.agent_id
       WHERE e.source = 'jsonl' AND e.agent_id IS NOT NULL AND e.workflow_id IS NULL
         AND e.timestamp >= @since AND ${visibleSql}
       GROUP BY e.agent_id`
    )
    .all({ since: sinceIso }) as AgentRun[];
  const workflows = db
    .prepare(
      `SELECT 'workflow' AS kind, e.workflow_id AS id, MIN(e.session_id) AS sessionId,
              date(MIN(e.timestamp), 'localtime') AS date, SUM(e.estimated_cost_usd) AS cost,
              COUNT(DISTINCT e.agent_id) AS agents, NULL AS agentType,
              NULL AS description,
              MIN(e.project_dir) AS projectDir
       FROM usage_events e
       WHERE e.source = 'jsonl' AND e.workflow_id IS NOT NULL AND e.timestamp >= @since
         AND ${visibleSql}
       GROUP BY e.workflow_id`
    )
    .all({ since: sinceIso }) as AgentRun[];
  const described = workflowDescriptions(db, workflows.map((w) => w.id));
  for (const w of workflows) w.description = described.get(w.id) ?? null;
  return [...subagents, ...workflows];
}

/**
 * Each workflow's description: its first agent's, among those with one. One
 * pass over the events for all the workflows, where a subquery per workflow
 * walked the timestamp index from the start for each (0.3 s a rollup on a
 * 190k-event ledger).
 */
function workflowDescriptions(db: DatabaseType.Database, ids: string[]): Map<string, string> {
  const out = new Map<string, { description: string; firstAt: string }>();
  if (ids.length === 0) return new Map();
  const firsts = db
    .prepare(
      `SELECT a.workflow_id AS workflowId, a.description AS description, MIN(f.timestamp) AS firstAt
       FROM agents a JOIN usage_events f ON f.agent_id = a.agent_id
       WHERE a.workflow_id IN (SELECT value FROM json_each(?)) AND a.description IS NOT NULL
       GROUP BY a.agent_id`
    )
    .all(JSON.stringify(ids)) as Array<{ workflowId: string; description: string; firstAt: string }>;
  for (const f of firsts) {
    const best = out.get(f.workflowId);
    if (!best || f.firstAt < best.firstAt) out.set(f.workflowId, f);
  }
  return new Map([...out].map(([id, f]) => [id, f.description]));
}

function runStats(runs: AgentRun[]): RunStats {
  const costs = runs.map((r) => r.cost);
  return {
    cost: costs.reduce((a, b) => a + b, 0),
    runs: runs.length,
    median: median(costs),
    p99: percentile(costs, 0.99),
  };
}

/**
 * Claude Code spend over the last `days` days, split by who made the calls.
 * `hidden` (settings.hiddenProjects patterns) leaves those projects out.
 */
export function agentCostSummary(
  db: DatabaseType.Database,
  opts: { days: number; top: number; now?: Date; hidden?: string[] }
): AgentCostSummary {
  const now = opts.now ?? new Date();
  const since = new Date(now.getTime() - opts.days * 86_400_000).toISOString();
  const hidden = opts.hidden ?? [];
  const keys = hidden.length > 0 ? hiddenFeatureKeys(db, hidden) : [];
  const visible = eventsVisiblePredicate(hidden, keys);
  const total =
    (
      db
        .prepare(
          `SELECT COALESCE(SUM(estimated_cost_usd), 0) AS total FROM usage_events
           WHERE source = 'jsonl' AND timestamp >= ? AND ${visible}`
        )
        .get(since) as { total: number }
    ).total;
  const runs = agentRuns(db, since, eventsVisiblePredicate(hidden, keys, 'e'));
  const subagentRuns = runs.filter((r) => r.kind === 'subagent');
  const workflowRuns = runs.filter((r) => r.kind === 'workflow');
  const subagents = runStats(subagentRuns);
  const workflows = runStats(workflowRuns);
  const byType = db
    .prepare(
      `SELECT COALESCE(agent_type, 'unknown') AS agentType, SUM(estimated_cost_usd) AS cost,
              COUNT(DISTINCT agent_id) AS runs
       FROM usage_events
       WHERE source = 'jsonl' AND agent_id IS NOT NULL AND timestamp >= ? AND ${visible}
       GROUP BY 1 ORDER BY cost DESC`
    )
    .all(since) as AgentCostSummary['byType'];
  const byCost = (a: AgentRun, b: AgentRun) => b.cost - a.cost;
  return {
    days: opts.days,
    total,
    mainThread: total - subagents.cost - workflows.cost,
    subagents,
    workflows,
    byType,
    topSubagents: [...subagentRuns].sort(byCost).slice(0, opts.top),
    topWorkflows: [...workflowRuns].sort(byCost).slice(0, opts.top),
  };
}
