import { applyUninstall, planUninstall, renderUninstallPlan } from '../lib/uninstall.js';
import type { SetupContext } from '../lib/setup-steps.js';
import { linePrompt, realSetupContext, type Prompt } from './setup.js';

export type UninstallCliOptions = { dryRun?: boolean; keepData?: boolean; yes?: boolean };

export type UninstallIo = {
  out?: (line: string) => void;
  err?: (line: string) => void;
  /** Answers the one question. Given, the run counts as interactive. */
  prompt?: Prompt;
  env?: NodeJS.ProcessEnv;
  /** Whether stdin and stdout are a terminal; read from the process when absent. */
  tty?: boolean;
};

/** What's left once this is done: the command itself. */
export function lastStep(repoRoot: string): string {
  return /\/Cellar\/tokentrail\//.test(repoRoot)
    ? 'Last, the command itself: brew uninstall tokentrail, then brew untap loschenbd/tokentrail.'
    : `The tokentrail command itself stays: it runs from ${repoRoot}.`;
}

/**
 * `tokentrail uninstall`. Lists everything first; changes nothing without a
 * yes (typed, or --yes). Returns the exit code.
 */
export async function runUninstall(opts: UninstallCliOptions, base?: SetupContext, io: UninstallIo = {}): Promise<number> {
  const out = io.out ?? ((line: string) => console.log(line));
  const err = io.err ?? ((line: string) => console.error(line));
  const ctx = base ?? realSetupContext();
  const items = planUninstall(ctx, { keepData: opts.keepData, env: io.env ?? process.env });
  for (const line of renderUninstallPlan(items, ctx)) out(line);
  out('');
  if (!items.some((i) => i.apply)) {
    out(lastStep(ctx.repoRoot));
    return 0;
  }
  if (opts.dryRun) {
    out(`Dry run: nothing changed. To do it: tokentrail uninstall --yes${opts.keepData ? ' --keep-data' : ''}`);
    return 0;
  }
  if (!opts.yes) {
    const tty = io.tty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
    if (!io.prompt && !tty) {
      err('Nothing changed. Run tokentrail uninstall --yes to go ahead, or --dry-run to see this list without the question.');
      return 1;
    }
    const prompt = io.prompt ?? linePrompt();
    let answer: string | null;
    try {
      answer = await prompt.ask('Remove all of this? [y/N] ');
    } finally {
      prompt.close();
    }
    if (!/^y(es)?$/i.test((answer ?? '').trim())) {
      out('Nothing changed.');
      return 0;
    }
  }
  const { lines, failures } = applyUninstall(items);
  for (const line of lines) out(line);
  if (failures.length > 0) {
    err('');
    err("Couldn't finish these:");
    for (const f of failures) err(`  · ${f}`);
    return 1;
  }
  out('');
  out(`Done: nothing Tokentrail set up is left on this Mac. ${lastStep(ctx.repoRoot)}`);
  return 0;
}
