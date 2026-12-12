// A session's turns: the prompts ingest keeps (scan v9), the title Claude
// Code gives a session, and how calls are matched to the prompt before them.
import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { _setDbForTest } from '../src/db/db.js';
import { runIngest } from '../src/commands/ingest.js';
import { PROMPT_MAX, scanSessionFile, typedPrompt } from '../src/services/jsonl-reader.js';
import { indexTurns, loadPrompts, type SessionPrompt } from '../src/dashboard/data/session-turns.js';

const usage = (id: string, ts: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    type: 'assistant', timestamp: ts, sessionId: 'sess-1', ...extra,
    message: { id, model: 'claude-sonnet-4-6', usage: { input_tokens: 10, output_tokens: 5 } },
  }) + '\n';
const prompt = (promptId: string | null, ts: string, content: unknown, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    type: 'user', timestamp: ts, sessionId: 'sess-1', uuid: `u-${ts}`, ...(promptId ? { promptId } : {}), ...extra,
    message: { role: 'user', content },
  }) + '\n';
const aiTitle = (t: string) => JSON.stringify({ type: 'ai-title', aiTitle: t, sessionId: 'sess-1' }) + '\n';

describe('typedPrompt', () => {
  test('keeps what was typed, and nothing a tool or the harness wrote', () => {
    assert.deepEqual(typedPrompt({ content: 'Fix the  login\nredirect' }), { text: 'Fix the login redirect' });
    assert.deepEqual(typedPrompt({ content: [{ type: 'text', text: 'Add tags' }] }), { text: 'Add tags' });
    // A tool's result rides on a user record too: it isn't a prompt, even
    // with a hook's text riding along beside it.
    assert.equal(typedPrompt({ content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] }), null);
    assert.equal(
      typedPrompt({ content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }, { type: 'text', text: 'Lint passed on save.' }] }),
      null
    );
    assert.equal(typedPrompt({ content: '<local-command-stdout>done</local-command-stdout>' }), null);
    assert.equal(typedPrompt({ content: [{ type: 'text', text: '[Request interrupted by user]' }] }), null);
    assert.equal(typedPrompt({ content: 42 }), null);
    assert.equal(typedPrompt(null), null);
  });

  test('a slash command is its name and arguments; a hook reminder is left out', () => {
    assert.deepEqual(
      typedPrompt({ content: '<command-name>/review</command-name><command-message>review</command-message><command-args>PR 12</command-args>' }),
      { text: '/review PR 12' }
    );
    assert.deepEqual(typedPrompt({ content: '<command-name>/clear</command-name>' }), { text: '/clear' });
    assert.deepEqual(typedPrompt({ content: 'Ship it <system-reminder>be careful</system-reminder>' }), { text: 'Ship it' });
  });

  test('an image with no words is a prompt with no text; a long one is cut', () => {
    assert.deepEqual(typedPrompt({ content: [{ type: 'image', source: {} }] }), { text: null });
    assert.equal(typedPrompt({ content: [] }), null);
    const long = typedPrompt({ content: 'x'.repeat(PROMPT_MAX * 2) })!;
    assert.equal(long.text!.length, PROMPT_MAX);
    assert.ok(long.text!.endsWith('…'));
  });
});

