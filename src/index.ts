#!/usr/bin/env node
import { Command, Option } from 'commander';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, parse } from 'node:path';
import { installOfflineFence } from './lib/network.js';
import { groupHelp } from './lib/cli-help.js';

// --offline, anywhere before a `--`: nothing leaves this Mac for this command
// or anything it starts (the env var is inherited). Taken out of argv so
// every subcommand accepts it without declaring it.
{
  const end = process.argv.indexOf('--');
  const at = process.argv.indexOf('--offline', 2);
  if (at !== -1 && (end === -1 || at < end)) {
    process.env.TOKENTRAIL_OFFLINE = '1';
    process.argv.splice(at, 1);
  }
}
// Offline (by flag, env or settings.json), refuse any connection that isn't
// to this Mac. Every call site checks first; this is the backstop.
installOfflineFence();

// Single source of truth for the version. Drift between package.json and a
// hardcoded literal here once shipped a 0.2.1 tarball that reported 0.2.0
// and broke the Homebrew formula's test block.
//
// Walk upward instead of hardcoding ../../: that offset is only right for
// the compiled dist/src/ layout — from src/ it escapes the checkout and
// lands on <parent-of-repo>/package.json, breaking every tsx-from-source
// run (npm run dev, worktrees, the launchd daemon).
function findPackageJson(startDir: string): string {
  let dir = startDir;
  const { root } = parse(dir);
  while (dir !== root) {
    const candidate = join(dir, 'package.json');
    if (existsSync(candidate)) return candidate;
    dir = dirname(dir);
  }
  throw new Error(`package.json not found above ${startDir}`);
}
const pkg = JSON.parse(
  readFileSync(findPackageJson(dirname(fileURLToPath(import.meta.url))), 'utf8')
) as { version: string };

// .env comes from the working directory. The statusline runs in whatever
// project Claude Code has open, whose .env must not steer it (a
// TOKENTRAIL_PORT there would send the daemon token elsewhere) or leak into
// the statusline command it chains.
if (process.argv[2] !== 'statusline') await import('dotenv/config');

// --json / --csv on the reporting commands. Null (with an error printed)
// when both are passed.
type Format = 'text' | 'json' | 'csv';
function pickFormat(opts: { json?: boolean; csv?: boolean }): Format | null {
  if (opts.json && opts.csv) {
    console.error('Choose one of --json or --csv.');
    process.exitCode = 1;
    return null;
  }
  return opts.json ? 'json' : opts.csv ? 'csv' : 'text';
}
const JSON_HELP = 'Print JSON (a versioned envelope; costs marked estimated).';
const CSV_HELP = 'Print CSV (a "# ... estimated" comment line, then a header row).';

const program = new Command();

program
  .name('tokentrail')
  .description('A local ledger and trail-map for Claude Code spend.')
  .version(pkg.version)
  // Handled above, before parsing; declared here so --help lists it.
  .option('--offline', 'Contact nothing outside this Mac for this command (same as TOKENTRAIL_OFFLINE=1).');

program
  .command('ingest')
  .description('Load new usage events into the local ledger.')
  .action(async () => {
    const { runIngest } = await import('./commands/ingest.js');
    await runIngest();
  });

program
  .command('cursor')
  .description('Track Cursor usage: local AI-authored code + account spend.')
  .option('--ingest', 'Only ingest local AI-line attribution (Source B).')
  .option('--spend', 'Only fetch account spend (Source A).')
  .action(async (opts: { ingest?: boolean; spend?: boolean }) => {
    const { runCursor } = await import('./commands/cursor.js');
    await runCursor({ ingest: opts.ingest, spend: opts.spend });
  });

program
  .command('copilot')
  .description('Ingest GitHub Copilot CLI usage from ~/.copilot/session-store.db.')
  .action(async () => {
    const { runCopilot } = await import('./commands/copilot.js');
    await runCopilot();
  });

program
  .command('codex')
  .description('Ingest OpenAI Codex usage from ~/.codex/sessions.')
  .action(async () => {
    const { runCodex } = await import('./commands/codex.js');
    await runCodex();
  });

program
  .command('budget')
  .description('Show cycle-to-date spend vs your monthly budget, with a burn-rate forecast.')
  .option('--json', JSON_HELP)
  .option('--csv', CSV_HELP)
  .action(async (opts: { json?: boolean; csv?: boolean }) => {
    const format = pickFormat(opts);
    if (!format) return;
    const { runBudget } = await import('./commands/budget.js');
    await runBudget({ format });
  });

