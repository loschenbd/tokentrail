import { fork } from 'node:child_process';
import { statSync } from 'node:fs';
import type DatabaseType from 'better-sqlite3';
import { getDb } from '../db/db.js';
import { claudeProjectsDir, listSessionFiles } from '../services/jsonl-reader.js';
import { contextCostSummary } from '../services/context-costs.js';
import { eventsVisiblePredicate, hiddenFeatureKeys } from '../dashboard/lib/hidden-projects.js';
import { visibleUsage } from '../mcp/tools.js';
import { hiddenPatternsSafe } from '../lib/output-format.js';
import { localRange, nextYmd } from '../lib/local-day.js';
import type { SetupContext } from '../lib/setup-steps.js';
import { linePrompt, realSetupContext, setupSummary, walkSetup, withInstallers, type Prompt } from './setup.js';

// The first run: read the last week of transcripts, show what it cost and
// one thing worth knowing, read the rest in the background, then offer each
// set-up step on its own. Until a step is accepted, the only thing written
// is Tokentrail's own ledger.

const DAY_MS = 86_400_000;
const usd = (n: number): string =>
  `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const pct = (part: number, total: number): number => (total > 0 ? Math.round((100 * part) / total) : 0);
const pad2 = (n: number): string => String(n).padStart(2, '0');
const localDate = (d: Date): string => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const parseDay = (day: string): Date => {
  const [y, m, d] = day.split('-').map((s) => Number.parseInt(s, 10)) as [number, number, number];
  return new Date(y, m - 1, d);
};
const shiftDays = (day: string, n: number): string => {
  const d = parseDay(day);
  return localDate(new Date(d.getFullYear(), d.getMonth(), d.getDate() + n));
};
const shortDay = (day: string): string => parseDay(day).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

// ── The figures ─────────────────────────────────────────────────────────

export type FactInputs = {
  /** Visible spend in the window. */
  total: number;
  /** Claude Code spend the cache figures are shares of. */
  cacheBase: number;
  /** Cache writes on calls that came 5–60 minutes after the one before. */
  idleShortWrite: number;
  cacheRead: number;
  /** Spend on main or master (attribution's mainline features). */
  mainline: number;
  subagents: number;
};

/**
 * One fact the totals don't show, the first that applies: context rewritten
 * after the cache expired, work done on the main line, subagents, then cache
 * reads, which almost always apply.
 */
export function pickFact(f: FactInputs): string | null {
  if (f.total <= 0) return null;
  if (f.cacheBase > 0 && f.idleShortWrite / f.cacheBase >= 0.05) {
    return (
      `${usd(f.idleShortWrite)} (${pct(f.idleShortWrite, f.cacheBase)}%) went to rewriting the context after pauses ` +
      "of 5 to 60 minutes, once Claude Code's 5-minute cache had expired."
    );
  }
  if (f.mainline / f.total >= 0.25) {
    return `${pct(f.mainline, f.total)}% (${usd(f.mainline)}) was spent on main or master rather than on a feature branch.`;
  }
  if (f.subagents / f.total >= 0.2) {
    return `${pct(f.subagents, f.total)}% (${usd(f.subagents)}) was spent by subagents your sessions started.`;
  }
  if (f.cacheBase > 0 && f.cacheRead > 0) {
    return (
      `${pct(f.cacheRead, f.cacheBase)}% (${usd(f.cacheRead)}) was cache reads: each call re-reads the conversation ` +
      'so far, so a long session costs more per message.'
    );
  }
  return null;
}

export type FirstLook = {
  from: string;
  to: string;
  totalUsd: number;
  sessions: number;
  projectCount: number;
  projects: Array<{ name: string; usd: number }>;
  features: Array<{ name: string; project: string; usd: number }>;
  fact: string | null;
};

/** The first run's figures for local days [from, to], hidden projects left out. */
export function buildFirstLook(
  db: DatabaseType.Database,
  opts: { from: string; to: string; hidden: string[]; now: Date; top?: number }
): FirstLook {
  const top = opts.top ?? 3;
  const rows = visibleUsage(db, opts.hidden, { from: opts.from, to: opts.to });
  const total = rows.reduce((a, r) => a + r.cost, 0);
  const sessions = new Set<string>();
  const projects = new Map<string, { name: string; usd: number }>();
  const features = new Map<string, { name: string; project: string; usd: number }>();
  let mainline = 0;
  for (const r of rows) {
    for (const s of r.sessionIds) sessions.add(s);
    const p = projects.get(r.projectKey) ?? { name: r.projectName, usd: 0 };
    p.usd += r.cost;
    projects.set(r.projectKey, p);
    const f = features.get(r.featureKey) ?? { name: r.featureName, project: r.projectName, usd: 0 };
    f.usd += r.cost;
    features.set(r.featureKey, f);
    if (r.featureKey.startsWith('mainline-')) mainline += r.cost;
  }
  const keys = hiddenFeatureKeys(db, opts.hidden);
  const span = localRange(opts.from, nextYmd(opts.to));
  const subagents = (
    db
      .prepare(
        `SELECT COALESCE(SUM(e.estimated_cost_usd), 0) AS u FROM usage_events e
          WHERE e.agent_id IS NOT NULL AND e.timestamp >= ? AND e.timestamp < ?
            AND ${eventsVisiblePredicate(opts.hidden, keys, 'e')}`
      )
      .get(span.start, span.end) as { u: number }
  ).u;
  // The window ends at the end of `to`, or now if that's sooner.
  const end = Math.min(opts.now.getTime(), parseDay(shiftDays(opts.to, 1)).getTime());
  const days = Math.round((parseDay(shiftDays(opts.to, 1)).getTime() - parseDay(opts.from).getTime()) / DAY_MS);
  const cs = contextCostSummary(db, { days, top: 1, now: new Date(end), hidden: opts.hidden });
  const idleShort = cs.rebuilds.find((r) => r.cause === 'idle_short');
  const byUsd = <T extends { usd: number }>(m: Map<string, T>) => [...m.values()].sort((a, b) => b.usd - a.usd);
  return {
    from: opts.from,
    to: opts.to,
    totalUsd: total,
    sessions: sessions.size,
    projectCount: projects.size,
    projects: byUsd(projects).slice(0, top),
    features: byUsd(features).slice(0, top),
    fact: pickFact({
      total,
      cacheBase: cs.total,
      idleShortWrite: idleShort?.writeCost ?? 0,
      cacheRead: cs.parts.cacheRead,
      mainline,
      subagents,
    }),
  };
}

export function renderFirstLook(look: FirstLook, heading: string): string[] {
  const lines = [
    `${heading} (${shortDay(look.from)} – ${shortDay(look.to)}): ${usd(look.totalUsd)} estimated`,
    `${look.sessions} session${look.sessions === 1 ? '' : 's'} across ${look.projectCount} project${look.projectCount === 1 ? '' : 's'}.`,
  ];
  const width = Math.max(...[...look.projects, ...look.features].map((x) => usd(x.usd).length));
  lines.push('', '  Projects');
  for (const p of look.projects) {
    lines.push(`    ${usd(p.usd).padStart(width)}  ${String(pct(p.usd, look.totalUsd)).padStart(3)}%  ${p.name}`);
  }
  // Work outside a git repo is its own feature, named after its folder:
  // listed again here it would only repeat the projects.
  if (look.features.some((f) => f.name !== f.project)) {
    lines.push('', '  Features');
    for (const f of look.features) {
      lines.push(`    ${usd(f.usd).padStart(width)}  ${f.name === f.project ? f.name : `${f.name} · ${f.project}`}`);
    }
  }
  if (look.fact) lines.push('', `  Worth knowing: ${look.fact}`);
  return lines;
}

// ── The background read ─────────────────────────────────────────────────

export type BackfillStatus = { done: number; total: number; finished: boolean; failed: boolean };
export type Backfill = { status(): BackfillStatus; detach(): void };

/** Reads the rest of the history in a child process, so questions stay instant. */
export function spawnBackfill(): Backfill {
  const st: BackfillStatus = { done: 0, total: 0, finished: false, failed: false };
  const child = fork(process.argv[1]!, ['welcome', '--backfill'], {
    execArgv: process.execArgv,
    detached: true,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  child.on('message', (m: unknown) => {
    const msg = m as { type?: string; done?: number; total?: number };
    if (msg.type === 'progress') {
      st.done = msg.done ?? st.done;
      st.total = msg.total ?? st.total;
    } else if (msg.type === 'done') {
      st.finished = true;
    }
  });
  child.on('exit', (code) => {
    if (!st.finished) {
      st.finished = code === 0;
      st.failed = code !== 0;
    }
  });
  child.on('error', () => {
    st.failed = true;
  });
  return {
    status: () => ({ ...st }),
    detach: () => {
      try {
        if (child.connected) child.disconnect();
      } catch {
        /* already gone */
      }
      child.unref();
    },
  };
}

async function quietly<T>(fn: () => Promise<T>): Promise<T> {
  const log = console.log;
  console.log = () => {};
  try {
    return await fn();
  } finally {
    console.log = log;
  }
}

/** `tokentrail welcome --backfill`: the child spawnBackfill starts. */
export async function runBackfillChild(): Promise<void> {
  const send = (m: Record<string, unknown>) => {
    try {
      if (process.send && process.connected) process.send(m);
    } catch {
      /* the first run has exited; keep reading */
    }
  };
  const { runIngest } = await import('./ingest.js');
  const { runRollup } = await import('./rollup.js');
  let last = 0;
  await quietly(async () => {
    await runIngest({
      onProgress: (done, total) => {
        const t = Date.now();
        if (done === total || t - last >= 200) {
          last = t;
          send({ type: 'progress', done, total });
        }
      },
    });
    await runRollup({ cluster: false });
  });
  send({ type: 'done' });
  if (process.connected) process.disconnect();
}

// ── The first run ───────────────────────────────────────────────────────

export type WelcomeOptions = {
  /** ask: offer each step; list: print them; none: say nothing about them. */
  setup?: 'ask' | 'list' | 'none';
  backfill?: 'background' | 'foreground';
};

export type WelcomeDeps = {
  out?: (line: string) => void;
  now?: () => Date;
  listFiles?: () => string[];
  mtimeMs?: (file: string) => number | null;
  prompt?: Prompt;
  startBackfill?: () => Backfill;
  setupContext?: () => Promise<SetupContext>;
  /** Where transcripts are read from, for the messages. */
  sourceLabel?: string;
};

export type WelcomeResult = {
  shownAt: number | null;
  look: FirstLook | null;
  applied: string[];
  backfill: 'none' | 'background' | 'foreground';
};

function fileMtime(file: string): number | null {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

export async function runWelcome(opts: WelcomeOptions = {}, deps: WelcomeDeps = {}): Promise<WelcomeResult> {
  const out = deps.out ?? ((line: string) => console.log(line));
  const now = deps.now ?? (() => new Date());
  const started = Date.now();
  const source = deps.sourceLabel ?? claudeProjectsDir().replace(process.env.HOME ?? '\u0000', '~');
  const setupMode = opts.setup ?? 'list';
  const result: WelcomeResult = { shownAt: null, look: null, applied: [], backfill: 'none' };

  out(`Tokentrail estimates what your Claude Code sessions cost, from the transcripts in ${source}.`);
  out('This first look only reads them. Nothing on this Mac changes unless you say yes to a step after it.');
  out('');

  const files = (deps.listFiles ?? listSessionFiles)();
  if (files.length === 0) {
    out(`No Claude Code transcripts in ${source} yet. Use Claude Code for a while, then run tokentrail again.`);
    out('To see what Tokentrail shows first, try it on made-up data: tokentrail demo --first-run');
    return result;
  }

  const { runIngest } = await import('./ingest.js');
  const { runRollup } = await import('./rollup.js');
  const mtime = deps.mtimeMs ?? fileMtime;
  const cutoff = now().getTime() - 7 * DAY_MS;
  const recent = files.filter((f) => (mtime(f) ?? 0) >= cutoff);
  const older = files.length - recent.length;
  const db = getDb();
  const hidden = hiddenPatternsSafe();

  // Always an explicit list: the files counted above are the files read.
  const read = async (list: string[], label: string) => {
    const t0 = Date.now();
    out(`${label}…`);
    await quietly(async () => {
      await runIngest({ files: list });
      await runRollup({ cluster: false });
    });
    return ((Date.now() - t0) / 1000).toFixed(1);
  };

  let heading = 'Last 7 days';
  let to = localDate(now());
  let readOlder = false;
  if (recent.length > 0) {
    const secs = await read(recent, `Reading the last 7 days: ${recent.length} of ${files.length} transcript files`);
    out(`Read in ${secs} s.`);
  }
  let look = buildFirstLook(db, { from: shiftDays(to, -6), to, hidden, now: now() });

  if (look.totalUsd <= 0 && older > 0) {
    // Nothing this week: read everything now and show the latest active week.
    const secs = await read(files, recent.length > 0
      ? `Nothing in the last 7 days. Reading the other ${older} transcript files`
      : `Nothing in the last 7 days. Reading all ${files.length} transcript files`);
    out(`Read in ${secs} s.`);
    readOlder = true;
    const visible = eventsVisiblePredicate(hidden, hiddenFeatureKeys(db, hidden), 'e');
    const last = (
      // The latest call's local day: the same as the latest local day, and the index finds it.
      db.prepare(`SELECT date(MAX(e.timestamp), 'localtime') AS d FROM usage_events e WHERE ${visible}`).get() as {
        d: string | null;
      }
    ).d;
    if (last) {
      to = last;
      heading = 'Your latest week with Claude Code';
      look = buildFirstLook(db, { from: shiftDays(to, -6), to, hidden, now: now() });
    }
  }

  out('');
  if (look.totalUsd <= 0) {
    out(`Tokentrail read ${files.length} transcript file${files.length === 1 ? '' : 's'} and found no priced Claude Code calls in them yet.`);
  } else {
    for (const line of renderFirstLook(look, heading)) out(line);
    result.look = look;
    result.shownAt = Date.now() - started;
  }

  let backfill: Backfill | null = null;
  if (older > 0 && !readOlder) {
    if (opts.backfill === 'foreground') {
      out('');
      const secs = await read(files, `Reading the other ${older} transcript files`);
      out(`Read in ${secs} s. The ledger now covers all of your history.`);
      result.backfill = 'foreground';
    } else {
      backfill = (deps.startBackfill ?? spawnBackfill)();
      result.backfill = 'background';
      out('');
      out(`Reading the other ${older} transcript files in the background. The figures above won't change.`);
    }
  }

  const progressLine = (): string | null => {
    if (!backfill) return null;
    const s = backfill.status();
    if (s.failed) return 'The background read stopped early. tokentrail ingest picks it up.';
    if (s.finished) return 'Background read finished: the ledger covers all of your history.';
    return s.total > 0 ? `Background read: ${s.done} of ${s.total} files.` : 'Background read: starting.';
  };

  if (setupMode !== 'none') {
    const ctx = await (deps.setupContext ?? (async () => withInstallers(realSetupContext())))();
    out('');
    if (setupMode === 'ask') {
      const prompt = deps.prompt ?? linePrompt();
      try {
        const walk = await walkSetup(ctx, prompt, out, () => {
          const line = progressLine();
          if (line) out(line);
        });
        result.applied = walk.applied;
      } finally {
        if (!deps.prompt) prompt.close();
      }
    } else {
      out('Set-up steps, none applied yet:');
      for (const line of setupSummary(ctx)) out(line);
      out('Run tokentrail setup to go through them one at a time, each with what it writes and how to undo it.');
    }
  }

  out('');
  if (result.applied.length === 0) out("Nothing changed outside Tokentrail's ledger.");
  const last = progressLine();
  if (last) out(backfill && !backfill.status().finished ? `${last} It keeps going after this exits.` : last);
  out('More: tokentrail report · tokentrail dashboard · tokentrail --help');
  backfill?.detach();
  return result;
}

/** True when there's no ledger yet, or it holds no usage. Bare `tokentrail` then runs the first run. */
export async function ledgerIsEmpty(): Promise<boolean> {
  const { existsSync } = await import('node:fs');
  const { resolveTrackerDbPath } = await import('../lib/tracker-db-path.js');
  if (!existsSync(resolveTrackerDbPath())) return true;
  try {
    return !getDb().prepare('SELECT 1 FROM usage_events LIMIT 1').get();
  } catch {
    return true;
  }
}
