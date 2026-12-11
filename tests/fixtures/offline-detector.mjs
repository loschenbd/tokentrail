// Preloaded (node --import) into every process the offline acceptance test
// starts. Records, then blocks, anything that could leave this Mac: a socket
// to a non-loopback address, a DNS lookup of a non-local name, or a read of
// the Keychain. Writes one JSON line per attempt to $TT_DETECTOR_LOG.
import net from 'node:net';
import dns from 'node:dns';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { appendFileSync } from 'node:fs';

const LOG = process.env.TT_DETECTOR_LOG;
const record = (kind, what) => {
  if (LOG) appendFileSync(LOG, JSON.stringify({ kind, what, argv: process.argv.slice(2).join(' ') }) + '\n');
};
const loopback = (h) => {
  let x = String(h ?? 'localhost').toLowerCase();
  if (x.startsWith('[') && x.endsWith(']')) x = x.slice(1, -1);
  if (x.startsWith('::ffff:')) x = x.slice(7);
  return x === 'localhost' || x === '::1' || /^127\./.test(x);
};

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  let a = args[0];
  if (Array.isArray(a)) a = a[0];
  let host = null;
  if (a && typeof a === 'object') host = a.path ? null : (a.host ?? 'localhost');
  else if (typeof a === 'number' || /^\d+$/.test(String(a))) host = typeof args[1] === 'string' ? args[1] : 'localhost';
  if (host !== null && !loopback(host)) {
    record('connect', `${host}:${a?.port ?? a}`);
    process.nextTick(() => this.destroy(Object.assign(new Error(`blocked by the offline test: ${host}`), { code: 'ETTBLOCKED' })));
    return this;
  }
  return connect.apply(this, args);
};

const lookup = dns.lookup;
dns.lookup = function (hostname, ...rest) {
  if (!loopback(hostname)) record('dns', hostname);
  return lookup.call(this, hostname, ...rest);
};

const KEYCHAIN = /(^|\/)security$/;
for (const name of ['execFile', 'execFileSync', 'spawn', 'spawnSync']) {
  const orig = cp[name];
  cp[name] = function (file, ...rest) {
    if (KEYCHAIN.test(String(file))) {
      record('keychain', `${file} ${Array.isArray(rest[0]) ? rest[0].join(' ') : ''}`);
      throw Object.assign(new Error('Keychain blocked by the offline test'), { code: 'ETTBLOCKED' });
    }
    return orig.call(this, file, ...rest);
  };
}
syncBuiltinESMExports();