type ReportCliOpts = { days?: string; repo?: string; feature?: string; source?: string; json?: boolean; csv?: boolean };
async function reportAction(opts: ReportCliOpts): Promise<void> {
  const format = pickFormat(opts);
  if (!format) return;
  const { runReport } = await import('./commands/report.js');
  await runReport({
    days: Number.parseInt(opts.days ?? '30', 10),
    repo: opts.repo,
    feature: opts.feature,
    source: opts.source,
    format,
  });
}

program
  .command('report')
  .description('Follow token usage across recent work.')
  .option('--days <n>', 'Number of days to include (default 30)', '30')
  .option('--repo <slug>', 'Filter to a specific repo (substring match).')
  .option('--feature <key>', 'Filter to a specific feature (substring match).')
  .option('--source <name>', 'Scope to one source: claude | codex | copilot.')
  .option('--json', JSON_HELP)
  .option('--csv', CSV_HELP)
  .action(reportAction);

program
  .command('trail')
  .description('Alias for `report`.')
  .option('--days <n>', 'Number of days to include (default 30)', '30')
  .option('--repo <slug>', 'Filter to a specific repo (substring match).')
  .option('--feature <key>', 'Filter to a specific feature (substring match).')
  .option('--source <name>', 'Scope to one source: claude | codex | copilot.')
  .option('--json', JSON_HELP)
  .option('--csv', CSV_HELP)
  .action(reportAction);

program
  .command('commits')
  .description('Capture or show git commits authored during each session.')
  .argument('[session]', 'Optional session id prefix to show commits for.')
  .option('--backfill', 'Walk all sessions and populate session_commits.')
  .option('--force', 'With --backfill, re-scan every session, not only those with new activity.')
  .option('--author <email>', 'Only this author (default: every identity this machine has committed with). Empty disables.')
  .option('--json', `${JSON_HELP} Session view only.`)
  .option('--csv', `${CSV_HELP} Session view only.`)
  .action(
    async (
      session: string | undefined,
      opts: { backfill?: boolean; force?: boolean; author?: string; json?: boolean; csv?: boolean }
    ) => {
      const format = pickFormat(opts);
      if (!format) return;
      const { backfillCommits, showCommits } = await import('./commands/commits.js');
      if (opts.backfill && format !== 'text') {
        console.error('--json and --csv apply to the session view, not --backfill.');
        process.exitCode = 1;
        return;
      }
      if (opts.backfill) {
        await backfillCommits({ force: opts.force, author: opts.author });
        return;
      }
      if (!session) {
        console.error('Usage: tokentrail commits --backfill');
        console.error('       tokentrail commits <session-id-prefix>');
        process.exitCode = 1;
        return;
      }
      await showCommits(session, format);
    }
  );

program
  .command('prs')
  .description('Capture or show GitHub PRs associated with each session.')
  .argument('[session]', 'Optional session id prefix to show PRs for.')
  .option('--backfill', 'Walk all sessions and populate session_prs.')
  .option('--force', 'With --backfill, re-scan sessions already covered.')
  .option('--delay <ms>', 'Sleep between GitHub requests (default 200)', '200')
  .option('--json', `${JSON_HELP} Session view only.`)
  .option('--csv', `${CSV_HELP} Session view only.`)
  .action(
    async (
      session: string | undefined,
      opts: { backfill?: boolean; force?: boolean; delay?: string; json?: boolean; csv?: boolean }
    ) => {
      const format = pickFormat(opts);
      if (!format) return;
      const { backfillPrs, showPrs } = await import('./commands/prs.js');
      if (opts.backfill && format !== 'text') {
        console.error('--json and --csv apply to the session view, not --backfill.');
        process.exitCode = 1;
        return;
      }
      if (opts.backfill) {
        await backfillPrs({
          force: opts.force,
          delayMs: Number.parseInt(opts.delay ?? '200', 10),
        });
        return;
      }
      if (!session) {
        console.error('Usage: tokentrail prs --backfill');
        console.error('       tokentrail prs <session-id-prefix>');
        process.exitCode = 1;
        return;
      }
      await showPrs(session, format);
    }
  );

program
  .command('merges')
  .description('Detect branches merged into trunk via git history (catches direct CLI merges and repos the GitHub token can\'t see).')
  .option('--backfill', 'Walk candidate (repo, branch) pairs and populate branch_merges.')
  .option('--force', 'Re-check every pair, including ones already in branch_merges.')
  .action(async (opts: { backfill?: boolean; force?: boolean }) => {
    const { backfillBranchMerges } = await import('./commands/merges.js');
    if (!opts.backfill) {
      console.error('Usage: tokentrail merges --backfill');
      process.exitCode = 1;
      return;
    }
    await backfillBranchMerges({ force: opts.force });
  });

