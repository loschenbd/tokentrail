import type DatabaseType from 'better-sqlite3';
import { otherToolSessions } from './session-rows.js';
import type { OtherTool } from '../lib/other-tools.js';
import { openAiRates } from '../../lib/openai-rates.js';
import {
  explainStep,
  NOT_SHIPPED,
  priceBasisOf,
  spendBucketer,
  type FeatureStep,
  type PriceBasis,
  type PrStanding,
} from '../../lib/attribution.js';
import { getConfig } from '../../lib/config.js';
import { resolveFeatureWithLevel } from '../../lib/feature-aggregate.js';
import { localDay } from '../../lib/local-day.js';
import type { CostParts } from '../../lib/cost.js';
import type { ModelMatch } from '../../lib/rate-book.js';
import { loadRateBook } from '../../db/model-rates.js';
import { costPartsOfRow } from '../../db/reprice.js';
import { US_INFERENCE_MULTIPLIER } from '../../../config/pricing.js';
import { TranscriptLocator } from '../../services/transcripts.js';
import { SIGNAL_COLUMNS, SIGNAL_JOINS, parseLabels, stepOf, tildify, type SignalRow } from './feature-provenance.js';
import { featureShipping } from './feature.js';
import { prKey, type PrAssignment } from './feature-shipped.js';
import { loadPrStandings, OTHER_COMMITS, spendBoundaries } from './pr-receipts.js';
import { parseProjectKey, projectSpendFilter } from './project.js';
import { indexTurns, loadPrompts } from './session-turns.js';
import { addToKinds, emptyKinds, kindRows, type KindRow } from './token-kinds.js';
import { bucketProject } from '../lib/project-bucket.js';

// Receipts: the calls behind a cost on the dashboard, and how each was
// attributed. Every receipt is built from usage_events with the rollup's own
// attribution (resolveFeatureWithLevel over the same joins), so it adds up to
// the number that opened it.
//
// A session receipt lists its calls one by one; feature, project and PR
// receipts list the sessions behind them, each opening that session's
// receipt filtered to the same slice.

export const CALLS_PER_PAGE = 200;

/** What a receipt is narrowed to. All parts optional; they combine. */
export type ReceiptFilter = {
  featureKey?: string;
  projectKey?: string;
  // Calls on or after the first day of a `days`-long window ending today.
  days?: number;
  pr?: { repo: string; number: number };
  // One turn of a session (data/session-turns.ts); session receipts only.
  turn?: number;
};

export type CallRate = {
  pricedAs: string;
  // First day the rate applied; null means since the model existed.
  from: string | null;
  source: string | null;
  match: ModelMatch;
  // Modifiers on this call: fast mode, US inference, web search, attempts.
  notes: string[];
};

export type ReceiptCall = {
  id: string;
  at: string;
  model: string;
  // "web-fetch subagent" or "Workflow wf_1 · reviewer"; null for the main thread.
  agent: string | null;
  tokens: { input: number; output: number; cacheWrite: number; cacheWrite1h: number; cacheRead: number };
  usd: number;
  feature: { key: string; name: string; inferred: boolean };
  // Which shipped slice the call's spend went to.
  shipped: { kind: 'pr' | 'other' | 'not-shipped'; key: string; label: string };
  rate: CallRate;
  parts: CostParts;
  // False when Claude Code has deleted the transcript.
  transcript: boolean;
};

export type AttributionGroup = {
  featureKey: string;
  featureName: string;
  usd: number;
  calls: number;
  step: FeatureStep;
  inferred: boolean;
  how: string;
  // What the chain saw: [label, value] pairs, only the ones it had.
  inputs: Array<[string, string]>;
};

export type ShippedSlice = { kind: 'pr' | 'other' | 'not-shipped'; key: string; label: string; usd: number; calls: number };

export type SessionReceiptVM = {
  sessionId: string;
  title: string | null;
  // Set when it isn't Claude Code's: those sessions have no title or transcript.
  tool: OtherTool | null;
  folder: string | null;
  firstSeen: string | null;
  lastSeen: string | null;
  sessionUsd: number;
  sessionCalls: number;
  // Set when the receipt is narrowed; says to what.
  filter: { text: string; query: ReceiptFilter } | null;
  shownUsd: number;
  shownCalls: number;
  attribution: AttributionGroup[];
  shipped: ShippedSlice[];
  calls: ReceiptCall[];
  page: number;
  pageCount: number;
  // Calls on this page whose transcript is gone, and in the whole receipt.
  transcriptsGone: number;
};

