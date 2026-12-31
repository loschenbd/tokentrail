import type DatabaseType from 'better-sqlite3';
import { isFeatureBranch, type PriceBasis } from '../../lib/attribution.js';
import { getConfig } from '../../lib/config.js';
import type { OtherTool } from '../lib/other-tools.js';
import { loadRateBook } from '../../db/model-rates.js';
import type { CostedRow } from '../../db/reprice.js';
import type { RebuildCause } from '../../services/context-costs.js';
import { bucketProject } from '../lib/project-bucket.js';
import { eventsVisiblePredicate, hiddenFeatureKeys } from '../lib/hidden-projects.js';
import type { SessionReceiptVM } from './receipt.js';
import { rebuildJudge, sessionCallTimes } from './session-trail.js';
import { indexTurns, loadPrompts } from './session-turns.js';
import { addToKinds, emptyKinds, kindRows, TOKEN_KINDS, type KindRow, type TokenKind } from './token-kinds.js';
import { buildRailFindings, type RailFindings } from './today-rail.js';

// The session page: what the session was (its title, first prompt and
// where it ran), what it led to (branch, commits, PR), its figures, its
// turns, where its cost went by kind of token, what it counted toward, and
// the findings that name it. The receipt (data/receipt.ts) still carries
// the calls and how each was attributed; this reads it, never re-derives it.

/** A gap between calls past the 5-minute cache: the page calls it a pause. */
export const PAUSE_MS = 5 * 60_000;
/** A session's rank is said only this high up… */
export const RANK_SHOWN = 5;
/** …and only among at least this many sessions. */
export const RANK_MIN_SESSIONS = 5;
const WEEK_MS = 7 * 86_400_000;

export type SessionHead = {
  /** The title Claude Code gave the session; null when it gave none. */
  aiTitle: string | null;
  /** The first prompt, as much as is kept. */
  prompt: string | null;
  firstAt: string;
  lastAt: string;
  projectKey: string | null;
  projectName: string | null;
  featureKey: string | null;
  featureName: string | null;
};

export type SessionRank = { place: number; of: number; when: 'this week' | 'that week' };

export type SessionFigures = {
  usd: number;
  calls: number;
  rank: SessionRank | null;
  activeMs: number;
  spanMs: number;
  /** Gaps between calls longer than PAUSE_MS. */
  pauses: number;
  /** Null when no prompts are on record. */
  turns: number | null;
  /** Subagent runs, a Workflow counting once. */
  agentRuns: number;
  /** Cache reads over all input tokens; null with no input. */
  cacheHit: number | null;
  /** Calls that wrote most of their prompt to the cache again, past the first. */
  rebuilds: number;
  /** Of those, the ones after a pause that let the cache lapse… */
  lapsed: number;
  /** …and what their cache writes cost. */
  lapsedUsd: number;
};

export type TurnAgent = { label: string; brief: string | null; calls: number; usd: number };

export type SessionTurn = {
  /** 1 and up; 0 for calls before the first prompt on record. */
  n: number;
  at: string | null;
  prompt: string | null;
  calls: number;
  usd: number;
  /** Input of every kind (fresh, cache read, cache write) → output. */
  tokensIn: number;
  tokensOut: number;
  cacheHit: number | null;
  /** The turn's cost by kind of token, where the rate card splits it… */
  kinds: Record<TokenKind, number>;
  /** …and the cost of its calls the rate card doesn't split. */
  unsplitUsd: number;
  /** Rebuilds in the turn, and the gap before the first one that followed a pause. */
  rebuilds: number;
  lapsedGapMs: number | null;
  agents: TurnAgent[];
  /** When it began (its prompt, else its first call) and its last call, ms. */
  startMs: number;
  endMs: number;
  /** The idle time before it, when past the 5-minute cache. */
  idleMs: number | null;
  /** The running total once it ended. */
  afterUsd: number;
  /** The cache written again in it: why (the first time), and the writes' tokens and cost. */
  rebuild: { cause: RebuildCause; gapMs: number | null; tokens: number; usd: number } | null;
  /** Commits made while it ran. */
  commits: number;
};

