import type DatabaseType from 'better-sqlite3';
import { getDb } from '../db/db.js';
import { envelope, openDbFor, printCsv, printJson, toCsv, type OutputFormat } from '../lib/output-format.js';
import { matchSession, reportSessionMatchError } from './session-match.js';
import {
  claudeSessionTrailers,
  COMMIT_ACTIVITY_AFTER_MS,
  COMMIT_ACTIVITY_BEFORE_MS,
  creditCommit,
  type SessionGitActivity,
  type TimeSpan,
} from '../lib/attribution.js';
import {
  commitBranches,
  gitConfigEmail,
  localIdentities,
  repoCommits,
  repoSlugFor,
  resolveRepo,
  type RepoRef,
} from '../services/git-history.js';

// Bump when the linking rules change, so every session is scanned again.
// v2: repo-level scan across worktrees, Claude-Session trailers, activity
// windows, branch of each commit, stash entries dropped.
export const COMMIT_SCAN_VERSION = 2;

export type CommitsBackfillOptions = {
  // Re-scan every session, not only those with new activity or signals.
  force?: boolean;
  // Override the author filter. By default a commit counts when its author
  // is one of your identities: git config user.email, the identities in each
  // repo's reflogs (local operations only), or an author already in the
  // ledger. Pass an empty string to capture every author.
  author?: string;
};

export type CommitsBackfillSummary = {
  sessionsScanned: number;
  sessionsWithCommits: number;
  sessionsWithoutRepo: number;
  reposScanned: number;
  commitsLinked: number;
  byTrailer: number;
  byActivity: number;
};

type SessionRow = {
  session_id: string;
  project_dir: string | null;
  first_seen_at: string;
  last_seen_at: string;
};

type SignalRow = { session_id: string; kind: string; value: string; first_at: string; last_at: string };

type ScanRow = { session_id: string; last_seen_at: string | null; signals_key: string; version: number };

type LinkRow = {
  session_id: string;
  commit_sha: string;
  subject: string;
  body: string;
  authored_at: string;
  author_email: string;
  branch: string;
  repo: string;
  link_source: string;
};

export async function backfillCommits(opts: CommitsBackfillOptions = {}): Promise<void> {
  const s = runCommitBackfill(getDb(), opts);
  if (s.sessionsScanned === 0) {
    console.log('No sessions need a commit scan.');
    return;
  }
  console.log(
    `Commit scan complete: ${s.commitsLinked} commit link${s.commitsLinked === 1 ? '' : 's'} across ` +
      `${s.sessionsWithCommits} of ${s.sessionsScanned} session${s.sessionsScanned === 1 ? '' : 's'} ` +
      `(${s.byTrailer} by Claude-Session trailer, ${s.byActivity} by activity). ` +
      `${s.reposScanned} repo${s.reposScanned === 1 ? '' : 's'} scanned; ` +
      `${s.sessionsWithoutRepo} session${s.sessionsWithoutRepo === 1 ? '' : 's'} outside any git repo.`
  );
}

