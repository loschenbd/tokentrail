import { after, afterEach, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type DatabaseType from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { closeDb, getDb } from '../src/db/db.js';
import { _setSettingsDirForTest } from '../src/lib/settings.js';
import { DEMO_HIDDEN_PATTERN, seedDemoLedger, writeDemoTranscripts } from '../src/demo/ledger.js';
import { claudeProjectsDir, listSessionFiles } from '../src/services/jsonl-reader.js';
import { runIngest } from '../src/commands/ingest.js';
import { runRollup } from '../src/commands/rollup.js';
import {
  buildFirstLook,
  ledgerIsEmpty,
  pickFact,
  runBackfillChild,
  runWelcome,
  type Backfill,
  type WelcomeDeps,
} from '../src/commands/welcome.js';
import type { SetupContext } from '../src/lib/setup-steps.js';
import type { Prompt } from '../src/commands/setup.js';

// Each test's temp folder, removed when the file is done.
const roots: string[] = [];
const tempDir = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  roots.push(d);
  return d;
};
after(() => {
  for (const d of roots) rmSync(d, { recursive: true, force: true });
});

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3') as typeof DatabaseType;
const DAY = 86_400_000;

type World = { root: string; claude: string; files: string[]; dbPath: string; settings: string };

/** Demo transcripts (file times = each file's last call) and an empty ledger. */
function world(opts: { daysAgo?: number; hidden?: boolean; transcripts?: boolean } = {}): World {
  const root = tempDir('tt-welcome-');
  const claude = join(root, 'claude');
  const settings = join(root, 'settings');
  mkdirSync(join(claude, 'projects'), { recursive: true });
  mkdirSync(settings, { recursive: true });
  writeFileSync(
    join(settings, 'settings.json'),
    JSON.stringify({ hiddenProjects: opts.hidden === false ? [] : [DEMO_HIDDEN_PATTERN], llm: { backend: 'none' }, pricing: { autoRefresh: false } })
  );
  _setSettingsDirForTest(settings);
  if (opts.transcripts !== false) {
    const seed = new Database(':memory:');
    runMigrations(seed);
    const at = new Date(Date.now() - (opts.daysAgo ?? 0) * DAY);
    seedDemoLedger(seed, { now: at });
    writeDemoTranscripts(seed, claude, { now: at, mtimes: true });
    seed.close();
  }
  const dbPath = join(root, 'tracker.db');
  process.env.TRACKER_DB_PATH = dbPath;
  // Anything that lists transcripts itself (the background read) lists these.
  process.env.CLAUDE_CONFIG_DIR = claude;
  closeDb();
  // A test that lists the real ~/.claude/projects would read this Mac's own transcripts.
  assert.equal(claudeProjectsDir(), join(claude, 'projects'), 'not isolated from the real transcripts');
  return { root, claude, files: listSessionFiles(join(claude, 'projects')), dbPath, settings };
}

const noInstall = (): never => {
  throw new Error('an installer ran');
};

function deps(w: World, extra: Partial<WelcomeDeps> = {}): WelcomeDeps & { lines: string[] } {
  const lines: string[] = [];
  const ctx: SetupContext = {
    home: join(w.root, 'home'),
    cwd: w.root,
    repoRoot: process.cwd(),
    bin: 'tokentrail',
    settingsDir: w.settings,
    run: () => {
      throw new Error('ran a command');
    },
    install: { daemon: noInstall, app: noInstall, skills: noInstall, hook: noInstall },
  };
  return {
    lines,
    out: (l) => lines.push(l),
    listFiles: () => listSessionFiles(join(w.claude, 'projects')),
    setupContext: async () => ctx,
    sourceLabel: 'the test folder',
    startBackfill: () => {
      throw new Error('started a background read');
    },
    ...extra,
  };
}

const fakeBackfill = (onStart: () => void = () => {}) => {
  const calls = { started: 0, detached: 0 };
  const start = (): Backfill => {
    calls.started++;
    onStart();
    return {
      status: () => ({ done: 3, total: 10, finished: false, failed: false }),
      detach: () => void calls.detached++,
    };
  };
  return { calls, start };
};

const sessionOf = (file: string): string => basename(file, '.jsonl');