type CallRow = SignalRow & {
  id: string;
  session_id: string;
  timestamp: string;
  local_date: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_write_tokens: number;
  cache_write_1h_tokens: number;
  cache_read_tokens: number;
  estimated_cost_usd: number;
  speed: string | null;
  inference_geo: string | null;
  web_search_requests: number;
  refusal_category: string | null;
  iterations_json: string | null;
  agent_id: string | null;
  agent_type: string | null;
  workflow_id: string | null;
  source: string;
};

const CALL_COLUMNS = `e.id, e.session_id, e.timestamp, date(e.timestamp, 'localtime') AS local_date, e.model,
              e.input_tokens, e.output_tokens, e.cache_write_tokens, e.cache_write_1h_tokens, e.cache_read_tokens,
              e.estimated_cost_usd, e.speed, e.inference_geo, e.web_search_requests, e.refusal_category,
              e.iterations_json, e.agent_id, e.agent_type, e.workflow_id, e.source`;

/** First local day of a `days`-long window ending today, as the pages count it. */
export function windowStart(db: DatabaseType.Database, days: number): string {
  const d = Math.max(1, Math.floor(days));
  return (db.prepare(`SELECT date('now', ?, 'localtime') AS d`).get(`-${d - 1} days`) as { d: string }).d;
}

type Resolved = { key: string; name: string; step: FeatureStep; inferred: boolean; how: string };

function resolver(): (r: SignalRow) => Resolved {
  const memo = new Map<string, Resolved>();
  return (r) => {
    const id = [r.repo, r.branch, r.project_dir, r.feature_key, r.feature_name, r.override_key, r.override_name, r.topic_key, r.wu_pr_title, r.wu_pr_labels].join('\u0000');
    let hit = memo.get(id);
    if (!hit) {
      const res = resolveFeatureWithLevel(r);
      const step = stepOf(r, res.level, res.source, res.key);
      const why = explainStep(step, { branch: r.branch || null, folder: r.project_dir ? tildify(r.project_dir) : null });
      hit = { key: res.key, name: res.name, step, ...why };
      memo.set(id, hit);
    }
    return hit;
  };
}

// (date, feature) buckets the rollup counted toward a project since `since`
// (all time when null): the same rows the project page sums.
function projectBuckets(db: DatabaseType.Database, projectKey: string, since: string | null): Set<string> | null {
  const spend = projectSpendFilter(db, projectKey, since);
  if (!spend) return null;
  const rows = db
    .prepare(`SELECT date, feature_key AS k FROM feature_rollups WHERE ${spend.sql} AND (@since IS NULL OR date >= @since)`)
    .all({ ...spend.params, since }) as Array<{ date: string; k: string }>;
  return new Set(rows.map((r) => `${r.date}\u0000${r.k}`));
}

function featureSessionIds(db: DatabaseType.Database, featureKey: string, since: string): string[] {
  const out = new Set<string>();
  for (const r of db
    .prepare(`SELECT session_ids AS ids FROM feature_rollups WHERE feature_key = ? AND date >= ?`)
    .all(featureKey, since) as Array<{ ids: string | null }>) {
    for (const id of (r.ids ?? '').split(',')) if (id.trim()) out.add(id.trim());
  }
  return [...out];
}

// The PR assignment a slice was computed with: the feature page's when the
// receipt came from one, else the session's own commits and PRs.
function assignmentFor(db: DatabaseType.Database, filter: ReceiptFilter): PrAssignment | undefined {
  if (!filter.featureKey) return undefined;
  const since = windowStart(db, filter.days ?? 3650);
  return featureShipping(db, featureSessionIds(db, filter.featureKey, since)).assignment;
}

function sliceOf(bucket: string, assignment: PrAssignment): ReceiptCall['shipped'] {
  if (bucket === NOT_SHIPPED) return { kind: 'not-shipped', key: bucket, label: 'After its last commit: exploration, or work not committed yet' };
  if (bucket === OTHER_COMMITS) return { kind: 'other', key: bucket, label: 'Commits in no merged PR' };
  const pr = assignment.shipped.get(bucket)?.pr;
  return { kind: 'pr', key: bucket, label: pr ? `#${pr.prNumber} ${pr.title}` : bucket };
}

function agentLabel(r: CallRow): string | null {
  if (r.workflow_id) return `Workflow ${r.workflow_id}${r.agent_type ? ` · ${r.agent_type}` : ''}`;
  if (r.agent_id) return `${r.agent_type ?? 'subagent'} subagent`;
  return null;
}

