import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { trailHealth, type FreshnessReadings, type TrailHealthState } from '../src/dashboard/lib/trail-health.js';
import {
  STATUS_HEARTBEAT_MS,
  STATUS_SCHEMA,
  STATUS_STALE_MS,
  buildStatus,
  isStale,
  readStatus,
  statusPath,
  statusWriter,
  writeStatus,
  type TrailStatus,
} from '../src/lib/status-file.js';
import { ledgerReadings, unpricedModels } from '../src/lib/trail-readings.js';
import { recordGithubHealth, recordNotionSync, recordPrLookup } from '../src/lib/enrichment-state.js';
import { checkTrail, doctorExitCode, renderDoctor, trailCheck } from '../src/commands/doctor.js';
import { _setDbForTest } from '../src/db/db.js';
import { _setSettingsDirForTest } from '../src/lib/settings.js';
import { LEDGER_READ_EVERY_MS, currentHealth } from '../src/dashboard/freshen.js';
import { formatStatusline, parseStatuslineInput, type StatuslineData } from '../src/lib/statusline.js';
import { renderStatusline, type StatuslineDeps } from '../src/commands/statusline.js';
import { packageVersion } from '../src/lib/version.js';

// The shared status file: the daemon writes what trail health says, and the
// menu bar, the statusline and `tokentrail doctor` read it, so all three
// say the same thing. These tests cover the writer, the ledger readings it
// is built from, and the two Node readers; the menu bar decodes the same file.

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = new Date(2026, 11, 11, 9, 0).getTime(); // 09:00 local
const iso = (ms: number) => new Date(ms).toISOString();
const tmp = () => mkdtempSync(join(tmpdir(), 'tt-status-'));

const readings = (over: Partial<FreshnessReadings> = {}): FreshnessReadings => ({
  startedAt: T0, liveIngest: true, lastIngestOkAt: T0 + 5 * MIN, ingestFailures: 0,
  enrichEnabled: true, enrichInFlight: false, lastEnrichOkAt: T0 + 5 * MIN, ...over,
});
const status = (h = trailHealth(readings(), T0 + 6 * MIN), now = T0 + 6 * MIN): TrailStatus =>
  buildStatus(h, { now, pid: 4242, version: '0.25.0' });
const stalled = () => status(trailHealth(readings({ ingestFailures: 3 }), T0 + 6 * MIN));
const unpriced = () => status(trailHealth(readings(), T0 + 6 * MIN, {
  prLookup: null, github: null, notion: null,
  unpriced: [{ model: 'claude-opus-9-9', calls: 12, pricedAs: 'Claude Opus 5.5' }],
}));

