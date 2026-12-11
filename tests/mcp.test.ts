import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type DatabaseType from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { _setDbForTest } from '../src/db/db.js';
import { createTokentrailMcpServer } from '../src/mcp/server.js';
import { ERR, LEGACY_VERSIONS, MODERN_VERSIONS, type JsonRpcResponse, type McpServer } from '../src/mcp/protocol.js';
import { pseudonymSalt } from '../src/mcp/names.js';
import { HIDDEN_PATTERN, RUNAWAY_REASON_TASK, SESSION_TITLES, seedLedger } from './fixtures/spend-ledger.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3') as typeof DatabaseType;
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

const MODERN_META = {
  'io.modelcontextprotocol/protocolVersion': MODERN_VERSIONS[0],
  'io.modelcontextprotocol/clientInfo': { name: 'test-client', version: '1.0.0' },
  'io.modelcontextprotocol/clientCapabilities': {},
};

type Ok = { jsonrpc: '2.0'; id: string | number; result: Record<string, unknown> };
type Err = { jsonrpc: '2.0'; id: string | number | null; error: { code: number; message: string; data?: unknown } };

function ok(res: JsonRpcResponse | null): Ok {
  assert.ok(res, 'expected a response');
  assert.ok('result' in res, `expected a result, got ${JSON.stringify(res)}`);
  return res as Ok;
}
function err(res: JsonRpcResponse | null): Err {
  assert.ok(res, 'expected a response');
  assert.ok('error' in res, `expected an error, got ${JSON.stringify(res)}`);
  return res as Err;
}

let nextId = 1;
function call(server: McpServer, name: string, args: Record<string, unknown> = {}, meta = false) {
  const res = ok(server.handle({
    jsonrpc: '2.0',
    id: nextId++,
    method: 'tools/call',
    params: { name, arguments: args, ...(meta ? { _meta: MODERN_META } : {}) },
  }));
  const r = res.result as { content: Array<{ type: string; text: string }>; structuredContent?: Record<string, unknown>; isError?: boolean };
  return { ...r, text: r.content[0]!.text, data: r.structuredContent ?? {} };
}

