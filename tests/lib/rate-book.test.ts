import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { BUNDLED_RATES, type RateEntry } from '../../config/pricing.js';
import { RateBook, canonicalModelId, modelIdFromLabel } from '../../src/lib/rate-book.js';
import { estimateCostUsd } from '../../src/lib/cost.js';

const M = 1_000_000;

function entry(over: Partial<RateEntry>): RateEntry {
  const base = BUNDLED_RATES.find((e) => e.model === 'claude-opus-5-5')!;
  return { ...base, ...over };
}

function outputCost(book: RateBook, model: string, timestamp: string | null): number {
  return estimateCostUsd(
    { model, timestamp, inputTokens: 0, outputTokens: M, cacheWriteTokens: 0, cacheReadTokens: 0 },
    book
  );
}

describe('canonicalModelId', () => {
  test('strips snapshot dates, context tags and cloud-provider wrappers', () => {
    assert.equal(canonicalModelId('claude-opus-5-5'), 'claude-opus-5-5');
    assert.equal(canonicalModelId('claude-opus-5-5[1m]'), 'claude-opus-5-5');
    assert.equal(canonicalModelId('claude-haiku-4-5-20251001'), 'claude-haiku-4-5');
    assert.equal(canonicalModelId('claude-opus-4-20250514'), 'claude-opus-4');
    assert.equal(canonicalModelId('anthropic.claude-opus-5-5'), 'claude-opus-5-5');
    assert.equal(canonicalModelId('us.anthropic.claude-sonnet-4-5-20250929-v1:0'), 'claude-sonnet-4-5');
    assert.equal(canonicalModelId('claude-opus-4-5@20251101'), 'claude-opus-4-5');
    assert.equal(canonicalModelId('claude-3-5-haiku-20241022'), 'claude-haiku-3-5');
  });

  test('maps docs-page names to model ids', () => {
    assert.equal(modelIdFromLabel('Claude Opus 5.5'), 'claude-opus-5-5');
    assert.equal(modelIdFromLabel('Claude Opus 4 ([retired](https://x))'), 'claude-opus-4');
    assert.equal(modelIdFromLabel('Claude Haiku 5.5 (for prompts over 100,000 tokens)'), 'claude-haiku-5-5');
    assert.equal(modelIdFromLabel('Total'), null);
  });
});

describe('RateBook dated entries', () => {
  // Opus 5.5 output drops from $20 to $16 on 2027-01-01.
  const book = new RateBook([
    ...BUNDLED_RATES,
    entry({ effectiveFrom: '2027-01-01', source: 'anthropic-docs', output: 16 }),
  ]);

  test('events before a price change keep the old rate', () => {
    assert.equal(outputCost(book, 'claude-opus-5-5', '2026-12-31T23:59:59Z'), 20);
  });

  test('events on and after the change use the new rate', () => {
    assert.equal(outputCost(book, 'claude-opus-5-5', '2027-01-01T00:00:00Z'), 16);
    assert.equal(outputCost(book, 'claude-opus-5-5', '2027-06-01T12:00:00Z'), 16);
  });

  test('a manual entry beats a docs entry for the same day', () => {
    const withManual = new RateBook([
      ...book.entries(),
      entry({ effectiveFrom: '2027-01-01', source: 'manual', output: 18 }),
    ]);
    assert.equal(outputCost(withManual, 'claude-opus-5-5', '2027-02-01T00:00:00Z'), 18);
  });

  test('an undated stored entry corrects every event of that model', () => {
    const corrected = new RateBook([...BUNDLED_RATES, entry({ source: 'anthropic-docs', output: 21 })]);
    assert.equal(outputCost(corrected, 'claude-opus-5-5', '2026-05-01T00:00:00Z'), 21);
  });

  test('a model added to the book stops pricing as its family', () => {
    const before = new RateBook(BUNDLED_RATES);
    assert.equal(before.target('claude-opus-6').match, 'family');
    const after = new RateBook([
      ...BUNDLED_RATES,
      entry({ model: 'claude-opus-6', label: 'Claude Opus 6', source: 'anthropic-docs', output: 30 }),
    ]);
    assert.equal(after.target('claude-opus-6').match, 'exact');
    assert.equal(outputCost(after, 'claude-opus-6', '2027-03-01T00:00:00Z'), 30);
  });

  test('the fingerprint changes when any rate changes', () => {
    assert.notEqual(new RateBook(BUNDLED_RATES).fingerprint(), book.fingerprint());
    assert.equal(new RateBook(BUNDLED_RATES).fingerprint(), new RateBook([...BUNDLED_RATES]).fingerprint());
  });
});

describe('RateBook overrides and reach', () => {
  const longPrompt = (book: RateBook, timestamp: string): number =>
    estimateCostUsd(
      { model: 'claude-sonnet-4-5', timestamp, inputTokens: M, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0 },
      book
    );

  test('a rate set by hand keeps overriding a later published change', () => {
    const book = new RateBook([
      ...BUNDLED_RATES,
      entry({ source: 'manual', output: 18 }),
      entry({ effectiveFrom: '2027-01-01', source: 'anthropic-docs', output: 16 }),
    ]);
    assert.equal(outputCost(book, 'claude-opus-5-5', '2027-02-01T00:00:00Z'), 18);
    assert.equal(book.current('claude-opus-5-5', 0, '2027-02-01', 'published')?.output, 16);
  });

  test('a rate that starts on a date does not reach back to earlier events', () => {
    const book = new RateBook([
      ...BUNDLED_RATES,
      entry({ model: 'claude-sonnet-4-5', promptOver: 200_000, effectiveFrom: '2027-01-01', input: 6, output: 22.5 }),
      entry({ model: 'claude-opus-6', label: 'Claude Opus 6', effectiveFrom: '2027-01-01', source: 'manual', output: 30 }),
    ]);
    assert.equal(longPrompt(book, '2026-06-01T00:00:00Z'), 3);
    assert.equal(longPrompt(book, '2027-02-01T00:00:00Z'), 6);
    // Before its own rate starts, a model prices as its family.
    assert.equal(outputCost(book, 'claude-opus-6', '2026-12-31T00:00:00Z'), 20);
    assert.equal(outputCost(book, 'claude-opus-6', '2027-01-01T00:00:00Z'), 30);
  });

  test('an unpriced version prices as the nearest one in its family', () => {
    const book = new RateBook(BUNDLED_RATES);
    assert.equal(book.resolve('claude-opus-6', null).pricedAs, 'Claude Opus 5.5');
    assert.equal(book.resolve('claude-sonnet-4-7', null).pricedAs, 'Claude Sonnet 4.6');
    assert.equal(book.resolve('claude-3-5-sonnet-20241022', null).pricedAs, 'Claude Sonnet 3.7');
  });

  test('cloud ids map to their model, and an unreadable Claude id is reported, not free', () => {
    for (const id of [
      'global.anthropic.claude-sonnet-4-5-20250929-v1:0',
      'apac.anthropic.claude-sonnet-4-5-20250929-v1:0',
      'us-gov.anthropic.claude-sonnet-4-5-20250929-v1:0',
    ]) {
      assert.equal(canonicalModelId(id), 'claude-sonnet-4-5', id);
    }
    const book = new RateBook(BUNDLED_RATES);
    const arn = book.resolve('arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/a1b2c3', null);
    assert.equal(arn.match, 'unknown');
    assert.equal(arn.pricedAs, 'Claude Sonnet 5.5');
    assert.equal(book.resolve('qwen2.5:7b', null).match, 'free');
  });
});
