import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type DatabaseType from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { _setDbForTest } from '../src/db/db.js';
import { runRollup } from '../src/commands/rollup.js';
import { buildCall, buildPrReceipt, buildScopeReceipt, buildSessionReceipt, CALLS_PER_PAGE } from '../src/dashboard/data/receipt.js';
import { buildFeatureDetail } from '../src/dashboard/data/feature.js';
import { buildProjectDetail } from '../src/dashboard/data/project.js';
import { renderFeature } from '../src/dashboard/render/feature.js';
import { renderProject } from '../src/dashboard/render/project.js';
import { renderProjectRows } from '../src/dashboard/render/project-rows.js';
import { shortTitle, tokens, usd } from '../src/dashboard/render/receipt.js';
import { findCallLines, TranscriptLocator } from '../src/services/transcripts.js';
import { describeModelPricing } from '../src/lib/rate-book.js';
import { buildServer } from '../src/dashboard/server.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3') as typeof DatabaseType;

// One feature ("Faster search", named by its PR) worked in two sessions:
//
//   s1  e1 $1 ─ e2 $2 ─ commit c1 (PR #9) ─ e3 $4 ─ merge #9 ─ e4 $16
//       m1 $8 on main: another feature
//   s2  f1 $3, no commits: not shipped
//
// So the feature is $26, PR #9 led to $7, and $19 shipped nothing yet.
const T0 = Date.now() - 6 * 3_600_000;
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();
const MODEL = 'claude-opus-5-5';

function seed(): DatabaseType.Database {
  const db = new Database(':memory:');
  runMigrations(db);
  db.prepare(
    `INSERT INTO work_units (id, repo, branch, pr_number, pr_title, feature_key, feature_name, first_seen_at, last_seen_at)
     VALUES ('wu', 'me/app', 'feat/search', 9, 'Faster search', 'faster-search', 'Faster search', ?, ?)`
  ).run(at(0), at(60));
  const session = db.prepare(`INSERT INTO sessions (session_id, title, project_dir, first_seen_at, last_seen_at) VALUES (?, ?, '/work/app', ?, ?)`);
  session.run('s1', 'Make search faster', at(0), at(50));
  session.run('s2', null, at(5), at(5));
  const ev = db.prepare(
    `INSERT INTO usage_events (id, session_id, timestamp, model, input_tokens, output_tokens, cache_write_tokens, cache_read_tokens,
                               estimated_cost_usd, repo, branch, project_dir, agent_id, agent_type)
     VALUES (?, ?, ?, '${MODEL}', 1000, 200, 300, 5000, ?, 'me/app', ?, '/work/app', ?, ?)`
  );
  ev.run('msg_e1', 's1', at(0), 1, 'feat/search', null, null);
  ev.run('msg_e2', 's1', at(10), 2, 'feat/search', 'a1', 'web-fetch');
  ev.run('msg_m1', 's1', at(12), 8, 'main', null, null);
  ev.run('msg_e3', 's1', at(30), 4, 'feat/search', null, null);
  ev.run('msg_e4', 's1', at(50), 16, 'feat/search', null, null);
  ev.run('msg_f1', 's2', at(5), 3, 'feat/search', null, null);
  db.prepare(
    `INSERT INTO session_commits (session_id, commit_sha, subject, authored_at, repo, branch) VALUES ('s1', 'c1aaaaaaa', 'feat: faster search', ?, 'me/app', 'feat/search')`
  ).run(at(15));
  db.prepare(
    `INSERT INTO session_prs (session_id, repo, pr_number, pr_title, pr_url, pr_state, head_branch, merged_at)
     VALUES ('s1', 'me/app', 9, 'Faster search', 'https://github.com/me/app/pull/9', 'merged', 'feat/search', ?)`
  ).run(at(40));
  return db;
}

