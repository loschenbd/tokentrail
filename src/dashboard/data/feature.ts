import type { OtherTool } from '../lib/other-tools.js';
import type DatabaseType from 'better-sqlite3';
import {
  assignCommitsToPrs,
  commitList,
  dedupeCommits,
  deriveShipped,
  parseRelease,
  type CommitInput,
  type CommitLine,
  type KnownPrInput,
  type ShippedPr,
  type ShippedRelease,
} from './feature-shipped.js';
import { buildReceipts, costPerPr as costPerPrOf, loadPrStandings, type CostPerPr } from './pr-receipts.js';
import { prKey } from './feature-shipped.js';
import { featureEventsBySession } from '../../lib/feature-aggregate.js';
import { listSessionRows } from './session-rows.js';
import { STALE_DAYS } from './branches.js';
import { sessionGitStates, shippedKnowledge, type SessionGitState, type ShippedKnowledge } from './shipped-state.js';
import { featureProvenance, type FeatureProvenance } from './feature-provenance.js';
import { UNCATEGORIZED_KEY, featureColor } from '../lib/feature-colors.js';
import { bucketProject } from '../lib/project-bucket.js';
import { canonicalProjectColors } from './overview.js';

export type FeatureDetailVM = {
  featureKey: string;
  featureName: string;
  totalUsd: number;
  status: 'opened' | 'closed' | 'stale';
  // null when the prior window's spend was 0 (no honest baseline for a %).
  deltaPct: number | null;
  // The window before, and the days it spent on: a percentage off a few
  // days, or a few dollars, means little (see entity.ts delta).
  priorUsd: number;
  priorActiveDays: number;
  // The project its page files it under (bucketProject over its repos, as
  // Spend and the project page do); null for the main-line catch-all.
  project: { projectKey: string; projectName: string } | null;
  // Its colour, light step: its shade of its project's colour, the one its
  // bar has on the project page (featureColor); the stripe sentinel for the
  // main-line catch-all.
  color: string;
  sessionCount: number;
  branches: string[];
  // Computed accounting for the statement header.
  mergedPrCount: number;
  // PRs its sessions opened that are still open.
  openPrCount: number;
  commitCount: number; // deduped work items (squash twins collapsed, releases out)
  // Its sessions' commits, newest first, each piece once (see commitList).
  commits: CommitLine[];
  releaseCount: number;
  // The median survived PR's receipt, with its method, price basis and
  // coverage; null when nothing merged. See pr-receipts.ts costPerPr.
  costPerPr: CostPerPr | null;
  costPerCommit: number | null;
  activeDays: number;
  dailySeries: Array<{ date: string; total: number; commits: number; prs: number }>;
  // Discrete events for the adaptive timeline / event strip.
  // A PR's repo and number open its page from the chart; usd is its receipt.
  events: Array<{ date: string; type: 'commit' | 'pr' | 'release'; label: string; url: string | null; repo?: string; number?: number; usd?: number | null }>;
  // "What shipped": merged PRs grouped under the release they rode, newest first.
  // Each PR carries estUsd, its receipt (see pr-receipts.ts).
  releases: ShippedRelease[];
  // The rest of the feature's spend in the window, as the receipts slice it:
  // before commits in no merged PR, and after a session's last commit or
  // merge. With the PR figures it adds up to totalUsd. Estimated.
  receipt: { otherCommitsUsd: number; notShippedUsd: number } | null;
  // Whether the commit and PR counts are the whole story (honest states).
  knowledge: ShippedKnowledge;
  // How the feature got its name; inferred names are marked on the page.
  provenance: FeatureProvenance | null;
  clusters: Array<{
    name: string;
    sessionIds: string[];
    sessionCount: number;
    totalUsd: number;
  }>;
  sessions: Array<{
    sessionId: string;
    title: string | null;
    date: string | null;
    cost: number;
    commits: Array<{ sha: string; subject: string; repo: string | null }>;
    prs: Array<{ repo: string; prNumber: number; title: string; url: string; state: string }>;
    gitState: SessionGitState;
    // Copilot and Codex ingest record no title, so its rows say so rather than
    // blaming Claude Code.
    tool?: OtherTool | null;
  }>;
};