describe('tokentrail mcp', () => {
  let db: DatabaseType.Database;
  let server: McpServer;

  before(async () => {
    db = new Database(':memory:');
    runMigrations(db);
    await seedLedger(db);
    server = createTokentrailMcpServer(db, { version: '9.9.9', hidden: () => [HIDDEN_PATTERN] });
  });

  after(() => {
    _setDbForTest(null);
    db.close();
  });

  describe('legacy handshake (2025-11-25 and earlier)', () => {
    test('initialize echoes a supported version and names the server', () => {
      const res = ok(server.handle({
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'c', version: '1' } },
      }));
      assert.equal(res.id, 1);
      assert.equal(res.result.protocolVersion, '2025-06-18');
      assert.deepEqual(res.result.capabilities, { tools: { listChanged: false } });
      assert.deepEqual(res.result.serverInfo, { name: 'tokentrail', version: '9.9.9', title: 'Tokentrail' });
      assert.match(String(res.result.instructions), /estimate/);
    });

    test('an unknown version gets our newest legacy one', () => {
      const res = ok(server.handle({ jsonrpc: '2.0', id: 'x', method: 'initialize', params: { protocolVersion: '2099-01-01' } }));
      assert.equal(res.result.protocolVersion, LEGACY_VERSIONS[0]);
    });

    test('notifications get no reply', () => {
      assert.equal(server.handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
      assert.equal(server.handle({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 3 } }), null);
    });

    test('tools/list: six read-only tools with object input schemas', () => {
      const res = ok(server.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));
      assert.equal(res.result.resultType, undefined, 'legacy results carry no resultType');
      const tools = res.result.tools as Array<{ name: string; inputSchema: { type: string; properties: Record<string, unknown> }; annotations: { readOnlyHint: boolean } }>;
      assert.deepEqual(tools.map((t) => t.name), [
        'spend_summary', 'top_features', 'feature_detail', 'claude_limits', 'active_anomalies', 'explain_cost',
      ]);
      for (const t of tools) {
        assert.equal(t.inputSchema.type, 'object');
        assert.ok('names' in t.inputSchema.properties, `${t.name} takes names`);
        assert.equal(t.annotations.readOnlyHint, true);
      }
    });

    test('ping', () => {
      assert.deepEqual(ok(server.handle({ jsonrpc: '2.0', id: 3, method: 'ping' })).result, {});
    });
  });

  describe('modern requests (2026-07-28)', () => {
    test('server/discover lists versions and capabilities', () => {
      const res = ok(server.handle({ jsonrpc: '2.0', id: 'd1', method: 'server/discover', params: { _meta: MODERN_META } }));
      assert.equal(res.result.resultType, 'complete');
      assert.ok((res.result.supportedVersions as string[]).includes('2026-07-28'));
      assert.ok((res.result.supportedVersions as string[]).includes('2025-06-18'));
      assert.deepEqual(res.result.capabilities, { tools: { listChanged: false } });
      const meta = res.result._meta as Record<string, { name: string }>;
      assert.equal(meta['io.modelcontextprotocol/serverInfo']!.name, 'tokentrail');
    });

    test('tools/list and tools/call results carry resultType complete', () => {
      const list = ok(server.handle({ jsonrpc: '2.0', id: 'l1', method: 'tools/list', params: { _meta: MODERN_META } }));
      assert.equal(list.result.resultType, 'complete');
      assert.equal((list.result.tools as unknown[]).length, 6);
      const res = ok(server.handle({
        jsonrpc: '2.0', id: 'c1', method: 'tools/call',
        params: { name: 'spend_summary', arguments: {}, _meta: MODERN_META },
      }));
      assert.equal(res.result.resultType, 'complete');
      assert.equal(res.result.isError, undefined);
    });

    test('an unsupported version is refused with the supported list', () => {
      const e = err(server.handle({
        jsonrpc: '2.0', id: 9, method: 'tools/list',
        params: { _meta: { ...MODERN_META, 'io.modelcontextprotocol/protocolVersion': '1900-01-01' } },
      }));
      assert.equal(e.error.code, ERR.unsupportedVersion);
      assert.deepEqual((e.error.data as { requested: string }).requested, '1900-01-01');
      assert.ok((e.error.data as { supported: string[] }).supported.includes('2026-07-28'));
    });

    test('missing client capabilities or version is invalid params', () => {
      const noCaps = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' };
      assert.equal(err(server.handle({ jsonrpc: '2.0', id: 10, method: 'tools/list', params: { _meta: noCaps } })).error.code, ERR.invalidParams);
      assert.equal(err(server.handle({ jsonrpc: '2.0', id: 11, method: 'server/discover' })).error.code, ERR.invalidParams);
    });
  });

  describe('JSON-RPC errors', () => {
    test('parse error, batch, unknown method, unknown tool', () => {
      const parse = JSON.parse(server.handleLine('{not json')!) as Err;
      assert.equal(parse.error.code, ERR.parse);
      assert.equal(parse.id, null);
      assert.equal(err(server.handle([{ jsonrpc: '2.0', id: 1, method: 'ping' }])).error.code, ERR.invalidRequest);
      assert.equal(err(server.handle({ jsonrpc: '2.0', id: 12, method: 'resources/list' })).error.code, ERR.methodNotFound);
      assert.equal(err(server.handle({ jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'drop_tables' } })).error.code, ERR.invalidParams);
      assert.equal(err(server.handle({ jsonrpc: '1.0', id: 14, method: 'ping' })).error.code, ERR.invalidRequest);
    });

    test('bad tool arguments come back as a tool error the model can read', () => {
      const r = call(server, 'spend_summary', { days: 0 });
      assert.equal(r.isError, true);
      assert.match(r.text, /days must be a whole number/);
      assert.equal(call(server, 'explain_cost', {}).isError, true);
      assert.equal(call(server, 'top_features', { colour: 'red' }).isError, true);
      assert.equal(call(server, 'feature_detail', { feature: 'feature-000000' }).isError, true);
    });
  });

  describe('tools', () => {
    test('every result is marked estimated', () => {
      for (const [name, args] of [
        ['spend_summary', {}], ['top_features', {}], ['claude_limits', {}], ['active_anomalies', {}],
        ['explain_cost', { date: 'today' }], ['feature_detail', { feature: 'alpha', names: true }],
      ] as const) {
        const r = call(server, name, args);
        assert.equal(r.isError, undefined, `${name}: ${r.text}`);
        assert.equal(r.data.estimated, true, name);
        assert.match(String(r.data.note), /estimated/, name);
        assert.deepEqual(JSON.parse(r.text), r.data, `${name} text mirrors structuredContent`);
      }
    });

    test('names are pseudonymous by default, real with names: true', () => {
      const anon = call(server, 'spend_summary', { days: 7 });
      assert.equal(anon.data.names, 'pseudonymous');
      const projects = anon.data.byProject as Array<{ project: string; usd: number }>;
      assert.equal(projects.length, 1);
      assert.match(projects[0]!.project, /^project-[0-9a-f]{6}$/);
      for (const real of ['widgets', 'acme', 'Alpha feature', 'feat/alpha', 'alpha"']) {
        assert.ok(!anon.text.includes(real), `pseudonymous output leaked ${real}`);
      }

      const named = call(server, 'spend_summary', { days: 7, names: true });
      assert.equal(named.data.names, 'real');
      assert.equal((named.data.byProject as Array<{ project: string }>)[0]!.project, 'widgets');

      const feats = call(server, 'top_features', {});
      const f = (feats.data.features as Array<{ feature: string; name: string }>)[0]!;
      assert.match(f.feature, /^feature-[0-9a-f]{6}$/);
      assert.equal(f.name, f.feature);
    });

    test('pseudonyms are stable across calls and servers, and differ per ledger salt', () => {
      const a = (call(server, 'top_features', {}).data.features as Array<{ feature: string }>)[0]!.feature;
      const b = (call(server, 'top_features', {}).data.features as Array<{ feature: string }>)[0]!.feature;
      assert.equal(a, b);
      const again = createTokentrailMcpServer(db, { version: '1', hidden: () => [HIDDEN_PATTERN] });
      assert.equal((call(again, 'top_features', {}).data.features as Array<{ feature: string }>)[0]!.feature, a);
      assert.equal(pseudonymSalt(db), pseudonymSalt(db), 'the salt is stored once');
      const other = createTokentrailMcpServer(db, { version: '1', hidden: () => [HIDDEN_PATTERN], salt: 'another-ledger' });
      assert.notEqual((call(other, 'top_features', {}).data.features as Array<{ feature: string }>)[0]!.feature, a);
    });

    test('hidden projects never appear, even by real key', () => {
      const all = call(server, 'spend_summary', { days: 7, names: true });
      assert.ok(!all.text.includes('hush-lab'));
      assert.ok(!all.text.includes('Quiet feature'));
      assert.equal(call(server, 'feature_detail', { feature: 'quiet', names: true }).isError, true);
      const anomalies = call(server, 'active_anomalies', { names: true });
      assert.equal(anomalies.data.activeCount, 2);
      assert.ok(!anomalies.text.includes('quiet'));
    });

    test('active_anomalies carries severity, state, the extra and the fix for mechanical waste', () => {
      const rows = call(server, 'active_anomalies', {}).data.anomalies as Array<Record<string, unknown>>;
      const runaway = rows.find((r) => r.kind === 'runaway_agent')!;
      assert.equal(runaway.severity, 'high');
      assert.equal(runaway.state, 'new');
      assert.equal(runaway.extraUsd, 2.8);
      assert.match(String(runaway.fix), /narrower brief/);
      assert.equal(runaway.muted, false);
      const burning = rows.find((r) => r.kind === 'burning_feature')!;
      assert.equal(burning.extraUsd, null, 'unusual spend is not priced as waste');
      assert.equal(burning.fix, null);
      assert.equal(burning.severity, 'low', 'rows from before severity read as low');
    });

    test('no transcript text: no session titles, no anomaly reasons', () => {
      const outputs = [
        call(server, 'spend_summary', { days: 7, names: true }),
        call(server, 'top_features', { names: true }),
        call(server, 'feature_detail', { feature: 'alpha', names: true }),
        call(server, 'explain_cost', { date: 'today', names: true }),
        call(server, 'explain_cost', { feature: 'alpha', names: true }),
        call(server, 'active_anomalies', { names: true }),
      ].map((r) => r.text).join('\n');
      for (const title of SESSION_TITLES) assert.ok(!outputs.includes(title), `leaked title: ${title}`);
      assert.ok(!outputs.includes(RUNAWAY_REASON_TASK), 'leaked an agent task');
      assert.ok(!outputs.includes('"reason"'));
    });

    test('a pseudonymous feature id works in feature_detail and explain_cost', () => {
      const id = (call(server, 'top_features', {}).data.features as Array<{ feature: string; usd: number }>)[0]!;
      const detail = call(server, 'feature_detail', { feature: id.feature });
      assert.equal(detail.isError, undefined, detail.text);
      assert.equal(detail.data.feature, id.feature);
      assert.equal(detail.data.totalUsd, 8.25);
      assert.equal((detail.data.shipped as { mergedPrs: number }).mergedPrs, 1);
      assert.equal((detail.data.shipped as Record<string, unknown>).mergedPrTitles, undefined, 'PR titles need names: true');
      assert.match((detail.data.branches as string[])[0]!, /^branch-[0-9a-f]{6}$/);

      const explained = call(server, 'explain_cost', { feature: id.feature, limit: 10 });
      assert.equal(explained.data.totalUsd, 8.25);
      const models = explained.data.byModel as Array<{ model: string; usd: number }>;
      assert.deepEqual(models.map((m) => m.model), ['claude-opus-5-5', 'claude-sonnet-5', 'claude-haiku-5-5', 'gpt-5.4']);
      const days = explained.data.byDay as Array<{ date: string }>;
      assert.equal(days.length, 2);
    });

    test('explain_cost for a day ranks sessions, models and features', () => {
      const r = call(server, 'explain_cost', { date: 'today', names: true });
      assert.equal(r.data.totalUsd, 6.75);
      const sessions = r.data.bySession as Array<{ session: string; usd: number; share: number; models: string[]; feature: string }>;
      assert.deepEqual(sessions.map((s) => s.session), ['sess-alp', 'sess-alp', 'cop-3333']);
      assert.equal(sessions[0]!.usd, 4.5);
      assert.deepEqual(sessions[0]!.models, ['claude-opus-5-5', 'claude-haiku-5-5']);
      assert.equal(sessions[0]!.feature, 'alpha');
      assert.ok(sessions.reduce((a, s) => a + s.share, 0) <= 1.0001);
      assert.deepEqual((r.data.byFeature as Array<{ feature: string }>).map((f) => f.feature), ['alpha']);
      assert.deepEqual((r.data.bySource as Array<{ source: string }>).map((s) => s.source), ['claude', 'copilot']);
    });

    test('spend_summary splits by source and covers each day', () => {
      const r = call(server, 'spend_summary', { days: 2 });
      assert.equal(r.data.totalUsd, 8.25);
      const sources = r.data.bySource as Array<{ source: string; usd: number }>;
      assert.deepEqual(sources.map((s) => [s.source, s.usd]), [['claude', 8], ['copilot', 0.25]]);
      assert.equal((r.data.byDay as unknown[]).length, 2);
      assert.ok(r.data.lastEventAt);
    });

    test('claude_limits reads the stored windows and forecast', () => {
      const r = call(server, 'claude_limits', {});
      const windows = r.data.windows as Array<{ window: string; pct: number }>;
      assert.deepEqual(windows.map((w) => [w.window, w.pct]), [['session', 40], ['weekly', 24]]);
      assert.ok(r.data.weeklyForecast);
      assert.equal(r.data.plan, 'Max');
      assert.equal(r.data.noSessionWindow, false);
      assert.deepEqual(r.data.productShares, [{ product: 'Claude Code', pct: 18 }, { product: 'Chat', pct: 6 }]);
      assert.equal((r.data.usageCredits as { used: number }).used, 4.5);
      assert.ok(Array.isArray(r.data.alerts));
      const projects = r.data.projects as Array<{ project: string }>;
      assert.ok(projects.some((p) => p.project === '(hidden projects)'));
      assert.ok(projects.some((p) => /^project-[0-9a-f]{6}$/.test(p.project)));
    });
  });
});