let db: DatabaseType.Database;
let root: string;
before(async () => {
  db = seed();
  _setDbForTest(db);
  const log = console.log;
  console.log = () => {};
  try {
    await runRollup({ cluster: false });
  } finally {
    console.log = log;
  }
  // A transcripts folder holding s1's main transcript and its subagent's,
  // but not s2's: s2's transcript is "gone".
  root = mkdtempSync(join(tmpdir(), 'tt-receipts-'));
  const proj = join(root, '-work-app');
  mkdirSync(join(proj, 's1', 'subagents'), { recursive: true });
  const line = (id: string, extra: object = {}) =>
    JSON.stringify({ type: 'assistant', sessionId: 's1', message: { id, model: MODEL, usage: { input_tokens: 1000, output_tokens: 200 }, content: [{ type: 'text', text: `reply ${id}` }] }, ...extra });
  writeFileSync(join(proj, 's1.jsonl'), [JSON.stringify({ type: 'user', message: { content: 'hi' } }), line('msg_e1'), line('msg_m1'), line('msg_e3'), line('msg_e3'), line('msg_e4')].join('\n') + '\n');
  writeFileSync(join(proj, 's1', 'subagents', 'agent-a1.jsonl'), line('msg_e2') + '\n');
});
after(() => {
  _setDbForTest(null);
  rmSync(root, { recursive: true, force: true });
});

const sum = (xs: number[]) => Math.round(xs.reduce((a, b) => a + b, 0) * 100) / 100;

