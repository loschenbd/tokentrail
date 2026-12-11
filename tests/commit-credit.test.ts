import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  claudeSessionTrailers,
  creditCommit,
  isStashCommit,
  prLinkStands,
  remoteSessionId,
  type SessionGitActivity,
} from '../src/lib/attribution.js';

const T = Date.parse('2026-06-15T10:00:00Z');
const MIN = 60_000;

function session(
  id: string,
  opts: {
    events: number[]; // minutes relative to T
    repo?: string;
    repoSpan?: [number, number]; // minutes relative to T; default the whole session
    branches?: Record<string, [number, number]>;
  }
): SessionGitActivity {
  const times = opts.events.map((m) => T + m * MIN).sort((a, b) => a - b);
  const firstMs = times[0]!;
  const lastMs = times[times.length - 1]!;
  const span = opts.repoSpan
    ? { fromMs: T + opts.repoSpan[0] * MIN, toMs: T + opts.repoSpan[1] * MIN }
    : { fromMs: firstMs, toMs: lastMs };
  const branchSpans = new Map<string, Array<{ fromMs: number; toMs: number }>>();
  for (const [b, [from, to]] of Object.entries(opts.branches ?? {})) {
    branchSpans.set(b, [{ fromMs: T + from * MIN, toMs: T + to * MIN }]);
  }
  return {
    sessionId: id,
    firstMs,
    lastMs,
    eventTimesMs: times,
    repoSpans: new Map([[opts.repo ?? '/repo/.git', [span]]]),
    branchSpans,
  };
}

const commit = (over: Partial<Parameters<typeof creditCommit>[0]> = {}) => ({
  subject: 'feat: add the thing',
  authoredMs: T,
  repoKey: '/repo/.git',
  branch: '',
  remoteIds: [] as string[],
  ...over,
});

describe('isStashCommit', () => {
  test('recognises the commits git stash writes', () => {
    assert.equal(isStashCommit('index on main: fa819e5 Plan the wizard'), true);
    assert.equal(isStashCommit('untracked files on main: fa819e5 Plan the wizard'), true);
    assert.equal(isStashCommit('WIP on feat/x: 0c46b32 docs: plan (#64)'), true);
    assert.equal(isStashCommit('index on (no branch): 0c46b32 something'), true);
  });

  test('leaves ordinary subjects alone', () => {
    assert.equal(isStashCommit('Index on email: add the migration'), false);
    assert.equal(isStashCommit('index on hot path: speed it up'), false);
    assert.equal(isStashCommit('feat(stack): arrival flash (#62)'), false);
  });
});

describe('Claude-Session trailers', () => {
  test('remoteSessionId reads the id out of a claude.ai session URL', () => {
    assert.equal(remoteSessionId('https://claude.ai/code/session_01AbCdEf'), 'session_01AbCdEf');
    assert.equal(remoteSessionId('https://example.com/session_01AbCdEf'), null);
    assert.equal(remoteSessionId(null), null);
  });

  test('claudeSessionTrailers returns every distinct id in a message body', () => {
    const body = [
      'Longer description.',
      '',
      'Co-Authored-By: Claude <noreply@anthropic.com>',
      'Claude-Session: https://claude.ai/code/session_01Aaa',
      '* second squashed commit',
      'claude-session: https://claude.ai/code/session_01Bbb',
      'Claude-Session: https://claude.ai/code/session_01Aaa',
    ].join('\n');
    assert.deepEqual(claudeSessionTrailers(body).sort(), ['session_01Aaa', 'session_01Bbb']);
    assert.deepEqual(claudeSessionTrailers('no trailers here'), []);
    assert.deepEqual(claudeSessionTrailers(null), []);
  });
});