// Link commits to sessions. A session is (re)scanned when it is new, has
// activity or git signals since its last scan, or the rules changed. Its
// repos are its project dir's and those of every working directory its
// transcript recorded (worktrees included, resolved by git's common dir);
// each repo is read once across all its due sessions, and every commit is
// credited by the rules in src/lib/attribution.ts. A due session's links are
// replaced wholesale; sessions not due keep theirs, except that a commit
// whose Claude-Session trailer names known sessions is removed from any
// other session.
export function runCommitBackfill(
  db: DatabaseType.Database,
  opts: CommitsBackfillOptions = {}
): CommitsBackfillSummary {
  const summary: CommitsBackfillSummary = {
    sessionsScanned: 0,
    sessionsWithCommits: 0,
    sessionsWithoutRepo: 0,
    reposScanned: 0,
    commitsLinked: 0,
    byTrailer: 0,
    byActivity: 0,
  };

  const sessions = db
    .prepare(
      `SELECT session_id, project_dir, first_seen_at, last_seen_at FROM sessions
       WHERE first_seen_at IS NOT NULL AND last_seen_at IS NOT NULL`
    )
    .all() as SessionRow[];
  const signalsBySession = new Map<string, SignalRow[]>();
  for (const r of db
    .prepare(`SELECT session_id, kind, value, first_at, last_at FROM session_git_signals`)
    .all() as SignalRow[]) {
    const list = signalsBySession.get(r.session_id);
    if (list) list.push(r);
    else signalsBySession.set(r.session_id, [r]);
  }
  const scans = new Map(
    (db.prepare(`SELECT session_id, last_seen_at, signals_key, version FROM session_commit_scans`).all() as ScanRow[]).map(
      (r) => [r.session_id, r]
    )
  );
  const signalsKey = (sid: string): string => {
    const list = signalsBySession.get(sid) ?? [];
    let max = '';
    for (const r of list) if (r.last_at > max) max = r.last_at;
    return `${list.length}:${max}`;
  };

  const due = new Set<string>();
  for (const s of sessions) {
    const prev = scans.get(s.session_id);
    if (
      opts.force ||
      !prev ||
      prev.version !== COMMIT_SCAN_VERSION ||
      prev.last_seen_at !== s.last_seen_at ||
      prev.signals_key !== signalsKey(s.session_id)
    ) {
      due.add(s.session_id);
    }
  }
  summary.sessionsScanned = due.size;
  if (due.size === 0) return summary;

  // --- Which repos each session worked in, and when ---------------------
  const repoCache = new Map<string, RepoRef | null>();
  const repos = new Map<string, RepoRef>();
  const activity = new Map<string, SessionGitActivity>();
  const membersByRepo = new Map<string, SessionGitActivity[]>();
  const ownersByRemoteId = new Map<string, SessionGitActivity[]>();
  const unresolved: SessionGitActivity[] = [];

  const addSpan = (m: Map<string, TimeSpan[]>, key: string, span: TimeSpan): void => {
    const list = m.get(key);
    if (list) list.push(span);
    else m.set(key, [span]);
  };
  const addRepo = (a: SessionGitActivity, dir: string | null, span: TimeSpan): void => {
    if (!dir) return;
    const ref = resolveRepo(dir, repoCache);
    if (!ref) return;
    repos.set(ref.commonDir, ref);
    addSpan(a.repoSpans, ref.commonDir, span);
  };

  for (const s of sessions) {
    const firstMs = Date.parse(s.first_seen_at);
    const lastMs = Date.parse(s.last_seen_at);
    if (!Number.isFinite(firstMs) || !Number.isFinite(lastMs)) continue;
    const a: SessionGitActivity = {
      sessionId: s.session_id,
      firstMs,
      lastMs,
      eventTimesMs: [],
      repoSpans: new Map(),
      branchSpans: new Map(),
    };
    addRepo(a, s.project_dir, { fromMs: firstMs, toMs: lastMs });
    for (const sig of signalsBySession.get(s.session_id) ?? []) {
      const span = { fromMs: Date.parse(sig.first_at), toMs: Date.parse(sig.last_at) };
      if (!Number.isFinite(span.fromMs) || !Number.isFinite(span.toMs)) continue;
      if (sig.kind === 'cwd') addRepo(a, sig.value, span);
      else if (sig.kind === 'branch') addSpan(a.branchSpans, sig.value, span);
      else if (sig.kind === 'remote') {
        const owners = ownersByRemoteId.get(sig.value);
        if (owners) owners.push(a);
        else ownersByRemoteId.set(sig.value, [a]);
      }
    }
    activity.set(s.session_id, a);
    if (a.repoSpans.size === 0) unresolved.push(a);
  }

  // A session whose directories are all gone and resolve to no repo can
  // still be placed by the repo identity ingest recorded for it while the
  // directory existed, when that repo is checked out somewhere we know.
  const dueUnresolved = unresolved.filter((a) => due.has(a.sessionId));
  if (dueUnresolved.length > 0 && repos.size > 0) {
    const bySlug = new Map<string, RepoRef>();
    for (const ref of repos.values()) bySlug.set(repoSlugFor(ref), ref);
    const slugStmt = db.prepare(
      `SELECT repo FROM usage_events WHERE session_id = ? AND repo IS NOT NULL
       GROUP BY repo ORDER BY COUNT(*) DESC`
    );
    for (const a of dueUnresolved) {
      for (const r of slugStmt.all(a.sessionId) as Array<{ repo: string }>) {
        const ref = bySlug.get(r.repo);
        if (ref) addSpan(a.repoSpans, ref.commonDir, { fromMs: a.firstMs, toMs: a.lastMs });
      }
    }
  }

  for (const a of activity.values()) {
    for (const key of a.repoSpans.keys()) {
      const list = membersByRepo.get(key);
      if (list) list.push(a);
      else membersByRepo.set(key, [a]);
    }
    if (due.has(a.sessionId) && a.repoSpans.size === 0) summary.sessionsWithoutRepo++;
  }

  const eventStmt = db.prepare(`SELECT timestamp FROM usage_events WHERE session_id = ?`);
  const loaded = new Set<string>();
  const loadEvents = (a: SessionGitActivity): void => {
    if (loaded.has(a.sessionId)) return;
    loaded.add(a.sessionId);
    const times: number[] = [];
    for (const r of eventStmt.all(a.sessionId) as Array<{ timestamp: string }>) {
      const t = Date.parse(r.timestamp);
      if (Number.isFinite(t)) times.push(t);
    }
    a.eventTimesMs = times.sort((x, y) => x - y);
  };

  // Your identities across repos: the global config email and authors an
  // earlier scan already linked (git config changes over time; old commits
  // keep the old address). Each repo adds its own config and reflog ones.
  const knownAuthors = new Set<string>();
  const globalEmail = gitConfigEmail();
  if (globalEmail) knownAuthors.add(globalEmail.toLowerCase());
  for (const r of db
    .prepare(`SELECT DISTINCT author_email FROM session_commits WHERE author_email IS NOT NULL AND author_email != ''`)
    .all() as Array<{ author_email: string }>) {
    knownAuthors.add(r.author_email.toLowerCase());
  }

  // --- Read each repo once, credit each commit ---------------------------
  const links = new Map<string, LinkRow[]>(); // due session → rows
  const trailerOwners = new Map<string, string[]>(); // sha → owning sessions
  for (const [key, members] of membersByRepo) {
    const dueMembers = members.filter((a) => due.has(a.sessionId));
    if (dueMembers.length === 0) continue;
    const ref = repos.get(key)!;
    const since = Math.min(...dueMembers.map((a) => a.firstMs)) - COMMIT_ACTIVITY_BEFORE_MS;
    const until = Math.max(...dueMembers.map((a) => a.lastMs)) + COMMIT_ACTIVITY_AFTER_MS;
    const authors =
      opts.author === undefined
        ? new Set([...knownAuthors, ...localIdentities(ref.commonDir)])
        : opts.author
          ? new Set([opts.author.toLowerCase()])
          : null;
    const commits = repoCommits(
      ref.commonDir,
      new Date(since).toISOString(),
      new Date(until).toISOString(),
      authors
    );
    summary.reposScanned++;
    if (commits.length === 0) continue;
    const branchOf = commitBranches(ref.commonDir, commits.map((c) => c.sha));
    const slug = repoSlugFor(ref);
    // Sessions that can compete for these commits: members active in the
    // window (for the activity rule) and any trailer owner.
    const competing = members.filter((a) => a.lastMs >= since && a.firstMs <= until);
    for (const a of competing) loadEvents(a);
    for (const c of commits) {
      const remoteIds = claudeSessionTrailers(c.body);
      for (const id of remoteIds) for (const o of ownersByRemoteId.get(id) ?? []) loadEvents(o);
      const branch = branchOf.get(c.sha) ?? '';
      const credit = creditCommit(
        { subject: c.subject, authoredMs: Date.parse(c.authoredAt), repoKey: key, branch, remoteIds },
        competing,
        ownersByRemoteId
      );
      if (credit.source === 'trailer') trailerOwners.set(c.sha, credit.sessionIds);
      for (const sid of credit.sessionIds) {
        if (!due.has(sid)) continue;
        const row: LinkRow = {
          session_id: sid,
          commit_sha: c.sha,
          subject: c.subject,
          body: c.body,
          authored_at: c.authoredAt,
          author_email: c.authorEmail,
          branch,
          repo: slug,
          link_source: credit.source!,
        };
        const list = links.get(sid);
        if (list) list.push(row);
        else links.set(sid, [row]);
      }
    }
  }

  // --- Write ---------------------------------------------------------------
  // A branch git no longer knows (deleted after a squash merge) keeps the one
  // an earlier scan recorded for the same commit, under any session.
  const knownBranch = new Map<string, string>();
  for (const r of db
    .prepare(`SELECT commit_sha, branch FROM session_commits WHERE branch IS NOT NULL AND branch != ''`)
    .all() as Array<{ commit_sha: string; branch: string }>) {
    if (!knownBranch.has(r.commit_sha)) knownBranch.set(r.commit_sha, r.branch);
  }
  const clear = db.prepare(`DELETE FROM session_commits WHERE session_id = ?`);
  const insert = db.prepare(`
    INSERT OR REPLACE INTO session_commits (
      session_id, commit_sha, subject, body, authored_at, author_email, branch, repo, link_source
    ) VALUES (
      @session_id, @commit_sha, @subject, @body, @authored_at, @author_email, @branch, @repo, @link_source
    )
  `);
  const dropOthers = db.prepare(
    `DELETE FROM session_commits
     WHERE commit_sha = ? AND session_id NOT IN (SELECT value FROM json_each(?))`
  );
  const mark = db.prepare(`
    INSERT INTO session_commit_scans (session_id, scanned_at, last_seen_at, signals_key, version)
    VALUES (@session_id, @scanned_at, @last_seen_at, @signals_key, @version)
    ON CONFLICT(session_id) DO UPDATE SET
      scanned_at = excluded.scanned_at,
      last_seen_at = excluded.last_seen_at,
      signals_key = excluded.signals_key,
      version = excluded.version
  `);
  const scannedAt = new Date().toISOString();
  db.transaction(() => {
    for (const s of sessions) {
      if (!due.has(s.session_id)) continue;
      const a = activity.get(s.session_id);
      // Leave links alone for a session we can't place in any repo now (its
      // checkout is gone): what an earlier scan found is all there is.
      if (a && a.repoSpans.size > 0) {
        const rows = links.get(s.session_id) ?? [];
        for (const r of rows) if (!r.branch) r.branch = knownBranch.get(r.commit_sha) ?? '';
        clear.run(s.session_id);
        for (const r of rows) {
          insert.run(r);
          summary.commitsLinked++;
          if (r.link_source === 'trailer') summary.byTrailer++;
          else summary.byActivity++;
        }
        if (rows.length > 0) summary.sessionsWithCommits++;
      }
      mark.run({
        session_id: s.session_id,
        scanned_at: scannedAt,
        last_seen_at: s.last_seen_at,
        signals_key: signalsKey(s.session_id),
        version: COMMIT_SCAN_VERSION,
      });
    }
    for (const [sha, owners] of trailerOwners) dropOthers.run(sha, JSON.stringify(owners));
  })();

  return summary;
}

