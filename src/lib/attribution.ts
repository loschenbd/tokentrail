import { getConfig, type TokentrailConfig } from './config.js';

export type AttributionInput = {
  repo: string;
  branch: string;
  prLabels?: ReadonlyArray<string>;
  prTitle?: string | null;
};

export type Attribution = {
  featureKey: string;
  featureName: string;
  source:
    | 'override'
    | 'pr-label'
    | 'pr-title'
    | 'branch-prefix'
    | 'mainline'
    | 'branch-slug';
};

const DEFAULT_MAINLINE: ReadonlySet<string> = new Set([
  'main',
  'master',
  'develop',
  'staging',
]);

// Labels we ignore as feature signal — too generic to be meaningful.
const GENERIC_LABELS = new Set([
  'bug',
  'enhancement',
  'feature',
  'good first issue',
  'help wanted',
  'duplicate',
  'invalid',
  'question',
  'wontfix',
  'documentation',
  'dependencies',
  'chore',
  'ci',
  'ready for review',
  'in progress',
  'wip',
]);

type DefaultBranchPattern = {
  pattern: RegExp;
  key: (slug: string) => string;
  name: (slug: string) => string;
};

const DEFAULT_BRANCH_PATTERNS: ReadonlyArray<DefaultBranchPattern> = [
  {
    pattern: /^(?:feature|feat)\/(.+)$/i,
    key: (s) => slugify(s),
    name: (s) => humanize(s),
  },
  {
    pattern: /^(?:fix|bugfix|hotfix)\/(.+)$/i,
    key: (s) => `fix-${slugify(s)}`,
    name: (s) => `Fix: ${humanize(s)}`,
  },
  {
    pattern: /^chore\/(.+)$/i,
    key: (s) => `chore-${slugify(s)}`,
    name: (s) => `Chore: ${humanize(s)}`,
  },
  {
    pattern: /^(?:spike|research)\/(.+)$/i,
    key: (s) => `research-${slugify(s)}`,
    name: (s) => `Research: ${humanize(s)}`,
  },
  {
    pattern: /^(?:deps|dependabot)\/.+$/i,
    key: () => 'deps-update',
    name: () => 'Dependency updates',
  },
];

export function attribute(
  input: AttributionInput,
  config: TokentrailConfig = getConfig()
): Attribution {
  // 1. Manual override (from config file)
  const overrideKey = `${input.repo}:${input.branch}`;
  const override = config.featureOverrides[overrideKey];
  if (override) {
    return {
      featureKey: override.featureKey,
      featureName: override.featureName,
      source: 'override',
    };
  }

  // 2. PR label (non-generic only)
  for (const label of input.prLabels ?? []) {
    const normalized = label.trim().toLowerCase();
    if (!normalized) continue;
    if (GENERIC_LABELS.has(normalized)) continue;
    return {
      featureKey: slugify(label),
      featureName: label,
      source: 'pr-label',
    };
  }

  // 3. PR title
  if (input.prTitle && input.prTitle.trim().length > 0) {
    return {
      featureKey: slugify(input.prTitle),
      featureName: input.prTitle.trim(),
      source: 'pr-title',
    };
  }

  // 4a. Built-in branch prefix patterns
  for (const { pattern, key, name } of DEFAULT_BRANCH_PATTERNS) {
    const m = input.branch.match(pattern);
    if (m) {
      const tail = m[1] ?? '';
      return {
        featureKey: key(tail),
        featureName: name(tail),
        source: 'branch-prefix',
      };
    }
  }

  // 4b. User-configured branch prefix patterns (.tokentrail.json)
  for (const { pattern, keyPrefix, namePrefix } of config.extraBranchPatterns) {
    const m = input.branch.match(pattern);
    if (m) {
      const tail = m[1] ?? '';
      return {
        featureKey: `${keyPrefix}${slugify(tail)}`,
        featureName: `${namePrefix}${humanize(tail)}`,
        source: 'branch-prefix',
      };
    }
  }

  // 5. Mainline fallback — scope by repo so two repos' main branches don't
  // collapse into one giant bucket. Falls back to a global key only when
  // the repo is empty (shouldn't happen, but be defensive).
  const branchLower = input.branch.toLowerCase();
  if (isMainline(branchLower, config)) {
    if (input.repo) {
      const repoSlug = slugify(input.repo);
      const repoLabel = input.repo.split('/').pop() ?? input.repo;
      return {
        featureKey: `mainline-${repoSlug}-${branchLower}`,
        featureName: `${repoLabel} (${input.branch})`,
        source: 'mainline',
      };
    }
    return {
      featureKey: `mainline-${branchLower}`,
      featureName: `Mainline (${input.branch})`,
      source: 'mainline',
    };
  }

  // 6. Default: slugified branch name
  return {
    featureKey: slugify(input.branch),
    featureName: humanize(input.branch),
    source: 'branch-slug',
  };
}

