import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SURFACES,
  SWITCHES,
  isLoopbackHost,
  installOfflineFence,
  networkAllowed,
  offlineReason,
  readNetworkInputs,
  renderNetworkReport,
  renderNetworkTable,
  setSwitch,
  surfaceState,
  type NetworkInputs,
} from '../src/lib/network.js';
import { _setSettingsDirForTest, readSettings, type Settings } from '../src/lib/settings.js';
import { resetConfigCache } from '../src/lib/config.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

function defaults(): Settings {
  const dir = mkdtempSync(join(tmpdir(), 'tt-net-defaults-'));
  _setSettingsDirForTest(dir);
  try { return readSettings(); } finally { _setSettingsDirForTest(null); }
}

const inputs = (over: Partial<NetworkInputs> = {}, settings: Partial<Settings> = {}): NetworkInputs => ({
  env: {},
  settings: { ...defaults(), ...settings },
  cursorCloudSpend: null,
  ...over,
});

describe('the registry', () => {
  test('lists every outbound host once, each with purpose, when, default and off switch', () => {
    const ids = SURFACES.map((s) => s.id);
    assert.deepEqual(ids, ['claude-limits', 'rates', 'github', 'notion', 'cursor-cloud', 'openrouter']);
    assert.deepEqual(SURFACES.map((s) => s.host), [
      'api.anthropic.com', 'platform.claude.com', 'api.github.com', 'api.notion.com', 'cursor.com', 'openrouter.ai',
    ]);
    for (const s of SURFACES) {
      for (const k of ['purpose', 'when', 'byDefault', 'offSwitch'] as const) {
        assert.ok(s[k].trim().length > 0, `${s.id}.${k}`);
        assert.ok(!s[k].includes('|'), `${s.id}.${k} would break the README table`);
      }
    }
  });
});

describe('settings.json network block', () => {
  test('defaults: online, Claude limits on, Cursor cloud off', () => {
    assert.deepEqual(defaults().network, { offline: false, claudeLimits: true, cursorCloud: false });
  });
  test('reads booleans and ignores anything else', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tt-net-merge-'));
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ network: { offline: true, claudeLimits: 'no', cursorCloud: true } }));
    _setSettingsDirForTest(dir);
    try {
      assert.deepEqual(readSettings().network, { offline: true, claudeLimits: true, cursorCloud: true });
    } finally { _setSettingsDirForTest(null); }
  });
});

describe('offline', () => {
  test('off by default', () => {
    assert.equal(offlineReason(inputs()), null);
  });
  test('TOKENTRAIL_OFFLINE=1 (what --offline sets) turns it on; 0 and empty do not', () => {
    assert.match(offlineReason(inputs({ env: { TOKENTRAIL_OFFLINE: '1' } }))!, /--offline|TOKENTRAIL_OFFLINE/);
    assert.equal(offlineReason(inputs({ env: { TOKENTRAIL_OFFLINE: '0' } })), null);
    assert.equal(offlineReason(inputs({ env: { TOKENTRAIL_OFFLINE: '' } })), null);
  });
  test('settings.json network.offline turns it on', () => {
    const s = defaults();
    s.network.offline = true;
    assert.match(offlineReason(inputs({ settings: s }))!, /network offline on/);
  });
  test('an unreadable settings.json fails closed', () => {
    assert.match(offlineReason(inputs({ settings: null }))!, /settings\.json/);
  });
  test('offline turns every surface off, even ones that would be on', () => {
    const i = inputs({ env: { TOKENTRAIL_OFFLINE: '1', GITHUB_TOKEN: 'x', NOTION_TOKEN: 'x', NOTION_DATABASE_ID: 'y', OPENROUTER_API_KEY: 'k' } });
    for (const s of SURFACES) assert.equal(surfaceState(s.id, i).on, false, s.id);
  });
});