program
  .command('label')
  .description('Set, clear, or list per-session feature overrides.')
  .argument('[session]', 'Session id prefix (≥4 chars) or "list".')
  .argument('[feature_key]', 'Stable slug; required when setting a label.')
  .option('--name <name>', 'Human-readable feature name.')
  .option('--clear', 'Clear the label on this session.')
  .action(
    async (
      session: string | undefined,
      featureKey: string | undefined,
      opts: { name?: string; clear?: boolean }
    ) => {
      const { setLabel, clearLabel, listLabels } = await import(
        './commands/label.js'
      );
      if (!session || session === 'list') {
        await listLabels();
        return;
      }
      if (opts.clear) {
        await clearLabel({ sessionPrefix: session });
        return;
      }
      if (!featureKey) {
        console.error(
          'Usage: tokentrail label <session-id-prefix> <feature-key> [--name "Display"]'
        );
        console.error('       tokentrail label <session-id-prefix> --clear');
        console.error('       tokentrail label list');
        process.exitCode = 1;
        return;
      }
      await setLabel({
        sessionPrefix: session,
        featureKey,
        featureName: opts.name,
      });
    }
  );

program
  .command('limits')
  .description('Show your Claude subscription windows, where the weekly one is heading, and which projects used it.')
  .option('--top <n>', 'How many projects to list (default 6)', '6')
  .option('--json', JSON_HELP)
  .option('--csv', CSV_HELP)
  .action(async (opts: { top?: string; json?: boolean; csv?: boolean }) => {
    const format = pickFormat(opts);
    if (!format) return;
    const { runLimits } = await import('./commands/limits.js');
    runLimits({ top: Number.parseInt(opts.top ?? '6', 10), format });
  });

program
  .command('meter')
  .description('Audit the meter: what a point of the weekly limit bought, week by week, and whether that changed.')
  .option('--weeks <n>', 'How many weeks to show (default 12)', '12')
  .option('--csv', 'Print the evidence pack as CSV')
  .option('--markdown', 'Print the evidence pack as Markdown (for a support ticket)')
  .option('--json', 'Print JSON')
  .action(async (opts: { weeks?: string; csv?: boolean; markdown?: boolean; json?: boolean }) => {
    const { runMeter } = await import('./commands/meter.js');
    const format = opts.csv ? 'csv' : opts.markdown ? 'markdown' : opts.json ? 'json' : 'table';
    runMeter({ weeks: Number.parseInt(opts.weeks ?? '12', 10), format });
  });

program
  .command('plan')
  .description('Is your Claude plan the right size? API-equivalent value against the price, and your weekly headroom.')
  .option('--weeks <n>', 'Weekly windows to judge from (default 8)', '8')
  .option('--json', 'Print JSON')
  .action(async (opts: { weeks?: string; json?: boolean }) => {
    const { runPlan } = await import('./commands/plan.js');
    runPlan({ weeks: Number.parseInt(opts.weeks ?? '8', 10), json: opts.json });
  });

program
  .command('doctor')
  .description('Check the install: whether `brew upgrade` will update Tokentrail. Exits 1 when a check fails.')
  .option('--json', 'Print JSON')
  .option('--network', 'List every host Tokentrail can contact, and which are on now.')
  .action(async (opts: { json?: boolean; network?: boolean }) => {
    if (opts.network) {
      const { runDoctorNetwork } = await import('./commands/network.js');
      await runDoctorNetwork({ json: opts.json });
      return;
    }
    const { runDoctor } = await import('./commands/doctor.js');
    runDoctor({ json: opts.json });
  });

program
  .command('smoke')
  .description('Check this install end to end on made-up data in a temporary folder: ingest, rollup, dashboard, statusline, menu-bar app. Exits 1 when a check fails.')
  .option('--json', 'Print JSON')
  .option('--app <path>', 'Check this menu-bar app (default: the one this install built)')
  .option('--statusline-budget <ms>', 'Longest a statusline run may take (default 1000)')
  .option('--keep', 'Keep the temporary folder')
  .option('--record', "Keep this answer for trail health, in place of the daemon's check after the last upgrade")
  .action(async (opts: { json?: boolean; app?: string; statuslineBudget?: string; keep?: boolean; record?: boolean }) => {
    const { runSmokeCommand } = await import('./commands/smoke.js');
    await runSmokeCommand(opts);
  });

