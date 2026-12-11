import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import type DatabaseType from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { _setDbForTest } from '../src/db/db.js';
import { _setSettingsDirForTest } from '../src/lib/settings.js';
import { csvCell, toCsv } from '../src/lib/output-format.js';
import { runReport } from '../src/commands/report.js';
import { runSessions } from '../src/commands/sessions.js';
import { runAgents } from '../src/commands/agents.js';
import { runContext } from '../src/commands/context.js';
import { runLimits } from '../src/commands/limits.js';
import { listAnomalies } from '../src/commands/anomaly.js';
import { showCommits } from '../src/commands/commits.js';
import { showPrs } from '../src/commands/prs.js';
import { runBudget } from '../src/commands/budget.js';
import { captureStdout, hiddenSettingsDir, seedLedger, SESSION_TITLES } from './fixtures/spend-ledger.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3') as typeof DatabaseType;

type Envelope = { schema: string; estimated: boolean; note: string; generatedAt: string; hiddenProjectPatterns: number } & Record<string, unknown>;

function parseEnvelope(out: string, command: string): Envelope {
  const j = JSON.parse(out) as Envelope;
  assert.equal(j.schema, `tokentrail.${command}.v1`);
  assert.equal(j.estimated, true);
  assert.match(j.note, /estimated/);
  assert.ok(!Number.isNaN(Date.parse(j.generatedAt)));
  return j;
}

/** Split a CSV document into its comment line, header and data lines (rows here hold no newlines). */
function csvParts(out: string): { comment: string; header: string[]; rows: string[][] } {
  const lines = out.trimEnd().split('\n');
  return {
    comment: lines[0]!,
    header: lines[1]!.split(','),
    rows: lines.slice(2).map((l) => l.split(',')),
  };
}

