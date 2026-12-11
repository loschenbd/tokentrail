import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import type DatabaseType from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { _setDbForTest } from '../src/db/db.js';
import { buildSessionTrail, compressTimeline, IDLE_COLLAPSE_MS, PER_CALL_LIMIT } from '../src/dashboard/data/session-trail.js';
import { renderSessionTrail } from '../src/dashboard/render/session-trail.js';
import { buildServer } from '../src/dashboard/server.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3') as typeof DatabaseType;

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.parse('2026-12-01T09:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();

function makeDb(): DatabaseType.Database {
  const db = new Database(':memory:');
  runMigrations(db);
  return db;
}

type Call = { at: number; usd?: number; agent?: string; agentType?: string; workflow?: string; read?: number; write?: number };

let seq = 0;
function seed(db: DatabaseType.Database, sessionId: string, calls: Call[], title = 'Trail test') {
  const ins = db.prepare(
    `INSERT INTO usage_events (id, session_id, timestamp, model, input_tokens, output_tokens, cache_write_tokens, cache_read_tokens,
       estimated_cost_usd, source, agent_id, agent_type, workflow_id, repo, branch)
     VALUES (?, ?, ?, 'claude-opus-5-5', 10, 100, ?, ?, ?, 'jsonl', ?, ?, ?, 'o/r', 'feat/x')`
  );
  for (const c of calls) {
    ins.run(`msg_${++seq}`, sessionId, iso(c.at), c.write ?? 1_000, c.read ?? 20_000, c.usd ?? 0.1, c.agent ?? null, c.agentType ?? null, c.workflow ?? null);
  }
  const times = calls.map((c) => c.at).sort((a, b) => a - b);
  db.prepare(`INSERT INTO sessions (session_id, title, project_dir, first_seen_at, last_seen_at) VALUES (?, ?, '/work/app', ?, ?)`)
    .run(sessionId, title, iso(times[0]!), iso(times[times.length - 1]!));
}

describe('compressTimeline', () => {
  test('a gap over 2 hours collapses to a mark that keeps the real length', () => {
    const times = [T0, T0 + 10 * MIN, T0 + 10 * MIN + 3 * HOUR, T0 + 20 * MIN + 3 * HOUR];
    const tl = compressTimeline(times);
    assert.equal(tl.gaps.length, 1);
    const g = tl.gaps[0]!;
    assert.equal(g.ms, 3 * HOUR);
    assert.equal(g.from, iso(T0 + 10 * MIN));
    assert.equal(g.to, iso(T0 + 10 * MIN + 3 * HOUR));
    // The calls either side keep their real spacing; the gap takes only its mark's width.
    const c = times.map(tl.toCompressed);
    assert.equal(c[1]! - c[0]!, 10 * MIN);
    assert.equal(c[3]! - c[2]!, 10 * MIN);
    assert.equal(c[2]! - c[1]!, g.width);
    assert.ok(g.width < HOUR, 'the mark is narrow');
    assert.ok(Number.isInteger(g.width), 'whole milliseconds, so positions agree exactly');
    assert.equal(g.at, c[1]);
    // Increasing everywhere, including inside the gap.
    const probe = [T0, T0 + 5 * MIN, T0 + 2 * HOUR, T0 + 3 * HOUR, T0 + 3 * HOUR + 15 * MIN].map(tl.toCompressed);
    for (let i = 1; i < probe.length; i++) assert.ok(probe[i]! > probe[i - 1]!);
  });

  test('gaps up to 2 hours stay as they are', () => {
    const times = [T0, T0 + IDLE_COLLAPSE_MS, T0 + IDLE_COLLAPSE_MS + MIN];
    const tl = compressTimeline(times);
    assert.equal(tl.gaps.length, 0);
    assert.equal(tl.toCompressed(times[2]!) - tl.toCompressed(times[0]!), IDLE_COLLAPSE_MS + MIN);
  });

  test('knots map compressed time back to the clock', () => {
    const times = [T0, T0 + 30 * MIN, T0 + 30 * MIN + 5 * HOUR];
    const tl = compressTimeline(times);
    const back = (c: number): number => {
      const k = tl.knots;
      for (let i = 1; i < k.length; i++) {
        const [c0, r0] = k[i - 1]!;
        const [c1, r1] = k[i]!;
        if (c <= c1) return r0 + ((c - c0) / (c1 - c0 || 1)) * (r1 - r0);
      }
      return k[k.length - 1]![1];
    };
    for (const t of times) assert.equal(Math.round(back(tl.toCompressed(t))), t);
  });
});

describe('buildSessionTrail', () => {
  test('a short session plots each call', () => {
    const db = makeDb();
    seed(db, 's-short', [0, 1, 2, 3, 4].map((i) => ({ at: T0 + i * 20_000, usd: 0.1 * (i + 1) })));
    const t = buildSessionTrail(db, 's-short')!;
    assert.equal(t.mode, 'call');
    assert.equal(t.points.length, 5);
    assert.deepEqual(t.points.map((p) => Math.round(p.main * 100)), [10, 20, 30, 40, 50]);
  });

  test('a long session is bucketed by minute, and the buckets add up to the session', () => {
    const db = makeDb();
    const n = PER_CALL_LIMIT + 100;
    seed(db, 's-long', Array.from({ length: n }, (_, i) => ({ at: T0 + i * 15_000, usd: 0.01, agent: i % 4 === 0 ? 'a1' : undefined, agentType: 'Explore' })));
    const t = buildSessionTrail(db, 's-long')!;
    assert.equal(t.mode, 'minute');
    assert.equal(t.points.length, Math.ceil((n * 15_000) / MIN));
    assert.equal(t.points.reduce((a, p) => a + p.calls, 0), n);
    const sum = t.points.reduce((a, p) => a + p.main + p.agents, 0);
    assert.ok(Math.abs(sum - n * 0.01) < 1e-9);
    assert.ok(t.points.some((p) => p.agents > 0) && t.points.some((p) => p.main > 0));
  });

  test('each cache rebuild sits right after the idle gap that caused it', () => {
    const db = makeDb();
    const resume = T0 + 30 * MIN + 3 * HOUR;
    seed(db, 's-gap', [
      { at: T0, read: 120_000 },
      { at: T0 + 30 * MIN, read: 130_000 },
      // Three hours idle: the 1-hour cache is gone, so the whole prompt is written again.
      { at: resume, read: 0, write: 150_000, usd: 1.2 },
      { at: resume + MIN, read: 151_000 },
      // Twelve minutes idle: the 5-minute cache is gone.
      { at: resume + 13 * MIN, read: 0, write: 155_000, usd: 1.25 },
    ]);
    const t = buildSessionTrail(db, 's-gap')!;
    assert.equal(t.gaps.length, 1);
    assert.equal(t.rebuilds.length, 2);
    const [long, short] = t.rebuilds;
    assert.equal(long!.cause, 'idle_long');
    assert.equal(long!.gapMs, 3 * HOUR);
    assert.match(long!.text, /idle 3 h/);
    assert.match(long!.text, /1-hour cache/);
    assert.match(long!.text, /\$1\.20/);
    // Placed just past the gap's mark.
    assert.equal(long!.c, t.gaps[0]!.at + t.gaps[0]!.width);
    assert.equal(short!.cause, 'idle_short');
    assert.match(short!.text, /idle 12 min/);
    assert.match(short!.text, /5-minute cache/);
  });

  test("a subagent's calls are its own thread: the main thread's pause isn't theirs", () => {
    const db = makeDb();
    seed(db, 's-threads', [
      { at: T0, read: 120_000 },
      { at: T0 + MIN, agent: 'ag1', agentType: 'Explore', read: 0, write: 110_000 },
      { at: T0 + 2 * MIN, agent: 'ag1', agentType: 'Explore', read: 111_000 },
      { at: T0 + 3 * MIN, read: 121_000 },
    ]);
    const t = buildSessionTrail(db, 's-threads')!;
    // The agent's first call writes its own prompt: a thread start, not an idle rebuild of the main thread.
    assert.equal(t.rebuilds.length, 1);
    assert.equal(t.rebuilds[0]!.thread, 'Explore');
    assert.match(t.rebuilds[0]!.text, /first call/);
  });

  test('lanes: subagents, Workflow runs, commits and PRs', () => {
    const db = makeDb();
    seed(db, 's-lanes', [
      { at: T0 },
      { at: T0 + MIN, agent: 'w1', agentType: 'workflow-subagent', workflow: 'wf-audit', usd: 0.5 },
      { at: T0 + 2 * MIN, agent: 'w2', agentType: 'workflow-subagent', workflow: 'wf-audit', usd: 0.5 },
      { at: T0 + 3 * MIN, agent: 'w2', agentType: 'workflow-subagent', workflow: 'wf-audit', usd: 0.5 },
      { at: T0 + 4 * MIN, agent: 'e1', agentType: 'Explore', usd: 0.2 },
      { at: T0 + 10 * MIN },
    ]);
    db.prepare(`INSERT INTO session_commits (session_id, commit_sha, subject, authored_at) VALUES ('s-lanes', 'abc1234def', 'feat: thing', ?)`).run(iso(T0 + 9 * MIN));
    db.prepare(`INSERT INTO session_prs (session_id, repo, pr_number, pr_title, pr_url, pr_state, merged_at) VALUES ('s-lanes', 'o/r', 7, 'Thing', 'https://github.com/o/r/pull/7', 'merged', ?)`).run(iso(T0 + 3 * 86_400_000));
    db.prepare(`INSERT INTO session_prs (session_id, repo, pr_number, pr_title, pr_url, pr_state, merged_at) VALUES ('s-lanes', 'o/r', 8, 'Other', 'https://github.com/o/r/pull/8', 'open', NULL)`).run();
    const t = buildSessionTrail(db, 's-lanes')!;
    assert.equal(t.workflows.length, 1);
    assert.equal(t.workflows[0]!.agents, 2);
    assert.equal(t.workflows[0]!.calls, 3);
    assert.ok(Math.abs(t.workflows[0]!.usd - 1.5) < 1e-9);
    assert.deepEqual(t.agents.map((a) => [a.label, a.calls]), [['Explore', 1]]);
    assert.deepEqual(t.commits.map((c) => c.sha), ['abc1234def']);
    assert.deepEqual(t.prs.map((p) => p.number), [7]);
    assert.deepEqual(t.openPrs.map((p) => p.number), [8]);
    // Merged three days later: the wait is a collapsed gap, so the PR still lands on the chart.
    assert.equal(t.gaps.length, 1);
    assert.ok(t.prs[0]!.c > t.gaps[0]!.at);
  });

  test('a commit made hours after the last call gets its own collapsed gap', () => {
    const db = makeDb();
    seed(db, 's-late', [{ at: T0 }, { at: T0 + MIN }]);
    const late = T0 + MIN + 5 * HOUR;
    db.prepare(`INSERT INTO session_commits (session_id, commit_sha, subject, authored_at) VALUES ('s-late', 'feedface00', 'fix: later', ?)`).run(iso(late));
    const t = buildSessionTrail(db, 's-late')!;
    assert.equal(t.gaps.length, 1);
    assert.equal(t.gaps[0]!.to, iso(late));
    assert.equal(t.commits[0]!.c, t.gaps[0]!.at + t.gaps[0]!.width);
  });

  test('an unknown session has no trail', () => {
    assert.equal(buildSessionTrail(makeDb(), 'nope'), null);
  });
});

describe('the session page', () => {
  test('the trail renders above the receipt, with its data escaped and a wall-clock toggle', () => {
    const db = makeDb();
    seed(db, 's-r', [{ at: T0 }, { at: T0 + 3 * HOUR, read: 0, write: 150_000 }]);
    // Commit subjects travel in the chart's JSON: one must not close the script tag.
    db.prepare(`INSERT INTO session_commits (session_id, commit_sha, subject, authored_at) VALUES ('s-r', 'abc1234def', '</script><b>x</b>', ?)`).run(iso(T0 + MIN));
    const html = renderSessionTrail(buildSessionTrail(db, 's-r')!);
    assert.match(html, /id="session-trail"/);
    assert.match(html, /aria-pressed="false"/);
    assert.match(html, /Wall clock/);
    assert.doesNotMatch(html, /<\/script><b>/);
    // Without script: the gap and the rebuild still read as text.
    assert.match(html, /idle 3 h/);
    assert.doesNotMatch(html, /all of this session/);
    // Under a receipt narrowed to one feature, the trail says it covers the whole session.
    assert.match(renderSessionTrail(buildSessionTrail(db, 's-r')!, { filtered: true }), /all of this session/);
  });

  test('GET /session/:id is one page: trail, then the receipt', async () => {
    const db = makeDb();
    seed(db, 's-page', [{ at: T0 }, { at: T0 + MIN }]);
    _setDbForTest(db);
    const app = buildServer({ defaultDays: 30, authToken: null, freshen: false });
    try {
      const res = await app.inject({ url: '/session/s-page' });
      assert.equal(res.statusCode, 200);
      const trailAt = res.body.indexOf('id="session-trail"');
      const callsAt = res.body.indexOf('class="card rc-calls-card"');
      assert.ok(trailAt > 0 && callsAt > trailAt, 'trail first, receipt below');
      assert.match(res.body, /\/static\/session-trail\.js/);
      const js = await app.inject({ url: '/static/session-trail.js' });
      assert.equal(js.statusCode, 200);
    } finally {
      await app.close();
      _setDbForTest(null);
    }
  });
});
