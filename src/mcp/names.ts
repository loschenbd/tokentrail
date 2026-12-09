import { createHmac, randomBytes } from 'node:crypto';
import type DatabaseType from 'better-sqlite3';

// MCP output goes to a model vendor. By default project, feature and branch
// names leave as stable pseudonyms ("project-3f2a9c"): an HMAC of the real
// identity under a random per-ledger salt, so the same project reads the
// same in every call and across restarts, but can't be reversed by hashing
// guessed names. `names: true` on a tool call shows the real names.

const SALT_KEY = 'mcp_pseudonym_salt';
const HASH_CHARS = 6;

/** The ledger's pseudonym salt, created once. Falls back to a per-process salt if the DB can't store it. */
export function pseudonymSalt(db: DatabaseType.Database): string {
  const read = (): string | null =>
    (db.prepare(`SELECT value FROM app_meta WHERE key = ?`).get(SALT_KEY) as { value: string } | undefined)?.value ?? null;
  try {
    const existing = read();
    if (existing) return existing;
    db.prepare(`INSERT OR IGNORE INTO app_meta (key, value) VALUES (?, ?)`).run(SALT_KEY, randomBytes(16).toString('hex'));
    return read() ?? processSalt;
  } catch {
    return processSalt;
  }
}

const processSalt = randomBytes(16).toString('hex');

export class Namer {
  constructor(
    private readonly salt: string,
    readonly reveal: boolean
  ) {}

  private hash(kind: string, identity: string): string {
    return createHmac('sha256', this.salt).update(`${kind}\u0000${identity}`).digest('hex').slice(0, HASH_CHARS);
  }

  /** A project by its bucket key (repo:owner/name, local:name, feature:key). */
  project(key: string, realName: string): string {
    return this.reveal ? realName : `project-${this.hash('project', key)}`;
  }

  /** The id a model can pass back to feature tools, and the name to show. */
  feature(key: string, realName: string): { id: string; name: string } {
    if (this.reveal) return { id: key, name: realName };
    const p = `feature-${this.hash('feature', key)}`;
    return { id: p, name: p };
  }

  /** Does `ref` (a real key or a pseudonym) name this feature? */
  matchesFeature(key: string, ref: string): boolean {
    return ref === key || ref === `feature-${this.hash('feature', key)}`;
  }

  branch(name: string): string {
    return this.reveal ? name : `branch-${this.hash('branch', name)}`;
  }
}
