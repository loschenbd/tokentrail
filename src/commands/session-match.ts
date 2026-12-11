import type DatabaseType from 'better-sqlite3';
import type { OutputFormat } from '../lib/output-format.js';

// Session-prefix lookup shared by `tokentrail commits <prefix>` and `prs <prefix>`.

export type SessionMatch =
  | { ok: true; session: { sessionId: string; title: string | null } }
  | { ok: false; error: string; candidates: Array<{ sessionId: string; title: string | null }> };

/** Resolve a session id prefix (4+ chars) to exactly one session. */
export function matchSession(db: DatabaseType.Database, sessionPrefix: string): SessionMatch {
  if (sessionPrefix.length < 4) {
    return { ok: false, error: 'Session prefix must be at least 4 characters.', candidates: [] };
  }
  const matches = (db
    .prepare(`SELECT session_id, title FROM sessions WHERE session_id LIKE @p LIMIT 5`)
    .all({ p: `${sessionPrefix}%` }) as Array<{ session_id: string; title: string | null }>)
    .map((m) => ({ sessionId: m.session_id, title: m.title }));
  if (matches.length === 0) {
    return { ok: false, error: `No session matches prefix "${sessionPrefix}".`, candidates: [] };
  }
  if (matches.length > 1) {
    return { ok: false, error: `Prefix "${sessionPrefix}" matches ${matches.length} sessions:`, candidates: matches };
  }
  return { ok: true, session: matches[0]! };
}

export function reportSessionMatchError(m: Extract<SessionMatch, { ok: false }>, format: OutputFormat): void {
  console.error(m.error);
  for (const c of m.candidates) {
    console.error(`  ${c.sessionId.slice(0, 8)}  ${c.title ?? '(no title)'}`);
  }
  // Text mode has always returned quietly here; structured callers need a signal.
  if (format !== 'text') process.exitCode = 1;
}