function rateOf(r: CallRow, book: ReturnType<typeof loadRateBook>): CallRate {
  const prompt = r.input_tokens + r.cache_write_tokens + r.cache_read_tokens;
  const res = (r.source === 'codex' ? openAiRates(r.speed) : book).resolve(r.model, r.timestamp, prompt);
  const notes: string[] = [];
  if (res.match === 'family') notes.push(`no rate for ${r.model} that day, so priced as its family's nearest model`);
  if (res.entry && res.entry.promptOver > 0) notes.push(`long-context rate (prompt over ${res.entry.promptOver.toLocaleString('en-US')} tokens)`);
  if (r.speed === 'fast') notes.push('fast mode');
  else if (r.source === 'codex' && r.speed) notes.push(`${r.speed} tier`);
  if (r.inference_geo === 'us') notes.push(`US-only inference ×${US_INFERENCE_MULTIPLIER}`);
  if (r.web_search_requests > 0) notes.push(`${r.web_search_requests} web search${r.web_search_requests === 1 ? '' : 'es'}`);
  if (r.iterations_json) notes.push('billed for more than one attempt (fallback, advisor or compaction)');
  if (r.refusal_category) notes.push(`refusal (${r.refusal_category})`);
  return {
    pricedAs: res.pricedAs,
    from: res.entry?.effectiveFrom ?? null,
    source: res.entry?.source ?? null,
    match: res.match,
    notes,
  };
}

function filterText(db: DatabaseType.Database, f: ReceiptFilter, featureName: string | null): string | null {
  const parts: string[] = [];
  if (f.featureKey) parts.push(`that count toward ${featureName ?? f.featureKey}`);
  if (f.projectKey) parts.push(`that count toward ${projectName(db, f.projectKey)}`);
  if (f.pr) parts.push(`that led to ${f.pr.repo}#${f.pr.number}`);
  if (f.days) parts.push(f.days === 1 ? 'today' : `in the last ${f.days} days`);
  if (f.turn !== undefined) parts.push(f.turn === 0 ? 'before the first prompt on record' : `in turn ${f.turn}`);
  return parts.length ? parts.join(', ') : null;
}

export function projectName(db: DatabaseType.Database, projectKey: string): string {
  const f = parseProjectKey(projectKey);
  if (!f) return projectKey;
  if (f.kind === 'repo') return f.repo!.split('/').pop() ?? f.repo!;
  const row = db.prepare(`SELECT feature_name AS n FROM feature_rollups WHERE feature_key = ? ORDER BY date DESC LIMIT 1`).get(f.featureKey) as
    | { n: string | null }
    | undefined;
  return row?.n ?? f.featureKey!;
}

export function buildSessionReceipt(
  db: DatabaseType.Database,
  sessionId: string,
  filter: ReceiptFilter = {},
  opts: { page?: number; transcripts?: TranscriptLocator } = {}
): SessionReceiptVM | null {
  // The walk and the read of its page see one snapshot, so the page holds the calls the totals counted.
  return db.transaction(() => sessionReceipt(db, sessionId, filter, opts))();
}