describe('creditCommit', () => {
  test('a session whose events bracket the commit in its repo gets it', () => {
    const a = session('a', { events: [-2, 1] });
    assert.deepEqual(creditCommit(commit(), [a], new Map()), { sessionIds: ['a'], source: 'activity' });
  });

  test('a session that had stopped before the commit, or not yet started, does not', () => {
    const stopped = session('stopped', { events: [-30, -15, -10] }); // last event 10 min before
    const later = session('later', { events: [3, 20] }); // first event 3 min after
    assert.deepEqual(creditCommit(commit(), [stopped, later], new Map()).sessionIds, []);
  });

  test('one event within a minute of the commit is enough on both sides', () => {
    const a = session('a', { events: [0.5] });
    assert.deepEqual(creditCommit(commit(), [a], new Map()).sessionIds, ['a']);
  });

  test('activity only counts in the commit\'s repo, during the span the session worked there', () => {
    const elsewhere = session('elsewhere', { events: [-1, 1], repo: '/other/.git' });
    const visitedEarlier = session('visited', { events: [-90, -1, 1], repoSpan: [-90, -60] });
    assert.deepEqual(creditCommit(commit(), [elsewhere, visitedEarlier], new Map()).sessionIds, []);
  });

  test('among concurrent sessions, the ones on the commit\'s branch win', () => {
    const onBranch = session('on-branch', { events: [-1, 1], branches: { 'feat/x': [-30, 30] } });
    const other = session('other', { events: [-1, 1], branches: { main: [-30, 30] } });
    assert.deepEqual(
      creditCommit(commit({ branch: 'feat/x' }), [onBranch, other], new Map()).sessionIds,
      ['on-branch']
    );
    // Unknown branch: both stay.
    assert.deepEqual(creditCommit(commit(), [onBranch, other], new Map()).sessionIds, ['on-branch', 'other']);
    // Nobody on it: both stay rather than nobody.
    assert.deepEqual(
      creditCommit(commit({ branch: 'feat/y' }), [onBranch, other], new Map()).sessionIds,
      ['on-branch', 'other']
    );
  });

  test('a Claude-Session trailer outranks activity, in any repo', () => {
    const active = session('active', { events: [-1, 1] });
    const owner = session('owner', { events: [-1, 1], repo: '/elsewhere/.git' });
    const owners = new Map([['session_01Own', [owner]]]);
    assert.deepEqual(
      creditCommit(commit({ remoteIds: ['session_01Own'] }), [active], owners),
      { sessionIds: ['owner'], source: 'trailer' }
    );
  });

  test('a trailer shared by a resumed session goes to the one working at the time', () => {
    const before = session('before', { events: [-300, -200] });
    const resumed = session('resumed', { events: [-2, 2] });
    const owners = new Map([['session_01Own', [before, resumed]]]);
    assert.deepEqual(creditCommit(commit({ remoteIds: ['session_01Own'] }), [], owners).sessionIds, ['resumed']);
  });

  test('a trailer whose owners were all idle still names them (a later squash merge)', () => {
    const owner = session('owner', { events: [-600, -500] });
    const owners = new Map([['session_01Own', [owner]]]);
    assert.deepEqual(creditCommit(commit({ remoteIds: ['session_01Own'] }), [], owners), {
      sessionIds: ['owner'],
      source: 'trailer',
    });
  });

  test('a trailer naming no known session falls back to activity', () => {
    const a = session('a', { events: [-1, 1] });
    assert.deepEqual(creditCommit(commit({ remoteIds: ['session_01Gone'] }), [a], new Map()), {
      sessionIds: ['a'],
      source: 'activity',
    });
  });

  test('stash entries are never credited', () => {
    const a = session('a', { events: [-1, 1] });
    const owners = new Map([['session_01Own', [a]]]);
    assert.deepEqual(
      creditCommit(commit({ subject: 'index on main: fa819e5 x (#12)', remoteIds: ['session_01Own'] }), [a], owners),
      { sessionIds: [], source: null }
    );
  });
});

describe('prLinkStands', () => {
  const base = {
    mergedAt: '2026-06-16T00:00:00Z',
    sessionFirstSeenAt: '2026-06-15T09:00:00Z',
    headBranch: 'feat/x',
    candidateBranches: new Set(['feat/x']),
  };

  test('keeps a link to a PR on one of the session\'s branches merged after it began', () => {
    assert.equal(prLinkStands(base), true);
    assert.equal(prLinkStands({ ...base, mergedAt: null }), true);
    assert.equal(prLinkStands({ ...base, headBranch: 'origin/feat/x' }), true);
  });

  test('drops a PR merged before the session began', () => {
    assert.equal(prLinkStands({ ...base, mergedAt: '2026-06-01T00:00:00Z' }), false);
  });

  test('drops a PR whose head branch the session is no longer linked to', () => {
    assert.equal(prLinkStands({ ...base, candidateBranches: new Set(['feat/y']) }), false);
  });
});