function assertCsvComment(comment: string): void {
  assert.match(comment, /^# /);
  assert.match(comment, /estimated/);
}

describe('--json / --csv on the reporting commands', () => {
  let db: DatabaseType.Database;
  let settingsDir: string;

  before(async () => {
    db = new Database(':memory:');
    runMigrations(db);
    await seedLedger(db);
    _setDbForTest(db);
    settingsDir = hiddenSettingsDir();
    _setSettingsDirForTest(settingsDir);
  });

  after(() => {
    _setDbForTest(null);
    _setSettingsDirForTest(null);
    db.close();
    rmSync(settingsDir, { recursive: true, force: true });
  });

  test('report --json: versioned envelope, features, hidden projects left out', async () => {
    const j = parseEnvelope(await captureStdout(() => runReport({ days: 7, format: 'json' })), 'report');
    assert.equal(j.hiddenProjectPatterns, 1);
    assert.equal(j.mode, 'features');
    const features = j.features as Array<{ featureKey: string; costUsd: number; branches: string[] }>;
    assert.deepEqual(features.map((f) => f.featureKey), ['alpha']);
    assert.equal(features[0]!.costUsd, 8.25);
    assert.deepEqual(features[0]!.branches, ['feat/alpha']);
    assert.equal((j.totals as { costUsd: number }).costUsd, 8.25);
  });

  test('text output leaves hidden projects out too, and says so', async () => {
    const report = await captureStdout(() => runReport({ days: 7 }));
    assert.match(report, /Alpha feature/);
    assert.doesNotMatch(report, /Quiet feature/);
    assert.match(report, /Hidden projects left out \(1 pattern in settings\.json\)\./);

    const sessions = await captureStdout(() => runSessions({ top: 10 }));
    assert.doesNotMatch(sessions, /sess-qui/);
    assert.doesNotMatch(sessions, /quiet lab/);
    assert.match(sessions, /Hidden projects left out/);

    const anomalies = await captureStdout(() => listAnomalies());
    assert.doesNotMatch(anomalies, /quiet —/);
    assert.match(anomalies, /Hidden projects left out/);

    for (const out of [await captureStdout(() => runAgents({ days: 7 })), await captureStdout(() => runContext({ days: 7 }))]) {
      assert.match(out, /Hidden projects left out/);
    }
  });

  test('report --csv: comment line, header row, one row per feature', async () => {
    const { comment, header, rows } = csvParts(await captureStdout(() => runReport({ days: 7, format: 'csv' })));
    assertCsvComment(comment);
    assert.deepEqual(header, ['feature_key', 'feature_name', 'cost_usd', 'sessions', 'branch_count', 'branches']);
    // sessions is the sum of per-day session counts (3 today + 1 yesterday), as the text table shows.
    assert.deepEqual(rows, [['alpha', 'Alpha feature', '8.25', '4', '1', 'feat/alpha']]);
  });

  test('report --source copilot --json carries the model breakdown', async () => {
    const j = parseEnvelope(await captureStdout(() => runReport({ days: 7, source: 'copilot', format: 'json' })), 'report');
    assert.equal(j.mode, 'source');
    assert.deepEqual((j.models as Array<{ model: string }>).map((m) => m.model), ['gpt-5.4']);
    const { header } = csvParts(await captureStdout(() => runReport({ days: 7, source: 'copilot', format: 'csv' })));
    assert.deepEqual(header, ['repo', 'branch', 'cost_usd', 'sessions', 'events']);
  });

  test('report --source with an unknown source writes nothing to stdout', async () => {
    const err = console.error;
    console.error = () => {};
    try {
      const out = await captureStdout(() => runReport({ source: 'nope', format: 'json' }));
      assert.equal(out, '');
      assert.equal(process.exitCode, 1);
    } finally {
      console.error = err;
      process.exitCode = 0;
    }
  });

  test('sessions --json / --csv', async () => {
    const j = parseEnvelope(await captureStdout(() => runSessions({ top: 10, format: 'json' })), 'sessions');
    const ids = (j.sessions as Array<{ sessionId: string }>).map((s) => s.sessionId);
    assert.ok(ids.includes('sess-alpha-1111'));
    assert.ok(!ids.includes('sess-quiet-4444'), 'hidden project session left out');
    const top = (j.sessions as Array<{ sessionId: string; subagentRuns: number; mainThreadCostUsd: number; costUsd: number }>)[0]!;
    assert.equal(top.sessionId, 'sess-alpha-1111');
    assert.equal(top.subagentRuns, 1);
    assert.equal(top.mainThreadCostUsd, 4);

    const out = await captureStdout(() => runSessions({ top: 10, format: 'csv' }));
    const lines = out.trimEnd().split('\n');
    assertCsvComment(lines[0]!);
    assert.equal(lines[1]!.split(',')[0], 'session_id');
    assert.ok(lines[1]!.endsWith(',title'));
  });

  test('agents and context --json / --csv', async () => {
    const a = parseEnvelope(await captureStdout(() => runAgents({ days: 7, format: 'json' })), 'agents');
    assert.equal(a.totalUsd, 6, 'transcript (jsonl) Claude spend on visible projects');
    assert.equal((a.subagents as { runs: number }).runs, 1);
    const ac = csvParts(await captureStdout(() => runAgents({ days: 7, format: 'csv' })));
    assertCsvComment(ac.comment);
    assert.deepEqual(ac.header, ['group', 'name', 'cost_usd', 'share_pct', 'runs', 'median_run_usd', 'p99_run_usd']);
    assert.deepEqual(ac.rows.slice(0, 3).map((r) => r[1]), ['main', 'subagents', 'workflows']);

    const c = parseEnvelope(await captureStdout(() => runContext({ days: 7, format: 'json' })), 'context');
    assert.equal(c.calls, 3);
    const cc = csvParts(await captureStdout(() => runContext({ days: 7, format: 'csv' })));
    assertCsvComment(cc.comment);
    assert.equal(cc.header[0], 'group');
    assert.ok(cc.rows.some((r) => r[0] === 'band'));
  });

  test('limits --json / --csv', async () => {
    const j = parseEnvelope(await captureStdout(() => runLimits({ format: 'json' })), 'limits');
    const windows = j.windows as Array<{ window: string; pct: number }>;
    assert.deepEqual(windows.map((w) => w.window), ['session', 'weekly']);
    assert.ok(j.forecast, 'weekly forecast from the stored readings');
    assert.equal(j.plan, 'Max');
    assert.deepEqual(j.shares, [
      { key: 'claude_code', label: 'Claude Code', pct: 18 },
      { key: 'chat', label: 'Chat', pct: 6 },
    ]);
    assert.equal((j.credits as { usedUsd: number }).usedUsd, 4.5);
    assert.ok(Array.isArray(j.alerts));
    // Points come from Claude Code's share of the week: 18% of 24 points.
    assert.equal((j.forecast as { claudeCodePct: number }).claudeCodePct, 4.32);
    const projects = j.projects as Array<{ name: string }>;
    assert.ok(projects.some((p) => p.name === '(hidden projects)'));
    const { comment, header, rows } = csvParts(await captureStdout(() => runLimits({ format: 'csv' })));
    assertCsvComment(comment);
    assert.deepEqual(header, ['window', 'label', 'pct', 'resets_at', 'fetched_at', 'new_window']);
    assert.equal(rows.length, 2);
    const text = await captureStdout(() => runLimits());
    assert.match(text, /Claude subscription limits \(Max\)/);
    assert.match(text, /By product\s+Claude Code 18% · Chat 6%/);
    assert.match(text, /Usage credits\s+\$4\.50 of \$50\.00 this month/);
  });

  test('anomaly list --json / --csv leaves hidden projects out', async () => {
    const j = parseEnvelope(await captureStdout(() => listAnomalies('json')), 'anomalies');
    const rows = j.anomalies as Array<{ featureKey: string | null; multiplier: number | null; kind: string; severity: string; extraUsd: number | null }>;
    assert.equal(rows.length, 2);
    assert.ok(!rows.some((r) => r.featureKey === 'quiet'));
    const runaway = rows.find((r) => r.kind === 'runaway_agent')!;
    assert.equal(runaway.severity, 'high');
    assert.equal(runaway.extraUsd, 2.8);
    const { comment, header } = csvParts(await captureStdout(() => listAnomalies('csv')));
    assertCsvComment(comment);
    assert.deepEqual(header.slice(0, 3), ['id', 'kind', 'date']);
    for (const h of ['severity', 'state', 'extra_usd', 'muted', 'fix']) assert.ok(header.includes(h), `csv has ${h}`);
    // Text mode lists the same two, then the hidden note.
    const text = (await captureStdout(() => listAnomalies())).trimEnd().split('\n');
    assert.equal(text.filter((l) => l.startsWith('#')).length, 2);
  });

  test('commits and prs session views --json / --csv', async () => {
    const c = parseEnvelope(await captureStdout(() => showCommits('sess-alpha-1111', 'json')), 'commits');
    assert.equal((c.session as { sessionId: string }).sessionId, 'sess-alpha-1111');
    assert.deepEqual((c.commits as Array<{ sha: string }>).map((x) => x.sha), ['abc1234def']);
    assert.ok('linkSource' in (c.commits as Array<object>)[0]!, 'how each commit was credited');
    const cc = csvParts(await captureStdout(() => showCommits('sess-alpha-1111', 'csv')));
    assert.equal(cc.header.at(-1), 'link_source');
    const p = parseEnvelope(await captureStdout(() => showPrs('sess-alpha-1111', 'json')), 'prs');
    assert.deepEqual((p.prs as Array<{ prNumber: number; state: string }>).map((x) => [x.prNumber, x.state]), [[7, 'merged']]);
    // The receipt: its parts add up to the session's spend.
    const r = p.receipt as { totalUsd: number; shipped: Array<{ usd: number }>; otherCommitsUsd: number; afterLastCommitUsd: number };
    assert.ok(r && r.totalUsd > 0);
    const parts = r.shipped.reduce((a, s) => a + s.usd, 0) + r.otherCommitsUsd + r.afterLastCommitUsd;
    assert.ok(Math.abs(parts - r.totalUsd) < 0.001, `${parts} vs ${r.totalUsd}`);
    // Its per-PR figures say how they were made.
    const json = p.receipt as { method: string; priceBasis: string | null; costPerPr: { method: string; coverage: object } };
    assert.equal(json.method, 'session-joined');
    assert.equal(json.costPerPr.method, 'session-joined');
    assert.ok('share' in json.costPerPr.coverage);
    const pc = csvParts(await captureStdout(() => showPrs('sess-alpha-1111', 'csv')));
    assertCsvComment(pc.comment);
    assert.match(pc.comment, /session-joined/);
    assert.deepEqual(pc.header, ['repo', 'pr_number', 'state', 'merged_at', 'title', 'url', 'receipt_usd', 'outcome']);
  });

  test('budget --json always carries the envelope', async () => {
    const j = parseEnvelope(await captureStdout(() => runBudget({ format: 'json' })), 'budget');
    assert.equal(typeof j.configured, 'boolean');
  });

  test('session titles appear only where the text output shows them', async () => {
    const out = await captureStdout(() => runSessions({ top: 10, format: 'json' }));
    assert.ok(out.includes(SESSION_TITLES[0]!), 'local JSON mirrors the text view');
  });
});

describe('CSV helpers', () => {
  test('csvCell quotes commas, quotes and newlines', () => {
    assert.equal(csvCell('plain'), 'plain');
    assert.equal(csvCell('a,b'), '"a,b"');
    assert.equal(csvCell('say "hi"'), '"say ""hi"""');
    assert.equal(csvCell('two\nlines'), '"two\nlines"');
    assert.equal(csvCell(null), '');
    assert.equal(csvCell(Number.POSITIVE_INFINITY), '');
    assert.equal(csvCell(1.5), '1.5');
  });

  test('toCsv adds the # prefix and a trailing newline', () => {
    const out = toCsv('estimated test', [{ header: 'n', value: (r: { n: number }) => r.n }], [{ n: 1 }, { n: 2 }]);
    assert.equal(out, '# estimated test\nn\n1\n2\n');
  });
});