let restoreLog: () => void = () => {};
beforeEach(() => {
  const log = console.log;
  console.log = () => {};
  restoreLog = () => (console.log = log);
});
afterEach(() => {
  restoreLog();
  closeDb();
  _setSettingsDirForTest(null);
  delete process.env.TRACKER_DB_PATH;
  delete process.env.CLAUDE_CONFIG_DIR;
});

describe('pickFact', () => {
  const base = { total: 100, cacheBase: 100, idleShortWrite: 0, cacheRead: 40, mainline: 0, subagents: 0 };

  test('cache rewrites after short pauses come first, from 5%', () => {
    assert.match(pickFact({ ...base, idleShortWrite: 5, mainline: 90 })!, /^\$5\.00 \(5%\) went to rewriting the context/);
    assert.doesNotMatch(pickFact({ ...base, idleShortWrite: 4.9 })!, /rewriting/);
  });

  test('then work on main, from 25%; then subagents, from 20%', () => {
    assert.match(pickFact({ ...base, mainline: 25, subagents: 50 })!, /^25% \(\$25\.00\) was spent on main or master/);
    assert.match(pickFact({ ...base, mainline: 24, subagents: 20 })!, /^20% \(\$20\.00\) was spent by subagents/);
  });

  test('cache reads otherwise; nothing for an empty week', () => {
    assert.match(pickFact(base)!, /^40% \(\$40\.00\) was cache reads/);
    assert.equal(pickFact({ ...base, total: 0 }), null);
  });
});

