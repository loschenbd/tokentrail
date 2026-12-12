import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BEHIND_AFTER_MS,
  ERROR_TTL_MS,
  STALL_AFTER_MS,
  ledgerIssues,
  trailHealth,
  type FreshnessReadings,
  type LedgerReadings,
} from '../src/dashboard/lib/trail-health.js';
import type { LookupFailure } from '../src/lib/lookup-failure.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = new Date(2026, 11, 11, 9, 0).getTime(); // 09:00 local

// A healthy daemon: started at 09:00, reading every minute, enriched at 09:05.
const healthy = (over: Partial<FreshnessReadings> = {}): FreshnessReadings => ({
  startedAt: T0,
  liveIngest: true,
  lastIngestOkAt: T0 + 5 * MIN,
  ingestFailures: 0,
  enrichEnabled: true,
  enrichInFlight: false,
  lastEnrichOkAt: T0 + 5 * MIN,
  ...over,
});

describe('trail health', () => {
  test('up to date when reads and enrichment are recent, saying when each ran', () => {
    const h = trailHealth(healthy(), T0 + 6 * MIN);
    assert.equal(h.state, 'ok');
    assert.equal(h.label, 'Up to date');
    assert.equal(h.detail, 'Transcripts read at 09:05; commits and PRs matched at 09:05.');
  });

  test('two failed reads in a row is a stall, whatever the clock says', () => {
    const one = trailHealth(healthy({ ingestFailures: 1 }), T0 + 6 * MIN);
    assert.equal(one.state, 'ok', 'one failure is a blip, not a stall');
    const two = trailHealth(healthy({ ingestFailures: 2 }), T0 + 6 * MIN);
    assert.equal(two.state, 'stalled');
    assert.equal(two.label, 'Capture stalled');
    assert.match(two.detail!, /failed 2 times in a row; the last good read was at 09:05/);
  });

  test('with the live read on, a long silence is a stall', () => {
    const quiet = healthy({ lastIngestOkAt: T0 });
    assert.equal(trailHealth(quiet, T0 + STALL_AFTER_MS).state, 'ok', 'exactly at the line is still fine');
    const h = trailHealth(quiet, T0 + STALL_AFTER_MS + MIN);
    assert.equal(h.state, 'stalled');
    assert.equal(h.detail, 'No transcript has been read since 09:00.');
    const never = trailHealth(healthy({ lastIngestOkAt: 0 }), T0 + STALL_AFTER_MS + MIN);
    assert.equal(never.detail, 'No transcript has been read since the dashboard started at 09:00.');
  });

  test('without the live read, a quiet spell is not a stall: pages read on demand', () => {
    const h = trailHealth(healthy({ liveIngest: false, lastIngestOkAt: T0 }), T0 + 5 * HOUR);
    assert.notEqual(h.state, 'stalled');
  });

  test('enrichment more than three hours old is behind, in whole hours', () => {
    const at = T0 + 5 * MIN + BEHIND_AFTER_MS + 61 * MIN;
    const h = trailHealth(healthy({ lastIngestOkAt: at - MIN }), at);
    assert.equal(h.state, 'behind');
    assert.equal(h.label, 'Enrichment 4 h behind');
    assert.match(h.detail!, /last matched to sessions at 09:05; spend is current/);
  });

  test('not behind while a run is going, nor where enrichment never runs', () => {
    const late = T0 + 5 * HOUR;
    assert.equal(trailHealth(healthy({ lastIngestOkAt: late, enrichInFlight: true }), late).state, 'ok');
    assert.equal(trailHealth(healthy({ lastIngestOkAt: late, enrichEnabled: false }), late).state, 'ok');
  });

  test('a stall outranks enrichment being behind', () => {
    const h = trailHealth(healthy({ ingestFailures: 3, lastEnrichOkAt: 0 }), T0 + 5 * HOUR);
    assert.equal(h.state, 'stalled');
  });
});

