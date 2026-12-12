import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline';
import {
  applyStep,
  planAll,
  planStep,
  renderPlan,
  renderSummaryLine,
  STEP_IDS,
  undoStep,
  type SetupContext,
  type StepId,
} from '../lib/setup-steps.js';
import { settingsDir } from '../lib/settings.js';
import { pkgRoot } from '../lib/pkg-root.js';

/** Resolves to the typed line, or null once input has ended. */
export type Prompt = { ask(question: string): Promise<string | null>; close(): void };

export function realSetupContext(): SetupContext {
  return {
    home: homedir(),
    cwd: process.cwd(),
    repoRoot: pkgRoot(),
    bin: 'tokentrail',
    settingsDir: settingsDir(),
    run: (file, args) => {
      execFileSync(file, args, { stdio: 'ignore' });
    },
    // Filled in by withInstallers(); calling one before that is a bug.
    install: {
      daemon: notLoaded,
      app: notLoaded,
      skills: notLoaded,
      hook: notLoaded,
    },
  };
}

function notLoaded(): never {
  throw new Error('Set-up installers not loaded (call withInstallers first).');
}

/** The installers `tokentrail init` uses, loaded on first use. */
export async function withInstallers(ctx: SetupContext): Promise<SetupContext> {
  const [{ installDaemon, installMenubarApp }, { runInstallSkills }, { runInstallHook }, { onPath }] = await Promise.all([
    import('./init.js'),
    import('./install-skills.js'),
    import('./install-hook.js'),
    import('./statusline.js'),
  ]);
  return {
    ...ctx,
    bin: onPath('tokentrail') ?? 'tokentrail',
    install: {
      daemon: () => installDaemon({}, ctx.repoRoot),
      app: () => installMenubarApp({}, ctx.repoRoot),
      skills: () => void runInstallSkills({}),
      hook: (repo) => void runInstallHook({ repo, manifestDir: ctx.settingsDir }),
    },
  };
}

/**
 * Reads typed lines. Lines that arrive before a question (piped input) wait
 * in a queue instead of being dropped.
 */
export function linePrompt(): Prompt {
  const rl = createInterface({ input: process.stdin, terminal: false });
  const queue: string[] = [];
  const waiters: Array<(line: string | null) => void> = [];
  let closed = false;
  rl.on('line', (line) => {
    const w = waiters.shift();
    if (w) w(line);
    else queue.push(line);
  });
  rl.on('close', () => {
    closed = true;
    while (waiters.length > 0) waiters.shift()!(null);
  });
  return {
    ask(question) {
      process.stdout.write(question);
      if (queue.length > 0) {
        const line = queue.shift()!;
        if (!process.stdin.isTTY) process.stdout.write(line + '\n');
        return Promise.resolve(line);
      }
      if (closed) {
        process.stdout.write('\n');
        return Promise.resolve(null);
      }
      return new Promise((resolve) =>
        waiters.push((line) => {
          if (!process.stdin.isTTY) process.stdout.write((line ?? '') + '\n');
          resolve(line);
        })
      );
    },
    close: () => rl.close(),
  };
}

export type WalkResult = { applied: StepId[]; stopped: boolean };

/**
 * Offer each step not yet set up, one at a time: its plan first, then a
 * yes/no question. Enter means no; q stops. `before` runs ahead of each
 * question (the first run prints its background progress there).
 */
export async function walkSetup(
  ctx: SetupContext,
  prompt: Prompt,
  out: (line: string) => void,
  before: () => void = () => {}
): Promise<WalkResult> {
  const plans = planAll(ctx);
  const done = plans.filter((p) => p.state === 'done');
  const unavailable = plans.filter((p) => p.state === 'unavailable');
  const todo = plans.filter((p) => p.state === 'todo').map((p) => p.id);
  const applied: StepId[] = [];

  out('Set-up steps. Each one shows what it writes and how to undo it. Nothing changes unless you type y.');
  if (done.length > 0) out(`Already set up: ${done.map((p) => p.title).join(', ')}.`);
  for (const p of unavailable) out(`Not available here: ${p.title}. ${p.note ?? ''}`.trimEnd());
  if (todo.length === 0) {
    out('Nothing left to offer.');
    return { applied, stopped: false };
  }

  for (let i = 0; i < todo.length; i++) {
    // Planned again just before it's shown: an earlier step can change it.
    const plan = planStep(todo[i]!, ctx);
    if (plan.state !== 'todo') continue;
    out('');
    before();
    for (const line of renderPlan(plan, { index: i + 1, total: todo.length })) out(line);
    const answer = await prompt.ask(`${plan.ask} [y/N, q to stop] `);
    const a = (answer ?? 'q').trim().toLowerCase();
    if (a === 'q' || a === 'quit') {
      out('Stopped. tokentrail setup picks up from here.');
      return { applied, stopped: true };
    }
    if (a !== 'y' && a !== 'yes') {
      out(`Skipped. Later: tokentrail setup ${plan.id} --apply`);
      continue;
    }
    try {
      for (const line of applyStep(plan.id, ctx)) out(line);
      applied.push(plan.id);
      out(`Done. Undo: tokentrail setup ${plan.id} --undo`);
    } catch (err) {
      out(`Couldn't: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { applied, stopped: false };
}

export type SetupOptions = { apply?: boolean; undo?: boolean; list?: boolean; ask?: boolean };

/** `tokentrail setup [step]`. Returns the exit code. */
export async function runSetup(step: string | undefined, opts: SetupOptions = {}, base?: SetupContext): Promise<number> {
  const out = (line: string) => console.log(line);
  const ctx = await withInstallers(base ?? realSetupContext());
  if (opts.apply && opts.undo) {
    console.error('Choose one of --apply or --undo.');
    return 1;
  }
  if (step !== undefined) {
    if (!(STEP_IDS as readonly string[]).includes(step)) {
      console.error(`Unknown step "${step}". Steps: ${STEP_IDS.join(', ')}.`);
      return 1;
    }
    const id = step as StepId;
    try {
      if (opts.undo) {
        for (const line of undoStep(id, ctx)) out(line);
        return 0;
      }
      const plan = planStep(id, ctx);
      for (const line of renderPlan(plan)) out(line);
      if (!opts.apply) {
        out('');
        out(
          plan.state === 'done'
            ? `Already set up. Undo: tokentrail setup ${id} --undo`
            : plan.state === 'unavailable'
              ? 'Not available here.'
              : `Dry run: nothing changed. To do it: tokentrail setup ${id} --apply`
        );
        return 0;
      }
      out('');
      for (const line of applyStep(id, ctx)) out(line);
      out(`Done. Undo: tokentrail setup ${id} --undo`);
      return 0;
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      return 1;
    }
  }
  const interactive = (process.stdin.isTTY && process.stdout.isTTY) || opts.ask;
  if (interactive && !opts.list && !opts.apply && !opts.undo) {
    const prompt = linePrompt();
    try {
      await walkSetup(ctx, prompt, out);
    } finally {
      prompt.close();
    }
    return 0;
  }
  const plans = planAll(ctx);
  for (const plan of plans) {
    for (const line of renderPlan(plan)) out(line);
    out('');
  }
  out('Dry run: nothing changed. tokentrail setup <step> --apply does one; run tokentrail setup in a terminal to go through them.');
  return 0;
}

/** One line per step, for the first run's closing summary. */
export function setupSummary(ctx: SetupContext): string[] {
  return planAll(ctx).map(renderSummaryLine);
}