function sessionReceipt(
  db: DatabaseType.Database,
  sessionId: string,
  filter: ReceiptFilter,
  opts: { page?: number; transcripts?: TranscriptLocator }
): SessionReceiptVM | null {
  const session = db
    .prepare(`SELECT title, project_dir AS dir, first_seen_at AS first, last_seen_at AS last FROM sessions WHERE session_id = ?`)
    .get(sessionId) as { title: string | null; dir: string | null; first: string | null; last: string | null } | undefined;

  const resolve = resolver();
  const book = loadRateBook(db);
  const assignment = assignmentFor(db, filter);
  const cut = spendBoundaries(db, [sessionId], assignment);
  const bucketOf = spendBucketer(cut.boundaries.get(sessionId) ?? []);
  const since = filter.days ? windowStart(db, filter.days) : null;
  const inProject = filter.projectKey ? projectBuckets(db, filter.projectKey, since) : null;
  const wantPr = filter.pr ? prKey(filter.pr.repo, filter.pr.number) : null;
  const locator = opts.transcripts ?? new TranscriptLocator();
  // One turn's calls: the turn of each call, in the walk's order.
  const turnOf = filter.turn !== undefined
    ? indexTurns(
        loadPrompts(db, sessionId),
        (db.prepare(`SELECT e.timestamp FROM usage_events e WHERE e.session_id = ? ORDER BY e.timestamp, e.id`).pluck().all(sessionId) as string[])
          .map((t) => Date.parse(t))
      ).turnOfCall
    : null;

  // The session's calls, walked one at a time: a long session is tens of
  // thousands of them, and the receipt shows one page. The rest only add to
  // its totals, so the walk keeps their ids and the page is read by id after.
  // An open walk stops the connection writing, so it opens in the loop, which
  // closes it.
  const walk = db.prepare(`SELECT ${CALL_COLUMNS}, ${SIGNAL_COLUMNS} ${SIGNAL_JOINS} WHERE e.session_id = ? ORDER BY e.timestamp, e.id`);
  let sessionUsd = 0;
  let sessionCalls = 0;
  let firstAt: string | null = null;
  let lastAt: string | null = null;
  let firstDir: string | null = null;
  let filterFeatureName: string | null = null;
  const shownIds: string[] = [];
  const groups = new Map<string, AttributionGroup>();
  const slices = new Map<string, ShippedSlice>();
  // The shown calls per agent run, to count those whose transcript is gone.
  const runs = new Map<string, { agentId: string | null; workflowId: string | null; calls: number }>();
  let shownUsd = 0;
  for (const row of walk.iterate(sessionId) as IterableIterator<CallRow>) {
    const i = sessionCalls++;
    sessionUsd += row.estimated_cost_usd;
    firstAt ??= row.timestamp;
    lastAt = row.timestamp;
    if (!firstDir && row.project_dir) firstDir = row.project_dir;
    if (turnOf && turnOf[i] !== filter.turn) continue;
    const res = resolve(row);
    if (filter.featureKey && res.key === filter.featureKey) filterFeatureName = res.name;
    if (filter.featureKey && res.key !== filter.featureKey) continue;
    if (since && row.local_date < since) continue;
    if (inProject && !inProject.has(`${row.local_date}\u0000${res.key}`)) continue;
    const bucket = bucketOf(Date.parse(row.timestamp));
    if (wantPr && bucket !== wantPr) continue;
    shownIds.push(row.id);
    shownUsd += row.estimated_cost_usd;
    const gid = `${res.key}\u0000${res.step}\u0000${row.repo}\u0000${row.branch}\u0000${row.project_dir}`;
    let g = groups.get(gid);
    if (!g) {
      g = { featureKey: res.key, featureName: res.name, usd: 0, calls: 0, step: res.step, inferred: res.inferred, how: res.how, inputs: inputsOf(row) };
      groups.set(gid, g);
    }
    g.usd += row.estimated_cost_usd;
    g.calls++;
    const sl = sliceOf(bucket, cut.assignment);
    const s = slices.get(bucket) ?? { ...sl, usd: 0, calls: 0 };
    s.usd += row.estimated_cost_usd;
    s.calls++;
    slices.set(bucket, s);
    const runKey = `${row.agent_id ?? ''}\u0000${row.workflow_id ?? ''}`;
    const run = runs.get(runKey) ?? { agentId: row.agent_id, workflowId: row.workflow_id, calls: 0 };
    run.calls++;
    runs.set(runKey, run);
  }
  if (!session && sessionCalls === 0) return null;

  const dir = session?.dir ?? firstDir ?? null;
  let gone = 0;
  for (const r of runs.values()) if (!locator.file({ sessionId, agentId: r.agentId, workflowId: r.workflowId, projectDir: dir })) gone += r.calls;

  const pageCount = Math.max(1, Math.ceil(shownIds.length / CALLS_PER_PAGE));
  const page = Math.min(Math.max(1, Math.floor(opts.page ?? 1)), pageCount);
  const pageIds = shownIds.slice((page - 1) * CALLS_PER_PAGE, page * CALLS_PER_PAGE);
  const pageRows = pageIds.length
    ? (db
        .prepare(`SELECT ${CALL_COLUMNS}, ${SIGNAL_COLUMNS} ${SIGNAL_JOINS}
                   WHERE e.session_id = ? AND e.id IN (SELECT value FROM json_each(?)) ORDER BY e.timestamp, e.id`)
        .all(sessionId, JSON.stringify(pageIds)) as CallRow[])
    : [];
  const calls = pageRows.map((row) =>
    toCall(
      row,
      resolve(row),
      sliceOf(bucketOf(Date.parse(row.timestamp)), cut.assignment),
      book,
      locator.file({ sessionId, agentId: row.agent_id, workflowId: row.workflow_id, projectDir: dir }) !== null
    )
  );

  const text = filterText(db, filter, filterFeatureName);
  return {
    sessionId,
    title: session?.title ?? null,
    tool: otherToolSessions(db, [sessionId]).get(sessionId) ?? null,
    folder: dir ? tildify(dir) : null,
    firstSeen: session?.first ?? firstAt,
    lastSeen: session?.last ?? lastAt,
    sessionUsd: round2(sessionUsd),
    sessionCalls,
    filter: text ? { text, query: filter } : null,
    shownUsd: round2(shownUsd),
    shownCalls: shownIds.length,
    attribution: [...groups.values()].sort((a, b) => b.usd - a.usd).map((g) => ({ ...g, usd: round2(g.usd) })),
    shipped: [...slices.values()].sort((a, b) => b.usd - a.usd).map((s) => ({ ...s, usd: round2(s.usd) })),
    calls,
    page,
    pageCount,
    transcriptsGone: gone,
  };
}