program
  .command('footprint')
  .description("Measure the daemon's CPU and memory on made-up data, idle and with a session writing, against the published budget. Exits 1 over it.")
  .option('--minutes <n>', 'How long each daemon runs (default 5; shorter runs overstate CPU)')
  .option('--json', 'Print JSON')
  .option('--keep', 'Keep the temporary folders')
  .option('--app [path]', 'Also measure a copy of the menu-bar app (this install\'s, or the one at path) beside the idle daemon; its icon shows while it runs')
  .action(async (opts: { minutes?: string; json?: boolean; keep?: boolean; app?: string | boolean }) => {
    const { runFootprintCommand } = await import('./commands/footprint.js');
    await runFootprintCommand(opts);
  });

program
  .command('network')
  .description('Show what Tokentrail may contact, or turn a switch on or off: offline, claude-limits, rates, cursor-cloud.')
  .argument('[switch]', 'offline | claude-limits | rates | cursor-cloud')
  .argument('[state]', 'on | off')
  .action(async (name?: string, state?: string) => {
    const { runNetwork } = await import('./commands/network.js');
    process.exitCode = await runNetwork(name, state);
  });

program
  .command('statusline')
  .description("A one-line Claude Code statusline: today, this session, the feature, the weekly pace, the cache. Reads Claude Code's JSON on stdin.")
  .option('--chain <command>', 'Also run your existing statusline command; its output stays on top.')
  .option('--print-config', 'Print the settings.json block that sets it up, and exit.')
  .option('--no-color', 'Plain text, no ANSI colors.')
  .action(async (opts: { chain?: string; printConfig?: boolean; color?: boolean }) => {
    const { runStatusline } = await import('./commands/statusline.js');
    await runStatusline(opts);
  });

program
  .command('context')
  .description('Show what carrying context costs: cache reads, rebuilds, and cost by context size.')
  .option('--days <n>', 'Window in days (default 30)', '30')
  .option('--top <n>', 'How many sessions to list (default 5)', '5')
  .option('--json', JSON_HELP)
  .option('--csv', CSV_HELP)
  .action(async (opts: { days?: string; top?: string; json?: boolean; csv?: boolean }) => {
    const format = pickFormat(opts);
    if (!format) return;
    const { runContext } = await import('./commands/context.js');
    runContext({
      days: Number.parseInt(opts.days ?? '30', 10),
      top: Number.parseInt(opts.top ?? '5', 10),
      format,
    });
  });

program
  .command('agents')
  .description('Show what subagents and Workflow runs cost beside the main thread.')
  .option('--days <n>', 'Window in days (default 30)', '30')
  .option('--top <n>', 'How many of the costliest runs to list (default 5)', '5')
  .option('--json', JSON_HELP)
  .option('--csv', CSV_HELP)
  .action(async (opts: { days?: string; top?: string; json?: boolean; csv?: boolean }) => {
    const format = pickFormat(opts);
    if (!format) return;
    const { runAgents } = await import('./commands/agents.js');
    runAgents({
      days: Number.parseInt(opts.days ?? '30', 10),
      top: Number.parseInt(opts.top ?? '5', 10),
      format,
    });
  });

const pricing = program
  .command('pricing')
  .description('Show the Claude rates costs are estimated with.')
  .action(async () => {
    const { runPricingShow } = await import('./commands/pricing.js');
    runPricingShow();
  });

pricing
  .command('refresh')
  .description("Check Anthropic's pricing page for new models and price changes.")
  .option('--force', 'Check even if rates were checked in the last day.')
  .option('--if-enabled', 'Do nothing when settings.json turns daily checks off (used by the daemon).')
  .action(async (opts: { force?: boolean; ifEnabled?: boolean }) => {
    const { runPricingRefresh } = await import('./commands/pricing.js');
    await runPricingRefresh(opts);
  });

