import type DatabaseType from 'better-sqlite3';
import {
  hiddenFeatureKeys,
  rollupVisiblePredicate,
  eventsVisiblePredicate,
} from '../dashboard/lib/hidden-projects.js';
import { tildify } from '../dashboard/data/feature-provenance.js';
import {
  envelope,
  fail,
  openDbFor,
  patternsFor,
  printCsv,
  printJson,
  round4,
  toCsv,
  type OutputFormat,
  printHiddenNote,
} from '../lib/output-format.js';
import { cliUsd, columns, CODEX_PRICES, LIST_PRICES } from '../lib/cli-money.js';

export type ReportOptions = {
  days?: number;
  repo?: string;
  feature?: string;
  /** Scope the whole report to one usage source: 'claude' | 'codex' | 'copilot'. */
  source?: string;
  format?: OutputFormat;
};

// Map a friendly --source name to the usage_events.source values it covers.
// Claude spans two source tags (JSONL ingest + Stop-hook snapshots).
function sourceFilter(name: string): string[] | null {
  const n = name.toLowerCase();
  if (n === 'copilot') return ['copilot'];
  if (n === 'codex') return ['codex'];
  if (n === 'claude') return ['jsonl', 'hook'];
  return null;
}

export type ReportFeatureRow = {
  featureKey: string;
  featureName: string;
  costUsd: number;
  // Sum of per-day session counts, as the text table has always shown.
  sessions: number;
  branches: string[];
};

export type CursorLane = {
  usage: {
    membershipType: string | null;
    planPctUsed: number | null;
    meteredUsd: number | null;
    truncated: boolean;
    stale: boolean;
  } | null;
  // AI-authored lines per (repo, branch); never dollars.
  branches: Array<{ repo: string; branch: string; aiLines: number; humanLines: number; commits: number; aiPct: number }>;
};

export type FeatureReport = {
  mode: 'features';
  days: number;
  filters: { repo: string | null; feature: string | null };
  features: ReportFeatureRow[];
  totals: { costUsd: number; sessions: number; branches: number };
  cursor: CursorLane | null;
};

export type SourceReport = {
  mode: 'source';
  days: number;
  source: string;
  filters: { repo: string | null };
  /** `folder`: where a Codex session outside any repo ran. */
  branches: Array<{ repo: string; branch: string; folder?: string | null; costUsd: number; sessions: number; events: number }>;
  models: Array<{ model: string; costUsd: number; events: number }>;
  totals: { costUsd: number; sessions: number };
};

/** The feature table behind `tokentrail report`, from feature_rollups. */
export function buildFeatureReport(
  db: DatabaseType.Database,
  opts: { days: number; repo?: string; feature?: string; hidden?: string[] }
): FeatureReport {
  const days = Math.max(1, opts.days);
  const visibleSql = rollupVisiblePredicate(hiddenFeatureKeys(db, opts.hidden ?? []));
  const params: Record<string, string | number> = { days };
  let where = `date >= date('now', '-' || @days || ' days') AND ${visibleSql}`;
  if (opts.repo) {
    where += ` AND repo LIKE '%' || @repo || '%'`;
    params.repo = opts.repo;
  }
  if (opts.feature) {
    where += ` AND (feature_key LIKE '%' || @feature || '%' OR feature_name LIKE '%' || @feature || '%')`;
    params.feature = opts.feature;
  }

  const rows = db
    .prepare(
      `SELECT
         feature_key,
         feature_name,
         SUM(total_cost_usd)        AS cost,
         SUM(sessions_count)        AS sessions,
         GROUP_CONCAT(DISTINCT branches) AS branches
       FROM feature_rollups
       WHERE ${where}
       GROUP BY feature_key, feature_name
       ORDER BY cost DESC`
    )
    .all(params) as Array<{ feature_key: string; feature_name: string; cost: number; sessions: number; branches: string | null }>;

  let costUsd = 0;
  let sessions = 0;
  const allBranches = new Set<string>();
  const features = rows.map((r) => {
    const branches = splitBranches(r.branches);
    costUsd += r.cost;
    sessions += r.sessions;
    for (const b of branches) allBranches.add(b);
    return { featureKey: r.feature_key, featureName: r.feature_name, costUsd: r.cost, sessions: r.sessions, branches };
  });

  return {
    mode: 'features',
    days,
    filters: { repo: opts.repo ?? null, feature: opts.feature ?? null },
    features,
    totals: { costUsd, sessions, branches: allBranches.size },
    cursor: cursorLaneData(db),
  };
}

