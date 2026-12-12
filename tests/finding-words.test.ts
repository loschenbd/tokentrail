// A finding in words: the sentence title, the figures, the rule that fired
// and where it opens, for each kind. The rules must say what detection does.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { ANOMALY, ANOMALY_KINDS, FINDING_GROUP } from '../config/anomaly.js';
import { DRIFT } from '../src/services/meter-audit.js';
import {
  findingDetail,
  findingGroup,
  findingHref,
  findingRule,
  findingSessions,
  findingTitle,
  impactUsd,
  kindName,
  openText,
  type FindingFacts,
} from '../src/dashboard/lib/finding-words.js';

const f = (over: Partial<FindingFacts>): FindingFacts => ({
  kind: 'spike_day', date: '2026-12-07', featureKey: null, sessionId: null,
  amount: 250.89, baseline: 23.59, multiplier: 10.64, extraUsd: null, evidence: null, reason: 'r', ...over,
});

describe('which group a finding goes in', () => {
  test('a failing call is to fix now, a way of working is a habit, a change in spend is FYI', () => {
    assert.equal(findingGroup('retry_loop'), 'fix');
    assert.equal(findingGroup('cache_rebuild'), 'habit');
    assert.equal(findingGroup('runaway_agent'), 'habit');
    for (const k of ['spike_day', 'burning_feature', 'hot_session', 'meter_drift']) assert.equal(findingGroup(k), 'fyi', k);
    // A kind from an older version still has a place.
    assert.equal(findingGroup('feature_spike'), 'fyi');
    // Every kind has a group, a name and a rule.
    for (const k of ANOMALY_KINDS) {
      assert.ok(FINDING_GROUP[k], k);
      assert.doesNotMatch(kindName(k), /_/, k);
      assert.ok(findingRule(k), k);
    }
  });
});

describe('the dollars a finding is ranked on', () => {
  test("waste: what the fix would have saved; spend: how far past its usual; the meter's rate: none", () => {
    assert.equal(impactUsd(f({ kind: 'retry_loop', amount: 6.39, baseline: 0.18, extraUsd: 6.39 })), 6.39);
    assert.ok(Math.abs(impactUsd(f({})) - 227.3) < 1e-9);
    assert.equal(impactUsd(f({ kind: 'burning_feature', amount: 276, baseline: 0 })), 276);
    assert.equal(impactUsd(f({ kind: 'meter_drift', amount: 0.41, baseline: 0.53 })), 0);
    assert.equal(impactUsd(f({ amount: 10, baseline: 20 })), 0);
  });
});

describe('titles and figures', () => {
  test('a heavy day: the day and what it came to, then against what', () => {
    assert.equal(findingTitle(f({})), 'Monday 7 December came to $251');
    assert.equal(findingDetail(f({})), '10.6× the median day of the week before, $24.');
  });

  test('a busy feature, new this week or up from the week before; no "(new this period)"', () => {
    const fresh = f({ kind: 'burning_feature', featureKey: 'offline-maps', amount: 276.15, baseline: 0, multiplier: 9999 });
    assert.equal(findingTitle(fresh), 'offline-maps took $276 this week');
    assert.equal(findingDetail(fresh), 'None the week before.');
    const up = f({ kind: 'burning_feature', featureKey: 'offline-maps', amount: 240, baseline: 100, multiplier: 2.4 });
    assert.equal(findingDetail(up), 'Up from $100 the week before (2.4×).');
  });

  test('a costly session: no session id, no backticks', () => {
    const s = f({ kind: 'hot_session', sessionId: '7a94a846-aaaa', amount: 174.09, baseline: 28, multiplier: 6.22, reason: '`7a94a846…` · $174 in one session.' });
    assert.equal(findingTitle(s), 'One session cost $174 on 7 Dec');
    assert.match(findingDetail(s), /^6\.2× a usual big session: the 90th percentile of the last 30 days is \$28\.$/);
    // Any reason shown as is loses its markdown.
    assert.equal(findingTitle(f({ kind: 'old_kind', reason: '`abc…` · $5' })), 'abc… · $5');
  });

  test('a runaway run names its type and brief', () => {
    const run = f({
      kind: 'runaway_agent', amount: 81.21, baseline: 2.12, multiplier: 38.3, extraUsd: 79.09,
      evidence: { runKind: 'subagent', agentType: 'general-purpose', description: 'Benchmark every zoom level', othersFlagged: 1 },
    });
    assert.equal(findingTitle(run), 'One general-purpose run cost 38.3× a typical big run');
    assert.equal(findingDetail(run), '“Benchmark every zoom level”, $81 against $2.12 for a typical big run. 1 other run in the session went past it too.');
    const flow = f({ kind: 'runaway_agent', amount: 30, baseline: 5, multiplier: 6, extraUsd: 25, evidence: { runKind: 'workflow', agents: 12 } });
    assert.equal(findingTitle(flow), 'One Workflow run cost 6.0× a typical big run');
    assert.equal(findingDetail(flow), '12 agents, $30 against $5 for a typical big run.');
    // A row from before the brief was kept: no name, no "undefined".
    assert.doesNotMatch(findingDetail(f({ kind: 'runaway_agent', amount: 30, baseline: 5, extraUsd: 25, evidence: { runKind: 'subagent' } })), /undefined|“/);
  });

  test('cache rebuilds say when they came, or that a change caused them', () => {
    const ev = { windowDays: 7, rebuilds: 9, mainCause: 'idle_short', sessions: [{ sessionId: 'a', extraUsd: 3.98 }, { sessionId: 'b', extraUsd: 2.16 }, { sessionId: 'c', extraUsd: 0.91 }] };
    const c = f({ kind: 'cache_rebuild', amount: 7.05, baseline: 0.86, multiplier: 9.15, extraUsd: 7.05, evidence: ev });
    assert.equal(findingTitle(c), 'The cache lapsed before 9 calls in 3 sessions');
    assert.equal(findingDetail(c), 'Each re-sent the whole context at the write rate: ~$7.05 more than a warm cache over 7 days. Most came after 5–60 minutes idle.');
    assert.equal(findingTitle({ ...c, evidence: { ...ev, mainCause: 'other' } }), '9 calls re-wrote the cache after a change of model or settings');
    assert.deepEqual(findingSessions(c).map((s) => s.extraUsd), [3.98, 2.16, 0.91]);
  });

  test('a retry loop: the longest run of failures, by tool', () => {
    const ev = { windowDays: 7, loops: 1, longest: { failedTurns: 50, tool: 'Bash', tools: 1, unchanged: 30 }, sessions: [{ sessionId: 's', extraUsd: 6.39 }] };
    const r = f({ kind: 'retry_loop', amount: 6.39, baseline: 0.18, multiplier: 36.3, extraUsd: 6.39, evidence: ev });
    assert.equal(findingTitle(r), '50 failed Bash calls in a row');
    assert.equal(findingDetail(r), '~$6.39 over 7 days went to calls that failed again. In the longest, 30 calls were the same call unchanged.');
    const mixed = { ...ev, loops: 3, longest: { ...ev.longest, tool: 'mcp__fetch__fetch', tools: 2 } };
    assert.equal(findingTitle({ ...r, evidence: mixed }), '3 retry loops; the longest, 50 failed calls in a row, mostly fetch');
  });

  test('meter drift: how much less a point bought, worded as a correlation', () => {
    const m = f({ kind: 'meter_drift', date: '2026-12-08', amount: 0.4, baseline: 0.53, multiplier: 1.33 });
    assert.equal(findingTitle(m), 'A point of the weekly limit bought 25% less');
    assert.match(findingDetail(m), /^\$0\.40 of Claude Code use per point in the week to 8 Dec, against \$0\.53 in the weeks before\. The model mix or cache use may explain it\.$/);
  });
});

