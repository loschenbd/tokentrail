import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type DatabaseType from 'better-sqlite3';
import { claudeProjectsDir, SUBAGENT_MAX_DEPTH } from './jsonl-reader.js';

// The transcripts a live session can be writing to, found without statting
// every transcript on disk. A full scan stats all of them (about 2,500 on a
// busy machine, ~70 ms of CPU); this finds the few that can have changed:
//
//  - files read within the lookback (a session that ran today can resume);
//  - new files in project folders whose own mtime moved within the lookback
//    (creating a transcript touches its folder; appending doesn't);
//  - every subagent transcript under a session found above, since agents of
//    a live session start new files in its subagents/ folder.
//
// Anything else (a session resumed after a day's quiet, a file the folder
// rule can't see) waits for the next full scan, which the daemon still runs
// every few minutes. JSONL stays read-only: this only lists and stats.

/** How far back a transcript counts as possibly live. */
export const ACTIVE_LOOKBACK_MS = 24 * 3_600_000;

export function activeTranscripts(
  db: DatabaseType.Database,
  opts: { root?: string; now?: number; lookbackMs?: number } = {}
): string[] {
  const root = opts.root ?? claudeProjectsDir();
  const since = (opts.now ?? Date.now()) - (opts.lookbackMs ?? ACTIVE_LOOKBACK_MS);
  if (!existsSync(root)) return [];

  const out = new Set<string>();
  const recent = db
    .prepare(`SELECT path FROM ingest_file_state WHERE mtime_ms >= ? AND path LIKE ? ESCAPE '\\'`)
    .all(since, `${likeEscape(root)}%`) as Array<{ path: string }>;
  for (const r of recent) out.add(r.path);

  const isKnown = db.prepare(`SELECT 1 FROM ingest_file_state WHERE path = ?`);
  for (const project of readdir(root)) {
    const dir = join(root, project);
    const st = stat(dir);
    if (!st?.isDirectory() || st.mtimeMs < since) continue;
    for (const entry of readdir(dir)) {
      if (!entry.endsWith('.jsonl')) continue;
      const p = join(dir, entry);
      if (!out.has(p) && !isKnown.get(p)) out.add(p);
    }
  }

  // Subagents of every main transcript found so far.
  for (const p of [...out]) {
    if (!p.endsWith('.jsonl') || p.includes('/subagents/')) continue;
    collect(join(p.slice(0, -'.jsonl'.length), 'subagents'), SUBAGENT_MAX_DEPTH, out);
  }
  return [...out];
}

function collect(dir: string, depth: number, out: Set<string>): void {
  for (const entry of readdir(dir)) {
    const p = join(dir, entry);
    if (entry.endsWith('.jsonl')) out.add(p);
    else if (depth > 1 && stat(p)?.isDirectory()) collect(p, depth - 1, out);
  }
}

function readdir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function stat(p: string) {
  try {
    return statSync(p);
  } catch {
    return null;
  }
}

function likeEscape(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}
