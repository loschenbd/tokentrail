import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { estimateCostParts, estimateCostUsd, type CostInputs } from '../../src/lib/cost.js';
import { describeModelPricing } from '../../src/lib/rate-book.js';

// Rates checked against platform.claude.com/docs/en/about-claude/pricing on
// 2026-11-29. Each helper prices exactly one million tokens of one bucket so
// the result reads as the per-MTok rate.
const M = 1_000_000;
const zero = { inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0, cacheReadTokens: 0 };
const input = (model: string) => estimateCostUsd({ ...zero, model, inputTokens: M });
const output = (model: string) => estimateCostUsd({ ...zero, model, outputTokens: M });
const write5m = (model: string) => estimateCostUsd({ ...zero, model, cacheWriteTokens: M });
const write1h = (model: string) =>
  estimateCostUsd({ ...zero, model, cacheWriteTokens: M, cacheWrite1hTokens: M });
const read = (model: string) => estimateCostUsd({ ...zero, model, cacheReadTokens: M });

function rates(model: string) {
  return [input(model), output(model), write5m(model), write1h(model), read(model)];
}

describe('estimateCostUsd rate card', () => {
  test('Opus 5.5 is $4 / $20 with 0.05x cache reads', () => {
    assert.deepEqual(rates('claude-opus-5-5'), [4, 20, 5, 8, 0.2]);
  });

  test('Opus 4.5 through Opus 5 are $5 / $25', () => {
    for (const m of ['claude-opus-5', 'claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6', 'claude-opus-4-5-20251101']) {
      assert.deepEqual(rates(m), [5, 25, 6.25, 10, 0.5], m);
    }
  });

  test('Opus 4 and 4.1 keep the old $15 / $75 card', () => {
    for (const m of ['claude-opus-4-1-20250805', 'claude-opus-4-20250514']) {
      assert.deepEqual(rates(m), [15, 75, 18.75, 30, 1.5], m);
    }
  });

  test('Fable models are priced as Fable, not as the Sonnet fallback', () => {
    assert.deepEqual(rates('claude-fable-5'), [10, 50, 12.5, 20, 1]);
    assert.deepEqual(rates('claude-fable-5-1'), [10, 50, 12.5, 20, 0.25]);
    assert.deepEqual(rates('claude-fable-5-2'), [8, 40, 10, 16, 0.2]);
  });

  test('Sonnet generations', () => {
    assert.deepEqual(rates('claude-sonnet-5-5'), [2, 10, 2.5, 4, 0.1]);
    assert.deepEqual(rates('claude-sonnet-5'), [2, 10, 2.5, 4, 0.2]);
    assert.deepEqual(rates('claude-sonnet-4-6'), [3, 15, 3.75, 6, 0.3]);
  });

  test('Haiku 4.5 and Haiku 5.5 short prompts', () => {
    assert.deepEqual(rates('claude-haiku-4-5-20251001'), [1, 5, 1.25, 2, 0.1]);
    // One bucket of 1M tokens is a long prompt, so price Haiku 5.5's short
    // tier with a 50k-token request and scale.
    const short = estimateCostUsd({ ...zero, model: 'claude-haiku-5-5', inputTokens: 50_000, outputTokens: 50_000 });
    assert.equal(short, (50_000 * 0.1 + 50_000 * 0.5) / M);
  });

  test('Haiku 5.5 prompts over 100k tokens pay the long-context card', () => {
    // Prompt length counts input + cache writes + cache reads.
    const long = estimateCostUsd({
      ...zero,
      model: 'claude-haiku-5-5',
      inputTokens: 1_000,
      cacheReadTokens: 100_000,
      outputTokens: 1_000,
    });
    assert.equal(long, (1_000 * 0.5 + 100_000 * 0.05 + 1_000 * 2.5) / M);
  });

  test('cache writes split between the 5m and 1h rates', () => {
    const cost = estimateCostUsd({
      ...zero,
      model: 'claude-opus-5-5',
      cacheWriteTokens: 3 * M,
      cacheWrite1hTokens: 2 * M,
    });
    assert.equal(cost, 1 * 5 + 2 * 8);
  });

  test('an unknown future model in a known family uses that family, not Sonnet', () => {
    assert.deepEqual(rates('claude-opus-6'), rates('claude-opus-5-5'));
    assert.deepEqual(rates('claude-fable-6'), rates('claude-fable-5-2'));
  });

  test('local and synthetic models cost nothing', () => {
    for (const m of ['gemma4:26b', '<synthetic>', 'qwen3-coder:30b']) {
      assert.deepEqual(rates(m), [0, 0, 0, 0, 0], m);
    }
  });
});

