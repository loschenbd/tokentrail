import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildServer } from '../src/dashboard/server.js';
import { closeDb } from '../src/db/db.js';
import { allowedHostsFromEnv, hostAllowed, hostName } from '../src/dashboard/lib/host-check.js';

describe('hostName', () => {
  test('drops the port and lowercases', () => {
    assert.equal(hostName('127.0.0.1:4920'), '127.0.0.1');
    assert.equal(hostName('LocalHost:4920'), 'localhost');
    assert.equal(hostName('localhost'), 'localhost');
  });
  test('keeps IPv6 brackets', () => {
    assert.equal(hostName('[::1]:4920'), '[::1]');
    assert.equal(hostName('[::1]'), '[::1]');
  });
  test('rejects malformed values', () => {
    assert.equal(hostName(''), null);
    assert.equal(hostName('   '), null);
    assert.equal(hostName(':4920'), null);
    assert.equal(hostName('[::1'), null);
  });
});

describe('hostAllowed', () => {
  test('answers loopback names on any port', () => {
    for (const h of ['127.0.0.1:4920', 'localhost:4921', '[::1]:4920', 'localhost', '127.0.0.1']) {
      assert.equal(hostAllowed(h), true, h);
    }
  });
  test('refuses other names, including rebinding look-alikes', () => {
    for (const h of ['evil.example:4920', '127.0.0.1.evil.example', 'localhost.evil.example:4920', '0.0.0.0:4920', '']) {
      assert.equal(hostAllowed(h), false, h);
    }
  });
  test('lets a missing header through (non-browser clients)', () => {
    assert.equal(hostAllowed(undefined), true);
  });
  test('accepts names the user added', () => {
    assert.equal(hostAllowed('mac.tailnet.ts.net', ['mac.tailnet.ts.net']), true);
    assert.equal(hostAllowed('mac.tailnet.ts.net:443', ['mac.tailnet.ts.net']), true);
    assert.equal(hostAllowed('other.ts.net', ['mac.tailnet.ts.net']), false);
  });
});

describe('allowedHostsFromEnv', () => {
  test('splits, trims, lowercases and drops ports', () => {
    assert.deepEqual(allowedHostsFromEnv(' Mac.ts.net:443 , ,proxy.local'), ['mac.ts.net', 'proxy.local']);
    assert.deepEqual(allowedHostsFromEnv(undefined), []);
    assert.deepEqual(allowedHostsFromEnv(''), []);
  });
});

describe('dashboard Host check', () => {
  async function withServer(fn: (app: ReturnType<typeof buildServer>) => Promise<void>, allowedHosts: string[] = []) {
    const original = process.env.TRACKER_DB_PATH;
    process.env.TRACKER_DB_PATH = join(mkdtempSync(join(tmpdir(), 'tt-host-')), 'test.db');
    const app = buildServer({ defaultDays: 30, authToken: 'secret-token', allowedHosts });
    try {
      await fn(app);
    } finally {
      await app.close();
      closeDb();
      process.env.TRACKER_DB_PATH = original;
    }
  }

  test('reads answer on 127.0.0.1', async () => {
    await withServer(async (app) => {
      const res = await app.inject({ method: 'GET', url: '/api/whoami', headers: { host: '127.0.0.1:4920' } });
      assert.equal(res.statusCode, 200);
      assert.equal(res.json().app, 'tokentrail');
    });
  });

  test('a rebinding page gets 421 on reads, before any data is built', async () => {
    await withServer(async (app) => {
      for (const url of ['/api/whoami', '/api/today', '/', '/today']) {
        const res = await app.inject({ method: 'GET', url, headers: { host: 'evil.example:4920' } });
        assert.equal(res.statusCode, 421, url);
        assert.match(res.body, /TOKENTRAIL_ALLOWED_HOSTS/);
      }
    });
  });

  test('a rebinding page cannot trade a token link for a cookie', async () => {
    await withServer(async (app) => {
      const res = await app.inject({ method: 'GET', url: '/?tt=secret-token', headers: { host: 'evil.example:4920' } });
      assert.equal(res.statusCode, 421);
      assert.equal(res.headers['set-cookie'], undefined);
    });
  });

  test('a name the user added is answered', async () => {
    await withServer(async (app) => {
      const res = await app.inject({ method: 'GET', url: '/api/whoami', headers: { host: 'mac.ts.net' } });
      assert.equal(res.statusCode, 200);
    }, ['mac.ts.net']);
  });
});