describe('session receipts', () => {
  test('lists every call oldest first, with tokens, agent and the slice it led to', () => {
    const vm = buildSessionReceipt(db, 's1', {}, { transcripts: new TranscriptLocator(root) })!;
    assert.equal(vm.sessionUsd, 31);
    assert.equal(vm.sessionCalls, 5);
    assert.equal(vm.filter, null);
    assert.deepEqual(vm.calls.map((c) => c.id), ['msg_e1', 'msg_e2', 'msg_m1', 'msg_e3', 'msg_e4']);
    const e2 = vm.calls[1]!;
    assert.equal(e2.agent, 'web-fetch subagent');
    assert.deepEqual(e2.tokens, { input: 1000, output: 200, cacheWrite: 300, cacheWrite1h: 0, cacheRead: 5000 });
    assert.equal(e2.shipped.kind, 'pr');
    assert.equal(e2.shipped.label, '#9 Faster search');
    assert.equal(vm.calls[4]!.shipped.kind, 'not-shipped');
    assert.equal(e2.rate.pricedAs, describeModelPricing(MODEL).pricedAs);
    assert.equal(e2.rate.match, 'exact');
  });

  test('says how each call was attributed, with the inputs the chain saw', () => {
    const vm = buildSessionReceipt(db, 's1', {}, { transcripts: new TranscriptLocator(root) })!;
    const search = vm.attribution.find((g) => g.featureKey === 'faster-search')!;
    assert.equal(search.usd, 23);
    assert.equal(search.calls, 4);
    assert.equal(search.step, 'pr-title');
    assert.equal(search.inferred, false);
    assert.deepEqual(Object.fromEntries(search.inputs), { Repo: 'me/app', Branch: 'feat/search', 'PR title': 'Faster search', Folder: '/work/app' });
    const main = vm.attribution.find((g) => g.featureKey !== 'faster-search')!;
    assert.equal(main.step, 'mainline');
    assert.equal(main.inferred, true);
  });

  test('a filtered receipt adds up to the number that opened it', () => {
    const feature = buildFeatureDetail(db, { featureKey: 'faster-search', days: 30 })!;
    assert.equal(feature.totalUsd, 26);
    for (const s of feature.sessions) {
      const r = buildSessionReceipt(db, s.sessionId, { featureKey: 'faster-search', days: 30 }, { transcripts: new TranscriptLocator(root) })!;
      assert.equal(r.shownUsd, s.cost, s.sessionId);
      assert.match(r.filter!.text, /that count toward Faster search, in the last 30 days/);
    }
    // s1's row is what it spent here, not its whole $31.
    assert.equal(feature.sessions.find((s) => s.sessionId === 's1')!.cost, 23);
  });

  test('transcripts: found by message id, or gone', async () => {
    const loc = new TranscriptLocator(root);
    const s1 = buildSessionReceipt(db, 's1', {}, { transcripts: loc })!;
    assert.equal(s1.transcriptsGone, 0);
    assert.ok(s1.calls.every((c) => c.transcript));
    const s2 = buildSessionReceipt(db, 's2', {}, { transcripts: loc })!;
    assert.equal(s2.transcriptsGone, 1);
    assert.equal(s2.calls[0]!.transcript, false);

    const call = buildCall(db, 's1', 'msg_e3', loc)!;
    assert.ok(call.file?.endsWith('s1.jsonl'));
    assert.deepEqual((await findCallLines(call.file!, 'msg_e3')).map((l) => l.line), [4, 5]);
    const sub = buildCall(db, 's1', 'msg_e2', loc)!;
    assert.ok(sub.file?.endsWith(join('subagents', 'agent-a1.jsonl')));
    assert.equal(buildCall(db, 's2', 'msg_f1', loc)!.file, null);
    assert.equal(buildCall(db, 's1', 'msg_nope', loc), null);
  });

  test('ids from a URL cannot walk out of the transcripts folder', () => {
    // A file one level up from the project folders, where "../secret" would land.
    writeFileSync(join(root, 'secret.jsonl'), '{}\n');
    const loc = new TranscriptLocator(root);
    assert.equal(loc.file({ sessionId: '../secret', agentId: null, workflowId: null }), null);
    assert.equal(loc.file({ sessionId: 's1', agentId: '../../../secret', workflowId: null }), null);
    assert.ok(loc.file({ sessionId: 's1', agentId: null, workflowId: null }));
  });

  test('a window leaves out older calls', () => {
    const w = new Database(':memory:');
    runMigrations(w);
    const ins = w.prepare(`INSERT INTO usage_events (id, session_id, timestamp, model, estimated_cost_usd) VALUES (?, 'w', ?, '${MODEL}', ?)`);
    ins.run('old', new Date(Date.now() - 40 * 86_400_000).toISOString(), 32);
    ins.run('new', at(0), 1);
    const loc = new TranscriptLocator(root);
    const r = buildSessionReceipt(w, 'w', { days: 30 }, { transcripts: loc })!;
    assert.equal(r.sessionUsd, 33);
    assert.equal(r.shownUsd, 1);
    assert.deepEqual(r.calls.map((c) => c.id), ['new']);
    // A one-day window starts at local midnight, and a call counts by its
    // local date. Six hours ago is still today unless it's before 6am here.
    const localDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const today = localDay(new Date(at(0))) === localDay(new Date());
    assert.equal(buildSessionReceipt(w, 'w', { days: 1 }, { transcripts: loc })!.shownCalls, today ? 1 : 0);
  });

  test('pages of calls', () => {
    const big = new Database(':memory:');
    runMigrations(big);
    const ins = big.prepare(`INSERT INTO usage_events (id, session_id, timestamp, model, estimated_cost_usd) VALUES (?, 'b', ?, '${MODEL}', 0.01)`);
    for (let i = 0; i < CALLS_PER_PAGE + 5; i++) ins.run(`m${i}`, at(i));
    const p2 = buildSessionReceipt(big, 'b', {}, { page: 2, transcripts: new TranscriptLocator(root) })!;
    assert.equal(p2.pageCount, 2);
    assert.equal(p2.calls.length, 5);
    assert.equal(p2.calls[0]!.id, `m${CALLS_PER_PAGE}`);
    assert.equal(buildSessionReceipt(big, 'b', {}, { page: 99, transcripts: new TranscriptLocator(root) })!.page, 2);
  });
});

