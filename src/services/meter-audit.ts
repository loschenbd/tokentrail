import type DatabaseType from 'better-sqlite3';
import { loadRateBook } from '../db/model-rates.js';
import { median } from '../lib/stats.js';

// The meter audit: what a point of the weekly limit bought, week by week,
// in API-priced Claude Code use and in tokens. Anthropic doesn't publish
// how it weighs tokens against the limit, so a week that buys markedly
// less per point than the weeks before is a correlation worth a look, not
// proof: the mix of models, cache behaviour and entry points can explain
// it, and the audit shows each of those beside the figure.
//
// A point means a point Claude Code used when Anthropic reported its share
// of the week (from 2026-12 on); before that it's a point of the whole week,
// which also counts claude.ai, so older weeks read low.

const HOUR = 3_600_000;
const WEEK = 7 * 24 * HOUR;
const MIN_POINTS = 5;          // fewer points than this make a noisy price
export const DRIFT = {
  baselineWeeks: 4,            // compare with the median of up to this many weeks before
  minBaselineWeeks: 2,
  drop: 0.25,                  // flag a week that buys 25% less per point than that median
} as const;

export type MeterWeek = {
  key: string;                 // the reset, rounded to the hour
  start: string;
  resetsAt: string;
  closed: boolean;             // the window has reset
  pct: number;                 // weekly limit used (its peak; so far, for the open week)
  claudeCodeShare: number | null;  // Claude Code's share of the week, 0–100
  points: number;              // points Claude Code used (pct × share), else pct
  pointsBasis: 'claude_code' | 'whole_week';
  costUsd: number;             // estimated, API prices, Claude Code only
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; cacheWrite1h: number; total: number };
  usdPerPoint: number | null;
  tokensPerPoint: number | null;
  models: Array<{ model: string; costUsd: number; share: number }>;
  entrypoints: Array<{ entrypoint: string; costUsd: number; share: number }>;
  // Share of cache-write tokens written with the 1-hour lifetime. A silent
  // change in cache lifetime moves this.
  cacheWrite1hShare: number | null;
  events: MeterEvent[];        // known changes that fell inside the window
};

export type MeterEvent = { date: string; text: string; source: 'anthropic' | 'reported' | 'rate-book' };

// Changes to the meter itself, so a step in the chart can be told apart
// from a change in habits. "reported" ones rest on secondhand write-ups.
export const KNOWN_METER_EVENTS: MeterEvent[] = [
  { date: '2026-07-20', text: 'Fable capped at half the week on Max plans', source: 'reported' },
  { date: '2026-09-14', text: 'Weekly-limit promotion ended: limits 25% above their pre-promotion level, about 17% below the promotion', source: 'anthropic' },
  { date: '2026-10-30', text: 'Plans renamed (Max 20x became Ultra); verified Ultra accounts lost the 5-hour window', source: 'reported' },
];

export type MeterComparison = {
  week: MeterWeek;             // the latest closed week with a price
  baselineUsdPerPoint: number; // median of the weeks before it
  baselineWeeks: number;
  change: number;              // week / baseline - 1 (−0.3 = 30% less per point)
  drift: boolean;              // change ≤ −DRIFT.drop
};

export type MeterAudit = {
  weeks: MeterWeek[];          // newest first
  comparison: MeterComparison | null;
};

function shortModel(model: string): string {
  return model.replace(/^claude-/, '').replace(/-\d{8}$/, '');
}

/** Rate-book entries that took effect on a date: price changes. */
function rateBookEvents(db: DatabaseType.Database): MeterEvent[] {
  try {
    return loadRateBook(db)
      .entries()
      .filter((e) => e.effectiveFrom)
      .map((e) => ({ date: e.effectiveFrom!.slice(0, 10), text: `New rates for ${shortModel(e.model)}`, source: 'rate-book' as const }));
  } catch {
    return [];
  }
}

type WeekRow = { key: string; resetsAt: string; pct: number; share: number | null };