describe('estimateCostUsd pricing modifiers', () => {
  test('fast mode uses the fast card, with the model\'s own cache multipliers on top', () => {
    const fast = { ...zero, model: 'claude-opus-5-5', speed: 'fast' };
    assert.equal(estimateCostUsd({ ...fast, inputTokens: M }), 8);
    assert.equal(estimateCostUsd({ ...fast, outputTokens: M }), 40);
    assert.equal(estimateCostUsd({ ...fast, cacheReadTokens: M }), 0.4);
    assert.equal(estimateCostUsd({ ...fast, cacheWriteTokens: M, cacheWrite1hTokens: M }), 16);
    assert.equal(estimateCostUsd({ ...zero, model: 'claude-opus-4-8', speed: 'fast', outputTokens: M }), 50);
    assert.equal(estimateCostUsd({ ...zero, model: 'claude-fable-5-2', speed: 'fast', outputTokens: M }), 80);
  });

  test('fast on a model with no fast card prices at the standard card', () => {
    assert.equal(estimateCostUsd({ ...zero, model: 'claude-sonnet-4-6', speed: 'fast', outputTokens: M }), 15);
  });

  test('US-only inference adds 1.1x, stacking with fast mode', () => {
    assert.equal(estimateCostUsd({ ...zero, model: 'claude-opus-5-5', inferenceGeo: 'us', outputTokens: M }), 22);
    assert.equal(
      estimateCostUsd({ ...zero, model: 'claude-opus-5-5', inferenceGeo: 'us', speed: 'fast', outputTokens: M }),
      44
    );
    assert.equal(estimateCostUsd({ ...zero, model: 'claude-opus-5-5', inferenceGeo: 'global', outputTokens: M }), 20);
  });

  test('web searches cost $10 per thousand', () => {
    assert.equal(estimateCostUsd({ ...zero, model: 'claude-opus-5-5', webSearchRequests: 1000 }), 10);
  });
});

describe('describeModelPricing', () => {
  test('says how a model id was matched', () => {
    assert.equal(describeModelPricing('claude-opus-5-5').match, 'exact');
    assert.equal(describeModelPricing('claude-haiku-4-5-20251001').match, 'exact');
    assert.equal(describeModelPricing('claude-opus-6').match, 'family');
    assert.equal(describeModelPricing('claude-zephyr-1').match, 'unknown');
    assert.equal(describeModelPricing('gemma4:26b').match, 'free');
    assert.equal(describeModelPricing('claude-opus-6').pricedAs, 'Claude Opus 5.5');
  });
});

describe('estimateCostParts', () => {
  const base = { inputTokens: 1200, outputTokens: 3400, cacheWriteTokens: 50_000, cacheWrite1hTokens: 20_000, cacheReadTokens: 180_000 };
  const cases: Array<[string, CostInputs]> = [
    ['plain', { ...base, model: 'claude-opus-5-5' }],
    ['fast, US-only, web search', { ...base, model: 'claude-opus-5-5', speed: 'fast', inferenceGeo: 'us', webSearchRequests: 3 }],
    ['long-context tier', { ...base, model: 'claude-haiku-5-5' }],
    ['free refusal', { ...base, model: 'claude-opus-5-5', outputTokens: 0, refusalCategory: 'none' }],
    [
      'iterations on two models',
      {
        ...base,
        model: 'claude-opus-5-5',
        iterations: [
          { type: 'message', model: 'claude-haiku-5-5', ...base },
          { type: 'message', ...base, outputTokens: 10 },
        ],
      },
    ],
  ];
  for (const [name, inputs] of cases) {
    test(`parts add up to the estimate: ${name}`, () => {
      const p = estimateCostParts(inputs);
      const sum = p.input + p.output + p.cacheWrite5m + p.cacheWrite1h + p.cacheRead + p.webSearch;
      assert.ok(Math.abs(sum - estimateCostUsd(inputs)) <= 5e-7, `${sum} vs ${estimateCostUsd(inputs)}`);
    });
  }

  test('bills every attempt in usage.iterations, each on its own model', () => {
    const parts = estimateCostParts(cases[4]![1]);
    const haiku = estimateCostParts({ ...base, model: 'claude-haiku-5-5' });
    const opus = estimateCostParts({ ...base, model: 'claude-opus-5-5', outputTokens: 10 });
    assert.ok(Math.abs(parts.output - (haiku.output + opus.output)) < 1e-12);
    assert.ok(Math.abs(parts.cacheRead - (haiku.cacheRead + opus.cacheRead)) < 1e-12);
  });

  test('prices each kind of token at its own rate', () => {
    // Opus 5.5: $4 input, $20 output, $5 / $8 cache writes, $0.20 cache reads per 1M.
    const p = estimateCostParts({ ...base, model: 'claude-opus-5-5', webSearchRequests: 2 });
    const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-12, `${a} vs ${b}`);
    close(p.input, 0.0048);
    close(p.output, 0.068);
    close(p.cacheWrite5m, 0.15);
    close(p.cacheWrite1h, 0.16);
    close(p.cacheRead, 0.036);
    close(p.webSearch, 0.02);
  });
});
