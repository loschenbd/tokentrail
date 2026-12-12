import { costPartsOfRow, type CostedRow } from '../../db/reprice.js';
import type { RateBook } from '../../lib/rate-book.js';

// Where a cost went, by kind of token. The recorded cost is split in the
// rate card's proportions for the call, so the kinds add up to the ledger
// even where the vendor set the price. A call on a model the card doesn't
// price stays unsplit. Today's What it built and the session page use it.

export type TokenKind = 'cacheRead' | 'cacheWrite' | 'output' | 'input' | 'webSearch';
export const TOKEN_KINDS: readonly TokenKind[] = ['cacheRead', 'cacheWrite', 'output', 'input', 'webSearch'];

/** Tokens of one kind (web search: requests), and the share of the cost they carried. */
export type KindRow = { kind: TokenKind; tokens: number; usd: number };

export type KindTally = {
  tokens: Record<TokenKind, number>;
  usd: Record<TokenKind, number>;
  /** Spend the rate card can't split by kind: a model it doesn't price. */
  unsplitUsd: number;
};

const zero = (): Record<TokenKind, number> => ({ cacheRead: 0, cacheWrite: 0, output: 0, input: 0, webSearch: 0 });

export function emptyKinds(): KindTally {
  return { tokens: zero(), usd: zero(), unsplitUsd: 0 };
}

/** One call's cost split by kind, or null when the card can't split it. */
export function splitByKind(row: CostedRow, usd: number, book: RateBook): Record<TokenKind, number> | null {
  const parts = costPartsOfRow(row, book);
  const split: Record<TokenKind, number> = {
    cacheRead: parts.cacheRead,
    cacheWrite: parts.cacheWrite5m + parts.cacheWrite1h,
    output: parts.output,
    input: parts.input,
    webSearch: parts.webSearch,
  };
  const sum = TOKEN_KINDS.reduce((a, k) => a + split[k], 0);
  if (sum <= 0) return null;
  for (const k of TOKEN_KINDS) split[k] = (split[k] / sum) * usd;
  return split;
}

/** Add a call to a tally; returns its split (null when unsplit). */
export function addToKinds(t: KindTally, row: CostedRow, usd: number, book: RateBook): Record<TokenKind, number> | null {
  t.tokens.cacheRead += row.cache_read_tokens;
  t.tokens.cacheWrite += row.cache_write_tokens;
  t.tokens.output += row.output_tokens;
  t.tokens.input += row.input_tokens;
  t.tokens.webSearch += row.web_search_requests ?? 0;
  const split = splitByKind(row, usd, book);
  if (split) for (const k of TOKEN_KINDS) t.usd[k] += split[k];
  else t.unsplitUsd += usd;
  return split;
}

/** The tally as rows, cents rounded; web searches only when there were some. */
export function kindRows(t: KindTally): KindRow[] {
  return TOKEN_KINDS.map((k) => ({ kind: k, tokens: t.tokens[k], usd: Math.round(t.usd[k] * 100) / 100 })).filter(
    (k) => k.kind !== 'webSearch' || k.tokens > 0
  );
}
