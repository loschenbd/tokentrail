import { getDb } from '../db/db.js';
import { planFit, type PlanFit } from '../services/plan-fit.js';

// `tokentrail plan`: is the Claude plan the right size? Table by default,
// --json for scripts.

const money = (n: number): string =>
  `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const pct = (n: number | null): string => (n === null ? '—' : `${Math.round(n)}%`);
const day = (iso: string): string => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

function wrap(text: string, width = 88, indent = ''): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(/\s+/)) {
    if (line && (indent + line + ' ' + word).length > width) {
      lines.push(indent + line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  if (line) lines.push(indent + line);
  return lines;
}

export function renderPlanFit(f: PlanFit): string {
  const out: string[] = ['Plan fit (estimated)', ''];
  out.push(f.plan ? `${f.plan.name} · ${money(f.plan.usdPerMonth)} a month` : `Plan: ${f.planName ?? 'not read yet'}`);
  out.push(
    `Claude Code, last ${f.windowDays} days: ${money(f.apiEquivalentUsd)} at API prices`
      + (f.valueMultiple !== null ? ` (${f.valueMultiple.toFixed(1)}× the plan price)` : ''),
  );
  if (f.weeks.length) {
    out.push(
      `Weekly limit, ${f.weeks.length} week${f.weeks.length === 1 ? '' : 's'}: busiest ${pct(f.busiestPct)}, `
        + `median ${pct(f.medianPct)} of finished weeks, ${f.weeksOver90} over 90%, ${f.weeksAtLimit} at the limit`,
    );
    out.push('  ' + f.weeks.map((w) => `${day(w.resetsAt)}${w.closed ? '' : '*'} ${pct(w.pct)}`).join('  '));
    if (f.weeks.some((w) => !w.closed)) out.push('  * so far');
  }
  out.push('');
  out.push(...wrap(f.summary));
  out.push('');
  for (const c of f.caveats) out.push(...wrap(c, 88, '  ').map((l, i) => (i === 0 ? '- ' + l.slice(2) : l)));
  return out.join('\n');
}

export function runPlan(opts: { json?: boolean; weeks?: number } = {}): void {
  const fit = planFit(getDb(), { weeks: Math.max(1, opts.weeks ?? 8) });
  if (opts.json) console.log(JSON.stringify({ schema: 'tokentrail.plan.v1', ...fit }, null, 2));
  else console.log(renderPlanFit(fit));
}