pricing
  .command('set <model>')
  .description('Set a rate by hand (USD per million tokens). It overrides bundled and fetched rates until unset.')
  .requiredOption('--input <usd>', 'Base input rate.')
  .requiredOption('--output <usd>', 'Output rate.')
  .option('--cache-read <usd>', 'Cache read rate (default: the model\'s current multiple of input, else 0.1x).')
  .option('--cache-write-5m <usd>', '5-minute cache write rate (default: current multiple, else 1.25x input).')
  .option('--cache-write-1h <usd>', '1-hour cache write rate (default: current multiple, else 2x input).')
  .option('--fast-input <usd>', 'Fast-mode input rate (default: the model\'s current one).')
  .option('--fast-output <usd>', 'Fast-mode output rate.')
  .option('--from <date>', 'First day it applies, YYYY-MM-DD, or "always" (default: today, or always for a model not yet priced).')
  .option('--prompt-over <tokens>', 'Long-context tier: applies to prompts over this many tokens.')
  .option('--label <name>', 'Display name, e.g. "Claude Opus 6".')
  .action(async (model: string, opts) => {
    const { runPricingSet } = await import('./commands/pricing.js');
    runPricingSet(model, opts);
  });

pricing
  .command('unset <model>')
  .description('Remove rates set by hand for a model.')
  .option('--from <date>', 'Only the one that starts on this date (YYYY-MM-DD or "always").')
  .action(async (model: string, opts: { from?: string }) => {
    const { runPricingUnset } = await import('./commands/pricing.js');
    runPricingUnset(model, opts);
  });

program
  .command('sessions')
  .description('List sessions by cost so you can attribute them.')
  .option('--top <n>', 'How many sessions to show (default 20)', '20')
  .option('--outside-only', 'Show only sessions with no detected repo.')
  .option('--feature <key>', 'Filter to a specific feature key (substring).')
  .option('--json', JSON_HELP)
  .option('--csv', CSV_HELP)
  .action(async (opts: { top?: string; outsideOnly?: boolean; feature?: string; json?: boolean; csv?: boolean }) => {
    const format = pickFormat(opts);
    if (!format) return;
    const { runSessions } = await import('./commands/sessions.js');
    await runSessions({
      top: Number.parseInt(opts.top ?? '20', 10),
      outsideOnly: opts.outsideOnly ?? false,
      feature: opts.feature,
      format,
    });
  });

program
  .command('rollup')
  .description('Aggregate events into daily feature rollups.')
  .option('--no-cluster', 'Skip the LLM-backed topic clustering step.')
  .option('--full', 'Rebuild every date, not only the dates changed since the last rollup.')
  .action(async (opts: { cluster?: boolean; full?: boolean }) => {
    const { runRollup } = await import('./commands/rollup.js');
    // The dashboard daemon spawns `rollup --no-cluster` as a short-lived
    // child (see freshen.ts) so the rollup's native SQLite scratch is freed
    // on process exit instead of ratcheting the daemon.
    try {
      await runRollup({ cluster: opts.cluster !== false, full: opts.full === true });
    } finally {
      // Run by the daemon (an IPC channel is open): report this process's CPU
      // for its footprint, whether the rollup worked or not. The channel
      // doesn't keep the process alive: with no 'message' listener here, Node
      // leaves it unref'd.
      if (process.send) {
        const u = process.cpuUsage();
        process.send({ type: 'usage', cpuUs: u.user + u.system });
      }
    }
  });

program
  .command('cluster')
  .description('Re-cluster sessions into named topics per feature (LLM-driven).')
  .option('--force', 'Re-cluster every eligible feature, even if its session set is unchanged.')
  .action(async (opts: { force?: boolean }) => {
    const { getDb } = await import('./db/db.js');
    const { recomputeClusters } = await import('./services/clustering.js');
    const db = getDb();
    if (opts.force) {
      db.prepare('DELETE FROM feature_cluster_runs').run();
    }
    const r = await recomputeClusters(db);
    console.log(
      `Clusters: ${r.featuresClustered} feature${r.featuresClustered === 1 ? '' : 's'} re-clustered, ` +
        `${r.featuresSkipped} unchanged` +
        (r.featuresFailed > 0 ? `, ${r.featuresFailed} failed` : '') +
        ` across ${r.featuresConsidered} candidates (${r.llmCalls} LLM call${r.llmCalls === 1 ? '' : 's'}).`
    );
  });

program
  .command('sync')
  .description('Sync the latest ledger entries to Notion.')
  .option('--days <n>', 'Only sync rollups in the last N days.')
  .option('--force', 'Re-push every rollup, even if unchanged.')
  .option('--rebuild-bodies', 'Also rewrite the Sessions/PRs/Commits page body — heavy.')
  .option('--delay <ms>', 'Sleep between Notion requests (default 350)', '350')
  .action(
    async (opts: {
      days?: string;
      force?: boolean;
      rebuildBodies?: boolean;
      delay?: string;
    }) => {
      const { runSync } = await import('./commands/sync.js');
      await runSync({
        days: opts.days ? Number.parseInt(opts.days, 10) : undefined,
        force: opts.force ?? false,
        rebuildBodies: opts.rebuildBodies ?? false,
        delayMs: Number.parseInt(opts.delay ?? '350', 10),
      });
    }
  );

