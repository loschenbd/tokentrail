import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { isStashCommit } from '../lib/attribution.js';
import { parseRepoSlug } from './git.js';

export type Commit = {
  sha: string;
  subject: string;
  body: string;
  authoredAt: string;
  authorEmail: string;
  branches: string;
};

// Walk up from `dir` looking for a .git entry (file or directory — file
// means it's a worktree pointing at a real git dir elsewhere). Returns the
// first directory whose .git exists, or null if we walk to /.
export function findGitRoot(dir: string): string | null {
  let current = dir;
  while (current !== '/' && current !== '') {
    if (!existsSync(current)) {
      current = dirname(current);
      continue;
    }
    const dotGit = join(current, '.git');
    if (existsSync(dotGit)) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
  return null;
}

// One repository, keyed by git's common dir: every worktree of a repo
// (`<repo>/.claude/worktrees/<name>`, `<repo>/.worktrees/<name>`, or one
// anywhere else) shares it, so they resolve to the same RepoRef.
export type RepoRef = {
  commonDir: string; // absolute path to the shared .git dir
  mainRoot: string; // the main worktree's directory
};

// Resolve the repo a directory belongs to. A directory that no longer
// exists (a removed worktree) resolves through its nearest existing
// ancestor, so `<repo>/.claude/worktrees/<gone>` still finds `<repo>`.
// Returns null outside any repo. Cached per git root.
export function resolveRepo(
  dir: string,
  cache: Map<string, RepoRef | null> = new Map()
): RepoRef | null {
  if (!dir) return null;
  let current = dir;
  while (current !== '/' && current !== '' && !existsSync(current)) {
    current = dirname(current);
  }
  if (current === '/' || current === '') return null;
  const root = findGitRoot(current);
  if (!root) return null;
  if (cache.has(root)) return cache.get(root)!;
  const common = runGit(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const ref: RepoRef | null = common
    ? {
        commonDir: common,
        mainRoot: common.endsWith('/.git') ? dirname(common) : common.replace(/\.git$/, ''),
      }
    : null;
  cache.set(root, ref);
  return ref;
}

// The identities commits in this repo were made with on this machine: its
// user.email (repo config, else global) plus every email in its reflogs —
// reflog entries are written by local git operations only, so they record
// the user's own identities, including ones since changed. Lowercased.
export function localIdentities(commonDir: string): Set<string> {
  const out = new Set<string>();
  const configured = runGit(null, ['--git-dir', commonDir, 'config', 'user.email']);
  if (configured) out.add(configured.toLowerCase());
  const files = [join(commonDir, 'logs', 'HEAD')];
  for (const wt of safeList(join(commonDir, 'worktrees'))) {
    files.push(join(commonDir, 'worktrees', wt, 'logs', 'HEAD'));
  }
  walkFiles(join(commonDir, 'logs', 'refs', 'heads'), '', (path) => files.push(path));
  for (const f of files) {
    let text: string;
    try {
      text = readFileSync(f, 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n')) {
      const m = line.match(/^[0-9a-f]{40} [0-9a-f]{40} [^<\t]*<([^>\t]+)>/);
      if (m) out.add(m[1]!.toLowerCase());
    }
  }
  return out;
}

// "owner/repo" from the origin remote, else local/<main worktree name> —
// the same identity ingest stamps on usage_events.repo.
export function repoSlugFor(ref: RepoRef): string {
  const slug = parseRepoSlug(runGit(null, ['--git-dir', ref.commonDir, 'remote', 'get-url', 'origin']));
  return slug ?? `local/${basename(ref.mainRoot) || 'unknown'}`;
}

const LOG_FORMAT = '--format=%H%x1f%s%x1f%b%x1f%aI%x1f%ae%x1e';

// Non-merge commits in a repo whose author time falls in [sinceIso,
// untilIso], across every worktree: everything reachable from a ref (minus
// refs/stash), plus commits only the reflogs still hold (reset or rebased
// away) unless a reachable commit has the same author time and subject — a
// rebased or amended copy of it. Stash entries are dropped. `branches` is
// left empty; fill it with commitBranches().
// `authors` (lowercased emails) limits the result to those authors; null
// keeps everyone.
export function repoCommits(
  commonDir: string,
  sinceIso: string,
  untilIso: string,
  authors: ReadonlySet<string> | null = null
): Commit[] {
  // --since filters by committer date, which is never before the author
  // date, so it bounds the walk; the upper bound is applied to the author
  // date below so a commit rebased after the window still counts.
  const common = ['--no-merges', `--since=${pad(sinceIso, -60)}`, LOG_FORMAT];
  const reachable = parseLog(runGitRaw(commonDir, ['log', '--exclude=refs/stash', '--all', ...common]));
  const seen = new Set(reachable.map((c) => `${c.authoredAt}\x1f${c.subject}`));
  const extras = parseLog(runGitRaw(commonDir, ['log', '--reflog', '--not', '--all', ...common])).filter(
    (c) => !seen.has(`${c.authoredAt}\x1f${c.subject}`)
  );
  const until = Date.parse(pad(untilIso, 60));
  const since = Date.parse(pad(sinceIso, -60));
  return [...reachable, ...extras].filter((c) => {
    if (isStashCommit(c.subject)) return false;
    if (authors && !authors.has(c.authorEmail.toLowerCase())) return false;
    const t = Date.parse(c.authoredAt);
    return Number.isFinite(t) && t >= since && t <= until;
  });
}

// The branch each commit was made on, where git can still tell: first the
// branch reflogs (a "commit…", "cherry-pick" or "revert" entry names the
// branch that commit was created on), then `git name-rev` against local and
// remote-tracking branches — the branch whose history holds the commit,
// directly or through one merge (a subagent's worktree branch merged in and
// deleted). Names that need nested merges to reach the commit are dropped.
// '' when neither knows.
export function commitBranches(commonDir: string, shas: string[]): Map<string, string> {
  const out = new Map<string, string>();
  if (shas.length === 0) return out;
  const created = reflogCreatedOn(commonDir);
  const unknown: string[] = [];
  for (const sha of shas) {
    const b = created.get(sha);
    if (b) out.set(sha, b);
    else unknown.push(sha);
  }
  if (unknown.length > 0) {
    let raw = '';
    try {
      raw = execFileSync(
        'git',
        [
          '--git-dir', commonDir, 'name-rev', '--annotate-stdin',
          '--refs=refs/heads/*', '--refs=refs/remotes/*', '--exclude=refs/remotes/*/HEAD',
        ],
        {
          input: unknown.join('\n') + '\n',
          stdio: ['pipe', 'pipe', 'ignore'],
          encoding: 'utf8',
          maxBuffer: 32 * 1024 * 1024,
        }
      );
    } catch {
      raw = '';
    }
    for (const line of raw.split('\n')) {
      const m = line.match(/^([0-9a-f]{40}) \((.+)\)$/);
      if (!m) continue;
      const name = m[2]!;
      if ((name.match(/\^/g) ?? []).length > 1) continue;
      // Ref names can't contain ~ or ^, so the branch ends at the first one.
      const branch = name.replace(/[~^].*$/, '').replace(/^remotes\/[^/]+\//, '');
      if (branch) out.set(m[1]!, branch);
    }
  }
  for (const sha of shas) if (!out.has(sha)) out.set(sha, '');
  return out;
}

// sha → branch for commits created on a branch, from the loose branch
// reflogs under <common>/logs/refs/heads. Empty when there are none (a
// reftable repo, or reflogs off).
function reflogCreatedOn(commonDir: string): Map<string, string> {
  const out = new Map<string, string>();
  walkFiles(join(commonDir, 'logs', 'refs', 'heads'), '', (path, branch) => {
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch {
      return;
    }
    for (const line of text.split('\n')) {
      const tab = line.indexOf('\t');
      if (tab < 0) continue;
      const msg = line.slice(tab + 1);
      if (!/^(?:commit\b|cherry-pick\b|revert\b)/.test(msg)) continue;
      const sha = line.split(' ', 2)[1];
      if (sha && /^[0-9a-f]{40}$/.test(sha) && !out.has(sha)) out.set(sha, branch);
    }
  });
  return out;
}

// Call visit(path, relativeName) for every file under dir, recursively;
// relativeName joins path segments with '/', so a branch reflog at
// logs/refs/heads/feat/x visits as "feat/x".
function walkFiles(dir: string, prefix: string, visit: (path: string, name: string) => void): void {
  for (const name of safeList(dir)) {
    const p = join(dir, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    let isDirectory: boolean;
    try {
      isDirectory = statSync(p).isDirectory();
    } catch {
      continue;
    }
    if (isDirectory) walkFiles(p, rel, visit);
    else visit(p, rel);
  }
}

function safeList(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function parseLog(raw: string): Commit[] {
  const out: Commit[] = [];
  for (const record of raw.split('\x1e')) {
    const trimmed = record.trim();
    if (!trimmed) continue;
    const parts = trimmed.split('\x1f');
    if (parts.length < 5) continue;
    out.push({
      sha: parts[0] ?? '',
      subject: parts[1] ?? '',
      body: (parts[2] ?? '').trim(),
      authoredAt: parts[3] ?? '',
      authorEmail: parts[4] ?? '',
      branches: '',
    });
  }
  return out;
}

function runGitRaw(commonDir: string, args: string[]): string {
  try {
    return execFileSync('git', ['--git-dir', commonDir, ...args], {
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch {
    return '';
  }
}

function runGit(cwd: string | null, args: string[]): string | null {
  try {
    return execFileSync('git', args, {
      ...(cwd ? { cwd } : {}),
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
    }).trim();
  } catch {
    return null;
  }
}

export function gitConfigEmail(): string | null {
  try {
    return execFileSync('git', ['config', 'user.email'], {
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
    }).trim();
  } catch {
    return null;
  }
}

export function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function pad(iso: string, deltaSeconds: number): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  d.setSeconds(d.getSeconds() + deltaSeconds);
  return d.toISOString();
}
