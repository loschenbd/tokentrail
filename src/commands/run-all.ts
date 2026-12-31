import { runIngest } from './ingest.js';
import { runEnrich } from './enrich.js';
import { runRollup } from './rollup.js';
import { runSync } from './sync.js';

export type RunAllOptions = {
  skipSync?: boolean;
  skipEnrich?: boolean;
  skipBackfill?: boolean;
};

export async function runAll(opts: RunAllOptions = {}): Promise<void> {
  const t0 = Date.now();
  console.log('Tokentrail — following the full trail.\n');

  console.log('→ ingest');
  await runIngest();

  if (!opts.skipBackfill) {
    console.log('\n→ commits --backfill');
    const { backfillCommits } = await import('./commits.js');
    await backfillCommits();

    console.log('\n→ prs --backfill');
    const { backfillPrs } = await import('./prs.js');
    await backfillPrs();
  }

  if (!opts.skipEnrich) {
    console.log('\n→ enrich');
    await runEnrich();
  }

  try {
    console.log('\n→ cursor');
    const { runCursor } = await import('./cursor.js');
    await runCursor({});
  } catch (err) {
    console.warn(`Cursor stage failed (non-fatal): ${(err as Error).message}`);
  }

  try {
    console.log('\n→ copilot');
    const { runCopilot } = await import('./copilot.js');
    await runCopilot();
  } catch (err) {
    console.warn(`Copilot stage failed (non-fatal): ${(err as Error).message}`);
  }

  try {
    console.log('\n→ codex');
    const { runCodex } = await import('./codex.js');
    await runCodex();
  } catch (err) {
    console.warn(`Codex stage failed (non-fatal): ${(err as Error).message}`);
  }

  try {
    // Once a day at most, and skipped when it's switched off or offline
    // (lib/network.ts). Runs before rollup so a repricing lands in this
    // run's totals.
    const { networkAllowed } = await import('../lib/network.js');
    if (networkAllowed('rates')) {
      console.log('\n→ pricing refresh');
      const { refreshRatesFromAnthropic } = await import('../services/anthropic-pricing.js');
      const { getDb } = await import('../db/db.js');
      // Never throws; a failed check keeps the current rates.
      const r = await refreshRatesFromAnthropic(getDb());
      console.log(`Rates ${r.status}: ${r.message}.`);
    }
  } catch (err) {
    console.warn(`Pricing refresh failed (non-fatal): ${(err as Error).message}`);
  }

  try {
    // Refines attribution only; a failure here must not cost the rollup
    // and sync that follow.
    console.log('\n→ infer-mainline');
    const { runInferMainline } = await import('./infer-mainline.js');
    await runInferMainline();
  } catch (err) {
    console.warn(`Infer-mainline stage failed (non-fatal): ${(err as Error).message}`);
  }

  console.log('\n→ rollup');
  await runRollup();

  if (!opts.skipSync) {
    console.log('\n→ sync');
    await runSync();
  }

  const seconds = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`\nTrail walked in ${seconds}s.`);
}