function toCall(row: CallRow, res: Resolved, shipped: ReceiptCall['shipped'], book: ReturnType<typeof loadRateBook>, transcript: boolean): ReceiptCall {
  return {
    id: row.id,
    at: row.timestamp,
    model: row.model,
    agent: agentLabel(row),
    tokens: {
      input: row.input_tokens,
      output: row.output_tokens,
      cacheWrite: row.cache_write_tokens,
      cacheWrite1h: Math.min(row.cache_write_1h_tokens, row.cache_write_tokens),
      cacheRead: row.cache_read_tokens,
    },
    usd: row.estimated_cost_usd,
    feature: { key: res.key, name: res.name, inferred: res.inferred },
    shipped,
    rate: rateOf(row, book),
    parts: costPartsOfRow(row, book),
    transcript,
  };
}

/** One call, for its transcript page: the call as a receipt shows it, and
 *  where its transcript is (null once Claude Code has deleted it). */
export function buildCall(
  db: DatabaseType.Database,
  sessionId: string,
  eventId: string,
  transcripts: TranscriptLocator = new TranscriptLocator()
): { call: ReceiptCall; sessionTitle: string | null; sessionTool: OtherTool | null; file: string | null } | null {
  const row = db
    .prepare(`SELECT ${CALL_COLUMNS}, ${SIGNAL_COLUMNS} ${SIGNAL_JOINS} WHERE e.session_id = ? AND e.id = ?`)
    .get(sessionId, eventId) as CallRow | undefined;
  if (!row) return null;
  const session = db.prepare(`SELECT title, project_dir AS dir FROM sessions WHERE session_id = ?`).get(sessionId) as
    | { title: string | null; dir: string | null }
    | undefined;
  const cut = spendBoundaries(db, [sessionId]);
  const bucket = spendBucketer(cut.boundaries.get(sessionId) ?? [])(Date.parse(row.timestamp));
  const file = transcripts.file({ sessionId, agentId: row.agent_id, workflowId: row.workflow_id, projectDir: session?.dir ?? (row.project_dir || null) });
  return {
    call: toCall(row, resolver()(row), sliceOf(bucket, cut.assignment), loadRateBook(db), file !== null),
    sessionTitle: session?.title ?? null,
    sessionTool: otherToolSessions(db, [sessionId]).get(sessionId) ?? null,
    file,
  };
}

function inputsOf(r: SignalRow): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  if (r.override_key) out.push(['Your label', r.override_name ?? r.override_key]);
  if (r.topic_key) out.push(['Topic', r.feature_name ?? r.topic_key]);
  if (r.repo) out.push(['Repo', r.repo]);
  if (r.branch) out.push(['Branch', r.branch]);
  if (r.wu_pr_title) out.push(['PR title', r.wu_pr_title]);
  const labels = parseLabels(r.wu_pr_labels);
  if (labels.length) out.push(['PR labels', labels.join(', ')]);
  if (r.project_dir) out.push(['Folder', tildify(r.project_dir)]);
  return out;
}

// --- Feature and project receipts --------------------------------------------

export type ScopeSession = { sessionId: string; title: string | null; tool?: OtherTool; first: string; last: string; usd: number; calls: number };
export type ScopeModel = { model: string; calls: number; input: number; output: number; cacheWrite: number; cacheRead: number; usd: number };

export type ScopeReceiptVM = {
  kind: 'feature' | 'project';
  key: string;
  name: string;
  days: number;
  totalUsd: number;
  calls: number;
  sessions: ScopeSession[];
  models: ScopeModel[];
  // Feature: the ways its calls were named. Project: its features.
  attribution: Array<{ label: string; href: string | null; usd: number; calls: number; inferred: boolean; how: string }>;
  // The repo a project's features count toward it by; null for a feature.
  repo: string | null;
};

type GroupRow = SignalRow & {
  session_id: string;
  local_date: string;
  model: string;
  calls: number;
  input: number;
  output: number;
  cache_write: number;
  cache_read: number;
  usd: number;
  first: string;
  last: string;
};

