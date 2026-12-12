import type DatabaseType from 'better-sqlite3';

// A session's turns: each prompt typed in its main thread and every call
// after it, up to the next prompt, its subagents' calls included. Prompts
// come from session_turns (ingest scan v9); calls are matched to them by
// time here, so no event row records its turn.
//
// Turns are numbered in order among the prompts that led to at least one
// call: a /model or a bare /clear makes no call and gets no number. Calls
// before the first prompt on record (a session read before scan v9 has
// none) belong to turn 0.

export type SessionPrompt = { promptId: string; at: string; atMs: number; prompt: string | null };

export function loadPrompts(db: DatabaseType.Database, sessionId: string): SessionPrompt[] {
  const rows = db
    .prepare(`SELECT prompt_id AS promptId, at, prompt FROM session_turns WHERE session_id = ? ORDER BY at, prompt_id`)
    .all(sessionId) as Array<{ promptId: string; at: string; prompt: string | null }>;
  return rows
    .map((r) => ({ ...r, atMs: Date.parse(r.at) }))
    .filter((r) => Number.isFinite(r.atMs))
    .sort((a, b) => a.atMs - b.atMs || a.promptId.localeCompare(b.promptId));
}

export type TurnSpan = {
  /** 1 and up; 0 for the calls before the first prompt on record. */
  n: number;
  prompt: SessionPrompt | null;
};

export type TurnIndex = {
  /** Every turn that has calls, in order. */
  spans: TurnSpan[];
  /** For each call, by its position in the list given: its turn's n. */
  turnOfCall: number[];
};

/** The last prompt at or before `ms`, or -1 when there's none. */
function promptAt(prompts: readonly SessionPrompt[], ms: number): number {
  let lo = 0;
  let hi = prompts.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (prompts[mid]!.atMs <= ms) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}

/** Match calls (any order) to the prompts before them and number the turns. */
export function indexTurns(prompts: readonly SessionPrompt[], callMs: readonly number[]): TurnIndex {
  const promptOfCall = callMs.map((ms) => promptAt(prompts, ms));
  const used = new Set(promptOfCall);
  const nOfPrompt = new Map<number, number>();
  const spans: TurnSpan[] = [];
  if (used.has(-1)) {
    nOfPrompt.set(-1, 0);
    spans.push({ n: 0, prompt: null });
  }
  let n = 0;
  prompts.forEach((p, i) => {
    if (!used.has(i)) return;
    nOfPrompt.set(i, ++n);
    spans.push({ n, prompt: p });
  });
  return { spans, turnOfCall: promptOfCall.map((i) => nOfPrompt.get(i)!) };
}
