import type DatabaseType from 'better-sqlite3';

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
  db.prepare(
    `INSERT INTO app_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).run(PR_LOOKUP_KEY, JSON.stringify(lookup));
}

export function readPrLookup(db: DatabaseType.Database): PrLookup | null {
  const row = db.prepare(`SELECT value FROM app_meta WHERE key = ?`).get(PR_LOOKUP_KEY) as { value: string } | undefined;
  if (!row) return null;
  try {
    const v = JSON.parse(row.value) as Partial<PrLookup>;
    return typeof v.at === 'string' && typeof v.token === 'boolean' ? { at: v.at, token: v.token } : null;
  } catch {
    return null;
  }
}
