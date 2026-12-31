import {
  FREE_REFUSAL_CATEGORIES,
  US_INFERENCE_MULTIPLIER,
  WEB_SEARCH_USD_PER_REQUEST,
} from '../../config/pricing.js';
import { bundledRateBook, type RateLookup } from './rate-book.js';
import { copilotPricingFor } from '../../config/pricing-copilot.js';

type TokenCounts = {
  inputTokens: number;
  outputTokens: number;
  // All cache writes, both TTLs (Anthropic's cache_creation_input_tokens).
  cacheWriteTokens: number;
  // The part of cacheWriteTokens written to the 1-hour cache. Omitted or 0
  // prices every write at the 5-minute rate.
  cacheWrite1hTokens?: number;
  cacheReadTokens: number;
};

// One entry of usage.iterations: a billed attempt within one response.
// `model` is set on fallback and advisor attempts; null means the
// response's own model.
export type UsageIteration = TokenCounts & { type: string; model?: string | null };

export type CostInputs = TokenCounts & {
  model: string;
  // When the request ran (ISO). Picks the dated rate in effect then;
  // omitted means today's rates.
  timestamp?: string | null;
  // usage.speed: "fast" bills at the model's fast-mode card.
  speed?: string | null;
  // usage.inference_geo: "us" bills 1.1x.
  inferenceGeo?: string | null;
  // usage.server_tool_use.web_search_requests.
  webSearchRequests?: number;
  // Set only when stop_reason was "refusal": stop_details.category, or
  // "none" when the category was null.
  refusalCategory?: string | null;
  // Set only when usage.iterations records more than the one attempt the
  // top-level counts describe (a refusal fallback, an advisor call, server
  // compaction). The top-level counts cover only the serving attempt, so
  // the iterations are what is billed.
  iterations?: UsageIteration[] | null;
};

export function estimateCostUsd(inputs: CostInputs, book: RateLookup = bundledRateBook()): number {
  let tokens = 0;
  for (const [model, t] of billedAttempts(inputs)) tokens += priceAttempt(book, model, t, inputs);
  const search = (inputs.webSearchRequests ?? 0) * WEB_SEARCH_USD_PER_REQUEST;
  return round6(tokens + search);
}

/** What each kind of token cost, in USD. The parts sum to estimateCostUsd (unrounded). */
export type CostParts = {
  input: number;
  output: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  cacheRead: number;
  webSearch: number;
};

export function estimateCostParts(inputs: CostInputs, book: RateLookup = bundledRateBook()): CostParts {
  const parts: CostParts = { input: 0, output: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, webSearch: 0 };
  const per = 1_000_000;
  for (const [model, t] of billedAttempts(inputs)) {
    const a = attemptParts(book, model, t, inputs);
    parts.input += (a.input / per) * a.geo;
    parts.output += (a.output / per) * a.geo;
    parts.cacheWrite5m += (a.cacheWrite5m / per) * a.geo;
    parts.cacheWrite1h += (a.cacheWrite1h / per) * a.geo;
    parts.cacheRead += (a.cacheRead / per) * a.geo;
  }
  parts.webSearch = (inputs.webSearchRequests ?? 0) * WEB_SEARCH_USD_PER_REQUEST;
  return parts;
}

// The attempts a response is billed for, each with the model that served it.
function billedAttempts(inputs: CostInputs): Array<[string, TokenCounts]> {
  if (inputs.iterations && inputs.iterations.length > 0) {
    return inputs.iterations.map((it) => [it.model || inputs.model, it]);
  }
  if (
    inputs.refusalCategory != null &&
    FREE_REFUSAL_CATEGORIES.has(inputs.refusalCategory) &&
    inputs.outputTokens === 0
  ) {
    // Declined before producing output, in a category Anthropic doesn't bill.
    return [];
  }
  return [[inputs.model, inputs]];
}