program
  .command('enrich')
  .description('Pull PR metadata from GitHub for branches we have seen.')
  .option('--force', 'Re-enrich rows that have already been enriched.')
  .option('--delay <ms>', 'Sleep between GitHub requests (default 250)', '250')
  .action(async (opts: { force?: boolean; delay?: string }) => {
    const { runEnrich } = await import('./commands/enrich.js');
    await runEnrich({
      force: opts.force ?? false,
      delayMs: Number.parseInt(opts.delay ?? '250', 10),
    });
  });

program
  .command('infer-mainline')
  .description('Infer per-feature attribution for work on mainline branches.')
  .option('--dry-run', 'Print what would change without writing.')
  .action(async (opts: { dryRun?: boolean }) => {
    const { runInferMainline } = await import('./commands/infer-mainline.js');
    await runInferMainline({ dryRun: opts.dryRun });
  });

const llm = program.command('llm').description('Configure the LLM backend for topic inference.');

llm.command('status').description('Show current LLM backend + model.').action(async () => {
  const { runLlmStatus } = await import('./commands/llm.js');
  await runLlmStatus();
});

llm.command('test').description('Send a one-token ping to the configured backend.').action(async () => {
  const { runLlmTest } = await import('./commands/llm.js');
  await runLlmTest();
});

llm.command('setup').description('Interactive backend setup.').action(async () => {
  const { runLlmSetup } = await import('./commands/llm.js');
  await runLlmSetup();
});

program
  .command('anomaly')
  .description('List anomalies and mechanical waste findings; dismiss, snooze, restore, or mute a kind.')
  .argument('[action]', '"list" (default), "dismiss", "snooze", "restore", "mute" or "unmute".')
  .argument('[target]', 'Anomaly id (dismiss, snooze, restore) or kind (mute, unmute).')
  .option('--days <n>', 'With snooze: how long, in days (default 7).')
  .option('--json', `${JSON_HELP} With list.`)
  .option('--csv', `${CSV_HELP} With list.`)
  .action(async (action: string | undefined, id: string | undefined, opts: { json?: boolean; csv?: boolean; days?: string }) => {
    const format = pickFormat(opts);
    if (!format) return;
    const { dismissAnomaly, listAnomalies, muteAnomalyKind, restoreAnomaly, snoozeAnomaly } = await import('./commands/anomaly.js');
    if (!action || action === 'list') {
      listAnomalies(format);
      return;
    }
    if (format !== 'text') {
      console.error('--json and --csv apply to `tokentrail anomaly list`.');
      process.exitCode = 1;
      return;
    }
    if (action === 'mute' || action === 'unmute') {
      if (!id) {
        console.error(`Usage: tokentrail anomaly ${action} <kind>`);
        process.exitCode = 1;
        return;
      }
      muteAnomalyKind(id, action === 'mute');
      return;
    }
    if (action === 'dismiss' || action === 'restore' || action === 'snooze') {
      if (!id) {
        console.error(`Usage: tokentrail anomaly ${action} <id>`);
        process.exitCode = 1;
        return;
      }
      const n = Number.parseInt(id, 10);
      if (action === 'dismiss') dismissAnomaly(n);
      else if (action === 'snooze') snoozeAnomaly(n, opts.days === undefined ? 7 : Number(opts.days));
      else restoreAnomaly(n);
      return;
    }
    console.error(`Unknown anomaly action: ${action}`);
    process.exitCode = 1;
  });

program
  .command('export')
  .description('Export the ledger for other tools. --focus writes a FinOps FOCUS 1.5 CSV to stdout.')
  .option('--focus', 'FOCUS cost-and-usage CSV: one row per day, source, model and feature.')
  .option('--days <n>', 'Days to include, counting today (default 30)', '30')
  .option('--no-comment', 'Leave out the leading "# ... estimated" line, for tools that reject comments.')
  .action(async (opts: { focus?: boolean; days?: string; comment?: boolean }) => {
    const { runExport } = await import('./commands/export.js');
    await runExport({
      focus: opts.focus,
      days: Number.parseInt(opts.days ?? '30', 10),
      comment: opts.comment !== false,
    });
  });

