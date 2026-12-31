import { createHash } from 'node:crypto';
import { OPENAI_RATES, OPENAI_TIERS, type OpenAiTier } from '../../config/pricing-openai.js';
import type { RateCard, RateEntry } from '../../config/pricing.js';
import type { RateLookup, ResolvedRate } from './rate-book.js';

// Prices a Codex call at OpenAI's list prices (config/pricing-openai.ts). The
// Claude rate book stays apart: it prices every id that isn't Claude's at $0,
// which is right for a local model behind Claude Code.

// Bump when this file changes how a rate turns tokens into dollars.
const ENGINE_VERSION = 1;

const FREE: RateCard = {
  input: 0, output: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, fastInput: null, fastOutput: null,
};
export const NOT_OPENAI = 'free (not an OpenAI model)';

// gpt-oss runs locally, so it isn't here and costs nothing.
const OPENAI_ID = /^(?:gpt-(?!oss)|chatgpt|codex|o\d)/;
const FAMILIES = ['astra', 'sol', 'terra', 'luna', 'mini', 'nano', 'pro'] as const;

/** Lowercase, no `openai/` prefix, no `-2026-03-05` snapshot date. */
export function canonicalOpenAiId(model: string): string {
  return model.trim().toLowerCase().replace(/^.*\//, '').replace(/-\d{4}-\d{2}-\d{2}$/, '');
}

/** The tier Codex recorded, by the pricing page's name for it. Null is Standard. */
export function openAiTier(serviceTier: string | null | undefined): OpenAiTier | null {
  switch (serviceTier) {
    case 'priority':
    case 'fast':
      return 'fast';
    case 'ultrafast':
    case 'flex':
      return serviceTier;
    default:
      return null;
  }
}

/** A lookup for one service tier, to pass where a Claude call passes the rate book. */
export function openAiRates(tier: string | null | undefined): RateLookup {
  return {
    resolve: (model, timestamp, promptTokens = 0) => resolve(openAiTier(tier), model, timestamp, promptTokens),
  };
}

/** Changes whenever an OpenAI rate, or the way they're applied, changes. */
export function openAiFingerprint(): string {
  return createHash('sha256')
    .update(JSON.stringify([ENGINE_VERSION, OPENAI_RATES, OPENAI_TIERS]))
    .digest('hex')
    .slice(0, 16);
}

function resolve(tier: OpenAiTier | null, model: string, timestamp: string | null, promptTokens: number): ResolvedRate {
  const id = canonicalOpenAiId(model);
  if (!OPENAI_ID.test(id)) return { card: FREE, entry: null, match: 'free', pricedAs: NOT_OPENAI };
  const day = (timestamp ?? new Date().toISOString()).slice(0, 10);
  const known = pick(id, day, promptTokens);
  const near = known ? null : nearest(id);
  const entry = known ?? pick(near!.model, day, promptTokens)!;
  return {
    card: atTier(entry, tier, day),
    entry,
    match: known ? 'exact' : near!.match,
    pricedAs: entry.label,
  };
}

function pick(model: string, day: string, promptTokens: number): RateEntry | null {
  let best: RateEntry | null = null;
  for (const e of OPENAI_RATES) {
    if (e.model !== model || (e.effectiveFrom ?? '') > day) continue;
    if (e.promptOver > 0 && promptTokens <= e.promptOver) continue;
    if (
      !best || e.promptOver > best.promptOver ||
      (e.promptOver === best.promptOver && (e.effectiveFrom ?? '') > (best.effectiveFrom ?? ''))
    ) {
      best = e;
    }
  }
  return best;
}

function atTier(e: RateEntry, tier: OpenAiTier | null, day: string): RateCard {
  const t = OPENAI_TIERS
    .filter((x) => x.model === e.model && x.tier === tier && (x.effectiveFrom ?? '') <= day)
    .sort((a, b) => (b.effectiveFrom ?? '').localeCompare(a.effectiveFrom ?? ''))[0];
  if (!t || (t.shortOnly && e.promptOver > 0)) return e;
  return {
    ...e,
    input: e.input * t.times,
    output: e.output * t.times,
    cacheRead: e.cacheRead * t.times,
    cacheWrite5m: e.cacheWrite5m * t.times,
    cacheWrite1h: e.cacheWrite1h * t.times,
  };
}

// 5.10 comes after 5.9, so the version isn't read as a decimal.
const GENERATION = 1000;
const versionOf = (id: string): number | null => {
  const m = id.match(/^gpt-(\d+)(?:\.(\d+))?/);
  return m ? Number(m[1]) * GENERATION + Number(m[2] ?? 0) : null;
};
const familyOf = (id: string): string | null => FAMILIES.find((f) => id.split('-').includes(f)) ?? null;

// The listed model an unlisted one prices as: of the same family and, where
// it can be, the same generation, the highest version at or below it, else
// the lowest above (gpt-5.2-codex → GPT-5.2, gpt-5 → GPT-5.1). An id with no
// version or family to go by prices as the newest Sol, Codex's everyday model.
function nearest(id: string): { model: string; match: 'family' | 'unknown' } {
  const version = versionOf(id) ?? Infinity;
  const named = familyOf(id);
  const family = named ?? (version >= 6 * GENERATION ? 'sol' : null);
  const listed = OPENAI_RATES
    .map(({ model }) => ({ model, v: versionOf(model)! }))
    .filter(({ model }) => familyOf(model) === family)
    .sort((a, b) => a.v - b.v);
  const generation = (v: number) => Math.floor(v / GENERATION);
  const peers = listed.filter(({ v }) => generation(v) === generation(version));
  const from = peers.length > 0 ? peers : listed;
  const near = from.filter(({ v }) => v <= version).at(-1) ?? from[0]!;
  return { model: near.model, match: named || version !== Infinity ? 'family' : 'unknown' };
}
