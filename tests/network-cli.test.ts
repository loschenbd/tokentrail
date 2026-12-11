import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fetchDaemonNetworkView, networkJson, runNetwork } from '../src/commands/network.js';
import { _setSettingsDirForTest, readSettings } from '../src/lib/settings.js';
import { SURFACES } from '../src/lib/network.js';

const VIEW = { offline: null, surfaces: SURFACES.map((s) => ({ id: s.id, on: false, why: 'test' })) };
const answer = (body: unknown, status = 200) =>
  (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

describe("the daemon's view for doctor --network", () => {
  test('trusts only this account\'s Tokentrail daemon', async () => {
    const ok = await fetchDaemonNetworkView({ fetchImpl: answer({ app: 'tokentrail', uid: 501, ...VIEW }), uid: 501, baseUrl: 'http://127.0.0.1:1' });
    assert.notEqual(ok, 'unreachable');
    assert.equal((ok as typeof VIEW).surfaces.length, SURFACES.length);
    const other = await fetchDaemonNetworkView({ fetchImpl: answer({ app: 'tokentrail', uid: 502, ...VIEW }), uid: 501, baseUrl: 'http://127.0.0.1:1' });
    assert.equal(other, 'unreachable', "another account's daemon describes another environment");
    const stranger = await fetchDaemonNetworkView({ fetchImpl: answer({ app: 'other', uid: 501, ...VIEW }), uid: 501, baseUrl: 'http://127.0.0.1:1' });
    assert.equal(stranger, 'unreachable');
    const old = await fetchDaemonNetworkView({ fetchImpl: answer({ error: 'not found' }, 404), uid: 501, baseUrl: 'http://127.0.0.1:1' });
    assert.equal(old, 'unreachable', 'a daemon from before /api/network');
  });
  test('gives up after its deadline, not never', async () => {
    const hang = ((_u: string, init?: RequestInit) => new Promise((_r, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    })) as unknown as typeof fetch;
    const t0 = Date.now();
    assert.equal(await fetchDaemonNetworkView({ fetchImpl: hang, uid: 501, baseUrl: 'http://127.0.0.1:1' }), 'unreachable');
    assert.ok(Date.now() - t0 < 5000, 'gave up within the deadline');
  });
  test('the JSON lists every host, with what is on here and in the daemon', () => {
    const j = networkJson({ offline: null, surfaces: VIEW.surfaces.map((s) => ({ ...s, on: s.id === 'rates' })) });
    assert.equal(j.telemetry, false);
    assert.deepEqual(j.hosts.map((h) => h.host), SURFACES.map((s) => s.host));
    assert.equal(j.hosts.find((h) => h.id === 'rates')?.daemon?.on, true);
    assert.equal(networkJson('unreachable').daemon, null);
  });
});

describe('tokentrail network <switch> on|off', () => {
  const errors: string[] = [];
  const origErr = console.error;
  const origLog = console.log;
  before(() => {
    _setSettingsDirForTest(mkdtempSync(join(tmpdir(), 'tt-net-cli-')));
    console.error = (m: string) => { errors.push(m); };
    console.log = () => {};
  });
  after(() => {
    console.error = origErr;
    console.log = origLog;
    _setSettingsDirForTest(null);
  });

  test('sets a switch', async () => {
    assert.equal(await runNetwork('cursor-cloud', 'on'), 0);
    assert.equal(readSettings().network.cursorCloud, true);
    assert.equal(await runNetwork('rates', 'OFF'), 0);
    assert.equal(readSettings().pricing.autoRefresh, false);
  });
  test('refuses a bad state or switch, and changes nothing', async () => {
    const before = JSON.stringify(readSettings());
    assert.equal(await runNetwork('offline', 'maybe'), 1);
    assert.equal(await runNetwork('offline'), 1);
    assert.equal(await runNetwork('github', 'off'), 1);
    assert.match(errors.join('\n'), /GITHUB_TOKEN/);
    assert.equal(JSON.stringify(readSettings()), before);
  });
});
