import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isFeatureBranch,
  namesWork,
  offBranchPlace,
  spendOutcome,
  SPEND_OUTCOME_TEXT,
  SPEND_OUTCOMES,
  type FeatureStep,
  type SpendPlace,
} from '../src/lib/attribution.js';

// What a dollar built: shipped, in flight, exploring, or main & unplaced.
// Every call lands in exactly one, so the outcomes add up to the day.

const T = Date.UTC(2026, 11, 10, 12);
const H = 3_600_000;
const onBranch = (merges: SpendPlace['merges'], atMs = T): SpendPlace => ({
  atMs, onFeatureBranch: true, merges, step: 'branch-prefix', featureKey: 'maps',
});
const offBranch = (step: FeatureStep, featureKey = 'k'): SpendPlace => ({
  atMs: T, onFeatureBranch: false, merges: [], step, featureKey,
});

describe('spendOutcome on a feature branch', () => {
  test('spend before a merge shipped, and names the merge', () => {
    const r = spendOutcome(onBranch([{ atMs: T + H, pr: 'acme/atlas#5' }]));
    assert.equal(r.outcome, 'shipped');
    assert.equal(r.merge?.pr, 'acme/atlas#5');
  });

  test('spend after the last merge is still in flight', () => {
    assert.deepEqual(spendOutcome(onBranch([{ atMs: T - H, pr: 'acme/atlas#5' }])), { outcome: 'in-flight', merge: null });
  });

  test('a branch with no merge is in flight', () => {
    assert.deepEqual(spendOutcome(onBranch([])), { outcome: 'in-flight', merge: null });
  });

  test('a call at the very moment of the merge went into it', () => {
    assert.equal(spendOutcome(onBranch([{ atMs: T, pr: 'acme/atlas#5' }])).outcome, 'shipped');
  });

  test('with two merges, spend goes to the first one after it, in any order given', () => {
    const merges = [
      { atMs: T + 5 * H, pr: 'acme/atlas#9' },
      { atMs: T - H, pr: 'acme/atlas#2' },
      { atMs: T + 2 * H, pr: 'acme/atlas#7' },
    ];
    assert.equal(spendOutcome(onBranch(merges)).merge?.pr, 'acme/atlas#7');
  });

  test('a merge git saw with no PR ships it too, with no PR to name', () => {
    const r = spendOutcome(onBranch([{ atMs: T + H, pr: null }]));
    assert.equal(r.outcome, 'shipped');
    assert.equal(r.merge?.pr, null);
  });

  test('a feature branch never explores, whatever named it', () => {
    const p = { ...onBranch([]), step: 'session-label' as const };
    assert.equal(spendOutcome(p).outcome, 'in-flight');
  });
});

describe('spendOutcome off a feature branch', () => {
  const cases: Array<[FeatureStep, string, string]> = [
    ['session-label', 'tour', 'exploring'],
    ['topic', 'offline-search', 'exploring'],
    ['topic', 'uncategorized-mainline', 'main'],
    ['folder', 'outside:documents-recipes', 'exploring'],
    ['folder', 'outside:home', 'main'],
    ['folder', 'outside:root', 'main'],
    ['folder', 'outside:projects-root', 'main'],
    ['scratch', 'outside:scratch', 'main'],
    ['mainline', 'mainline-acme-atlas-main', 'main'],
    ['branch-slug', 'head', 'main'],
    ['untracked', 'untracked', 'main'],
  ];
  for (const [step, key, want] of cases) {
    test(`${step} ${key} is ${want}`, () => {
      assert.equal(spendOutcome(offBranch(step, key)).outcome, want);
      assert.equal(namesWork(step, key), want === 'exploring');
    });
  }

  test('merges on the record never ship main-line spend', () => {
    const p = { ...offBranch('mainline'), merges: [{ atMs: T + H, pr: 'acme/atlas#5' }] };
    assert.equal(spendOutcome(p).outcome, 'main');
  });
});

describe('isFeatureBranch', () => {
  test('a named branch in a repo, not the main line', () => {
    assert.equal(isFeatureBranch('acme/atlas', 'feat/maps'), true);
    assert.equal(isFeatureBranch('acme/atlas', 'origin/feat/maps'), true);
    assert.equal(isFeatureBranch('acme/atlas', 'fix/sync'), true);
  });

  test('the main line, a detached head, or no repo is not', () => {
    for (const b of ['main', 'master', 'Main', 'origin/main', 'develop', 'staging', 'HEAD', '', '  ']) {
      assert.equal(isFeatureBranch('acme/atlas', b), false, b);
    }
    assert.equal(isFeatureBranch(null, 'feat/maps'), false);
    assert.equal(isFeatureBranch('', 'feat/maps'), false);
    assert.equal(isFeatureBranch('acme/atlas', null), false);
  });
});

describe('offBranchPlace', () => {
  test('the main line, a folder outside git, or nowhere on record', () => {
    assert.equal(offBranchPlace('mainline'), 'main-line');
    assert.equal(offBranchPlace('topic'), 'main-line');
    assert.equal(offBranchPlace('scratch'), 'outside-git');
    assert.equal(offBranchPlace('folder'), 'outside-git');
    assert.equal(offBranchPlace('untracked'), 'unplaced');
    assert.equal(offBranchPlace('branch-slug'), 'unplaced', 'a detached head is not the main line');
  });
});

describe('outcome wording', () => {
  test('every outcome has a label and says how it was placed', () => {
    assert.deepEqual([...SPEND_OUTCOMES], ['shipped', 'in-flight', 'exploring', 'main']);
    for (const o of SPEND_OUTCOMES) {
      assert.ok(SPEND_OUTCOME_TEXT[o].label.length > 0);
      assert.match(SPEND_OUTCOME_TEXT[o].how, /\.$/);
    }
  });
});