/** Subagent or Workflow runs of one kind over the same turns (positions in `turns`). */
export type TurnRun = { from: number; to: number; kind: string; count: number; calls: number; usd: number };

/** A PR merged during the session, or after it: at the turn it followed (a position in `turns`). */
export type TurnMerge = { turn: number; number: number; title: string | null; at: string };

export type SessionTrack = {
  /** The feature branch most of the cost ran on. */
  branch: string | null;
  /** With no feature branch, the main line it ran on. */
  mainline: string | null;
  commits: number;
  prs: Array<{ repo: string; number: number; title: string | null; state: 'open' | 'merged' | 'closed'; url: string | null }>;
  /** Git history shows the branch merged (with or without a PR). */
  mergedInGit: boolean;
};

export type CountedToward = {
  featureKey: string;
  featureName: string;
  inferred: boolean;
  how: string;
  calls: number;
  totalCalls: number;
  usd: number;
  basis: PriceBasis;
  /** Other features some of the calls counted toward, costliest first. */
  others: Array<{ featureKey: string; featureName: string; calls: number; usd: number }>;
};

export type SessionPageVM = {
  sessionId: string;
  tool: OtherTool | null;
  head: SessionHead;
  figures: SessionFigures;
  track: SessionTrack | null;
  /** Null when the session's prompts aren't on record. */
  turns: SessionTurn[] | null;
  /** With turns on record: the runs across them, and the merges they led to. */
  runs: TurnRun[];
  merges: TurnMerge[];
  kinds: { rows: KindRow[]; unsplitUsd: number; totalUsd: number };
  counted: CountedToward | null;
  findings: RailFindings;
};

type Row = CostedRow & {
  id: string;
  usd: number;
  repo: string | null;
  branch: string | null;
  agent_id: string | null;
  agent_type: string | null;
  workflow_id: string | null;
};

const round2 = (n: number) => Math.round(n * 100) / 100;

export function buildSessionPage(
  db: DatabaseType.Database,
  whole: SessionReceiptVM,
  opts: { now?: Date; hidden?: string[]; muted?: string[] } = {}
): SessionPageVM | null {
  // Both reads see one snapshot, so the walk meets the calls the times came from.
  return db.transaction(() => sessionPage(db, whole, opts))();
}

