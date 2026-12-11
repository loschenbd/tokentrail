import { createReadStream, existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { claudeProjectsDir } from './jsonl-reader.js';

// The transcript lines behind a priced call, found at view time by the call's
// message id, so the ledger needs no line numbers. Read-only (rule 9).
//
// Claude Code deletes transcripts after `cleanupPeriodDays` (30 by default),
// so a call can outlive its file: callers show "transcript gone" for those
// rather than an error.

export const TRANSCRIPT_GONE_REASON =
  "Claude Code deletes transcripts after cleanupPeriodDays (30 days unless you changed it). The call's tokens and cost stay in the ledger.";

export type TranscriptRef = {
  sessionId: string;
  agentId: string | null;
  workflowId: string | null;
  // The session's folder, to guess its project directory before scanning.
  projectDir?: string | null;
};

/** Finds transcript files, caching per instance: make one per page view. */
export class TranscriptLocator {
  private projects: string[] | null = null;
  private readonly cache = new Map<string, string | null>();

  constructor(private readonly root: string = claudeProjectsDir()) {}

  file(ref: TranscriptRef): string | null {
    const key = `${ref.sessionId}\u0000${ref.agentId ?? ''}\u0000${ref.workflowId ?? ''}`;
    if (this.cache.has(key)) return this.cache.get(key)!;
    const found = this.find(ref);
    this.cache.set(key, found);
    return found;
  }

  private find(ref: TranscriptRef): string | null {
    if (!isSafeId(ref.sessionId) || (ref.agentId && !isSafeId(ref.agentId)) || (ref.workflowId && !isSafeId(ref.workflowId))) {
      return null;
    }
    const rel = ref.agentId
      ? ref.workflowId
        ? join(ref.sessionId, 'subagents', 'workflows', ref.workflowId, `agent-${ref.agentId}.jsonl`)
        : join(ref.sessionId, 'subagents', `agent-${ref.agentId}.jsonl`)
      : `${ref.sessionId}.jsonl`;
    // Claude Code names a project folder after its path, punctuation as dashes.
    const guess = ref.projectDir ? ref.projectDir.replace(/[^a-zA-Z0-9]/g, '-') : null;
    if (guess && isFile(join(this.root, guess, rel))) return join(this.root, guess, rel);
    for (const project of this.projectDirs()) {
      const p = join(this.root, project, rel);
      if (isFile(p)) return p;
    }
    return null;
  }

  private projectDirs(): string[] {
    if (this.projects) return this.projects;
    try {
      this.projects = existsSync(this.root) ? readdirSync(this.root) : [];
    } catch {
      this.projects = [];
    }
    return this.projects;
  }
}

export type TranscriptLine = { line: number; record: Record<string, unknown> };

/** The lines of `file` that carry this call (one per content block). */
export async function findCallLines(file: string, eventId: string): Promise<TranscriptLine[]> {
  const out: TranscriptLine[] = [];
  const rl = createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  let n = 0;
  for await (const text of rl) {
    n++;
    if (!text.includes(eventId)) continue;
    try {
      const rec = JSON.parse(text) as Record<string, unknown>;
      const msg = rec.message as Record<string, unknown> | undefined;
      if (rec.type === 'assistant' && (msg?.id === eventId || rec.uuid === eventId)) out.push({ line: n, record: rec });
    } catch {
      // A torn last line while Claude Code is writing: skip it.
    }
  }
  return out;
}

// Ids come from the ledger, but the route takes them from a URL: keep them
// to plain names so none can walk out of the transcripts folder.
function isSafeId(id: string): boolean {
  return /^[A-Za-z0-9_-]{1,128}$/.test(id);
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}
