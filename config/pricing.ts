// Bundled Claude rate card, per million tokens in USD. Estimates only.
//
// Source: https://platform.claude.com/docs/en/about-claude/pricing
// Checked 2026-11-29.
//
// This is the floor, not the whole story. src/lib/rate-book.ts merges these
// entries with the model_rates table, which `tokentrail pricing refresh`
// fills from Anthropic's pricing page (the daemon runs it daily) and
// `tokentrail pricing set` fills by hand. Each entry is dated: an event is
// priced at the rate in effect when it ran, so a price change moves new
// events without rewriting history. A new or corrected undated entry
// (effectiveFrom null) applies to every event of that model.
//
// Editing this file:
//   - New model: add an undated rate(...).
//   - Anthropic changed a price: keep the old entry and add
//     dated('YYYY-MM-DD', rate(...)) for the new one. Editing the undated
//     entry instead would reprice every past event on every install.
//   - A rate here was wrong: fix the undated entry; that should reprice
//     history.
// tests/anthropic-pricing.test.ts checks the entries in effect against a
// saved copy of the pricing page; refresh tests/fixtures/ when you update.
//
// Cache writes bill at 1.25x base input (5-minute TTL) or 2x (1-hour).
// Cache reads are 0.1x on most models but 0.05x on Opus 5.5 and Sonnet 5.5
// and 0.025x on Fable / Mythos 5.1 and 5.2, so every rate is listed.
// Fast mode replaces input/output with fastInput/fastOutput and keeps the
// model's cache multipliers; models without them price at the standard
// rate. Not modelled: the Batch API (Claude Code never uses it) and
// Priority Tier.

export type RateSource = 'bundled' | 'anthropic-docs' | 'manual';

export type RateCard = {
  input: number;
  output: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  cacheRead: number;
  fastInput: number | null;
  fastOutput: number | null;
};

export type RateEntry = RateCard & {
  // Canonical model id: claude-opus-5-5, claude-opus-4 (no date suffix).
  model: string;
  label: string;
  // A long-context tier: applies when the request's prompt (input + cache
  // writes + cache reads) is over this many tokens. 0 for the base tier.
  promptOver: number;
  // First UTC day (YYYY-MM-DD) this rate applies. null = since the model
  // existed.
  effectiveFrom: string | null;
  source: RateSource;
};

export const US_INFERENCE_MULTIPLIER = 1.1;
export const WEB_SEARCH_USD_PER_REQUEST = 10 / 1000;
// A refusal before any output is free in these categories ("none" stands
// for a null category); the others bill the input like any request.
export const FREE_REFUSAL_CATEGORIES: ReadonlySet<string> = new Set(['cyber', 'general_harms', 'none']);

function rate(
  model: string,
  label: string,
  input: number,
  output: number,
  cacheRead: number,
  fast: [number, number] | null = null,
  promptOver = 0
): RateEntry {
  return {
    model,
    label,
    promptOver,
    effectiveFrom: null,
    source: 'bundled',
    input,
    output,
    cacheWrite5m: input * 1.25,
    cacheWrite1h: input * 2,
    cacheRead,
    fastInput: fast?.[0] ?? null,
    fastOutput: fast?.[1] ?? null,
  };
}

// A rate that starts on `from` (UTC day) and replaces the model's earlier
// entry from then on.
function dated(from: string, entry: RateEntry): RateEntry {
  return { ...entry, effectiveFrom: from };
}
void dated; // no dated changes yet; kept so the first one is a one-liner

export const BUNDLED_RATES: ReadonlyArray<RateEntry> = [
  rate('claude-fable-5-2', 'Claude Fable 5.2', 8, 40, 0.2, [16, 80]),
  rate('claude-mythos-5-2', 'Claude Mythos 5.2', 8, 40, 0.2, [16, 80]),
  rate('claude-fable-5-1', 'Claude Fable 5.1', 10, 50, 0.25),
  rate('claude-mythos-5-1', 'Claude Mythos 5.1', 10, 50, 0.25),
  rate('claude-fable-5', 'Claude Fable 5', 10, 50, 1),
  rate('claude-mythos-5', 'Claude Mythos 5', 10, 50, 1),

  rate('claude-opus-5-5', 'Claude Opus 5.5', 4, 20, 0.2, [8, 40]),
  rate('claude-opus-5', 'Claude Opus 5', 5, 25, 0.5, [10, 50]),
  rate('claude-opus-4-8', 'Claude Opus 4.8', 5, 25, 0.5, [10, 50]),
  rate('claude-opus-4-7', 'Claude Opus 4.7', 5, 25, 0.5),
  rate('claude-opus-4-6', 'Claude Opus 4.6', 5, 25, 0.5),
  rate('claude-opus-4-5', 'Claude Opus 4.5', 5, 25, 0.5),
  rate('claude-opus-4-1', 'Claude Opus 4.1', 15, 75, 1.5),
  rate('claude-opus-4', 'Claude Opus 4', 15, 75, 1.5),
  rate('claude-opus-3', 'Claude Opus 3', 15, 75, 1.5),

  rate('claude-sonnet-5-5', 'Claude Sonnet 5.5', 2, 10, 0.1),
  rate('claude-sonnet-5', 'Claude Sonnet 5', 2, 10, 0.2),
  rate('claude-sonnet-4-6', 'Claude Sonnet 4.6', 3, 15, 0.3),
  rate('claude-sonnet-4-5', 'Claude Sonnet 4.5', 3, 15, 0.3),
  rate('claude-sonnet-4', 'Claude Sonnet 4', 3, 15, 0.3),
  rate('claude-sonnet-3-7', 'Claude Sonnet 3.7', 3, 15, 0.3),

  rate('claude-haiku-5-5', 'Claude Haiku 5.5', 0.1, 0.5, 0.01),
  rate('claude-haiku-5-5', 'Claude Haiku 5.5 (prompts over 100k)', 0.5, 2.5, 0.05, null, 100_000),
  rate('claude-haiku-4-5', 'Claude Haiku 4.5', 1, 5, 0.1),
  rate('claude-haiku-3-5', 'Claude Haiku 3.5', 0.8, 4, 0.08),
];
