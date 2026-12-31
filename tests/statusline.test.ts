import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import {
  cacheLeft,
  clip,
  columnsOf,
  daemonBody,
  formatStatusline,
  paceAt,
  paceDelta,
  parseStatuslineInput,
  usd,
  type StatuslineData,
} from '../src/lib/statusline.js';
import { countdownText } from '../src/dashboard/render/running.js';
import { buildStatusline, cacheLapseUsd } from '../src/dashboard/data/statusline.js';
import {
  askDaemon,
  renderStatusline,
  runChained,
  shellQuote,
  statuslineConfigHelp,
  statuslineSettings,
  type StatuslineDeps,
} from '../src/commands/statusline.js';
import { ClaudeLimitsMonitor, acceptObserved, type ClaudeCredentials, type LimitWindow } from '../src/services/claude-limits.js';
import { latestExtras, readingsSince, recordLimitReadings, recordWindowReadings } from '../src/services/limit-readings.js';
import { buildServer } from '../src/dashboard/server.js';
import { closeDb, getDb } from '../src/db/db.js';

const NOW = Date.parse('2026-12-09T12:00:00Z');
const sec = (ms: number) => Math.round(ms / 1000);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

// What Claude Code passes a statusline command (fields from its docs; values made up).
function stdin(over: Record<string, unknown> = {}) {
  return {
    session_id: 'sess-1',
    session_name: 'a private title',
    transcript_path: '/somewhere/sess-1.jsonl',
    cwd: '/work/repo',
    model: { id: 'claude-opus-5-5', display_name: 'Opus' },
    cost: { total_cost_usd: 1.5 },
    rate_limits: {
      five_hour: { used_percentage: 23.5, resets_at: sec(NOW + 2 * HOUR) },
      seven_day: { used_percentage: 41.2, resets_at: sec(NOW + 3 * DAY) },
    },
    prompt_cache: {
      warm: true, caching_observed: true, ttl: '1h', expires_at: sec(NOW + 25 * 60_000),
      recache_tokens_if_cold: 45_000, hit_ratio: 0.9,
    },
    ...over,
  };
}

function data(over: Partial<StatuslineData> = {}): StatuslineData {
  return {
    schema: 'tokentrail.statusline.v1',
    estimated: true,
    todayUsd: 42.1,
    session: { usd: 3.2, agentUsd: 1.1, agentRuns: 2 },
    feature: { key: 'trail-maps', name: 'Trail maps' },
    fiveHour: { pct: 23.5, resetsAt: new Date(NOW + 2 * HOUR).toISOString() },
    week: { pct: 41.2, resetsAt: new Date(NOW + 3 * DAY).toISOString(), projectedPct: 80 },
    cacheLapseUsd: 0.85,
    alert: null,
    lastEventAt: null,
    ...over,
  };
}

const plain = { now: NOW, columns: 200, color: false };

