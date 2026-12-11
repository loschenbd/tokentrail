import type DatabaseType from 'better-sqlite3';
import { ANOMALY } from '../../config/anomaly.js';

// A run of turns in one thread (a session's main thread, or one subagent)
// whose tool calls all failed: the agent called again into the same failure.
// A turn with a call that worked, or with no call, ends the run.
export type RetryLoop = {
  sessionId: string;
  agentId: string | null;
  startedAt: string;
  failedTurns: number;
  // Retries that repeated the previous call exactly (same tool and input).
  unchanged: number;
  // The first attempt, which is worth having, and every turn after it.
  firstUsd: number;
  extraUsd: number;
  // The tool most of the failed calls were, and how many tools in all.
  tool: string;
  tools: number;
};

type Row = {
  session_id: string;
  agent_id: string | null;
  timestamp: string;
  estimated_cost_usd: number;
  tool_outcome: number | null;
  tool_error_sig: string | null;
};

const FAILED = 1;
const SUCCEEDED = 2;

/** Retry loops in the window, from each turn's tool outcome (ingest scan v8). */
export function retryLoops(db: DatabaseType.Database, opts: { since: Date; now?: Date }): RetryLoop[] {
  const rows = db
    .prepare(
      `SELECT session_id, agent_id, timestamp, estimated_cost_usd, tool_outcome, tool_error_sig
       FROM usage_events
       WHERE source = 'jsonl' AND timestamp >= ? AND timestamp <= ?
       ORDER BY session_id, COALESCE(agent_id, ''), timestamp, id`
    )
    .all(opts.since.toISOString(), (opts.now ?? new Date()).toISOString()) as Row[];

  const out: RetryLoop[] = [];
  let run: Row[] = [];
  let thread = '';
  const close = (): void => {
    if (run.length >= ANOMALY.retryLoop.minFailedTurns) out.push(loopOf(run));
    run = [];
  };
  for (const row of rows) {
    const t = `${row.session_id}\u0000${row.agent_id ?? ''}`;
    if (t !== thread) {
      close();
      thread = t;
    }
    const outcome = row.tool_outcome ?? 0;
    if ((outcome & FAILED) !== 0 && (outcome & SUCCEEDED) === 0) run.push(row);
    else close();
  }
  close();
  return out;
}

function loopOf(run: Row[]): RetryLoop {
  const first = run[0]!;
  const byTool = new Map<string, number>();
  let unchanged = 0;
  run.forEach((r, i) => {
    const tool = toolOf(r.tool_error_sig);
    byTool.set(tool, (byTool.get(tool) ?? 0) + 1);
    if (i > 0 && r.tool_error_sig === run[i - 1]!.tool_error_sig) unchanged++;
  });
  const extra = run.slice(1).reduce((s, r) => s + r.estimated_cost_usd, 0);
  return {
    sessionId: first.session_id,
    agentId: first.agent_id,
    startedAt: first.timestamp,
    failedTurns: run.length,
    unchanged,
    firstUsd: first.estimated_cost_usd,
    extraUsd: Math.round(extra * 1e6) / 1e6,
    tool: [...byTool.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]![0],
    tools: byTool.size,
  };
}

// The tool name a signature starts with (jsonl-reader toolSignature).
function toolOf(sig: string | null): string {
  if (!sig) return 'unknown';
  const cut = sig.lastIndexOf(':');
  return cut > 0 ? sig.slice(0, cut) : sig;
}