describe('feature, project and PR receipts', () => {
  test('a feature receipt matches the feature page, and its sessions add up', () => {
    const r = buildScopeReceipt(db, { kind: 'feature', featureKey: 'faster-search', days: 30 })!;
    assert.equal(r.totalUsd, buildFeatureDetail(db, { featureKey: 'faster-search', days: 30 })!.totalUsd);
    assert.equal(r.calls, 5);
    assert.equal(sum(r.sessions.map((s) => s.usd)), r.totalUsd);
    assert.deepEqual(r.attribution.map((a) => [a.label, a.inferred]), [["The PR's title", false]]);
    assert.equal(r.models[0]!.model, MODEL);
    assert.equal(buildScopeReceipt(db, { kind: 'feature', featureKey: 'nope', days: 30 }), null);
  });

  test('a project receipt matches the project page', () => {
    const page = buildProjectDetail(db, { projectKey: 'repo:me/app', days: 30 })!;
    const r = buildScopeReceipt(db, { kind: 'project', projectKey: 'repo:me/app', days: 30 })!;
    assert.equal(r.totalUsd, page.totalUsd);
    assert.equal(r.totalUsd, 34);
    assert.equal(r.repo, 'me/app');
    assert.equal(r.attribution.length, 2);
    // The project's session rows open receipts filtered to the project.
    const s1 = buildSessionReceipt(db, 's1', { projectKey: 'repo:me/app', days: 30 }, { transcripts: new TranscriptLocator(root) })!;
    assert.equal(s1.shownUsd, r.sessions.find((s) => s.sessionId === 's1')!.usd);
  });

  test("a PR receipt matches the PR's figure on the feature page", () => {
    const feature = buildFeatureDetail(db, { featureKey: 'faster-search', days: 30 })!;
    const pr = feature.releases.flatMap((g) => g.prs).find((p) => p.prNumber === 9)!;
    assert.equal(pr.estUsd, 7);
    const r = buildPrReceipt(db, { repo: 'me/app', number: 9, featureKey: 'faster-search', days: 30 })!;
    assert.equal(r.totalUsd, 7);
    assert.equal(r.calls, 3);
    assert.deepEqual(r.commits.map((c) => c.sha), ['c1aaaaaaa']);
    const viaSession = buildSessionReceipt(db, 's1', { featureKey: 'faster-search', days: 30, pr: { repo: 'me/app', number: 9 } }, { transcripts: new TranscriptLocator(root) })!;
    assert.equal(viaSession.shownUsd, 7);
    assert.deepEqual(viaSession.shipped.map((s) => s.label), ['#9 Faster search']);
    // Without a feature: every call of the sessions that worked on the PR,
    // so s1's $8 on main before the commit counts too, as in its own receipt.
    assert.equal(buildPrReceipt(db, { repo: 'me/app', number: 9 })!.totalUsd, 15);
    const whole = buildSessionReceipt(db, 's1', {}, { transcripts: new TranscriptLocator(root) })!;
    assert.equal(whole.shipped.find((s) => s.kind === 'pr')!.usd, 15);
    assert.equal(buildPrReceipt(db, { repo: 'me/app', number: 404 }), null);
  });

  test("a PR's page: its state, coverage, models, kinds, features and project", () => {
    // Unnarrowed: s1's e1, e2, m1 (another feature, on main) and e3 led to #9; e4 came after the merge.
    const r = buildPrReceipt(db, { repo: 'me/app', number: 9 })!;
    assert.equal(r.state, 'merged');
    assert.equal(r.branch, 'feat/search');
    assert.equal(r.totalUsd, 15);
    assert.equal(r.calls, 4);
    assert.equal(r.scopeUsd, 31);
    assert.equal(r.scopeCalls, 5);
    // The fixture runs hours before now, so it may cross midnight: count its days as SQLite does.
    const days = db.prepare(`SELECT COUNT(DISTINCT date(timestamp, 'localtime')) AS n FROM usage_events WHERE id IN ('msg_e1', 'msg_e2', 'msg_m1', 'msg_e3')`).get() as { n: number };
    assert.equal(r.activeDays, days.n);
    assert.deepEqual(r.models, [{ model: MODEL, calls: 4, input: 4000, output: 800, cacheWrite: 1200, cacheRead: 20000, usd: 15 }]);
    assert.equal(r.kinds.totalUsd, 15);
    assert.equal(r.kinds.unsplitUsd, 0);
    assert.ok(Math.abs(sum(r.kinds.rows.map((k) => k.usd)) - 15) < 0.02, 'the kinds add up to the figure');
    assert.deepEqual(r.features.map((f) => [f.usd, f.calls]), [[8, 1], [7, 3]]);
    assert.equal(r.features[1]!.key, 'faster-search');
    assert.deepEqual(r.project, { projectKey: 'repo:me/app', projectName: 'app' });
    // Narrowed to the feature: only its calls, s2's included, count toward the coverage.
    const f = buildPrReceipt(db, { repo: 'me/app', number: 9, featureKey: 'faster-search', days: 30 })!;
    assert.equal(f.totalUsd, 7);
    assert.equal(f.scopeUsd, 26);
    assert.equal(f.scopeCalls, 5);
    assert.deepEqual(f.features, [{ key: 'faster-search', name: 'Faster search', usd: 7, calls: 3 }]);
  });
});

