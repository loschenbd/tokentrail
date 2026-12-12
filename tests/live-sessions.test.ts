import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { _setDbForTest } from '../src/db/db.js';
import { runIngest } from '../src/commands/ingest.js';
import { activeTranscripts, ACTIVE_LOOKBACK_MS } from '../src/services/active-transcripts.js';
import { fullScanDue, liveTickDue } from '../src/dashboard/freshen.js';
import { buildRunning, RUNNING_IDLE_MS, type CacheReport } from '../src/dashboard/data/running.js';
import { renderRunning } from '../src/dashboard/render/running.js';
import { buildServer } from '../src/dashboard/server.js';
import { runRollup } from '../src/commands/rollup.js';

const MIN = 60_000;
const NOW = Date.parse('2026-12-11T15:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();
const secs = (ms: number) => ms / 1000;

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  runMigrations(db);
  return db;
}

describe('activeTranscripts: only the transcripts that can have changed', () => {
  let root: string;
  let db: Database.Database;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'tt-active-'));
    db = makeDb();
  });
  afterEach(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  const touch = (path: string, at: number) => utimesSync(path, secs(at), secs(at));
  const file = (rel: string, at: number) => {
    const p = join(root, rel);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, '');
    touch(p, at);
    return p;
  };
  const known = (path: string, mtime: number) =>
    db.prepare(`INSERT INTO ingest_file_state (path, size, mtime_ms, scan_version) VALUES (?, 0, ?, 6)`).run(path, mtime);

  test('recently read files, new files in recently changed folders, and the subagents of live sessions', () => {
    const old = NOW - 3 * 86_400_000;
    const recent = file('-work-app/recent.jsonl', NOW - 10 * MIN);
    known(recent, NOW - 10 * MIN);
    const stale = file('-work-app/stale.jsonl', old);
    known(stale, old);
    // A subagent of the live session, never read yet.
    const agent = file('-work-app/recent/subagents/agent-a1.jsonl', NOW - 2 * MIN);
    touch(join(root, '-work-app'), old);
    // A new session in a folder that just changed; the folder's old,
    // already-read sessions stay out.
    const fresh = file('-work-api/new.jsonl', NOW - MIN);
    const done = file('-work-api/done.jsonl', old);
    known(done, old);
    touch(join(root, '-work-api'), NOW - MIN);
    // An unread file in a folder untouched for days: the full scan's job.
    file('-work-old/ancient.jsonl', old);
    touch(join(root, '-work-old'), old);

    const got = activeTranscripts(db, { root, now: NOW });
    assert.deepEqual(got.sort(), [agent, fresh, recent].sort());
    assert.ok(!got.includes(stale));
    assert.ok(!got.includes(done));
  });

  test('a file read within the lookback stays a candidate even if quiet since', () => {
    const p = file('-work-app/quiet.jsonl', NOW - ACTIVE_LOOKBACK_MS + MIN);
    known(p, NOW - ACTIVE_LOOKBACK_MS + MIN);
    touch(join(root, '-work-app'), NOW - 3 * 86_400_000);
    assert.deepEqual(activeTranscripts(db, { root, now: NOW }), [p]);
  });

  test('a missing projects folder is an empty list, not an error', () => {
    assert.deepEqual(activeTranscripts(db, { root: join(root, 'nope'), now: NOW }), []);
  });
});

