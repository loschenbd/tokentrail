import { agentCostSummary, type AgentCostSummary, type AgentRun, type RunStats } from '../services/agent-costs.js';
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

// One row per cost group for the CSV: who made the calls, then agent types.
type AgentCsvRow = { group: 'thread' | 'agent_type'; name: string; cost: number; runs: number | null; median: number | null; p99: number | null };

function csvRows(s: AgentCostSummary): AgentCsvRow[] {
  return [
    { group: 'thread', name: 'main', cost: s.mainThread, runs: null, median: null, p99: null },
    { group: 'thread', name: 'subagents', cost: s.subagents.cost, runs: s.subagents.runs, median: s.subagents.median, p99: s.subagents.p99 },
    { group: 'thread', name: 'workflows', cost: s.workflows.cost, runs: s.workflows.runs, median: s.workflows.median, p99: s.workflows.p99 },
    ...s.byType.map((t) => ({ group: 'agent_type' as const, name: t.agentType, cost: t.cost, runs: t.runs, median: null, p99: null })),
  ];
}

const stats4 = (r: RunStats) => ({ cost: round4(r.cost), runs: r.runs, median: round4(r.median), p99: round4(r.p99) });
const run4 = (r: AgentRun) => ({ ...r, cost: round4(r.cost) });

/**
 * `tokentrail agents`: what subagents and Workflow runs cost, beside the
 * main conversation thread, over the last N days.
 */
export function runAgents(opts: { days?: number; top?: number; format?: OutputFormat }): void {
  const format = opts.format ?? 'text';
  const db = openDbFor(format);
  const days = Math.max(1, opts.days ?? 30);
  const top = Math.max(1, opts.top ?? 5);
  const hidden = patternsFor(format);
  const s = agentCostSummary(db, { days, top, hidden });

  if (format === 'json') {
    printJson(
      envelope(
        'agents',
        {
          command: 'agents',
          days,
          top,
          totalUsd: round4(s.total),
          mainThreadUsd: round4(s.mainThread),
          subagents: stats4(s.subagents),
          workflows: stats4(s.workflows),
          byType: s.byType.map((t) => ({ ...t, cost: round4(t.cost) })),
          topSubagents: s.topSubagents.map(run4),
          topWorkflows: s.topWorkflows.map(run4),
        },
        { hiddenPatterns: hidden.length }
      )
    );
    return;
  }
  if (format === 'csv') {
    printCsv(
      toCsv(
        `# tokentrail agents · last ${days} days · Claude Code spend by thread and agent type · costs are estimated`,
        [
          { header: 'group', value: (r: AgentCsvRow) => r.group },
          { header: 'name', value: (r) => r.name },
          { header: 'cost_usd', value: (r) => round4(r.cost) },
          { header: 'share_pct', value: (r) => (s.total > 0 ? Math.round((r.cost / s.total) * 1000) / 10 : null) },
          { header: 'runs', value: (r) => r.runs },
          { header: 'median_run_usd', value: (r) => (r.median === null ? null : round4(r.median)) },
          { header: 'p99_run_usd', value: (r) => (r.p99 === null ? null : round4(r.p99)) },
        ],
        csvRows(s)
      )
    );
    return;
  }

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
  printHiddenNote(hidden.length);
}
