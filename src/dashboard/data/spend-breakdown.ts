import type DatabaseType from 'better-sqlite3';
import { hiddenFeatureKeys, rollupVisiblePredicate } from '../lib/hidden-projects.js';
import { bucketProject } from '../lib/project-bucket.js';
import { SERIES } from '../tokens.js';
import { canonicalProjectColors } from './overview.js';
import type { SourceScope } from './scoped-rollup.js';
import { addDays, daysBetween, localYmd, type SpendWindow } from './spend.js';
import { buildWhatItBuilt, type WhatItBuilt } from './what-it-built.js';

// The foot of Spend: the window's spend cut five ways (projects, features,
// PRs, models, token kinds). Every call in the window is placed by the same
// rule Today's "What it built" uses (spendOutcome in lib/attribution.ts), so
// a project's outcomes here and on Today never disagree. The comparison with
// the period before comes from the rollup: it needs only totals.

export const SPEND_TABS = ['projects', 'features', 'prs', 'models', 'kinds'] as const;
export type SpendTab = (typeof SPEND_TABS)[number];

/** Parse ?by=; anything else is the first tab. */
export function spendTab(v: unknown): SpendTab {
  return typeof v === 'string' && (SPEND_TABS as readonly string[]).includes(v) ? (v as SpendTab) : 'projects';
}

export type SpendBreakdownVM = {
  from: string;
  to: string;
  /** The days the small multiples draw: the window, then for "This month" the days still to come. */
  days: string[];
  /** The last day with spend to count: the window's end. Days after it are still to come. */
  today: string;
  /** The year it is, so a custom range in another year is named with it. */
  thisYear: string;
  /** Null under Cursor, which reports one figure a day and nothing to cut it by. */
  built: WhatItBuilt | null;
  /** The same span just before the window, by project; null under Cursor, or when the ledger starts after it. */
  prior: {
    from: string;
    to: string;
    /** The ledger's first day, when it cuts off at least PART_SHARE of the span: the comparison runs against fewer days than the window. */
    partFrom: string | null;
    byProject: Record<string, { usd: number; days: number }>;
  } | null;
  /** Each project's colour on every page: a series slot for the five biggest, else a hashed hue. */
  colors: Record<string, string>;
  slots: Record<string, number>;
};

/** The span just before a window. "This month" so far compares with the same days of last month; N days, or a custom range of N days, with the N days just before. */
export function priorRange(window: SpendWindow, from: string, to: string): { from: string; to: string } {
  if (window.kind === 'month') {
    const [y, m] = from.split('-').map(Number) as [number, number];
    const prevY = m === 1 ? y - 1 : y;
    const prevM = m === 1 ? 12 : m - 1;
    const prevLen = new Date(prevY, prevM, 0).getDate();
    const day = Math.min(Number(to.slice(8, 10)), prevLen);
    const p = `${prevY}-${String(prevM).padStart(2, '0')}`;
    return { from: `${p}-01`, to: `${p}-${String(day).padStart(2, '0')}` };
  }
  const span = daysBetween(from, to) + 1;
  return { from: addDays(from, -span), to: addDays(from, -1) };
}

export function buildSpendBreakdown(
  db: DatabaseType.Database,
  o: { window: SpendWindow; from: string; to: string; scope: SourceScope; rollupTable: string; hidden?: string[]; now?: Date }
): SpendBreakdownVM {
  const hidden = o.hidden ?? [];
  const days: string[] = [];
  const last = o.window.kind === 'month' ? monthEnd(o.from) : o.to;
  for (let d = o.from; d <= last; d = addDays(d, 1)) days.push(d);

  const colors = canonicalProjectColors(db);
  const slots: Record<string, number> = {};
  for (const [key, hex] of Object.entries(colors)) {
    const i = SERIES.light.indexOf(hex as (typeof SERIES.light)[number]);
    if (i >= 0) slots[key] = i + 1;
  }

  const thisYear = localYmd(o.now ?? new Date()).slice(0, 4);
  if (o.scope === 'cursor') return { from: o.from, to: o.to, days, today: o.to, thisYear, built: null, prior: null, colors, slots };

  const built = buildWhatItBuilt(db, {
    now: o.now,
    hidden,
    from: o.from,
    to: o.to,
    source: o.scope === 'all' ? undefined : o.scope,
  });

  return { from: o.from, to: o.to, days, today: o.to, thisYear, built, prior: priorByProject(db, o.rollupTable, priorRange(o.window, o.from, o.to), hidden), colors, slots };
}

function priorByProject(
  db: DatabaseType.Database,
  rollupTable: string,
  p: { from: string; to: string },
  hidden: string[]
): SpendBreakdownVM['prior'] {
  // The table name comes from our own whitelist (feature_rollups or the
  // scoped temp table), never from a request; guard it all the same.
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(rollupTable)) throw new Error(`bad rollup table: ${rollupTable}`);
  const visible = rollupVisiblePredicate(hiddenFeatureKeys(db, hidden));
  const first = (db.prepare(`SELECT MIN(date) AS d FROM ${rollupTable} WHERE total_cost_usd > 0 AND ${visible}`).get() as { d: string | null }).d;
  // Nothing was recorded before the window: there is no "before" to compare with.
  if (!first || first > p.to) return null;
  const rows = db
    .prepare(
      `SELECT date, feature_key AS featureKey, feature_name AS featureName, repo, SUM(total_cost_usd) AS usd
         FROM ${rollupTable}
        WHERE date >= ? AND date <= ? AND ${visible}
        GROUP BY date, feature_key, feature_name, repo`
    )
    .all(p.from, p.to) as Array<{ date: string; featureKey: string; featureName: string; repo: string | null; usd: number }>;
  const acc = new Map<string, { usd: number; days: Set<string> }>();
  for (const r of rows) {
    if (!(r.usd > 0)) continue;
    const { projectKey } = bucketProject({ featureKey: r.featureKey, featureName: r.featureName, repo: r.repo });
    const a = acc.get(projectKey) ?? { usd: 0, days: new Set<string>() };
    a.usd += r.usd;
    a.days.add(r.date);
    acc.set(projectKey, a);
  }
  const byProject: Record<string, { usd: number; days: number }> = {};
  for (const [k, a] of acc) byProject[k] = { usd: Math.round(a.usd * 100) / 100, days: a.days.size };
  const span = daysBetween(p.from, p.to) + 1;
  const missing = first > p.from ? daysBetween(p.from, first) : 0;
  return { ...p, partFrom: missing >= span * PART_SHARE ? first : null, byProject };
}

/** A ledger that starts this far into the span before says so under the comparison. */
export const PART_SHARE = 0.2;

function monthEnd(ymd: string): string {
  const [y, m] = ymd.split('-').map(Number) as [number, number];
  return `${ymd.slice(0, 7)}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`;
}
