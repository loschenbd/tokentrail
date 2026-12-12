import type DatabaseType from 'better-sqlite3';
import type { PrStanding } from '../../lib/attribution.js';
import { repoVisiblePredicate } from '../lib/hidden-projects.js';
import { bucketProject } from '../lib/project-bucket.js';
import { SERIES } from '../tokens.js';
import { prKey, type PrAssignment } from './feature-shipped.js';
import { canonicalProjectColors } from './overview.js';
import { buildReceipts, costPerPr, loadPrStandings, pricedEvents, type CostPerPr, type Receipt } from './pr-receipts.js';
import { prSessionIds } from './receipt.js';

// What each PR merged in a Spend window cost to make. Every PR is priced the
// way its own page prices it (buildPrReceipt): its sessions, sliced at their
// commits and its merge. The window's cost per PR then counts them the way
// every other cost per PR does (costPerPr): PRs merged long enough ago, with
// no revert seen, and a figure on record.

/** Where a PR sits in the strip: counted in the cost per PR, settling, or left out of it. */
export type StripRow = 'counted' | 'settling' | 'left-out';

export type StripPr = {
  repo: string;
  number: number;
  title: string | null;
  /** Local date it merged. */
  mergedOn: string;
  /** Null when no session spent anything toward it before it merged: unknown, not $0. */
  usd: number | null;
  row: StripRow;
  standing: PrStanding | null;
  project: {
    key: string;
    name: string;
    /** Its series colour (1–5) by all-time spend, or null for a project past the fifth. */
    slot: number | null;
  };
};

export type PrStripVM = {
  from: string;
  to: string;
  /** False while the ledger holds no PR at all (PRs not looked up), so the strip stays away. */
  anyPrs: boolean;
  /** Every visible PR merged in the window, most expensive first, unknowns last. */
  prs: StripPr[];
  /** The window's cost per PR, with what it counts. */
  cost: CostPerPr;
};

export function buildPrStrip(
  db: DatabaseType.Database,
  o: { from: string; to: string; hidden?: string[]; now?: Date }
): PrStripVM {
  const hidden = o.hidden ?? [];
  const anyPrs = db.prepare(`SELECT 1 FROM session_prs LIMIT 1`).get() !== undefined;
  // The PRs the masthead counts (mergesByDay): each once, on its first merge.
  const merged = db
    .prepare(
      `SELECT repo, number, d, title FROM (
         SELECT repo, pr_number AS number, date(MIN(merged_at), 'localtime') AS d, MAX(pr_title) AS title
           FROM session_prs
          WHERE merged_at IS NOT NULL AND ${repoVisiblePredicate(hidden)}
          GROUP BY repo, pr_number
       ) WHERE d >= ? AND d <= ? ORDER BY d, repo, number`
    )
    .all(o.from, o.to) as Array<{ repo: string; number: number; d: string; title: string | null }>;

  // One receipt for the window, assembled from each PR's own: its figure, its
  // commits and how it shipped, so costPerPr and loadPrStandings see each PR
  // exactly as its page does.
  const window: Receipt = {
    byPr: new Map(),
    otherCommitsUsd: 0,
    notShippedUsd: 0,
    totalUsd: 0,
    assignment: { byCommit: new Map(), shipped: new Map() } satisfies PrAssignment,
    sourcesByPr: new Map(),
  };
  const priced = new Map<string, number | null>();
  // One read of each session's calls for the whole strip: PRs shipped from
  // the same long session share it.
  const events = pricedEvents(db);
  for (const pr of merged) {
    const key = prKey(pr.repo, pr.number);
    const ids = prSessionIds(db, pr.repo, pr.number);
    if (ids.length === 0) {
      priced.set(key, null);
      continue;
    }
    const own = buildReceipts(db, ids, { pricedEvents: events });
    const usd = own.byPr.get(key) ?? 0;
    priced.set(key, usd > 0 ? usd : null);
    const shipped = own.assignment.shipped.get(key);
    if (!shipped) continue;
    window.assignment.shipped.set(key, shipped);
    for (const [sha, k] of own.assignment.byCommit) if (k === key) window.assignment.byCommit.set(sha, key);
    if (usd > 0) {
      window.byPr.set(key, usd);
      window.totalUsd += usd;
      const sources = own.sourcesByPr.get(key);
      if (sources) window.sourcesByPr.set(key, sources);
    }
  }
  const standings = loadPrStandings(db, window.assignment, { now: o.now });
  const cost = costPerPr(window, standings);

  const colors = canonicalProjectColors(db);
  const slotOf = (hex: string | undefined) => {
    const i = hex ? SERIES.light.indexOf(hex as (typeof SERIES.light)[number]) : -1;
    return i >= 0 ? i + 1 : null;
  };
  const prs: StripPr[] = merged.map((pr) => {
    const key = prKey(pr.repo, pr.number);
    const standing = standings.get(key) ?? null;
    const usd = priced.get(key) ?? null;
    const project = bucketProject({ featureKey: '', featureName: '', repo: pr.repo });
    return {
      repo: pr.repo,
      number: pr.number,
      title: window.assignment.shipped.get(key)?.pr.title ?? pr.title,
      mergedOn: pr.d,
      usd: usd === null ? null : round2(usd),
      row: rowOf(standing),
      standing,
      project: { key: project.projectKey, name: project.projectName, slot: slotOf(colors[project.projectKey]) },
    };
  });
  prs.sort((a, b) => (a.usd === null ? 1 : 0) - (b.usd === null ? 1 : 0) || (b.usd ?? 0) - (a.usd ?? 0) || (a.mergedOn < b.mergedOn ? -1 : 1));
  return { from: o.from, to: o.to, anyPrs, prs, cost };
}

// A PR with no standing never shipped in its own receipt; it has no figure
// either, so it shows with the unknowns whatever its row.
function rowOf(s: PrStanding | null): StripRow {
  if (!s) return 'left-out';
  return s.outcome === 'survived' ? 'counted' : s.outcome === 'settling' ? 'settling' : 'left-out';
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
