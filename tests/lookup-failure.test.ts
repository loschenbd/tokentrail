import { describe, test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { _setDbForTest } from '../src/db/db.js';
import { _setSettingsDirForTest } from '../src/lib/settings.js';
import { backfillPrs } from '../src/commands/prs.js';
import { runSync } from '../src/commands/sync.js';
import {
  FailureTally,
  classifyGithubError,
  classifyNotionError,
} from '../src/lib/lookup-failure.js';
import {
  readGithubHealth,
  readNotionSync,
  readPrLookup,
  recordGithubHealth,
  recordPrLookup,
} from '../src/lib/enrichment-state.js';

// How a run that leaves this Mac records what went wrong, so trail health
// can say it: the hourly PR lookup (GitHub) and `tokentrail sync` (Notion).
// No real API is called: fetch is stubbed, and the ledger is in memory.

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

describe('classifying a failed call', () => {
  // The shapes the two clients throw: Octokit's RequestError carries status
  // and, for an HTTP answer, the response; a fetch that never got an answer
  // is a status-500 RequestError with no response.
  const octokit = (status: number, message: string, headers: Record<string, string> = {}, response = true) =>
    Object.assign(new Error(message), { status, ...(response ? { response: { headers } } : {}) });

  test('GitHub: by status, with the rate limit told apart from other refusals', () => {
    assert.deepEqual(classifyGithubError(octokit(401, 'Bad credentials')), { kind: 'auth', status: 401, message: 'Bad credentials' });
    assert.equal(classifyGithubError(octokit(403, 'API rate limit exceeded', { 'x-ratelimit-remaining': '0' })).kind, 'rate-limit');
    assert.equal(classifyGithubError(octokit(403, 'You have exceeded a secondary rate limit')).kind, 'rate-limit');
    assert.equal(classifyGithubError(octokit(429, 'Too many requests')).kind, 'rate-limit');
    assert.equal(classifyGithubError(octokit(403, 'Resource not accessible by personal access token')).kind, 'access');
    assert.equal(classifyGithubError(octokit(502, 'Bad Gateway')).kind, 'server');
    assert.equal(classifyGithubError(octokit(422, 'Validation Failed')).kind, 'other');
  });

  test('GitHub: a call that never got an answer is the network, not a server error', () => {
    const c = classifyGithubError(octokit(500, 'getaddrinfo ENOTFOUND api.github.com', {}, false));
    assert.deepEqual(c, { kind: 'network', status: null, message: 'getaddrinfo ENOTFOUND api.github.com' });
    assert.equal(classifyGithubError(new TypeError('fetch failed')).kind, 'network');
  });

  test('Notion: by status; no status is the network', () => {
    const notion = (status: number, code: string, message: string) => Object.assign(new Error(message), { status, code });
    assert.equal(classifyNotionError(notion(401, 'unauthorized', 'API token is invalid.')).kind, 'auth');
    assert.equal(classifyNotionError(notion(404, 'object_not_found', 'Could not find database')).kind, 'access');
    assert.equal(classifyNotionError(notion(403, 'restricted_resource', 'No access')).kind, 'access');
    assert.equal(classifyNotionError(notion(429, 'rate_limited', 'Slow down')).kind, 'rate-limit');
    assert.equal(classifyNotionError(notion(503, 'service_unavailable', 'Down')).kind, 'server');
    assert.equal(classifyNotionError(notion(400, 'validation_error', 'Date is not a property')).kind, 'other');
    const offline = Object.assign(new Error('request to https://api.notion.com failed, reason: getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
    assert.equal(classifyNotionError(offline).kind, 'network');
  });

  test('messages keep their first line, cut short', () => {
    const long = Object.assign(new Error(`first line ${'x'.repeat(400)}\nsecond line`), { status: 418 });
    const m = classifyGithubError(long).message;
    assert.ok(!m.includes('second line'));
    assert.ok(m.length <= 160, `${m.length} characters`);
  });

  test('the tally stops a run on a refused token, a rate limit or no network, and keeps that failure', () => {
    const t = new FailureTally(classifyGithubError);
    assert.equal(t.summary('2026-12-11T09:00:00.000Z'), null);
    t.note(Object.assign(new Error('Bad Gateway'), { status: 502, response: { headers: {} } }));
    assert.equal(t.stopped, false, 'a server error is worth trying past');
    t.note(Object.assign(new Error('Bad credentials'), { status: 401, response: { headers: {} } }));
    assert.equal(t.stopped, true);
    assert.deepEqual(t.summary('2026-12-11T09:00:00.000Z'), {
      at: '2026-12-11T09:00:00.000Z', kind: 'auth', status: 401, message: 'Bad credentials', calls: 2, stopped: true,
    });
    for (const kind of ['rate-limit', 'network'] as const) {
      const s = new FailureTally(() => ({ kind, status: null, message: 'm' }));
      s.note(new Error('m'));
      assert.equal(s.stopped, true, kind);
    }
  });
});

const ENV_KEYS = ['TOKENTRAIL_OFFLINE', 'GITHUB_TOKEN', 'NOTION_TOKEN', 'NOTION_DATABASE_ID'] as const;

describe('recording a run: PR lookups and the Notion sync', () => {
  const saved: Record<string, string | undefined> = {};
  const origFetch = global.fetch;
  const origLog = console.log;
  const origWarn = console.warn;
  let db: Database.Database;
  let calls: string[];
  let lines: string[];

  before(() => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    _setSettingsDirForTest(mkdtempSync(join(tmpdir(), 'tt-lookup-')));
  });
  after(() => {
    for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    _setSettingsDirForTest(null);
  });
  beforeEach(() => {
    for (const k of ENV_KEYS) delete process.env[k];
    db = new Database(':memory:'); runMigrations(db); _setDbForTest(db);
    calls = [];
    lines = [];
    console.log = (...a: unknown[]) => { lines.push(a.join(' ')); };
    console.warn = () => {};
  });
  afterEach(() => {
    console.log = origLog;
    console.warn = origWarn;
    global.fetch = origFetch;
    _setDbForTest(null);
    db.close();
  });

  // Two sessions on two branches of one GitHub repo: two PR lookups.
  const twoBranches = () => {
    const ins = db.prepare(
      `INSERT INTO usage_events (id, session_id, timestamp, repo, branch, model, estimated_cost_usd)
       VALUES (?, ?, '2026-12-10T10:00:00Z', 'o/r', ?, 'claude-opus-5-5', 0)`
    );
    ins.run('e1', 's1', 'feat/one');
    ins.run('e2', 's2', 'feat/two');
  };
  const github = (answer: () => Response | Promise<Response>) => {
    global.fetch = (async (u: string) => { calls.push(String(u)); return answer(); }) as unknown as typeof fetch;
  };

  test('a refused token stops the PR lookup at the first call, and the last good lookup stays on record', async () => {
    twoBranches();
    process.env.GITHUB_TOKEN = 'expired';
    recordPrLookup(db, { at: '2026-12-11T08:00:00.000Z', token: true });
    github(() => json(401, { message: 'Bad credentials' }));
    await backfillPrs({ delayMs: 0 });
    assert.equal(calls.length, 1, 'no second call with a token GitHub refused');
    const h = readGithubHealth(db)!;
    assert.equal(h.failure!.kind, 'auth');
    assert.equal(h.failure!.status, 401);
    assert.equal(h.failure!.message, 'Bad credentials');
    assert.equal(h.failure!.calls, 1);
    assert.equal(h.failure!.stopped, true);
    assert.ok(h.tokenSeenAt, 'the run had a token');
    assert.equal(readPrLookup(db)!.at, '2026-12-11T08:00:00.000Z', 'a failed run is not a fresh lookup');
    assert.match(lines.join('\n'), /PR lookups stopped: GitHub answered 401 \(Bad credentials\)/);
  });

  test('server errors are tried past; with any failure the lookup is not recorded as fresh', async () => {
    twoBranches();
    process.env.GITHUB_TOKEN = 'ok';
    github(() => json(502, { message: 'Bad Gateway' }));
    await backfillPrs({ delayMs: 0 });
    assert.equal(calls.length, 2);
    const h = readGithubHealth(db)!;
    assert.equal(h.failure!.kind, 'server');
    assert.equal(h.failure!.calls, 2);
    assert.equal(h.failure!.stopped, false);
    assert.equal(readPrLookup(db), null);
  });

  test('a clean run clears the failure and records the lookup', async () => {
    twoBranches();
    process.env.GITHUB_TOKEN = 'ok';
    recordGithubHealth(db, {
      failure: { at: '2026-12-11T08:00:00.000Z', kind: 'auth', status: 401, message: 'Bad credentials', calls: 1, stopped: true },
      tokenSeenAt: '2026-12-11T08:00:00.000Z',
    });
    github(() => json(200, []));
    await backfillPrs({ delayMs: 0 });
    assert.equal(calls.length, 2);
    const h = readGithubHealth(db)!;
    assert.equal(h.failure, null);
    assert.notEqual(h.tokenSeenAt, '2026-12-11T08:00:00.000Z');
    assert.ok(readPrLookup(db)!.token);
  });

  test('a run with no token keeps when one was last seen, so a lost token shows', async () => {
    recordPrLookup(db, { at: '2026-12-10T08:00:00.000Z', token: true });
    await backfillPrs({ delayMs: 0 });
    assert.equal(calls.length, 0);
    assert.deepEqual(readGithubHealth(db), { failure: null, tokenSeenAt: '2026-12-10T08:00:00.000Z' },
      'a record from before this one existed counts as the last sighting');
    await backfillPrs({ delayMs: 0 });
    assert.equal(readGithubHealth(db)!.tokenSeenAt, '2026-12-10T08:00:00.000Z', 'carried through runs without one');
    assert.equal(readPrLookup(db)!.token, false);
  });

  test('never had a token: nothing seen, nothing failing', async () => {
    await backfillPrs({ delayMs: 0 });
    assert.deepEqual(readGithubHealth(db), { failure: null, tokenSeenAt: null });
  });

  // One rollup row to push.
  const oneRollup = () => {
    db.prepare(
      `INSERT INTO feature_rollups (id, date, feature_key, feature_name, total_cost_usd, sessions_count)
       VALUES ('r1', '2026-12-10', 'feat-one', 'feat one', 1.5, 1)`
    ).run();
  };
  const notionEnv = () => { process.env.NOTION_TOKEN = 'secret'; process.env.NOTION_DATABASE_ID = 'db1'; };
  const notionFetch = (answer: (url: string, init: { method?: string }) => Response) =>
    (async (u: string, init: { method?: string }) => { calls.push(`${init?.method ?? 'GET'} ${u}`); return answer(String(u), init ?? {}); }) as unknown as typeof fetch;

  test('a Notion token Notion refuses stops the sync, creates nothing, and is recorded', async () => {
    oneRollup();
    db.prepare(`INSERT INTO feature_rollups (id, date, feature_key, feature_name) VALUES ('r2', '2026-12-09', 'feat-two', 'feat two')`).run();
    notionEnv();
    const r = await runSync({
      delayMs: 0,
      fetch: notionFetch(() => json(401, { object: 'error', status: 401, code: 'unauthorized', message: 'API token is invalid.' })),
    });
    assert.equal(calls.length, 1, 'stopped at the first refusal');
    assert.ok(!calls.some((c) => c.startsWith('POST') && c.endsWith('/pages')), 'no page created after a failed lookup');
    assert.equal(r.upserted, 0);
    const s = readNotionSync(db)!;
    assert.equal(s.pushed, 0);
    assert.equal(s.failure!.kind, 'auth');
    assert.equal(s.failure!.message, 'API token is invalid.');
    assert.equal(s.failure!.stopped, true);
    assert.match(lines.join('\n'), /Notion sync stopped: Notion answered 401 \(API token is invalid\.\)/);
  });

  test('a page lookup that fails is skipped rather than risk a second page for the same day', async () => {
    oneRollup();
    notionEnv();
    const r = await runSync({
      delayMs: 0,
      fetch: notionFetch(() => json(502, { object: 'error', status: 502, code: 'internal_server_error', message: 'Bad Gateway' })),
    });
    assert.ok(!calls.some((c) => c.startsWith('POST') && c.endsWith('/pages')));
    assert.equal(r.skipped, 1);
    assert.equal(readNotionSync(db)!.failure!.kind, 'server');
  });

  test('a clean sync records what it wrote and clears the failure', async () => {
    oneRollup();
    notionEnv();
    const r = await runSync({
      delayMs: 0,
      fetch: notionFetch((url, init) =>
        url.endsWith('/query') ? json(200, { object: 'list', results: [], has_more: false, next_cursor: null })
          : init.method === 'POST' && url.endsWith('/pages') ? json(200, { object: 'page', id: 'page-1' })
            : json(200, { object: 'list', results: [], has_more: false, next_cursor: null })),
    });
    assert.equal(r.upserted, 1);
    const s = readNotionSync(db)!;
    assert.equal(s.pushed, 1);
    assert.equal(s.failure, null);
  });

  test('nothing to sync is a clean sync too; not set up or offline records nothing', async () => {
    await runSync({ delayMs: 0, fetch: notionFetch(() => json(500, {})) });
    assert.equal(readNotionSync(db), null, 'no token: not a sync');
    notionEnv();
    process.env.TOKENTRAIL_OFFLINE = '1';
    await runSync({ delayMs: 0, fetch: notionFetch(() => json(500, {})) });
    assert.equal(readNotionSync(db), null, 'offline: not a sync');
    delete process.env.TOKENTRAIL_OFFLINE;
    await runSync({ delayMs: 0, fetch: notionFetch(() => json(500, {})) });
    assert.equal(readNotionSync(db)!.failure, null);
    assert.equal(calls.length, 0);
  });
});