describe('parseStatuslineInput', () => {
  test('reads the documented fields; resets_at is Unix seconds', () => {
    const i = parseStatuslineInput(stdin());
    assert.equal(i.sessionId, 'sess-1');
    assert.equal(i.cwd, '/work/repo');
    assert.equal(i.model, 'claude-opus-5-5');
    assert.equal(i.costUsd, 1.5);
    assert.deepEqual(i.rateLimits, {
      session: { pct: 23.5, resetsAt: new Date(NOW + 2 * HOUR).toISOString() },
      weekly: { pct: 41.2, resetsAt: new Date(NOW + 3 * DAY).toISOString() },
    });
    assert.deepEqual(i.cache, {
      warm: true, observed: true, ttl: '1h', expiresAt: new Date(NOW + 25 * 60_000).toISOString(), recacheTokens: 45_000,
    });
  });

  test('every window may be absent; junk reads as nothing', () => {
    const ultra = parseStatuslineInput(stdin({ rate_limits: { seven_day: { used_percentage: 5, resets_at: sec(NOW + DAY) } } }));
    assert.equal(ultra.rateLimits?.session, null);
    assert.equal(ultra.rateLimits?.weekly?.pct, 5);
    const none = parseStatuslineInput(stdin({ rate_limits: undefined, prompt_cache: undefined, cost: 'x' }));
    assert.equal(none.rateLimits, null);
    assert.equal(none.cache, null);
    assert.equal(none.costUsd, null);
    for (const junk of [null, 'text', 42, [], { rate_limits: { five_hour: { used_percentage: 'lots' } } }]) {
      const j = parseStatuslineInput(junk);
      assert.equal(j.sessionId, null);
      assert.equal(j.rateLimits, null);
    }
  });

  test('the daemon gets only what it needs: no transcript path, no session title', () => {
    const body = daemonBody(stdin());
    assert.equal('transcript_path' in body, false);
    assert.equal('session_name' in body, false);
    assert.equal(JSON.stringify(body).includes('a private title'), false);
    // …and reads it with the same parser.
    assert.deepEqual(parseStatuslineInput(body).rateLimits, parseStatuslineInput(stdin()).rateLimits);
    assert.equal(parseStatuslineInput(body).cache?.recacheTokens, 45_000);
  });
});