describe('the rule that fired', () => {
  test("reads detection's own thresholds", () => {
    const s = ANOMALY.spikeDay;
    assert.equal(findingRule('spike_day'), `a day at ${s.multiplier}× or more the median of the ${s.windowDays} days before it, and $${s.floorUsd} or more.`);
    const r = ANOMALY.retryLoop;
    assert.equal(findingRule('retry_loop'),
      `${r.minFailedTurns} or more turns in a row whose tool calls all failed, priced as every turn after the first, and $${r.floorUsd} or more over ${r.windowDays} days.`);
    const c = ANOMALY.cacheRebuild;
    assert.match(findingRule('cache_rebuild')!, new RegExp(`^${c.minRebuilds} or more calls in ${c.windowDays} days .*\\$${c.floorUsd} or more\\.`));
    const a = ANOMALY.runawayAgent;
    assert.match(findingRule('runaway_agent')!, new RegExp(`at ${a.multiplier}× or more .* over ${a.windowDays} days, and \\$${a.floorUsd} or more\\. It needs ${a.minRuns} runs`));
    const h = ANOMALY.hotSession;
    assert.match(findingRule('hot_session')!, new RegExp(`${h.multiplier}× or more .* last ${h.windowDays} days, and \\$${h.floorUsd} or more`));
    const b = ANOMALY.burningFeature;
    assert.match(findingRule('burning_feature')!, new RegExp(`${b.multiplier}× or more .* \\$${b.floorUsd} or more`));
    assert.match(findingRule('meter_drift')!, new RegExp(`${Math.round(DRIFT.drop * 100)}% less .* ${DRIFT.baselineWeeks} weeks`));
    assert.equal(findingRule('feature_spike'), null);
  });
});

describe('where a finding opens', () => {
  test('the feature, limits, the day on Spend, or the costliest session', () => {
    assert.equal(findingHref(f({ kind: 'burning_feature', featureKey: 'offline maps' })), '/feature/offline%20maps');
    assert.equal(findingHref(f({ kind: 'meter_drift' })), '/limits');
    assert.equal(findingHref(f({})), '/spend?from=2026-12-07&to=2026-12-07');
    assert.equal(findingHref(f({ kind: 'cache_rebuild', evidence: { sessions: [{ sessionId: 'x/y' }, { sessionId: 'z' }] } })), '/session/x%2Fy');
    assert.equal(findingHref(f({ kind: 'hot_session', sessionId: 's1' })), '/session/s1');
    assert.equal(findingHref(f({ kind: 'retry_loop' })), null);
    assert.equal(openText('/spend?from=2026-12-07&to=2026-12-07', 0), 'Open the day');
    assert.equal(openText('/session/a', 3), 'Open the costliest of 3 sessions');
  });
});