describe('runIngest({ files }) reads only the files it is given', () => {
  let dir: string;
  let db: Database.Database;
  const saved = { cfg: process.env.CLAUDE_CONFIG_DIR, log: process.env.TRACKER_LOG_DIR };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tt-live-ingest-'));
    mkdirSync(join(dir, 'projects', '-tmp-proj'), { recursive: true });
    mkdirSync(join(dir, 'hooks'));
    process.env.CLAUDE_CONFIG_DIR = dir;
    process.env.TRACKER_LOG_DIR = join(dir, 'hooks');
    db = makeDb();
    _setDbForTest(db);
  });
  afterEach(() => {
    _setDbForTest(null);
    db.close();
    rmSync(dir, { recursive: true, force: true });
    if (saved.cfg === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = saved.cfg;
    if (saved.log === undefined) delete process.env.TRACKER_LOG_DIR; else process.env.TRACKER_LOG_DIR = saved.log;
  });

  const line = (id: string) => JSON.stringify({
    type: 'assistant', timestamp: '2026-12-11T14:58:00.000Z',
    message: { id, model: 'claude-sonnet-5-5', usage: { input_tokens: 10, output_tokens: 5 } },
  }) + '\n';

  test('only the listed transcript is read', async () => {
    const a = join(dir, 'projects', '-tmp-proj', 'a.jsonl');
    const b = join(dir, 'projects', '-tmp-proj', 'b.jsonl');
    writeFileSync(a, line('msg_a'));
    writeFileSync(b, line('msg_b'));
    const s = await runIngest({ files: [a] });
    assert.equal(s.filesScanned, 1);
    assert.deepEqual(db.prepare(`SELECT id FROM usage_events`).all(), [{ id: 'msg_a' }]);
    // The full scan still finds the other.
    await runIngest();
    assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM usage_events`).get() as { n: number }).n, 2);
  });

  test('the hook log is re-read when it changes or a transcript moves, not on a quiet cycle', async () => {
    const t = join(dir, 'projects', '-tmp-proj', 's-hook.jsonl');
    const hooks = join(dir, 'hooks', 'session-hooks.jsonl');
    const ev = (id: string) => JSON.stringify({
      type: 'assistant', sessionId: 's-hook', timestamp: '2026-12-11T14:58:00.000Z',
      message: { id, model: 'claude-sonnet-5-5', usage: { input_tokens: 10, output_tokens: 5 } },
    }) + '\n';
    const stop = (branch: string) => JSON.stringify({
      type: 'stop', timestamp: '2026-12-11T14:59:00.000Z', session_id: 's-hook',
      remote: 'git@github.com:acme/app.git', branch, commit_sha: 'abc123',
    }) + '\n';
    const branches = () => db.prepare(`SELECT id, branch FROM usage_events ORDER BY id`).all();
    writeFileSync(t, ev('msg_1'));
    writeFileSync(hooks, stop('feat/hooks'));
    await runIngest({ files: [t] });
    assert.deepEqual(branches(), [{ id: 'msg_1', branch: 'feat/hooks' }]);

    // Undo it by hand: a quiet cycle (nothing moved, same log) leaves it be.
    db.prepare(`UPDATE usage_events SET branch = NULL`).run();
    await runIngest({ files: [t] });
    assert.deepEqual(branches(), [{ id: 'msg_1', branch: null }]);

    // A new line in the log: applied again.
    writeFileSync(hooks, stop('feat/hooks') + stop('feat/hooks'));
    await runIngest({ files: [t] });
    assert.deepEqual(branches(), [{ id: 'msg_1', branch: 'feat/hooks' }]);

    // A transcript that grew, with the log unchanged: its new call is refined too.
    appendFileSync(t, ev('msg_2'));
    await runIngest({ files: [t] });
    assert.deepEqual(branches(), [{ id: 'msg_1', branch: 'feat/hooks' }, { id: 'msg_2', branch: 'feat/hooks' }]);
  });

  test('an empty list is a no-op', async () => {
    const s = await runIngest({ files: [] });
    assert.equal(s.filesScanned, 0);
    assert.equal(s.newEvents, 0);
  });
});

describe('liveTickDue', () => {
  test('skips a minute a poll already ingested', () => {
    assert.equal(liveTickDue(NOW, 0, 60_000), true);
    assert.equal(liveTickDue(NOW, NOW - 20_000, 60_000), false);
    assert.equal(liveTickDue(NOW, NOW - 45_000, 60_000), true);
  });
});

describe('fullScanDue', () => {
  test('due at start, then once per interval', () => {
    assert.equal(fullScanDue(NOW, 0, 10 * MIN), true);
    assert.equal(fullScanDue(NOW, NOW - 9 * MIN, 10 * MIN), false);
    assert.equal(fullScanDue(NOW, NOW - 10 * MIN, 10 * MIN), true);
  });
});

type Ev = {
  session: string; at: number; usd?: number; agent?: string; source?: string;
  read?: number; write?: number; write1h?: number; model?: string; repo?: string | null; branch?: string | null; dir?: string;
};
let n = 0;
function seed(db: Database.Database, evs: Ev[]) {
  const ins = db.prepare(
    `INSERT INTO usage_events (id, session_id, timestamp, model, input_tokens, output_tokens, cache_write_tokens, cache_write_1h_tokens,
       cache_read_tokens, estimated_cost_usd, source, agent_id, repo, branch, project_dir)
     VALUES (?, ?, ?, ?, 20, 300, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  for (const e of evs) {
    ins.run(`m${++n}`, e.session, iso(e.at), e.model ?? 'claude-opus-5-5', e.write ?? 2_000, e.write1h ?? 0, e.read ?? 80_000,
      e.usd ?? 0.2, e.source ?? 'jsonl', e.agent ?? null, e.repo === undefined ? 'acme/app' : e.repo,
      e.branch === undefined ? 'feat/search' : e.branch, e.dir ?? '/work/app');
  }
}

describe('buildRunning', () => {
  const opts = (extra: Partial<Parameters<typeof buildRunning>[1]> = {}) => ({ now: NOW, hidden: [], baseUrl: 'http://127.0.0.1:4920', ...extra });

  test('cost so far, last-hour burn, and a 5-minute cache counting down from the last main-thread call', () => {
    const db = makeDb();
    seed(db, [
      { session: 's1', at: NOW - 2 * 3_600_000, usd: 5 },        // earlier today: in the total, not the last hour
      { session: 's1', at: NOW - 20 * MIN, usd: 1 },
      { session: 's1', at: NOW - 2 * MIN, usd: 0.5, read: 100_000, write: 3_000 },
      { session: 's1', at: NOW - MIN, usd: 0.1, agent: 'ag1' }, // a subagent's call has its own cache
    ]);
    const [s] = buildRunning(db, opts());
    assert.equal(s!.sessionId, 's1');
    assert.ok(Math.abs(s!.usd - 6.6) < 1e-9);
    assert.ok(Math.abs(s!.lastHourUsd - 1.6) < 1e-9);
    assert.equal(s!.cache!.ttl, '5m');
    assert.equal(s!.cache!.basis, 'inferred');
    assert.equal(s!.cache!.expiresAt, iso(NOW - 2 * MIN + 5 * MIN));
    assert.equal(s!.cache!.msLeft, 3 * MIN);
    assert.equal(s!.cache!.warm, true);
    // Prompt at the last main call: input + read + write.
    assert.equal(s!.cache!.tokens, 20 + 100_000 + 3_000);
    assert.ok(s!.cache!.rebuildUsd! > 0);
    assert.equal(s!.feature!.key.length > 0, true);
    assert.match(s!.href, /\/session\/s1$/);
  });

  test('1-hour caches, lapsed caches, idle sessions, hidden projects and Copilot', () => {
    const db = makeDb();
    seed(db, [
      { session: 'hour', at: NOW - 50 * MIN, write1h: 2_000 },              // idle, but a 1-hour cache is still warm
      { session: 'lapsed', at: NOW - 12 * MIN },                            // 5-minute cache gone; still recent
      { session: 'idle', at: NOW - (RUNNING_IDLE_MS + MIN) },               // cold and quiet: not running
      { session: 'secret', at: NOW - MIN, repo: 'acme/secret-plans', dir: '/work/secret-plans' },
      { session: 'cop', at: NOW - MIN, source: 'copilot', read: 0, write: 0 },
    ]);
    const list = buildRunning(db, opts({ hidden: ['secret-plans'] }));
    assert.deepEqual(list.map((s) => s.sessionId), ['lapsed', 'hour']);
    const hour = list.find((s) => s.sessionId === 'hour')!;
    assert.equal(hour.cache!.ttl, '1h');
    assert.equal(hour.cache!.msLeft, 10 * MIN);
    const lapsed = list.find((s) => s.sessionId === 'lapsed')!;
    assert.equal(lapsed.cache!.warm, false);
    assert.equal(lapsed.cache!.msLeft, 0);
  });

  test("Claude Code's own report wins when it's newer than the last call", () => {
    const db = makeDb();
    seed(db, [{ session: 's1', at: NOW - 2 * MIN }]);
    const fresh: CacheReport = { receivedAt: NOW - MIN, ttl: '1h', warm: true, expiresAt: iso(NOW + 59 * MIN), recacheTokens: 150_000 };
    const [s] = buildRunning(db, opts({ reports: new Map([['s1', fresh]]) }));
    assert.equal(s!.cache!.basis, 'reported');
    assert.equal(s!.cache!.ttl, '1h');
    assert.equal(s!.cache!.expiresAt, fresh.expiresAt);
    assert.equal(s!.cache!.tokens, 150_000);
    // A report from before the last call is out of date: back to the ledger.
    const stale: CacheReport = { ...fresh, receivedAt: NOW - 3 * MIN };
    const [t] = buildRunning(db, opts({ reports: new Map([['s1', stale]]) }));
    assert.equal(t!.cache!.basis, 'inferred');
    assert.equal(t!.cache!.ttl, '5m');
  });
});

describe('renderRunning', () => {
  test('inferred countdowns carry the inferred mark; reported ones do not', () => {
    const db = makeDb();
    seed(db, [{ session: 's1', at: NOW - 2 * MIN }, { session: 's2', at: NOW - MIN }]);
    const report: CacheReport = { receivedAt: NOW, ttl: '5m', warm: true, expiresAt: iso(NOW + 4 * MIN), recacheTokens: 90_000 };
    const list = buildRunning(db, { now: NOW, hidden: [], baseUrl: '', reports: new Map([['s2', report]]) });
    const html = renderRunning(list);
    assert.match(html, /Running now/);
    const rows = html.split('class="rn-row').slice(1);
    assert.equal(rows.length, 2);
    const s1 = rows.find((r) => r.includes('/session/s1'))!;
    const s2 = rows.find((r) => r.includes('/session/s2'))!;
    assert.match(s1, /hv-inferred/);
    assert.doesNotMatch(s2, /hv-inferred/);
    assert.match(s1, /data-expires="/);
    assert.match(html, /estimated/);
  });

  test('titles and feature names are escaped', () => {
    const db = makeDb();
    seed(db, [{ session: 's1', at: NOW - MIN }]);
    db.prepare(`INSERT INTO sessions (session_id, title, feature_override, feature_override_name) VALUES ('s1', ?, 'x', ?)`)
      .run('<img src=x onerror=alert(1)>', '<b>Bold</b> plan');
    const html = renderRunning(buildRunning(db, { now: NOW, hidden: [], baseUrl: '' }));
    assert.doesNotMatch(html, /<img|<b>/);
    assert.match(html, /&lt;img src=x/);
    assert.match(html, /&lt;b&gt;Bold/);
  });

  test('nothing running renders nothing', () => {
    assert.equal(renderRunning([]), '');
  });
});

describe('the API and the Overview', () => {
  test('/api/today carries the running list outside its cache, and the statusline feeds it', async () => {
    // The running list takes the server's clock; the rest of Today takes the
    // real one, and must find a call today to show the card. So: noon today.
    const noon = new Date();
    noon.setHours(12, 0, 0, 0);
    const NOW = noon.getTime();
    const db = makeDb();
    seed(db, [{ session: 's1', at: NOW - 2 * MIN }]);
    _setDbForTest(db);
    let clock = NOW;
    const app = buildServer({ defaultDays: 30, authToken: null, freshen: false, now: () => clock });
    try {
      const a = (await app.inject({ url: '/api/today' })).json();
      assert.equal(a.running.length, 1);
      assert.equal(a.running[0].cache.msLeft, 3 * MIN);
      clock = NOW + MIN; // no write in between: the cached part can't see time pass
      const b = (await app.inject({ url: '/api/today' })).json();
      assert.equal(b.running[0].cache.msLeft, 2 * MIN);

      const post = await app.inject({
        method: 'POST', url: '/api/statusline',
        payload: { session_id: 's1', prompt_cache: { warm: true, caching_observed: true, ttl: '1h', expires_at: iso(clock + 59 * MIN), recache_tokens_if_cold: 120_000 } },
      });
      assert.equal(post.statusCode, 200);
      const c = (await app.inject({ url: '/api/today' })).json();
      assert.equal(c.running[0].cache.basis, 'reported');
      assert.equal(c.running[0].cache.ttl, '1h');

      await runRollup({ cluster: false }); // past Spend's empty state
      // Running now lives on Today; Spend is about a window, so it leaves the card out.
      const today = await app.inject({ url: '/' });
      assert.match(today.body, /Running now/);
      const spend = await app.inject({ url: '/spend' });
      assert.equal(spend.statusCode, 200);
      assert.doesNotMatch(spend.body, /running-slot/);
      // The card Today fetches again each minute.
      const frag = await app.inject({ url: '/fragment/running' });
      assert.equal(frag.statusCode, 200);
      assert.match(frag.body, /id="running-card"/);
    } finally {
      await app.close();
      _setDbForTest(null);
    }
  });
});