describe('formatStatusline', () => {
  test('one line from the daemon and stdin, every figure marked estimated', () => {
    const line = formatStatusline(parseStatuslineInput(stdin()), data(), plain);
    assert.equal(
      line,
      'Trail maps · session ~$3.20 (agents ~$1.10) · today ~$42.10 · 5h 24% · wk 41% · pace 57% · cache 25m (rebuild ~$0.85)',
    );
  });

  test('pace: points ahead of or under an even spread over the week', () => {
    const reset = new Date(NOW + 3.5 * DAY).toISOString(); // half the week gone
    assert.equal(paceDelta({ pct: 60, resetsAt: reset }, NOW), 10);
    assert.equal(paceDelta({ pct: 40, resetsAt: reset }, NOW), -10);
    assert.equal(paceDelta({ pct: 40, resetsAt: null }, NOW), null);
  });

  test('without the daemon, stdin alone still gives the session, limits and cache', () => {
    const line = formatStatusline(parseStatuslineInput(stdin()), null, plain);
    assert.equal(line, 'session ~$1.50 · 5h 24% · wk 41% · pace 57% · cache 25m');
  });

  test('nothing to show prints a dash', () => {
    assert.equal(formatStatusline(parseStatuslineInput(null), null, plain), '—');
  });

  test('narrow terminals shorten first, then drop the feature, cache, today and session; limits and alerts stay', () => {
    const input = parseStatuslineInput(stdin());
    const d = data({ alert: { kind: 'run_out', title: 'Weekly limit runs out Thu 14:00' } });
    let prev = Infinity;
    for (const columns of [200, 120, 90, 70, 50]) {
      const line = formatStatusline(input, d, { ...plain, columns });
      assert.ok(columnsOf(line) <= columns - 6, `${columns}: ${line}`);
      assert.ok(columnsOf(line) <= prev);
      assert.match(line, /^⚠ Weekly limit/);
      assert.match(line, /wk 41%/);
      prev = columnsOf(line);
    }
    for (const columns of [30, 10]) assert.ok(columnsOf(formatStatusline(input, d, { ...plain, columns })) <= Math.max(20, columns - 6));
    const tight = formatStatusline(input, d, { ...plain, columns: 50 });
    assert.equal(tight.includes('Trail maps'), false);
    assert.equal(tight.includes('cache'), false);
  });

  test('columns are counted as a terminal draws them: wide scripts and emoji two, accents none', () => {
    assert.equal(columnsOf('Trail maps'), 10);
    assert.equal(columnsOf('路线图'), 6); // CJK ideographs
    assert.equal(columnsOf('トレイル'), 8); // Katakana
    assert.equal(columnsOf('지도'), 4); // Hangul
    assert.equal(columnsOf('ＡＢ'), 4); // fullwidth Latin
    assert.equal(columnsOf('🗺️'), 2); // a map with the emoji selector
    assert.equal(columnsOf('👩‍💻'), 2); // a ZWJ sequence draws as one
    assert.equal(columnsOf('🇯🇵'), 2); // a flag is two regional letters
    assert.equal(columnsOf('Café'), 4); // e and a combining acute
    assert.equal(columnsOf('\x1b[31mwk 41%\x1b[0m'), 6); // colour codes take none
    assert.equal(columnsOf('⚠ x'), 4);
  });

  test('a cut name keeps whole characters and fits its width, at every width', () => {
    const seg = (s: string) => [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(s)].map((x) => x.segment);
    for (const name of ['👩‍💻👨‍👩‍👧🏳️‍🌈 teams', '🇯🇵🇬🇧🇺🇸🇩🇪', 'résumé café', '路线图トレイル지도']) {
      const whole = seg(name);
      for (let max = 2; max <= 24; max++) {
        const cut = clip(name, max);
        assert.ok(columnsOf(cut) <= max, `${max}: "${cut}" is ${columnsOf(cut)} wide`);
        const kept = seg(cut);
        if (kept.at(-1) === '…') kept.pop();
        assert.deepEqual(kept, whole.slice(0, kept.length), `${max}: "${cut}" ends inside a character of "${name}"`);
      }
    }
  });

  test('a branch or feature named in a wide script or with emoji still leaves the spare columns', () => {
    const input = parseStatuslineInput(stdin());
    const names = ['路线图与トレイルの地図を全部まとめる機能', 'trail 🗺️ maps 👩‍💻 for 🇯🇵 teams 🚀🚀🚀🚀', 'Café crème résumé déjà vu'];
    for (const name of names) {
      const d = data({ feature: { key: 'f', name }, alert: { kind: 'run_out', title: `${name} runs out` } });
      for (let columns = 200; columns >= 10; columns -= 3) {
        const line = formatStatusline(input, d, { ...plain, columns });
        assert.ok(columnsOf(line) <= Math.max(20, columns - 6), `${columns}: ${line} (${columnsOf(line)})`);
      }
    }
  });

  test('a lapsed cache says so, as Running now does, with the rebuild price', () => {
    const cold = parseStatuslineInput(stdin({ prompt_cache: { warm: false, caching_observed: true, ttl: '5m', expires_at: null, recache_tokens_if_cold: 1000 } }));
    assert.match(formatStatusline(cold, data(), plain), /cache lapsed \(rebuild ~\$0\.85\)/);
    // Warm by the flag, but past its time: lapsed too.
    const late = parseStatuslineInput(stdin({ prompt_cache: { warm: true, caching_observed: true, ttl: '5m', expires_at: sec(NOW - 1000), recache_tokens_if_cold: 1000 } }));
    assert.match(formatStatusline(late, null, plain), /cache lapsed$/);
  });

  test('a cache counts down as a clock in its last five minutes, as Running now does', () => {
    const left = (ms: number) => formatStatusline(
      parseStatuslineInput(stdin({ prompt_cache: { warm: true, caching_observed: true, ttl: '5m', expires_at: (NOW + ms) / 1000 } })), null, plain,
    ).split(' · ').at(-1);
    assert.equal(left(192_000), 'cache 3:12');
    assert.equal(left(52_000), 'cache 0:52');
    assert.equal(left(400), 'cache 0:01', 'rounded up: a warm cache never reads 0:00');
    assert.equal(left(299_000), 'cache 4:59');
    assert.equal(left(300_000), 'cache 5m');
    assert.equal(left(22 * 60_000 - 30_000), 'cache 22m');
    assert.equal(cacheLeft(192_000), countdownText(192_000), 'the same clock as Running now');
  });

  test('the week: used and where an even pace would be now; narrow lines keep the used figure', () => {
    const input = parseStatuslineInput(stdin());
    assert.match(formatStatusline(input, null, plain), /5h 24% · wk 41% · pace 57%/);
    const reset = new Date(NOW + 3.5 * DAY).toISOString();
    assert.equal(paceAt({ pct: 60, resetsAt: reset }, NOW), 50);
    assert.equal(paceAt({ pct: 60, resetsAt: null }, NOW), null);
    // No reset time, no pace: the used figure alone.
    const noReset = data({ week: { pct: 41, resetsAt: null, projectedPct: null }, fiveHour: null });
    assert.match(formatStatusline(input, noReset, plain), /wk 41%(?! · pace)/);
    // Tight: the pace goes first, then the 5-hour window; the week stays.
    const at = (columns: number) => formatStatusline(input, null, { ...plain, columns });
    assert.equal(at(70), 'session ~$1.50 · 5h 24% · wk 41% · pace 57% · cache 25m');
    assert.equal(at(60), 'session ~$1.50 · 5h 24% · wk 41% · cache 25m');
    assert.equal(at(40), 'session ~$1.50 · wk 41%');
  });

  test('colors only the limits and alerts, and only when asked', () => {
    const hot = data({ week: { pct: 97, resetsAt: new Date(NOW + DAY).toISOString(), projectedPct: 120 } });
    const colored = formatStatusline(parseStatuslineInput(stdin()), hot, { ...plain, color: true });
    assert.match(colored, /\x1b\[31m5h 24% · wk 97%/);
    assert.equal(formatStatusline(parseStatuslineInput(stdin()), hot, plain).includes('\x1b'), false);
  });

  test('money formatting', () => {
    assert.equal(usd(0.004), '~$0.00');
    assert.equal(usd(12.345), '~$12.35');
    assert.equal(usd(1234.5), '~$1,235');
  });
});

describe('buildStatusline', () => {
  function seed() {
    const db = new Database(':memory:');
    runMigrations(db);
    const ev = db.prepare(
      `INSERT INTO usage_events (id, session_id, timestamp, repo, branch, model, estimated_cost_usd, agent_id)
       VALUES (?, ?, ?, 'octo/trail', ?, 'claude-opus-5-5', ?, ?)`
    );
    ev.run('e1', 'sess-1', '2026-12-09T10:00:00Z', 'feat/maps', 2.0, null);
    ev.run('e2', 'sess-1', '2026-12-09T10:05:00Z', 'feat/maps', 0.7, 'agent-a');
    ev.run('e3', 'sess-1', '2026-12-09T10:06:00Z', 'feat/maps', 0.5, 'agent-b');
    ev.run('e4', 'sess-2', '2026-12-09T09:00:00Z', 'main', 9.0, null);
    db.prepare(
      `INSERT INTO work_units (id, repo, branch, feature_key, feature_name, first_seen_at, last_seen_at, status)
       VALUES ('w1', 'octo/trail', 'feat/maps', 'trail-maps', 'Trail maps', '2026-12-09T10:00:00Z', '2026-12-09T10:06:00Z', 'active')`
    ).run();
    return db;
  }
  const opts = { now: NOW, limits: null, hidden: [], baseUrl: 'http://127.0.0.1:4920' };

  test("the session's cost includes its subagents, and its feature follows the rollup's precedence", () => {
    const db = seed();
    const d = buildStatusline(db, parseStatuslineInput(stdin()), opts);
    assert.equal(d.schema, 'tokentrail.statusline.v1');
    assert.equal(d.estimated, true);
    assert.ok(Math.abs(d.session!.usd - 3.2) < 1e-9);
    assert.ok(Math.abs(d.session!.agentUsd - 1.2) < 1e-9);
    assert.equal(d.session!.agentRuns, 2);
    assert.deepEqual(d.feature, { key: 'trail-maps', name: 'Trail maps' });
    assert.equal(d.lastEventAt, '2026-12-09T10:06:00Z');

    db.prepare(`INSERT INTO sessions (session_id, project_dir, first_seen_at, last_seen_at, feature_override, feature_override_name)
                VALUES ('sess-1', '/work/repo', 'x', 'x', 'renamed', 'Renamed work')`).run();
    assert.deepEqual(buildStatusline(db, parseStatuslineInput(stdin()), opts).feature, { key: 'renamed', name: 'Renamed work' });
  });

  test('an unknown session has no ledger figures yet; limits fall back to what Claude Code sent', () => {
    const db = seed();
    const d = buildStatusline(db, parseStatuslineInput(stdin({ session_id: 'not-ingested' })), opts);
    assert.equal(d.session, null);
    assert.equal(d.feature, null);
    assert.equal(d.week?.pct, 41.2);
    assert.equal(d.week?.projectedPct, null);
    assert.equal(d.fiveHour?.pct, 23.5);
  });

  test("the daemon's limits win, with the forecast and the first alert", () => {
    const db = seed();
    const w = (pct: number): LimitWindow => ({ label: 'Weekly', pct, resetsAt: new Date(NOW + DAY).toISOString(), severity: null });
    const limits = {
      plan: 'Ultra', session: null, weekly: w(70), models: [], credits: null, breakdown: null,
      fetchedAt: new Date(NOW).toISOString(), stale: false, note: null,
      forecast: {
        windowStart: '', resetsAt: '', pct: 70, week: { pctPerDay: 10, projectedPct: 80, runsOutAt: null },
        recent: { pctPerDay: 40, projectedPct: 110, runsOutAt: 'x' }, windowCostUsd: null, usdPerPct: null, claudeCodePct: null,
      },
      alerts: [{ id: 'a', kind: 'run_out' as const, window: 'weekly', title: 'Weekly limit runs out Thu 14:00', body: '', at: null }],
    };
    const d = buildStatusline(db, parseStatuslineInput(stdin()), { ...opts, limits });
    assert.deepEqual(d.week, { pct: 70, resetsAt: w(70).resetsAt, projectedPct: 110 });
    assert.equal(d.fiveHour, null, 'no 5-hour window on this plan');
    assert.deepEqual(d.alert, { kind: 'run_out', title: 'Weekly limit runs out Thu 14:00' });
  });

  test('letting the cache go cold costs the write price over the read price; 1-hour writes cost more', () => {
    const i = parseStatuslineInput(stdin());
    const hour = cacheLapseUsd(i)!;
    const five = cacheLapseUsd({ ...i, cache: { ...i.cache!, ttl: '5m' } })!;
    assert.ok(hour > five && five > 0);
    assert.equal(cacheLapseUsd({ ...i, cache: null }), null);
    assert.equal(cacheLapseUsd({ ...i, model: null }), null);
  });
});

describe('statusline limit readings', () => {
  const held = (pct: number, resetsAt: number): LimitWindow => ({ label: 'Weekly', pct, resetsAt: new Date(resetsAt).toISOString(), severity: null });
  const seen = (pct: number, resetsAt: number) => ({ pct, resetsAt: new Date(resetsAt).toISOString() });

  test('an idle session repeats old numbers: lower than held, or from a reset window, is ignored', () => {
    const r = NOW + 3 * DAY;
    assert.equal(acceptObserved(held(40, r), seen(41, r + 60_000), NOW), true);
    assert.equal(acceptObserved(held(40, r), seen(40, r), NOW), true);
    assert.equal(acceptObserved(held(40, r), seen(35, r), NOW), false, 'lower in the same window');
    assert.equal(acceptObserved(held(90, r), seen(2, r + 7 * DAY), NOW), true, 'a new window');
    assert.equal(acceptObserved(held(5, r), seen(80, r - 7 * DAY), NOW), false, 'an older window');
    assert.equal(acceptObserved(null, seen(10, NOW - 1000), NOW), false, 'already reset');
    assert.equal(acceptObserved(null, seen(10, r), NOW), true);
    assert.equal(acceptObserved(held(10, r), null, NOW), false);
  });

  const USAGE = {
    limits: [
      { kind: 'session', percent: 12, resets_at: new Date(NOW + 2 * HOUR).toISOString() },
      { kind: 'weekly_all', percent: 30, resets_at: new Date(NOW + 3 * DAY).toISOString() },
      { kind: 'weekly_scoped', percent: 4, resets_at: new Date(NOW + 3 * DAY).toISOString(), scope: { model: { display_name: 'Fable' } } },
    ],
  };
  const CREDS: ClaudeCredentials = { accessToken: 'tok', expiresAt: NOW + 10 * HOUR, plan: 'Ultra' };

  function harness() {
    let now = NOW;
    let calls = 0;
    const stored: Array<{ at: string; weekly: number | null }> = [];
    const monitor = new ClaudeLimitsMonitor({
      readCredentials: async () => CREDS,
      fetchImpl: (async () => { calls++; return new Response(JSON.stringify(USAGE)); }) as typeof fetch,
      now: () => now,
      log: () => {},
      onWindows: (w, at) => stored.push({ at, weekly: w.weekly?.pct ?? null }),
    });
    return { monitor, stored, calls: () => calls, advance: (ms: number) => { now += ms; }, now: () => now };
  }

  test('statusline windows replace the 5-hour and weekly numbers and keep the model caps', async () => {
    const h = harness();
    await h.monitor.tick();
    h.advance(60_000);
    h.monitor.observe({ session: seen(15, NOW + 2 * HOUR), weekly: seen(31, NOW + 3 * DAY) });
    const s = (await h.monitor.snapshot())!;
    assert.equal(s.session?.pct, 15);
    assert.equal(s.weekly?.pct, 31);
    assert.equal(s.models[0]?.label, 'Fable');
    assert.equal(s.plan, 'Ultra');
    assert.equal(s.fetchedAt, new Date(h.now()).toISOString());
    assert.deepEqual(h.stored.map((x) => x.weekly), [31]);

    h.monitor.observe({ session: seen(10, NOW + 2 * HOUR), weekly: seen(25, NOW + 3 * DAY) });
    assert.equal((await h.monitor.snapshot())!.weekly?.pct, 31, 'an idle session’s older numbers are ignored');
  });

  test('an unchanged reading is stored at most every five minutes', () => {
    const h = harness();
    const w = { session: null, weekly: seen(31, NOW + 3 * DAY) };
    h.monitor.observe(w);
    h.advance(60_000);
    h.monitor.observe(w);
    assert.equal(h.stored.length, 1);
    h.advance(5 * 60_000);
    h.monitor.observe(w);
    assert.equal(h.stored.length, 2);
  });

  test('while the statusline feeds it, the usage endpoint is asked every 15 minutes instead of 3', async () => {
    const h = harness();
    await h.monitor.tick();
    assert.equal(h.calls(), 1);
    for (let m = 1; m <= 14; m++) {
      h.advance(60_000);
      h.monitor.observe({ session: null, weekly: seen(30 + m / 10, NOW + 3 * DAY) });
      await h.monitor.tick();
    }
    assert.equal(h.calls(), 1);
    h.advance(60_000);
    await h.monitor.tick();
    assert.equal(h.calls(), 2);
    // Without the feed, back to every 3 minutes.
    h.advance(11 * 60_000);
    await h.monitor.tick();
    assert.equal(h.calls(), 3);
    h.advance(3 * 60_000);
    await h.monitor.tick();
    assert.equal(h.calls(), 4);
  });

  test('stored statusline readings feed the forecast but leave the plan and credits alone', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    const reset = new Date(NOW + 3 * DAY).toISOString();
    recordLimitReadings(db, {
      plan: 'Ultra', session: null, weekly: { label: 'Weekly', pct: 30, resetsAt: reset, severity: null }, models: [],
      credits: { enabled: true, usedUsd: 5, limitUsd: 50, pct: 10, currency: 'USD', disabledReason: null },
      breakdown: [{ key: 'claude_code', label: 'Claude Code', pct: 80 }],
      fetchedAt: new Date(NOW).toISOString(), stale: false, note: null,
    });
    recordWindowReadings(db, { session: { pct: 12, resetsAt: new Date(NOW + HOUR).toISOString() }, weekly: { pct: 33, resetsAt: reset } }, new Date(NOW + 60_000).toISOString());
    // Arrives late, older than the latest: not written behind it.
    recordWindowReadings(db, { session: null, weekly: { pct: 31, resetsAt: reset } }, new Date(NOW + 30_000).toISOString());
    assert.deepEqual(readingsSince(db, 'weekly', new Date(NOW - DAY).toISOString()).map((r) => r.pct), [30, 33]);
    assert.equal(readingsSince(db, 'session', new Date(NOW - DAY).toISOString())[0]?.pct, 12);
    assert.equal(latestExtras(db)?.credits?.usedUsd, 5);
    const week = db.prepare(`SELECT pct, claude_code_share AS share FROM limit_weeks`).get() as { pct: number; share: number };
    assert.deepEqual(week, { pct: 33, share: 80 });
  });
});

