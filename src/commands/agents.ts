import { getDb } from '../db/db.js';
import { agentCostSummary, type AgentRun, type RunStats } from '../services/agent-costs.js';

const usd = (n: number): string =>
  `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const share = (part: number, total: number): string =>
  total > 0 ? `${Math.round((part / total) * 100)}%`.padStart(4) : '   —';

function statsLine(s: RunStats, noun: string): string {
  if (s.runs === 0) return `no ${noun}s`;
  return `${s.runs.toLocaleString('en-US')} ${noun}${s.runs === 1 ? '' : 's'} · median ${usd(s.median)} · p99 ${usd(s.p99)}`;
}

function runLine(r: AgentRun): string {
  const what =
    r.kind === 'workflow'
      ? `${r.id} · ${r.agents} agent${r.agents === 1 ? '' : 's'}${r.description ? ` · first: ${r.description}` : ''}`
      : `${r.agentType ?? 'subagent'} · ${r.description ?? r.id}`;
  return `  ${r.date}  ${usd(r.cost).padStart(10)}  ${what}\n                          session ${r.sessionId.slice(0, 8)}…${project(r.projectDir)}`;
}

function project(dir: string | null): string {
  if (!dir) return '';
  const name = dir.split('/').filter(Boolean).pop();
  return name ? `  ${name}` : '';
}

/**
 * `tokentrail agents`: what subagents and Workflow runs cost, beside the
 * main conversation thread, over the last N days.
 */
export function runAgents(opts: { days?: number; top?: number }): void {
  const days = Math.max(1, opts.days ?? 30);
  const top = Math.max(1, opts.top ?? 5);
  const s = agentCostSummary(getDb(), { days, top });

  console.log(`Claude Code spend by who made the calls, last ${days} days (estimated).`);
  console.log('');
  const rows: Array<[string, number, string]> = [
    ['Main threads', s.mainThread, ''],
    ['Subagents', s.subagents.cost, statsLine(s.subagents, 'run')],
    ['Workflows', s.workflows.cost, statsLine(s.workflows, 'run')],
  ];
  for (const [label, cost, detail] of rows) {
    console.log(`  ${label.padEnd(13)}${usd(cost).padStart(12)}  ${share(cost, s.total)}   ${detail}`.trimEnd());
  }
  console.log(`  ${'Total'.padEnd(13)}${usd(s.total).padStart(12)}`);

  if (s.byType.length > 0) {
    console.log('');
    console.log('By agent type:');
    const width = Math.max(...s.byType.map((t) => t.agentType.length)) + 2;
    for (const t of s.byType) {
      console.log(`  ${t.agentType.padEnd(width)}${usd(t.cost).padStart(12)}  ${t.runs.toLocaleString('en-US')} run${t.runs === 1 ? '' : 's'}`);
    }
  }
  if (s.topSubagents.length > 0) {
    console.log('');
    console.log('Costliest subagent runs:');
    for (const r of s.topSubagents) console.log(runLine(r));
  }
  if (s.topWorkflows.length > 0) {
    console.log('');
    console.log('Costliest Workflow runs:');
    for (const r of s.topWorkflows) console.log(runLine(r));
  }
  if (s.subagents.runs === 0 && s.workflows.runs === 0) {
    console.log('');
    console.log('No subagent usage in this window. Runs from before ingest recorded agents show up after the next `tokentrail ingest`.');
  }
}