export function buildFeatureDetail(
  db: DatabaseType.Database,
  opts: { featureKey: string; days: number; now?: Date }
): FeatureDetailVM | null {
  const days = Math.max(1, opts.days);
  const startExpr = `date('now', '-${days - 1} days', 'localtime')`;
  const priorStartExpr = `date('now', '-${days * 2 - 1} days', 'localtime')`;
  const priorEndExpr = `date('now', '-${days} days', 'localtime')`;

  const head = db
    .prepare(`
      SELECT MAX(feature_name) AS featureName,
             COALESCE(SUM(total_cost_usd), 0) AS totalUsd,
             COALESCE(SUM(sessions_count), 0) AS sessionCount,
             GROUP_CONCAT(DISTINCT branches) AS branches,
             GROUP_CONCAT(DISTINCT session_ids) AS sessionIds
      FROM feature_rollups
      WHERE feature_key = @key AND date >= ${startExpr}
    `)
    .get({ key: opts.featureKey }) as {
      featureName: string | null;
      totalUsd: number;
      sessionCount: number;
      branches: string | null;
      sessionIds: string | null;
    };
  if (head.totalUsd === 0 && !head.featureName) return null;

  const priorRow = db
    .prepare(`SELECT COALESCE(SUM(total_cost_usd), 0) AS total,
                     COUNT(DISTINCT CASE WHEN total_cost_usd > 0 THEN date END) AS days
                FROM feature_rollups WHERE feature_key = @key AND date >= ${priorStartExpr} AND date <= ${priorEndExpr}`)
    .get({ key: opts.featureKey }) as { total: number; days: number };
  const prior = priorRow.total;
  const repo = (db
    .prepare(`SELECT MAX(repo) AS repo FROM feature_rollups WHERE feature_key = @key AND date >= ${startExpr}`)
    .get({ key: opts.featureKey }) as { repo: string | null }).repo;
  const project = opts.featureKey === UNCATEGORIZED_KEY
    ? null
    : bucketProject({ featureKey: opts.featureKey, featureName: head.featureName ?? opts.featureKey, repo });
  // Only a real prior-window baseline earns a delta; a first-window feature
  // showed a meaningless "▲100%" before.
  const deltaPct = prior > 0 ? Math.round(((head.totalUsd - prior) / prior) * 100) : null;

  const dailyRows = db
    .prepare(`SELECT date, SUM(total_cost_usd) AS total FROM feature_rollups WHERE feature_key = @key AND date >= ${startExpr} GROUP BY date ORDER BY date`)
    .all({ key: opts.featureKey }) as Array<{ date: string; total: number }>;

  const branches = (head.branches ?? '')
    .split(',')
    .map((b) => b.trim())
    .filter((b) => b.length > 0);
  const uniqueBranches = [...new Set(branches)].sort();

  const sessionIds = uniqueSessionIds(head.sessionIds);

  const commitsByDay = sessionIds.length === 0
    ? []
    : db
      .prepare(`SELECT date(authored_at, 'localtime') AS d, COUNT(*) AS n FROM session_commits WHERE session_id IN (SELECT value FROM json_each(?)) AND authored_at IS NOT NULL GROUP BY date(authored_at, 'localtime')`)
      .all(JSON.stringify(sessionIds)) as Array<{ d: string; n: number }>;
  const commitsMap = new Map(commitsByDay.map((r) => [r.d, r.n]));
  const prsByDay = sessionIds.length === 0
    ? []
    : db
      .prepare(`SELECT date(merged_at, 'localtime') AS d, COUNT(*) AS n FROM session_prs WHERE session_id IN (SELECT value FROM json_each(?)) AND merged_at IS NOT NULL GROUP BY date(merged_at, 'localtime')`)
      .all(JSON.stringify(sessionIds)) as Array<{ d: string; n: number }>;
  const prsMap = new Map(prsByDay.map((r) => [r.d, r.n]));

  const dailySeries: FeatureDetailVM['dailySeries'] = dailyRows.map((r) => ({
    date: r.date,
    total: r.total,
    commits: commitsMap.get(r.date) ?? 0,
    prs: prsMap.get(r.date) ?? 0,
  }));

  const sessionRows = listSessionRows(db, sessionIds);

  const commitStmt = db.prepare(`SELECT commit_sha AS sha, subject, repo FROM session_commits WHERE session_id = ? ORDER BY authored_at`);
  const prStmt = db.prepare(`SELECT repo, pr_number AS prNumber, pr_title AS title, pr_url AS url, pr_state AS state FROM session_prs WHERE session_id = ? ORDER BY repo, pr_number`);

  const sessions = sessionRows.map((s) => ({
    sessionId: s.sessionId,
    title: s.title,
    date: s.date,
    cost: round2(s.cost),
    tool: s.tool,
    commits: commitStmt.all(s.sessionId) as FeatureDetailVM['sessions'][number]['commits'],
    prs: prStmt.all(s.sessionId) as FeatureDetailVM['sessions'][number]['prs'],
  }));

  const clusterRows = db
    .prepare(
      `SELECT cluster_name AS name, session_ids AS sessionIdsCsv,
              session_count AS sessionCount, total_usd AS totalUsd
       FROM feature_clusters
       WHERE feature_key = ?
       ORDER BY rank ASC`
    )
    .all(opts.featureKey) as Array<{
      name: string;
      sessionIdsCsv: string;
      sessionCount: number;
      totalUsd: number;
    }>;
  // Scope each cluster's sessionIds to the in-window session set so a
  // 30d view doesn't surface sessions that fall outside the window.
  const windowSessionSet = new Set(sessionIds);
  const clusters: FeatureDetailVM['clusters'] = clusterRows
    .map((c) => {
      const ids = c.sessionIdsCsv
        .split(',')
        .map((s) => s.trim())
        .filter((s) => windowSessionSet.has(s));
      return {
        name: c.name,
        sessionIds: ids,
        sessionCount: ids.length,
        totalUsd: round2(c.totalUsd),
      };
    })
    .filter((c) => c.sessionCount > 0);

  // feature_rollups.sessions_count is a per-row count, so SUMming it
  // double-counts any session that spans multiple days. The distinct
  // count of session_ids we already resolved IS the right number.
  const distinctSessionCount = sessionIds.length;

  // Map each session to the earliest rollup date it appears in, so we
  // can fall back to that when sessions.first_seen_at is NULL (the
  // chart filters out null dates, which silently drops the session).
  const earliestDateBySession = new Map<string, string>();
  for (const r of db
    .prepare(`SELECT date, session_ids FROM feature_rollups WHERE feature_key = @key AND date >= ${startExpr} ORDER BY date`)
    .all({ key: opts.featureKey }) as Array<{ date: string; session_ids: string | null }>) {
    if (!r.session_ids) continue;
    for (const sid of r.session_ids.split(',').map((s) => s.trim()).filter(Boolean)) {
      if (!earliestDateBySession.has(sid)) earliestDateBySession.set(sid, r.date);
    }
  }
  const sessionsWithDateFallback = sessions.map((s) =>
    s.date ? s : { ...s, date: earliestDateBySession.get(s.sessionId) ?? null }
  );

  // --- Shipped-output accounting (What shipped, header stats, event timeline) ---
  const { allCommits, allPrs, prByNumber, assignment } = featureShipping(db, sessionIds);
  // The feature's own priced events in the window, by session: what the
  // receipt slices and what each session row shows.
  const featureEvents = featureEventsBySession(db, sessionIds, opts.featureKey, startExpr);
  // One list of shipped PRs for the header, What shipped and the timeline:
  // squash-merged ones plus those GitHub reports merged.
  const dedup = dedupeCommits(allCommits, allPrs);
  // The feature's own spend in the window, so the receipt adds up to its total.
  const receipts = buildReceipts(db, sessionIds, {
    assignment,
    eventsBySession: featureEvents,
  });
  const standings = loadPrStandings(db, receipts.assignment, { now: opts.now });
  const releases = deriveShipped(allCommits, prByNumber, allPrs, receipts.byPr).map((g) => ({
    ...g,
    prs: g.prs.map((p) => ({ ...p, standing: standings.get(prKey(p.repo, p.prNumber)) ?? null })),
  }));
  const receipt = receipts.totalUsd > 0
    ? { otherCommitsUsd: round2(receipts.otherCommitsUsd), notShippedUsd: round2(receipts.notShippedUsd) }
    : null;

  const mergedPrCount = dedup.shippedPrCount;
  const openPrCount = new Set(
    allPrs.filter((p) => !p.mergedAt && p.state === 'open').map((p) => prKey(p.repo, p.prNumber))
  ).size;
  const commitCount = dedup.workItemCount;
  const total = round2(head.totalUsd);
  const costPerPr = mergedPrCount > 0 ? costPerPrOf(receipts, standings, { scopeUsd: total }) : null;
  const costPerCommit = commitCount > 0 ? round2(total / commitCount) : null;

  // Discrete events for the timeline: plain commits (ticks), merged PRs
  // (diamonds), releases (flags). Day-resolution so they line up with the axis.
  const dayOf = (ts: string | null): string | null => (ts ? ts.slice(0, 10) : null);
  const events: FeatureDetailVM['events'] = [];
  for (const c of dedup.changeCommits) {
    const d = dayOf(c.authoredAt);
    if (d) events.push({ date: d, type: 'commit', label: c.subject, url: null });
  }
  for (const { at, pr } of assignment.shipped.values()) {
    const d = dayOf(at);
    if (d) {
      const usd = receipts.byPr.get(prKey(pr.repo, pr.prNumber));
      events.push({ date: d, type: 'pr', label: `#${pr.prNumber} ${pr.title}`, url: pr.url || null, repo: pr.repo, number: pr.prNumber, usd: usd === undefined ? null : round2(usd) });
    }
  }
  for (const c of allCommits) {
    const v = parseRelease(c.subject);
    const d = dayOf(c.authoredAt);
    if (v && d) events.push({ date: d, type: 'release', label: v, url: null });
  }

  // Lifecycle status: a merged PR means shipped (closed) regardless of window;
  // else aged past STALE_DAYS is stale; else opened. Mirrors the project page.
  const lastActive = dailySeries.length > 0 ? dailySeries[dailySeries.length - 1]!.date : '';
  const staleBefore = (db
    .prepare(`SELECT date('now', 'localtime', '-${STALE_DAYS} days') AS d`)
    .get() as { d: string }).d;
  const status: 'opened' | 'closed' | 'stale' =
    mergedPrCount > 0 ? 'closed' : (lastActive && lastActive < staleBefore ? 'stale' : 'opened');

  // A session's row shows what it spent on this feature in the window (the
  // same events the rollup counted), so the rows add up to the header and
  // each one matches the receipt it opens. Sessions also on other features
  // used to show their whole spend scaled down, a number no receipt had.
  const spentHere = (id: string): number => (featureEvents.get(id) ?? []).reduce((a, e) => a + e.usd, 0);
  // Ledger commits: drop squash twins + release commits so the drill-down is the
  // real work, with the merged PRs shown separately on the row.
  const gitStates = sessionGitStates(db, sessionIds);
  const ledgerSessions = [...sessionsWithDateFallback].sort((a, b) => spentHere(b.sessionId) - spentHere(a.sessionId)).map((s) => ({
    ...s,
    gitState: gitStates.get(s.sessionId) ?? ('no-repo' as const),
    cost: round2(spentHere(s.sessionId)),
    commits: dedupeCommits(
      s.commits.map((c) => ({ sha: c.sha, subject: c.subject, authoredAt: null, repo: c.repo }))
    ).changeCommits.map((c) => ({ sha: c.sha, subject: c.subject, repo: c.repo })),
  }));

  return {
    featureKey: opts.featureKey,
    featureName: head.featureName ?? opts.featureKey,
    totalUsd: total,
    status,
    deltaPct,
    priorUsd: round2(prior),
    priorActiveDays: priorRow.days,
    project,
    color: featureColor(canonicalProjectColors(db), opts.featureKey, project?.projectKey ?? null),
    sessionCount: distinctSessionCount,
    branches: uniqueBranches,
    mergedPrCount,
    openPrCount,
    commitCount,
    commits: commitList(allCommits, allPrs),
    releaseCount: dedup.releaseCount,
    costPerPr,
    costPerCommit,
    activeDays: dailySeries.length,
    dailySeries,
    events,
    releases,
    receipt,
    knowledge: shippedKnowledge(db, sessionIds, allCommits),
    provenance: featureProvenance(db, [opts.featureKey], startExpr, { sessionIds }).get(opts.featureKey) ?? null,
    clusters,
    sessions: ledgerSessions,
  };
}

