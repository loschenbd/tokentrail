import type DatabaseType from 'better-sqlite3';
import {
  explainStep,
  isFeatureBranch,
  offBranchPlace,
  spendOutcome,
  SPEND_OUTCOMES,
  type BranchMerge,
  type FeatureStep,
  type OffBranchPlace,
  type SpendOutcome,
  type StepExplanation,
} from '../../lib/attribution.js';
import { resolveFeatureWithLevel, SOURCE_VALUES, type UsageSource } from '../../lib/feature-aggregate.js';
import { localYmd } from './spend.js';
import { canonicalModelId } from '../../lib/rate-book.js';
import { loadRateBook } from '../../db/model-rates.js';
import type { CostedRow } from '../../db/reprice.js';
import { addToKinds, emptyKinds, kindRows, type KindRow, type TokenKind } from './token-kinds.js';
import { bucketProject } from '../lib/project-bucket.js';
import { eventsVisiblePredicate, hiddenFeatureKeys, repoVisiblePredicate } from '../lib/hidden-projects.js';
import { SIGNAL_COLUMNS, SIGNAL_JOINS, stepOf, tildify, type SignalRow } from './feature-provenance.js';

// What today's spend built: every call placed in one outcome (shipped, in
// flight, exploring, main & unplaced; the rule is spendOutcome in
// lib/attribution.ts), and the same calls cut four ways for the tabs under
// it. Reads today's calls with the day trail's window and visibility, so the
// outcomes add up to the figure at the top of the page.

/** The cuts under the outcome bar, in tab order. */
export const BUILT_TABS = ['features', 'projects', 'models', 'kinds'] as const;
export type BuiltTab = (typeof BUILT_TABS)[number];

export type OutcomeSlice = {
  outcome: SpendOutcome;
  usd: number;
  /** Shipped: PRs it led to. In flight: branches. Exploring: named pieces of work. Main: 0. */
  count: number;
  /** Shipped only: branches it led to that merged in git with no PR. */
  gitMerges: number;
};

/** A PR, or (number null) a merge git history shows with no PR. */
export type BuiltPr = { repo: string; number: number | null; state: 'merged' | 'open' };

export type BuiltFeature = {
  key: string;
  name: string;
  projectKey: string;
  projectName: string;
  /** The branch most of its spend ran on, when it had one of its own. */
  branch: string | null;
  /** With no branch: where most of its spend ran. */
  place: OffBranchPlace;
  /** The outcome most of its spend landed in. */
  outcome: SpendOutcome;
  /** Shipped: the latest merge its spend led to. In flight: a PR still open from its branch. */
  pr: BuiltPr | null;
  /** How it got its name, when that was worked out rather than given. */
  inferred: StepExplanation | null;
  usd: number;
  sessions: number;
};

export type BuiltProject = {
  key: string;
  name: string;
  usd: number;
  sessions: number;
  features: number;
  byOutcome: Record<SpendOutcome, number>;
  /** Spend by local day (YYYY-MM-DD), for a window's small multiples. */
  byDay: Record<string, number>;
};

export type BuiltModel = { model: string; usd: number; calls: number; tokens: number };

export type { TokenKind };
/** Tokens of one kind (web search: requests), and the share of the cost they carried. */
export type BuiltKind = KindRow;

export type WhatItBuilt = {
  totalUsd: number;
  /** All four outcomes in SPEND_OUTCOMES order; an empty one has usd 0. */
  flow: OutcomeSlice[];
  features: BuiltFeature[];
  projects: BuiltProject[];
  models: BuiltModel[];
  kinds: {
    rows: BuiltKind[];
    /** Spend the rate card can't split by kind: a model it doesn't price. */
    unsplitUsd: number;
  };
};

type EventRow = SignalRow &
  CostedRow & {
    session_id: string;
    usd: number;
  };

type BranchPr = { number: number; mergedAtMs: number | null; open: boolean; key: string };

type FeatureAcc = {
  key: string;
  name: string;
  projectKey: string;
  projectName: string;
  usd: number;
  sessions: Set<string>;
  byOutcome: Map<SpendOutcome, number>;
  byBranch: Map<string, { usd: number; repo: string }>;
  /** The step behind most of its spend, with what explains it. */
  steps: Map<string, { usd: number; step: FeatureStep; branch: string | null; folder: string | null }>;
  /** The merges its spend led to, by mergeKey. */
  shippedTo: Map<string, BuiltPr & { atMs: number }>;
};

