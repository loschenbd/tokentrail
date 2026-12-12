import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import { COMMAND_GROUPS, UNGROUPED, groupCommands, groupHelp } from '../src/lib/cli-help.js';
import { cliUsd, columns, LIST_PRICES } from '../src/lib/cli-money.js';
import { featureReportLines, sourceReportLines, type FeatureReport, type SourceReport } from '../src/commands/report.js';
import { budgetLines, shareOfBudget } from '../src/commands/budget.js';
import type { BudgetReport } from '../src/dashboard/data/budget.js';

// The terminal's own surfaces (review §2.14): `--help` in groups, report's
// money right-aligned with thousands separators and a closing "estimated"
// line, and budget's forecast as a sentence. Figures here are made up.

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const tsx = import.meta.resolve('tsx');

function cli(...args: string[]): string {
  const r = spawnSync(process.execPath, ['--import', tsx, join(repoRoot, 'src', 'index.ts'), ...args], {
    encoding: 'utf8',
    env: { ...process.env, TOKENTRAIL_OFFLINE: '1' },
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

/** The names listed under a heading, up to the blank line that ends it. */
function section(help: string, title: string): string[] {
  const lines = help.split('\n');
  const start = lines.indexOf(`${title}:`);
  if (start < 0) return [];
  const out: string[] = [];
  for (const l of lines.slice(start + 1)) {
    if (!l.trim()) break;
    out.push(l.trim().split(/\s+/)[0]!);
  }
  return out;
}

describe('tokentrail --help', () => {
  test('every command in its group, none outside one, then a line about per-command help', () => {
    const help = cli('--help');
    assert.equal(help.includes('Commands:'), false, 'no flat list');
    assert.deepEqual(section(help, UNGROUPED), [], 'a command no group names: add it to COMMAND_GROUPS');
    const at = COMMAND_GROUPS.map((g) => help.indexOf(`\n${g.title}:\n`));
    assert.ok(at.every((i, n) => i > 0 && (n === 0 || i > at[n - 1]!)), `groups in order: ${at.join(', ')}`);
    // Exactly the names each group lists, in its order: a renamed or removed
    // command left in a group fails here too.
    for (const g of COMMAND_GROUPS) assert.deepEqual(section(help, g.title), [...g.commands], g.title);
    assert.match(help, /^Options:\n {2}-V, --version/m);
    assert.match(help, /--offline {2,}Contact nothing outside this Mac/);
    assert.equal(help.trimEnd().split('\n').at(-1), "`tokentrail help <command>` shows a command's options.");
  });

  test("a command's own help is commander's, unchanged", () => {
    const help = cli('report', '--help');
    assert.match(help, /^Usage: tokentrail report \[options\]/);
    assert.match(help, /--days <n>/);
    assert.equal(/^Look:/m.test(help), false);
  });

  test('no command sits in two groups', () => {
    const names = COMMAND_GROUPS.flatMap((g) => g.commands);
    assert.equal(new Set(names).size, names.length);
  });

  test('a command no group names still shows, under Other; a subcommand keeps the plain layout', () => {
    const p = new Command('tt');
    p.command('report').description('Follow token usage.');
    p.command('brand-new').description('Something added later.');
    groupHelp(p);
    const help = p.helpInformation();
    assert.match(help, /\nLook:\n {2}report +Follow token usage\.\n/);
    assert.match(help, /\nOther:\n {2}brand-new +Something added later\.\n/);
    assert.equal(help.includes('Set up:'), false, 'an empty group is left out');
    assert.match(p.commands[0]!.helpInformation(), /^Usage: tt report/);
    // Grouped before its commands are added, they inherit the setting: still plain.
    const early = new Command('tt');
    groupHelp(early);
    early.command('report').description('Follow token usage.').option('--days <n>', 'Days.');
    const sub = early.commands[0]!.helpInformation();
    assert.match(sub, /^Usage: tt report \[options\]\n\nFollow token usage\.\n\nOptions:\n {2}--days <n>/);
    assert.equal(sub.includes('help <command>'), false, sub);
    assert.deepEqual(groupCommands(['help', 'sync', 'zzz']), [
      { title: 'Sync & export', names: ['sync'] },
      { title: UNGROUPED, names: ['zzz'] },
    ]);
  });
});

describe('report: money right-aligned, then "Estimated at list prices."', () => {
  const feature = (name: string, costUsd: number, sessions: number, branches = 1) =>
    ({ featureKey: name.toLowerCase(), featureName: name, costUsd, sessions, branches: Array.from({ length: branches }, (_, i) => `b${i}`) });
  const report: FeatureReport = {
    mode: 'features',
    days: 30,
    filters: { repo: null, feature: null },
    features: [feature('Offline maps', 1234.5, 12, 3), feature('Saved searches', 84.2, 4), feature('A feature with a rather long name indeed', 0.4, 1)],
    totals: { costUsd: 1319.1, sessions: 17, branches: 5 },
    cursor: null,
  };

  test('costs and counts line up on their last digit, thousands separated', () => {
    const lines = featureReportLines(report);
    const rows = lines.filter((l) => /^(Feature|Offline|Saved|A feature|Total)/.test(l));
    assert.equal(rows.length, 5);
    const costEnd = (l: string) => { const m = /(\$[\d,]+\.\d\d|Cost)/.exec(l)!; return m.index + m[0].length; };
    assert.equal(new Set(rows.map(costEnd)).size, 1, rows.join('\n'));
    assert.equal(new Set(rows.map((l) => l.length)).size, 1, 'the last column is right-aligned too');
    assert.ok(lines.some((l) => l.startsWith('Offline maps') && l.includes('$1,234.50')));
    assert.ok(lines.some((l) => l.startsWith('Total') && l.includes('$1,319.10')));
    assert.ok(lines.some((l) => l.startsWith('A feature with a rather long…')), 'long names are cut at 30');
  });

  test('the table ends with the line, before Cursor’s own account-wide lane', () => {
    const lines = featureReportLines(report);
    assert.equal(lines.at(-1), LIST_PRICES);
    assert.match(lines.at(-2)!, /^Total/);
    const withCursor = featureReportLines({
      ...report,
      cursor: { usage: null, branches: [{ repo: 'fernwood/atlas', branch: 'main', aiLines: 40, humanLines: 60, commits: 2, aiPct: 40 }] },
    });
    const i = withCursor.indexOf(LIST_PRICES);
    assert.match(withCursor[i - 1]!, /^Total/);
    assert.match(withCursor.slice(i + 1).join('\n'), /Cursor \(all-time\)/);
    assert.equal(featureReportLines({ ...report, features: [] }).includes(LIST_PRICES), false, 'no table, no line');
  });

  test("a source's report: both tables aligned, the line last", () => {
    const d: SourceReport = {
      mode: 'source',
      days: 7,
      source: 'claude',
      filters: { repo: null },
      branches: [
        { repo: 'fernwood/atlas', branch: 'feat/offline-maps', costUsd: 1273.79, sessions: 14, events: 900 },
        { repo: 'fernwood/lanterns', branch: 'main', costUsd: 6.5, sessions: 1, events: 10 },
      ],
      models: [
        { model: 'claude-opus-5-5', costUsd: 1240.5, events: 6765 },
        { model: 'claude-haiku-5-5', costUsd: 0.31, events: 1 },
      ],
      totals: { costUsd: 1280.29, sessions: 15 },
    };
    const lines = sourceReportLines(d);
    assert.equal(lines.at(-1), LIST_PRICES);
    const models = lines.slice(lines.indexOf('By model') + 1, -1);
    assert.deepEqual(models, ['  claude-opus-5-5   $1,240.50  6,765 turns', '  claude-haiku-5-5      $0.31      1 turn']);
    assert.equal(models[0]!.indexOf('5 turns'), models[1]!.indexOf('1 turn'), 'the counts line up on their last digit');
    const table = lines.filter((l) => /^(Repo|fernwood|Total)/.test(l));
    assert.equal(new Set(table.map((l) => l.length)).size, 1, table.join('\n'));
    assert.ok(table.some((l) => l.includes('$1,273.79')));
  });

  test('columns() pads text right and figures left', () => {
    assert.deepEqual(columns([['a', '$1.00'], ['bbb', '$1,000.00']], ['left', 'right']), ['a        $1.00', 'bbb  $1,000.00']);
    assert.equal(cliUsd(1234.5), '$1,234.50');
    assert.equal(cliUsd(0.004), '$0.00');
  });
});

describe('budget: where the cycle is heading, in a sentence', () => {
  test('a share under the budget, a multiple over it', () => {
    assert.equal(shareOfBudget(184, 200), '92% of the budget');
    assert.equal(shareOfBudget(200, 200), 'the whole budget');
    assert.equal(shareOfBudget(199.5, 200), 'just under the budget', 'not "100% of"');
    assert.equal(shareOfBudget(201, 200), 'just over the budget', '1.005 × 100 rounds to 100 in floating point; still over');
    assert.equal(shareOfBudget(209.8, 200), 'just over the budget', '1.049× would read "1.0×"');
    assert.equal(shareOfBudget(211, 200), '1.1× the budget');
    assert.equal(shareOfBudget(1150, 500), '2.3× the budget');
    assert.equal(shareOfBudget(320, 200, 'its'), '1.6× its budget');
  });

  const base: BudgetReport = {
    budgetUsd: 500, spentUsd: 640.25, pctUsed: 128.1, projectedUsd: 1150, projectedLowUsd: 980, projectedHighUsd: 1320.4,
    projectedPct: 230, projectionReliable: true, state: 'over',
    cycleStart: '2026-12-01', cycleEnd: '2027-01-01', daysElapsed: 12, daysInCycle: 31, sources: [],
  };

  test('the forecast as a sentence; the bar stays, the warning sign goes', () => {
    const out = budgetLines(base).join('\n');
    assert.match(out, /\n {2}\[█+▸?\]\n/);
    assert.match(out, /\n {2}Spent \$640\.25 of \$500\.00 \(128\.1%\)\.\n/);
    assert.match(out, /\n {2}On track to finish at \$1,150\.00, 2\.3× the budget\.\n/);
    assert.match(out, /\n {2}Likely \$980\.00 to \$1,320\.40, from your usual weekdays and weekends\.\n/);
    assert.equal(out.includes('⚠'), false);
    assert.equal(out.includes('230%'), false);
  });

  test('without a forecast it says so, and that the budget is already spent when it is', () => {
    const none = { ...base, projectionReliable: false, projectedLowUsd: null, projectedHighUsd: null };
    assert.ok(budgetLines(none).includes('  Already past the budget. Not enough history yet to say where the cycle ends.'));
    assert.ok(budgetLines({ ...none, spentUsd: 40, pctUsed: 8 }).includes('  Not enough history yet to say where the cycle ends.'));
  });

  test('each source budget gets its own short sentence', () => {
    const lines = budgetLines({
      ...base,
      sources: [
        { ...base, key: 'claude', label: 'Claude Code', budgetUsd: 300, spentUsd: 555.18, pctUsed: 185.1, projectedUsd: 930.19, projectedPct: 310.1 },
        { ...base, key: 'copilot', label: 'Copilot', budgetUsd: 15, spentUsd: 5.08, pctUsed: 33.9, projectionReliable: false, state: 'ok' },
        { ...base, key: 'cursor', label: 'Cursor', budgetUsd: 20, spentUsd: 22, pctUsed: 110, projectionReliable: false },
      ],
    });
    const row = (label: string) => lines.find((l) => l.startsWith(`    ${label}`))!;
    assert.match(row('Claude Code'), /\] \$555\.18 of \$300\.00 · on track for \$930\.19, 3\.1× its budget$/);
    assert.match(row('Copilot'), /\] \$5\.08 of \$15\.00$/);
    assert.match(row('Cursor'), /\] \$22\.00 of \$20\.00 · already past its budget$/);
  });
});
