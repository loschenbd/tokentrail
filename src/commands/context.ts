import {
  contextCostSummary,
  LONG_CONTEXT_TOKENS,
  REBUILD,
  REBUILD_CAUSES,
  type ContextCostSummary,
} from '../services/context-costs.js';
import type { CostParts } from '../lib/cost.js';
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

const pct = (part: number, total: number): string =>
  total > 0 ? `${Math.round((part / total) * 100)}%`.padStart(4) : '   —';

const k = (tokens: number): string => `${Math.round(tokens / 1000).toLocaleString('en-US')}k`;

const PART_NAMES: Record<keyof CostParts, string> = {
  cacheRead: 'cache_read',
  output: 'output',
  cacheWrite1h: 'cache_write_1h',
  cacheWrite5m: 'cache_write_5m',
  input: 'uncached_input',
  webSearch: 'web_search',
};

// One row per cost group for the CSV: token kind, context band, rebuild cause.
type ContextCsvRow = {
  group: 'part' | 'band' | 'rebuild';
  name: string;
  cost: number;
  calls: number | null;
  perCall: number | null;
  cacheReads: number | null;
};

function csvRows(s: ContextCostSummary): ContextCsvRow[] {
  return [
    ...(Object.keys(PART_NAMES) as Array<keyof CostParts>).map((k) => ({
      group: 'part' as const, name: PART_NAMES[k], cost: s.parts[k], calls: null, perCall: null, cacheReads: null,
    })),
    ...s.bands.map((b) => ({
      group: 'band' as const, name: b.label, cost: b.cost, calls: b.calls, perCall: b.costPerCall, cacheReads: b.cacheReadCost,
    })),
    ...s.rebuilds.map((r) => ({
      group: 'rebuild' as const, name: r.cause, cost: r.writeCost, calls: r.calls, perCall: null, cacheReads: null,
    })),
  ];
}

const opt4 = (n: number | null): number | null => (n === null ? null : round4(n));

/**
 * `tokentrail context`: what carrying context costs. Each call re-sends the
 * conversation, billed as cache reads on a hit and cache writes on a miss.
 */
