import { spawn } from 'node:child_process';
import { runIngest, type IngestSummary } from '../commands/ingest.js';
import { runCodex } from '../commands/codex.js';
import { activeTranscripts } from '../services/active-transcripts.js';
import { rollupPending, runRollup } from '../commands/rollup.js';
import { getDb } from '../db/db.js';
import { trailHealth, type FreshnessReadings, type LedgerReadings, type TrailHealth } from './lib/trail-health.js';
import { ledgerReadings } from '../lib/trail-readings.js';
import { buildStatus, statusPath, statusWriter, type TrailStatus } from '../lib/status-file.js';
import { createFootprintMeter, type FootprintMeter } from '../lib/footprint.js';

// The daemon's own CPU and memory, for status.json: its rollup children
// report their CPU as they exit (see the rollup command).
export const footprint: FootprintMeter = createFootprintMeter();

/** A rollup child's word on its CPU, in microseconds; anything else is no word. */
export function childUsageUs(m: unknown): number | null {
  const msg = m as { type?: unknown; cpuUs?: unknown } | null;
  return msg?.type === 'usage' && typeof msg.cpuUs === 'number' && Number.isFinite(msg.cpuUs) && msg.cpuUs >= 0 ? msg.cpuUs : null;
}

// The full-history rollup allocates native SQLite scratch (a GROUP BY +
// GROUP_CONCAT over every event) that better-sqlite3 frees but the OS
// allocator keeps resident — so running it in the long-lived daemon
// ratchets RSS to a plateau it never releases. Running it in a short-lived
// child process returns that memory to the OS on exit. Falls back to an
// in-process rollup whenever the child can't be spawned (dev/tsx runs where
// argv[1] is a .ts file, or any spawn error), so correctness never depends
// on the subprocess path succeeding.
const ROLLUP_SUBPROCESS_TIMEOUT_MS = 60_000;

async function runRollupIsolated(): Promise<void> {
  const entry = process.argv[1];
  // Take the subprocess path for any normal invocation node can re-exec —
  // the packaged daemon's entry is the Homebrew bin symlink
  // (`/opt/homebrew/bin/tokentrail`, no extension) or a dist `.js`, both of
  // which `node <entry>` runs directly. Only skip tsx/ts-node dev runs, where
  // argv[1] is a `.ts` file node can't run without a loader. Any spawn error
  // still falls through to the in-process rollup below.
  if (entry && !entry.endsWith('.ts')) {
    try {
      await spawnRollup(entry);
      return;
    } catch (err) {
      console.error(
        '[dashboard] isolated rollup failed, running in-process:',
        err instanceof Error ? err.message : err
      );
    }
  }
  await runRollup({ cluster: false });
}

/** The rollup in a child process. `meter` and `execArgv` are for tests. */
export function spawnRollup(entry: string, meter: FootprintMeter = footprint, execArgv: string[] = []): Promise<void> {
  return new Promise((resolve, reject) => {
    // Inherit env so TRACKER_DB_PATH (set in the daemon's launchd plist)
    // points the child at the same database. WAL + busy_timeout=5000 (set
    // in migrations on every connection) make the concurrent write safe.
    // The IPC channel carries one message back: the child's CPU, for the footprint.
    const child = spawn(process.execPath, [...execArgv, entry, 'rollup', '--no-cluster'], {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: process.env,
    });
    child.on('message', (m) => {
      const us = childUsageUs(m);
      if (us !== null) meter.addChild(us);
    });
    let stderr = '';
    child.stderr?.on('data', (d) => {
      if (stderr.length < 2000) stderr += String(d);
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('rollup subprocess timed out'));
    }, ROLLUP_SUBPROCESS_TIMEOUT_MS);
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`rollup subprocess exited ${code}: ${stderr.trim()}`));
    });
  });
}

// Debounce window: at most one freshen per FRESHEN_DEBOUNCE_MS window.
// 30s is short enough that the menubar feels live (it polls every 60s)
// without compounding cost from rapid /today + /api/today calls.
const FRESHEN_DEBOUNCE_MS = 30_000;

let lastFreshenedAt = 0;
let inFlight: Promise<void> | null = null;

// Most cycles read only the active transcripts (services/active-transcripts):
// a few stats instead of one per transcript on disk. A full scan still runs
// on the first cycle and then at most every FULL_SCAN_EVERY_MS, for whatever
// the active list can't see (a session resumed after a day's quiet).
export const FULL_SCAN_EVERY_MS = 10 * 60_000;
let lastFullScanAt = 0;
let lastIngestAt = 0;

/** Pure: is a full transcript scan due? */
export function fullScanDue(now: number, lastAt: number, everyMs = FULL_SCAN_EVERY_MS): boolean {
  return now - lastAt >= everyMs;
}

// Readings for the header's trail-health dot (lib/trail-health.ts).
const startedAt = Date.now();
let liveIngestOn = false;
let lastIngestOkAt = 0;
let ingestFailures = 0;

