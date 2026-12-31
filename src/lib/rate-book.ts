import { createHash } from 'node:crypto';
import {
  BUNDLED_RATES,
  FREE_REFUSAL_CATEGORIES,
  US_INFERENCE_MULTIPLIER,
  WEB_SEARCH_USD_PER_REQUEST,
  type RateCard,
  type RateEntry,
  type RateSource,
} from '../../config/pricing.js';

// Bump when src/lib/cost.ts changes how a rate turns tokens into dollars.
// Rate edits change the fingerprint on their own.
const COST_ENGINE_VERSION = 4;

const SOURCE_PRIORITY: Record<RateSource, number> = { bundled: 1, 'anthropic-docs': 2, manual: 3 };
const FAMILIES = ['fable', 'mythos', 'opus', 'sonnet', 'haiku'] as const;
// Ids that are Claude even when the family can't be read (a Bedrock
// application inference profile ARN, say): priced as the newest Sonnet and
// reported, rather than silently free like a local model.
const CLAUDE_ID = /claude|fable|mythos|opus|sonnet|haiku|anthropic|bedrock/i;

const FREE_CARD: RateCard = {
  input: 0,
  output: 0,
  cacheWrite5m: 0,
  cacheWrite1h: 0,
  cacheRead: 0,
  fastInput: null,
  fastOutput: null,
};

export type ModelMatch = 'exact' | 'family' | 'unknown' | 'free';

export type ResolvedRate = {
  card: RateCard;
  // Which book entry priced it (null for free models).
  entry: RateEntry | null;
  match: ModelMatch;
  pricedAs: string;
};

/** What pricing a call needs of a rate book: Claude's, or OpenAI's (openai-rates.ts). */
export type RateLookup = Pick<RateBook, 'resolve'>;

/**
 * Canonical form of a model id as Claude Code, the API or a cloud provider
 * reports it: lowercase, no `[1m]` tag, no Vertex `@date`, no Bedrock
 * `anthropic.` prefix (with any region: us., eu., apac., global., us-gov.)
 * or `-v1:0` suffix, no `-YYYYMMDD` snapshot date, and the family-first
 * order (claude-3-5-haiku → claude-haiku-3-5).
 */
export function canonicalModelId(model: string): string {
  let id = model.trim().toLowerCase();
  id = id.replace(/\[[^\]]*\]$/, '');
  id = id.replace(/@.*$/, '');
  id = id.replace(/^(?:[a-z-]+\.)?anthropic\./, '');
  id = id.replace(/-v\d+(?::\d+)?$/, '');
  id = id.replace(/-\d{8}$/, '');
  id = id.replace(/^claude-(\d)(?:-(\d))?-(opus|sonnet|haiku)$/, (_m, major, minor, fam) =>
    minor ? `claude-${fam}-${major}-${minor}` : `claude-${fam}-${major}`
  );
  return id;
}

/** The model id a docs-page name like "Claude Opus 5.5" refers to. */
export function modelIdFromLabel(label: string): string | null {
  const m = label.trim().match(/^Claude\s+(Fable|Mythos|Opus|Sonnet|Haiku)\s+(\d+(?:\.\d+)?)\b/i);
  if (!m) return null;
  return `claude-${m[1]!.toLowerCase()}-${m[2]!.replace('.', '-')}`;
}

function versionOf(canonical: string): number[] {
  return (canonical.match(/\d+/g) ?? []).map(Number);
}

function compareVersions(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? -1) - (b[i] ?? -1);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * Every known Claude rate, bundled and stored, answering "what did this
 * model cost at this moment". Pure: build one per ingest or reprice run.
 */
export class RateBook {
  private readonly byModel = new Map<string, RateEntry[]>();
  private readonly all: RateEntry[];

  constructor(entries: Iterable<RateEntry>) {
    this.all = [...entries];
    for (const e of this.all) {
      const list = this.byModel.get(e.model) ?? [];
      list.push(e);
      this.byModel.set(e.model, list);
    }
  }

  entries(): readonly RateEntry[] {
    return this.all;
  }

  /** Changes whenever any rate, or the way rates are applied, changes. */
  fingerprint(): string {
    const rows = this.all
      .map((e) => JSON.stringify([e.model, e.promptOver, e.effectiveFrom, e.source, e.input, e.output,
        e.cacheWrite5m, e.cacheWrite1h, e.cacheRead, e.fastInput, e.fastOutput]))
      .sort();
    return createHash('sha256')
      .update(JSON.stringify({
        engine: COST_ENGINE_VERSION,
        rows,
        us: US_INFERENCE_MULTIPLIER,
        search: WEB_SEARCH_USD_PER_REQUEST,
        freeRefusals: [...FREE_REFUSAL_CATEGORIES].sort(),
      }))
      .digest('hex')
      .slice(0, 16);
  }

  /** Which book model an id prices as today, and how confidently. */
  target(model: string): { model: string | null; match: ModelMatch } {
    const r = this.resolve(model, null);
    return { model: r.entry?.model ?? null, match: r.match };
  }

