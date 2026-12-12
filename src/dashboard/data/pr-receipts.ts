// Per-PR receipts: what each shipped PR cost to make, estimated.
//
// Loads each session's linked commits, its merged PRs and its priced events,
// then slices the events at the commit and merge boundaries
// (sliceSessionSpend in lib/attribution.ts). A boundary's bucket is the
// shipped PR its commit belongs to (assignCommitsToPrs), or "other commits".

import type DatabaseType from 'better-sqlite3';
import {
  isStashCommit,
  NOT_SHIPPED,
  PER_PR_METHOD,
  PER_PR_METHOD_TEXT,
  PRICE_BASIS_TEXT,
  priceBasisOf,
  prStandings,
  spendBucketer,
  type PriceBasis,
  type PrStanding,
  type SpendBoundary,
  type SpendEvent,
} from '../../lib/attribution.js';
import { getConfig } from '../../lib/config.js';
import { median } from '../../lib/stats.js';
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
  // prKey → the usage sources of the calls in that PR's figure (price basis).
  sourcesByPr: Map<string, Set<string>>;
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
    // Where the default comes from: pass one pricedEvents(db) to several
    // receipts so a session they share is read once.
    pricedEvents?: (sessionId: string) => SpendEvent[];
  } = {}
): Receipt {
  const { boundaries, assignment } = spendBoundaries(db, sessionIds, opts.assignment);
  const byPr = new Map<string, number>();
  const sourcesByPr = new Map<string, Set<string>>();
  let otherCommitsUsd = 0;
  let notShippedUsd = 0;
  let totalUsd = 0;
  const events = opts.pricedEvents ?? pricedEvents(db);
  for (const sessionId of new Set(sessionIds)) {
    const spend: SpendEvent[] =
      opts.eventsBySession?.get(sessionId) ?? (opts.eventsBySession ? [] : events(sessionId));
    // The same cut as sliceSessionSpend, per call, so each PR knows its sources.
    const bucketOf = spendBucketer(boundaries.get(sessionId) ?? []);
    for (const e of spend) {
      if (!Number.isFinite(e.atMs) || !e.usd) continue;
      const bucket = bucketOf(e.atMs);
      totalUsd += e.usd;
      if (bucket === NOT_SHIPPED) notShippedUsd += e.usd;
      else if (bucket === OTHER_COMMITS) otherCommitsUsd += e.usd;
      else {
        byPr.set(bucket, (byPr.get(bucket) ?? 0) + e.usd);
        const set = sourcesByPr.get(bucket) ?? new Set<string>();
        set.add(e.source ?? 'jsonl');
        sourcesByPr.set(bucket, set);
      }
    }
  }
  return { byPr, otherCommitsUsd, notShippedUsd, totalUsd, assignment, sourcesByPr };
}

/** Every priced event of a session, each session read once per loader. A
 *  long session can ship many PRs, and Spend's PR strip prices each of them
 *  from it. */
export function pricedEvents(db: DatabaseType.Database): (sessionId: string) => SpendEvent[] {
  const stmt = db.prepare(
    `SELECT timestamp, estimated_cost_usd AS usd, source FROM usage_events
      WHERE session_id = ? AND estimated_cost_usd > 0`
  );
  const read = new Map<string, SpendEvent[]>();
  return (sessionId) => {
    let events = read.get(sessionId);
    if (!events) {
      events = (stmt.all(sessionId) as Array<{ timestamp: string; usd: number; source: string }>).map((r) => ({
        atMs: Date.parse(r.timestamp),
        usd: r.usd,
        source: r.source,
      }));
      read.set(sessionId, events);
    }
    return events;
  };
}

/** How each shipped PR stands (lib/attribution.ts prStandings): survived,
 *  settling, reverted, or itself a revert. Reverts are the commits Tokentrail
 *  has linked to any session, in any feature: a revert made outside every
 *  session isn't seen. */