/** The per-source view: usage_events for one harness, by repo/branch and by model. */
export function buildSourceReport(
  db: DatabaseType.Database,
  opts: { sourceLabel: string; sources: string[]; days: number; repo?: string; hidden?: string[] }
): SourceReport {
  const hidden = opts.hidden ?? [];
  const visibleSql = eventsVisiblePredicate(hidden, hiddenFeatureKeys(db, hidden));
  const placeholders = opts.sources.map(() => '?').join(',');
  const params: Array<string | number> = [...opts.sources, opts.days];
  // UTC days, as this report has always counted them. A stored timestamp
  // sorts after its own UTC date ('2026-12-01T…' >= '2026-12-01'), so the
  // bare column compares against the date and the index can serve it.
  let where = `source IN (${placeholders}) AND timestamp >= date('now', '-' || ? || ' days') AND ${visibleSql}`;
  if (opts.repo) {
    where += ` AND repo LIKE '%' || ? || '%'`;
    params.push(opts.repo);
  }

  // Codex runs outside a git repo too: its folder is then all there is to go by.
  const folderSql = `CASE WHEN repo IS NULL AND source = 'codex' THEN project_dir END`;
  const branches = db
    .prepare(
      `SELECT COALESCE(repo, '(unattributed)') AS repo,
              COALESCE(branch, '(none)')       AS branch,
              ${folderSql}                     AS folder,
              SUM(estimated_cost_usd)          AS costUsd,
              COUNT(DISTINCT session_id)       AS sessions,
              COUNT(*)                         AS events
       FROM usage_events
       WHERE ${where}
       GROUP BY repo, branch, ${folderSql}
       ORDER BY costUsd DESC`
    )
    .all(...params) as SourceReport['branches'];

  const models = db
    .prepare(
      `SELECT model, SUM(estimated_cost_usd) AS costUsd, COUNT(*) AS events
       FROM usage_events
       WHERE ${where}
       GROUP BY model
       ORDER BY costUsd DESC`
    )
    .all(...params) as SourceReport['models'];

  return {
    mode: 'source',
    days: opts.days,
    source: opts.sourceLabel,
    filters: { repo: opts.repo ?? null },
    branches,
    models,
    totals: {
      costUsd: branches.reduce((a, r) => a + r.costUsd, 0),
      sessions: branches.reduce((a, r) => a + r.sessions, 0),
    },
  };
}

export async function runReport(opts: ReportOptions): Promise<void> {
  const format = opts.format ?? 'text';
  const db = openDbFor(format);
  const days = Math.max(1, opts.days ?? 30);
  const hidden = patternsFor(format);

  // A --source scope reports directly from usage_events (feature_rollups has no
  // source column), grouped by repo/branch with a per-model breakdown — the
  // dedicated per-source view.
  if (opts.source) {
    const sources = sourceFilter(opts.source);
    if (!sources) {
      const msg = `Unknown source "${opts.source}". Try: claude | codex | copilot.`;
      if (format === 'text') console.log(msg);
      else fail(msg);
      return;
    }
    const data = buildSourceReport(db, { sourceLabel: opts.source, sources, days, repo: opts.repo, hidden });
    if (format === 'text') {
      renderSourceReport(data);
      printHiddenNote(hidden.length);
    }
    else emitSourceReport(data, format, hidden.length);
    return;
  }

  const data = buildFeatureReport(db, { days, repo: opts.repo, feature: opts.feature, hidden });
  if (format === 'json') {
    printJson(envelope('report', serializeFeatureReport(data), { hiddenPatterns: hidden.length }));
    return;
  }
  if (format === 'csv') {
    printCsv(
      toCsv(
        `# tokentrail report · ${rangeLabel(days)}${filterLabel(data.filters)} · features by cost · costs are estimated`,
        [
          { header: 'feature_key', value: (r: ReportFeatureRow) => r.featureKey },
          { header: 'feature_name', value: (r) => r.featureName },
          { header: 'cost_usd', value: (r) => round4(r.costUsd) },
          { header: 'sessions', value: (r) => r.sessions },
          { header: 'branch_count', value: (r) => r.branches.length },
          { header: 'branches', value: (r) => r.branches.join(' ') },
        ],
        data.features
      )
    );
    return;
  }
  renderFeatureReport(data);
  printHiddenNote(hidden.length);
}