describe('the first run', () => {
  test('shows the last 7 days before the rest of the history is read', async () => {
    const w = world();
    const cutoff = Date.now() - 7 * DAY;
    const older = w.files.filter((f) => statSync(f).mtimeMs < cutoff && !f.includes('/subagents/'));
    assert.ok(older.length > 0 && older.length < w.files.length, `fixture needs both old and recent files (${older.length}/${w.files.length})`);
    let unreadAtStart = -1;
    const bf = fakeBackfill(() => {
      const db = getDb();
      unreadAtStart = older.filter(
        (f) => !(db.prepare('SELECT 1 FROM usage_events WHERE session_id = ? LIMIT 1').get(sessionOf(f)))
      ).length;
    });
    const d = deps(w, { startBackfill: bf.start });
    const result = await runWelcome({ setup: 'none' }, d);
    assert.ok(result.look && result.look.totalUsd > 0, 'no figure shown');
    assert.equal(bf.calls.started, 1, 'no background read for the older files');
    assert.equal(unreadAtStart, older.length, 'older history was read before the figure was shown');
    const text = d.lines.join('\n');
    assert.match(text, /Reading the last 7 days: \d+ of \d+ transcript files/);
    assert.match(text, /^Last 7 days \(.+\): \$[\d,]+\.\d\d estimated$/m);
    assert.ok(text.indexOf('estimated') < text.indexOf('in the background'), 'figure not shown first');
    assert.equal(bf.calls.detached, 1, 'did not let go of the background read');
  });

  test("the week's figures don't change once the rest is read", async () => {
    const w = world();
    const d = deps(w, { startBackfill: fakeBackfill().start });
    const result = await runWelcome({ setup: 'none' }, d);
    await runBackfillChild();
    const after = buildFirstLook(getDb(), { from: result.look!.from, to: result.look!.to, hidden: [DEMO_HIDDEN_PATTERN], now: new Date() });
    assert.ok(Math.abs(after.totalUsd - result.look!.totalUsd) < 1e-9, `${after.totalUsd} after vs ${result.look!.totalUsd} shown`);
    assert.equal(after.sessions, result.look!.sessions);
  });

  test('the background read covers every file', async () => {
    const w = world();
    await runWelcome({ setup: 'none' }, deps(w, { startBackfill: fakeBackfill().start }));
    await runBackfillChild();
    const db = getDb();
    const missing = w.files
      .filter((f) => !f.includes('/subagents/'))
      .filter((f) => !db.prepare('SELECT 1 FROM usage_events WHERE session_id = ? LIMIT 1').get(sessionOf(f)));
    assert.deepEqual(missing, []);
  });

  test('hidden projects stay out of the figures', async () => {
    const shown = await runWelcome({ setup: 'none' }, deps(world({ hidden: true }), { startBackfill: fakeBackfill().start }));
    closeDb();
    const all = await runWelcome({ setup: 'none' }, deps(world({ hidden: false }), { startBackfill: fakeBackfill().start }));
    assert.ok(all.look!.totalUsd > shown.look!.totalUsd, 'the hidden project was counted');
  });

  test('names the projects and features, and one thing worth knowing', async () => {
    const d = deps(world(), { startBackfill: fakeBackfill().start });
    await runWelcome({ setup: 'none' }, d);
    const text = d.lines.join('\n');
    assert.match(text, /^ {2}Projects$/m);
    assert.match(text, /^ {2}Worth knowing: .+/m);
    assert.match(text, /\d+ sessions? across \d+ projects?\./);
  });

  test('nothing in the last 7 days: reads everything now and shows the latest active week', async () => {
    const w = world({ daysAgo: 21 });
    const d = deps(w); // startBackfill throws if called
    const result = await runWelcome({ setup: 'none' }, d);
    assert.ok(result.look && result.look.totalUsd > 0, 'no figure');
    assert.equal(result.backfill, 'none');
    const text = d.lines.join('\n');
    assert.match(text, /^Nothing in the last 7 days\. Reading all \d+ transcript files…$/m);
    assert.match(text, /^Your latest week with Claude Code \(/m);
    const last = new Date(Date.now() - 21 * DAY);
    const lastDay = `${last.getFullYear()}-${String(last.getMonth() + 1).padStart(2, '0')}-${String(last.getDate()).padStart(2, '0')}`;
    assert.ok(result.look.to <= lastDay, `window ends ${result.look.to}, after the last session (${lastDay})`);
  });

  test('no transcripts: says so, points at the demo, and opens no ledger', async () => {
    const w = world({ transcripts: false });
    const d = deps(w);
    const result = await runWelcome({ setup: 'ask', backfill: 'background' }, d);
    assert.equal(result.look, null);
    assert.match(d.lines.join('\n'), /No Claude Code transcripts in the test folder yet/);
    assert.match(d.lines.join('\n'), /tokentrail demo --first-run/);
    assert.equal(existsSync(w.dbPath), false, 'created a ledger with nothing to put in it');
  });

  test('foreground read: one pass, no child', async () => {
    const d = deps(world());
    const result = await runWelcome({ setup: 'none', backfill: 'foreground' }, d);
    assert.equal(result.backfill, 'foreground');
    assert.match(d.lines.join('\n'), /The ledger now covers all of your history\./);
  });
});

describe('the set-up steps after it', () => {
  const never: Prompt = {
    ask: async () => {
      throw new Error('asked a question');
    },
    close: () => {},
  };

  test('list mode names each step and asks nothing', async () => {
    const d = deps(world(), { startBackfill: fakeBackfill().start, prompt: never });
    const result = await runWelcome({ setup: 'list' }, d);
    assert.deepEqual(result.applied, []);
    const text = d.lines.join('\n');
    assert.match(text, /^Set-up steps, none applied yet:$/m);
    assert.match(text, /Background daemon +tokentrail setup daemon/);
    assert.match(text, /^Nothing changed outside Tokentrail's ledger\.$/m);
  });

  test('ask mode: the background progress comes before each question, and no means nothing installed', async () => {
    const w = world();
    const asked: string[] = [];
    const prompt: Prompt = { ask: async (q) => (asked.push(q), 'n'), close: () => {} };
    const d = deps(w, { startBackfill: fakeBackfill().start, prompt });
    const home = join(w.root, 'home');
    const result = await runWelcome({ setup: 'ask' }, d);
    assert.deepEqual(result.applied, []);
    assert.ok(asked.length >= 3, `only ${asked.length} questions`);
    const text = d.lines.join('\n');
    assert.equal(text.match(/^Background read: 3 of 10 files\.$/gm)?.length, asked.length, 'progress not shown before each question');
    assert.match(text, /It keeps going after this exits\.$/m);
    assert.equal(existsSync(home) ? readdirSync(home).length : 0, 0, 'wrote into the home folder');
  });
});

describe('bare tokentrail', () => {
  test('counts a missing or empty ledger as a first run, and a filled one as not', async () => {
    const w = world();
    assert.equal(await ledgerIsEmpty(), true, 'no ledger file');
    getDb();
    assert.equal(await ledgerIsEmpty(), true, 'empty ledger');
    await runIngest({ files: w.files.slice(0, 5) });
    await runRollup({ cluster: false });
    assert.equal(await ledgerIsEmpty(), false, 'ledger with usage');
  });
});
