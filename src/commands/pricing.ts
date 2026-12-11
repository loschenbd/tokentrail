import type { RateEntry } from '../../config/pricing.js';
import { offlineReason, readNetworkInputs } from '../lib/network.js';
import { getDb } from '../db/db.js';
import { loadRateBook, saveRate } from '../db/model-rates.js';
import { repriceUsageEvents } from '../db/reprice.js';
import { canonicalModelId } from '../lib/rate-book.js';
import { readSettings } from '../lib/settings.js';
import {
  ANTHROPIC_PRICING_URL,
  lastRefreshResult,
  refreshRatesFromAnthropic,
} from '../services/anthropic-pricing.js';

const money = (n: number | null): string => (n == null ? '—' : `$${Number(n.toFixed(4))}`);

/** `tokentrail pricing`: the rates in effect today, and where each came from. */
export function runPricingShow(): void {
  const db = getDb();
  const book = loadRateBook(db);
  const today = new Date().toISOString().slice(0, 10);
  const keys = new Map<string, { model: string; promptOver: number }>();
  for (const e of book.entries()) keys.set(`${e.model}:${e.promptOver}`, { model: e.model, promptOver: e.promptOver });

  const rows = [...keys.values()]
    .map((k) => book.current(k.model, k.promptOver, today))
    .filter((e): e is RateEntry => e !== null)
    .sort((a, b) => a.model.localeCompare(b.model, 'en', { numeric: true }) || a.promptOver - b.promptOver);

  console.log('Claude rates in effect today, USD per million tokens (estimates).');
  console.log('');
  const header = ['Model', 'Input', 'Output', 'Write 5m', 'Write 1h', 'Read', 'Fast in/out', 'Since', 'Source'];
  const table = rows.map((e) => [
    e.label,
    money(e.input),
    money(e.output),
    money(e.cacheWrite5m),
    money(e.cacheWrite1h),
    money(e.cacheRead),
    e.fastInput == null ? '—' : `${money(e.fastInput)}/${money(e.fastOutput)}`,
    e.effectiveFrom ?? 'always',
    e.source,
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...table.map((r) => r[i]!.length)));
  const line = (r: string[]) => r.map((c, i) => c.padEnd(widths[i]!)).join('  ');
  console.log(line(header));
  for (const r of table) console.log(line(r));

  console.log('');
  const last = lastRefreshResult(db);
  const offline = offlineReason(readNetworkInputs());
  console.log(
    last
      ? `Last checked against Anthropic's pricing page ${last.at.slice(0, 16).replace('T', ' ')} UTC: ${last.status} (${last.message}).`
      : "Not yet checked against Anthropic's pricing page."
  );
  console.log(
    offline
      ? `No checks run while Tokentrail is ${offline}.`
      : readSettings().pricing.autoRefresh
        ? 'The dashboard daemon re-checks daily. `tokentrail pricing refresh` checks now.'
        : 'Daily checks are off (`tokentrail network rates on` turns them back on). `tokentrail pricing refresh` checks now.'
  );
}

/** `tokentrail pricing refresh`: compare with Anthropic's pricing page now. */
export async function runPricingRefresh(opts: { force?: boolean; ifEnabled?: boolean }): Promise<void> {
  const db = getDb();
  const r = await refreshRatesFromAnthropic(db, { force: opts.force, explicit: !opts.ifEnabled });
  switch (r.status) {
    case 'off':
      // --if-enabled is the daemon's daily run: quiet when it's off.
      if (!opts.ifEnabled) console.log(`Skipped the check against Anthropic's pricing page (${r.message}).`);
      return;
    case 'skipped':
      console.log(`Rates were checked recently (${r.message}). Use --force to check again.`);
      return;
    case 'failed':
      console.error(`Couldn't read ${ANTHROPIC_PRICING_URL}: ${r.message}. Keeping the current rates.`);
      process.exitCode = 1;
      return;
    case 'unchanged':
      console.log(`Rates match Anthropic's pricing page (${r.message}).`);
      return;
    case 'updated':
      if (r.added.length) console.log(`New models: ${r.added.join(', ')} (applied to all their events).`);
      if (r.changed.length) console.log(`Price changes: ${r.changed.join(', ')} (applied from today).`);
      console.log(`Repriced ${r.repriced} events.`);
  }
}

