import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { platform, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FootprintRun } from '../src/lib/footprint.js';
import { LARGE_PR } from '../src/demo/large-ledger.js';

// `tokentrail footprint` for real, shortened: three daemons for 36 s each,
// started 20 s apart, after their sandboxes (the large history takes ~25 s
// to write).
// Kept apart from footprint.test.ts, whose tests take seconds.

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const tsx = ['--import', 'tsx'];

describe('tokentrail footprint, end to end', () => {
  // The caller's own ledger and settings: the run must leave them alone.
  const own = mkdtempSync(join(tmpdir(), 'tt-footprint-own-'));
  const ownDb = join(own, 'tracker.db');
  const ownSettings = join(own, 'settings');

  test('three daemons, judged on nine checks, in temporary folders', { timeout: 240_000 }, () => {
    const r = spawnSync(process.execPath, [...tsx, join(repoRoot, 'src', 'index.ts'), 'footprint', '--minutes', '0.6', '--json'], {
      cwd: repoRoot, encoding: 'utf8', timeout: 230_000,
      env: { ...process.env, TRACKER_DB_PATH: ownDb, TOKENTRAIL_SETTINGS_DIR: ownSettings },
    });
    assert.ok(r.status === 0 || r.status === 1, `exit ${r.status}: ${r.stderr}`);
    const j = JSON.parse(r.stdout) as { schema: string; ok: boolean; runs: FootprintRun[]; checks: Array<{ id: string; status: string }> };
    assert.equal(j.schema, 'tokentrail.footprint.v1');
    assert.deepEqual(j.runs.map((x) => x.phase), ['idle', 'active', 'large']);
    assert.deepEqual(j.checks.map((c) => c.id), [
      'idle-cpu', 'idle-memory', 'idle-polls', 'active-cpu', 'active-memory', 'active-polls', 'large-cpu', 'large-memory', 'large-polls',
    ]);
    for (const x of j.runs) {
      assert.ok(x.startCpuS > 0, `${x.phase}: start-up measured`);
      assert.ok(x.wallS > 5 && x.wallS < 20, `${x.phase}: measured from the mark (${x.wallS} s)`);
      assert.ok(x.polls.ok >= 1 && x.polls.failed === 0, `${x.phase}: polls answered`);
      assert.ok(x.rssMaxMb > 20, `${x.phase}: resident memory sampled`);
      assert.equal(x.memory.measure, platform() === 'darwin' ? 'phys_footprint' : 'rss', `${x.phase}: what the figure measures`);
      assert.ok(x.memory.maxMb > 20 && x.memory.endMb! > 20, `${x.phase}: memory measured (${JSON.stringify(x.memory)})`);
    }
    // The large daemon opens the heaviest pages once, before the mark, so its
    // memory figure covers them and its CPU leaves them with the start-up.
    assert.deepEqual(j.runs.map((x) => x.pages.map((p) => [p.path, p.status])), [
      [], [], [['/spend', 200], [`/pr/${LARGE_PR.repo}/${LARGE_PR.number}`, 200]],
    ]);
    assert.deepEqual(j.runs.map((x) => x.turns), [0, 1, 1], 'the active and large runs write, from 30 s');
    // Started 20 s apart, on one clock: each run's polls and turns come at its
    // own start plus the same offsets, so no two daemons poll or write together.
    j.runs.forEach((x, i) => {
      const t = x.timeline;
      assert.ok(Math.abs(t.startedAtS - 20 * i) < 3, `${x.phase} started at ${t.startedAtS} s`);
      assert.equal(t.polls.length, x.polls.ok + x.polls.failed, `${x.phase}: every poll is in its timeline`);
      assert.ok(t.polls[0]!.atS >= t.startedAtS + 3 && t.polls[0]!.atS < t.startedAtS + 6, `${x.phase}: first poll at ${t.polls[0]!.atS} s`);
      assert.equal(Math.max(...t.polls.map((p) => p.ms)), x.polls.slowestMs, `${x.phase}: the slowest is one of them`);
      assert.ok(t.polls.every((p) => p.ok && p.why === undefined), `${x.phase}: only an unanswered poll says why`);
      for (const p of x.pages) {
        assert.ok(p.atS >= t.polls[0]!.atS && p.atS < t.startedAtS + 25, `${x.phase}: ${p.name} opened at ${p.atS} s, after the first poll and before the mark`);
      }
      assert.deepEqual(t.turnsAtS.map((s) => Math.round(s - t.startedAtS)), x.turns ? [30] : [], `${x.phase}: turns at 30 s`);
    });
    // Counted from the start instead, idle CPU would be about the start-up's
    // (ps and time round apart, so "less than" alone can't tell them apart).
    const idle = j.runs[0]!;
    assert.ok(idle.cpuS >= 0 && idle.cpuS < idle.startCpuS / 2, `idle CPU counts from the mark: ${idle.cpuS} s after it, ${idle.startCpuS} s to start`);
    assert.equal(r.status === 0, j.ok, 'the exit code says what ok says');
    assert.equal(existsSync(ownDb), false, "the caller's ledger was never opened");
    assert.equal(existsSync(ownSettings), false, 'nor its settings folder');
  });

  test('--minutes must be a number of minutes', () => {
    const r = spawnSync(process.execPath, [...tsx, join(repoRoot, 'src', 'index.ts'), 'footprint', '--minutes', 'soon'], {
      cwd: repoRoot, encoding: 'utf8', timeout: 60_000,
    });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /--minutes takes a number of minutes/);
  });
});