program
  .command('mcp')
  .description('Serve read-only spend tools to an MCP client (Claude Code, Claude Desktop) over stdio.')
  .action(async () => {
    const { runMcp } = await import('./commands/mcp.js');
    await runMcp({ version: pkg.version });
  });

program
  .command('dashboard')
  .description('Open the local Tokentrail dashboard in your browser.')
  .option('--port <n>', 'Port to bind (default: $TOKENTRAIL_PORT, else 4920 for the first macOS user and a per-user port for others)')
  .option('--no-open', "Don't launch the browser automatically.")
  .option('--days <n>', 'Default time window in days (default 30)', '30')
  .action(async (opts: { port?: string; open?: boolean; days?: string }) => {
    const { runDashboard } = await import('./commands/dashboard.js');
    const { dashboardPort } = await import('./lib/daemon-identity.js');
    await runDashboard({
      port: opts.port ? Number.parseInt(opts.port, 10) : dashboardPort(),
      open: opts.open !== false,
      days: Number.parseInt(opts.days ?? '30', 10),
    });
  });

program
  .command('demo')
  .description('Serve a made-up ledger on its own port, for trying Tokentrail out or taking screenshots. Never touches your own.')
  .option('--port <n>', 'Port to bind (default: your dashboard port + 1000)')
  .option('--dir <path>', 'Build in this folder and keep it (default: a temp folder, deleted on exit)')
  .option('--no-open', "Don't launch the browser automatically.")
  .option('--no-serve', 'Build the ledger and stop.')
  .option('--first-run [state]', 'Show the first run on made-up transcripts instead: recent (default), quiet or empty.')
  .action(async (opts: { port?: string; dir?: string; open?: boolean; serve?: boolean; firstRun?: string | boolean }) => {
    const { runDemo, FIRST_RUN_DEMOS } = await import('./commands/demo.js');
    const firstRun = opts.firstRun === true ? 'recent' : opts.firstRun || undefined;
    if (firstRun !== undefined && !(FIRST_RUN_DEMOS as readonly string[]).includes(firstRun)) {
      console.error(`--first-run takes ${FIRST_RUN_DEMOS.join(', ')}.`);
      process.exitCode = 1;
      return;
    }
    await runDemo({
      port: opts.port ? Number.parseInt(opts.port, 10) : undefined,
      dir: opts.dir,
      open: opts.open !== false,
      serve: opts.serve !== false,
      firstRun: firstRun as 'recent' | 'quiet' | 'empty' | undefined,
    });
  });

program
  .command('dashboard-url')
  .description("Print this user's dashboard base URL (the port differs per macOS user).")
  .action(async () => {
    const { dashboardBaseUrl } = await import('./lib/daemon-identity.js');
    console.log(dashboardBaseUrl());
  });

program
  .command('run-all')
  .description('Walk the full trail: ingest → commits/prs backfill → enrich → infer-mainline → rollup → sync.')
  .option('--skip-sync', 'Stop before the Notion sync step.')
  .option('--skip-enrich', 'Skip the GitHub enrichment step.')
  .option('--skip-backfill', 'Skip the commits + prs backfills (faster, less coherent).')
  .action(async (opts: { skipSync?: boolean; skipEnrich?: boolean; skipBackfill?: boolean }) => {
    const { runAll } = await import('./commands/run-all.js');
    await runAll({
      skipSync: opts.skipSync ?? false,
      skipEnrich: opts.skipEnrich ?? false,
      skipBackfill: opts.skipBackfill ?? false,
    });
  });

program
  .command('attribute')
  .description('Show how attribution would bucket a given (repo, branch) — debug helper.')
  .requiredOption('--repo <slug>', 'Repo slug, e.g. "owner/name" (use "" for no repo).')
  .requiredOption('--branch <name>', 'Branch name, e.g. "feat/foo" or "main".')
  .option('--pr-title <title>', 'Simulate a PR title (overrides branch attribution).')
  .option('--pr-labels <list>', 'Comma-separated PR labels to simulate.')
  .action(async (opts: { repo: string; branch: string; prTitle?: string; prLabels?: string }) => {
    const { runAttribute } = await import('./commands/attribute.js');
    runAttribute(opts);
  });

