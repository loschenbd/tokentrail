import type DatabaseType from 'better-sqlite3';

/**
 * One row per counted session id, so the list can't fall short of the
 * header's count. Copilot sessions have usage events but no sessions row;
 * starting from the sessions table dropped them. Their date falls back to
 * their first event.
 */
export function listSessionRows(
  db: DatabaseType.Database,
  sessionIds: readonly string[]
): Array<{ sessionId: string; title: string | null; date: string | null; cost: number; copilot: boolean }> {
  if (sessionIds.length === 0) return [];
  const rows = db
    .prepare(`
      SELECT j.value AS sessionId,
             s.title AS title,
             date(COALESCE(s.first_seen_at, (SELECT MIN(e.timestamp) FROM usage_events e WHERE e.session_id = j.value)), 'localtime') AS date,
             COALESCE((SELECT SUM(e.estimated_cost_usd) FROM usage_events e WHERE e.session_id = j.value), 0) AS cost,
             EXISTS (SELECT 1 FROM usage_events e WHERE e.session_id = j.value AND e.source = 'copilot') AS copilot
      FROM json_each(?) j
      LEFT JOIN sessions s ON s.session_id = j.value
      ORDER BY cost DESC
    `)
    .all(JSON.stringify(sessionIds)) as Array<{ sessionId: string; title: string | null; date: string | null; cost: number; copilot: number }>;
  return rows.map((r) => ({ ...r, copilot: r.copilot === 1 }));
}

/** Which of these sessions are Copilot's (Copilot ingest writes no sessions row). */
export function copilotSessionIds(db: DatabaseType.Database, sessionIds: readonly string[]): Set<string> {
  if (sessionIds.length === 0) return new Set();
  const rows = db
    .prepare(`SELECT DISTINCT session_id AS id FROM usage_events WHERE source = 'copilot' AND session_id IN (SELECT value FROM json_each(?))`)
    .all(JSON.stringify([...new Set(sessionIds)])) as Array<{ id: string }>;
  return new Set(rows.map((r) => r.id));
}
