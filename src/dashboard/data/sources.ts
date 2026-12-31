import type DatabaseType from 'better-sqlite3';
import { localDay } from '../../lib/local-day.js';

export type SourceCost = {
  key: 'claude' | 'cursor' | 'copilot' | 'codex';
  label: string;
  usd: number;
  extra?: { aiLines?: number };
};
export type SourcesResponse = { days: number; totalUsd: number; sources: SourceCost[] };

// Dollars-only combined view. Claude's windowed dollars are passed in (they are
// already computed by the panel — todayUsd / last30Usd — so the combined total
// always matches the panel). Cursor's dollars come from the per-day rollup;
// Cursor AI-lines ride along in `extra` and are NEVER added into totalUsd.
export function buildSources(
  db: DatabaseType.Database,
  opts: { days: number; claudeUsd: number }
): SourcesResponse {
  // Copilot and Codex dollars live in usage_events and therefore ALREADY roll
  // up into feature_rollups → the passed-in claudeUsd. Split them back out so
  // the "Claude Code" line isn't overstated, WITHOUT changing the combined
  // total (the claude line drops by exactly what the other two add).
  const cutoff = `date('now','localtime','-${Math.max(0, opts.days - 1)} days')`;
  // The window's first local day, as the timestamp it starts at.
  const since = localDay((db.prepare(`SELECT ${cutoff} AS d`).get() as { d: string }).d).start;
  // Read through idx_usage_events_copilot and _codex, which hold that tool's
  // calls alone: the timestamp index would visit every call in the window to
  // find them. A partial index needs the source spelled out, not bound.
  const spendOf = (source: 'copilot' | 'codex') =>
    db
      .prepare(
        `SELECT COALESCE(SUM(estimated_cost_usd), 0) AS u, COUNT(*) AS n FROM usage_events
          WHERE source = '${source}' AND timestamp >= ?`
      )
      .get(since) as { u: number; n: number };
  const copilotRow = spendOf('copilot');
  const codexRow = spendOf('codex');
  const copilotUsd = round2(copilotRow.u);
  const codexUsd = round2(codexRow.u);
  const claudeUsd = round2(Math.max(0, opts.claudeUsd - copilotUsd - codexUsd));

  const sources: SourceCost[] = [
    { key: 'claude', label: 'Claude Code', usd: claudeUsd },
  ];
  // Include Copilot and Codex whenever there's ANY such activity in the window (even
  // sub-cent, which rounds to $0.00) so it stays selectable in the picker —
  // mirrors how Cursor rides along on lines even at $0 spend.
  if (copilotRow.n > 0) {
    sources.push({ key: 'copilot', label: 'GitHub Copilot', usd: copilotUsd });
  }
  if (codexRow.n > 0) {
    sources.push({ key: 'codex', label: 'Codex', usd: codexUsd });
  }

  // Cursor windowed dollars from the daily rollup. Stored dates are UTC; the
  // window boundary uses localtime to match the app's "today" convention
  // (minor accepted skew). days=1 -> today.
  const cursorUsd = (db
    .prepare(`SELECT COALESCE(SUM(usd), 0) AS u FROM cursor_daily_cost WHERE date >= ${cutoff}`)
    .get() as { u: number }).u;
  const aiLines = (db
    .prepare(`SELECT COALESCE(SUM(ai_lines), 0) AS n FROM cursor_code_attribution WHERE repo IS NOT NULL`)
    .get() as { n: number }).n;

  // Include Cursor only when there's something to show (dollars or lines).
  if (cursorUsd > 0 || aiLines > 0) {
    sources.push({
      key: 'cursor', label: 'Cursor', usd: round2(cursorUsd),
      extra: aiLines > 0 ? { aiLines } : undefined,
    });
  }

  const totalUsd = round2(sources.reduce((sum, s) => sum + s.usd, 0));
  return { days: opts.days, totalUsd, sources };
}

function round2(n: number): number { return Math.round(n * 100) / 100; }