function isMainline(branchLower: string, config: TokentrailConfig): boolean {
  if (DEFAULT_MAINLINE.has(branchLower)) return true;
  for (const extra of config.extraMainlineBranches) {
    if (extra.toLowerCase() === branchLower) return true;
  }
  return false;
}

export function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'untitled';
}

function humanize(s: string): string {
  const cleaned = s.replace(/[-_/]+/g, ' ').trim();
  if (!cleaned) return 'Untitled';
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

// ---------------------------------------------------------------------------
// Commit ↔ session credit
//
// Which session made a commit. Two rules, strongest first:
//   1. Trailer. Claude Code writes `Claude-Session: https://claude.ai/code/
//      session_…` into its commits and records the same id in the session's
//      transcript (a remote_session_change attachment, captured by ingest as
//      a 'remote' git signal). A commit whose trailer names a known session
//      belongs to that session (or sessions — a resumed session keeps the
//      id), wherever it was made, subagents and worktrees included.
//   2. Activity. Otherwise, a commit made in a session's repo (any worktree
//      of it — repos are keyed by git's common dir) while the session was
//      working: its events, subagents included, bracket the commit (see
//      activeNear). When several sessions qualify and the commit's branch is
//      known, the ones seen on that branch at the time win.
// Stash entries are never credited.
// ---------------------------------------------------------------------------

// git stores a stash as commits: "WIP on <branch>: <sha> <subject>" (a merge)
// with an "index on <branch>: …" parent and, with -u, an "untracked files on
// <branch>: …" one.
const STASH_SUBJECT_RE = /^(?:WIP on|index on|untracked files on) .*?: [0-9a-f]{7,40}(?: |$)/;

export function isStashCommit(subject: string): boolean {
  return STASH_SUBJECT_RE.test(subject);
}

// "https://claude.ai/code/session_01AbC" → "session_01AbC". null for
// anything else.
export function remoteSessionId(url: string | null | undefined): string | null {
  if (!url) return null;
  const m = url.match(/claude\.ai\/code\/(session_[A-Za-z0-9]+)/);
  return m ? m[1]! : null;
}

// The claude.ai session ids in a commit message's Claude-Session trailers. A
// squash merge can carry several (one per squashed commit's session).
export function claudeSessionTrailers(message: string | null | undefined): string[] {
  if (!message) return [];
  const out = new Set<string>();
  for (const m of message.matchAll(/^Claude-Session:[ \t]*(\S+)[ \t]*$/gim)) {
    const id = remoteSessionId(m[1]);
    if (id) out.add(id);
  }
  return [...out];
}

export const COMMIT_ACTIVITY_BEFORE_MS = 20 * 60_000;
export const COMMIT_ACTIVITY_AFTER_MS = 5 * 60_000;
// Git's clock and the transcript's agree to within this.
export const COMMIT_CLOCK_SKEW_MS = 60_000;
// Slack around a git signal's first/last sighting (cwd or branch spans).
export const SIGNAL_SPAN_PAD_MS = 10 * 60_000;

export type TimeSpan = { fromMs: number; toMs: number };

export type SessionGitActivity = {
  sessionId: string;
  firstMs: number;
  lastMs: number;
  // Every priced event's time, main thread and subagents, ascending.
  eventTimesMs: number[];
  // Repos (by git common dir) the session worked in, and when: its project
  // dir's repo for the whole session, plus repos of the working directories
  // its transcript lines recorded, for the span each was seen.
  repoSpans: Map<string, TimeSpan[]>;
  // Branches its transcript lines recorded (gitBranch), with spans.
  branchSpans: Map<string, TimeSpan[]>;
};

export type CommitForCredit = {
  subject: string;
  authoredMs: number;
  repoKey: string;
  // Branch the commit was made on, or '' when unknown.
  branch: string;
  // claude.ai session ids from its Claude-Session trailers.
  remoteIds: string[];
};

export type CommitCredit = {
  sessionIds: string[];
  source: 'trailer' | 'activity' | null;
};

// True when the session was working at tMs: it has an event shortly before
// (the call that ran git) and shortly after (the reply to its result) —
// within COMMIT_ACTIVITY_BEFORE_MS / COMMIT_ACTIVITY_AFTER_MS, give or take
// COMMIT_CLOCK_SKEW_MS. A session that had already stopped, or hadn't yet
// started, doesn't bracket the commit.
export function activeNear(s: SessionGitActivity, tMs: number): boolean {
  return (
    hasEventIn(s.eventTimesMs, tMs - COMMIT_ACTIVITY_BEFORE_MS, tMs + COMMIT_CLOCK_SKEW_MS) &&
    hasEventIn(s.eventTimesMs, tMs - COMMIT_CLOCK_SKEW_MS, tMs + COMMIT_ACTIVITY_AFTER_MS)
  );
}

// Binary search: any value of the ascending array `a` in [lo, hi].
function hasEventIn(a: number[], lo: number, hi: number): boolean {
  let l = 0;
  let r = a.length;
  while (l < r) {
    const mid = (l + r) >> 1;
    if (a[mid]! < lo) l = mid + 1;
    else r = mid;
  }
  return l < a.length && a[l]! <= hi;
}

function inSpans(spans: TimeSpan[] | undefined, tMs: number, padMs: number): boolean {
  if (!spans) return false;
  return spans.some((sp) => tMs >= sp.fromMs - padMs && tMs <= sp.toMs + padMs);
}

export function creditCommit(
  commit: CommitForCredit,
  repoSessions: ReadonlyArray<SessionGitActivity>,
  ownersByRemoteId: ReadonlyMap<string, ReadonlyArray<SessionGitActivity>>
): CommitCredit {
  if (isStashCommit(commit.subject)) return { sessionIds: [], source: null };
  const t = commit.authoredMs;

  // 1. Trailer.
  const owners = new Map<string, SessionGitActivity>();
  for (const id of commit.remoteIds) {
    for (const s of ownersByRemoteId.get(id) ?? []) owners.set(s.sessionId, s);
  }
  if (owners.size > 0) {
    const all = [...owners.values()];
    const active = all.filter((s) => activeNear(s, t));
    const spanning = all.filter((s) => t >= s.firstMs - SIGNAL_SPAN_PAD_MS && t <= s.lastMs + SIGNAL_SPAN_PAD_MS);
    const pick = active.length > 0 ? active : spanning.length > 0 ? spanning : all;
    return { sessionIds: pick.map((s) => s.sessionId).sort(), source: 'trailer' };
  }

  // 2. Activity in the commit's repo.
  let candidates = repoSessions.filter(
    (s) => inSpans(s.repoSpans.get(commit.repoKey), t, SIGNAL_SPAN_PAD_MS) && activeNear(s, t)
  );
  if (candidates.length > 1 && commit.branch) {
    const onBranch = candidates.filter((s) =>
      inSpans(s.branchSpans.get(commit.branch), t, SIGNAL_SPAN_PAD_MS)
    );
    if (onBranch.length > 0) candidates = onBranch;
  }
  if (candidates.length === 0) return { sessionIds: [], source: null };
  return { sessionIds: candidates.map((s) => s.sessionId).sort(), source: 'activity' };
}

// A session ↔ PR link stands when the PR was not already merged before the
// session began (a session can't have shipped work merged before it
// started), and its head branch is still one of the branches the session
// is linked to (checked out during it, or holding its commits).
export function prLinkStands(link: {
  mergedAt: string | null;
  sessionFirstSeenAt: string | null;
  headBranch: string | null;
  candidateBranches: ReadonlySet<string>;
}): boolean {
  if (link.mergedAt && link.sessionFirstSeenAt) {
    const merged = Date.parse(link.mergedAt);
    const began = Date.parse(link.sessionFirstSeenAt);
    if (Number.isFinite(merged) && Number.isFinite(began) && merged < began) return false;
  }
  const head = (link.headBranch ?? '').replace(/^origin\//, '');
  if (head && !link.candidateBranches.has(head)) return false;
  return true;
}

// --- Per-PR receipts ---------------------------------------------------------
//
// A session's spend is sliced at its commit and merge boundaries: each priced
// event goes to the first boundary at or after it, so a PR gets the spend that
// led up to its commits and its merge. Spend after a session's last boundary
// shipped nothing (yet). Every event lands in exactly one bucket, so a
// session's buckets always add up to its total.

export const NOT_SHIPPED = 'not-shipped';

// source: the usage source that priced it (jsonl, copilot, ...), for the price basis.
export type SpendEvent = { atMs: number; usd: number; source?: string };
// bucket: the shipped PR a commit or merge belongs to, or any other label
// (commits outside a merged PR).
export type SpendBoundary = { atMs: number; bucket: string };

export function sliceSessionSpend(
  events: readonly SpendEvent[],
  boundaries: readonly SpendBoundary[]
): Map<string, number> {
  const bucketOf = spendBucketer(boundaries);
  const out = new Map<string, number>();
  for (const e of events) {
    if (!Number.isFinite(e.atMs) || !e.usd) continue;
    const bucket = bucketOf(e.atMs);
    out.set(bucket, (out.get(bucket) ?? 0) + e.usd);
  }
  return out;
}

/** The bucket one event's spend goes to, by the rule above. Receipts use it
 *  to label each call with the PR it led to. */
export function spendBucketer(boundaries: readonly SpendBoundary[]): (atMs: number) => string {
  // Stable by time: of two boundaries at the same instant the first takes
  // the spend before them.
  const marks = boundaries
    .map((b, i) => ({ ...b, i }))
    .filter((b) => Number.isFinite(b.atMs))
    .sort((a, b) => a.atMs - b.atMs || a.i - b.i);
  return (atMs) => {
    let lo = 0;
    let hi = marks.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (marks[mid]!.atMs < atMs) lo = mid + 1;
      else hi = mid;
    }
    return lo < marks.length ? marks[lo]!.bucket : NOT_SHIPPED;
  };
}

// --- Cost per PR: which PRs count, and how each figure was made -------------
//
// Method (session-joined): a PR's figure is the spend of the sessions that
// made its commits, cut by the rule above. A cost per PR counts only PRs that
// have been merged for N calendar days (prSurvivalDays, default 14) with no
// revert seen. A PR merged more recently is settling; one a later commit
// reverted is reverted; a PR that is itself a revert is a revert. None of
// them is a failure: they just aren't in the unit cost.

export const DEFAULT_PR_SURVIVAL_DAYS = 14;
export const PER_PR_METHOD = 'session-joined' as const;
export const PER_PR_METHOD_TEXT =
  'each PR gets the spend of the sessions that made its commits, up to each commit and its merge';

// Claude Code calls are priced from Tokentrail's rate book at the API list
// price in force on the day of the call; Copilot turns carry Copilot's own
// recorded cost (AI credits).
export type PriceBasis = 'list-price' | 'vendor-recorded' | 'mixed';
export const PRICE_BASIS_TEXT: Record<PriceBasis, string> = {
  'list-price': 'API list prices on the day of use',
  'vendor-recorded': "the tool's own recorded cost",
  mixed: "API list prices on the day of use, and the tool's own recorded cost where it keeps one",
};

export function priceBasisOf(sources: Iterable<string | null | undefined>): PriceBasis | null {
  let list = false;
  let vendor = false;
  for (const s of sources) {
    if (s === 'copilot') vendor = true;
    else list = true;
  }
  return list && vendor ? 'mixed' : vendor ? 'vendor-recorded' : list ? 'list-price' : null;
}

// What a revert commit says it reverts: git's `Revert "<subject>"` with
// "This reverts commit <sha>", a reverted merge's "Merge pull request #N",
// or GitHub's revert PR ("Reverts owner/repo#N", or squashed with its own
// "(#M)" after the quotes).
export type RevertRef = { prNumber: number | null; sha: string | null; subject: string | null };

const REVERT_SUBJECT_RE = /^Revert "(.+)"(?:\s\(#\d+\))?$/;
const REVERTS_SHA_RE = /This reverts commit ([0-9a-f]{7,40})/;
const REVERTS_PR_RE = /^Reverts [\w.-]+\/[\w.-]+#(\d+)\s*$/m;
const SQUASH_TAIL_RE = /\s\(#(\d+)\)$/;
const MERGE_PR_RE = /^Merge pull request #(\d+) /;

export function parseRevert(subject: string, body?: string | null): RevertRef | null {
  const inner = subject.match(REVERT_SUBJECT_RE)?.[1] ?? null;
  const sha = body?.match(REVERTS_SHA_RE)?.[1] ?? null;
  const fromBody = body?.match(REVERTS_PR_RE)?.[1];
  if (inner === null && sha === null && fromBody === undefined) return null;
  const fromSubject = inner?.match(SQUASH_TAIL_RE)?.[1] ?? inner?.match(MERGE_PR_RE)?.[1];
  const n = fromSubject ?? fromBody;
  return { prNumber: n === undefined ? null : Number(n), sha, subject: inner };
}

export function isRevertTitle(title: string): boolean {
  return title.startsWith('Revert "');
}

export type RevertCommit = { sha: string; subject: string; body?: string | null; repo: string | null };

export type PrForStanding = {
  key: string;
  repo: string;
  prNumber: number;
  title: string;
  mergedAt: string | null;
  // The PR's commits, for reverts that name a commit rather than the PR.
  shas: string[];
  subjects: string[];
};

export type PrOutcome = 'survived' | 'settling' | 'reverted' | 'revert';
export type PrStanding = {
  outcome: PrOutcome;
  // Local date it merged, and whole days since.
  mergedOn: string | null;
  daysIn: number | null;
  // The commit that reverted it.
  revertedBy: string | null;
};

export function prStandings(
  prs: readonly PrForStanding[],
  reverts: readonly RevertCommit[],
  opts: { today: string; survivalDays: number }
): Map<string, PrStanding> {
  const parsed = reverts
    .map((c) => ({ c, ref: parseRevert(c.subject, c.body) }))
    .filter((x): x is { c: RevertCommit; ref: RevertRef } => x.ref !== null);
  const sameSha = (a: string, b: string) => a.startsWith(b) || b.startsWith(a);
  // A revert that a later commit reverted (a reland) no longer counts.
  const live = parsed.filter(
    ({ c }) =>
      !parsed.some(
        (o) =>
          o.c !== c &&
          (o.c.repo ?? c.repo) === (c.repo ?? o.c.repo) &&
          ((o.ref.sha !== null && sameSha(o.ref.sha, c.sha)) || o.ref.subject === c.subject)
      )
  );
  // A revert that names a commit Tokentrail knows matches by that commit
  // only; the subject is the fallback for one it doesn't ("wip" is in many PRs).
  const known = prs.flatMap((p) => p.shas);
  const out = new Map<string, PrStanding>();
  for (const pr of prs) {
    const mergedOn = pr.mergedAt ? localDay(pr.mergedAt) : null;
    const daysIn = mergedOn ? daysBetween(mergedOn, opts.today) : null;
    const hit = live.find(
      ({ c, ref }) =>
        (c.repo === null || c.repo === pr.repo) &&
        (ref.prNumber === pr.prNumber ||
          (ref.sha !== null && pr.shas.some((s) => sameSha(s, ref.sha!))) ||
          (ref.subject !== null &&
            !(ref.sha !== null && known.some((s) => sameSha(s, ref.sha!))) &&
            (ref.subject === pr.title || pr.subjects.includes(ref.subject))))
    );
    const outcome: PrOutcome = isRevertTitle(pr.title)
      ? 'revert'
      : hit
        ? 'reverted'
        : daysIn !== null && daysIn >= opts.survivalDays
          ? 'survived'
          : 'settling';
    out.set(pr.key, { outcome, mergedOn, daysIn, revertedBy: hit?.c.sha ?? null });
  }
  return out;
}

function localDay(iso: string): string | null {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

// ---------------------------------------------------------------------------
// How a feature was named
//
// The step of the chain that produced an event's feature, for the dashboard's
// honest states: names you or GitHub gave are facts; names worked out from a
// branch, a folder or a topic guess are inferred, and say how on hover.
// Precedence lives in resolveFeatureStep (feature-aggregate.ts); the wording
// lives here, with the rest of attribution.

export type FeatureStep =
  | 'session-label' // `tokentrail label` on the session
  | 'topic' // main-branch work sorted by `tokentrail infer-mainline`
  | Attribution['source']
  | 'folder' // no git repo: the session's folder
  | 'scratch' // Claude Code scratchpads and temp folders
  | 'untracked';

export type StepExplanation = { inferred: boolean; how: string };

export function explainStep(
  step: FeatureStep,
  ctx: { branch?: string | null; folder?: string | null } = {}
): StepExplanation {
  const branch = ctx.branch ? `"${ctx.branch}"` : 'its branch';
  switch (step) {
    case 'session-label':
      return { inferred: false, how: 'Labelled by you on the session.' };
    case 'override':
      return { inferred: false, how: 'Set by featureOverrides in your config.' };
    case 'pr-label':
      return { inferred: false, how: "Named from the PR's GitHub label." };
    case 'pr-title':
      return { inferred: false, how: "Named from the PR's title." };
    case 'topic':
      return {
        inferred: true,
        how: 'Inferred: main-branch work sorted into this feature by its commits and session title (infer-mainline).',
      };
    case 'branch-prefix':
    case 'branch-slug':
      return { inferred: true, how: `Inferred from the branch name ${branch}.` };
    case 'mainline':
      return { inferred: true, how: `Inferred: work on ${branch} with no feature branch, grouped as the repo's main line.` };
    case 'folder':
      return {
        inferred: true,
        how: `Inferred from the folder${ctx.folder ? ` ${ctx.folder}` : ''}: the session ran outside a git repo.`,
      };
    case 'scratch':
      return { inferred: true, how: 'Grouped: sessions in Claude Code scratchpads and temp folders, which aren\'t projects.' };
    case 'untracked':
      return { inferred: true, how: 'No repo or folder was recorded for these sessions.' };
  }
}

// --- What the money built ----------------------------------------------------
//
// Each call lands in one outcome, by where it ran:
//   shipped    on a feature branch, before that branch merged: by a PR, or,
//              for a branch with no merged PR, a merge git history shows;
//   in flight  on a feature branch, with no merge on record after it;
//   exploring  named work with no branch of its own: a topic on the main
//              line, a session you labelled, or a project folder outside git;
//   main       the main line with no topic, a scratch or home folder, or
//              nothing to place it by.
// Every call lands in exactly one, so the outcomes add up to the whole.
// Spend after a branch's last merge is in flight, not shipped: the receipt's
// rule (sliceSessionSpend), at branch level.

export type SpendOutcome = 'shipped' | 'in-flight' | 'exploring' | 'main';
/** The order outcomes are drawn and listed in, from done to unplaced. */
export const SPEND_OUTCOMES: readonly SpendOutcome[] = ['shipped', 'in-flight', 'exploring', 'main'];

export const SPEND_OUTCOME_TEXT: Record<SpendOutcome, { label: string; how: string }> = {
  shipped: { label: 'Shipped', how: 'Spent on a branch before it merged, by a PR or straight into the main line.' },
  'in-flight': { label: 'In flight', how: 'Spent on a branch with no merge on record after it: its PR is still open, or there is none yet.' },
  exploring: {
    label: 'Exploring',
    how: 'Named work with no branch of its own: a topic on the main line, a session you labelled, or a project folder outside git.',
  },
  main: { label: 'Main & unplaced', how: 'The main line with no topic, a scratch or home folder, or nothing to place it by.' },
};

/** A merge of the branch a call ran on: when, and the PR that did it, or
 *  null for a merge git history shows with no PR (a direct merge, or a repo
 *  the GitHub token can't see). */
export type BranchMerge = { atMs: number; pr: string | null };

export type SpendPlace = {
  atMs: number;
  /** It ran in a repo, on a branch that isn't the main line (isFeatureBranch). */
  onFeatureBranch: boolean;
  /** PRs merged from that branch, in any order. */
  merges: readonly BranchMerge[];
  /** How its feature was named, and the key it got. */
  step: FeatureStep;
  featureKey: string;
};

// Main-line spend infer-mainline couldn't sort into a topic.
const UNSORTED_TOPIC = 'uncategorized-mainline';
// Folders that are places to work from, not pieces of work.
const PLACE_FOLDERS = new Set(['outside:home', 'outside:root', 'outside:projects-root']);

/** Off a feature branch, whether the work still has a name of its own. */
export function namesWork(step: FeatureStep, featureKey: string): boolean {
  switch (step) {
    case 'session-label':
      return true;
    case 'topic':
      return featureKey !== UNSORTED_TOPIC;
    case 'folder':
      return !PLACE_FOLDERS.has(featureKey);
    default:
      return false;
  }
}

/** A call's outcome, and when shipped the merge it led to: the first at or after it. */
export function spendOutcome(p: SpendPlace): { outcome: SpendOutcome; merge: BranchMerge | null } {
  if (p.onFeatureBranch) {
    let led: BranchMerge | null = null;
    for (const m of p.merges) if (m.atMs >= p.atMs && (!led || m.atMs < led.atMs)) led = m;
    return led ? { outcome: 'shipped', merge: led } : { outcome: 'in-flight', merge: null };
  }
  return { outcome: namesWork(p.step, p.featureKey) ? 'exploring' : 'main', merge: null };
}

/** A branch of its own: in a repo, named, not detached, not the main line. */
export function isFeatureBranch(
  repo: string | null | undefined,
  branch: string | null | undefined,
  config: TokentrailConfig = getConfig()
): boolean {
  const b = (branch ?? '').trim().replace(/^origin\//, '');
  if (!repo || !b || b === 'HEAD') return false;
  return !isMainline(b.toLowerCase(), config);
}

/** Where spend with no branch of its own ran: on a main line, in a folder
 *  outside git (a scratchpad, home), or nowhere on record. */
export type OffBranchPlace = 'main-line' | 'outside-git' | 'unplaced';
export function offBranchPlace(step: FeatureStep): OffBranchPlace {
  switch (step) {
    case 'mainline':
    case 'topic':
      return 'main-line';
    case 'scratch':
    case 'folder':
      return 'outside-git';
    default:
      return 'unplaced';
  }
}

// Claude Code names a session's project folder after the directory it ran
// in, with every character other than a letter or digit turned into "-".
export function projectFolderFor(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, '-');
}

// The project folder a transcript line is anchored to, or null when its cwd
// can't say. A session that moves (EnterWorktree, or a project folder that
// was renamed or hard-linked) is written again under a second folder with its
// earlier lines copied unchanged, same session id. A copied line keeps the
// cwd it was written in, and that folder still holds the session's
// transcript, so the line belongs there. A cwd reached through a symlink
// names the same directory as its real path; when the real path's folder
// holds the session too, the line belongs to the real path, so one project
// keeps one folder. A cwd no folder holding the session is named after (the
// session cd'd somewhere, or a subagent ran in its own worktree) can't say:
// the reader carries forward the folder of the line before it. Every copy
// then credits each line to the same folder, whichever is read first.
export function owningProjectFolder(
  fileFolder: string,
  cwd: string,
  holdsSession: (folder: string) => boolean,
  realPath: (dir: string) => string | null = () => null
): string | null {
  const folder = projectFolderFor(cwd);
  const real = realPath(cwd);
  const realFolder = real ? projectFolderFor(real) : folder;
  if (realFolder !== folder && holdsSession(realFolder)) return realFolder;
  return folder === fileFolder || holdsSession(folder) ? folder : null;
}