describe('each surface: default and off switch', () => {
  test('claude-limits: on by default, off by switch', () => {
    assert.equal(surfaceState('claude-limits', inputs()).on, true);
    const s = defaults(); s.network.claudeLimits = false;
    assert.equal(surfaceState('claude-limits', inputs({ settings: s })).on, false);
  });
  test('rates: follows pricing.autoRefresh', () => {
    assert.equal(surfaceState('rates', inputs()).on, true);
    const s = defaults(); s.pricing.autoRefresh = false;
    assert.equal(surfaceState('rates', inputs({ settings: s })).on, false);
  });
  test('github: only with GITHUB_TOKEN', () => {
    assert.equal(surfaceState('github', inputs()).on, false);
    assert.equal(surfaceState('github', inputs({ env: { GITHUB_TOKEN: 'x' } })).on, true);
  });
  test('notion: only with both NOTION_TOKEN and NOTION_DATABASE_ID', () => {
    assert.equal(surfaceState('notion', inputs({ env: { NOTION_TOKEN: 'x' } })).on, false);
    assert.equal(surfaceState('notion', inputs({ env: { NOTION_TOKEN: 'x', NOTION_DATABASE_ID: 'y' } })).on, true);
  });
  test('cursor-cloud: off by default (opt-in), on by switch, forced off by config false', () => {
    assert.equal(surfaceState('cursor-cloud', inputs()).on, false);
    const s = defaults(); s.network.cursorCloud = true;
    assert.equal(surfaceState('cursor-cloud', inputs({ settings: s })).on, true);
    assert.equal(surfaceState('cursor-cloud', inputs({ settings: s, cursorCloudSpend: false })).on, false);
    // An explicit `"cursorCloudSpend": true` in the config file is a choice too.
    assert.equal(surfaceState('cursor-cloud', inputs({ cursorCloudSpend: true })).on, true);
  });
  test('openrouter: only with a key, and not when the backend is none or ollama', () => {
    assert.equal(surfaceState('openrouter', inputs()).on, false);
    assert.equal(surfaceState('openrouter', inputs({ env: { OPENROUTER_API_KEY: 'k' } })).on, true);
    const none = defaults(); none.llm.backend = 'none';
    assert.equal(surfaceState('openrouter', inputs({ env: { OPENROUTER_API_KEY: 'k' }, settings: none })).on, false);
    const olla = defaults(); olla.llm.backend = 'ollama'; olla.llm.openrouter.apiKey = 'k';
    assert.equal(surfaceState('openrouter', inputs({ settings: olla })).on, false);
    assert.equal(surfaceState('openrouter', inputs({ env: { OPENROUTER_API_KEY: 'k', TOKENTRAIL_LLM_BACKEND: 'none' } })).on, false);
  });
  test('an explicit request (cursor --spend) still respects offline', () => {
    assert.equal(surfaceState('cursor-cloud', inputs(), { explicit: true }).on, true);
    assert.equal(surfaceState('cursor-cloud', inputs({ env: { TOKENTRAIL_OFFLINE: '1' } }), { explicit: true }).on, false);
    assert.equal(surfaceState('cursor-cloud', inputs({ cursorCloudSpend: false }), { explicit: true }).on, false);
  });
});

describe('switches', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tt-net-switch-'));
    _setSettingsDirForTest(dir);
  });
  after(() => _setSettingsDirForTest(null));

  test('each switch writes settings.json and reads back', () => {
    assert.deepEqual(Object.keys(SWITCHES), ['offline', 'claude-limits', 'rates', 'cursor-cloud']);
    setSwitch('offline', true);
    setSwitch('claude-limits', false);
    setSwitch('rates', false);
    setSwitch('cursor-cloud', true);
    const s = readSettings();
    assert.deepEqual(s.network, { offline: true, claudeLimits: false, cursorCloud: true });
    assert.equal(s.pricing.autoRefresh, false);
    // Other settings survive.
    assert.deepEqual(s.alerts, defaults().alerts);
  });
  test('token-governed hosts have no switch, and say what to do instead', () => {
    assert.throws(() => setSwitch('github' as never, false), /GITHUB_TOKEN/);
    assert.throws(() => setSwitch('nope' as never, false), /offline, claude-limits, rates, cursor-cloud/);
  });
});

describe('networkAllowed reads the live settings', () => {
  let dir: string;
  const saved = { ...process.env };
  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'tt-net-live-'));
    process.env.TOKENTRAIL_SETTINGS_DIR = dir;
    process.env.TOKENTRAIL_CONFIG = join(dir, 'no-config.json');
    delete process.env.TOKENTRAIL_OFFLINE;
    resetConfigCache();
  });
  after(() => {
    for (const k of ['TOKENTRAIL_SETTINGS_DIR', 'TOKENTRAIL_CONFIG', 'TOKENTRAIL_OFFLINE']) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
    resetConfigCache();
    rmSync(dir, { recursive: true, force: true });
  });
  test('turning offline on in settings.json stops the next call, without a restart', () => {
    assert.equal(networkAllowed('rates'), true);
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ network: { offline: true } }));
    assert.equal(networkAllowed('rates'), false);
    writeFileSync(join(dir, 'settings.json'), '{}');
    assert.equal(networkAllowed('rates'), true);
    assert.equal(readNetworkInputs().settings?.network.offline, false);
  });
});

describe('loopback', () => {
  test('which hosts stay reachable offline', () => {
    for (const h of ['127.0.0.1', '127.8.9.10', 'localhost', '::1', '[::1]', '::ffff:127.0.0.1', 'LOCALHOST']) {
      assert.equal(isLoopbackHost(h), true, h);
    }
    for (const h of ['api.github.com', '10.0.0.2', '192.168.1.4', '100.93.250.118', '0.0.0.0', 'localhost.evil.com', '']) {
      assert.equal(isLoopbackHost(h), false, h);
    }
  });
});

