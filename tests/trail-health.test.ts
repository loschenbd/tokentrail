import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BEHIND_AFTER_MS,
  STALL_AFTER_MS,
  trailHealth,
  type FreshnessReadings,
} from '../src/dashboard/lib/trail-health.js';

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