describe('scanning a transcript for turns and its title', () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tt-turns-scan-'));
    mkdirSync(join(dir, '-tmp-proj'));
    file = join(dir, '-tmp-proj', 'sess-1.jsonl');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test('each typed prompt in the main thread, and the last title given', async () => {
    writeFileSync(
      file,
      prompt('p1', '2026-07-01T10:00:00Z', 'Build the thing') +
        usage('msg_1', '2026-07-01T10:00:05Z') +
        aiTitle('Build a thing') +
        // A tool's result shares the turn's promptId: not a new prompt.
        prompt('p1', '2026-07-01T10:00:06Z', [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }]) +
        // A subagent's brief, the harness's own lines, and the transcript-only
        // copy are no one's prompt.
        prompt('p9', '2026-07-01T10:00:07Z', 'Search the repo', { isSidechain: true }) +
        prompt('p8', '2026-07-01T10:00:08Z', 'Caveat: …', { isMeta: true }) +
        prompt('p7', '2026-07-01T10:00:09Z', 'Copy', { isVisibleInTranscriptOnly: true }) +
        // No promptId: the record's own uuid stands in.
        prompt(null, '2026-07-01T10:05:00Z', 'Now test it') +
        usage('msg_2', '2026-07-01T10:05:04Z') +
        aiTitle('Build and test a thing')
    );
    const scan = await scanSessionFile(file, 0, () => {});
    assert.deepEqual(
      scan.turns.map((t) => [t.promptId, t.at, t.prompt]),
      [
        ['p1', '2026-07-01T10:00:00Z', 'Build the thing'],
        ['u-2026-07-01T10:05:00Z', '2026-07-01T10:05:00Z', 'Now test it'],
      ]
    );
    assert.equal(scan.aiTitle, 'Build and test a thing');
  });

  test('a transcript with no title record has none', async () => {
    writeFileSync(file, prompt('p1', '2026-07-01T10:00:00Z', 'Hi') + usage('msg_1', '2026-07-01T10:00:02Z'));
    assert.equal((await scanSessionFile(file, 0, () => {})).aiTitle, null);
  });
});