export function runContext(opts: { days?: number; top?: number; format?: OutputFormat }): void {
  const format = opts.format ?? 'text';
  const db = openDbFor(format);
  const days = Math.max(1, opts.days ?? 30);
  const top = Math.max(1, opts.top ?? 5);
  const hidden = patternsFor(format);
  const s = contextCostSummary(db, { days, top, hidden });

  if (format === 'json') {
    const parts = Object.fromEntries(
      (Object.keys(s.parts) as Array<keyof CostParts>).map((k) => [k, round4(s.parts[k])])
    );
    printJson(
      envelope(
        'context',
        {
          command: 'context',
          days,
          top,
          calls: s.calls,
          totalUsd: round4(s.total),
          parts,
          bands: s.bands.map((b) => ({
            ...b,
            cost: round4(b.cost),
            costPerCall: round4(b.costPerCall),
            avgPromptTokens: Math.round(b.avgPromptTokens),
            cacheReadCost: round4(b.cacheReadCost),
          })),
          longContextTokens: LONG_CONTEXT_TOKENS,
          longContextReadUsd: round4(s.longContextReadCost),
          rebuilds: s.rebuilds.map((r) => ({
            ...r,
            label: REBUILD_CAUSES[r.cause],
            cost: round4(r.cost),
            writeCost: round4(r.writeCost),
          })),
          sessions: s.sessions.map((x) => ({
            ...x,
            cost: round4(x.cost),
            avgPromptTokens: Math.round(x.avgPromptTokens),
            cacheReadCost: round4(x.cacheReadCost),
            rebuildWriteCost: round4(x.rebuildWriteCost),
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
        `# tokentrail context · last ${days} days · Claude Code spend by token kind (part), context size (band) and cache rebuild cause (rebuild; cost = cache writes) · costs are estimated`,
        [
          { header: 'group', value: (r: ContextCsvRow) => r.group },
          { header: 'name', value: (r) => r.name },
          { header: 'cost_usd', value: (r) => round4(r.cost) },
          { header: 'share_pct', value: (r) => (r.group !== 'rebuild' && s.total > 0 ? Math.round((r.cost / s.total) * 1000) / 10 : null) },
          { header: 'calls', value: (r) => r.calls },
          { header: 'cost_per_call_usd', value: (r) => opt4(r.perCall) },
          { header: 'cache_read_usd', value: (r) => opt4(r.cacheReads) },
        ],
        csvRows(s)
      )
    );
    return;
  }

  console.log(`Claude Code spend by context size, last ${days} days (estimated).`);
  if (s.calls === 0) {
    console.log('\nNo Claude Code calls in this window.');
    printHiddenNote(hidden.length);
    return;
  }

  console.log('\nWhere it went:');
  const parts: Array<[string, number]> = [
    ['Cache reads', s.parts.cacheRead],
    ['Output', s.parts.output],
    ['Cache writes (1 hour)', s.parts.cacheWrite1h],
    ['Cache writes (5 min)', s.parts.cacheWrite5m],
    ['Uncached input', s.parts.input],
    ['Web search', s.parts.webSearch],
  ];
  for (const [label, cost] of parts.sort((a, b) => b[1] - a[1])) {
    if (cost < 0.005) continue;
    console.log(`  ${label.padEnd(24)}${usd(cost).padStart(12)}  ${pct(cost, s.total)}`);
  }
  console.log(`  ${'Total'.padEnd(24)}${usd(s.total).padStart(12)}  ${s.calls.toLocaleString('en-US')} calls`);

  console.log('\nBy context size per call:');
  console.log(`  ${'Context'.padEnd(14)}${'Calls'.padStart(8)}${'Cost'.padStart(13)}  Share${'Per call'.padStart(10)}${'Cache reads'.padStart(13)}`);
  for (const b of s.bands) {
    if (b.calls === 0) continue;
    console.log(
      `  ${b.label.padEnd(14)}${b.calls.toLocaleString('en-US').padStart(8)}${usd(b.cost).padStart(13)}  ${pct(b.cost, s.total)} ` +
        `${usd(b.costPerCall).padStart(10)}${usd(b.cacheReadCost).padStart(13)}`
    );
  }
  if (s.longContextReadCost >= 0.01) {
    console.log(
      `  Context past ${k(LONG_CONTEXT_TOKENS)} tokens cost ${usd(s.longContextReadCost)} in cache reads (${pct(s.longContextReadCost, s.total).trim()} of spend).`
    );
  }

  const rebuilt = s.rebuilds.filter((r) => r.calls > 0);
  if (rebuilt.length > 0) {
    const calls = rebuilt.reduce((a, r) => a + r.calls, 0);
    const writes = rebuilt.reduce((a, r) => a + r.writeCost, 0);
    console.log(
      `\nCache rebuilds: ${calls.toLocaleString('en-US')} calls re-wrote over ${Math.round(REBUILD.minWriteShare * 100)}% of a ${k(REBUILD.minPromptTokens)}+ context, ${usd(writes)} in cache writes.`
    );
    for (const r of rebuilt.sort((a, b) => b.writeCost - a.writeCost)) {
      console.log(`  ${r.calls.toLocaleString('en-US').padStart(6)}  ${usd(r.writeCost).padStart(11)}  ${REBUILD_CAUSES[r.cause]}`);
    }
  }

  if (s.sessions.length > 0) {
    console.log('\nSessions where context cost the most (cache reads + rebuilds):');
    for (const x of s.sessions) {
      const title = (x.title ?? '').replace(/\s+/g, ' ').slice(0, 70);
      console.log(
        `  ${usd(x.cacheReadCost + x.rebuildWriteCost).padStart(11)}  of ${usd(x.cost)} · peak ${k(x.peakPromptTokens)}, avg ${k(x.avgPromptTokens)} · ` +
          `${x.calls.toLocaleString('en-US')} calls · ${x.rebuilds} rebuild${x.rebuilds === 1 ? '' : 's'}`
      );
      console.log(`               ${x.sessionId.slice(0, 8)}…  ${title}`.trimEnd());
    }
  }
  printHiddenNote(hidden.length);
}