type ProjectAcc = Omit<BuiltProject, 'byDay'> & { sessionSet: Set<string>; featureSet: Set<string>; dayMap: Map<string, number> };

/**
 * Today's calls by default. Spend passes a window of local days (`from` and
 * `to`, inclusive, YYYY-MM-DD) and, under a source view, the source.
 */
export function buildWhatItBuilt(
  db: DatabaseType.Database,
  opts: { now?: Date; hidden?: string[]; from?: string; to?: string; source?: UsageSource } = {}
): WhatItBuilt {
  const now = opts.now ?? new Date();
  const hidden = opts.hidden ?? [];
  const visible = eventsVisiblePredicate(hidden, hiddenFeatureKeys(db, hidden), 'e');
  const day = (ymd: string | undefined, plus: number) => {
    if (!ymd) return new Date(now.getFullYear(), now.getMonth(), now.getDate() + plus);
    const [y, m, d] = ymd.split('-').map(Number) as [number, number, number];
    return new Date(y, m - 1, d + plus);
  };
  const start = day(opts.from, 0);
  const end = day(opts.to ?? opts.from, 1);
  const bySource = opts.source ? `AND e.source IN (${SOURCE_VALUES[opts.source].map((v) => `'${v}'`).join(', ')})` : '';

  const prsByBranch = branchPrs(db, hidden);
  const gitMerged = gitMerges(db, hidden);
  const book = loadRateBook(db);

  // The window's calls, walked one at a time. A busy month is tens of
  // thousands of them, and held at once they took the daemon past 400 MB for
  // a fold under 1 MB. An open walk stops the connection writing (ingest
  // shares it), so it opens in the loop below, which always closes it.
  const walk = db
    .prepare(
      `SELECT ${SIGNAL_COLUMNS},
              e.session_id, e.timestamp, e.estimated_cost_usd AS usd, e.model,
              e.input_tokens, e.output_tokens, e.cache_write_tokens, e.cache_write_1h_tokens,
              e.cache_read_tokens, e.speed, e.inference_geo, e.web_search_requests,
              e.refusal_category, e.iterations_json, e.source
         ${SIGNAL_JOINS}
        WHERE e.timestamp >= ? AND e.timestamp < ? AND ${visible} ${bySource}
        ORDER BY e.timestamp, e.id`
    );

  const flow = new Map(SPEND_OUTCOMES.map((o) => [o, { usd: 0, things: new Set<string>() }]));
  const features = new Map<string, FeatureAcc>();
  const projects = new Map<string, ProjectAcc>();
  const models = new Map<string, BuiltModel>();
  const kinds = emptyKinds();
  let total = 0;

  for (const r of walk.iterate(start.toISOString(), end.toISOString()) as IterableIterator<EventRow>) {
    const usd = r.usd || 0;
    total += usd;
    const res = resolveFeatureWithLevel(r);
    const step = stepOf(r, res.level, res.source, res.key);
    const repo = r.repo ?? '';
    const onBranch = isFeatureBranch(repo, r.branch);
    const branch = onBranch ? (r.branch ?? '').trim().replace(/^origin\//, '') : null;
    const bk = branch ? branchKey(repo, branch) : null;
    const merges: BranchMerge[] = bk ? branchMerges(prsByBranch.get(bk) ?? [], gitMerged.get(bk)) : [];
    const { outcome, merge } = spendOutcome({
      atMs: Date.parse(r.timestamp),
      onFeatureBranch: onBranch,
      merges,
      step,
      featureKey: res.key,
    });
    // A merge by its PR, or by its branch when git saw it with no PR.
    const mergeKey = merge ? (merge.pr ?? `git\u0000${bk}`) : null;

    // The outcome bar, and what each slice counts.
    const slot = flow.get(outcome)!;
    slot.usd += usd;
    if (mergeKey) slot.things.add(mergeKey);
    else if (outcome === 'in-flight' && bk) slot.things.add(bk);
    else if (outcome === 'exploring') slot.things.add(res.key);

    // Features.
    const { projectKey, projectName } = bucketProject({ featureKey: res.key, featureName: res.name, repo: r.repo || null });
    let f = features.get(res.key);
    if (!f) {
      f = {
        key: res.key, name: res.name, projectKey, projectName, usd: 0, sessions: new Set(),
        byOutcome: new Map(), byBranch: new Map(), steps: new Map(), shippedTo: new Map(),
      };
      features.set(res.key, f);
    }
    f.usd += usd;
    f.sessions.add(r.session_id);
    f.byOutcome.set(outcome, (f.byOutcome.get(outcome) ?? 0) + usd);
    if (branch) {
      const b = f.byBranch.get(branch) ?? { usd: 0, repo };
      b.usd += usd;
      f.byBranch.set(branch, b);
    }
    const ctx = { branch: r.branch || null, folder: r.project_dir ? tildify(r.project_dir) : null };
    const stepId = `${step}\u0000${step === 'folder' ? ctx.folder : ctx.branch}`;
    const s = f.steps.get(stepId) ?? { usd: 0, step, ...ctx };
    s.usd += usd;
    f.steps.set(stepId, s);
    if (merge && mergeKey) {
      const at = merge.pr ? merge.pr.lastIndexOf('#') : -1;
      f.shippedTo.set(mergeKey, {
        repo,
        number: merge.pr ? Number(merge.pr.slice(at + 1)) : null,
        state: 'merged',
        atMs: merge.atMs,
      });
    }

    // Projects.
    let p = projects.get(projectKey);
    if (!p) {
      p = {
        key: projectKey, name: projectName, usd: 0, sessions: 0, features: 0,
        byOutcome: { shipped: 0, 'in-flight': 0, exploring: 0, main: 0 },
        sessionSet: new Set(), featureSet: new Set(), dayMap: new Map(),
      };
      projects.set(projectKey, p);
    }
    p.usd += usd;
    p.byOutcome[outcome] += usd;
    const ymd = localYmd(new Date(r.timestamp));
    p.dayMap.set(ymd, (p.dayMap.get(ymd) ?? 0) + usd);
    p.sessionSet.add(r.session_id);
    p.featureSet.add(res.key);

    // Models, by canonical id (no snapshot date, no provider prefix).
    const model = r.model ? canonicalModelId(r.model) : 'unknown';
    const m = models.get(model) ?? { model, usd: 0, calls: 0, tokens: 0 };
    m.usd += usd;
    m.calls += 1;
    m.tokens += r.input_tokens + r.output_tokens + r.cache_read_tokens + r.cache_write_tokens;
    models.set(model, m);

    // Token kinds, in the rate card's proportions (data/token-kinds.ts).
    addToKinds(kinds, r, usd, book);
  }

  const byUsd = <T extends { usd: number }>(a: T, b: T) => b.usd - a.usd;
  return {
    totalUsd: round2(total),
    flow: SPEND_OUTCOMES.map((o) => {
      const s = flow.get(o)!;
      const git = o === 'shipped' ? [...s.things].filter((k) => k.startsWith('git\u0000')).length : 0;
      return { outcome: o, usd: round2(s.usd), count: o === 'main' ? 0 : s.things.size - git, gitMerges: git };
    }),
    features: [...features.values()].map((f) => toFeature(f, prsByBranch)).sort(byUsd),
    projects: [...projects.values()]
      .map(({ sessionSet, featureSet, dayMap, ...p }) => ({
        ...p,
        usd: round2(p.usd),
        sessions: sessionSet.size,
        features: featureSet.size,
        byOutcome: Object.fromEntries(SPEND_OUTCOMES.map((o) => [o, round2(p.byOutcome[o])])) as Record<SpendOutcome, number>,
        byDay: Object.fromEntries([...dayMap].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([d, v]) => [d, round2(v)])),
      }))
      .sort(byUsd),
    models: [...models.values()].map((m) => ({ ...m, usd: round2(m.usd) })).sort(byUsd),
    kinds: { rows: kindRows(kinds), unsplitUsd: round2(kinds.unsplitUsd) },
  };
}

