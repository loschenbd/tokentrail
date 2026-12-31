import type DatabaseType from 'better-sqlite3';
import { otherToolSessions } from './session-rows.js';
import { TOOL_NAMES, type OtherTool } from '../lib/other-tools.js';
import { COMMIT_SCAN_VERSION } from '../../commands/commits.js';
import { readPrLookup } from '../../lib/enrichment-state.js';

// Whether a commit or PR count is the whole story. "0 PRs" should mean
// GitHub was asked and nothing merged, not that nobody asked: the commit scan
// and the PR lookup run hourly from the daemon, need a git repo and a
// GITHUB_TOKEN, and lag behind live sessions. These say which, so the pages
// can draw a real zero, "not fetched" and "not recorded" differently.

/** A count we can't vouch for, and why. */
export type Unknown = { kind: 'not-fetched' | 'not-recorded'; reason: string };

/** Per session: has the commit scan looked at it, and could it find anything? */
// 'copilot' and 'codex': those sessions have no sessions row, and the commit
// scan reads only that table, so they're never scanned.
export type SessionGitState = 'scanned' | 'unscanned' | 'behind' | 'no-repo' | OtherTool;

// The daemon scans hourly; more than this behind means it isn't running.
const BEHIND_MS = 2 * 60 * 60 * 1000;

export function sessionGitStates(db: DatabaseType.Database, sessionIds: readonly string[]): Map<string, SessionGitState> {
  const out = new Map<string, SessionGitState>();
  if (sessionIds.length === 0) return out;
  const rows = db
    .prepare(
      `SELECT s.session_id AS id, s.last_seen_at AS lastSeen, c.scanned_at AS scannedAt, c.version AS version,
              EXISTS (SELECT 1 FROM usage_events e WHERE e.session_id = s.session_id AND COALESCE(e.repo, '') <> '') AS inRepo,
              EXISTS (SELECT 1 FROM session_git_signals g WHERE g.session_id = s.session_id AND g.kind = 'branch') AS onBranch,
              EXISTS (SELECT 1 FROM session_commits sc WHERE sc.session_id = s.session_id) AS hasCommits
         FROM sessions s
         LEFT JOIN session_commit_scans c ON c.session_id = s.session_id
        WHERE s.session_id IN (SELECT value FROM json_each(?))`
    )
    .all(JSON.stringify([...new Set(sessionIds)])) as Array<{
    id: string;
    lastSeen: string | null;
    scannedAt: string | null;
    version: number | null;
    inRepo: number;
    onBranch: number;
    hasCommits: number;
  }>;
  for (const r of rows) {
    const repoEvidence = r.inRepo === 1 || r.onBranch === 1 || r.hasCommits === 1;
    if (!r.scannedAt || r.version !== COMMIT_SCAN_VERSION) {
      out.set(r.id, repoEvidence ? 'unscanned' : 'no-repo');
      continue;
    }
    if (!repoEvidence) {
      out.set(r.id, 'no-repo');
      continue;
    }
    const behind = r.lastSeen && Date.parse(r.lastSeen) - Date.parse(r.scannedAt) > BEHIND_MS;
    out.set(r.id, behind ? 'behind' : 'scanned');
  }
  // Sessions with no sessions row: Copilot's, Codex's, or hook-only usage, which
  // carries no git context.
  const missing = [...new Set(sessionIds)].filter((id) => !out.has(id));
  if (missing.length > 0) {
    const tools = otherToolSessions(db, missing);
    for (const id of missing) out.set(id, tools.get(id) ?? 'no-repo');
  }
  return out;
}

const isTool = (s: SessionGitState): s is OtherTool => s in TOOL_NAMES;

/** Why a session's own commit count isn't the whole story, if it isn't. */
export function sessionCommitsUnknown(state: SessionGitState | undefined, scannedNote?: string): Unknown | null {
  switch (state) {
    case 'unscanned':
      return { kind: 'not-fetched', reason: 'Not scanned for commits yet. The daemon scans hourly; `tokentrail commits --backfill` does it now.' };
    case 'behind':
      return { kind: 'not-fetched', reason: `Activity after the last commit scan${scannedNote ? ` (${scannedNote})` : ''} isn't checked yet.` };
    case 'no-repo':
      return { kind: 'not-recorded', reason: 'This session ran outside a git repo, so there are no commits to link.' };
    case 'copilot':
    case 'codex':
      return { kind: 'not-recorded', reason: `Commits are linked to Claude Code sessions only, so this ${TOOL_NAMES[state]} session has none on record.` };
    default:
      return null;
  }
}

