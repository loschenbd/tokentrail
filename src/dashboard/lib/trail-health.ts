// Whether the ledger is keeping up with the work, for the dot in the header.
// It replaces scattered "as of" labels with one answer: up to date, behind,
// or stalled. Pure, so each rule is tested on its own; freshen.ts supplies
// the readings.

export type TrailHealthState = 'ok' | 'behind' | 'stalled' | 'demo';

export type TrailHealth = {
  state: TrailHealthState;
  /** A few words for the header. */
  label: string;
  /** One sentence for the tooltip. */
  detail?: string;
};

export type FreshnessReadings = {
  /** When this process began. */
  startedAt: number;
  /** Whether the once-a-minute transcript read is running in this process. */
  liveIngest: boolean;
  /** Last transcript read that finished without an error; 0 if none yet. */
  lastIngestOkAt: number;
  /** Failed reads since the last good one. */
  ingestFailures: number;
  /** Whether commit and PR enrichment runs in this process at all. */
  enrichEnabled: boolean;
  /** Whether an enrichment run is going now. */
  enrichInFlight: boolean;
  /** Last enrichment run whose commit step succeeded; 0 if none yet. */
  lastEnrichOkAt: number;
};

/** With the live read on, a gap this long means capture has stopped. */
export const STALL_AFTER_MS = 15 * 60_000;
/** Enrichment runs hourly; three hours without a good run is behind. */
export const BEHIND_AFTER_MS = 3 * 60 * 60_000;
/** Failed reads in a row before the dot calls it a stall. */
export const STALL_FAILURES = 2;

const HOUR_MS = 60 * 60_000;

export const DEMO_HEALTH: TrailHealth = {
  state: 'demo',
  label: 'Demo data',
  detail: 'A fictional ledger: nothing here was read from this machine.',
};

const clock = (ms: number): string => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

export function trailHealth(r: FreshnessReadings, now: number): TrailHealth {
  if (r.ingestFailures >= STALL_FAILURES) {
    return {
      state: 'stalled',
      label: 'Capture stalled',
      detail: r.lastIngestOkAt
        ? `Reading transcripts has failed ${r.ingestFailures} times in a row; the last good read was at ${clock(r.lastIngestOkAt)}.`
        : `Reading transcripts has failed ${r.ingestFailures} times in a row.`,
    };
  }
  // Without the live read, transcripts are read when a page asks, so a quiet
  // spell is not a stall.
  if (r.liveIngest) {
    const since = r.lastIngestOkAt || r.startedAt;
    if (now - since > STALL_AFTER_MS) {
      return {
        state: 'stalled',
        label: 'Capture stalled',
        detail: r.lastIngestOkAt
          ? `No transcript has been read since ${clock(r.lastIngestOkAt)}.`
          : `No transcript has been read since the dashboard started at ${clock(r.startedAt)}.`,
      };
    }
  }
  if (r.enrichEnabled && !r.enrichInFlight) {
    const since = r.lastEnrichOkAt || r.startedAt;
    const gap = now - since;
    if (gap > BEHIND_AFTER_MS) {
      const hours = Math.floor(gap / HOUR_MS);
      return {
        state: 'behind',
        label: `Enrichment ${hours} h behind`,
        detail: r.lastEnrichOkAt
          ? `Commits and PRs were last matched to sessions at ${clock(r.lastEnrichOkAt)}; spend is current.`
          : 'Commits and PRs have not been matched to sessions since the dashboard started; spend is current.',
      };
    }
  }
  const read = r.lastIngestOkAt ? `Transcripts read at ${clock(r.lastIngestOkAt)}` : 'Transcripts are read when a page loads';
  const enriched = r.enrichInFlight
    ? '; commits and PRs are being matched now'
    : r.lastEnrichOkAt
      ? `; commits and PRs matched at ${clock(r.lastEnrichOkAt)}`
      : '';
  return { state: 'ok', label: 'Up to date', detail: `${read}${enriched}.` };
}