describe('tokentrail mcp over stdio (end to end)', () => {
  let dir: string;

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'tt-mcp-e2e-'));
    const db = new Database(join(dir, 'tracker.db'));
    runMigrations(db);
    await seedLedger(db);
    _setDbForTest(null);
    db.close();
  });

  after(() => rmSync(dir, { recursive: true, force: true }));

  test('handshake, tools/list and a tool call through a spawned process', async () => {
    const child = spawn(process.execPath, ['--import', 'tsx', join(repoRoot, 'src', 'index.ts'), 'mcp'], {
      cwd: repoRoot,
      // HOME points at the temp dir so no real settings.json is read.
      env: { ...process.env, TRACKER_DB_PATH: join(dir, 'tracker.db'), HOME: dir, XDG_CONFIG_HOME: dir },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const responses: Array<Record<string, unknown>> = [];
    let buf = '';
    let stderr = '';
    child.stderr.on('data', (d) => (stderr += String(d)));
    const done = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error(`timed out; stderr: ${stderr}`));
      }, 30_000);
      child.stdout.on('data', (d) => {
        buf += String(d);
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          responses.push(JSON.parse(line) as Record<string, unknown>);
          if (responses.length === 3) child.stdin.end();
        }
      });
      child.on('exit', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error(`exit ${code}; stderr: ${stderr}`));
      });
    });

    const send = (m: unknown) => child.stdin.write(JSON.stringify(m) + '\n');
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'e2e', version: '0' } } });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'spend_summary', arguments: { days: 7 } } });
    await done;

    assert.deepEqual(responses.map((r) => r.id), [1, 2, 3], 'only responses on stdout, in order');
    const init = responses[0]!.result as { protocolVersion: string; serverInfo: { name: string } };
    assert.equal(init.protocolVersion, '2025-11-25');
    assert.equal(init.serverInfo.name, 'tokentrail');
    assert.equal(((responses[1]!.result as { tools: unknown[] }).tools).length, 6);
    const result = responses[2]!.result as { structuredContent: { estimated: boolean; names: string; totalUsd: number } };
    assert.equal(result.structuredContent.estimated, true);
    assert.equal(result.structuredContent.names, 'pseudonymous');
    // No settings.json in the temp HOME, so nothing is hidden here. Startup
    // migrations reprice the seeded rows from the rate book, so compare with
    // what the file holds now rather than the fixture's figures.
    const after = new Database(join(dir, 'tracker.db'), { readonly: true });
    const sum = (after.prepare(`SELECT SUM(estimated_cost_usd) AS s FROM usage_events`).get() as { s: number }).s;
    after.close();
    assert.ok(result.structuredContent.totalUsd > 0);
    assert.ok(Math.abs(result.structuredContent.totalUsd - sum) < 0.01, `${result.structuredContent.totalUsd} vs ${sum}`);
  });
});
