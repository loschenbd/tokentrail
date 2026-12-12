import type DatabaseType from 'better-sqlite3';
import { priceBasisOf, type PriceBasis } from '../../lib/attribution.js';
import { SEVERITY_RANK } from '../../../config/anomaly.js';
import { buildWorthALook, type WorthALookVM } from './worth-a-look.js';
import { buildReceipts } from './pr-receipts.js';
import { prKey } from './feature-shipped.js';
import { findingDetail, findingHref, findingTitle } from '../lib/finding-words.js';

// Today's right-hand rail: the few findings worth a look now, and what each
// PR merged today cost to make.

export const RAIL_FINDINGS = 3;

type Finding = WorthALookVM['items'][number];

export type RailFinding = {
  id: number;
  kind: string;
  /** What happened, in a sentence (finding-words findingTitle). */
  title: string;
  /** The figures behind it; may be empty. */
  detail: string;
  /** What a mechanical fix would have saved, when the finding is priced. */
  extraUsd: number | null;
  multiplier: number;
  fix: string | null;
  /** Where to look: the feature, the meter, or the costliest session. */
  href: string | null;
  /** How many sessions the finding spans (cache rebuilds can span several). */
  sessions: number;
  fresh: boolean;
};

export type RailFindings = { items: RailFinding[]; active: number; fresh: number };

const FRESH = new Set(['new', 'raised', 'reopened']);

/**
 * The findings for Today: new, raised or reopened first; then the priced ones
 * (a dollar figure and a fix to act on); then the most severe, the priciest
 * and the latest. Dismissed and snoozed ones wait on the Findings page.
 */
export function buildRailFindings(
  db: DatabaseType.Database,
  opts: {
    hidden?: string[];
    now?: Date;
    muted?: string[];
    sessionId?: string;
    // A feature's or project's page: findings on its features or its sessions.
    within?: { featureKeys: readonly string[]; sessionIds: readonly string[] };
  } = {}
): RailFindings {
  // Without showDismissed the query already leaves out dismissed, snoozed and
  // settled findings. A muted kind stays on the Findings page only. A
  // session's page keeps the findings that name it, alone or among others.
  const keys = new Set(opts.within?.featureKeys ?? []);
  const ids = new Set(opts.within?.sessionIds ?? []);
  const inScope = (a: Finding) =>
    (a.featureKey !== null && keys.has(a.featureKey)) || (a.sessionId !== null && ids.has(a.sessionId)) || a.sessions.some((s) => ids.has(s));
  const here = (a: Finding) =>
    (!opts.sessionId || a.sessionId === opts.sessionId || a.sessions.includes(opts.sessionId)) && (!opts.within || inScope(a));
  const live = buildWorthALook(db, { showDismissed: false, hidden: opts.hidden, now: opts.now, muted: opts.muted })
    .items.filter((a) => !a.muted && here(a));
  const priced = (a: Finding) => Number((a.extraUsd ?? 0) > 0);
  const ranked = [...live].sort((a, b) =>
    Number(FRESH.has(b.state)) - Number(FRESH.has(a.state))
    || priced(b) - priced(a)
    || SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity]
    || (b.extraUsd ?? 0) - (a.extraUsd ?? 0)
    || b.date.localeCompare(a.date)
    || b.multiplier - a.multiplier);
  return {
    items: ranked.slice(0, RAIL_FINDINGS).map(toRail),
    active: live.length,
    fresh: live.filter((a) => FRESH.has(a.state)).length,
  };
}

function toRail(a: Finding): RailFinding {
  return {
    id: a.id,
    kind: a.kind,
    title: findingTitle(a),
    detail: findingDetail(a),
    extraUsd: a.extraUsd,
    multiplier: a.multiplier,
    fix: a.fix,
    href: findingHref(a),
    sessions: a.sessions.length > 0 ? a.sessions.length : a.sessionId ? 1 : 0,
    fresh: FRESH.has(a.state),
  };
}

export type PrCost = { usd: number; basis: PriceBasis | null };

/**
 * What each PR cost to make, the way its receipt counts it: the spend of the
 * sessions that made its commits, up to each commit and its merge. A PR with
 * no linked commits is left out: its cost is unknown, not $0.
 */
export function prCosts(db: DatabaseType.Database, prs: ReadonlyArray<{ repo: string; number: number }>): Map<string, PrCost> {
  const out = new Map<string, PrCost>();
  if (prs.length === 0) return out;
  const sessionsOf = db.prepare(`SELECT DISTINCT session_id AS id FROM session_prs WHERE repo = ? AND pr_number = ?`);
  const sessions = new Set<string>();
  for (const p of prs) for (const r of sessionsOf.all(p.repo, p.number) as Array<{ id: string }>) sessions.add(r.id);
  if (sessions.size === 0) return out;
  const receipt = buildReceipts(db, [...sessions]);
  for (const p of prs) {
    const key = prKey(p.repo, p.number);
    const usd = receipt.byPr.get(key);
    if (usd === undefined || usd <= 0) continue;
    out.set(key, { usd: Math.round(usd * 100) / 100, basis: priceBasisOf(receipt.sourcesByPr.get(key) ?? []) });
  }
  return out;
}
