import type DatabaseType from 'better-sqlite3';
import { ANOMALY_KINDS, type Severity } from '../../config/anomaly.js';
import { getDb } from '../db/db.js';
import { hiddenFeatureKeys, mutedAnomalyKinds, shownAnomalyPredicate } from '../dashboard/lib/hidden-projects.js';
import { readSettings, writeSettings } from '../lib/settings.js';
import { anomalyState, fixFor, type AnomalyState } from '../services/anomalies.js';
import {
  envelope,
  openDbFor,
  patternsFor,
  printCsv,
  printJson,
  round4,
  toCsv,
  type OutputFormat,
  printHiddenNote,
} from '../lib/output-format.js';

export function dismissAnomaly(id: number): void {
  const db = getDb();
  const result = db
    .prepare(`UPDATE anomalies SET dismissed_at = datetime('now') WHERE id = ? AND dismissed_at IS NULL`)
    .run(id);
  if (result.changes === 0) {
    console.error(`No active anomaly with id ${id}.`);
    process.exitCode = 1;
    return;
  }
  console.log(`Dismissed anomaly ${id}.`);
}

export function restoreAnomaly(id: number): void {
  const db = getDb();
  const result = db
    .prepare(
      `UPDATE anomalies SET dismissed_at = NULL, snoozed_until = NULL
       WHERE id = ? AND (dismissed_at IS NOT NULL OR snoozed_until IS NOT NULL)`
    )
    .run(id);
  if (result.changes === 0) {
    console.error(`No dismissed or snoozed anomaly with id ${id}.`);
    process.exitCode = 1;
    return;
  }
  console.log(`Restored anomaly ${id}.`);
}

/** A snooze length the CLI and the dashboard accept: whole days, 1 to 365. */
export function validSnoozeDays(days: number): boolean {
  return Number.isInteger(days) && days >= 1 && days <= 365;
}

/**
 * Snooze an active anomaly (not dismissed or settled) until `days` from
 * `now`. Returns when it comes back, or null when no active row has `id`.
 */