describe('the offline fence', () => {
  let server: Server;
  let port = 0;
  const saved = process.env.TOKENTRAIL_OFFLINE;
  before(async () => {
    // Its own settings.json (none), so "online" never depends on this Mac's.
    _setSettingsDirForTest(mkdtempSync(join(tmpdir(), 'tt-net-fence-own-')));
    installOfflineFence();
    server = createServer((_q, r) => r.end('ok'));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    port = (server.address() as { port: number }).port;
  });
  after(() => {
    server.close();
    _setSettingsDirForTest(null);
    if (saved === undefined) delete process.env.TOKENTRAIL_OFFLINE; else process.env.TOKENTRAIL_OFFLINE = saved;
  });

  // 0.0.0.0 reaches this machine's own listener, but the fence treats it as
  // non-loopback, so these tests exercise the fence without touching DNS or
  // the network.
  test('offline: a non-loopback connection is refused at once, with a clear error', async () => {
    process.env.TOKENTRAIL_OFFLINE = '1';
    await assert.rejects(fetch(`http://0.0.0.0:${port}/`), (e: Error & { cause?: { code?: string; message?: string } }) => {
      assert.equal(e.cause?.code, 'ETOKENTRAILOFFLINE');
      assert.match(e.cause?.message ?? '', /offline/);
      return true;
    });
  });
  test('offline: a hostname is refused before any DNS lookup', async () => {
    process.env.TOKENTRAIL_OFFLINE = '1';
    const t0 = Date.now();
    await assert.rejects(fetch('https://tokentrail-fence-test.invalid/'), (e: Error & { cause?: { code?: string } }) => {
      assert.equal(e.cause?.code, 'ETOKENTRAILOFFLINE');
      return true;
    });
    assert.ok(Date.now() - t0 < 1000, 'refused at once, not after a DNS lookup');
  });
  test('offline: loopback still works (the dashboard, the statusline, the menu bar)', async () => {
    process.env.TOKENTRAIL_OFFLINE = '1';
    const r = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(await r.text(), 'ok');
  });
  test('online: the fence lets everything through', async () => {
    delete process.env.TOKENTRAIL_OFFLINE;
    const r = await fetch(`http://0.0.0.0:${port}/`);
    assert.equal(await r.text(), 'ok');
  });
  test('offline in settings.json: the fence follows it live', async () => {
    delete process.env.TOKENTRAIL_OFFLINE;
    const dir = mkdtempSync(join(tmpdir(), 'tt-net-fence-'));
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ network: { offline: true } }));
    _setSettingsDirForTest(dir);
    try {
      await assert.rejects(fetch(`http://0.0.0.0:${port}/`), (e: Error & { cause?: { code?: string } }) => e.cause?.code === 'ETOKENTRAILOFFLINE');
    } finally { _setSettingsDirForTest(mkdtempSync(join(tmpdir(), 'tt-net-fence-own-'))); }
  });
});

describe('the README table and doctor --network', () => {
  const readme = readFileSync(join(repoRoot, 'README.md'), 'utf8');
  const block = readme.match(/<!-- network-table:start -->\n([\s\S]*?)<!-- network-table:end -->/);

  test('the README table is exactly the registry', () => {
    assert.ok(block, 'README has the network-table markers');
    assert.equal(block![1], renderNetworkTable());
  });
  test('the table sits above the fold: before the first screenshot', () => {
    const table = readme.indexOf('<!-- network-table:start -->');
    const shot = readme.indexOf('docs/screenshots/');
    assert.ok(table !== -1 && shot !== -1 && table < shot, 'the network table comes before the first screenshot');
  });
  test('doctor --network prints every README row, cell for cell, in order', () => {
    const rows = (block?.[1] ?? '').split('\n').filter((l) => l.startsWith('| ') && !l.startsWith('| Host') && !l.startsWith('|-'));
    assert.equal(rows.length, SURFACES.length);
    const report = renderNetworkReport(inputs());
    let at = 0;
    for (const row of rows) {
      const cells = row.split(' | ').map((c) => c.replace(/^\| /, '').replace(/ \|$/, ''));
      for (const cell of cells) {
        const i = report.indexOf(cell, at);
        assert.ok(i >= 0, `doctor --network is missing "${cell}" (or has it out of order)`);
        at = i + cell.length;
      }
    }
  });
  test('doctor --network says what is on now, and why the rest is off', () => {
    const r = renderNetworkReport(inputs({ env: { GITHUB_TOKEN: 'x' } }));
    assert.match(r, /api\.github\.com[\s\S]*?Now: on/);
    assert.match(r, /cursor\.com[\s\S]*?Now: off/);
    assert.match(r, /no telemetry/i);
    const off = renderNetworkReport(inputs({ env: { TOKENTRAIL_OFFLINE: '1', GITHUB_TOKEN: 'x' } }));
    assert.match(off, /Offline: on/);
    assert.doesNotMatch(off, /Now: on/);
  });
});
