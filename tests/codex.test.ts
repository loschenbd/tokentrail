import { afterEach, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as zlib from 'node:zlib';
import Database from 'better-sqlite3';
import type DatabaseType from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { repriceCodexEvents } from '../src/db/reprice.js';
import { runCodex } from '../src/commands/codex.js';
import { buildSourceReport, sourceReportLines } from '../src/commands/report.js';
import { buildSources } from '../src/dashboard/data/sources.js';
import { presentScopes } from '../src/dashboard/data/scoped-rollup.js';
import { buildCall, buildSessionReceipt } from '../src/dashboard/data/receipt.js';
import { buildSessionPage } from '../src/dashboard/data/session-page.js';
import { shippedKnowledge } from '../src/dashboard/data/shipped-state.js';
import { renderCallDetail, renderCalls } from '../src/dashboard/render/receipt.js';
import { renderSessionPage } from '../src/dashboard/render/session-page.js';
import { codexHome, listRollouts } from '../src/services/codex-rollout-reader.js';
import { openAiRates } from '../src/lib/openai-rates.js';
import { unpricedModels } from '../src/lib/trail-readings.js';
import { resetConfigCache } from '../src/lib/config.js';

// Every rollout here is made up, in the shapes openai/codex writes
// (docs/plans/codex-source-plan.md).

type Tokens = { input: number; cached?: number; written?: number; output: number; reasoning?: number; total?: number };

const usage = (t: Tokens) => ({
  input_tokens: t.input,
  cached_input_tokens: t.cached ?? 0,
  cache_write_input_tokens: t.written ?? 0,
  output_tokens: t.output,
  reasoning_output_tokens: t.reasoning ?? 0,
  total_tokens: t.total ?? t.input + t.output,
});

const NOW = Date.now();
let tick = 0;
const line = (type: string, payload: unknown) =>
  JSON.stringify({ timestamp: new Date(NOW - 3_600_000 + tick++ * 1000).toISOString(), type, payload });

const meta = (id: string, more: Record<string, unknown> = {}) =>
  line('session_meta', {
    session_id: id, id, timestamp: '2026-12-01T10:00:00Z', cwd: '/nowhere/atlas', originator: 'codex_cli_rs',
    cli_version: '0.180.0', source: 'cli', model_provider: 'openai',
    git: { commit_hash: 'abc1234', branch: 'feat/tiles', repository_url: 'https://github.com/example/atlas.git' },
    ...more,
  });
const turn = (model: string, cwd = '/nowhere/atlas') => line('turn_context', { turn_id: 't', cwd, model });
const settings = (tier?: string) => line('event_msg', { type: 'thread_settings_applied', thread_settings: { model: 'x', service_tier: tier } });
const record = (thread: string, response: string, t: Tokens, more: Record<string, unknown> = {}) =>
  line('token_usage_record', {
    thread_id: thread, turn_id: 't', session_id: thread, root_turn_id: 't', response_id: response, model: 'gpt-6.2-sol',
    usage: usage(t), turn_token_usage: usage(t), thread_token_usage: usage(t), ...more,
  });
const count = (total: Tokens, last: Tokens = total) =>
  line('event_msg', { type: 'token_count', info: { total_token_usage: usage(total), last_token_usage: usage(last), model_context_window: 258400 }, rate_limits: null });
const limitsOnly = () => line('event_msg', { type: 'token_count', info: null, rate_limits: { limit_id: 'codex' } });
const old = (id: string, more: Record<string, unknown> = {}) => meta(id, { session_id: undefined, cli_version: '0.103.0', ...more });

type Row = {
  id: string; session_id: string; model: string; repo: string | null; branch: string | null; project_dir: string | null;
  input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number;
  speed: string | null; agent_id: string | null; agent_type: string | null; estimated_cost_usd: number; source: string;
};

let home: string;
let db: DatabaseType.Database;
const saved = { home: process.env.CODEX_HOME, config: process.env.TOKENTRAIL_CONFIG };

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'tokentrail-codex-'));
  process.env.CODEX_HOME = home;
  process.env.TOKENTRAIL_CONFIG = join(home, 'config.json');
  writeFileSync(process.env.TOKENTRAIL_CONFIG, '{}');
  resetConfigCache();
  db = new Database(':memory:');
  runMigrations(db);
});
afterEach(() => {
  db.close();
  for (const [k, v] of [['CODEX_HOME', saved.home], ['TOKENTRAIL_CONFIG', saved.config]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetConfigCache();
  rmSync(home, { recursive: true, force: true });
});

function rollout(name: string, lines: string[]): string {
  const path = join(home, 'sessions/2026/12/01', `rollout-2026-12-01T${name}.jsonl`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, lines.join('\n') + '\n');
  return path;
}
const ingest = () => runCodex({ db, quiet: true });
const rows = () => db.prepare(`SELECT * FROM usage_events ORDER BY timestamp, id`).all() as Row[];
const sum = (k: 'input_tokens' | 'output_tokens' | 'cache_read_tokens' | 'cache_write_tokens') => rows().reduce((a, r) => a + r[k], 0);

describe('Codex 0.153 and later: a record per response', () => {
  test('splits input, cache reads and cache writes, and leaves the running totals alone', async () => {
    const t1 = { input: 10_000, cached: 6_000, written: 3_000, output: 500, reasoning: 200 };
    const t2 = { input: 12_000, cached: 10_000, output: 100 };
    rollout('10-00-00-s1', [
      meta('s1'), turn('gpt-6.2-sol'), limitsOnly(),
      record('s1', 'resp_1', t1), count(t1),
      record('s1', 'resp_2', t2), count({ input: 22_000, cached: 16_000, written: 3_000, output: 600, reasoning: 200 }, t2),
    ]);
    assert.equal((await ingest()).newEvents, 2);
    const [a, b] = rows();
    assert.deepEqual(
      [a!.id, a!.input_tokens, a!.cache_read_tokens, a!.cache_write_tokens, a!.output_tokens],
      ['codex:resp_1', 1_000, 6_000, 3_000, 500]
    );
    assert.deepEqual([b!.input_tokens, b!.cache_read_tokens, b!.output_tokens], [2_000, 10_000, 100]);
    // $2 in, $0.10 cached, $2.50 cache write, $10 out, per million.
    assert.equal(a!.estimated_cost_usd, 0.0151);
    assert.deepEqual(
      [a!.session_id, a!.source, a!.repo, a!.branch, a!.project_dir, a!.agent_id],
      ['s1', 'codex', 'example/atlas', 'feat/tiles', '/nowhere/atlas', null]
    );
  });

  test('a fork that copied its parent, a revert and a reviewer are each billed once', async () => {
    const first = record('s1', 'resp_1', { input: 1_000, output: 10 });
    const review = line('event_msg', {
      type: 'raw_response_completed', response_id: 'resp_g', token_usage: usage({ input: 400, output: 4 }),
      guardian: { parent_turn_id: 't', model: 'gpt-6-luna' },
    });
    rollout('10-00-00-s1', [meta('s1'), turn('gpt-6.2-sol'), first, review]);
    rollout('10-05-00-g1', [
      meta('g1', { session_id: 's1', source: { subagent: { other: 'guardian' } } }),
      record('g1', 'resp_g', { input: 400, output: 4 }, { session_id: 's1', model: 'gpt-6-luna' }),
    ]);
    rollout('10-10-00-s2', [meta('s2', { forked_from_id: 's1' }), meta('s1'), turn('gpt-6.2-sol'), first, record('s2', 'resp_2', { input: 2_000, output: 20 })]);
    rollout('10-20-00-s1_r1', [meta('s1'), turn('gpt-6.2-sol'), first, record('s1', 'resp_3', { input: 3_000, output: 30 })]);
    await ingest();
    assert.deepEqual(
      rows().map((r) => [r.id, r.session_id, r.agent_type]).sort(),
      [['codex:resp_1', 's1', null], ['codex:resp_2', 's2', null], ['codex:resp_3', 's1', null], ['codex:resp_g', 's1', 'guardian']]
    );
  });

  test("a subagent counts under its session, without the parent's copied totals", async () => {
    rollout('10-00-00-s1', [meta('s1'), record('s1', 'resp_1', { input: 1_000, output: 10 }), count({ input: 1_000, output: 10 })]);
    rollout('10-01-00-a1', [
      meta('a1', { session_id: 's1', parent_thread_id: 's1', agent_role: 'explorer', source: { subagent: { thread_spawn: { parent_thread_id: 's1', depth: 1 } } } }),
      count({ input: 1_000, output: 10 }),
      record('a1', 'resp_2', { input: 500, output: 5 }, { session_id: 's1' }),
      count({ input: 1_500, output: 15 }, { input: 500, output: 5 }),
    ]);
    await ingest();
    assert.equal(sum('input_tokens'), 1_500);
    const agent = rows().find((r) => r.id === 'codex:resp_2')!;
    assert.deepEqual([agent.session_id, agent.agent_id, agent.agent_type], ['s1', 'a1', 'explorer']);
  });

  test('the model comes from the turn when a record names none, and the tier from the settings', async () => {
    rollout('10-00-00-s1', [
      meta('s1'), turn('gpt-6.1-terra'), settings('priority'), record('s1', 'resp_1', { input: 1_000_000 / 10, output: 0 }, { model: undefined }),
      settings(), record('s1', 'resp_2', { input: 100_000, output: 0 }, { model: undefined }),
    ]);
    await ingest();
    assert.deepEqual(rows().map((r) => [r.model, r.speed, r.estimated_cost_usd]), [['gpt-6.1-terra', 'fast', 0.2], ['gpt-6.1-terra', null, 0.1]]);
  });
});

describe('Codex before 0.153: running totals', () => {
  test('bills the change in the total, once for each total', async () => {
    rollout('10-00-00-s1', [
      old('s1'), turn('gpt-5.4'), limitsOnly(),
      count({ input: 1_000, cached: 200, output: 50, reasoning: 20 }),
      count({ input: 1_000, cached: 200, output: 50, reasoning: 20 }), // repeated with new limits
      count({ input: 3_000, cached: 1_200, output: 90, reasoning: 30 }, { input: 2_000, cached: 1_000, output: 40, reasoning: 10 }),
    ]);
    await ingest();
    assert.equal(rows().length, 2);
    assert.deepEqual([sum('input_tokens'), sum('cache_read_tokens'), sum('output_tokens')], [1_800, 1_200, 90]);
    assert.deepEqual([rows()[0]!.model, rows()[0]!.session_id], ['gpt-5.4', 's1']);
  });

  test('a total set back by a full context window starts again from zero', async () => {
    rollout('10-00-00-s1', [
      old('s1'), turn('gpt-5.4'),
      count({ input: 1_000, output: 50 }),
      count({ input: 0, output: 0, total: 258_400 }),
      count({ input: 700, output: 7, total: 259_107 }, { input: 700, output: 7 }),
    ]);
    await ingest();
    assert.deepEqual([sum('input_tokens'), sum('output_tokens')], [1_700, 57]);
  });

  test("a fork's copied opening isn't billed again; what follows is, even when it matches a sibling's", async () => {
    const one = count({ input: 1_000, output: 10 });
    const two = count({ input: 2_000, output: 20 }, { input: 1_000, output: 10 });
    rollout('10-00-00-s1', [old('s1'), turn('gpt-5.4'), one, two]);
    const child = [turn('gpt-5.4'), one, count({ input: 1_500, output: 15 }, { input: 500, output: 5 })];
    rollout('10-10-00-s2', [old('s2', { forked_from_id: 's1' }), old('s1'), ...child]);
    rollout('10-20-00-s3', [old('s3', { forked_from_id: 's1' }), old('s1'), ...child]);
    await ingest();
    const by = (s: string) => rows().filter((r) => r.session_id === s).reduce((a, r) => a + r.input_tokens, 0);
    assert.deepEqual([by('s1'), by('s2'), by('s3')], [2_000, 500, 500]);
  });

  test("a fork that carries on its parent's total without copying it bills only its own", async () => {
    rollout('10-00-00-s2', [old('s2', { forked_from_id: 'gone' }), turn('gpt-5.4'), count({ input: 9_000, output: 90 }, { input: 1_000, output: 10 })]);
    await ingest();
    assert.equal(sum('input_tokens'), 1_000);
  });

  test('an old session a newer Codex resumed moves from totals to records without a gap or an overlap', async () => {
    rollout('10-00-00-s1', [
      old('s1'), turn('gpt-5.4'), count({ input: 1_000, output: 10 }),
      count({ input: 1_000, output: 10 }),
      record('s1', 'resp_9', { input: 2_000, output: 20 }), count({ input: 3_000, output: 30 }, { input: 2_000, output: 20 }),
    ]);
    await ingest();
    assert.deepEqual([rows().length, sum('input_tokens'), sum('output_tokens')], [2, 3_000, 30]);
  });

  test('a subagent that named only its parent counts under the parent', async () => {
    rollout('10-00-00-a1', [old('a1', { source: { subagent: { thread_spawn: { parent_thread_id: 's1', depth: 1, agent_role: 'worker' } } } }), turn('gpt-5.4'), count({ input: 100, output: 1 })]);
    await ingest();
    assert.deepEqual([rows()[0]!.session_id, rows()[0]!.agent_id, rows()[0]!.agent_type], ['s1', 'a1', 'worker']);
  });
});

describe('Codex files', () => {
  test('reads a file again only when it changes, and waits for a line still being written', async () => {
    const path = rollout('10-00-00-s1', [meta('s1'), record('s1', 'resp_1', { input: 100, output: 1 })]);
    assert.deepEqual(await ingest(), { newEvents: 1, sessionsTouched: 1, filesRead: 1, filesFailed: 0 });
    assert.equal((await ingest()).filesRead, 0);
    const next = record('s1', 'resp_2', { input: 200, output: 2 });
    appendFileSync(path, next.slice(0, 200));
    assert.equal((await ingest()).newEvents, 0);
    appendFileSync(path, next.slice(200) + '\n');
    assert.equal((await ingest()).newEvents, 1);
    assert.equal(sum('input_tokens'), 300);
  });

  test('archiving or compressing a session adds nothing, and a compressed one is read', async () => {
    const zstd = (zlib as unknown as { zstdCompressSync?: (b: Buffer) => Buffer }).zstdCompressSync!;
    const path = rollout('10-00-00-s1', [meta('s1'), record('s1', 'resp_1', { input: 100, output: 1 })]);
    await ingest();
    const archived = join(home, 'archived_sessions', 'rollout-2026-12-01T10-00-00-s1.jsonl');
    mkdirSync(dirname(archived));
    renameSync(path, archived);
    assert.deepEqual((({ newEvents, filesRead }) => [newEvents, filesRead])(await ingest()), [0, 1]);
    const text = [meta('s2'), record('s2', 'resp_2', { input: 250, output: 2 })].join('\n') + '\n';
    writeFileSync(join(home, 'archived_sessions', 'rollout-2026-12-01T11-00-00-s2.jsonl.zst'), zstd(Buffer.from(text)));
    assert.equal((await ingest()).newEvents, 1);
    assert.equal(sum('input_tokens'), 350);
  });

  test('a damaged file is skipped and the rest still come in', async () => {
    rollout('09-00-00-s0', ['{"type":"token_usage_record"', 'not json']);
    mkdirSync(join(home, 'archived_sessions'));
    writeFileSync(join(home, 'archived_sessions', 'rollout-2026-12-01T09-30-00-bad.jsonl.zst'), 'not zstd');
    rollout('10-00-00-s1', [meta('s1'), record('s1', 'resp_1', { input: 100, output: 1 })]);
    const warn = console.warn;
    console.warn = () => {};
    try {
      const s = await ingest();
      assert.deepEqual([s.newEvents, s.filesFailed], [1, 1]);
    } finally {
      console.warn = warn;
    }
  });

  test('lists rollouts alone, and no Codex at all is nothing to do', async () => {
    writeFileSync(join(home, 'auth.json'), '{}');
    mkdirSync(join(home, 'sessions'));
    writeFileSync(join(home, 'sessions', 'auth.json'), '{}');
    assert.deepEqual(listRollouts(home), []);
    assert.equal((await ingest()).newEvents, 0);
    assert.deepEqual(listRollouts(join(home, 'missing')), []);
  });

  test('codexHome in the config wins over $CODEX_HOME', () => {
    assert.equal(codexHome(), home);
    writeFileSync(process.env.TOKENTRAIL_CONFIG!, JSON.stringify({ codexHome: '/elsewhere' }));
    resetConfigCache();
    assert.equal(codexHome(), '/elsewhere');
  });
});

describe('OpenAI rates', () => {
  const at = (model: string, prompt = 0, tier: string | null = null, day = '2026-12-30') => openAiRates(tier).resolve(model, day, prompt);
  const card = (r: ReturnType<typeof at>) => [r.card.input, r.card.cacheRead, r.card.cacheWrite5m, r.card.output];

  test('matches the pricing page, long-context tier included', () => {
    assert.deepEqual(card(at('gpt-6.3-astra')), [8, 0.4, 10, 40]);
    assert.deepEqual(card(at('gpt-6.3-astra', 272_000)), [8, 0.4, 10, 40]);
    assert.deepEqual(card(at('gpt-6.3-astra', 272_001)), [16, 0.8, 20, 60]);
    assert.deepEqual(card(at('gpt-5.3-codex', 300_000)), [1.75, 0.175, 1.75, 14]);
    assert.equal(at('openai/gpt-5.4-2026-03-05').match, 'exact');
  });

  test('applies the service tier, and Standard where the page lists none', () => {
    assert.deepEqual(card(at('gpt-5.5', 0, 'priority')), [12.5, 1.25, 12.5, 75]);
    assert.deepEqual(card(at('gpt-5.5', 300_000, 'fast')), [10, 1, 10, 45]);
    assert.deepEqual(card(at('gpt-6.1-sol', 0, 'flex')), [1, 0.05, 1.25, 5]);
    assert.deepEqual(card(at('gpt-6.2-sol', 0, 'flex')), [2, 0.1, 2.5, 10]);
    assert.equal(at('gpt-6.2-sol', 0, 'ultrafast', '2027-02-28').card.input, 6);
    assert.equal(at('gpt-6.2-sol', 0, 'ultrafast', '2027-03-01').card.input, 12);
  });

  test('an unlisted model borrows the nearest and says so; a local one is free', () => {
    const near = (m: string) => [at(m).pricedAs, at(m).match];
    assert.deepEqual(near('gpt-5.2-codex'), ['GPT-5.2', 'family']);
    assert.deepEqual(near('gpt-5'), ['GPT-5.1', 'family']);
    assert.deepEqual(near('gpt-5.1-codex-mini'), ['GPT-5.4 mini', 'family']);
    assert.deepEqual(near('gpt-6.4-astra'), ['GPT-6.3 Astra', 'family']);
    assert.deepEqual(near('gpt-5.10'), ['GPT-5.5', 'family']);
    assert.deepEqual(near('gpt-7'), ['GPT-6.2 Sol', 'family']);
    assert.deepEqual(near('codex-auto-review'), ['GPT-6.2 Sol', 'unknown']);
    assert.equal(at('gpt-oss:20b').match, 'free');
    assert.equal(at('qwen3-coder').card.input, 0);
  });

  test('a changed card reprices Codex rows alone', async () => {
    rollout('10-00-00-s1', [meta('s1'), record('s1', 'resp_1', { input: 100_000, output: 0 })]);
    await ingest();
    db.exec(`UPDATE usage_events SET estimated_cost_usd = 9`);
    db.exec(`INSERT INTO usage_events (id, session_id, timestamp, model, source, estimated_cost_usd) VALUES ('c', 'c', '2026-12-01T00:00:00Z', 'gpt-x', 'copilot', 5)`);
    assert.equal(repriceCodexEvents(db), 0); // the card hasn't changed
    db.exec(`UPDATE app_meta SET value = 'older' WHERE key = 'openai_rate_fingerprint'`);
    assert.equal(repriceCodexEvents(db), 1);
    assert.deepEqual(rows().map((r) => r.estimated_cost_usd).sort(), [0.2, 5]);
  });
});

describe('Codex on the pages', () => {
  beforeEach(async () => {
    rollout('10-00-00-s1', [
      meta('s1'), turn('gpt-6.2-sol'), record('s1', 'resp_1', { input: 100_000, cached: 50_000, written: 20_000, output: 1_000 }),
      record('s1', 'resp_2', { input: 100_000, output: 0 }, { model: 'gpt-6.4-astra' }),
    ]);
    await ingest();
  });

  test('is a source of its own in the filter, the report and the source split', () => {
    assert.deepEqual(presentScopes(db), ['all', 'codex']);
    const report = buildSourceReport(db, { sourceLabel: 'codex', sources: ['codex'], days: 7 });
    assert.deepEqual([report.branches[0]!.repo, report.branches[0]!.branch, report.branches[0]!.events], ['example/atlas', 'feat/tiles', 2]);
    assert.match(sourceReportLines(report).at(-1)!, /API-equivalent/);
    const usd = rows().reduce((a, r) => a + r.estimated_cost_usd, 0);
    const split = buildSources(db, { days: 2, claudeUsd: Math.round(usd * 100) / 100 + 3 });
    assert.deepEqual(split.sources.map((s) => [s.key, s.usd]), [['claude', 3], ['codex', Math.round(usd * 100) / 100]]);
  });

  test('its split reads through its own index', () => {
    const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT SUM(estimated_cost_usd) FROM usage_events WHERE source = 'codex' AND timestamp >= ?`).all('x') as Array<{ detail: string }>;
    assert.match(plan[0]!.detail, /idx_usage_events_codex/);
  });

  test("a session's receipt prices by OpenAI's card, and says what Codex leaves out", () => {
    const vm = buildSessionReceipt(db, 's1')!;
    assert.equal(vm.tool, 'codex');
    const call = vm.calls.find((c) => c.id === 'codex:resp_1')!;
    assert.equal(call.rate.pricedAs, 'GPT-6.2 Sol');
    const parts = Object.values(call.parts).reduce((a, n) => a + n, 0);
    assert.ok(Math.abs(parts - call.usd) < 1e-6);
    assert.match(renderCalls(vm), /not the conversation/);

    const page = buildSessionPage(db, vm)!;
    assert.equal(page.kinds.unsplitUsd, 0);
    assert.equal(page.figures.rebuilds, 0);
    const html = renderSessionPage({ page, receipt: vm, tab: 'calls', order: 'cost', all: false, trail: '' });
    assert.match(html, /Codex session/);
    assert.match(html, /not linked for Codex/);
    assert.doesNotMatch(html, /No commits|cache held throughout/);
    assert.match(html, /API-equivalent estimate at OpenAI/);
    assert.match(html, /Not linked/);
    assert.doesNotMatch(html, /After its last commit|>What it led to</);

    const found = buildCall(db, 's1', 'codex:resp_1')!;
    assert.match(renderCallDetail({ sessionId: 's1', sessionTitle: null, sessionTool: found.sessionTool, call: found.call, file: null, lines: [] }), /Codex/);
    assert.match(shippedKnowledge(db, ['s1'], []).commits!.reason, /these are Codex sessions/);
  });

  // The shape of a real 0.180.0 session: no git, a turn that failed before any
  // response, then one that worked on another model.
  test('a failed turn adds nothing, and a session outside a repo goes by its folder', async () => {
    rollout('11-00-00-s9', [
      meta('s9', { git: undefined, cwd: '/nowhere/loose', source: 'vscode' }),
      turn('gpt-5.4', '/nowhere/loose'), line('event_msg', { type: 'task_complete', turn_id: 't', error: { message: 'made up' } }),
      settings('default'), turn('gpt-5.6-luna', '/nowhere/loose'),
      record('s9', 'resp_9', { input: 17_000, output: 30 }, { model: 'gpt-5.6-luna' }), count({ input: 17_000, output: 30 }),
    ]);
    assert.equal((await ingest()).newEvents, 1);
    const r = rows().find((x) => x.session_id === 's9')!;
    assert.deepEqual([r.model, r.repo, r.speed, r.estimated_cost_usd], ['gpt-5.6-luna', null, null, 0.003436]);
    const report = buildSourceReport(db, { sourceLabel: 'codex', sources: ['codex'], days: 7 });
    assert.match(sourceReportLines(report).join('\n'), /\/nowhere\/loose · \(none\)/);
  });

  test('a model with no price of its own is reported', () => {
    assert.deepEqual(unpricedModels(db, NOW), [{ model: 'gpt-6.4-astra', calls: 1, pricedAs: 'GPT-6.3 Astra', openai: true }]);
  });
});