function serializeFeatureReport(d: FeatureReport) {
  return {
    command: 'report',
    mode: d.mode,
    days: d.days,
    filters: d.filters,
    features: d.features.map((f) => ({ ...f, costUsd: round4(f.costUsd) })),
    totals: { ...d.totals, costUsd: round4(d.totals.costUsd) },
    cursor: d.cursor,
  };
}

function emitSourceReport(d: SourceReport, format: 'json' | 'csv', hiddenPatterns: number): void {
  if (format === 'json') {
    printJson(
      envelope(
        'report',
        {
          command: 'report',
          mode: d.mode,
          days: d.days,
          source: d.source,
          filters: d.filters,
          branches: d.branches.map((b) => ({ ...b, costUsd: round4(b.costUsd) })),
          models: d.models.map((m) => ({ ...m, costUsd: round4(m.costUsd) })),
          totals: { ...d.totals, costUsd: round4(d.totals.costUsd) },
        },
        { hiddenPatterns }
      )
    );
    return;
  }
  printCsv(
    toCsv(
      `# tokentrail report · ${rangeLabel(d.days)} · source=${d.source}${d.filters.repo ? ` · repo=${d.filters.repo}` : ''} · by repo and branch · costs are estimated`,
      [
        { header: 'repo', value: (r: SourceReport['branches'][number]) => r.repo },
        { header: 'branch', value: (r) => r.branch },
        { header: 'cost_usd', value: (r) => round4(r.costUsd) },
        { header: 'sessions', value: (r) => r.sessions },
        { header: 'events', value: (r) => r.events },
      ],
      d.branches
    )
  );
}

function renderFeatureReport(data: FeatureReport): void {
  console.log(featureReportLines(data).join('\n'));
}

/**
 * The feature table as `tokentrail report` prints it: costs and counts
 * right-aligned so their digits line up, thousands separated, and the
 * table closed by the line that says what the figures are.
 */
export function featureReportLines(data: FeatureReport): string[] {
  const out = [buildTitle(data.days, data.filters)];
  const cursorLane = formatCursorLane(data.cursor);
  if (data.features.length === 0) {
    out.push(rule([]), 'No trail found for this filter.');
    if (cursorLane) out.push(cursorLane);
    return out;
  }
  const table = columns(
    [
      ['Feature', 'Cost', 'Sessions', 'Branches'],
      ...data.features.map((r) => [shorten(r.featureName, 30), cliUsd(r.costUsd), String(r.sessions), String(r.branches.length)]),
      ['Total', cliUsd(data.totals.costUsd), String(data.totals.sessions), String(data.totals.branches)],
    ],
    ['left', 'right', 'right', 'right'],
  );
  out.push(...framed(table), LIST_PRICES);
  // Cursor's lane is its own account-wide figure, so it comes after the line.
  if (cursorLane) out.push(cursorLane);
  return out;
}

// Dedicated per-source view. Reads usage_events (filtered by source) rather
// than feature_rollups: spend by repo/branch plus a per-model breakdown —
// Copilot's distinguishing dimension (it routes GPT/Gemini/Claude).
export function runSourceReport(
  db: DatabaseType.Database,
  sourceLabel: string,
  sources: string[],
  days: number,
  repo?: string
): void {
  renderSourceReport(buildSourceReport(db, { sourceLabel, sources, days, repo }));
}

function renderSourceReport(d: SourceReport): void {
  console.log(sourceReportLines(d).join('\n'));
}

/** One source's report, by repo and branch, then by model; the line closes both. */
export function sourceReportLines(d: SourceReport): string[] {
  const out = [`Tokentrail — Last ${d.days} day${d.days === 1 ? '' : 's'} · source=${d.source} (estimated)`];
  if (d.branches.length === 0) {
    out.push(rule([]), `No ${d.source} usage found for this window.`);
    return out;
  }
  const table = columns(
    [
      ['Repo · Branch', 'Cost', 'Sessions'],
      ...d.branches.map((r) => [shorten(`${r.folder ? tildify(r.folder) : r.repo} · ${r.branch}`, 38), cliUsd(r.costUsd), String(r.sessions)]),
      ['Total', cliUsd(d.totals.costUsd), String(d.totals.sessions)],
    ],
    ['left', 'right', 'right'],
  );
  out.push(...framed(table), '', 'By model');
  const models = columns(
    // "turn " is padded to "turns" so the counts' last digits line up.
    d.models.map((m) => [m.model, cliUsd(m.costUsd), `${m.events.toLocaleString('en-US')} ${(m.events === 1 ? 'turn' : 'turns').padEnd(5)}`]),
    ['left', 'right', 'right'],
  );
  out.push(...models.map((l) => `  ${l}`), d.source.toLowerCase() === 'codex' ? CODEX_PRICES : LIST_PRICES);
  return out;
}