describe('receipt formatting', () => {
  test('a cost is never rounded down to a zero it is not', () => {
    assert.equal(usd(0), '$0');
    assert.equal(usd(0.000008), '<$0.0001');
    assert.equal(usd(0.0041), '$0.0041');
    assert.equal(usd(0.0412), '$0.04');
    assert.equal(usd(1128.5), '$1,128.50');
    assert.equal(tokens(1234), '1.2k');
    assert.equal(tokens(15_000_000), '15M');
    assert.equal(shortTitle('a  b\n c'), 'a b c');
    assert.equal(shortTitle('x'.repeat(200), 10), 'xxxxxxxxx…');
  });
});

describe('costs link to their receipts', () => {
  test('feature page: the total, each session and each PR', () => {
    const vm = buildFeatureDetail(db, { featureKey: 'faster-search', days: 30 })!;
    const html = renderFeature(vm, { days: 30 });
    assert.match(html, /<a class="receipt-link" href="\/receipt\/feature\/faster-search\?days=30"/);
    assert.match(renderFeature(vm, { days: 30, tab: 'sessions' }), /href="\/session\/s1\?feature=faster-search&amp;days=30"/);
    // The PR row is a GitHub link, so its cost is a routed span, not a nested link.
    assert.match(html, /<span class="receipt-link fp-pr-cost" role="link" tabindex="0" data-receipt="\/pr\/me\/app\/9\?feature=faster-search&amp;days=30"/);
    assert.doesNotMatch(html, /<a [^>]*fp-pr-row[^>]*>(?:(?!<\/a>).)*<a /s);
  });

  test('project page and project rows', () => {
    const vm = buildProjectDetail(db, { projectKey: 'repo:me/app', days: 30 })!;
    const html = renderProject({ vm, tab: 'features', all: false, findings: { items: [], active: 0, fresh: 0 } });
    assert.match(html, /href="\/receipt\/project\/repo%3Ame%2Fapp\?days=30"/);
    assert.match(html, /data-receipt="\/receipt\/feature\/faster-search\?days=30"/);
    // Its sessions open their receipts; its merged PRs, theirs.
    assert.match(renderProject({ vm, tab: 'sessions', all: false, findings: { items: [], active: 0, fresh: 0 } }), /href="\/session\/s1"/);
    assert.match(renderProject({ vm, tab: 'prs', all: false, findings: { items: [], active: 0, fresh: 0 } }), /href="\/pr\/me\/app\/9\?days=30"/);
    const rows = renderProjectRows([{ key: 'repo:me/app', name: 'app', totalUsd: 34, pct: 100, featureCount: 2, color: '#000' }], { days: 7 });
    assert.match(rows, /href="\/receipt\/project\/repo%3Ame%2Fapp\?days=7"/);
    assert.doesNotMatch(renderProjectRows([{ key: 'repo:me/app', name: 'app', totalUsd: 34, pct: 100, featureCount: 2, color: '#000' }]), /receipt/);
  });
});