export function buildScopeReceipt(
  db: DatabaseType.Database,
  scope: { kind: 'feature'; featureKey: string; days: number } | { kind: 'project'; projectKey: string; days: number }
): ScopeReceiptVM | null {
  const since = windowStart(db, scope.days);
  const inProject = scope.kind === 'project' ? projectBuckets(db, scope.projectKey, since) : null;
  if (scope.kind === 'project' && !inProject) return null;
  const rows = db
    .prepare(
      `SELECT e.session_id, date(e.timestamp, 'localtime') AS local_date, e.model, ${SIGNAL_COLUMNS},
              COUNT(*) AS calls, SUM(e.input_tokens) AS input, SUM(e.output_tokens) AS output,
              SUM(e.cache_write_tokens) AS cache_write, SUM(e.cache_read_tokens) AS cache_read,
              SUM(e.estimated_cost_usd) AS usd, MIN(e.timestamp) AS first, MAX(e.timestamp) AS last
         ${SIGNAL_JOINS}
        WHERE e.timestamp >= ?
        GROUP BY e.session_id, local_date, e.model, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13`
    )
    .all(localDay(since).start) as GroupRow[];

  const resolve = resolver();
  const sessions = new Map<string, ScopeSession>();
  const models = new Map<string, ScopeModel>();
  const ways = new Map<string, ScopeReceiptVM['attribution'][number]>();
  let name: string | null = null;
  let totalUsd = 0;
  let calls = 0;
  for (const r of rows) {
    const res = resolve(r);
    if (scope.kind === 'feature' ? res.key !== scope.featureKey : !inProject!.has(`${r.local_date}\u0000${res.key}`)) continue;
    if (scope.kind === 'feature') name = res.name;
    totalUsd += r.usd;
    calls += r.calls;
    const s = sessions.get(r.session_id) ?? { sessionId: r.session_id, title: null, first: r.first, last: r.last, usd: 0, calls: 0 };
    s.usd += r.usd;
    s.calls += r.calls;
    if (r.first < s.first) s.first = r.first;
    if (r.last > s.last) s.last = r.last;
    sessions.set(r.session_id, s);
    const m = models.get(r.model) ?? { model: r.model, calls: 0, input: 0, output: 0, cacheWrite: 0, cacheRead: 0, usd: 0 };
    m.calls += r.calls;
    m.input += r.input;
    m.output += r.output;
    m.cacheWrite += r.cache_write;
    m.cacheRead += r.cache_read;
    m.usd += r.usd;
    models.set(r.model, m);
    const wayId = scope.kind === 'feature' ? `${res.step}\u0000${res.how}` : res.key;
    const w = ways.get(wayId) ?? {
      label: scope.kind === 'feature' ? stepLabel(res.step) : res.name,
      href: scope.kind === 'feature' ? null : `/receipt/feature/${encodeURIComponent(res.key)}?days=${scope.days}`,
      usd: 0,
      calls: 0,
      inferred: res.inferred,
      how: res.how,
    };
    w.usd += r.usd;
    w.calls += r.calls;
    ways.set(wayId, w);
  }
  if (scope.kind === 'feature' && sessions.size === 0) return null;

  const titles = db.prepare(`SELECT session_id AS id, title FROM sessions WHERE session_id IN (SELECT value FROM json_each(?))`).all(
    JSON.stringify([...sessions.keys()])
  ) as Array<{ id: string; title: string | null }>;
  for (const t of titles) sessions.get(t.id)!.title = t.title;
  for (const [id, tool] of otherToolSessions(db, [...sessions.keys()])) sessions.get(id)!.tool = tool;

  const f = scope.kind === 'project' ? parseProjectKey(scope.projectKey) : null;
  return {
    kind: scope.kind,
    key: scope.kind === 'feature' ? scope.featureKey : scope.projectKey,
    name: scope.kind === 'feature' ? (name ?? scope.featureKey) : projectName(db, scope.projectKey),
    days: scope.days,
    totalUsd: round2(totalUsd),
    calls,
    sessions: [...sessions.values()].sort((a, b) => b.usd - a.usd).map((s) => ({ ...s, usd: round2(s.usd) })),
    models: [...models.values()].sort((a, b) => b.usd - a.usd).map((m) => ({ ...m, usd: round2(m.usd) })),
    attribution: [...ways.values()].sort((a, b) => b.usd - a.usd).map((w) => ({ ...w, usd: round2(w.usd) })),
    repo: f?.kind === 'repo' ? f.repo! : null,
  };
}

function stepLabel(step: FeatureStep): string {
  switch (step) {
    case 'session-label':
      return 'Your session label';
    case 'override':
      return 'featureOverrides in your config';
    case 'pr-label':
      return "The PR's label";
    case 'pr-title':
      return "The PR's title";
    case 'topic':
      return 'Main-branch topic';
    case 'branch-prefix':
    case 'branch-slug':
      return 'Branch name';
    case 'mainline':
      return "The repo's main line";
    case 'folder':
      return 'Folder';
    case 'scratch':
      return 'Scratch folder';
    case 'untracked':
      return 'No repo or folder';
  }
}