program
  .command('welcome')
  .description('The first run: what the last 7 days of Claude Code cost, read-only, then each set-up step one at a time.')
  .option('--no-setup', "Show the figures only; don't list or offer the set-up steps.")
  .addOption(new Option('--ask', 'Offer the steps even when input is not a terminal.').hideHelp())
  .addOption(new Option('--backfill', 'Internal: read the rest of the history, for the first run.').hideHelp())
  .action(async (opts: { setup?: boolean; ask?: boolean; backfill?: boolean }) => {
    const { runBackfillChild, runWelcome } = await import('./commands/welcome.js');
    if (opts.backfill) {
      await runBackfillChild();
      return;
    }
    const interactive = (process.stdin.isTTY && process.stdout.isTTY) || opts.ask;
    await runWelcome({ setup: opts.setup === false ? 'none' : interactive ? 'ask' : 'list' });
  });

program
  .command('setup [step]')
  .description('Each change Tokentrail can make to this Mac, one at a time: what it writes, why, and the undo. Dry run unless --apply.')
  .option('--apply', 'Do this step.')
  .option('--undo', 'Reverse this step.')
  .option('--list', 'Show every step without asking anything.')
  .addOption(new Option('--ask', 'Ask even when input is not a terminal.').hideHelp())
  .action(async (step: string | undefined, opts: { apply?: boolean; undo?: boolean; list?: boolean; ask?: boolean }) => {
    const { runSetup } = await import('./commands/setup.js');
    process.exitCode = await runSetup(step, opts);
  });

program
  .command('init')
  .description('Every set-up step at once: menu-bar app, launchd daemon, Claude skills + hook. `tokentrail setup` offers them one at a time.')
  .option('--dry-run', 'Print every step without writing anything.')
  .option('--force', 'Replace existing symlinks, plists, and skills.')
  .option('--skip-swiftbar', 'Back-compat alias for --skip-app.')
  .option('--skip-daemon', "Skip the launchd dashboard daemon step.")
  .option('--skip-hook', "Skip installing the session-end hook into this repo.")
  .option('--skip-app', 'Skip installing the native Tokentrail menu-bar app.')
  .option('--node-path <path>', 'Override the tokentrail binary path written into the launchd plist (rarely needed).')
  .action(
    async (opts: {
      dryRun?: boolean;
      force?: boolean;
      skipSwiftbar?: boolean;
      skipDaemon?: boolean;
      skipHook?: boolean;
      skipApp?: boolean;
      nodePath?: string;
    }) => {
      const { runInit } = await import('./commands/init.js');
      runInit(opts);
    }
  );

program
  .command('install-skills')
  .description("Symlink Tokentrail's Claude Code skill + slash commands into ~/.claude.")
  .option('--force', 'Replace any conflicting files at the destination.')
  .option('--dry-run', 'Print what would happen without writing anything.')
  .action(async (opts: { force?: boolean; dryRun?: boolean }) => {
    const { runInstallSkills } = await import('./commands/install-skills.js');
    runInstallSkills({ force: opts.force, dryRun: opts.dryRun });
  });

program
  .command('install-hook')
  .description("Patch a repo's .claude/settings.json to fire Tokentrail's session-end hook.")
  .option('--repo <path>', 'Repo to patch (default: current directory).')
  .option('--dry-run', 'Print the planned change without writing anything.')
  .action(async (opts: { repo?: string; dryRun?: boolean }) => {
    const [{ runInstallHook }, { settingsDir }] = await Promise.all([
      import('./commands/install-hook.js'),
      import('./lib/settings.js'),
    ]);
    runInstallHook({ repo: opts.repo, dryRun: opts.dryRun, manifestDir: settingsDir() });
  });

program
  .command('uninstall')
  .description(
    'Remove everything Tokentrail set up on this Mac (the daemon, the menu-bar app, its ~/.claude links, statusline and repo hooks) ' +
      'and move its data to the Trash. Lists it all and asks first.'
  )
  .option('--dry-run', 'List what it would remove, and change nothing.')
  .option('--keep-data', 'Keep the ledger, settings and logs; remove only what was set up.')
  .option('--yes', "Don't ask first.")
  .action(async (opts: { dryRun?: boolean; keepData?: boolean; yes?: boolean }) => {
    const { runUninstall } = await import('./commands/uninstall.js');
    process.exitCode = await runUninstall(opts);
  });

// Bare `tokentrail` on a ledger with nothing in it is the first run.
if (process.argv.length === 2) {
  const { ledgerIsEmpty } = await import('./commands/welcome.js');
  if (await ledgerIsEmpty()) process.argv.push('welcome');
}

// Every command is declared by now: `--help` lists them in groups.
groupHelp(program);
program.parseAsync(process.argv);