// PRs by the branch they came from. A PR can show up in several sessions'
// rows; its merge time is the earliest recorded, and it's open only if no
// row has it merged and one says open.
function branchPrs(db: DatabaseType.Database, hidden: string[]): Map<string, BranchPr[]> {
  const out = new Map<string, BranchPr[]>();
  const rows = db
    .prepare(
      `SELECT repo, pr_number AS number, MAX(head_branch) AS branch,
              MIN(merged_at) AS mergedAt, MAX(pr_state = 'open') AS isOpen
         FROM session_prs
        WHERE head_branch IS NOT NULL AND head_branch <> '' AND ${repoVisiblePredicate(hidden, 'repo')}
        GROUP BY repo, pr_number`
    )
    .all() as Array<{ repo: string; number: number; branch: string; mergedAt: string | null; isOpen: number }>;
  for (const p of rows) {
    const k = branchKey(p.repo, p.branch.replace(/^origin\//, ''));
    const list = out.get(k) ?? [];
    const mergedAtMs = p.mergedAt ? Date.parse(p.mergedAt) : null;
    list.push({ number: p.number, mergedAtMs, open: mergedAtMs === null && p.isOpen === 1, key: `${p.repo}#${p.number}` });
    out.set(k, list);
  }
  return out;
}

// Branches git history shows merged into the main line (`tokentrail merges`),
// when: the fallback for branches with no merged PR, as on the project page.
function gitMerges(db: DatabaseType.Database, hidden: string[]): Map<string, number> {
  const out = new Map<string, number>();
  const rows = db
    .prepare(
      `SELECT repo, branch, merged_at AS mergedAt
         FROM branch_merges
        WHERE merged_at IS NOT NULL AND ${repoVisiblePredicate(hidden, 'repo')}`
    )
    .all() as Array<{ repo: string; branch: string; mergedAt: string }>;
  for (const m of rows) {
    const at = Date.parse(m.mergedAt);
    if (Number.isFinite(at)) out.set(branchKey(m.repo, m.branch.replace(/^origin\//, '')), at);
  }
  return out;
}

/** A branch's merges: its merged PRs, or failing any, the merge git saw. */
function branchMerges(prs: readonly BranchPr[], gitAtMs: number | undefined): BranchMerge[] {
  const merged = prs.filter((p) => p.mergedAtMs !== null).map((p) => ({ atMs: p.mergedAtMs!, pr: p.key }));
  if (merged.length > 0) return merged;
  return gitAtMs !== undefined ? [{ atMs: gitAtMs, pr: null }] : [];
}

function toFeature(f: FeatureAcc, prs: Map<string, BranchPr[]>): BuiltFeature {
  const order = (o: SpendOutcome) => SPEND_OUTCOMES.indexOf(o);
  const outcome = [...f.byOutcome.entries()].sort((a, b) => b[1] - a[1] || order(a[0]) - order(b[0]))[0]![0];
  const top = [...f.byBranch.entries()].sort((a, b) => b[1].usd - a[1].usd)[0];
  const branch = top?.[0] ?? null;

  let pr: BuiltPr | null = null;
  if (outcome === 'shipped') {
    const latest = [...f.shippedTo.values()].sort((a, b) => b.atMs - a.atMs)[0];
    if (latest) pr = { repo: latest.repo, number: latest.number, state: 'merged' };
  } else if (outcome === 'in-flight' && top) {
    const open = (prs.get(branchKey(top[1].repo, top[0])) ?? []).filter((p) => p.open).sort((a, b) => b.number - a.number)[0];
    if (open) pr = { repo: top[1].repo, number: open.number, state: 'open' };
  }

  const s = [...f.steps.values()].sort((a, b) => b.usd - a.usd)[0]!;
  const how = explainStep(s.step, { branch: s.branch, folder: s.folder });
  return {
    key: f.key,
    name: f.name,
    projectKey: f.projectKey,
    projectName: f.projectName,
    branch,
    outcome,
    pr,
    place: offBranchPlace(s.step),
    inferred: how.inferred ? how : null,
    usd: round2(f.usd),
    sessions: f.sessions.size,
  };
}

function branchKey(repo: string, branch: string): string {
  return `${repo}\u0000${branch}`;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