export type ShippedKnowledge = {
  /** Why the commit count isn't complete; null when it is. */
  commits: Unknown | null;
  /** Why the PR count isn't complete; null when it is. */
  prs: Unknown | null;
};

export function shippedKnowledge(
  db: DatabaseType.Database,
  sessionIds: readonly string[],
  commits: ReadonlyArray<{ repo: string | null; authoredAt: string | null }>
): ShippedKnowledge {
  if (sessionIds.length === 0) return { commits: null, prs: null };
  const states = [...sessionGitStates(db, sessionIds).values()];
  const inRepo = states.filter((s) => s !== 'no-repo' && !isTool(s));
  if (inRepo.length === 0) {
    const names = [...new Set(states.filter(isTool))].map((t) => TOOL_NAMES[t]).sort().reverse();
    const reason = states.every(isTool)
      ? `Commits and PRs are linked to Claude Code sessions only, and these are ${names.join(' and ')} sessions.`
      : names.length > 0
        ? `These sessions are ${names.map((n) => `${n}'s`).join(' or ')} or ran outside a git repo, so there are no commits or PRs to link.`
        : 'These sessions ran outside a git repo, so there are no commits or PRs to link.';
    const none: Unknown = { kind: 'not-recorded', reason };
    return { commits: none, prs: none };
  }
  const pending = inRepo.filter((s) => s === 'unscanned' || s === 'behind').length;
  const commitsUnknown: Unknown | null =
    pending === 0
      ? null
      : {
          kind: 'not-fetched',
          reason:
            `${pending} of ${inRepo.length} session${inRepo.length === 1 ? '' : 's'} not scanned for commits yet. ` +
            'The daemon scans hourly; `tokentrail commits --backfill` does it now.',
        };

  const github = commits.filter((c) => isGithubSlug(c.repo));
  let prs: Unknown | null = null;
  if (commits.length > 0 && github.length === 0) {
    prs = { kind: 'not-recorded', reason: 'These commits are in a repo with no GitHub remote, so there are no PRs to look up.' };
  } else if (github.length > 0) {
    const lookup = readPrLookup(db);
    const latest = github.reduce<string>((m, c) => (c.authoredAt && c.authoredAt > m ? c.authoredAt : m), '');
    // Lookups before this record existed left only their results: any PR
    // link means one ran, at a time we can't tell, so don't flag every page
    // until the next hourly run writes the record.
    if (!lookup) {
      const ranUnrecorded = db.prepare(`SELECT 1 FROM session_prs LIMIT 1`).get() !== undefined;
      if (!ranUnrecorded) {
        prs = { kind: 'not-fetched', reason: 'PRs haven\'t been looked up yet. The daemon checks hourly; `tokentrail prs --backfill` does it now.' };
      }
    } else if (!lookup.token) {
      prs = { kind: 'not-fetched', reason: `No GITHUB_TOKEN when PRs were last looked up (${shortDate(lookup.at)}). Add one to .env.` };
    } else if (latest && Date.parse(latest) > Date.parse(lookup.at)) {
      prs = { kind: 'not-fetched', reason: `Commits since the last PR lookup (${shortDate(lookup.at)}) aren't checked yet.` };
    }
  }
  // PRs are found through commits: commits still to scan may have PRs too.
  if (!prs && commitsUnknown) prs = { kind: 'not-fetched', reason: commitsUnknown.reason.replace('for commits', 'for commits and PRs') };
  return { commits: commitsUnknown, prs };
}

export function isGithubSlug(repo: string | null): boolean {
  if (!repo || repo.startsWith('local/')) return false;
  const parts = repo.split('/');
  return parts.length === 2 && parts[0]!.length > 0 && parts[1]!.length > 0;
}

function shortDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}
