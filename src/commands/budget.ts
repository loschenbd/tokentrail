import { getConfig } from '../lib/config.js';
import { buildBudget, type BudgetReport, type BudgetStatus, type SourceBudgetStatus } from '../dashboard/data/budget.js';
import { envelope, openDbFor, printCsv, printJson, toCsv, type OutputFormat } from '../lib/output-format.js';
import { cliUsd } from '../lib/cli-money.js';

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

  console.log(budgetLines(b).join('\n'));
}

/**
 * The budget in words: what's spent, then where the cycle is heading as a
 * sentence ("On track to finish at $1,150.00, 2.3× the budget.") in place of
 * a percentage and a warning sign. The bars stay.
 */
export function budgetLines(b: BudgetReport): string[] {
  const out: string[] = [];
  if (b.budgetUsd > 0) {
    out.push(`Budget — cycle ${b.cycleStart} → ${b.cycleEnd} (day ${b.daysElapsed}/${b.daysInCycle})`, '─'.repeat(64));
    out.push(`  ${renderBar(b.pctUsed, b.projectedPct)}`);
    out.push(`  Spent ${cliUsd(b.spentUsd)} of ${cliUsd(b.budgetUsd)} (${b.pctUsed}%).`);
    if (b.projectionReliable) {
      out.push(`  On track to finish at ${cliUsd(b.projectedUsd)}, ${shareOfBudget(b.projectedUsd, b.budgetUsd)}.`);
      if (b.projectedLowUsd !== null && b.projectedHighUsd !== null) {
        out.push(`  Likely ${cliUsd(b.projectedLowUsd)} to ${cliUsd(b.projectedHighUsd)}, from your usual weekdays and weekends.`);
      }
    } else {
      out.push(`  ${b.pctUsed >= 100 ? 'Already past the budget. ' : ''}Not enough history yet to say where the cycle ends.`);
    }
  } else {
    out.push(`Budget — per-source caps only · cycle ${b.cycleStart} → ${b.cycleEnd} (day ${b.daysElapsed}/${b.daysInCycle})`, '─'.repeat(64));
  }
  if (b.sources.length) {
    out.push('', '  By source:');
    for (const s of b.sources) {
      const heading = s.projectionReliable
        ? ` · on track for ${cliUsd(s.projectedUsd)}, ${shareOfBudget(s.projectedUsd, s.budgetUsd, 'its')}`
        : s.pctUsed >= 100 ? ' · already past its budget' : '';
      out.push(`    ${s.label.padEnd(12)} ${renderBar(s.pctUsed, s.projectedPct)} ${cliUsd(s.spentUsd)} of ${cliUsd(s.budgetUsd)}${heading}`);
    }
  }
  out.push('  (estimated · Claude + Copilot + Codex + Cursor)');
  return out;
}

/**
 * A forecast against its budget in words: "92% of the budget" under it,
 * "2.3× the budget" over it. Within half a percent under, "just under"
 * (not "100% of"); up to 1.05× over, "just over" (not "1.0×", which would
 * read as on budget). Decided by the ratio, not a rounded percentage, so
 * over is never put as on.
 */
export function shareOfBudget(projectedUsd: number, budgetUsd: number, whose: 'the' | 'its' = 'the'): string {
  const ratio = projectedUsd / budgetUsd;
  if (ratio === 1) return `${whose} whole budget`;
  if (ratio < 1) {
    const pct = Math.round(ratio * 100);
    return pct < 100 ? `${pct}% of ${whose} budget` : `just under ${whose} budget`;
  }
  const times = ratio.toFixed(1);
  return times === '1.0' ? `just over ${whose} budget` : `${times}× ${whose} budget`;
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
