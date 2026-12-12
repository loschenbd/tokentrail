import { getConfig } from '../lib/config.js';
import { buildBudget, type BudgetStatus, type SourceBudgetStatus } from '../dashboard/data/budget.js';
import { envelope, openDbFor, printCsv, printJson, toCsv, type OutputFormat } from '../lib/output-format.js';

// `tokentrail budget` — cycle-to-date spend vs the configured monthly budget,
// with where the cycle is heading: the dashboard's forecast, from the last 8
// weeks with weekdays and weekends counted apart. Opt-in: prints setup help
// when no budget is set. All figures estimated (constitution rule 3).
//
// Budgets track total spend, so hiddenProjects never applies here (the
// dashboard's budget card works the same way).
export async function runBudget(opts: { format?: OutputFormat } = {}): Promise<void> {
  const format = opts.format ?? 'text';
  const db = openDbFor(format);
  const cfg = getConfig();
  const b = buildBudget(db, {
    budgetUsd: cfg.monthlyBudgetUsd,
    cycleStartDay: cfg.budgetCycleStartDay,
    sourceBudgets: cfg.sourceBudgets,
  });

  if (format === 'json') {
    printJson(envelope('budget', { command: 'budget', configured: b !== null, budget: b }));
    return;
  }
  if (format === 'csv') {
    type Row = BudgetStatus & { scope: string; label: string };
    const rows: Row[] = b
      ? [
          ...(b.budgetUsd > 0 ? [{ ...b, scope: 'total', label: 'All sources' }] : []),
          ...b.sources.map((s: SourceBudgetStatus) => ({ ...s, scope: s.key, label: s.label })),
        ]
      : [];
    printCsv(
      toCsv(
        `# tokentrail budget · ${b ? `cycle ${b.cycleStart} to ${b.cycleEnd} (end exclusive)` : 'no budget configured'} · spend and projections are estimated`,
        [
          { header: 'scope', value: (r: Row) => r.scope },
          { header: 'label', value: (r) => r.label },
          { header: 'budget_usd', value: (r) => r.budgetUsd },
          { header: 'spent_usd', value: (r) => r.spentUsd },
          { header: 'pct_used', value: (r) => r.pctUsed },
          { header: 'projected_usd', value: (r) => r.projectedUsd },
          { header: 'projected_low_usd', value: (r) => r.projectedLowUsd },
          { header: 'projected_high_usd', value: (r) => r.projectedHighUsd },
          { header: 'projected_pct', value: (r) => r.projectedPct },
          { header: 'projection_reliable', value: (r) => r.projectionReliable },
          { header: 'state', value: (r) => r.state },
          { header: 'cycle_start', value: (r) => r.cycleStart },
          { header: 'cycle_end', value: (r) => r.cycleEnd },
          { header: 'days_elapsed', value: (r) => r.daysElapsed },
          { header: 'days_in_cycle', value: (r) => r.daysInCycle },
        ],
        rows
      )
    );
    return;
  }

  if (!b) {
    console.log('No budget set. Add a monthly budget to track burn rate:');
    console.log('  echo \'{ "monthlyBudgetUsd": 200 }\' > .tokentrail.json');
    console.log('  (or ~/.config/tokentrail/config.json; optional "budgetCycleStartDay": 1-28)');
    return;
  }

  const usd = (n: number) => '$' + n.toFixed(2);
  const bar = renderBar(b.pctUsed, b.projectedPct);
  const tag = b.state === 'over' ? ' ⚠ over' : b.state === 'warn' ? ' ⚠ trending over' : '';

  if (b.budgetUsd > 0) {
    console.log(`Budget — cycle ${b.cycleStart} → ${b.cycleEnd} (day ${b.daysElapsed}/${b.daysInCycle})`);
    console.log('─'.repeat(64));
    console.log(`  ${bar}`);
    console.log(`  Spent      ${usd(b.spentUsd)} of ${usd(b.budgetUsd)}  (${b.pctUsed}%)`);
    if (b.projectionReliable) {
      console.log(`  Projected  ${usd(b.projectedUsd)} by cycle end  (${b.projectedPct}%)${tag}`);
      if (b.projectedLowUsd !== null && b.projectedHighUsd !== null) {
        console.log(`             likely ${usd(b.projectedLowUsd)} to ${usd(b.projectedHighUsd)}, from your usual weekdays and weekends`);
      }
    } else {
      console.log(`  Projected  — not enough history yet to forecast${tag}`);
    }
  } else {
    console.log(`Budget — per-source caps only · cycle ${b.cycleStart} → ${b.cycleEnd} (day ${b.daysElapsed}/${b.daysInCycle})`);
    console.log('─'.repeat(64));
  }
  if (b.sources.length) {
    console.log('');
    console.log('  By source:');
    for (const s of b.sources) {
      const sbar = renderBar(s.pctUsed, s.projectedPct);
      const stag = s.state === 'over' ? ' ⚠ over' : s.state === 'warn' ? ' ⚠ trending over' : '';
      const proj = s.projectionReliable ? `  →${usd(s.projectedUsd)} (${s.projectedPct}%)` : '';
      console.log(`    ${s.label.padEnd(12)} ${sbar} ${usd(s.spentUsd)}/${usd(s.budgetUsd)}${proj}${stag}`);
    }
  }
  console.log('  (estimated · Claude + Copilot + Cursor)');
}

// A 24-cell bar: filled = spent%, a caret marks the projected% position.
function renderBar(pctUsed: number, projectedPct: number): string {
  const width = 24;
  const filled = Math.max(0, Math.min(width, Math.round((pctUsed / 100) * width)));
  const cells: string[] = Array.from({ length: width }, (_, i) => (i < filled ? '█' : '░'));
  const caret = Math.max(0, Math.min(width - 1, Math.round((projectedPct / 100) * width) - 1));
  if (projectedPct > pctUsed) cells[caret] = '▸';
  return `[${cells.join('')}]`;
}