// --- PR receipts --------------------------------------------------------------

export type PrReceiptVM = {
  repo: string;
  number: number;
  title: string | null;
  url: string | null;
  // As GitHub last reported it; 'merged' whenever a merge time is on record.
  state: 'open' | 'merged' | 'closed' | null;
  branch: string | null;
  mergedAt: string | null;
  feature: { key: string; name: string } | null;
  days: number | null;
  totalUsd: number;
  calls: number;
  // Local days its calls ran on.
  activeDays: number;
  sessions: Array<ScopeSession>;
  // The commits that bound the slices, newest last.
  commits: Array<{ sha: string; subject: string | null; at: string | null }>;
  // Whether a cost per PR counts it (lib/attribution.ts prStandings).
  standing: PrStanding | null;
  survivalDays: number;
  // How its calls were priced, and what these sessions spent in all within
  // the page's scope (this PR's figure is a share of it), in how many calls.
  priceBasis: PriceBasis | null;
  scopeUsd: number;
  scopeCalls: number;
  // Its calls by model, and its cost by kind of token.
  models: ScopeModel[];
  kinds: { rows: KindRow[]; unsplitUsd: number; totalUsd: number };
  // The features its calls counted toward, most first, and the project the repo names.
  features: Array<{ key: string; name: string; usd: number; calls: number }>;
  project: { projectKey: string; projectName: string } | null;
};

/** The sessions a PR's figure is cut from: those linked to the PR, and those
 *  with commits on its branch. Spend's PR strip prices each PR from the same
 *  sessions, so the strip and the PR's own page agree. */
export function prSessionIds(db: DatabaseType.Database, repo: string, number: number): string[] {
  const pr = db
    .prepare(`SELECT MAX(head_branch) AS branch FROM session_prs WHERE repo = ? AND pr_number = ?`)
    .get(repo, number) as { branch: string | null };
  return (db
    .prepare(
      `SELECT session_id AS id FROM session_prs WHERE repo = ? AND pr_number = ?
       UNION SELECT session_id FROM session_commits WHERE repo = ? AND branch = ?`
    )
    .all(repo, number, repo, pr.branch ?? '\u0000') as Array<{ id: string }>).map((r) => r.id);
}

