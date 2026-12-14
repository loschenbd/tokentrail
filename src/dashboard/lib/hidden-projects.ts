import type DatabaseType from 'better-sqlite3';
import { CURRENT_DAYS } from '../../../config/anomaly.js';
import { readSettings } from '../../lib/settings.js';
import { bucketProject } from './project-bucket.js';

// Display-layer filter for settings.hiddenProjects. A pattern hides a
// project when its normalized form appears as a substring of the project's
// normalized name, key, repo slug, feature key, or session project_dir —
// so one entry like "side-project" catches loschenbd/side-project,
// local/side-project-claude-code-setup, the "Side Project" outside bucket, and
// worktrees under ~/Projects/side-project alike.
//
// Deliberately NOT applied to canonicalProjectColors: hiding a project must
// not reshuffle every other project's hue, so hidden projects keep claiming
// their color slot — they just never render.

/** Lowercase and collapse runs of non-alphanumerics to '-', so
 *  "Side Project", "side_project", and "/Projects/side-project/" all compare
 *  equal to the pattern "side-project". */
export function normalizeProjectToken(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/** Normalized hiddenProjects patterns from settings.json. */
export function hiddenProjectPatterns(): string[] {
  return readSettings().hiddenProjects.map(normalizeProjectToken).filter((p) => p.length > 0);
}

/** Anomaly kinds muted in settings.json (mutedAnomalyKinds). */
export function mutedAnomalyKinds(): string[] {
  return readSettings().mutedAnomalyKinds ?? [];
}

export function matchesHiddenPattern(patterns: string[], ...values: Array<string | null | undefined>): boolean {
  if (patterns.length === 0) return false;
  for (const v of values) {
    if (!v) continue;
    const norm = normalizeProjectToken(v);
    if (norm && patterns.some((p) => norm.includes(p))) return true;
  }
  return false;
}

/**
 * Resolve which feature_keys belong to hidden projects. feature_rollups
 * rows only carry (feature_key, feature_name, repo), so the match runs
 * against the bucketed project identity plus the raw columns.
 */
export function hiddenFeatureKeys(db: DatabaseType.Database, patterns: string[]): string[] {
  if (patterns.length === 0) return [];
  const rows = db
    .prepare(`
      SELECT feature_key AS featureKey,
             MAX(feature_name) AS featureName,
             MAX(repo) AS repo
      FROM feature_rollups
      GROUP BY feature_key
    `)
    .all() as Array<{ featureKey: string; featureName: string; repo: string | null }>;
  const hidden: string[] = [];
  for (const r of rows) {
    const { projectKey, projectName } = bucketProject(r);
    if (matchesHiddenPattern(patterns, projectKey, projectName, r.repo, r.featureKey, r.featureName)) {
      hidden.push(r.featureKey);
    }
  }
  return hidden;
}

function sqlQuote(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

/** WHERE fragment keeping only visible feature_rollups rows. Always truthy
 *  so call sites can interpolate it unconditionally inside AND chains. */
export function rollupVisiblePredicate(hiddenKeys: string[], column = 'feature_key'): string {
  if (hiddenKeys.length === 0) return '1=1';
  return `${column} NOT IN (${hiddenKeys.map(sqlQuote).join(', ')})`;
}

/** Visibility filter for the `anomalies` table specifically. Its feature_key
 *  can be NULL (day-level anomalies), so it's COALESCEd to '' — a bare
 *  `feature_key NOT IN (...)` evaluates to NULL for those rows and would
 *  silently drop them. Always truthy for AND-chain interpolation. */
export function anomalyVisiblePredicate(hiddenKeys: string[]): string {
  return rollupVisiblePredicate(hiddenKeys, `COALESCE(feature_key, '')`);
}

/**
 * Canonical WHERE fragment for anomalies SHOWN to the user: not dismissed AND
 * not on a hidden project. Every display surface that lists anomalies — the
 * menubar today API, the Worth a look page, the overview, the project detail
 * page — MUST filter through this so they can't disagree about which anomalies
 * are "active" (this pairing drifted once when the menubar API kept the
 * dismissed clause but dropped the visibility one). The project detail page
 * passes empty hiddenKeys on purpose: it is already scoped to one project's
 * feature_keys, so hidden-project filtering is a no-op there, but it still
 * shares the dismissed semantics. Settled anomalies (resolved_at) are never
 * shown, and snoozed ones only alongside dismissed ones. Pass
 * includeDismissed to keep dismissed and snoozed rows (still
 * visibility-filtered), e.g. Worth a look's "Show dismissed" toggle.
 * `now` decides which snoozes have run out. Always truthy.
 */
export function shownAnomalyPredicate(
  hiddenKeys: string[],
  opts: { includeDismissed?: boolean; now: Date }
): string {
  const live = `resolved_at IS NULL AND ${anomalyVisiblePredicate(hiddenKeys)}`;
  return opts.includeDismissed ? live : `dismissed_at IS NULL AND ${notSnoozed(opts.now)} AND ${live}`;
}

// The predicates take the caller's clock, never SQLite's own ('now'). The
// code around them reads `now` (a snooze shown as running out, a finding's
// state, an alert's freshness), so SQL that read another clock could disagree
// with it, and a test that pins `now` would still age with the real date.
// toISOString() gives only digits, '-', ':', '.', 'T' and 'Z', and is quoted.
function nowSql(now: Date): string {
  return sqlQuote(now.toISOString());
}

function notSnoozed(now: Date): string {
  return `(snoozed_until IS NULL OR snoozed_until <= strftime('%Y-%m-%dT%H:%M:%SZ', ${nowSql(now)}))`;
}

/** Set aside by hand: dismissed, or snoozed past `now`. */
export function setAsideAnomaly(now: Date): string {
  return `(dismissed_at IS NOT NULL OR NOT ${notSnoozed(now)})`;
}

/**
 * The anomalies the menu bar and Today count: shown, medium or high
 * severity, not of a muted kind, and dated within CURRENT_DAYS of `now` or
 * raised or reopened within them. The Worth a look page still lists the rest.
 */
export function currentAnomalyPredicate(hiddenKeys: string[], mutedKinds: string[], now: Date): string {
  const at = nowSql(now);
  const since = `strftime('%Y-%m-%dT%H:%M:%SZ', ${at}, '-${CURRENT_DAYS} days')`;
  const muted = mutedKinds.length > 0 ? ` AND kind NOT IN (${mutedKinds.map(sqlQuote).join(', ')})` : '';
  return `${shownAnomalyPredicate(hiddenKeys, { now })} AND severity IN ('medium', 'high')${muted}
    AND (date >= date(${at}, 'localtime', '-${CURRENT_DAYS - 1} days') OR raised_at >= ${since} OR reopened_at >= ${since})`;
}

/** LIKE-escape for user patterns interpolated into NOT LIKE fragments. */
function likeEscape(s: string): string {
  return s.replace(/([\\%_])/g, '\\$1');
}

/** WHERE fragment keeping rows whose repo column matches no hidden pattern.
 *  Matches the raw slug case-insensitively (patterns are already lowercase
 *  and hyphen-normalized; repo slugs are hyphenated by convention). */
export function repoVisiblePredicate(patterns: string[], column = 'repo'): string {
  if (patterns.length === 0) return '1=1';
  return patterns
    .map((p) => `COALESCE(${column}, '') NOT LIKE ${sqlQuote(`%${likeEscape(p)}%`)} ESCAPE '\\'`)
    .join(' AND ');
}

/**
 * WHERE fragment for usage_events rows: hidden when the inferred feature
 * key is hidden OR the project_dir / repo matches a hidden pattern.
 */
export function eventsVisiblePredicate(
  patterns: string[],
  hiddenKeys: string[],
  alias = ''
): string {
  const col = (name: string): string => (alias ? `${alias}.${name}` : name);
  const parts: string[] = [];
  if (hiddenKeys.length > 0) {
    parts.push(`COALESCE(${col('inferred_feature_key')}, '') NOT IN (${hiddenKeys.map(sqlQuote).join(', ')})`);
  }
  if (patterns.length > 0) {
    parts.push(repoVisiblePredicate(patterns, col('project_dir')));
    parts.push(repoVisiblePredicate(patterns, col('repo')));
  }
  return parts.length > 0 ? `(${parts.join(' AND ')})` : '1=1';
}
