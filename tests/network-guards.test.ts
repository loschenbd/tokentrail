import { describe, test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { _setDbForTest } from '../src/db/db.js';
import { _setSettingsDirForTest } from '../src/lib/settings.js';
import { runEnrich } from '../src/commands/enrich.js';
import { backfillPrs } from '../src/commands/prs.js';
import { runSync } from '../src/commands/sync.js';
import { getLLMClient } from '../src/lib/llm.js';
import { readPrLookup } from '../src/lib/enrichment-state.js';

// Each call site that can leave this Mac skips while offline, before any
// request, and says so. The skip message is asserted too: with an empty
// ledger an unguarded call would also make no request, so "no fetch" alone
// would pass with the guard removed.

const ENV_KEYS = ['TOKENTRAIL_OFFLINE', 'GITHUB_TOKEN', 'NOTION_TOKEN', 'NOTION_DATABASE_ID',
  'OPENROUTER_API_KEY', 'TOKENTRAIL_LLM_BACKEND', 'OLLAMA_BASE_URL'] as const;

describe('offline: every outbound call site skips, and says why', () => {
  const saved: Record<string, string | undefined> = {};
  const origFetch = global.fetch;
  let fetched: string[];
  let lines: string[];
  const origLog = console.log;
  let db: Database.Database;

  before(() => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    _setSettingsDirForTest(mkdtempSync(join(tmpdir(), 'tt-guards-')));
  });
  after(() => {
    for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    _setSettingsDirForTest(null);
  });
  beforeEach(() => {
    for (const k of ENV_KEYS) delete process.env[k];
    process.env.TOKENTRAIL_OFFLINE = '1';
    db = new Database(':memory:'); runMigrations(db); _setDbForTest(db);
    fetched = [];
    global.fetch = (async (u: string) => { fetched.push(String(u)); return new Response('{}'); }) as unknown as typeof fetch;
    lines = [];
    console.log = (...a: unknown[]) => { lines.push(a.join(' ')); };
  });
  afterEach(() => {
    console.log = origLog;
    global.fetch = origFetch;
    _setDbForTest(null);
    db.close();
  });

  test('GitHub enrich, with a token', async () => {
    process.env.GITHUB_TOKEN = 'x';
    const r = await runEnrich();
    assert.equal(r.scanned, 0);
    assert.deepEqual(fetched, []);
    assert.match(lines.join('\n'), /GitHub: skipped PR lookups \(offline/);
  });
  test('GitHub PR backfill, with a token: no lookup recorded as fresh', async () => {
    process.env.GITHUB_TOKEN = 'x';
    await backfillPrs();
    assert.deepEqual(fetched, []);
    assert.match(lines.join('\n'), /GitHub: skipped PR lookups \(offline/);
    assert.equal(readPrLookup(db), null);
  });
  test('Notion sync, with a token and database', async () => {
    process.env.NOTION_TOKEN = 'x';
    process.env.NOTION_DATABASE_ID = 'y';
    const r = await runSync();
    assert.equal(r.upserted, 0);
    assert.deepEqual(fetched, []);
    assert.match(lines.join('\n'), /Notion: skipped the sync \(offline/);
  });
  test('OpenRouter: no client, even with a key', () => {
    process.env.OPENROUTER_API_KEY = 'k';
    assert.equal(getLLMClient(), null);
    assert.equal(getLLMClient({ backend: 'openrouter' }), null);
  });
  test('Ollama on this Mac still works; Ollama elsewhere does not', () => {
    process.env.TOKENTRAIL_LLM_BACKEND = 'ollama';
    process.env.OLLAMA_BASE_URL = 'http://127.0.0.1:11434/v1';
    assert.equal(getLLMClient()?.backend, 'ollama');
    process.env.OLLAMA_BASE_URL = 'http://gpu-box.local:11434/v1';
    assert.equal(getLLMClient(), null);
  });
  test('online, the same calls go ahead (the guards key on offline only)', () => {
    delete process.env.TOKENTRAIL_OFFLINE;
    process.env.OPENROUTER_API_KEY = 'k';
    assert.equal(getLLMClient()?.backend, 'openrouter');
    process.env.TOKENTRAIL_LLM_BACKEND = 'ollama';
    process.env.OLLAMA_BASE_URL = 'http://gpu-box.local:11434/v1';
    assert.equal(getLLMClient()?.backend, 'ollama');
  });
});

describe('the dashboard while offline', () => {
  const saved: Record<string, string | undefined> = {};
  before(() => { for (const k of ENV_KEYS) saved[k] = process.env[k]; });
  after(() => { for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

  test('the Ollama model list and the LLM test button say offline, not "not configured"', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tt-guards-dash-'));
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ network: { offline: true } }));
    _setSettingsDirForTest(dir);
    const db = new Database(':memory:'); runMigrations(db); _setDbForTest(db);
    const origFetch = global.fetch;
    const fetched: string[] = [];
    global.fetch = (async (u: string) => { fetched.push(String(u)); return new Response('{"models":[]}'); }) as unknown as typeof fetch;
    try {
      const { buildServer } = await import('../src/dashboard/server.js');
      const app = buildServer({ defaultDays: 30, authToken: null, port: 4920 } as never);
      const tags = await app.inject({ method: 'GET', url: '/api/ollama/models?baseUrl=http://gpu-box.local:11434' });
      assert.match(tags.json().error, /offline/);
      const local = await app.inject({ method: 'GET', url: '/api/ollama/models?baseUrl=http://127.0.0.1:11434' });
      assert.equal(local.json().ok, true, 'Ollama on this Mac is still listed');
      process.env.OPENROUTER_API_KEY = 'k';
      const t = await app.inject({ method: 'POST', url: '/api/settings/test', payload: { backend: 'openrouter' } });
      assert.match(t.json().error, /offline/);
      assert.deepEqual(fetched, ['http://127.0.0.1:11434/api/tags']);
      const net = await app.inject({ method: 'GET', url: '/api/network' });
      assert.match(net.json().offline, /offline/);
      assert.equal(net.json().surfaces.every((s: { on: boolean }) => !s.on), true);
      await app.close();
    } finally {
      global.fetch = origFetch;
      _setDbForTest(null);
      _setSettingsDirForTest(null);
    }
  });
});
