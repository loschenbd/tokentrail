// Pure derivation for the Feature page's "What shipped" zone and the deduped
// commit accounting. Squash-merge workflows record each PR twice in
// session_commits — once as the raw work commit ("feat(x): foo") and once as the
// squash on master ("feat(x): foo (#64)") — plus separate "release: vX.Y.Z"
// milestone commits. This module collapses the twins, drops the release commits
// from work counts, and groups the merged PRs under the release they rode.
//
// The shipped PRs are one list for the whole page: squash-merged ones (a
// "(#N)" commit) plus merged PRs GitHub linked to the sessions (session_prs),
// so the header count and What shipped always agree. A raw commit on a merged
// PR's head branch belongs to that PR, not to "change commits".
//
// Kept pure (no DB) so it unit-tests in isolation.

import { isStashCommit, type PrStanding } from '../../lib/attribution.js';

export type CommitInput = {
  sha: string;
  subject: string;
  authoredAt: string | null;
  repo: string | null;
  // Branch the commit was made on (older rows: git decoration), if known.
  branch?: string | null;
};

export type ShippedPr = {
  repo: string;
  prNumber: number;
  title: string;
  url: string;
  // Estimated spend that led to this PR (see the receipt), when computed.
  estUsd?: number | null;
  // Survived, settling, reverted or a revert (see lib/attribution.ts), when computed.
  standing?: PrStanding | null;
};

// A PR from session_prs. Merged ones are shipped; one GitHub reports open or
// closed unmerged keeps a "(#N)" commit subject from reading as its squash.
export type KnownPrInput = {
  repo: string;
  prNumber: number;
  title: string;
  url: string;
  headBranch: string | null;
  mergedAt: string | null;
  state?: string | null;
};

export function prKey(repo: string | null, prNumber: number): string {
  return `${repo ?? ''}#${prNumber}`;
}

