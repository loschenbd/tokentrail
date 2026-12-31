import type { RateEntry } from './pricing.js';

// OpenAI API list prices, per million tokens in USD, for pricing Codex.
// Estimates only: a ChatGPT plan isn't billed per token, so a Codex figure is
// what the same tokens would have cost on the API.
//
// Source: https://developers.openai.com/api/docs/pricing
// Checked 2026-12-30.
//
// Editing this file follows config/pricing.ts: a new model is a new entry; a
// price change keeps the old entry and adds one with `effectiveFrom`.
//
// Cache writes have a 30-minute and a 12-hour rate. Codex doesn't record which
// a write used, so all of them price at the 30-minute one. Older models list
// no cache-write rate, so their writes price as plain input.
// Not modelled: regional processing and FedRAMP (+10%), background windows.

/** Prompts over this many input tokens, cached ones included, bill at the long-context rates. */
export const OPENAI_LONG_CONTEXT = 272_000;

type Options = {
  // Cached input; null when the page lists none, which bills it as plain input.
  cached: number | null;
  cacheWrites?: boolean;
  long?: boolean;
};

function rate(model: string, label: string, input: number, output: number, o: Options): RateEntry[] {
  const base: RateEntry = {
    model,
    label,
    promptOver: 0,
    effectiveFrom: null,
    source: 'bundled',
    input,
    output,
    cacheRead: o.cached ?? input,
    cacheWrite5m: o.cacheWrites ? input * 1.25 : input,
    cacheWrite1h: o.cacheWrites ? input * 2 : input,
    fastInput: null,
    fastOutput: null,
  };
  if (!o.long) return [base];
  // Every long-context row on the page is 2x input, cached input and cache
  // writes, and 1.5x output.
  return [
    base,
    {
      ...base,
      promptOver: OPENAI_LONG_CONTEXT,
      input: base.input * 2,
      cacheRead: base.cacheRead * 2,
      cacheWrite5m: base.cacheWrite5m * 2,
      cacheWrite1h: base.cacheWrite1h * 2,
      output: base.output * 1.5,
    },
  ];
}

export const OPENAI_RATES: ReadonlyArray<RateEntry> = [
  ...rate('gpt-6.3-astra', 'GPT-6.3 Astra', 8, 40, { cached: 0.4, cacheWrites: true, long: true }),
  ...rate('gpt-6.2-astra', 'GPT-6.2 Astra', 8, 40, { cached: 0.4, cacheWrites: true, long: true }),
  ...rate('gpt-6-astra', 'GPT-6 Astra', 10, 50, { cached: 1, cacheWrites: true, long: true }),
  ...rate('gpt-6.2-sol', 'GPT-6.2 Sol', 2, 10, { cached: 0.1, cacheWrites: true, long: true }),
  ...rate('gpt-6.1-sol', 'GPT-6.1 Sol', 2, 10, { cached: 0.1, cacheWrites: true, long: true }),
  ...rate('gpt-6-sol', 'GPT-6 Sol', 2, 10, { cached: 0.2, cacheWrites: true, long: true }),
  ...rate('gpt-6.1-terra', 'GPT-6.1 Terra', 1, 5, { cached: 0.05, cacheWrites: true, long: true }),
  ...rate('gpt-6-luna', 'GPT-6 Luna', 0.1, 0.5, { cached: 0.01, cacheWrites: true, long: true }),

  ...rate('gpt-5.6-sol', 'GPT-5.6 Sol', 5, 30, { cached: 0.5, cacheWrites: true, long: true }),
  ...rate('gpt-5.6-terra', 'GPT-5.6 Terra', 2, 12, { cached: 0.2, cacheWrites: true, long: true }),
  ...rate('gpt-5.6-luna', 'GPT-5.6 Luna', 0.2, 1.2, { cached: 0.02, cacheWrites: true, long: true }),
  ...rate('gpt-5.5', 'GPT-5.5', 5, 30, { cached: 0.5, long: true }),
  ...rate('gpt-5.5-pro', 'GPT-5.5 Pro', 30, 180, { cached: null, long: true }),
  ...rate('gpt-5.4', 'GPT-5.4', 2.5, 15, { cached: 0.25, long: true }),
  ...rate('gpt-5.4-pro', 'GPT-5.4 Pro', 30, 180, { cached: null, long: true }),
  ...rate('gpt-5.4-mini', 'GPT-5.4 mini', 0.75, 4.5, { cached: 0.075 }),
  ...rate('gpt-5.4-nano', 'GPT-5.4 nano', 0.2, 1.25, { cached: 0.02 }),
  ...rate('gpt-5.3-codex', 'GPT-5.3-Codex', 1.75, 14, { cached: 0.175 }),
  ...rate('gpt-5.2', 'GPT-5.2', 1.75, 14, { cached: 0.175 }),
  ...rate('gpt-5.2-pro', 'GPT-5.2 Pro', 21, 168, { cached: null }),
  ...rate('gpt-5.1', 'GPT-5.1', 1.25, 10, { cached: 0.125 }),
  ...rate('gpt-4.1', 'GPT-4.1', 2, 8, { cached: 0.5 }),
  ...rate('gpt-4.1-mini', 'GPT-4.1 mini', 0.4, 1.6, { cached: 0.1 }),
  ...rate('gpt-4o', 'GPT-4o', 2.5, 10, { cached: 1.25 }),
  ...rate('gpt-4o-mini', 'GPT-4o mini', 0.15, 0.6, { cached: 0.075 }),
];

export type OpenAiTier = 'fast' | 'ultrafast' | 'flex';

// What a service tier multiplies every Standard rate by. A model the page
// doesn't list for a tier isn't here, and prices at Standard. `shortOnly`:
// the tier has no long-context rate, so a longer prompt prices at Standard.
export type TierMultiplier = {
  model: string;
  tier: OpenAiTier;
  times: number;
  shortOnly?: boolean;
  effectiveFrom: string | null;
};

const all = (tier: OpenAiTier, times: number, models: string[]): TierMultiplier[] =>
  models.map((model) => ({ model, tier, times, effectiveFrom: null }));

export const OPENAI_TIERS: ReadonlyArray<TierMultiplier> = [
  // Fast was called Priority until 2026-07-30.
  ...all('fast', 2, [
    'gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6-astra', 'gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6-sol', 'gpt-6.1-terra',
    'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.4-mini', 'gpt-5.3-codex', 'gpt-5.2', 'gpt-5.1',
  ]),
  { model: 'gpt-5.5', tier: 'fast', times: 2.5, shortOnly: true, effectiveFrom: null },
  { model: 'gpt-5.4', tier: 'fast', times: 2, shortOnly: true, effectiveFrom: null },
  ...all('ultrafast', 6, ['gpt-6-astra', 'gpt-6.1-sol']),
  // A promotion until the end of February 2027.
  ...all('ultrafast', 3, ['gpt-6.2-astra', 'gpt-6.2-sol']),
  ...all('ultrafast', 6, ['gpt-6.2-astra', 'gpt-6.2-sol']).map((t) => ({ ...t, effectiveFrom: '2027-03-01' })),
  ...all('flex', 0.5, [
    'gpt-6-astra', 'gpt-6.1-sol', 'gpt-6-sol', 'gpt-6.1-terra', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra',
    'gpt-5.6-luna', 'gpt-5.5', 'gpt-5.5-pro', 'gpt-5.4', 'gpt-5.4-pro', 'gpt-5.4-mini', 'gpt-5.4-nano', 'gpt-5.2', 'gpt-5.1',
  ]),
];
