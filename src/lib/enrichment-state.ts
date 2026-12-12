import type DatabaseType from 'better-sqlite3';
import type { LookupFailure } from './lookup-failure.js';

// When GitHub was last asked about PRs, and whether it could be. The PR
// backfill runs in a short-lived child of the daemon (or by hand), so the
// dashboard can't see its environment: the run writes what it had here, and
// the pages use it to tell "0 PRs" (looked, none merged) from "PRs not
// fetched" (never looked, no token, or newer commits not checked yet).

const PR_LOOKUP_KEY = 'pr_lookup';

export type PrLookup = {
  /** ISO time the run finished. */
  at: string;
  /** False when the run had no GITHUB_TOKEN and looked nothing up. */
  token: boolean;
};

export function recordPrLookup(db: DatabaseType.Database, lookup: PrLookup): void {
  writeMeta(db, PR_LOOKUP_KEY, lookup);
}

export function readPrLookup(db: DatabaseType.Database): PrLookup | null {
  const v = readMeta(db, PR_LOOKUP_KEY);
  return v && typeof v.at === 'string' && typeof v.token === 'boolean' ? { at: v.at, token: v.token } : null;
}

// What went wrong, for trail health. The PR lookup above is written only
// when a run checked everything, so a failed run never reads as a fresh
// lookup; its failure goes here instead, with when a token was last seen,
// so a token that goes missing shows rather than reading as GitHub being off.

const GITHUB_HEALTH_KEY = 'github_health';
const NOTION_SYNC_KEY = 'notion_sync';

export type GithubHealth = {
  /** The last run's failed calls; null when it had none. */
  failure: LookupFailure | null;
  /** When a run last had GITHUB_TOKEN; null if none ever has. */
  tokenSeenAt: string | null;
};

export type NotionSync = {
  /** ISO time the sync ended. */
  at: string;
  /** Pages written. */
  pushed: number;
  /** Failed calls; null when none failed. */
  failure: LookupFailure | null;
};

export function recordGithubHealth(db: DatabaseType.Database, h: GithubHealth): void {
  writeMeta(db, GITHUB_HEALTH_KEY, h);
}

export function readGithubHealth(db: DatabaseType.Database): GithubHealth | null {
  const v = readMeta(db, GITHUB_HEALTH_KEY);
  if (!v || !('failure' in v) || !('tokenSeenAt' in v)) return null;
  const tokenSeenAt = typeof v.tokenSeenAt === 'string' ? v.tokenSeenAt : null;
  return { failure: asFailure(v.failure), tokenSeenAt };
}

export function recordNotionSync(db: DatabaseType.Database, s: NotionSync): void {
  writeMeta(db, NOTION_SYNC_KEY, s);
}

export function readNotionSync(db: DatabaseType.Database): NotionSync | null {
  const v = readMeta(db, NOTION_SYNC_KEY);
  if (!v || typeof v.at !== 'string' || typeof v.pushed !== 'number') return null;
  return { at: v.at, pushed: v.pushed, failure: asFailure(v.failure) };
}

const KINDS: ReadonlySet<string> = new Set(['auth', 'access', 'rate-limit', 'network', 'server', 'other']);

function asFailure(v: unknown): LookupFailure | null {
  const f = v as Partial<LookupFailure> | null;
  if (!f || typeof f !== 'object' || typeof f.at !== 'string' || !KINDS.has(f.kind as string)) return null;
  return {
    at: f.at,
    kind: f.kind as LookupFailure['kind'],
    status: typeof f.status === 'number' ? f.status : null,
    message: typeof f.message === 'string' ? f.message : '',
    calls: typeof f.calls === 'number' ? f.calls : 1,
    stopped: f.stopped === true,
  };
}

function writeMeta(db: DatabaseType.Database, key: string, value: unknown): void {
  db.prepare(
    `INSERT INTO app_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).run(key, JSON.stringify(value));
}

function readMeta(db: DatabaseType.Database, key: string): Record<string, unknown> | null {
  const row = db.prepare(`SELECT value FROM app_meta WHERE key = ?`).get(key) as { value: string } | undefined;
  if (!row) return null;
  try {
    const v = JSON.parse(row.value) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