export function snoozeRow(db: DatabaseType.Database, id: number, days: number, now: Date): string | null {
  const until = new Date(now.getTime() + days * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const result = db
    .prepare(`UPDATE anomalies SET snoozed_until = ? WHERE id = ? AND dismissed_at IS NULL AND resolved_at IS NULL`)
    .run(until, id);
  return result.changes === 0 ? null : until;
}

/** Hide an active anomaly for `days` days; it comes back on its own after. */
export function snoozeAnomaly(id: number, days = 7, now: Date = new Date()): void {
  if (!validSnoozeDays(days)) {
    console.error('Snooze for 1 to 365 days.');
    process.exitCode = 1;
    return;
  }
  const until = snoozeRow(getDb(), id, days, now);
  if (until === null) {
    console.error(`No active anomaly with id ${id}.`);
    process.exitCode = 1;
    return;
  }
  console.log(`Snoozed anomaly ${id} until ${until.slice(0, 10)}.`);
}

/** Mute or unmute a kind in settings.json. False when the kind is unknown. */
export function setKindMuted(kind: string, mute: boolean): boolean {
  if (!(ANOMALY_KINDS as readonly string[]).includes(kind)) return false;
  const s = readSettings();
  const set = new Set(s.mutedAnomalyKinds ?? []);
  if (mute) set.add(kind);
  else set.delete(kind);
  writeSettings({ ...s, mutedAnomalyKinds: [...set].sort() });
  return true;
}

/** Leave a kind out of the menu bar and Today; Findings still lists it. */
export function muteAnomalyKind(kind: string, mute = true): void {
  if (!setKindMuted(kind, mute)) {
    console.error(`Unknown anomaly kind: ${kind}. Kinds: ${ANOMALY_KINDS.join(', ')}.`);
    process.exitCode = 1;
    return;
  }
  console.log(mute ? `Muted ${kind}: the menu bar and Today leave it out.` : `Unmuted ${kind}.`);
}

/** settings.json's muted kinds; none when it can't be read, like hidden patterns. */
export function mutedKindsSafe(): string[] {
  try {
    return mutedAnomalyKinds();
  } catch {
    return [];
  }
}

export type AnomalyRow = {
  id: number;
  kind: string;
  date: string;
  featureKey: string | null;
  sessionId: string | null;
  amount: number;
  baseline: number;
  multiplier: number;
  reason: string;
  severity: Severity;
  state: AnomalyState;
  // Mechanical waste only: what a mechanical fix would have saved.
  extraUsd: number | null;
  fix: string | null;
  firstSeenAt: string | null;
  lastSeenAt: string | null;
  muted: boolean;
};

type StoredAnomaly = Omit<AnomalyRow, 'severity' | 'state' | 'fix' | 'muted'> & {
  severity: Severity | null;
  evidenceJson: string | null;
  raisedAt: string | null;
  reopenedAt: string | null;
};

/**
 * Active (not dismissed, snoozed or settled) anomalies, newest first;
 * `hidden` drops hidden projects' rows, `muted` marks muted kinds.
 */
export function buildAnomalyList(
  db: DatabaseType.Database,
  hidden: string[] = [],
  opts: { muted?: string[]; now?: Date } = {}
): AnomalyRow[] {
  const now = opts.now ?? new Date();
  const where = shownAnomalyPredicate(hidden.length > 0 ? hiddenFeatureKeys(db, hidden) : [], { now });
  const muted = new Set(opts.muted ?? []);
  const rows = db
    .prepare(`
      SELECT id, kind, date, feature_key AS featureKey, session_id AS sessionId,
             amount, baseline, multiplier, reason, severity, extra_usd AS extraUsd,
             evidence_json AS evidenceJson, first_seen_at AS firstSeenAt, last_seen_at AS lastSeenAt,
             raised_at AS raisedAt, reopened_at AS reopenedAt
      FROM anomalies
      WHERE ${where}
      ORDER BY date DESC, multiplier DESC
    `)
    .all() as StoredAnomaly[];
  return rows.map(({ evidenceJson, raisedAt, reopenedAt, ...r }) => ({
    ...r,
    severity: r.severity ?? 'low',
    state: anomalyState(
      { date: r.date, first_seen_at: r.firstSeenAt, raised_at: raisedAt, reopened_at: reopenedAt, resolved_at: null },
      now
    ),
    fix: fixFor(r.kind, evidenceJson ? (JSON.parse(evidenceJson) as Record<string, unknown>) : null),
    muted: muted.has(r.kind),
  }));
}

export function listAnomalies(format: OutputFormat = 'text'): void {
  const db = openDbFor(format);
  const hidden = patternsFor(format);
  const rows = buildAnomalyList(db, hidden, { muted: mutedKindsSafe() });
  // An infinite multiplier (a feature new this period) has no JSON number.
  const mult = (m: number): number | null => (Number.isFinite(m) ? Math.round(m * 100) / 100 : null);

  if (format === 'json') {
    printJson(
      envelope(
        'anomalies',
        {
          command: 'anomaly list',
          anomalies: rows.map((r) => ({
            ...r,
            amount: round4(r.amount),
            baseline: round4(r.baseline),
            multiplier: mult(r.multiplier),
            extraUsd: r.extraUsd === null ? null : round4(r.extraUsd),
          })),
        },
        { hiddenPatterns: hidden.length }
      )
    );
    return;
  }
  if (format === 'csv') {
    printCsv(
      toCsv(
        '# tokentrail anomaly list · active anomalies · amounts are estimated',
        [
          { header: 'id', value: (r: AnomalyRow) => r.id },
          { header: 'kind', value: (r) => r.kind },
          { header: 'date', value: (r) => r.date },
          { header: 'feature_key', value: (r) => r.featureKey },
          { header: 'session_id', value: (r) => r.sessionId },
          { header: 'amount_usd', value: (r) => round4(r.amount) },
          { header: 'baseline_usd', value: (r) => round4(r.baseline) },
          { header: 'multiplier', value: (r) => mult(r.multiplier) },
          { header: 'severity', value: (r) => r.severity },
          { header: 'state', value: (r) => r.state },
          { header: 'extra_usd', value: (r) => (r.extraUsd === null ? null : round4(r.extraUsd)) },
          { header: 'muted', value: (r) => (r.muted ? 1 : 0) },
          { header: 'first_seen_at', value: (r) => r.firstSeenAt },
          { header: 'reason', value: (r) => r.reason },
          { header: 'fix', value: (r) => r.fix },
        ],
        rows
      )
    );
    return;
  }
  if (rows.length === 0) console.log('No active anomalies.');
  for (const r of rows) {
    const tags = [r.kind, r.severity, r.state === 'ongoing' ? null : r.state, r.muted ? 'muted' : null].filter(Boolean).join(' · ');
    console.log(`#${r.id}  [${tags}]  ${r.date}  ${r.reason}`);
    if (r.fix) console.log(`      ${r.fix}`);
  }
  printHiddenNote(hidden.length);
}