function uniqueSessionIds(csvOrNull: string | null): string[] {
  if (!csvOrNull) return [];
  const set = new Set<string>();
  for (const chunk of csvOrNull.split(',')) {
    const s = chunk.trim();
    if (s) set.add(s);
  }
  return [...set];
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

// The windows the dashboard offers, smallest first.
const WINDOWS = [7, 30, 90, 365];

/**
 * A feature with spend, but none in the asked-for window (a link from a page
 * with a wider window, or an old feature) shouldn't read "Not found". This is
 * the smallest offered window that reaches its last day of spend, or the exact
 * span when it's older than a year; null when the key has no spend at all.
 */
export function windowCoveringFeature(db: DatabaseType.Database, featureKey: string, days: number): number | null {
  const row = db
    .prepare(
      `SELECT MAX(date) AS last, CAST(julianday(date('now', 'localtime')) - julianday(MAX(date)) AS INTEGER) AS ago
         FROM feature_rollups WHERE feature_key = ? AND total_cost_usd > 0`
    )
    .get(featureKey) as { last: string | null; ago: number | null };
  if (!row.last || row.ago === null) return null;
  const need = row.ago + 1;
  if (need <= days) return null;
  return WINDOWS.find((w) => w >= need) ?? need;
}

/** The commits and PRs of a feature's sessions, and which shipped PR each
 *  commit belongs to. The feature page and its PR receipts share it, so a
 *  receipt slices spend exactly as the page did. */
export function featureShipping(
  db: DatabaseType.Database,
  sessionIds: readonly string[]
): {
  allCommits: CommitInput[];
  allPrs: Array<KnownPrInput & { state: string }>;
  prByNumber: Map<number, ShippedPr>;
  assignment: ReturnType<typeof assignCommitsToPrs>;
} {
  const ids = JSON.stringify([...new Set(sessionIds)]);
  // All commits + PRs across the feature's sessions, deduped, for derivation.
  const allCommits: CommitInput[] = sessionIds.length === 0
    ? []
    : (db
        .prepare(`SELECT commit_sha AS sha, MAX(subject) AS subject, MAX(repo) AS repo,
                         MIN(authored_at) AS authoredAt, MAX(branch) AS branch
                  FROM session_commits WHERE session_id IN (SELECT value FROM json_each(?))
                  GROUP BY commit_sha`)
        .all(ids) as CommitInput[]);
  const allPrs = sessionIds.length === 0
    ? []
    : (db
        .prepare(`SELECT DISTINCT repo, pr_number AS prNumber, pr_title AS title, pr_url AS url,
                         pr_state AS state, merged_at AS mergedAt, head_branch AS headBranch
                  FROM session_prs WHERE session_id IN (SELECT value FROM json_each(?))`)
        .all(ids) as Array<KnownPrInput & { state: string }>);
  const prByNumber = new Map<number, ShippedPr>(
    allPrs.map((p) => [p.prNumber, { repo: p.repo, prNumber: p.prNumber, title: p.title, url: p.url }])
  );
  return { allCommits, allPrs, prByNumber, assignment: assignCommitsToPrs(allCommits, allPrs, prByNumber) };
}