export type SessionCommit = {
  sha: string;
  subject: string;
  authoredAt: string;
  branch: string | null;
  repo: string | null;
  // 'trailer' (a Claude-Session trailer named the session) or 'activity'
  // (made in the session's repo while it worked). Null on older rows.
  linkSource: string | null;
};

export function buildSessionCommits(db: DatabaseType.Database, sessionId: string): SessionCommit[] {
  return db
    .prepare(
      `SELECT commit_sha AS sha, subject, authored_at AS authoredAt, branch, repo,
              link_source AS linkSource
       FROM session_commits WHERE session_id = ?
       ORDER BY authored_at`
    )
    .all(sessionId) as SessionCommit[];
}

export async function showCommits(sessionPrefix: string, format: OutputFormat = 'text'): Promise<void> {
  const db = openDbFor(format);
  const match = matchSession(db, sessionPrefix);
  if (!match.ok) {
    reportSessionMatchError(match, format);
    return;
  }
  const session = match.session;
  const commits = buildSessionCommits(db, session.sessionId);

  if (format === 'json') {
    printJson(envelope('commits', { command: 'commits', session, commits }));
    return;
  }
  if (format === 'csv') {
    printCsv(
      toCsv(
        `# tokentrail commits · session ${session.sessionId} · commits authored during the session (no costs in this table; Tokentrail costs are estimated)`,
        [
          { header: 'sha', value: (c: SessionCommit) => c.sha },
          { header: 'authored_at', value: (c) => c.authoredAt },
          { header: 'repo', value: (c) => c.repo },
          { header: 'branch', value: (c) => c.branch },
          { header: 'subject', value: (c) => c.subject },
          { header: 'link_source', value: (c) => c.linkSource },
        ],
        commits
      )
    );
    return;
  }

  console.log(`Session ${session.sessionId.slice(0, 8)} — ${session.title ?? '(no title)'}`);
  console.log('─'.repeat(96));
  if (commits.length === 0) {
    console.log('No commits captured for this session.');
    console.log('Run `tokentrail commits --backfill` first.');
    return;
  }
  for (const c of commits) {
    const when = c.authoredAt.slice(0, 19).replace('T', ' ');
    const sha = c.sha.slice(0, 8);
    const refs = c.branch ? ` (${c.branch})` : '';
    const via = c.linkSource === 'trailer' ? '  [trailer]' : '';
    console.log(`${when}  ${sha}  ${c.subject}${refs}${via}`);
  }
}