export type PricingSetOptions = {
  input: string;
  output: string;
  cacheRead?: string;
  cacheWrite5m?: string;
  cacheWrite1h?: string;
  fastInput?: string;
  fastOutput?: string;
  from?: string;
  promptOver?: string;
  label?: string;
};

function rateArg(name: string, value: string | undefined): number | null {
  if (value === undefined) return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new Error(`--${name} must be a non-negative number of dollars per million tokens`);
  return n;
}

// undefined → `fallback` (YYYY-MM-DD or null for every event).
function fromArg(value: string | undefined, fallback: string | null): string | null {
  if (value === undefined) return fallback;
  if (value === 'always') return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error('--from must be YYYY-MM-DD or "always"');
  return value;
}

/**
 * `tokentrail pricing set <model>`: record a rate by hand. It overrides the
 * bundled and fetched rates from --from on, until `pricing unset`. --from
 * defaults to today for a model the book already prices, and to every
 * event for a new one (whose events were only priced as its family).
 */
export function runPricingSet(rawModel: string, opts: PricingSetOptions): void {
  const model = canonicalModelId(rawModel);
  const input = rateArg('input', opts.input)!;
  const output = rateArg('output', opts.output)!;
  let fastInput = rateArg('fast-input', opts.fastInput);
  let fastOutput = rateArg('fast-output', opts.fastOutput);
  if ((fastInput == null) !== (fastOutput == null)) throw new Error('set --fast-input and --fast-output together');
  const promptOver = opts.promptOver ? Number.parseInt(opts.promptOver, 10) : 0;
  const db = getDb();
  const book = loadRateBook(db);
  // Rates left out keep the model's current multipliers of input (Opus 5.5
  // reads at 0.05x, not the usual 0.1x; a new tier takes the base tier's)
  // and the tier's fast-mode rates; a model the book doesn't know gets the
  // standard 1.25x / 2x / 0.1x.
  const sameTier = book.current(model, promptOver);
  const current = sameTier ?? book.current(model, 0);
  const ratio = (rate: number | undefined, fallback: number): number =>
    current && current.input > 0 && rate !== undefined ? rate / current.input : fallback;
  if (fastInput == null && sameTier) {
    fastInput = sameTier.fastInput;
    fastOutput = sameTier.fastOutput;
  }
  const today = new Date().toISOString().slice(0, 10);
  const entry: RateEntry = {
    model,
    label: opts.label ?? sameTier?.label ?? current?.label ?? model,
    promptOver,
    effectiveFrom: fromArg(opts.from, book.hasModel(model) ? today : null),
    source: 'manual',
    input,
    output,
    cacheWrite5m: rateArg('cache-write-5m', opts.cacheWrite5m) ?? input * ratio(current?.cacheWrite5m, 1.25),
    cacheWrite1h: rateArg('cache-write-1h', opts.cacheWrite1h) ?? input * ratio(current?.cacheWrite1h, 2),
    cacheRead: rateArg('cache-read', opts.cacheRead) ?? input * ratio(current?.cacheRead, 0.1),
    fastInput,
    fastOutput,
  };
  saveRate(db, entry);
  const repriced = repriceUsageEvents(db);
  console.log(
    `Set ${model} to ${money(input)} in / ${money(output)} out, cache read ${money(entry.cacheRead)}, ` +
      `for events ${entry.effectiveFrom ? `from ${entry.effectiveFrom}` : 'on every day'}. ` +
      `It overrides published rates until \`tokentrail pricing unset ${model}\`. Repriced ${repriced} events.`
  );
}

/** `tokentrail pricing unset <model>`: remove hand-set rates for a model. */
export function runPricingUnset(rawModel: string, opts: { from?: string }): void {
  const model = canonicalModelId(rawModel);
  const db = getDb();
  const sql =
    opts.from === undefined
      ? db.prepare(`DELETE FROM model_rates WHERE model = ? AND source = 'manual'`).run(model)
      : db
          .prepare(`DELETE FROM model_rates WHERE model = ? AND source = 'manual' AND effective_from = ?`)
          .run(model, fromArg(opts.from, null) ?? '');
  const repriced = sql.changes > 0 ? repriceUsageEvents(db) : 0;
  console.log(`Removed ${sql.changes} hand-set rate${sql.changes === 1 ? '' : 's'} for ${model}. Repriced ${repriced} events.`);
}