export function buildPrReceipt(
  db: DatabaseType.Database,
  opts: { repo: string; number: number; featureKey?: string; days?: number }
): PrReceiptVM | null {
  const key = prKey(opts.repo, opts.number);
  const since = opts.featureKey ? windowStart(db, opts.days ?? 3650) : null;
  let sessionIds: string[];
  let assignment: PrAssignment | undefined;
  if (opts.featureKey) {
    sessionIds = featureSessionIds(db, opts.featureKey, since!);
    assignment = featureShipping(db, sessionIds).assignment;
  } else {
    sessionIds = prSessionIds(db, opts.repo, opts.number);
  }
  if (sessionIds.length === 0) return null;
  const cut = spendBoundaries(db, sessionIds, assignment);
  const shipped = cut.assignment.shipped.get(key);

  // Its sessions' calls, walked one at a time: they can run to tens of
  // thousands, and held at once they set the daemon's high-water mark. An open
  // walk stops the connection writing, so it opens in the loop, which closes it.
  const walk = db.prepare(
    `SELECT ${CALL_COLUMNS}, ${SIGNAL_COLUMNS} ${SIGNAL_JOINS}
      WHERE e.session_id IN (SELECT value FROM json_each(?)) AND e.estimated_cost_usd > 0
      ORDER BY e.timestamp`
  );
  const resolve = resolver();
  const book = loadRateBook(db);
  const bucketers = new Map<string, (atMs: number) => string>();
  const sessions = new Map<string, ScopeSession>();
  const models = new Map<string, ScopeModel>();
  const features = new Map<string, PrReceiptVM['features'][number]>();
  const kinds = emptyKinds();
  const activeDays = new Set<string>();
  let featureName: string | null = null;
  let totalUsd = 0;
  let scopeUsd = 0;
  let scopeCalls = 0;
  let calls = 0;
  const sources = new Set<string>();
  for (const r of walk.iterate(JSON.stringify(sessionIds)) as IterableIterator<CallRow>) {
    const res = resolve(r);
    if (opts.featureKey) {
      if (res.key !== opts.featureKey || r.local_date < since!) continue;
      featureName = res.name;
    }
    scopeUsd += r.estimated_cost_usd;
    scopeCalls++;
    let bucketOf = bucketers.get(r.session_id);
    if (!bucketOf) {
      bucketOf = spendBucketer(cut.boundaries.get(r.session_id) ?? []);
      bucketers.set(r.session_id, bucketOf);
    }
    if (bucketOf(Date.parse(r.timestamp)) !== key) continue;
    sources.add(r.source);
    totalUsd += r.estimated_cost_usd;
    calls++;
    activeDays.add(r.local_date);
    const s = sessions.get(r.session_id) ?? { sessionId: r.session_id, title: null, first: r.timestamp, last: r.timestamp, usd: 0, calls: 0 };
    s.usd += r.estimated_cost_usd;
    s.calls++;
    s.last = r.timestamp;
    sessions.set(r.session_id, s);
    const m = models.get(r.model) ?? { model: r.model, calls: 0, input: 0, output: 0, cacheWrite: 0, cacheRead: 0, usd: 0 };
    m.calls++;
    m.input += r.input_tokens;
    m.output += r.output_tokens;
    m.cacheWrite += r.cache_write_tokens;
    m.cacheRead += r.cache_read_tokens;
    m.usd += r.estimated_cost_usd;
    models.set(r.model, m);
    const f = features.get(res.key) ?? { key: res.key, name: res.name, usd: 0, calls: 0 };
    f.usd += r.estimated_cost_usd;
    f.calls++;
    features.set(res.key, f);
    addToKinds(kinds, r, r.estimated_cost_usd, book);
  }
  if (!shipped && sessions.size === 0) return null;
  for (const t of db
    .prepare(`SELECT session_id AS id, title FROM sessions WHERE session_id IN (SELECT value FROM json_each(?))`)
    .all(JSON.stringify([...sessions.keys()])) as Array<{ id: string; title: string | null }>) {
    sessions.get(t.id)!.title = t.title;
  }
  for (const [id, tool] of otherToolSessions(db, [...sessions.keys()])) sessions.get(id)!.tool = tool;
  const byFeature = [...features.values()].sort((a, b) => b.usd - a.usd).map((f) => ({ ...f, usd: round2(f.usd) }));
  const top = byFeature[0];
  const shas = [...cut.assignment.byCommit].filter(([, k]) => k === key).map(([sha]) => sha);
  const commits = shas.length
    ? (db
        .prepare(
          `SELECT commit_sha AS sha, MAX(subject) AS subject, MIN(authored_at) AS at FROM session_commits
            WHERE commit_sha IN (SELECT value FROM json_each(?)) GROUP BY commit_sha ORDER BY at`
        )
        .all(JSON.stringify(shas)) as PrReceiptVM['commits'])
    : [];
  const merged = db
    .prepare(
      `SELECT MAX(merged_at) AS m, MAX(pr_title) AS t, MAX(pr_url) AS u, MAX(pr_state) AS s, MAX(head_branch) AS b
         FROM session_prs WHERE repo = ? AND pr_number = ?`
    )
    .get(opts.repo, opts.number) as { m: string | null; t: string | null; u: string | null; s: string | null; b: string | null };
  const state = merged.m || shipped ? 'merged' : merged.s === 'open' || merged.s === 'closed' ? merged.s : null;

  return {
    repo: opts.repo,
    number: opts.number,
    title: shipped?.pr.title ?? merged.t,
    url: shipped?.pr.url ?? merged.u,
    state,
    branch: merged.b,
    mergedAt: merged.m,
    feature: opts.featureKey ? { key: opts.featureKey, name: featureName ?? opts.featureKey } : null,
    days: opts.featureKey ? (opts.days ?? null) : null,
    totalUsd: round2(totalUsd),
    calls,
    activeDays: activeDays.size,
    sessions: [...sessions.values()].sort((a, b) => b.usd - a.usd).map((s) => ({ ...s, usd: round2(s.usd) })),
    commits,
    standing: loadPrStandings(db, cut.assignment).get(key) ?? null,
    survivalDays: getConfig().prSurvivalDays,
    priceBasis: priceBasisOf(sources),
    scopeUsd: round2(scopeUsd),
    scopeCalls,
    models: [...models.values()].sort((a, b) => b.usd - a.usd).map((m) => ({ ...m, usd: round2(m.usd) })),
    kinds: { rows: kindRows(kinds), unsplitUsd: round2(kinds.unsplitUsd), totalUsd: round2(totalUsd) },
    features: byFeature,
    project: bucketProject({ featureKey: top?.key ?? '', featureName: top?.name ?? '', repo: opts.repo }),
  };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
