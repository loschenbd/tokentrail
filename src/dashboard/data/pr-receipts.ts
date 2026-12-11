// Per-PR receipts: what each shipped PR cost to make, estimated.
//
// Loads each session's linked commits, its merged PRs and its priced events,
// then slices the events at the commit and merge boundaries
// (sliceSessionSpend in lib/attribution.ts). A boundary's bucket is the
// shipped PR its commit belongs to (assignCommitsToPrs), or "other commits".

import type DatabaseType from 'better-sqlite3';
import { isStashCommit, NOT_SHIPPED, sliceSessionSpend, type SpendBoundary, type SpendEvent } from '../../lib/attribution.js';
import { assignCommitsToPrs, prKey, type CommitInput, type KnownPrInput, type PrAssignment } from './feature-shipped.js';

export const OTHER_COMMITS = 'other-commits';

export type Receipt = {
  // prKey → estimated spend that led to that PR.
  byPr: Map<string, number>;
  // Spend before commits that are in no merged PR (direct commits, releases,
  // branches whose PR is still open or never existed).
  otherCommitsUsd: number;
  // Spend after a session's last commit or merge.
  notShippedUsd: number;
  // All of the sessions' priced spend; the three parts above add up to it.
  totalUsd: number;
  // The PRs, for labels.
  assignment: PrAssignment;
};

type CommitRow = CommitInput & { sessionId: string };
type PrRow = KnownPrInput & { sessionId: string };

export function buildReceipts(
  db: DatabaseType.Database,
  sessionIds: readonly string[],
  opts: {
    // The PRs as the caller already worked them out (the feature page).
    assignment?: PrAssignment;
    // Only these events, by session (the feature page passes its feature's
    // events in the window). Default: every priced event of each session.
    eventsBySession?: Map<string, SpendEvent[]>;
  } = {}
): Receipt {
  const { boundaries, assignment } = spendBoundaries(db, sessionIds, opts.assignment);
  const byPr = new Map<string, number>();
  let otherCommitsUsd = 0;
  let notShippedUsd = 0;
  let totalUsd = 0;
  const events = db.prepare(
    `SELECT timestamp, estimated_cost_usd AS usd FROM usage_events
      WHERE session_id = ? AND estimated_cost_usd > 0`
  );
  for (const sessionId of new Set(sessionIds)) {
    const spend =
      opts.eventsBySession?.get(sessionId) ??
      (opts.eventsBySession
        ? []
        : (events.all(sessionId) as Array<{ timestamp: string; usd: number }>).map((r) => ({
            atMs: Date.parse(r.timestamp),
            usd: r.usd,
          })));
    const slices = sliceSessionSpend(spend, boundaries.get(sessionId) ?? []);
    for (const [bucket, usd] of slices) {
      totalUsd += usd;
      if (bucket === NOT_SHIPPED) notShippedUsd += usd;
      else if (bucket === OTHER_COMMITS) otherCommitsUsd += usd;
      else byPr.set(bucket, (byPr.get(bucket) ?? 0) + usd);
    }
  }
  return { byPr, otherCommitsUsd, notShippedUsd, totalUsd, assignment };
}

/** Where each session's spend is cut: at its commits (bucketed by the PR they
 *  belong to, or "other commits") and at the merges of its shipped PRs. */
export function spendBoundaries(
  db: DatabaseType.Database,
  sessionIds: readonly string[],
  given?: PrAssignment
): { boundaries: Map<string, SpendBoundary[]>; assignment: PrAssignment } {
  const ids = JSON.stringify([...new Set(sessionIds)]);
  const commits =
    sessionIds.length === 0
      ? []
      : (db
          .prepare(
            `SELECT session_id AS sessionId, commit_sha AS sha, subject, repo, branch, authored_at AS authoredAt
               FROM session_commits WHERE session_id IN (SELECT value FROM json_each(?))`
          )
          .all(ids) as CommitRow[]);
  const prs =
    sessionIds.length === 0
      ? []
      : (db
          .prepare(
            `SELECT session_id AS sessionId, repo, pr_number AS prNumber, pr_title AS title, pr_url AS url,
                    head_branch AS headBranch, merged_at AS mergedAt, pr_state AS state
               FROM session_prs
              WHERE session_id IN (SELECT value FROM json_each(?))`
          )
          .all(ids) as PrRow[]);

  const assignment = given ?? assignCommitsToPrs(uniqueBySha(commits), prs);

  const boundaries = new Map<string, SpendBoundary[]>();
  const add = (sessionId: string, at: string | null, bucket: string) => {
    const ms = at ? Date.parse(at) : NaN;
    if (!Number.isFinite(ms)) return;
    const list = boundaries.get(sessionId) ?? [];
    list.push({ atMs: ms, bucket });
    boundaries.set(sessionId, list);
  };
  for (const c of commits) {
    if (isStashCommit(c.subject)) continue;
    add(c.sessionId, c.authoredAt, assignment.byCommit.get(c.sha) ?? OTHER_COMMITS);
  }
  for (const p of prs) {
    const key = prKey(p.repo, p.prNumber);
    if (p.mergedAt && assignment.shipped.has(key)) add(p.sessionId, p.mergedAt, key);
  }
  return { boundaries, assignment };
}

function uniqueBySha(rows: CommitRow[]): CommitInput[] {
  const out = new Map<string, CommitInput>();
  for (const r of rows) {
    const prev = out.get(r.sha);
    if (!prev || (!prev.branch && r.branch)) out.set(r.sha, r);
  }
  return [...out.values()];
}