describe('status file', () => {
  test('lives beside settings.json', () => {
    assert.equal(statusPath('/x/Tokentrail'), '/x/Tokentrail/status.json');
  });

  test('says what trail health says, with when and by whom', () => {
    const s = stalled();
    assert.equal(s.schema, STATUS_SCHEMA);
    assert.equal(s.writtenAt, iso(T0 + 6 * MIN));
    assert.equal(s.pid, 4242);
    assert.equal(s.version, '0.25.0');
    assert.equal(s.state, 'stalled');
    assert.equal(s.label, 'Capture stalled');
    assert.match(s.detail!, /failed 3 times in a row/);
    assert.equal(s.issues[0]!.id, 'capture-stalled');
    assert.deepEqual(status().issues, []);
  });

  test('round-trips, and leaves no temporary file behind', () => {
    const dir = tmp();
    const path = statusPath(join(dir, 'nested'));
    writeStatus(path, stalled());
    assert.deepEqual(readStatus(path), stalled());
    assert.deepEqual(readdirSync(join(dir, 'nested')), ['status.json']);
  });

  test('reads as nothing when missing, malformed, or another schema', () => {
    const dir = tmp();
    const path = statusPath(dir);
    assert.equal(readStatus(path), null);
    writeFileSync(path, '{not json');
    assert.equal(readStatus(path), null);
    writeFileSync(path, JSON.stringify({ ...stalled(), schema: 'tokentrail.status.v0' }));
    assert.equal(readStatus(path), null);
    writeFileSync(path, JSON.stringify({ ...stalled(), issues: 'none' }));
    assert.equal(readStatus(path), null);
  });

  test('is stale once the daemon has gone a quarter hour without writing', () => {
    const s = status();
    assert.equal(isStale(s, T0 + 6 * MIN + STATUS_STALE_MS), false);
    assert.equal(isStale(s, T0 + 6 * MIN + STATUS_STALE_MS + 1), true);
  });

  test('the writer writes on a change, or as a heartbeat, and not otherwise', () => {
    const path = statusPath(tmp());
    let current = status();
    const tick = statusWriter({ path, build: (now) => ({ ...current, writtenAt: iso(now) }) });
    assert.equal(tick(T0), true, 'first tick writes');
    assert.equal(tick(T0 + MIN), false, 'nothing changed');
    assert.equal(readStatus(path)!.writtenAt, iso(T0));
    current = stalled();
    assert.equal(tick(T0 + 2 * MIN), true, 'a change writes at once');
    assert.equal(readStatus(path)!.state, 'stalled');
    assert.equal(tick(T0 + 2 * MIN + STATUS_HEARTBEAT_MS - 1), false);
    assert.equal(tick(T0 + 2 * MIN + STATUS_HEARTBEAT_MS), true, 'heartbeat, so readers can tell it is alive');
    assert.ok(STATUS_HEARTBEAT_MS * 2 < STATUS_STALE_MS, 'a missed heartbeat is not yet stale');
  });

  test('a writer that cannot write says so once and keeps going', () => {
    const dir = tmp();
    writeFileSync(join(dir, 'file'), '');
    const errors: string[] = [];
    const tick = statusWriter({ path: join(dir, 'file', 'status.json'), build: () => status(), log: (m) => errors.push(m) });
    assert.equal(tick(T0), false);
    assert.equal(tick(T0 + STATUS_HEARTBEAT_MS), false);
    assert.equal(errors.length, 1);
    assert.match(errors[0]!, /couldn't write/);
  });
});

describe('ledger readings', () => {
  const db = () => { const d = new Database(':memory:'); runMigrations(d); return d; };
  const event = (d: Database.Database, id: string, model: string, at: number, source = 'jsonl') =>
    d.prepare(`INSERT INTO usage_events (id, session_id, timestamp, model, estimated_cost_usd, source) VALUES (?, 's', ?, ?, 0, ?)`)
      .run(id, iso(at), model, source);

  test('unpriced: Claude Code models in the last 30 days with no rate of their own, most calls first', () => {
    const d = db();
    const now = T0;
    event(d, 'a', 'claude-opus-4-5', now - HOUR);             // has a rate
    event(d, 'b', 'claude-opus-9-9', now - HOUR);             // priced by family
    event(d, 'c', 'claude-opus-9-9[1m]', now - 2 * HOUR);     // same model, long context
    event(d, 'd', 'claude-mystery-1', now - HOUR);            // no family: priced as Sonnet
    event(d, 'e', 'gpt-5', now - HOUR);                       // not Claude: not ours to price
    event(d, 'f', 'claude-opus-9-9', now - HOUR, 'cursor');   // Cursor reports its own cost
    event(d, 'g', 'claude-sonnet-9-1', now - 31 * 24 * HOUR); // over 30 days ago
    assert.deepEqual(unpricedModels(d, now), [
      { model: 'claude-opus-9-9', calls: 2, pricedAs: 'Claude Opus 5.5' },
      { model: 'claude-mystery-1', calls: 1, pricedAs: 'Claude Sonnet 5.5' },
    ]);
  });

  test('a rate set by hand prices the model, so it is not unpriced', () => {
    const d = db();
    event(d, 'b', 'claude-opus-9-9', T0 - HOUR);
    d.prepare(
      `INSERT INTO model_rates (model, label, prompt_over, effective_from, source, input, output, cache_write_5m, cache_write_1h, cache_read)
       VALUES ('claude-opus-9-9', 'Claude Opus 9.9', 0, '2026-01-01', 'manual', 5, 25, 6.25, 10, 0.5)`
    ).run();
    assert.deepEqual(unpricedModels(d, T0), []);
  });

  test('gathers the run records with the prices', () => {
    const d = db();
    recordPrLookup(d, { at: iso(T0), token: true });
    recordGithubHealth(d, { failure: null, tokenSeenAt: iso(T0) });
    recordNotionSync(d, { at: iso(T0), pushed: 2, failure: null });
    assert.deepEqual(ledgerReadings(d, T0), {
      prLookup: { at: iso(T0), token: true },
      github: { failure: null, tokenSeenAt: iso(T0) },
      notion: { at: iso(T0), pushed: 2, failure: null },
      unpriced: [],
      upgrade: { running: packageVersion(), backup: null, smoke: null },
    });
  });
});

describe('tokentrail doctor: trail health', () => {
  const NOW = T0 + 7 * MIN;

  test('a fresh, healthy status: one line, and the check passes', () => {
    const c = trailCheck({ path: '/s/status.json', status: status(), ledger: null }, NOW);
    assert.equal(c.status, 'ok');
    assert.deepEqual(c.lines, [
      '  ✓ Up to date. Transcripts read at 09:05; commits and PRs matched at 09:05.',
    ]);
    assert.match(renderDoctor({ version: '0.25.0', brew: { kind: 'not-brew' }, trail: c }), /Trail health \(as of 09:06\)\n  ✓ Up to date/);
  });

  test('issues each get a line and their fix; a stall fails the check and the exit code', () => {
    const h = trailHealth(readings({ ingestFailures: 2 }), T0 + 6 * MIN, {
      prLookup: null, github: null, notion: null,
      unpriced: [{ model: 'claude-opus-9-9', calls: 12, pricedAs: 'Claude Opus 5.5' }],
    });
    const c = trailCheck({ path: '/s/status.json', status: status(h), ledger: null }, NOW);
    assert.equal(c.status, 'fail');
    assert.match(c.lines[0]!, /^  ✗ Capture stalled\. Reading transcripts has failed 2 times in a row/);
    assert.ok(!c.lines[0]!.includes('Also:'), 'each issue has its own line');
    assert.match(c.lines.join('\n'), /  ! No rate for 1 model\. claude-opus-9-9 has no rate/);
    assert.match(c.lines.join('\n'), /    Fix: Run `tokentrail pricing refresh`/);
    assert.equal(doctorExitCode({ kind: 'not-brew' }, c), 1);
    const warn = trailCheck({ path: '/s/status.json', status: unpriced(), ledger: null }, NOW);
    assert.equal(warn.status, 'warn');
    assert.equal(doctorExitCode({ kind: 'not-brew' }, warn), 0, 'a warning is not a failure');
  });

  test('a stale file says the daemon stopped writing, and falls back to what the ledger holds', () => {
    const old = status(undefined, T0 - HOUR);
    const c = trailCheck({ path: '/s/status.json', status: old, ledger: [] }, NOW);
    assert.equal(c.status, 'warn');
    assert.match(c.lines[0]!, /^  \? The daemon last wrote its status at 08:00; it may have stopped\./);
    assert.match(c.lines.join('\n'), /From the ledger: nothing failing\./);
    const withIssue = trailCheck({
      path: '/s/status.json', status: null,
      ledger: trailHealth(readings({ liveIngest: false }), NOW, {
        prLookup: null, github: null, unpriced: [],
        notion: { at: iso(T0), pushed: 0, failure: { at: iso(T0), kind: 'auth', status: 401, message: 'API token is invalid.', calls: 1, stopped: true } },
      }).issues!,
    }, NOW);
    assert.equal(withIssue.status, 'warn');
    assert.match(withIssue.lines[0]!, /^  - No status file yet at \/s\/status\.json: the daemon writes it once it runs/);
    assert.match(withIssue.lines.join('\n'), /From the ledger:\n  ! Notion sync failing\./);
  });

  test('no file and nothing in the ledger: skipped, not failed', () => {
    const c = trailCheck({ path: '/s/status.json', status: null, ledger: [] }, NOW);
    assert.equal(c.status, 'skip');
    assert.equal(doctorExitCode({ kind: 'not-brew' }, c), 0);
  });

  test("on this Mac: a stale file's stall is not trusted, and the ledger is asked instead", () => {
    const now = Date.now();
    const dir = tmp();
    const d = new Database(':memory:');
    runMigrations(d);
    recordGithubHealth(d, {
      failure: { at: iso(now - 10 * MIN), kind: 'auth', status: 401, message: 'Bad credentials', calls: 1, stopped: true },
      tokenSeenAt: iso(now - 10 * MIN),
    });
    _setSettingsDirForTest(dir);
    _setDbForTest(d);
    try {
      const old = buildStatus(trailHealth(readings({ ingestFailures: 3 }), now - HOUR), { now: now - HOUR, pid: 4242, version: '0.25.0' });
      writeStatus(statusPath(dir), old);
      const c = checkTrail(now);
      assert.equal(c.result.stale, true);
      assert.equal(c.status, 'warn', "an hour-old stall says the daemon stopped, not that capture is failing now");
      assert.match(c.lines.join('\n'), /From the ledger:\n  ! GitHub refused the token\./);

      const current = readings({ startedAt: now - HOUR, lastIngestOkAt: now - MIN, lastEnrichOkAt: now - MIN });
      writeStatus(statusPath(dir), status(trailHealth(current, now), now));
      const fresh = checkTrail(now);
      assert.equal(fresh.status, 'ok', "a fresh file is the daemon's word; the ledger isn't read again");
      assert.ok(!fresh.lines.join('\n').includes('From the ledger'));
    } finally {
      _setDbForTest(null);
      _setSettingsDirForTest(null);
      d.close();
    }
  });
});

describe("the daemon's trail health", () => {
  test('reads the ledger at most once a minute, however often pages ask', () => {
    const d = new Database(':memory:');
    runMigrations(d);
    _setDbForTest(d);
    try {
      const t = Date.now();
      const failing = (h: ReturnType<typeof currentHealth>) => (h.issues ?? []).some((i) => i.id === 'github-failing');
      assert.equal(failing(currentHealth(t)), false);
      recordGithubHealth(d, {
        failure: { at: iso(t), kind: 'auth', status: 401, message: 'Bad credentials', calls: 1, stopped: true },
        tokenSeenAt: iso(t),
      });
      assert.equal(failing(currentHealth(t + LEDGER_READ_EVERY_MS - 1)), false, 'within the minute: the last reading');
      assert.equal(failing(currentHealth(t + LEDGER_READ_EVERY_MS)), true, 'then read again');
    } finally {
      _setDbForTest(null);
      d.close();
    }
  });
});

describe('statusline: trail health', () => {
  const NOW = T0 + 7 * MIN;
  const input = (model = 'claude-opus-9-9[1m]') => parseStatuslineInput({ session_id: 's', model: { id: model } });
  const data = (over: Partial<StatuslineData> = {}): StatuslineData => ({
    schema: 'tokentrail.statusline.v1', estimated: true, todayUsd: 4.2,
    session: { usd: 1.25, agentUsd: 0, agentRuns: 0 }, feature: null, fiveHour: null, week: null,
    cacheLapseUsd: null, alert: null, lastEventAt: null, ...over,
  });
  const fmt = (s: TrailStatus | null, o: { model?: string; d?: StatuslineData | null; columns?: number; color?: boolean } = {}) =>
    formatStatusline(input(o.model), o.d === undefined ? data() : o.d, { now: NOW, columns: o.columns ?? 200, color: o.color ?? false, status: s });

  test('a stalled capture shows first, since the figures beside it are stale', () => {
    assert.equal(fmt(stalled()), 'capture stalled · session ~$1.25 · today ~$4.20');
    assert.match(fmt(stalled(), { color: true }), /^\x1b\[31mcapture stalled\x1b\[0m/);
    assert.equal(fmt(stalled(), { columns: 40 }), 'capture stalled · session ~$1.25', 'kept when room runs short');
    assert.equal(fmt(stalled(), { columns: 20 }), 'capture stalled', 'the last to go');
  });

  test('a stale or missing file shows nothing: it describes a daemon that may be gone', () => {
    const old = { ...stalled(), writtenAt: iso(NOW - STATUS_STALE_MS - MIN) };
    assert.equal(fmt(old), 'session ~$1.25 · today ~$4.20');
    assert.equal(fmt(null), 'session ~$1.25 · today ~$4.20');
  });

  test("the session's own model with no rate says which rate its cost borrows", () => {
    assert.equal(fmt(unpriced()), 'session ~$1.25 · priced as Claude Opus 5.5 · today ~$4.20');
    assert.equal(fmt(unpriced(), { model: 'claude-opus-5-5' }), 'session ~$1.25 · today ~$4.20', 'another model: nothing');
    assert.equal(fmt(unpriced(), { d: null }), '—', "no daemon figure: Claude Code's own cost is not ours to qualify");
    assert.equal(fmt(unpriced(), { columns: 36 }), 'session ~$1.25 · today ~$4.20', 'the first to go when room runs short');
  });

  test('warnings that do not touch these figures stay off the line', () => {
    const notion = buildStatus(trailHealth(readings(), T0 + 6 * MIN, {
      prLookup: null, github: null, unpriced: [],
      notion: { at: iso(T0), pushed: 0, failure: { at: iso(T0), kind: 'auth', status: 401, message: 'x', calls: 1, stopped: true } },
    }), { now: T0 + 6 * MIN, pid: 1, version: null });
    assert.equal(fmt(notion), 'session ~$1.25 · today ~$4.20');
  });

  test('the command reads the file through its deps, and a reader that throws costs nothing', async () => {
    const deps = (readStatus: () => TrailStatus | null): StatuslineDeps => ({
      fetchImpl: (async (url: string) => new Response(JSON.stringify(url.endsWith('/api/whoami') ? { app: 'tokentrail', uid: 501 } : data()))) as typeof fetch,
      baseUrl: 'http://127.0.0.1:4920', token: 't', uid: 501, now: () => NOW, columns: 200, color: false,
      runChain: async () => '', readStatus,
    });
    const stdin = JSON.stringify({ session_id: 's', model: { id: 'claude-opus-5-5' } });
    assert.equal(await renderStatusline(stdin, {}, deps(() => stalled())), 'capture stalled · session ~$1.25 · today ~$4.20');
    assert.equal(await renderStatusline(stdin, {}, deps(() => { throw new Error('EACCES'); })), 'session ~$1.25 · today ~$4.20');
  });
});

describe('the header dot', () => {
  test('every state but up to date has its own colour rule, from the tokens', () => {
    const css = readFileSync(new URL('../src/dashboard/static/dashboard.css', import.meta.url), 'utf8');
    const states: TrailHealthState[] = ['behind', 'stalled', 'demo', 'enrich-failing', 'sync-failing', 'unpriced'];
    for (const s of states) {
      const rule = new RegExp(`\\.trail-health\\[data-state="${s}"\\][^{]*\\.health-dot[^{]*\\{([^}]*)\\}`);
      const m = rule.exec(css);
      assert.ok(m, `no dot rule for ${s}`);
      assert.match(m![1]!, /var\(--color-[a-z-]+\)/, `${s} uses a token`);
      assert.doesNotMatch(m![1]!, /#[0-9a-f]{3,8}\b/i, `${s} has no literal colour`);
    }
  });
});