function priceAttempt(
  book: RateLookup,
  model: string,
  t: TokenCounts,
  mods: Pick<CostInputs, 'speed' | 'inferenceGeo' | 'timestamp'>
): number {
  const a = attemptParts(book, model, t, mods);
  return ((a.input + a.output + a.cacheWrite5m + a.cacheWrite1h + a.cacheRead) / 1_000_000) * a.geo;
}

// Token count times rate for each kind of token (per-million rates, so
// divide by 1e6), plus the regional multiplier.
function attemptParts(
  book: RateLookup,
  model: string,
  t: TokenCounts,
  mods: Pick<CostInputs, 'speed' | 'inferenceGeo' | 'timestamp'>
): Omit<CostParts, 'webSearch'> & { geo: number } {
  // Anthropic's input_tokens excludes both cache buckets, so the prompt a
  // request sent is the sum of all three.
  const promptTokens = t.inputTokens + t.cacheWriteTokens + t.cacheReadTokens;
  const base = book.resolve(model, mods.timestamp ?? null, promptTokens).card;
  // Fast mode swaps the input/output rates; cache writes and reads keep the
  // model's multipliers of whichever input rate applies.
  const fast = mods.speed === 'fast' && base.fastInput != null && base.fastOutput != null;
  const input = fast ? base.fastInput! : base.input;
  const output = fast ? base.fastOutput! : base.output;
  const scale = base.input > 0 ? input / base.input : 0;
  const geo = mods.inferenceGeo === 'us' ? US_INFERENCE_MULTIPLIER : 1;

  const write1h = Math.min(t.cacheWrite1hTokens ?? 0, t.cacheWriteTokens);
  const write5m = t.cacheWriteTokens - write1h;
  return {
    input: t.inputTokens * input,
    output: t.outputTokens * output,
    cacheWrite5m: write5m * base.cacheWrite5m * scale,
    cacheWrite1h: write1h * base.cacheWrite1h * scale,
    cacheRead: t.cacheReadTokens * base.cacheRead * scale,
    geo,
  };
}

// GitHub Copilot's nano-AI-Unit → USD constant. The CLI records a pre-computed
// cost per turn in assistant_usage_events.total_nano_aiu; 1 AI credit = $0.01
// (official) and "AIU" is Copilot's internal name for the credit, so:
//   usd = total_nano_aiu / 1e9 (→ credits) * 0.01 = total_nano_aiu * 1e-11.
// See docs/plans/copilot-pricing-reference.md for the derivation + cross-check.
const NANO_AIU_TO_USD = 1e-11;

// Cost of one Copilot turn. Prefer the CLI's own pre-computed cost
// (total_nano_aiu); fall back to GitHub's resale per-token rate card only when
// it is null/0 (e.g. base-model or legacy rows). These are estimates (rule 3).
export function copilotCostUsd(
  inputs: TokenCounts & { model: string; totalNanoAiu?: number | null }
): number {
  if (inputs.totalNanoAiu != null && inputs.totalNanoAiu > 0) {
    return round6(inputs.totalNanoAiu * NANO_AIU_TO_USD);
  }
  // Copilot's input_tokens is INCLUSIVE of the cached buckets — verified
  // against a real row (gpt-5-mini: 14494 in / 4352 cache_read / 182 out,
  // total_nano_aiu 300830000 → only input−cache_read reproduces the exact
  // $0.0030083). This differs from Anthropic's API (where input_tokens
  // EXCLUDES cache, so estimateCostUsd adds them). Subtract the cache buckets
  // here so the fallback doesn't bill cached tokens twice.
  const billableInput = Math.max(
    0,
    inputs.inputTokens - inputs.cacheReadTokens - inputs.cacheWriteTokens
  );
  const price = copilotPricingFor(inputs.model);
  const per = 1_000_000;
  return round6(
    (billableInput * price.input) / per +
      (inputs.outputTokens * price.output) / per +
      (inputs.cacheWriteTokens * price.cacheWrite) / per +
      (inputs.cacheReadTokens * price.cacheRead) / per
  );
}

function round6(n: number): number {
  return Math.round(n * 1_000_000) / 1_000_000;
}