// Codex sessions, with each full scan. No hook of Claude Code's would bring
// them in for someone who only uses Codex. Its failure isn't Claude's: the
// trail stays healthy without it.
async function codexCycle(): Promise<number> {
  try {
    return (await runCodex({ quiet: true })).newEvents;
  } catch (err) {
    console.error('[dashboard] Codex ingest failed:', err instanceof Error ? err.message : err);
    return 0;
  }
}

async function ingestCycle(now: number): Promise<IngestSummary> {
  lastIngestAt = now;
  try {
    let summary: IngestSummary;
    if (fullScanDue(now, lastFullScanAt)) {
      lastFullScanAt = now;
      summary = await runIngest();
      summary.newEvents += await codexCycle();
    } else {
      summary = await runIngest({ files: activeTranscripts(getDb(), { now }) });
    }
    lastIngestOkAt = Date.now();
    ingestFailures = 0;
    return summary;
  } catch (err) {
    ingestFailures += 1;
    throw err;
  }
}

/** What the trail-health dot reads: this process's ingest and enrichment state. */
export function freshnessReadings(): FreshnessReadings {
  const entry = process.argv[1];
  return {
    startedAt,
    liveIngest: liveIngestOn,
    lastIngestOkAt,
    ingestFailures,
    enrichEnabled: Boolean(entry) && !entry!.endsWith('.ts'),
    enrichInFlight,
    lastEnrichOkAt,
  };
}

// The ledger's part of trail health (lib/trail-readings.ts), read at most
// once a minute: the header dot asks on every page, and the unpriced-model
// check groups 30 days of calls.
export const LEDGER_READ_EVERY_MS = 60_000;
const NO_LEDGER: LedgerReadings = { prLookup: null, github: null, notion: null, unpriced: [] };
let ledgerRead: { at: number; value: LedgerReadings } | null = null;

function ledgerNow(now: number): LedgerReadings {
  if (ledgerRead && now - ledgerRead.at < LEDGER_READ_EVERY_MS) return ledgerRead.value;
  let value = NO_LEDGER;
  try {
    value = ledgerReadings(getDb(), now);
  } catch (err) {
    console.error('[dashboard] trail health: reading the ledger failed:', err);
  }
  ledgerRead = { at: now, value };
  return value;
}

/** Trail health as the header dot and the status file both say it. */
export function currentHealth(now: number = Date.now()): TrailHealth {
  return trailHealth(freshnessReadings(), now, ledgerNow(now));
}

/** What the status writer writes at `now`: trail health, and the footprint, sampled each tick. */
export function statusNow(now: number, version: string | null, meter: FootprintMeter = footprint): TrailStatus {
  meter.sample(now);
  return buildStatus(currentHealth(now), { now, pid: process.pid, version, footprint: meter.reading(now) });
}

/**
 * Keeps status.json (lib/status-file.ts) current for the menu-bar app, the
 * statusline and `tokentrail doctor`: writes now, then checks each minute.
 * Only the daemon those readers talk to should run this.
 */
export function startStatusWriter(o: { version: string | null; path?: string; everyMs?: number }): () => void {
  const tick = statusWriter({ path: o.path ?? statusPath(), build: (now) => statusNow(now, o.version) });
  tick(Date.now());
  const timer = setInterval(() => tick(Date.now()), o.everyMs ?? LIVE_TICK_MS);
  timer.unref();
  return () => clearInterval(timer);
}

// The live tick: once a minute, read the active transcripts so "Running now"
// and the cache countdowns stay current with no one polling. It never runs
// the rollup (about a second of CPU on a large ledger); a page or menu-bar
// poll does that through freshenIfStale, as before. Shares freshen's lock,
// so the two never read the same files at once.
export const LIVE_TICK_MS = 60_000;

/** Pure: is the live tick's ingest due? Not when a poll ingested in the
 *  last three quarters of a tick: the menu bar polls each minute, and two
 *  cycles a minute would read the same tails twice. */
export function liveTickDue(now: number, lastIngestAt: number, everyMs = LIVE_TICK_MS): boolean {
  return now - lastIngestAt >= everyMs * 0.75;
}

export function startLiveIngest(everyMs = LIVE_TICK_MS): () => void {
  liveIngestOn = true;
  const timer = setInterval(() => {
    if (inFlight || !liveTickDue(Date.now(), lastIngestAt, everyMs)) return;
    inFlight = (async () => {
      try {
        await ingestCycle(Date.now());
      } catch (err) {
        console.error('[dashboard] live ingest failed:', err);
      } finally {
        inFlight = null;
      }
    })();
  }, everyMs);
  timer.unref();
  return () => {
    liveIngestOn = false;
    clearInterval(timer);
  };
}