export function loadPrStandings(
  db: DatabaseType.Database,
  assignment: PrAssignment,
  opts: { now?: Date; survivalDays?: number } = {}
): Map<string, PrStanding> {
  if (assignment.shipped.size === 0) return new Map();
  const shasByPr = new Map<string, string[]>();
  for (const [sha, key] of assignment.byCommit) {
    if (!key) continue;
    const list = shasByPr.get(key) ?? [];
    list.push(sha);
    shasByPr.set(key, list);
  }
  const subjectOf = new Map(
    (db
      .prepare(
        `SELECT commit_sha AS sha, MAX(subject) AS subject FROM session_commits
          WHERE commit_sha IN (SELECT value FROM json_each(?)) GROUP BY commit_sha`
      )
      .all(JSON.stringify([...assignment.byCommit.keys()])) as Array<{ sha: string; subject: string | null }>).map(
      (r) => [r.sha, r.subject ?? '']
    )
  );
  const prs = [...assignment.shipped].map(([key, s]) => {
    const shas = shasByPr.get(key) ?? [];
    return {
      key,
      repo: s.pr.repo,
      prNumber: s.pr.prNumber,
      title: s.pr.title,
      mergedAt: s.at,
      shas,
      subjects: shas.map((sha) => subjectOf.get(sha) ?? '').filter(Boolean),
    };
  });
  const reverts = db
    .prepare(
      `SELECT commit_sha AS sha, MAX(subject) AS subject, MAX(body) AS body, MAX(repo) AS repo FROM session_commits
        WHERE subject LIKE 'Revert "%' OR body LIKE '%This reverts commit %' OR body LIKE '%Reverts %#%'
        GROUP BY commit_sha`
    )
    .all() as Array<{ sha: string; subject: string | null; body: string | null; repo: string | null }>;
  const now = opts.now ?? new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return prStandings(
    prs,
    reverts.map((r) => ({ sha: r.sha, subject: r.subject ?? '', body: r.body, repo: r.repo })),
    {
      today: `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`,
      survivalDays: opts.survivalDays ?? getConfig().prSurvivalDays,
    }
  );
}

// A cost per PR, with what it rests on. The figure is the median of the
// survived PRs' receipts; method, price basis and coverage travel with it
// wherever it's shown (dashboard, --json, MCP).
export type CostPerPr = {
  medianUsd: number | null;
  prsCounted: number;
  prsSettling: number;
  prsReverted: number;
  prsReverts: number;
  survivalDays: number;
  method: typeof PER_PR_METHOD;
  methodText: string;
  // How the PR figures in this scope were priced (every PR with a figure).
  priceBasis: PriceBasis | null;
  priceBasisText: string | null;
  // What the counted PRs' figures hold of the scope's spend; the rest went to
  // settling or reverted PRs, other commits, or came after the last commit.
  coverage: { countedUsd: number; scopeUsd: number; share: number | null };
};

export const COST_PER_PR_CAVEAT = 'A unit cost, not a productivity score: smaller PRs lower it without anyone getting more done.';

export function costPerPr(
  receipt: Receipt,
  standings: Map<string, PrStanding>,
  opts: { survivalDays?: number; scopeUsd?: number } = {}
): CostPerPr {
  const counted: number[] = [];
  const sources = new Set<string>();
  let settling = 0;
  let reverted = 0;
  let reverts = 0;
  for (const key of receipt.assignment.shipped.keys()) {
    const s = standings.get(key);
    if (s?.outcome === 'settling') settling++;
    else if (s?.outcome === 'reverted') reverted++;
    else if (s?.outcome === 'revert') reverts++;
    else if (s?.outcome === 'survived') {
      const usd = receipt.byPr.get(key) ?? 0;
      if (usd <= 0) continue;
      counted.push(usd);
    }
  }
  for (const set of receipt.sourcesByPr.values()) for (const src of set) sources.add(src);
  const countedUsd = counted.reduce((a, b) => a + b, 0);
  const scopeUsd = opts.scopeUsd ?? receipt.totalUsd;
  const basis = priceBasisOf(sources);
  return {
    medianUsd: counted.length === 0 ? null : median(counted),
    prsCounted: counted.length,
    prsSettling: settling,
    prsReverted: reverted,
    prsReverts: reverts,
    survivalDays: opts.survivalDays ?? getConfig().prSurvivalDays,
    method: PER_PR_METHOD,
    methodText: PER_PR_METHOD_TEXT,
    priceBasis: basis,
    priceBasisText: basis ? PRICE_BASIS_TEXT[basis] : null,
    coverage: { countedUsd, scopeUsd, share: scopeUsd > 0 ? countedUsd / scopeUsd : null },
  };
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

// The cost per PR as --json and MCP print it: the figure never travels
// without what it counts, its method, price basis and coverage.
export function costPerPrJson(c: CostPerPr) {
  const r4 = (n: number) => Math.round(n * 10_000) / 10_000;
  return {
    medianUsd: c.medianUsd === null ? null : r4(c.medianUsd),
    counts: `PRs merged ${c.survivalDays}+ days ago with no revert seen`,
    prsCounted: c.prsCounted,
    prsSettling: c.prsSettling,
    prsReverted: c.prsReverted,
    prsReverts: c.prsReverts,
    survivalDays: c.survivalDays,
    method: c.method,
    methodText: c.methodText,
    priceBasis: c.priceBasis,
    priceBasisText: c.priceBasisText,
    coverage: {
      countedUsd: r4(c.coverage.countedUsd),
      scopeUsd: r4(c.coverage.scopeUsd),
      share: c.coverage.share === null ? null : Math.round(c.coverage.share * 1000) / 1000,
    },
    note: COST_PER_PR_CAVEAT,
  };
}