describe('receipt routes', () => {
  test('pages render, gone transcripts say so, unknown ids are 404s', async () => {
    const dir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(root, '..', 'nowhere');
    const app = buildServer({ defaultDays: 30, authToken: null });
    try {
      const s = await app.inject({ url: '/session/s1?feature=faster-search&days=30' });
      assert.equal(s.statusCode, 200);
      assert.match(s.body, /<p class="meta">Session in /);
      assert.match(s.body, /<b>\$23\.00<\/b> of this session's \$31\.00/);
      assert.match(s.body, /Transcript gone/);
      const call = await app.inject({ url: '/session/s1/call/msg_e1' });
      assert.equal(call.statusCode, 200);
      assert.match(call.body, /Transcript gone/);
      for (const url of ['/receipt/feature/faster-search?days=30', '/receipt/project/repo%3Ame%2Fapp?days=30', '/pr/me/app/9?feature=faster-search&days=30', '/pr/me/app/9']) {
        const r = await app.inject({ url });
        assert.equal(r.statusCode, 200, url);
        assert.match(r.body, /estimated/);
      }
      // The PR receipt's old address moves to the PR's page, its narrowing kept.
      const old = await app.inject({ url: '/receipt/pr?repo=me%2Fapp&n=9&feature=faster-search&days=30' });
      assert.equal(old.statusCode, 302);
      assert.equal(old.headers.location, '/pr/me/app/9?feature=faster-search&days=30');
      assert.equal((await app.inject({ url: '/receipt/pr?repo=me%2Fapp&n=9' })).headers.location, '/pr/me/app/9');
      for (const url of ['/session/nope', '/session/s1/call/nope', '/receipt/feature/nope', '/receipt/pr?repo=me%2Fapp&n=x', '/receipt/pr?repo=app&n=9', '/pr/me/app/x', '/pr/me/app/404', '/pr/me/nope/9']) {
        assert.equal((await app.inject({ url })).statusCode, 404, url);
      }
    } finally {
      await app.close();
      if (dir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = dir;
    }
  });
});

describe('Copilot sessions on receipts', () => {
  test('an untitled Copilot session is called one, on every receipt that lists it', async () => {
    const { renderCallDetail, renderScopeReceipt } = await import('../src/dashboard/render/receipt.js');
    const { buildSessionPage } = await import('../src/dashboard/data/session-page.js');
    const { renderSessionPage } = await import('../src/dashboard/render/session-page.js');
    const cdb = new Database(':memory:');
    runMigrations(cdb);
    const day = (cdb.prepare(`SELECT date('now', 'localtime') AS d`).get() as { d: string }).d;
    // Real Copilot ids are plain UUIDs, and Copilot ingest writes no sessions row.
    const sid = '6f0c2d4e-1a2b-4c3d-8e9f-0a1b2c3d4e5f';
    cdb.prepare(
      `INSERT INTO usage_events (id, session_id, timestamp, model, input_tokens, output_tokens, estimated_cost_usd, source, repo, branch, inferred_feature_key, inferred_feature_name)
       VALUES (?, ?, ?, 'gpt-5.5', 100, 10, 0.5, 'copilot', 'o/r', 'feat/x', 'feat-x', 'Feature X')`
    ).run(`copilot:${sid}:1`, sid, `${day}T00:30:00Z`);

    const vm = buildSessionReceipt(cdb, sid, {})!;
    const page = renderSessionPage({ page: buildSessionPage(cdb, vm)!, receipt: vm, tab: 'calls', order: 'cost', all: false, trail: '' });
    assert.match(page, /Copilot session/);
    assert.doesNotMatch(page, /Claude Code wrote no title/);
    // A Copilot transcript was never Tokentrail's to read, so it isn't "gone".
    assert.doesNotMatch(page, /Transcript gone/);
    assert.match(page, /Claude Code transcripts only/);

    const call = buildCall(cdb, sid, `copilot:${sid}:1`)!;
    const callPage = renderCallDetail({ ...call, sessionId: sid, lines: [] });
    assert.doesNotMatch(callPage, /Claude Code wrote no title|Transcript gone/);
    assert.match(callPage, /Claude Code transcripts only/);

    const scope = buildScopeReceipt(cdb, { kind: 'feature', featureKey: 'feat-x', days: 30 })!;
    assert.ok(scope.sessions.length === 1);
    assert.doesNotMatch(renderScopeReceipt(scope), /Claude Code wrote no title/);
  });
});
