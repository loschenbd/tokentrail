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

export type SpendEvent = { atMs: number; usd: number };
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