export function meterAudit(db: DatabaseType.Database, opts: { now?: number; weeks?: number } = {}): MeterAudit {
  const now = opts.now ?? Date.now();
  const rows = db
    .prepare(
      `SELECT week_key AS key, resets_at AS resetsAt, pct, claude_code_share AS share
       FROM limit_weeks ORDER BY week_key DESC LIMIT ?`
    )
    .all(opts.weeks ?? 12) as WeekRow[];

  const events = [...KNOWN_METER_EVENTS, ...rateBookEvents(db)];
  const spend = db.prepare(
    `SELECT model, COALESCE(entrypoint, 'not recorded') AS entrypoint,
            SUM(estimated_cost_usd) AS cost,
            SUM(input_tokens) AS input, SUM(output_tokens) AS output,
            SUM(cache_read_tokens) AS cacheRead, SUM(cache_write_tokens) AS cacheWrite,
            SUM(cache_write_1h_tokens) AS cacheWrite1h
     FROM usage_events
     WHERE source = 'jsonl' AND timestamp >= ? AND timestamp < ?
     GROUP BY model, entrypoint`
  );

  const weeks = rows.map((r): MeterWeek => {
    const reset = Date.parse(r.resetsAt);
    const start = reset - WEEK;
    const closed = reset <= now;
    const parts = spend.all(new Date(start).toISOString(), new Date(Math.min(reset, now)).toISOString()) as Array<{
      model: string; entrypoint: string; cost: number; input: number; output: number;
      cacheRead: number; cacheWrite: number; cacheWrite1h: number;
    }>;
    const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, total: 0 };
    const byModel = new Map<string, number>();
    const byEntry = new Map<string, number>();
    let cost = 0;
    for (const p of parts) {
      cost += p.cost;
      tokens.input += p.input; tokens.output += p.output; tokens.cacheRead += p.cacheRead;
      tokens.cacheWrite += p.cacheWrite; tokens.cacheWrite1h += p.cacheWrite1h;
      const m = shortModel(p.model);
      byModel.set(m, (byModel.get(m) ?? 0) + p.cost);
      byEntry.set(p.entrypoint, (byEntry.get(p.entrypoint) ?? 0) + p.cost);
    }
    tokens.total = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
    const mix = (m: Map<string, number>) =>
      [...m.entries()].filter(([, c]) => c > 0).sort((a, b) => b[1] - a[1]);
    const points = r.share !== null ? (r.pct * r.share) / 100 : r.pct;
    const priced = points >= MIN_POINTS;
    const startIso = new Date(start).toISOString();
    return {
      key: r.key,
      start: startIso,
      resetsAt: new Date(reset).toISOString(),
      closed,
      pct: r.pct,
      claudeCodeShare: r.share,
      points,
      pointsBasis: r.share !== null ? 'claude_code' : 'whole_week',
      costUsd: cost,
      tokens,
      usdPerPoint: priced ? cost / points : null,
      tokensPerPoint: priced ? tokens.total / points : null,
      models: mix(byModel).map(([model, c]) => ({ model, costUsd: c, share: cost > 0 ? c / cost : 0 })),
      entrypoints: mix(byEntry).map(([entrypoint, c]) => ({ entrypoint, costUsd: c, share: cost > 0 ? c / cost : 0 })),
      cacheWrite1hShare: tokens.cacheWrite > 0 ? tokens.cacheWrite1h / tokens.cacheWrite : null,
      events: events
        .filter((e) => e.date >= startIso.slice(0, 10) && e.date < new Date(reset).toISOString().slice(0, 10))
        .sort((a, b) => a.date.localeCompare(b.date)),
    };
  });

  return { weeks, comparison: compareLatest(weeks) };
}

/** The latest closed week's price per point against the weeks before it. */
export function compareLatest(weeks: MeterWeek[]): MeterComparison | null {
  const closed = weeks.filter((w) => w.closed && w.usdPerPoint !== null);
  const [week, ...before] = closed;
  if (!week) return null;
  const base = before.slice(0, DRIFT.baselineWeeks).map((w) => w.usdPerPoint!);
  if (base.length < DRIFT.minBaselineWeeks) return null;
  const baseline = median(base);
  if (!(baseline > 0)) return null;
  const change = week.usdPerPoint! / baseline - 1;
  return { week, baselineUsdPerPoint: baseline, baselineWeeks: base.length, change, drift: change <= -DRIFT.drop };
}