function sessionPage(
  db: DatabaseType.Database,
  whole: SessionReceiptVM,
  opts: { now?: Date; hidden?: string[]; muted?: string[] }
): SessionPageVM | null {
  const id = whole.sessionId;
  // The call times first: the turns are cut from them. Then the calls, walked
  // one at a time: a long session is tens of thousands of them, and every
  // figure here is a fold. An open walk stops the connection writing, so it
  // opens in the loop below, which closes it.
  const callMs = sessionCallTimes(db, id);
  if (callMs.length === 0) return null;
  const session = db.prepare(`SELECT title, ai_title AS aiTitle FROM sessions WHERE session_id = ?`).get(id) as
    | { title: string | null; aiTitle: string | null }
    | undefined;
  const book = loadRateBook(db);
  const prompts = loadPrompts(db, id);
  const turning = prompts.length > 0 ? turnBuilder(db, id, prompts, callMs) : null;

  const kinds = emptyKinds();
  const judge = rebuildJudge();
  let calls = 0;
  let firstAt = '';
  let lastAt = '';
  let rebuilds = 0;
  let lapsed = 0;
  let lapsedUsd = 0;
  let usd = 0;
  let input = 0;
  let reads = 0;
  const agentRuns = new Set<string>();
  const byRepo = new Map<string, number>();
  const byBranch = new Map<string, { repo: string; branch: string; usd: number }>();
  const walk = db.prepare(
    `SELECT id, timestamp, model, input_tokens, output_tokens, cache_write_tokens, cache_write_1h_tokens, cache_read_tokens,
            speed, inference_geo, web_search_requests, refusal_category, iterations_json, estimated_cost_usd AS usd,
            repo, branch, agent_id, agent_type, workflow_id, source
       FROM usage_events WHERE session_id = ? ORDER BY timestamp, id`
  );
  for (const r of walk.iterate(id) as IterableIterator<Row>) {
    const i = calls++;
    if (i === 0) firstAt = r.timestamp;
    lastAt = r.timestamp;
    // Where the cost went, call by call.
    const split = addToKinds(kinds, r, r.usd, book);
    // Rebuilds past each thread's first call; the lapsed ones followed a pause.
    // The judge knows Claude's cache, not the one Codex uses.
    const judged = r.source === 'codex' ? null : judge(r);
    const rebuilt = judged && judged.cause !== 'first' ? judged : null;
    const lapsedGap = rebuilt && (rebuilt.cause === 'idle_short' || rebuilt.cause === 'idle_long') ? rebuilt.gapMs : undefined;
    if (rebuilt) rebuilds++;
    if (lapsedGap !== undefined) {
      lapsed++;
      lapsedUsd += split?.cacheWrite ?? 0;
    }
    // Turns, and the runs across them.
    turning?.add(r, i, split, rebuilt, lapsedGap);
    usd += r.usd;
    input += r.input_tokens + r.cache_read_tokens + r.cache_write_tokens;
    reads += r.cache_read_tokens;
    if (r.agent_id) agentRuns.add(r.workflow_id ?? r.agent_id);
    // Where it ran: the repo the most cost ran in names the project, and the
    // branch the most ran on is its track.
    if (r.repo) byRepo.set(r.repo, (byRepo.get(r.repo) ?? 0) + r.usd);
    const branch = (r.branch ?? '').replace(/^origin\//, '');
    if (r.repo && branch && branch !== 'HEAD') {
      const key = `${r.repo}\u0000${branch}`;
      const b = byBranch.get(key) ?? { repo: r.repo, branch, usd: 0 };
      b.usd += r.usd;
      byBranch.set(key, b);
    }
  }

  // The commits and merges the turns led to.
  const built = turning?.finish() ?? null;
  const turns = built?.turns ?? null;
  const merges = turns ? placeEvents(db, id, turns) : [];

  // Figures.
  const times = [...callMs, ...prompts.map((p) => p.atMs)].sort((a, b) => a - b);
  let activeMs = 0;
  let pauses = 0;
  for (let i = 1; i < times.length; i++) {
    const d = times[i]! - times[i - 1]!;
    if (d > PAUSE_MS) pauses++;
    else activeMs += d;
  }
  const figures: SessionFigures = {
    usd: round2(usd),
    calls,
    rank: rankOf(db, id, usd, callMs[0]!, callMs[callMs.length - 1]!, opts),
    activeMs,
    spanMs: times[times.length - 1]! - times[0]!,
    pauses,
    turns: turns ? turns.filter((t) => t.n > 0).length : null,
    agentRuns: agentRuns.size,
    cacheHit: input > 0 ? reads / input : null,
    rebuilds,
    lapsed,
    lapsedUsd: round2(lapsedUsd),
  };

  const topRepo = [...byRepo].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  const counted = countedToward(whole);
  const project = counted ? bucketProject({ featureKey: counted.featureKey, featureName: counted.featureName, repo: topRepo }) : null;
  const first = turns?.find((t) => t.n > 0 && t.prompt);

  return {
    sessionId: id,
    tool: whole.tool,
    head: {
      aiTitle: session?.aiTitle ?? null,
      prompt: first?.prompt ?? session?.title ?? null,
      firstAt,
      lastAt,
      projectKey: project?.projectKey ?? null,
      projectName: project?.projectName ?? null,
      featureKey: counted?.featureKey ?? null,
      featureName: counted?.featureName ?? null,
    },
    figures,
    track: trackOf(db, id, byBranch),
    turns,
    runs: built?.runs ?? [],
    merges,
    kinds: { rows: kindRows(kinds), unsplitUsd: round2(kinds.unsplitUsd), totalUsd: round2(usd) },
    counted,
    findings: buildRailFindings(db, { hidden: opts.hidden, now: opts.now, muted: opts.muted, sessionId: id }),
  };
}

/**
 * The turns, built one call at a time: `add` each call in time order with its
 * cost split and whether it rebuilt (and lapsed), then `finish`. The prompts
 * and agent briefs are read here, before the walk opens.
 */
function turnBuilder(
  db: DatabaseType.Database,
  sessionId: string,
  prompts: ReturnType<typeof loadPrompts>,
  callMs: readonly number[]
): {
  add(r: Row, i: number, split: Record<TokenKind, number> | null, rebuilt: { cause: string; gapMs: number | null } | null, lapsedGap: number | null | undefined): void;
  finish(): { turns: SessionTurn[]; runs: TurnRun[] };
} {
  const { spans, turnOfCall } = indexTurns(prompts, callMs);
  type Building = SessionTurn & { runs: Map<string, TurnAgent>; read: number; pos: number };
  const byN = new Map<number, Building>();
  spans.forEach((s, pos) => {
    byN.set(s.n, {
      n: s.n, at: s.prompt?.at ?? null, prompt: s.prompt?.prompt ?? null,
      calls: 0, usd: 0, tokensIn: 0, tokensOut: 0, cacheHit: null,
      kinds: { cacheRead: 0, cacheWrite: 0, output: 0, input: 0, webSearch: 0 }, unsplitUsd: 0,
      rebuilds: 0, lapsedGapMs: null, agents: [],
      startMs: s.prompt?.atMs ?? Infinity, endMs: -Infinity, idleMs: null, afterUsd: 0, rebuild: null, commits: 0,
      runs: new Map(), read: 0, pos,
    });
  });
  // Runs across turns: one subagent, or one Workflow, from its first turn to its last.
  const across = new Map<string, { from: number; to: number; kind: string; calls: number; usd: number }>();
  const briefs = new Map(
    (db.prepare(`SELECT agent_id AS id, COALESCE(description, skill) AS brief FROM agents WHERE session_id = ?`).all(sessionId) as Array<{ id: string; brief: string | null }>)
      .map((a) => [a.id, a.brief])
  );
  const add = (
    r: Row,
    i: number,
    split: Record<TokenKind, number> | null,
    rebuilt: { cause: string; gapMs: number | null } | null,
    lapsedGap: number | null | undefined
  ): void => {
    const t = byN.get(turnOfCall[i]!);
    if (!t) return;
    t.calls++;
    t.usd += r.usd;
    t.tokensIn += r.input_tokens + r.cache_read_tokens + r.cache_write_tokens;
    t.tokensOut += r.output_tokens;
    t.read += r.cache_read_tokens;
    t.startMs = Math.min(t.startMs, callMs[i]!);
    t.endMs = Math.max(t.endMs, callMs[i]!);
    if (split) for (const k of TOKEN_KINDS) t.kinds[k] += split[k];
    else t.unsplitUsd += r.usd;
    if (rebuilt) {
      t.rebuilds++;
      t.rebuild ??= { cause: rebuilt.cause as RebuildCause, gapMs: rebuilt.gapMs, tokens: 0, usd: 0 };
      t.rebuild.tokens += r.cache_write_tokens;
      t.rebuild.usd += split?.cacheWrite ?? 0;
    }
    if (lapsedGap !== undefined && t.lapsedGapMs === null) t.lapsedGapMs = lapsedGap ?? null;
    if (r.agent_id) {
      const key = r.workflow_id ? `wf:${r.workflow_id}` : `ag:${r.agent_id}`;
      let run = t.runs.get(key);
      if (!run) {
        run = r.workflow_id
          ? { label: 'Workflow', brief: null, calls: 0, usd: 0 }
          : { label: `${r.agent_type ?? 'general'} subagent`, brief: briefs.get(r.agent_id) ?? null, calls: 0, usd: 0 };
        t.runs.set(key, run);
      }
      run.calls++;
      run.usd += r.usd;
      const span = across.get(key) ?? { from: t.pos, to: t.pos, kind: r.workflow_id ? 'Workflow' : (r.agent_type ?? 'general'), calls: 0, usd: 0 };
      span.from = Math.min(span.from, t.pos);
      span.to = Math.max(span.to, t.pos);
      span.calls++;
      span.usd += r.usd;
      across.set(key, span);
    }
  };
  return { add, finish: () => finishTurns(byN, across) };
}

function finishTurns(
  byN: Map<number, SessionTurn & { runs: Map<string, TurnAgent>; read: number; pos: number }>,
  across: Map<string, { from: number; to: number; kind: string; calls: number; usd: number }>
): { turns: SessionTurn[]; runs: TurnRun[] } {
  // In time order: the running total, and the idle time before each turn.
  let total = 0;
  let prevEnd: number | null = null;
  const turns = [...byN.values()].map(({ runs, read, pos: _pos, ...t }): SessionTurn => {
    total += t.usd;
    const idle = prevEnd !== null ? t.startMs - prevEnd : 0;
    prevEnd = t.endMs;
    return {
      ...t,
      usd: round2(t.usd),
      cacheHit: t.tokensIn > 0 ? read / t.tokensIn : null,
      kinds: Object.fromEntries(TOKEN_KINDS.map((k) => [k, round2(t.kinds[k])])) as Record<TokenKind, number>,
      unsplitUsd: round2(t.unsplitUsd),
      agents: [...runs.values()].map((a) => ({ ...a, usd: round2(a.usd) })).sort((a, b) => b.usd - a.usd),
      idleMs: idle > PAUSE_MS ? idle : null,
      afterUsd: round2(total),
      rebuild: t.rebuild ? { ...t.rebuild, usd: round2(t.rebuild.usd) } : null,
    };
  });

  // Runs of one kind over the same turns read as one: "Explore ×3".
  const grouped = new Map<string, TurnRun>();
  for (const s of across.values()) {
    const key = `${s.from}\u0000${s.to}\u0000${s.kind}`;
    const g = grouped.get(key) ?? { from: s.from, to: s.to, kind: s.kind, count: 0, calls: 0, usd: 0 };
    g.count++;
    g.calls += s.calls;
    g.usd += s.usd;
    grouped.set(key, g);
  }
  const runs = [...grouped.values()]
    .map((g) => ({ ...g, usd: round2(g.usd) }))
    .sort((a, b) => a.from - b.from || a.to - b.to || b.usd - a.usd);
  return { turns, runs };
}

/**
 * Each commit counts toward the turn it was made in; each merge is placed at
 * the turn it followed. Either is at the latest turn begun at or before it,
 * and one before the first turn is at the first.
 */
function placeEvents(db: DatabaseType.Database, id: string, turns: SessionTurn[]): TurnMerge[] {
  const at = (iso: string): number => {
    const ms = Date.parse(iso);
    let pos = 0;
    for (let i = 0; i < turns.length; i++) if (turns[i]!.startMs <= ms) pos = i;
    return pos;
  };
  const commits = db
    .prepare(`SELECT authored_at AS at FROM session_commits WHERE session_id = ? AND authored_at IS NOT NULL`)
    .all(id) as Array<{ at: string }>;
  for (const c of commits) if (Number.isFinite(Date.parse(c.at))) turns[at(c.at)]!.commits++;
  const prs = db
    .prepare(`SELECT pr_number AS number, pr_title AS title, merged_at AS at FROM session_prs WHERE session_id = ? AND merged_at IS NOT NULL ORDER BY merged_at, pr_number`)
    .all(id) as Array<{ number: number; title: string | null; at: string }>;
  return prs.filter((p) => Number.isFinite(Date.parse(p.at))).map((p) => ({ turn: at(p.at), number: p.number, title: p.title, at: p.at }));
}

/**
 * Where the session stands among the sessions of the week it ended in
 * (the 7 days up to its last call), by cost. Said only near the top, among
 * enough sessions, and for a session that fits in the week.
 */
function rankOf(
  db: DatabaseType.Database,
  id: string,
  usd: number,
  firstMs: number,
  lastMs: number,
  opts: { now?: Date; hidden?: string[] }
): SessionRank | null {
  const from = lastMs - WEEK_MS;
  if (firstMs <= from) return null;
  const hidden = opts.hidden ?? [];
  const visible = hidden.length ? eventsVisiblePredicate(hidden, hiddenFeatureKeys(db, hidden)) : '1=1';
  const others = db
    .prepare(
      `SELECT session_id AS id, SUM(estimated_cost_usd) AS usd FROM usage_events
        WHERE timestamp > ? AND timestamp <= ? AND session_id != ? AND ${visible}
        GROUP BY session_id`
    )
    .all(new Date(from).toISOString(), new Date(lastMs).toISOString(), id) as Array<{ id: string; usd: number }>;
  const of = others.length + 1;
  const place = 1 + others.filter((o) => o.usd > usd).length;
  if (of < RANK_MIN_SESSIONS || place > RANK_SHOWN) return null;
  const now = (opts.now ?? new Date()).getTime();
  return { place, of, when: now - lastMs < WEEK_MS ? 'this week' : 'that week' };
}

/** `byBranch`: the session's cost per repo and branch, from the walk of its calls. */
function trackOf(db: DatabaseType.Database, id: string, byBranch: ReadonlyMap<string, { repo: string; branch: string; usd: number }>): SessionTrack | null {
  const config = getConfig();
  const ranked = [...byBranch.values()].sort((a, b) => b.usd - a.usd);
  const feature = ranked.find((b) => isFeatureBranch(b.repo, b.branch, config)) ?? null;
  const mainline = feature ? null : (ranked[0]?.branch ?? null);

  const commits = (db.prepare(`SELECT COUNT(*) AS n FROM session_commits WHERE session_id = ?`).get(id) as { n: number }).n;
  const prs = (
    db
      .prepare(`SELECT repo, pr_number AS number, pr_title AS title, pr_state AS state, pr_url AS url, merged_at AS mergedAt FROM session_prs WHERE session_id = ? ORDER BY pr_number`)
      .all(id) as Array<{ repo: string; number: number; title: string | null; state: string | null; url: string | null; mergedAt: string | null }>
  ).map((p) => ({
    repo: p.repo,
    number: p.number,
    title: p.title,
    url: p.url,
    state: (p.mergedAt || p.state === 'merged' ? 'merged' : p.state === 'closed' ? 'closed' : 'open') as 'open' | 'merged' | 'closed',
  }));
  const mergedInGit = feature
    ? Boolean(db.prepare(`SELECT 1 FROM branch_merges WHERE repo = ? AND branch IN (?, ?) AND merged_at IS NOT NULL LIMIT 1`).get(feature.repo, feature.branch, `origin/${feature.branch}`))
    : false;
  if (!feature && !mainline && commits === 0 && prs.length === 0) return null;
  return { branch: feature?.branch ?? null, mainline, commits, prs, mergedInGit };
}

/** The feature most of the session counted toward, how, and what else it touched. */
export function countedToward(whole: SessionReceiptVM): CountedToward | null {
  const byFeature = new Map<string, { featureKey: string; featureName: string; calls: number; usd: number; top: SessionReceiptVM['attribution'][number] }>();
  for (const g of whole.attribution) {
    const f = byFeature.get(g.featureKey);
    if (!f) byFeature.set(g.featureKey, { featureKey: g.featureKey, featureName: g.featureName, calls: g.calls, usd: g.usd, top: g });
    else {
      f.calls += g.calls;
      f.usd += g.usd;
      if (g.usd > f.top.usd) f.top = g;
    }
  }
  const ranked = [...byFeature.values()].sort((a, b) => b.usd - a.usd || b.calls - a.calls);
  const main = ranked[0];
  if (!main) return null;
  return {
    featureKey: main.featureKey,
    featureName: main.featureName,
    inferred: main.top.inferred,
    how: main.top.how,
    calls: main.calls,
    totalCalls: whole.sessionCalls,
    usd: round2(main.usd),
    basis: whole.tool === 'copilot' ? 'vendor-recorded' : 'list-price',
    others: ranked.slice(1).map(({ featureKey, featureName, calls, usd }) => ({ featureKey, featureName, calls, usd: round2(usd) })),
  };
}
