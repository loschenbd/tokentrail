import type DatabaseType from 'better-sqlite3';
import type { OtherTool } from '../lib/other-tools.js';

/**
 * One row per counted session id, so the list can't fall short of the
 * header's count. Copilot and Codex sessions have usage events but no sessions row;
 * starting from the sessions table dropped them. Their date falls back to
 * their first event.
 */
export function listSessionRows(
  db: DatabaseType.Database,
  sessionIds: readonly string[]
): Array<{ sessionId: string; title: string | null; date: string | null; cost: number; tool: OtherTool | null }> {
  if (sessionIds.length === 0) return [];
  return db
    .prepare(`
      SELECT j.value AS sessionId,
             s.title AS title,
             date(COALESCE(s.first_seen_at, (SELECT MIN(e.timestamp) FROM usage_events e WHERE e.session_id = j.value)), 'localtime') AS date,
             COALESCE((SELECT SUM(e.estimated_cost_usd) FROM usage_events e WHERE e.session_id = j.value), 0) AS cost,
             (SELECT e.source FROM usage_events e WHERE e.session_id = j.value AND e.source IN ('copilot', 'codex') LIMIT 1) AS tool
      FROM json_each(?) j
      LEFT JOIN sessions s ON s.session_id = j.value
      ORDER BY cost DESC
    `)
    .all(JSON.stringify(sessionIds)) as Array<{ sessionId: string; title: string | null; date: string | null; cost: number; tool: OtherTool | null }>;
}

/** Which of these sessions are another tool's, and whose (their ingest writes no sessions row). */
export function otherToolSessions(db: DatabaseType.Database, sessionIds: readonly string[]): Map<string, OtherTool> {
  if (sessionIds.length === 0) return new Map();
  const rows = db
    .prepare(`SELECT DISTINCT session_id AS id, source AS tool FROM usage_events WHERE source IN ('copilot', 'codex') AND session_id IN (SELECT value FROM json_each(?))`)
    .all(JSON.stringify([...new Set(sessionIds)])) as Array<{ id: string; tool: OtherTool }>;
  return new Map(rows.map((r) => [r.id, r.tool]));
}
