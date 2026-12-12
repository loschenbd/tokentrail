import type DatabaseType from 'better-sqlite3';
import { median, percentile } from '../lib/stats.js';
import { compareText } from '../lib/sqlite-order.js';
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

// One agent's calls in the window, or one Workflow agent's (agentId and
// workflowId are never both null).
type Group = {
  agentId: string | null;
  workflowId: string | null;
  sessionId: string;
  firstAt: string;
  day: string;
  cost: number;
  agentType: string | null;
  projectDir: string | null;
};

type AgentRow = { agent_id: string; workflow_id: string | null; agent_type: string | null; skill: string | null; description: string | null };

const minText = (a: string | null, b: string | null) => (a === null ? b : b === null || compareText(a, b) <= 0 ? a : b);

/**
 * Every subagent and Workflow run with a call on or after `sinceIso`, as its
 * calls in that window show it: its cost, first day, agents and, for a
 * Workflow run, its first agent's task. `visibleSql` is an extra usage_events
 * filter over alias `e` (hidden projects).
 *
 * One grouped walk of the window, by agent and workflow, folded here into
 * runs. A query per kind of run walked the window twice, and looking up each
 * Workflow's first agent read every event in the ledger (no index leads with
 * agent_id): about 0.1 s of every anomaly pass.
 */
export function agentRuns(db: DatabaseType.Database, sinceIso: string, visibleSql = '1=1'): AgentRun[] {
  // Ordered so subagents come by id, then each Workflow's groups together.
  const groups = db
    .prepare(
      `SELECT e.agent_id AS agentId, e.workflow_id AS workflowId, MIN(e.session_id) AS sessionId,
              MIN(e.timestamp) AS firstAt, date(MIN(e.timestamp), 'localtime') AS day,
              SUM(e.estimated_cost_usd) AS cost, MAX(e.agent_type) AS agentType, MIN(e.project_dir) AS projectDir
       FROM usage_events e
       WHERE e.source = 'jsonl' AND (e.agent_id IS NOT NULL OR e.workflow_id IS NOT NULL)
         AND e.timestamp >= @since AND ${visibleSql}
       GROUP BY e.agent_id, e.workflow_id
       ORDER BY e.workflow_id, e.agent_id`
    )
    .all({ since: sinceIso }) as Group[];

  // Each agent's first call in the window, whichever run it was part of.
  const firstCall = new Map<string, string>();
  for (const g of groups) {
    if (g.agentId === null) continue;
    const at = firstCall.get(g.agentId);
    if (at === undefined || compareText(g.firstAt, at) < 0) firstCall.set(g.agentId, g.firstAt);
  }
  const agents = new Map<string, AgentRow>();
  if (firstCall.size > 0) {
    const rows = db
      .prepare(
        `SELECT agent_id, workflow_id, agent_type, skill, description FROM agents
         WHERE agent_id IN (SELECT value FROM json_each(?)) ORDER BY agent_id`
      )
      .all(JSON.stringify([...firstCall.keys()])) as AgentRow[];
    for (const a of rows) agents.set(a.agent_id, a);
  }
  // A Workflow run's task: its agent with the earliest first call, among
  // those with a description; on a tie, the first by id.
  const tasks = new Map<string, { description: string; firstAt: string }>();
  for (const a of agents.values()) {
    if (a.workflow_id === null || a.description === null) continue;
    const at = firstCall.get(a.agent_id)!;
    const best = tasks.get(a.workflow_id);
    if (!best || compareText(at, best.firstAt) < 0) tasks.set(a.workflow_id, { description: a.description, firstAt: at });
  }

  const out: AgentRun[] = [];
  let run = null as AgentRun | null;
  let runFirstAt = '';
  for (const g of groups) {
    if (g.workflowId === null) {
      const a = agents.get(g.agentId!);
      out.push({
        kind: 'subagent', id: g.agentId!, sessionId: g.sessionId, date: g.day, cost: g.cost, agents: 1,
        agentType: g.agentType ?? a?.agent_type ?? null,
        description: a?.skill != null ? `/${a.skill} (forked skill)` : (a?.description ?? null),
        projectDir: g.projectDir,
      });
      continue;
    }
    if (run?.id !== g.workflowId) {
      run = {
        kind: 'workflow', id: g.workflowId, sessionId: g.sessionId, date: g.day, cost: 0, agents: 0,
        agentType: null, description: tasks.get(g.workflowId)?.description ?? null, projectDir: g.projectDir,
      };
      runFirstAt = g.firstAt;
      out.push(run);
    }
    run.sessionId = minText(run.sessionId, g.sessionId)!;
    run.projectDir = minText(run.projectDir, g.projectDir);
    run.cost += g.cost;
    if (g.agentId !== null) run.agents++;
    if (compareText(g.firstAt, runFirstAt) < 0) {
      runFirstAt = g.firstAt;
      run.date = g.day;
    }
  }
  return out;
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