// Kick off ingest + rollup in the background so the next today-scoped
// request reads fresh data. Returns synchronously — never blocks the
// caller. We can't await this on the request thread: a no-op cycle is
// ~50ms (stat + watermark check per file), but a cycle with active
// sessions reads their appended tails and re-runs the rollup, which can
// take a second or two. The SwiftBar plugin gives up after 2s, so
// awaiting here makes the menubar look broken.
//
// runRollup redoes only the dates that writes touched since the last one:
// triggers mark the hour of every change it reads (new events, and the
// hook backfills and work-unit refreshes that reattribute old ones), and
// it still rebuilds every date at least hourly (see commands/rollup.ts).
//
// Tradeoff: the first request after a long quiet period sees the
// previous freshen's data (potentially one menubar tick stale). The
// next request sees the new data. For a polling client this is fine.
//
// Failures are caught — we log and let the next tick try again.
export function freshenIfStale(): void {
  // Commit/PR enrichment rides the same request path but on its own hourly
  // throttle — evaluate it before the ingest debounce so it isn't gated by it.
  enrichIfStale();

  const now = Date.now();
  if (now - lastFreshenedAt < FRESHEN_DEBOUNCE_MS) return;
  if (inFlight) return;
  lastFreshenedAt = now;
  inFlight = (async () => {
    try {
      const ingest = await ingestCycle(now);
      const stale = isRollupBehindEvents();
      if (ingest.newEvents > 0 || stale) {
        // Isolated + cluster-free: the rollup runs in a short-lived child so
        // its native memory is reclaimed on exit, and a passive poll can
        // never trigger an LLM call. Clustering runs on the explicit refresh
        // paths (run-all, the infer-mainline button) instead.
        await runRollupIsolated();
      }
    } catch (err) {
      console.error('[dashboard] freshen failed:', err);
    } finally {
      inFlight = null;
    }
  })();
}

// Commit + PR enrichment (a `git log` per new session; GitHub calls for PRs)
// is heavier than ingest and only needs to trail the live data loosely, so it
// runs on its own hourly throttle rather than every freshen. This is what keeps
// the per-session "N commits · M PRs" counts current — ingest+rollup alone
// never touch session_commits / session_prs, so without this they freeze at
// whenever the backfill was last run by hand.
const ENRICH_THROTTLE_MS = 60 * 60_000;

let lastEnrichedAt = 0;
let lastEnrichOkAt = 0;
let enrichInFlight = false;

// Pure throttle decision, exported for testing. Due when nothing is in flight
// and either it has never run (lastAt === 0) or a full throttle window passed.
export function enrichmentDue(
  now: number,
  lastAt: number,
  inFlight: boolean,
  throttleMs: number = ENRICH_THROTTLE_MS
): boolean {
  if (inFlight) return false;
  if (lastAt === 0) return true; // never run this process → due immediately
  return now - lastAt >= throttleMs;
}

// Fire-and-forget the commit + PR backfills in short-lived children (so their
// verbose per-call logging and any native memory stay out of the long-lived
// daemon), chained so commits (local, fast) finish before prs (GitHub). Updated
// counts appear on the next request after the children exit. No-ops in tsx dev
// runs (argv[1] is a .ts file node can't re-exec) and when a run is in flight.
function enrichIfStale(): void {
  const now = Date.now();
  if (!enrichmentDue(now, lastEnrichedAt, enrichInFlight)) return;
  const entry = process.argv[1];
  if (!entry || entry.endsWith('.ts')) return;
  lastEnrichedAt = now;
  enrichInFlight = true;
  spawnBackfill(entry, ['commits', '--backfill'], (code) => {
    // The commit match is local and should always succeed; PRs need GitHub
    // and a token, so their failure is a setup matter, not a stall.
    if (code === 0) lastEnrichOkAt = Date.now();
    spawnBackfill(entry, ['prs', '--backfill'], () => {
      // Self-throttled to once a day, and a no-op when settings.json turns
      // it off. A new model or price change reprices stored events, which
      // marks the rollups stale for the next freshen.
      spawnBackfill(entry, ['pricing', 'refresh', '--if-enabled'], () => {
        enrichInFlight = false;
      });
    });
  });
}

function spawnBackfill(entry: string, args: string[], onDone: (code: number | null) => void): void {
  try {
    const child = spawn(process.execPath, [entry, ...args], {
      stdio: 'ignore',
      env: process.env,
    });
    child.on('error', (e) => {
      console.error(`[dashboard] enrich ${args[0]} spawn error:`, e.message);
      onDone(null);
    });
    child.on('exit', (code) => onDone(code));
  } catch (err) {
    console.error('[dashboard] enrich spawn failed:', err);
    onDone(null);
  }
}

// Stale when a write the rollup depends on has been marked since the last
// one (an event, a label, a work unit, a commit), or when repricing moved
// stored costs after it. A lookup in the marks table, where the old check
// (events created after the newest rollup row) read every event.
function isRollupBehindEvents(): boolean {
  return rollupPending(getDb());
}