/** A header row, its rows and a total under one rule each: the table's frame. */
function framed(table: string[]): string[] {
  const sep = rule(table);
  return [sep, ...table.slice(0, -1), sep, table[table.length - 1]!];
}

/** The rule under a title: 64 wide, or as wide as the table under it. */
function rule(table: readonly string[]): string {
  return '─'.repeat(Math.max(64, ...table.map((l) => l.length)));
}

function shorten(s: string, max: number): string {
  return s.length > max ? s.slice(0, max - 1).trimEnd() + '…' : s;
}

/** Cursor's lane: account-wide metered dollars plus AI-authored lines. Null when empty. */
export function cursorLaneData(db: DatabaseType.Database): CursorLane | null {
  const byBranch = db
    .prepare(
      `SELECT repo, branch, SUM(ai_lines) AS ai, SUM(human_lines) AS human,
              COUNT(*) AS commits
       FROM cursor_code_attribution
       WHERE repo IS NOT NULL
       GROUP BY repo, branch
       ORDER BY ai DESC
       LIMIT 20`
    )
    .all() as Array<{ repo: string; branch: string; ai: number; human: number; commits: number }>;
  const usage = db
    .prepare(`SELECT membership_type, plan_pct_used, metered_usd, truncated, stale
              FROM cursor_usage WHERE id = 1`)
    .get() as {
      membership_type: string | null; plan_pct_used: number | null;
      metered_usd: number | null; truncated: number; stale: number;
    } | undefined;

  if (byBranch.length === 0 && !usage) return null;
  return {
    usage: usage
      ? {
          membershipType: usage.membership_type,
          planPctUsed: usage.plan_pct_used,
          meteredUsd: usage.metered_usd,
          truncated: Boolean(usage.truncated),
          stale: Boolean(usage.stale),
        }
      : null,
    branches: byBranch.map((r) => ({
      repo: r.repo,
      branch: r.branch,
      aiLines: r.ai,
      humanLines: r.human,
      commits: r.commits,
      aiPct: r.ai + r.human > 0 ? Math.round((r.ai / (r.ai + r.human)) * 100) : 0,
    })),
  };
}

export function renderCursorLane(db: DatabaseType.Database): string {
  return formatCursorLane(cursorLaneData(db));
}

function formatCursorLane(lane: CursorLane | null): string {
  if (!lane) return '';
  const lines: string[] = ['', 'Cursor (all-time)'];
  const usage = lane.usage;
  if (usage) {
    const plan = usage.membershipType ?? 'unknown';
    const usd = usage.meteredUsd != null ? `$${usage.meteredUsd.toFixed(2)}` : 'n/a';
    const pct = usage.planPctUsed != null ? ` · ${usage.planPctUsed}% of included usage` : '';
    const partial = usage.truncated ? ' (partial)' : '';
    const staleTag = usage.stale ? ' (stale)' : '';
    lines.push(
      `  Usage (account-wide, estimated): ${plan} · ${usd} metered this cycle${partial}${pct}${staleTag} — not attributable per-feature.`
    );
  }
  for (const r of lane.branches) {
    lines.push(`  ${r.repo} ${r.branch}: ${r.aiLines} AI lines across ${r.commits} commit${r.commits === 1 ? '' : 's'} (${r.aiPct}% AI)`);
  }
  return lines.join('\n');
}

function rangeLabel(days: number): string {
  return `last ${days} day${days === 1 ? '' : 's'}`;
}

function filterLabel(f: { repo: string | null; feature: string | null }): string {
  const bits: string[] = [];
  if (f.repo) bits.push(`repo=${f.repo}`);
  if (f.feature) bits.push(`feature=${f.feature}`);
  return bits.length ? ' · ' + bits.join(' · ') : '';
}

function buildTitle(days: number, f: { repo: string | null; feature: string | null }): string {
  const range = `Last ${days} day${days === 1 ? '' : 's'}`;
  return `Tokentrail — ${range}${filterLabel(f)}`;
}

function splitBranches(csv: string | null): string[] {
  if (!csv) return [];
  const set = new Set<string>();
  for (const b of csv.split(',')) {
    if (b.trim()) set.add(b.trim());
  }
  return [...set];
}