describe('ingest keeps turns and the session title', () => {
  let dir: string;
  let file: string;
  let db: Database.Database;
  const saved = { config: process.env.CLAUDE_CONFIG_DIR, logs: process.env.TRACKER_LOG_DIR };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tt-turns-ingest-'));
    mkdirSync(join(dir, 'projects', '-tmp-proj'), { recursive: true });
    mkdirSync(join(dir, 'hooks'));
    file = join(dir, 'projects', '-tmp-proj', 'sess-1.jsonl');
    process.env.CLAUDE_CONFIG_DIR = dir;
    process.env.TRACKER_LOG_DIR = join(dir, 'hooks');
    db = new Database(':memory:');
    runMigrations(db);
    _setDbForTest(db);
  });
  afterEach(() => {
    _setDbForTest(null);
    db.close();
    rmSync(dir, { recursive: true, force: true });
    for (const [k, v] of [['CLAUDE_CONFIG_DIR', saved.config], ['TRACKER_LOG_DIR', saved.logs]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const turns = () => db.prepare(`SELECT session_id AS s, prompt_id AS id, at, prompt FROM session_turns ORDER BY at`).all();
  const title = () => (db.prepare(`SELECT ai_title AS t FROM sessions WHERE session_id = 'sess-1'`).get() as { t: string | null } | undefined)?.t;

  test('rows land once, and a re-read neither doubles them nor drops the title', async () => {
    writeFileSync(file, prompt('p1', '2026-07-01T10:00:00Z', 'Build it') + usage('msg_1', '2026-07-01T10:00:05Z') + aiTitle('Build it'));
    await runIngest();
    assert.deepEqual(turns(), [{ s: 'sess-1', id: 'p1', at: '2026-07-01T10:00:00Z', prompt: 'Build it' }]);
    assert.equal(title(), 'Build it');

    // A full re-read (a new scan version does this) of the same file.
    db.prepare(`UPDATE ingest_file_state SET scan_version = 0`).run();
    await runIngest();
    assert.equal(turns().length, 1);

    // More of the session: a tail read sees the new prompt and title only.
    writeFileSync(
      file,
      prompt('p1', '2026-07-01T10:00:00Z', 'Build it') + usage('msg_1', '2026-07-01T10:00:05Z') + aiTitle('Build it') +
        prompt('p2', '2026-07-01T10:09:00Z', 'Test it') + usage('msg_2', '2026-07-01T10:09:03Z') + aiTitle('Build and test it')
    );
    await runIngest();
    assert.deepEqual(turns().map((t) => (t as { id: string }).id), ['p1', 'p2']);
    assert.equal(title(), 'Build and test it');

    // A tail with no title record keeps the stored one.
    writeFileSync(
      file,
      prompt('p1', '2026-07-01T10:00:00Z', 'Build it') + usage('msg_1', '2026-07-01T10:00:05Z') + aiTitle('Build it') +
        prompt('p2', '2026-07-01T10:09:00Z', 'Test it') + usage('msg_2', '2026-07-01T10:09:03Z') + aiTitle('Build and test it') +
        usage('msg_3', '2026-07-01T10:10:00Z')
    );
    await runIngest();
    assert.equal(title(), 'Build and test it');
  });
});

describe('matching calls to turns', () => {
  const p = (promptId: string, at: string, text: string | null = promptId): SessionPrompt => ({ promptId, at, atMs: Date.parse(at), prompt: text });
  const ms = (iso: string) => Date.parse(iso);

  test('a call belongs to the last prompt at or before it; turns are numbered among those with calls', () => {
    const prompts = [p('a', '2026-07-01T10:00:00Z'), p('model', '2026-07-01T10:01:00Z'), p('b', '2026-07-01T10:02:00Z')];
    const calls = [
      ms('2026-07-01T09:59:00Z'), // before any prompt on record
      ms('2026-07-01T10:00:00Z'), // the same instant as the prompt: its turn
      ms('2026-07-01T10:00:30Z'),
      ms('2026-07-01T10:03:00Z'),
      ms('2026-07-01T10:02:10Z'), // out of order: matched all the same
    ];
    const { spans, turnOfCall } = indexTurns(prompts, calls);
    // "model" made no call, so it has no number and "b" is turn 2.
    assert.deepEqual(spans.map((s) => [s.n, s.prompt?.promptId ?? null]), [[0, null], [1, 'a'], [2, 'b']]);
    assert.deepEqual(turnOfCall, [0, 1, 1, 2, 2]);
  });

  test('with no calls before the first prompt there is no turn 0', () => {
    const { spans } = indexTurns([p('a', '2026-07-01T10:00:00Z')], [ms('2026-07-01T10:00:01Z')]);
    assert.deepEqual(spans.map((s) => s.n), [1]);
  });

  test('prompts load in time order, ties by id, unreadable times left out', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    const ins = db.prepare(`INSERT INTO session_turns (session_id, prompt_id, at, prompt) VALUES ('s', ?, ?, ?)`);
    ins.run('z', '2026-07-01T10:00:00Z', 'second by id');
    ins.run('a', '2026-07-01T10:00:00Z', 'first by id');
    ins.run('x', 'not a time', 'dropped');
    ins.run('m', '2026-07-01T09:00:00.000Z', 'earliest');
    assert.deepEqual(loadPrompts(db, 's').map((r) => r.promptId), ['m', 'a', 'z']);
  });
});

// The README promises the prompt text stays on your Mac: only the dashboard's
// session page shows it, and no export, sync, MCP tool or LLM call reads it.
// Hold the code to that: only these files may name the table, the column, or
// the modules that read them.
describe('who may read your prompts', () => {
  const src = new URL('../src/', import.meta.url);
  const files = (readdirSync(src, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts')).map((f) => f.split('\\').join('/'));
  const naming = (re: RegExp) => files.filter((f) => re.test(readFileSync(new URL(f, src), 'utf8'))).sort();

  test('the stored prompts and title: written by ingest, read by the session page alone', () => {
    assert.deepEqual(naming(/\bsession_turns\b/), [
      'commands/ingest.ts', 'dashboard/data/session-turns.ts', 'db/schema.ts', 'demo/ledger.ts',
    ]);
    assert.deepEqual(naming(/\bai_title\b/), [
      'commands/ingest.ts', 'dashboard/data/session-page.ts', 'db/migrations.ts', 'demo/ledger.ts',
    ]);
  });

  test('the modules that read them are used by the dashboard alone', () => {
    const users = naming(/from '[^']*session-(turns|page)\.js'/);
    // render/turn-chart.ts puts the start of each prompt in the turn chart's
    // card, on the same session page.
    assert.deepEqual(users, [
      'dashboard/data/receipt.ts', 'dashboard/data/session-page.ts', 'dashboard/render/session-page.ts',
      'dashboard/render/turn-chart.ts', 'dashboard/server.ts',
    ]);
    for (const f of users) assert.match(f, /^dashboard\//, `${f} reads the stored prompts`);
  });
});
