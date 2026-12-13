import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { DAEMON_NODE_OPTIONS } from '../src/lib/daemon-node-options.js';
import { renderDaemonPlist } from '../src/commands/init.js';
import { daemonEnvFor } from '../src/commands/footprint.js';

// Churns short-lived objects, keeping a few batches alive, and prints the
// largest the young generation got. Unbounded, Node 24 lets it grow to 128 MB.
const CHURN = `
const v8 = require('node:v8');
const keep = [];
let peak = 0;
for (let i = 0; i < 150; i++) {
  const a = [];
  for (let j = 0; j < 20000; j++) a.push({ i, j, s: 'x' + j });
  keep.push(a);
  if (keep.length > 8) keep.shift();
  const s = v8.getHeapSpaceStatistics().find((x) => x.space_name === 'new_space');
  peak = Math.max(peak, s.space_size);
}
process.stdout.write(String(peak / 1048576));
`;
const youngPeakMb = (nodeOptions: string | undefined) => {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  if (nodeOptions !== undefined) env.NODE_OPTIONS = nodeOptions;
  return Number(execFileSync(process.execPath, ['-e', CHURN], { env, encoding: 'utf8' }));
};

describe("the daemon's V8 options", () => {
  test('Node accepts them in NODE_OPTIONS and they cap the young generation', () => {
    const capped = youngPeakMb(DAEMON_NODE_OPTIONS);
    const open = youngPeakMb(undefined);
    assert.ok(capped <= 16, `young generation reached ${capped} MB under ${DAEMON_NODE_OPTIONS}`);
    assert.ok(open > capped * 2, `unbounded it reached ${open} MB, against ${capped} MB capped`);
  });

  test('the launchd plist runs the daemon with them', () => {
    const plist = renderDaemonPlist({
      tokentrailBin: '/opt/homebrew/bin/tokentrail',
      workingDir: '/tmp/tt',
      trackerDbPath: '/tmp/tt/tracker.db',
    });
    const env = plist.slice(plist.indexOf('<key>EnvironmentVariables</key>'), plist.indexOf('<key>RunAtLoad</key>'));
    assert.match(env, new RegExp(`<key>NODE_OPTIONS</key>\\s*<string>${DAEMON_NODE_OPTIONS}</string>`));
  });

  test("the footprint's daemons run with the same options, whatever the shell set", () => {
    const had = process.env.NODE_OPTIONS;
    process.env.NODE_OPTIONS = '--max-old-space-size=64';
    try {
      const env = daemonEnvFor({ TOKENTRAIL_CONFIG: '/tmp/tt/config.json' }, 5000);
      assert.equal(env.NODE_OPTIONS, DAEMON_NODE_OPTIONS);
      assert.equal(env.TOKENTRAIL_PORT, '5000');
      assert.equal(env.TOKENTRAIL_CONFIG, '/tmp/tt/config.json');
    } finally {
      if (had === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = had;
    }
  });
});