// What the ledger holds about the runs that leave this Mac (the hourly PR
// lookup, a Notion sync) and about prices: written by those runs, read here.
const DAY = 24 * HOUR;
const iso = (ms: number) => new Date(ms).toISOString();
const NOW = T0 + 10 * MIN;
const clean = (over: Partial<LedgerReadings> = {}): LedgerReadings => ({
  prLookup: { at: iso(T0 + 5 * MIN), token: true },
  github: { failure: null, tokenSeenAt: iso(T0 + 5 * MIN) },
  notion: null,
  unpriced: [],
  ...over,
});
const failure = (over: Partial<LookupFailure> = {}): LookupFailure => ({
  at: iso(T0 + 5 * MIN),
  kind: 'auth',
  status: 401,
  message: 'Bad credentials',
  calls: 1,
  stopped: true,
  ...over,
});

describe('trail health: what the ledger knows', () => {
  test('a clean ledger adds nothing: still up to date, with no issues', () => {
    const h = trailHealth(healthy(), NOW, clean());
    assert.equal(h.state, 'ok');
    assert.deepEqual(h.issues, []);
  });

  test('a token GitHub refuses is enrichment failing, and says how to fix it', () => {
    const h = trailHealth(healthy(), NOW, clean({ github: { failure: failure(), tokenSeenAt: iso(T0 + 5 * MIN) } }));
    assert.equal(h.state, 'enrich-failing');
    assert.equal(h.label, 'GitHub refused the token');
    assert.match(h.detail!, /at 09:05 GitHub answered 401 \(Bad credentials\)/);
    assert.match(h.detail!, /expired or been revoked/);
    assert.match(h.detail!, /spend is current/);
    assert.match(h.issues![0]!.fix!, /GITHUB_TOKEN/);
  });

  test('each kind of GitHub failure gets its own words', () => {
    const label = (f: Partial<LookupFailure>) =>
      trailHealth(healthy(), NOW, clean({ github: { failure: failure(f), tokenSeenAt: null } })).label;
    assert.equal(label({ kind: 'rate-limit', status: 403, message: 'API rate limit exceeded' }), 'GitHub rate limit');
    assert.equal(label({ kind: 'network', status: null, message: 'getaddrinfo ENOTFOUND api.github.com' }), "Can't reach GitHub");
    assert.equal(label({ kind: 'access', status: 403, message: 'Resource not accessible' }), 'GitHub refused access');
    assert.equal(label({ kind: 'server', status: 502, message: 'Bad Gateway', stopped: false, calls: 3 }), 'PR lookups failing');
    const server = trailHealth(healthy(), NOW,
      clean({ github: { failure: failure({ kind: 'server', status: 502, message: 'Bad Gateway', stopped: false, calls: 3 }), tokenSeenAt: null } }));
    assert.match(server.detail!, /3 PR lookups failed at 09:05/);
    assert.match(server.detail!, /next hourly run tries them again/);
  });

  test('a failure expires a week after it happened, if nothing has run since', () => {
    const at = T0 + 5 * MIN;
    const stale = clean({ github: { failure: failure(), tokenSeenAt: null } });
    assert.equal(trailHealth(healthy({ lastIngestOkAt: at + ERROR_TTL_MS }), at + ERROR_TTL_MS, stale).state,
      'enrich-failing', 'exactly a week old still shows');
    const later = at + ERROR_TTL_MS + MIN;
    assert.equal(ledgerIssues(stale, later).length, 0);
  });

  test('a token that went missing after working is flagged, until a week after it was last seen', () => {
    const lost = (seen: number | null) => clean({
      prLookup: { at: iso(T0 + 5 * MIN), token: false },
      github: { failure: null, tokenSeenAt: seen === null ? null : iso(seen) },
    });
    const h = trailHealth(healthy(), NOW, lost(T0 - 2 * DAY));
    assert.equal(h.state, 'enrich-failing');
    assert.equal(h.label, 'No GitHub token');
    assert.match(h.detail!, /had GITHUB_TOKEN until Dec 9/);
    assert.match(h.detail!, /last one, at 09:05, had none/);
    assert.match(h.detail!, /clears on Dec 16/);
    assert.equal(ledgerIssues(lost(T0 - 8 * DAY), NOW).length, 0, 'gone for over a week: taken as meant');
    assert.equal(ledgerIssues(lost(null), NOW).length, 0, 'never had one: GitHub is simply off');
  });

  test('a Notion sync with failures is sync failing; a clean sync after it clears it', () => {
    const failed = clean({ notion: { at: iso(T0 + 5 * MIN), pushed: 3, failure: failure({ calls: 12, message: 'API token is invalid.' }) } });
    const h = trailHealth(healthy(), NOW, failed);
    assert.equal(h.state, 'sync-failing');
    assert.equal(h.label, 'Notion sync failing');
    assert.match(h.detail!, /at 09:05 Notion answered 401 \(API token is invalid\.\)/);
    assert.match(h.issues![0]!.fix!, /NOTION_TOKEN/);
    const ok = clean({ notion: { at: iso(T0 + 7 * MIN), pushed: 5, failure: null } });
    assert.equal(trailHealth(healthy(), NOW, ok).state, 'ok');
  });

  test('a model with no rate of its own is unpriced, naming the rate it borrows', () => {
    const one = trailHealth(healthy(), NOW, clean({ unpriced: [{ model: 'claude-opus-9-9', calls: 412, pricedAs: 'Claude Opus 5.5' }] }));
    assert.equal(one.state, 'unpriced');
    assert.equal(one.label, 'No rate for 1 model');
    assert.equal(one.detail,
      'claude-opus-9-9 has no rate of its own, so its 412 calls in the last 30 days are priced as Claude Opus 5.5.');
    assert.match(one.issues![0]!.fix!, /tokentrail pricing refresh/);
    assert.deepEqual(one.issues![0]!.models, [{ model: 'claude-opus-9-9', calls: 412, pricedAs: 'Claude Opus 5.5' }]);
    const two = trailHealth(healthy(), NOW, clean({
      unpriced: [
        { model: 'claude-opus-9-9', calls: 412, pricedAs: 'Claude Opus 5.5' },
        { model: 'claude-mystery-1', calls: 1, pricedAs: 'Claude Sonnet 5.5' },
      ],
    }));
    assert.equal(two.label, 'No rate for 2 models');
    assert.match(two.detail!, /claude-opus-9-9 \(412 calls\) as Claude Opus 5\.5 and claude-mystery-1 \(1 call\) as Claude Sonnet 5\.5/);
  });

  test('the worst comes first: a stall, then failures, then behind, then prices; the tooltip names the rest', () => {
    const at = T0 + 5 * MIN + BEHIND_AFTER_MS + 61 * MIN;
    const h = trailHealth(healthy({ ingestFailures: 2, lastIngestOkAt: at - MIN }), at, clean({
      github: { failure: failure(), tokenSeenAt: null },
      notion: { at: iso(T0), pushed: 0, failure: failure({ calls: 2 }) },
      unpriced: [{ model: 'claude-opus-9-9', calls: 4, pricedAs: 'Claude Opus 5.5' }],
    }));
    assert.equal(h.state, 'stalled');
    assert.deepEqual(h.issues!.map((i) => i.id),
      ['capture-stalled', 'github-failing', 'enrichment-behind', 'notion-failing', 'unpriced-models']);
    assert.deepEqual(h.issues!.map((i) => i.level), ['bad', 'warn', 'warn', 'warn', 'warn']);
    assert.match(h.detail!,
      / Also: GitHub refused the token; Enrichment 4 h behind; Notion sync failing; No rate for 1 model\.$/);
  });
});