// Branch names in a stored branch value: a clean name, or older git
// decoration ("HEAD -> feat/x, origin/feat/x").
function branchNames(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const out = new Set<string>();
  for (const piece of raw.split(',')) {
    const b = piece.trim().replace(/^HEAD -> /, '').replace(/^origin\//, '');
    if (b && !b.startsWith('tag:') && b !== 'HEAD') out.add(b);
  }
  return [...out];
}

export type PrAssignment = {
  // sha → the shipped PR (prKey) the commit belongs to, or null.
  byCommit: Map<string, string | null>;
  // Every shipped PR: when it shipped (its squash commit, else merged_at)
  // and how to show it.
  shipped: Map<string, { at: string | null; pr: ShippedPr }>;
};

// Which shipped PR each commit belongs to: its own squash commit, the raw
// twin of one, or a commit on a merged PR's head branch in the same repo.
// Release and stash commits belong to none.
export function assignCommitsToPrs(
  commits: CommitInput[],
  knownPrs: KnownPrInput[] = [],
  prByNumber: Map<number, ShippedPr> = new Map()
): PrAssignment {
  const shipped = new Map<string, { at: string | null; pr: ShippedPr }>();
  const byHead = new Map<string, string>();
  const notMerged = new Set<string>();
  for (const p of knownPrs) {
    if (!p.mergedAt) {
      if (p.state && p.state !== 'merged') notMerged.add(prKey(p.repo, p.prNumber));
      continue;
    }
    const key = prKey(p.repo, p.prNumber);
    shipped.set(key, {
      at: p.mergedAt,
      pr: { repo: p.repo, prNumber: p.prNumber, title: p.title, url: p.url },
    });
    for (const b of branchNames(p.headBranch)) byHead.set(`${p.repo}::${b}`, key);
  }
  for (const key of shipped.keys()) notMerged.delete(key);
  const twinOf = new Map<string, string>();
  for (const c of commits) {
    const sq = parseSquash(c.subject);
    if (!sq || isStashCommit(c.subject)) continue;
    const key = prKey(c.repo, sq.prNumber);
    if (notMerged.has(key)) continue;
    twinOf.set(sq.base, key);
    const prev = shipped.get(key);
    const at = prev?.at && c.authoredAt && prev.at < c.authoredAt ? prev.at : c.authoredAt ?? prev?.at ?? null;
    const known = prev?.pr ?? prByNumber.get(sq.prNumber);
    shipped.set(key, {
      at,
      pr: known ?? { repo: c.repo ?? '', prNumber: sq.prNumber, title: sq.base, url: '' },
    });
  }
  const byCommit = new Map<string, string | null>();
  for (const c of commits) {
    if (isStashCommit(c.subject) || parseRelease(c.subject)) {
      byCommit.set(c.sha, null);
      continue;
    }
    const sq = parseSquash(c.subject);
    if (sq && shipped.has(prKey(c.repo, sq.prNumber))) {
      byCommit.set(c.sha, prKey(c.repo, sq.prNumber));
      continue;
    }
    const twin = twinOf.get(c.subject);
    if (twin) {
      byCommit.set(c.sha, twin);
      continue;
    }
    let onPr: string | null = null;
    for (const b of branchNames(c.branch)) {
      const key = byHead.get(`${c.repo ?? ''}::${b}`);
      if (key) {
        onPr = key;
        break;
      }
    }
    byCommit.set(c.sha, onPr);
  }
  return { byCommit, shipped };
}

export type ShippedRelease = {
  version: string | null; // null = trailing "Unreleased" group
  date: string | null; // release commit's authored date
  prs: ShippedPr[];
  changeCommitCount: number; // non-PR, non-release work commits in the group
};

const SQUASH_RE = /\s\(#(\d+)\)$/;
const RELEASE_RE = /^release:\s*(v[0-9][0-9A-Za-z.\-]*)\s*$/;

export function parseSquash(subject: string): { prNumber: number; base: string } | null {
  const m = subject.match(SQUASH_RE);
  if (!m) return null;
  return { prNumber: Number(m[1]), base: subject.replace(SQUASH_RE, '') };
}

export function parseRelease(subject: string): string | null {
  const m = subject.match(RELEASE_RE);
  return m ? m[1]! : null;
}

export type DedupeResult = {
  // Work commits that never became their own PR (release commits and squash
  // raw-twins removed) — the "extra" commits beyond the merged PRs.
  changeCommits: CommitInput[];
  // Deduped work-item count = change commits + distinct PRs (each twin pair
  // counts once). This is the honest "N commits" for the header.
  workItemCount: number;
  mergedPrNumbers: number[];
  // Distinct shipped PRs (squash-merged or merged per GitHub), by repo.
  shippedPrCount: number;
  releaseCount: number;
};

export function dedupeCommits(commits: CommitInput[], knownPrs: KnownPrInput[] = []): DedupeResult {
  const live = commits.filter((c) => !isStashCommit(c.subject));
  const { byCommit, shipped } = assignCommitsToPrs(live, knownPrs);
  let releaseCount = 0;
  const changeCommits: CommitInput[] = [];
  for (const c of live) {
    if (parseRelease(c.subject)) {
      releaseCount++; // milestone, not a work commit
      continue;
    }
    if (byCommit.get(c.sha)) continue; // part of a shipped PR — counted as the PR
    changeCommits.push(c);
  }
  return {
    changeCommits,
    workItemCount: changeCommits.length + shipped.size,
    mergedPrNumbers: [...new Set([...shipped.values()].map((s) => s.pr.prNumber))],
    shippedPrCount: shipped.size,
    releaseCount,
  };
}

export type CommitLine =
  // A shipped PR, once: its squash commit, the raw twin and the commits on its
  // branch are folded into it. `sha` is the squash commit's, when there is one.
  | { kind: 'pr'; at: string | null; pr: ShippedPr; sha: string | null; commits: number }
  | { kind: 'commit'; at: string | null; sha: string; subject: string; repo: string | null }
  | { kind: 'release'; at: string | null; sha: string; version: string; repo: string | null };

/**
 * The work a list of commits records, newest first and each piece once: a
 * PR's squash on main and the commits that made it are one line, a release
 * is a line of its own, and stash commits are left out. A commit seen in
 * several sessions is listed once. Its lines other than releases number
 * dedupeCommits' workItemCount, the count the feature page shows.
 */
export function commitList(commits: readonly CommitInput[], knownPrs: KnownPrInput[] = []): CommitLine[] {
  const seen = new Set<string>();
  const live = commits.filter((c) => !isStashCommit(c.subject) && !seen.has(c.sha) && Boolean(seen.add(c.sha)));
  const { byCommit, shipped } = assignCommitsToPrs(live, knownPrs);
  const out: CommitLine[] = [];
  const prs = new Map<string, Extract<CommitLine, { kind: 'pr' }>>();
  for (const c of live) {
    const version = parseRelease(c.subject);
    if (version) {
      out.push({ kind: 'release', at: c.authoredAt, sha: c.sha, version, repo: c.repo });
      continue;
    }
    const key = byCommit.get(c.sha);
    const s = key ? shipped.get(key) : undefined;
    if (!key || !s) {
      out.push({ kind: 'commit', at: c.authoredAt, sha: c.sha, subject: c.subject, repo: c.repo });
      continue;
    }
    let line = prs.get(key);
    if (!line) {
      // The PR's line takes the place of its first commit; the rest fold into it.
      line = { kind: 'pr' as const, at: s.at, pr: s.pr, sha: null, commits: 0 };
      prs.set(key, line);
      out.push(line);
    }
    line.commits++;
    if (parseSquash(c.subject)) line.sha = c.sha;
    // When it shipped (its squash, else its merge); failing both, its latest commit.
    if (!s.at && c.authoredAt && (!line.at || c.authoredAt > line.at)) line.at = c.authoredAt;
  }
  // A PR GitHub reports merged with none of its commits here is still a line,
  // so the lines other than releases are dedupeCommits' workItemCount.
  for (const [key, s] of shipped) {
    if (!prs.has(key)) out.push({ kind: 'pr', at: s.at, pr: s.pr, sha: null, commits: 0 });
  }
  // Newest first; a line with no time goes last, in the order it came.
  return out
    .map((l, i) => [l, i] as const)
    .sort(([a, i], [b, j]) => (a.at && b.at ? b.at.localeCompare(a.at) : a.at ? -1 : b.at ? 1 : i - j) || i - j)
    .map(([l]) => l);
}

// Walk commits and PR merges chronologically, closing a release group on each
// "release:" commit; each shipped PR attaches to the group it shipped in (its
// squash commit, else its merge time). Returns newest-first, with a trailing
// version:null group only when unreleased work commits/PRs exist after the
// last release.
export function deriveShipped(
  commits: CommitInput[],
  prByNumber: Map<number, ShippedPr>,
  knownPrs: KnownPrInput[] = [],
  // Receipt figures by prKey, attached to each PR as estUsd.
  estUsdByKey?: Map<string, number>
): ShippedRelease[] {
  const live = commits.filter((c) => !isStashCommit(c.subject));
  const { byCommit, shipped } = assignCommitsToPrs(live, knownPrs, prByNumber);

  type Step = { at: string; kind: 'release' | 'pr' | 'change'; version?: string; pr?: ShippedPr };
  // Commits in time order (stable, so same-second commits keep their order);
  // a squash-merged PR sits where its squash commit is.
  const sorted = [...live].sort((a, b) => {
    const ta = a.authoredAt ?? '';
    const tb = b.authoredAt ?? '';
    return ta < tb ? -1 : ta > tb ? 1 : 0;
  });
  const withCost = (key: string, pr: ShippedPr): ShippedPr =>
    estUsdByKey ? { ...pr, estUsd: estUsdByKey.get(key) ?? null } : pr;
  const steps: Step[] = [];
  const placed = new Set<string>();
  for (const c of sorted) {
    const at = c.authoredAt ?? '';
    const rel = parseRelease(c.subject);
    if (rel) {
      steps.push({ at, kind: 'release', version: rel });
      continue;
    }
    const sq = parseSquash(c.subject);
    const sqKey = sq ? prKey(c.repo, sq.prNumber) : '';
    if (sq && shipped.has(sqKey)) {
      const key = sqKey;
      if (!placed.has(key)) {
        placed.add(key);
        steps.push({ at, kind: 'pr', pr: withCost(key, shipped.get(key)!.pr) });
      }
      continue;
    }
    if (!byCommit.get(c.sha)) steps.push({ at, kind: 'change' });
  }
  // A PR merged without a squash commit here goes in at its merge time.
  const rest = [...shipped.entries()]
    .filter(([key]) => !placed.has(key))
    .sort(([, a], [, b]) => ((a.at ?? '') < (b.at ?? '') ? -1 : (a.at ?? '') > (b.at ?? '') ? 1 : 0));
  for (const [key, { at, pr }] of rest) {
    const t = at ?? '';
    let i = steps.length;
    while (i > 0 && steps[i - 1]!.at > t) i--;
    steps.splice(i, 0, { at: t, kind: 'pr', pr: withCost(key, pr) });
  }

  const groups: ShippedRelease[] = [];
  let curPrs: ShippedPr[] = [];
  let curChange = 0;
  const flush = (version: string | null, date: string | null) => {
    if (version === null && curPrs.length === 0 && curChange === 0) return;
    groups.push({ version, date, prs: curPrs, changeCommitCount: curChange });
    curPrs = [];
    curChange = 0;
  };
  for (const st of steps) {
    if (st.kind === 'release') flush(st.version!, st.at || null);
    else if (st.kind === 'pr') curPrs.push(st.pr!);
    else curChange++;
  }
  flush(null, null);
  return groups.reverse();
}