  /**
   * The rate for one request. `timestamp` (ISO) picks the entry in effect
   * that day; null means today. `promptTokens` picks a long-context tier.
   * A model with no rate in effect that day (unknown, or only priced from
   * a later date) prices as its family's nearest version.
   */
  resolve(model: string, timestamp: string | null, promptTokens = 0): ResolvedRate {
    if (!CLAUDE_ID.test(model)) return { card: FREE_CARD, entry: null, match: 'free', pricedAs: 'free' };
    const day = (timestamp ?? new Date().toISOString()).slice(0, 10);
    const canonical = canonicalModelId(model);
    const exact = this.pick(canonical, day, promptTokens);
    if (exact) return { card: exact, entry: exact, match: 'exact', pricedAs: exact.label };

    const fam = FAMILIES.find((f) => canonical.includes(f));
    const match: ModelMatch = fam ? 'family' : 'unknown';
    // No family: the newest Sonnet. No version: the family's newest.
    const version = fam ? versionOf(canonical) : [];
    const near = this.nearestIn(fam ?? 'sonnet', version.length ? version : [Infinity], day, canonical);
    const entry = near ? this.pick(near, day, promptTokens) : null;
    if (!entry) return { card: FREE_CARD, entry: null, match, pricedAs: 'free' };
    return { card: entry, entry, match, pricedAs: entry.label };
  }

  /**
   * The entry in effect on `day` (YYYY-MM-DD, default today) for one exact
   * model and tier. `published` leaves out rates set by hand, to compare
   * with Anthropic's page.
   */
  current(
    model: string,
    promptOver = 0,
    day = new Date().toISOString().slice(0, 10),
    layer: 'all' | 'published' = 'all'
  ): RateEntry | null {
    const list = (this.byModel.get(model) ?? []).filter((e) => e.promptOver === promptOver);
    return inEffect(list, day, layer);
  }

  hasModel(model: string, layer: 'all' | 'published' = 'all'): boolean {
    const list = this.byModel.get(model) ?? [];
    return layer === 'all' ? list.length > 0 : list.some((e) => e.source !== 'manual');
  }

  // The family member closest to `version` with a rate in effect on `day`:
  // the highest at or below it (claude-opus-6 → Opus 5.5), else the lowest
  // above it (claude-sonnet-3-5 → Sonnet 3.7).
  private nearestIn(family: string, version: number[], day: string, exclude: string): string | null {
    let below: string | null = null;
    let above: string | null = null;
    for (const m of this.byModel.keys()) {
      if (m === exclude || !m.startsWith(`claude-${family}-`)) continue;
      if (!this.pick(m, day, 0)) continue;
      const v = versionOf(m);
      if (compareVersions(v, version) <= 0) {
        if (!below || compareVersions(v, versionOf(below)) > 0) below = m;
      } else if (!above || compareVersions(v, versionOf(above)) < 0) {
        above = m;
      }
    }
    return below ?? above;
  }

  // The highest tier the prompt qualifies for that has a rate in effect on
  // `day`. A tier added later doesn't reach back to earlier events.
  private pick(model: string, day: string, promptTokens: number): RateEntry | null {
    const list = this.byModel.get(model) ?? [];
    const tiers = [...new Set(list.map((e) => e.promptOver))].sort((a, b) => b - a);
    for (const tier of tiers) {
      if (tier > 0 && promptTokens <= tier) continue;
      const e = inEffect(list.filter((x) => x.promptOver === tier), day, 'all');
      if (e) return e;
    }
    return null;
  }
}

// Rates set by hand override the published ones (bundled and fetched) from
// their date on, until removed; otherwise the published rate in effect
// that day applies.
function inEffect(list: readonly RateEntry[], day: string, layer: 'all' | 'published'): RateEntry | null {
  if (layer === 'all') {
    const manual = latestEffective(list.filter((e) => e.source === 'manual'), day);
    if (manual) return manual;
  }
  return latestEffective(list.filter((e) => e.source !== 'manual'), day);
}

// Of the entries in effect on `day`, the one that took effect last; on a
// tie, the most authoritative source. Null when none has started yet.
function latestEffective(list: readonly RateEntry[], day: string): RateEntry | null {
  let best: RateEntry | null = null;
  for (const e of list) {
    const from = e.effectiveFrom ?? '';
    if (from > day) continue;
    const bestFrom = best?.effectiveFrom ?? '';
    if (
      !best ||
      from > bestFrom ||
      (from === bestFrom && SOURCE_PRIORITY[e.source] > SOURCE_PRIORITY[best.source])
    ) {
      best = e;
    }
  }
  return best;
}

let bundled: RateBook | null = null;

/** The book with only the rates shipped in config/pricing.ts. */
export function bundledRateBook(): RateBook {
  bundled ??= new RateBook(BUNDLED_RATES);
  return bundled;
}

export function describeModelPricing(model: string, book: RateBook = bundledRateBook()): ResolvedRate {
  return book.resolve(model, null);
}