describe('POST /api/statusline', () => {
  test('needs the daemon token, feeds the limits, and answers with the line data', async () => {
    const originalPath = process.env.TRACKER_DB_PATH;
    const originalConfig = process.env.CLAUDE_CONFIG_DIR;
    const tmp = mkdtempSync(join(tmpdir(), 'tokentrail-statusline-'));
    process.env.TRACKER_DB_PATH = join(tmp, 'test.db');
    process.env.CLAUDE_CONFIG_DIR = tmp; // no transcripts for the background freshen to find
    const originalCodex = process.env.CODEX_HOME;
    process.env.CODEX_HOME = tmp;
    const observed: unknown[] = [];
    const app = buildServer({
      defaultDays: 30, authToken: 'secret', port: 4999,
      observeLimits: (w) => observed.push(w),
    });
    try {
      getDb().prepare(
        `INSERT INTO usage_events (id, session_id, timestamp, model, estimated_cost_usd) VALUES ('e1', 'sess-1', ?, 'claude-opus-5-5', 2.5)`
      ).run(new Date().toISOString());
      const denied = await app.inject({ method: 'POST', url: '/api/statusline', payload: daemonBody(stdin()) });
      assert.equal(denied.statusCode, 403);
      assert.equal(observed.length, 0);

      const res = await app.inject({
        method: 'POST', url: '/api/statusline', payload: daemonBody(stdin()),
        headers: { 'x-tokentrail-token': 'secret' },
      });
      assert.equal(res.statusCode, 200);
      const body = res.json() as StatuslineData;
      assert.equal(body.schema, 'tokentrail.statusline.v1');
      assert.equal(body.session?.usd, 2.5);
      assert.equal(body.week?.pct, 41.2);
      assert.equal(observed.length, 1);
    } finally {
      await app.close();
      closeDb();
      if (originalPath === undefined) delete process.env.TRACKER_DB_PATH;
      else process.env.TRACKER_DB_PATH = originalPath;
      if (originalCodex === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = originalCodex;
      if (originalConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = originalConfig;
    }
  });
});

describe('tokentrail statusline', () => {
  function deps(over: Partial<StatuslineDeps> & { whoami?: unknown; answer?: unknown } = {}) {
    const posted: Array<{ url: string; token: string | null; body: unknown }> = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      if (url.endsWith('/api/whoami')) return new Response(JSON.stringify(over.whoami ?? { app: 'tokentrail', uid: 501 }));
      posted.push({ url, token: new Headers(init?.headers).get('x-tokentrail-token'), body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify(over.answer ?? data()));
    }) as typeof fetch;
    const d: StatuslineDeps = {
      fetchImpl, baseUrl: 'http://127.0.0.1:4920', token: 'secret', uid: 501, now: () => NOW,
      columns: 200, color: false, runChain: async () => '', ...over,
    };
    return { d, posted };
  }

  test("posts to this user's daemon with the token and prints its line", async () => {
    const { d, posted } = deps();
    const out = await renderStatusline(JSON.stringify(stdin()), {}, d);
    assert.match(out, /^Trail maps · session ~\$3\.20/);
    assert.equal(posted.length, 1);
    assert.equal(posted[0]!.token, 'secret');
    assert.equal(JSON.stringify(posted[0]!.body).includes('a private title'), false);
  });

  test("another account's daemon on the port never sees the token", async () => {
    const { d, posted } = deps({ whoami: { app: 'tokentrail', uid: 502 } });
    const out = await renderStatusline(JSON.stringify(stdin()), {}, d);
    assert.equal(posted.length, 0);
    assert.equal(out, 'session ~$1.50 · 5h 24% · wk 41% · pace 57% · cache 25m');
  });

  test('no token, a dead port or a slow daemon: stdin alone, never an error', async () => {
    assert.equal(await askDaemon({}, { ...deps().d, token: null }), null);
    const dead = { ...deps().d, fetchImpl: (async () => { throw new TypeError('fetch failed'); }) as typeof fetch };
    assert.equal(await askDaemon({}, dead), null);
    const slow = {
      ...deps().d,
      fetchImpl: ((_u: string, init?: RequestInit) => new Promise((_r, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      })) as typeof fetch,
    };
    const t = Date.now();
    assert.equal(await askDaemon({}, slow, 50), null);
    assert.ok(Date.now() - t < 1000);
    assert.equal(await renderStatusline('not json', {}, dead), '—');
  });

  test('chain mode keeps your statusline on top', async () => {
    const { d } = deps({ runChain: async (cmd, input) => `${cmd}:${JSON.parse(input).session_id}\n` });
    const out = await renderStatusline(JSON.stringify(stdin()), { chain: 'mine' }, d);
    const [first, second] = out.split('\n');
    assert.equal(first, 'mine:sess-1');
    assert.match(second!, /^Trail maps/);
    const alone = await renderStatusline('', { chain: 'mine' }, { ...d, token: null, runChain: async () => 'only mine' });
    assert.equal(alone, 'only mine');
  });

  test('runs the chained command on the same stdin; a failure or a hang shows nothing', async () => {
    assert.equal(await runChained('cat', 'hello'), 'hello');
    assert.equal(await runChained('echo partial; exit 3', ''), '');
    const t = Date.now();
    assert.equal(await runChained('sleep 5', '', 100), '');
    assert.ok(Date.now() - t < 2000);
  });

  test('--print-config chains an existing statusline and keeps its settings', () => {
    assert.deepEqual(statuslineSettings('/opt/homebrew/bin/tokentrail', null), {
      type: 'command', command: '/opt/homebrew/bin/tokentrail statusline',
    });
    assert.deepEqual(
      statuslineSettings('/opt/homebrew/bin/tokentrail', { type: 'command', command: "FOO=1 ~/bin/my line.sh 'x'", padding: 1, refreshInterval: 10 }),
      {
        type: 'command',
        command: `/opt/homebrew/bin/tokentrail statusline --chain 'FOO=1 ~/bin/my line.sh '\\''x'\\'''`,
        padding: 1,
        refreshInterval: 10,
      },
    );
    const already = { type: 'command', command: 'tokentrail statusline --chain foo' };
    assert.equal(statuslineSettings('tokentrail', already).command, already.command);
    assert.equal(shellQuote('plain-word'), 'plain-word');

    const dir = mkdtempSync(join(tmpdir(), 'tokentrail-sl-config-'));
    const settings = join(dir, 'settings.json');
    writeFileSync(settings, JSON.stringify({ statusLine: { type: 'command', command: 'mine' } }));
    const help = statuslineConfigHelp(settings, '/usr/local/bin/tokentrail');
    assert.match(help, /"command": "\/usr\/local\/bin\/tokentrail statusline --chain mine"/);
    assert.match(help, /tokentrail setup statusline --apply \(undo: --undo\)/);
  });
});
