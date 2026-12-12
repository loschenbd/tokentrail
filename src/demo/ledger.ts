import { mkdirSync, writeFileSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import type DatabaseType from 'better-sqlite3';
import type { CacheReport } from '../dashboard/data/running.js';
import { COMMIT_SCAN_VERSION } from '../commands/commits.js';
import { costOfRow, type CostedRow } from '../db/reprice.js';
import { copilotCostUsd } from '../lib/cost.js';
import { attribute } from '../lib/attribution.js';
import { recordPrLookup } from '../lib/enrichment-state.js';
import { bundledRateBook } from '../lib/rate-book.js';
import type { ClaudeLimits } from '../services/claude-limits.js';
import { withWeeklyForecast, type LimitsWithForecast } from '../services/limit-forecast.js';
import { recordLimitReadings } from '../services/limit-readings.js';
import { toolSignature } from '../services/jsonl-reader.js';

// A made-up ledger for `tokentrail demo`, the README screenshots and the
// marketing site. Every project, person, title and figure is invented. It
// covers the states the dashboard has to draw honestly:
//
//   fernwood/atlas      a merged PR, an open one, a branch with no PR, the
//                       main line, a session you labelled, a runaway
//                       benchmark (the anomaly), subagents and a Workflow
//                       run, Copilot calls, today's unscanned session, and
//                       a feature last touched before the 30-day window
//   fernwood/lanterns   merged PRs, a session Claude Code never titled
//   local/field-notes   a git repo with no GitHub remote: no PRs to look up
//   fernwood/secret-garden  hidden by the demo's settings
//   a scratchpad and a folder outside any repo
//
// Times are relative to `now`, so the 30-day window always has data, and a
// seeded generator makes the same moment build the same ledger.

export const DEMO_HIDDEN_PATTERN = 'secret-garden';
export const DEMO_HOME = '/Users/demo';
export const DEMO_PLAN = 'Max';
// Claude Code keeps transcripts this many days unless cleanupPeriodDays says otherwise.
export const TRANSCRIPT_DAYS = 30;

type Project = { repo: string | null; dir: string };
const P = {
  atlas: { repo: 'fernwood/atlas', dir: `${DEMO_HOME}/code/atlas` },
  lanterns: { repo: 'fernwood/lanterns', dir: `${DEMO_HOME}/code/lanterns` },
  fieldNotes: { repo: 'local/field-notes', dir: `${DEMO_HOME}/code/field-notes` },
  garden: { repo: 'fernwood/secret-garden', dir: `${DEMO_HOME}/code/secret-garden` },
  scratch: { repo: null, dir: '/private/tmp/claude-1000/demo-session/scratchpad' },
  recipes: { repo: null, dir: `${DEMO_HOME}/Documents/recipes` },
} satisfies Record<string, Project>;

type Pr = {
  project: Project;
  number: number;
  title: string;
  branch: string;
  labels: string[];
  // Days before now it merged; null while open.
  mergedDaysAgo: number | null;
};

const PRS: Pr[] = [
  { project: P.atlas, number: 377, title: 'Legacy CSV importer', branch: 'feat/legacy-importer', labels: [], mergedDaysAgo: 44 },
  { project: P.atlas, number: 398, title: 'Rank search results by recency', branch: 'feat/search-ranking', labels: ['enhancement'], mergedDaysAgo: 31 },
  { project: P.atlas, number: 412, title: 'Saved searches', branch: 'feat/saved-searches', labels: ['enhancement'], mergedDaysAgo: 9 },
  { project: P.atlas, number: 418, title: 'Cache map tiles for offline use', branch: 'feat/offline-maps', labels: ['Offline maps'], mergedDaysAgo: null },
  { project: P.lanterns, number: 80, title: 'Config schema v2', branch: 'feat/config-schema', labels: [], mergedDaysAgo: 34 },
  { project: P.lanterns, number: 88, title: 'Load plugins from a manifest', branch: 'feat/plugin-loader', labels: [], mergedDaysAgo: 16 },
  { project: P.lanterns, number: 91, title: 'Refresh the getting-started guide', branch: 'docs/getting-started', labels: ['bug'], mergedDaysAgo: 7 },
];

// tail: runs after the main thread's last call, as a subagent still working
// while its parent waits (and the parent's cache runs down).
type Agent = { type: string; calls: number; description: string; workflow?: string; tail?: boolean };

type Session = {
  // The first prompt, as Claude Code stores a session's title.
  title: string | null;
  // The title Claude Code gives the session as it goes (an ai-title record).
  aiTitle?: string;
  // The first prompt in full, when it runs longer than the title.
  prompt?: string;
  project: Project;
  branch: string | null;
  daysAgo: number;
  // Local start time; today's sessions end a little before now instead.
  hour: number;
  // Today only: the last call lands exactly this many minutes before now,
  // so "Running now" shows each cache state (warm, lapsed, 1-hour).
  endsAgoMin?: number;
  calls: number;
  model?: string;
  // Context already carried at the first call, in tokens.
  context?: number;
  agents?: Agent[];
  // Commit subjects, spread over the session.
  commits?: string[];
  // A merged PR this session reverted, with a revert commit after its own.
  // Fixed sha: it draws nothing from the seeded sequence, so no figure moves.
  reverts?: number;
  label?: { key: string; name: string };
  // Not scanned for commits yet: the daemon hasn't reached it.
  unscanned?: boolean;
  // A long pause, after which the cache has to be written again; a number
  // spreads that many over the session's main thread.
  pause?: boolean | number;
  // Left overnight: the session page collapses the gap and marks the rebuild after it.
  overnight?: boolean;
  fast?: number;
  webSearch?: number;
  hourCache?: boolean;
  // This many main-thread calls in a row whose test run failed, each one
  // retried: a retry loop.
  loop?: number;
};

// Call counts below are scaled by this, to land near a busy month's spend.
const CALL_SCALE = 1.6;

const OPUS = 'claude-opus-5-5';
const SONNET = 'claude-sonnet-5-5';
const HAIKU = 'claude-haiku-5-5';

const SESSIONS: Session[] = [
  // fernwood/atlas
  { title: 'Port the legacy CSV importer', project: P.atlas, branch: 'feat/legacy-importer', daysAgo: 47, hour: 10, calls: 160, commits: ['feat: import legacy CSV exports'] },
  { title: 'Handle quoted commas in the importer', project: P.atlas, branch: 'feat/legacy-importer', daysAgo: 45, hour: 14, calls: 80, commits: ['fix: quoted commas in legacy rows'] },
  { title: 'Clean up old feature flags', project: P.atlas, branch: 'main', daysAgo: 52, hour: 11, calls: 70, commits: ['chore: remove dead feature flags'] },
  { title: 'Rank search results by recency', project: P.atlas, branch: 'feat/search-ranking', daysAgo: 33, hour: 9, calls: 220, commits: ['feat: recency ranking', 'test: ranking fixtures'] },
  { title: 'Tune the recency decay', project: P.atlas, branch: 'feat/search-ranking', daysAgo: 32, hour: 15, calls: 90, commits: ['tune: gentler decay curve'] },
  { title: 'Bump dependencies and fix the build', project: P.atlas, branch: 'main', daysAgo: 20, hour: 9, calls: 60, model: SONNET, commits: ['chore: bump dependencies'], reverts: 398 },
  { title: 'Sketch the saved-searches data model', project: P.atlas, branch: 'feat/saved-searches', daysAgo: 14, hour: 10, calls: 110, commits: ['feat: saved search table'] },
  {
    title: 'Wire saved searches into the sidebar', aiTitle: 'Saved searches in the sidebar', project: P.atlas, branch: 'feat/saved-searches', daysAgo: 12, hour: 14, calls: 240,
    agents: [{ type: 'Explore', calls: 30, description: 'Find every sidebar component' }],
    commits: ['feat: saved searches in the sidebar', 'feat: rename and delete saved searches'], pause: true,
  },
  { title: 'Fix the saved-search sort order and open the PR', project: P.atlas, branch: 'feat/saved-searches', daysAgo: 10, hour: 9, calls: 130, commits: ['fix: sort saved searches by last use'] },
  { title: 'Hotfix the login redirect', project: P.atlas, branch: 'main', daysAgo: 8, hour: 18, calls: 45, fast: 12, commits: ['fix: keep the return URL through login'] },
  {
    title: 'Cache map tiles for offline use', project: P.atlas, branch: 'feat/offline-maps', daysAgo: 6, hour: 10, calls: 300,
    aiTitle: 'Offline map tiles with an on-disk cache',
    prompt:
      "Cache map tiles for offline use. The map goes blank on a plane: keep tiles on disk as they're viewed, pin the ones around the current viewport, " +
      'and add an offline toggle in settings that serves only cached tiles. Size the cache from settings, 500 MB by default, and evict the least ' +
      'recently used tiles past it. Before writing any code, measure how big tiles get at each zoom level so the default is a sensible one.',
    agents: [
      { type: 'workflow-subagent', calls: 40, description: 'Audit tile sizes, zoom 1–6', workflow: 'wf-tile-audit' },
      { type: 'workflow-subagent', calls: 40, description: 'Audit tile sizes, zoom 7–12', workflow: 'wf-tile-audit' },
      { type: 'workflow-subagent', calls: 40, description: 'Audit tile sizes, zoom 13–18', workflow: 'wf-tile-audit' },
    ],
    commits: ['feat: tile cache on disk', 'feat: offline toggle'], overnight: true,
  },
  {
    title: 'Run the tile cache benchmark across every zoom level', aiTitle: 'Tile cache benchmark by zoom level', project: P.atlas, branch: 'feat/offline-maps', daysAgo: 5, hour: 8, calls: 420,
    context: 90_000,
    agents: [{ type: 'general-purpose', calls: 620, description: 'Benchmark every zoom level' }],
  },
  { title: 'Plan the onboarding tour copy', project: P.atlas, branch: 'main', daysAgo: 4, hour: 10, calls: 70, label: { key: 'onboarding-tour', name: 'Onboarding tour' } },
  { title: 'Export invoices as CSV', project: P.atlas, branch: 'feat/billing-export', daysAgo: 3, hour: 11, calls: 150, commits: ['feat: invoice CSV export'] },
  { title: 'Address review notes on the offline PR', project: P.atlas, branch: 'feat/offline-maps', daysAgo: 2, hour: 16, calls: 80, commits: ['fix: evict the oldest tiles first'] },
  { title: 'Add currency formatting to the invoice export', project: P.atlas, branch: 'feat/billing-export', daysAgo: 1, hour: 15, calls: 120, webSearch: 4, commits: ['feat: format amounts by currency'] },
  { title: 'Tighten the offline tile eviction', project: P.atlas, branch: 'feat/offline-maps', daysAgo: 0, hour: 0, calls: 70, unscanned: true, endsAgoMin: 1 },

  // fernwood/lanterns
  { title: 'Draft the config schema v2', project: P.lanterns, branch: 'feat/config-schema', daysAgo: 36, hour: 10, calls: 140, commits: ['feat: config schema v2', 'docs: migration notes'] },
  { title: 'Release notes for 2.3', project: P.lanterns, branch: 'main', daysAgo: 55, hour: 16, calls: 50, model: SONNET, commits: ['docs: 2.3 release notes'] },
  { title: 'Load plugins from a manifest file', project: P.lanterns, branch: 'feat/plugin-loader', daysAgo: 19, hour: 13, calls: 180, commits: ['feat: plugin manifest loader'] },
  { title: 'Test the plugin loader on Windows paths', project: P.lanterns, branch: 'feat/plugin-loader', daysAgo: 17, hour: 10, calls: 100, commits: ['fix: drive letters in plugin paths'] },
  { title: null, project: P.lanterns, branch: 'main', daysAgo: 11, hour: 17, calls: 40 },
  { title: 'Refresh the getting-started guide', project: P.lanterns, branch: 'docs/getting-started', daysAgo: 8, hour: 11, calls: 70, model: SONNET, commits: ['docs: rewrite getting started'] },
  { title: 'Add a --dry-run flag to lanterns sync', project: P.lanterns, branch: 'feat/dry-run', daysAgo: 0, hour: 0, calls: 35, unscanned: true },

  // local/field-notes: commits, but no GitHub remote
  { title: 'Organize the field-notes index', project: P.fieldNotes, branch: 'main', daysAgo: 13, hour: 20, calls: 60, model: SONNET, commits: ['index by season'] },
  { title: 'Add tags to field notes', project: P.fieldNotes, branch: 'feat/tags', daysAgo: 4, hour: 19, calls: 55, model: SONNET, commits: ['tags in front matter'] },

  // Hidden by the demo's settings
  { title: 'Prototype the garden planner', project: P.garden, branch: 'feat/planner', daysAgo: 6, hour: 21, calls: 90, commits: ['planner grid'] },

  // No repo
  { title: 'Try a quick tile compression script', project: P.scratch, branch: null, daysAgo: 9, hour: 12, calls: 25, model: HAIKU },
  { title: 'Check what a 1-hour cache write costs', project: P.scratch, branch: null, daysAgo: 2, hour: 12, calls: 15, hourCache: true },
  { title: 'Turn my recipe notes into a shopping list', project: P.recipes, branch: null, daysAgo: 15, hour: 19, calls: 20, model: SONNET },
];

// Everyday upkeep on the main lines, most days, so the trend reads like a
// working month rather than a few bursts.
const UPKEEP_TITLES = [
  'Triage the issue queue', 'Review an open pull request', 'Fix a flaky test', 'Update the changelog',
  'Answer a question about the API', 'Tidy the CI config', 'Read through an error report', 'Rename a confusing helper',
];
for (let d = 58; d >= 1; d--) {
  // A fixed pattern: no upkeep on about one day in three, and a day off each
  // week. The day off is never today's weekday, so Today has usual days to
  // compare against.
  if (d % 3 === 1 || (d + 1) % 7 === 0) continue;
  const project = d % 2 === 0 ? P.atlas : P.lanterns;
  SESSIONS.push({
    title: UPKEEP_TITLES[d % UPKEEP_TITLES.length]!, project, branch: 'main', daysAgo: d, hour: 8 + (d % 5),
    calls: 45 + ((d * 7) % 41), model: d % 4 === 0 ? SONNET : OPUS,
    // Two days ago, "Fix a flaky test" ran the failing test over and over.
    ...(d === 2 ? { loop: 50 } : {}),
  });
}

// Running now, appended last so the sessions above keep their random draws:
// a statusline-reported cache, a parent whose cache lapsed while its subagent
// works, a 1-hour cache keeping a quiet session warm, and a hidden project.
SESSIONS.push(
  { title: 'Draft the 2.4 release notes', project: P.lanterns, branch: 'main', daysAgo: 0, hour: 0, calls: 20, model: SONNET, endsAgoMin: 2 },
  {
    title: 'Trace the double sync retry', project: P.lanterns, branch: 'fix/sync-retry', daysAgo: 0, hour: 0, calls: 25, endsAgoMin: 1,
    agents: [{ type: 'Explore', calls: 14, description: 'Find every caller of sync()', tail: true }],
  },
  { title: 'Profile the tile decoder', project: P.scratch, branch: null, daysAgo: 0, hour: 0, calls: 30, hourCache: true, endsAgoMin: 40 },
  { title: 'Water the planner seedlings', project: P.garden, branch: 'feat/planner', daysAgo: 0, hour: 0, calls: 10, endsAgoMin: 1 },
);

// Mechanical waste for Worth a look, appended last for the same reason:
// sessions left idle between meetings, so the cache is written again after
// each pause (a cache-rebuild finding), and everyday subagent runs that the
// benchmark's runaway subagent is measured against.
SESSIONS.push(
  {
    title: 'Review open pull requests between meetings', project: P.atlas, branch: 'main', daysAgo: 1, hour: 9, calls: 110, pause: 5,
    agents: [{ type: 'general-purpose', calls: 24, description: 'Check the review notes against the tests' }],
  },
  {
    title: 'Answer support questions through the afternoon', project: P.lanterns, branch: 'main', daysAgo: 5, hour: 13, calls: 90, pause: 3,
    agents: [{ type: 'general-purpose', calls: 18, description: 'Collect the open support threads' }],
  },
);

/** The session the demo's statusline "reported" on: see demoCacheReports. */
export const DEMO_REPORTED_SESSION_TITLE = 'Draft the 2.4 release notes';

// Copilot CLI turns on atlas: [days ago, branch, turns].
const COPILOT: Array<[number, string, number]> = [
  [13, 'feat/saved-searches', 12],
  [11, 'feat/saved-searches', 9],
  [6, 'feat/offline-maps', 14],
  [1, 'feat/billing-export', 8],
];

// mulberry32: small, fast and the same everywhere.
function generator(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

type Ev = CostedRow & {
  id: string;
  session_id: string;
  repo: string | null;
  branch: string | null;
  project_dir: string | null;
  source: string;
  agent_id: string | null;
  agent_type: string | null;
  workflow_id: string | null;
  estimated_cost_usd: number;
  tool_outcome?: number | null;
  tool_error_sig?: string | null;
};

// Turns: the prompts typed in each session after its first. Main-thread calls
// per turn cycle through these lengths, and a pause or a night away always
// starts a new turn, with one of the RESUME prompts. Nothing here draws from
// the seeded sequence, so no figure moves.
const TURN_LENGTHS = [9, 14, 6, 11, 17, 8, 12, 5, 15, 10];
const FOLLOW_UPS = [
  'Run the tests again and fix what fails',
  'Use the existing helper rather than a new one',
  'Show me the diff before you commit',
  'Now the edge case with an empty list',
  'Why did that test flake? Make it deterministic',
  'Rename it to match the rest of the module',
  'Commit this with a clear message',
  'Check the build from a clean checkout',
  'Keep going',
  'Add a test for the error path',
  'Tidy the log output while you are there',
  'Write the PR description',
];
const RESUME = ['Back now: pick up where we left off', "Morning. Where were we? Carry on with the next step", 'Back from lunch: finish the size setting'];

export type DemoSummary = { sessions: number; events: number; usd: number };

/** Fill an empty, migrated database with the demo ledger. */
export function seedDemoLedger(db: DatabaseType.Database, opts: { now?: Date } = {}): DemoSummary {
  const now = opts.now ?? new Date();
  const rand = generator(20261211);
  const pick = (lo: number, hi: number) => Math.round(lo + rand() * (hi - lo));
  const hex = (n: number) => Array.from({ length: n }, () => '0123456789abcdef'[Math.floor(rand() * 16)]).join('');
  const uuid = () => `${hex(8)}-${hex(4)}-4${hex(3)}-a${hex(3)}-${hex(12)}`;
  const msgId = () => `msg_01${Array.from({ length: 22 }, () => BASE62[Math.floor(rand() * 62)]).join('')}`;
  const localAt = (daysAgo: number, hour: number, minute = 0) =>
    new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo, hour, minute);
  const book = bundledRateBook();
  const nowMs = now.getTime();

  const events: Ev[] = [];
  const insertSession = db.prepare(
    `INSERT INTO sessions (session_id, title, project_dir, first_seen_at, last_seen_at, feature_override, feature_override_name, ai_title)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const insertTurn = db.prepare(`INSERT INTO session_turns (session_id, prompt_id, at, prompt) VALUES (?, ?, ?, ?)`);
  const insertAgent = db.prepare(`INSERT INTO agents (agent_id, session_id, workflow_id, agent_type, description) VALUES (?, ?, ?, ?, ?)`);
  const insertCommit = db.prepare(
    `INSERT INTO session_commits (session_id, commit_sha, subject, authored_at, author_email, branch, repo, link_source)
     VALUES (?, ?, ?, ?, 'demo@example.com', ?, ?, 'branch')`
  );
  const insertSignal = db.prepare(`INSERT OR IGNORE INTO session_git_signals (session_id, kind, value, first_at, last_at) VALUES (?, ?, ?, ?, ?)`);
  const insertScan = db.prepare(`INSERT INTO session_commit_scans (session_id, scanned_at, last_seen_at, signals_key, version) VALUES (?, ?, ?, '', ?)`);
  const insertPr = db.prepare(
    `INSERT INTO session_prs (session_id, repo, pr_number, pr_title, pr_url, pr_state, head_branch, merged_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  );

  const prOf = (s: Session) => PRS.find((p) => p.project === s.project && p.branch === s.branch);

  const tx = db.transaction(() => {
    for (const [si, s] of SESSIONS.entries()) {
      const sessionId = uuid();
      const model = s.model ?? OPUS;
      const calls = Math.round(s.calls * CALL_SCALE);
      const agents = (s.agents ?? []).map((a) => ({ ...a, calls: Math.round(a.calls * CALL_SCALE), id: hex(17) }));
      const total = calls + agents.reduce((n, a) => n + a.calls, 0);

      // Seconds between calls. Today's sessions end a few minutes before now,
      // squeezed if needed to start after midnight.
      let gap = 22;
      let start: number;
      if (s.daysAgo === 0) {
        const jitter = pick(2, 9); // drawn either way, to keep later draws stable
        const end = nowMs - (s.endsAgoMin ?? jitter) * 60_000;
        const midnight = localAt(0, 0, 5).getTime();
        // 1.3: the random spacing below can run long.
        gap = Math.min(gap, Math.max(2, (end - midnight) / 1000 / total / 1.3));
        start = end - total * gap * 1000 * 1.3;
      } else {
        start = localAt(s.daysAgo, s.hour, pick(0, 40)).getTime();
      }

      // The main thread, with each agent's calls run as a block partway in.
      type Slot = { agent: (typeof agents)[number] | null };
      const slots: Slot[] = Array.from({ length: calls }, () => ({ agent: null }));
      agents.forEach((a, i) => {
        const at = a.tail ? slots.length : Math.floor((calls * (i + 1)) / (agents.length + 2));
        slots.splice(at, 0, ...Array.from({ length: a.calls }, () => ({ agent: a })));
      });

      let t = start;
      let context = s.context ?? pick(30_000, 60_000);
      const agentContext = new Map<string, number>();
      const pauseAt = new Set<number>();
      if (s.pause === true) pauseAt.add(Math.floor(slots.length * 0.6));
      for (let p = 1; typeof s.pause === 'number' && p <= s.pause; p++) {
        // On main-thread calls, like the overnight rebuild below.
        const from = Math.floor((slots.length * p) / (s.pause + 1));
        pauseAt.add(slots.findIndex((sl, i) => i >= from && !sl.agent));
      }
      // On a main-thread call, so the rebuild is the whole prompt, not a subagent's.
      const overnightAt = s.overnight ? slots.findIndex((sl, i) => i >= Math.floor(slots.length * 0.45) && !sl.agent) : -1;
      const fastFrom = s.fast ? slots.length - s.fast : Infinity;
      const searchAt = new Set(Array.from({ length: s.webSearch ?? 0 }, (_, i) => Math.floor((slots.length * (i + 1)) / ((s.webSearch ?? 0) + 1))));
      // The same test, now and then with a flag added; draws nothing, so no figure moves.
      const loopFrom = s.loop ? Math.floor(slots.length * 0.4) : -1;
      const loopSig = (k: number) => toolSignature('Bash', { command: `npm test -- tiles.spec.ts${k % 5 === 4 ? ' --runInBand' : ''}` });
      const mine: Ev[] = [];
      slots.forEach((slot, i) => {
        t += (gap * (0.4 + rand() * 1.2)) * 1000;
        let rebuild = false;
        if (pauseAt.has(i)) {
          t += 22 * 60_000; // past the 5-minute cache: the next call writes it all again
          rebuild = true;
        }
        if (i === overnightAt) {
          t += 15 * 3_600_000;
          rebuild = true;
        }
        const a = slot.agent;
        let ctx: number;
        if (a) {
          ctx = (agentContext.get(a.id) ?? pick(8_000, 14_000)) + pick(600, 2_400);
          agentContext.set(a.id, Math.min(ctx, 160_000));
        } else {
          // Past 200k a prompt is billed at the long-context rate.
          context = Math.min(context + pick(600, 3_200), s.context ? 236_000 : 190_000);
          ctx = context;
        }
        const output = a ? pick(300, 2_400) : pick(400, 6_000);
        const write = rebuild ? ctx : pick(800, 9_000);
        const hour = s.hourCache && i % 3 === 0 ? write : 0;
        const ev: Ev = {
          id: msgId(),
          session_id: sessionId,
          timestamp: new Date(t).toISOString(),
          model: a?.type === 'Explore' ? HAIKU : model,
          input_tokens: pick(1, 40),
          output_tokens: output,
          cache_write_tokens: write,
          cache_write_1h_tokens: hour,
          cache_read_tokens: rebuild ? 0 : ctx,
          speed: i >= fastFrom ? 'fast' : null,
          inference_geo: null,
          web_search_requests: searchAt.has(i) ? 1 : 0,
          refusal_category: null,
          iterations_json: null,
          estimated_cost_usd: 0,
          repo: s.project.repo,
          branch: s.branch,
          project_dir: s.project.dir,
          source: 'jsonl',
          agent_id: a ? a.id : null,
          agent_type: a ? a.type : null,
          workflow_id: a?.workflow ?? null,
        };
        ev.estimated_cost_usd = costOfRow(ev, book);
        if (!a && loopFrom >= 0 && i >= loopFrom && i < loopFrom + s.loop!) {
          ev.tool_outcome = 1;
          ev.tool_error_sig = loopSig(i - loopFrom);
        }
        mine.push(ev);
      });
      // Land the last call exactly where asked (the spacing above runs short).
      if (s.endsAgoMin !== undefined) {
        const shift = nowMs - s.endsAgoMin * 60_000 - Date.parse(mine[mine.length - 1]!.timestamp);
        for (const ev of mine) ev.timestamp = new Date(Date.parse(ev.timestamp) + shift).toISOString();
      }
      events.push(...mine);

      const first = mine[0]!.timestamp;
      const last = mine[mine.length - 1]!.timestamp;
      insertSession.run(sessionId, s.title, s.project.dir, first, last, s.label?.key ?? null, s.label?.name ?? null, s.aiTitle ?? null);

      // The prompts, each typed a moment before the main-thread call that
      // starts its turn. An untitled session has none on record.
      if (s.title) {
        let mainSeen = 0;
        let next = 0;
        let k = 0;
        slots.forEach((slot, i) => {
          if (slot.agent) return;
          const resumed = pauseAt.has(i) || i === overnightAt;
          if (mainSeen === next || resumed) {
            const at = Date.parse(mine[i]!.timestamp);
            const before = i > 0 ? Date.parse(mine[i - 1]!.timestamp) : at - 8_000;
            const text = k === 0
              ? (s.prompt ?? s.title)
              : resumed
                ? RESUME[(si + k) % RESUME.length]!
                : FOLLOW_UPS[(si * 7 + k * 3) % FOLLOW_UPS.length]!;
            insertTurn.run(sessionId, `demo-prompt-${k}`, new Date(at - Math.min(4_000, (at - before) / 2)).toISOString(), text);
            next = mainSeen + TURN_LENGTHS[(si + k) % TURN_LENGTHS.length]!;
            k++;
          }
          mainSeen++;
        });
      }
      for (const a of agents) insertAgent.run(a.id, sessionId, a.workflow ?? null, a.type, a.description);
      insertSignal.run(sessionId, 'cwd', s.project.dir, first, last);
      if (s.branch) insertSignal.run(sessionId, 'branch', s.branch, first, last);

      (s.commits ?? []).forEach((subject, i) => {
        const at = mine[Math.floor((mine.length * (i + 1)) / ((s.commits?.length ?? 0) + 1))]!.timestamp;
        insertCommit.run(sessionId, hex(40), subject, new Date(Date.parse(at) + 40_000).toISOString(), s.branch, s.project.repo);
      });
      const reverted = PRS.find((p) => p.project === s.project && p.number === s.reverts);
      if (reverted && s.project.repo) {
        insertCommit.run(
          sessionId,
          `5e7e47${String(reverted.number).padStart(34, '0')}`,
          `Revert "Merge pull request #${reverted.number} from ${s.project.repo}/${reverted.branch}"`,
          new Date(Date.parse(last) + 60_000).toISOString(),
          s.branch,
          s.project.repo
        );
      }
      if (!s.unscanned) insertScan.run(sessionId, new Date(Date.parse(last) + 10 * 60_000).toISOString(), last, COMMIT_SCAN_VERSION);

      const pr = prOf(s);
      if (pr && s.project.repo) {
        const merged = pr.mergedDaysAgo === null ? null : localAt(pr.mergedDaysAgo, 11, 20).toISOString();
        insertPr.run(sessionId, s.project.repo, pr.number, pr.title, `https://github.com/${s.project.repo}/pull/${pr.number}`, merged ? 'merged' : 'open', pr.branch, merged);
      }
    }

    // Copilot CLI turns: Copilot's own sessions, priced by GitHub's rates.
    for (const [daysAgo, branch, turns] of COPILOT) {
      // Plain UUIDs and copilot:<session>:<row> event ids, as Copilot ingest writes them.
      const sessionId = uuid();
      let t = localAt(daysAgo, 16, pick(0, 50)).getTime();
      for (let i = 0; i < turns; i++) {
        t += pick(40, 160) * 1000;
        const input = pick(20_000, 90_000);
        const cacheRead = Math.floor(input * 0.6);
        const output = pick(200, 1_800);
        const ev: Ev = {
          id: `copilot:${sessionId}:${i + 1}`, session_id: sessionId, timestamp: new Date(t).toISOString(), model: 'gpt-5.5',
          input_tokens: input, output_tokens: output, cache_write_tokens: 0, cache_write_1h_tokens: 0, cache_read_tokens: cacheRead,
          speed: null, inference_geo: null, web_search_requests: 0, refusal_category: null, iterations_json: null,
          estimated_cost_usd: copilotCostUsd({ model: 'gpt-5.5', inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, cacheWriteTokens: 0 }),
          repo: P.atlas.repo, branch, project_dir: P.atlas.dir, source: 'copilot', agent_id: null, agent_type: null, workflow_id: null,
        };
        events.push(ev);
      }
    }

    // A session the hook saw with no folder or repo: the "Untracked" bucket.
    {
      const sessionId = uuid();
      let t = localAt(3, 7, 12).getTime();
      for (let i = 0; i < 40; i++) {
        t += pick(20, 70) * 1000;
        const ev: Ev = {
          id: msgId(), session_id: sessionId, timestamp: new Date(t).toISOString(), model: OPUS,
          input_tokens: pick(1, 30), output_tokens: pick(400, 4_000), cache_write_tokens: pick(800, 6_000), cache_write_1h_tokens: 0,
          cache_read_tokens: 30_000 + i * 1_500, speed: null, inference_geo: null, web_search_requests: 0, refusal_category: null,
          iterations_json: null, estimated_cost_usd: 0, repo: null, branch: null, project_dir: null, source: 'hook',
          agent_id: null, agent_type: null, workflow_id: null,
        };
        ev.estimated_cost_usd = costOfRow(ev, book);
        events.push(ev);
      }
    }

    const insertEvent = db.prepare(
      `INSERT INTO usage_events (id, session_id, timestamp, repo, branch, model, input_tokens, output_tokens, cache_read_tokens,
         cache_write_tokens, cache_write_1h_tokens, estimated_cost_usd, source, project_dir, speed, inference_geo,
         web_search_requests, refusal_category, iterations_json, agent_id, agent_type, workflow_id, tool_outcome, tool_error_sig)
       VALUES (@id, @session_id, @timestamp, @repo, @branch, @model, @input_tokens, @output_tokens, @cache_read_tokens,
         @cache_write_tokens, @cache_write_1h_tokens, @estimated_cost_usd, @source, @project_dir, @speed, @inference_geo,
         @web_search_requests, @refusal_category, @iterations_json, @agent_id, @agent_type, @workflow_id, @tool_outcome, @tool_error_sig)`
    );
    for (const e of events) insertEvent.run({ tool_outcome: null, tool_error_sig: null, ...e });

    // What enrichment would have found: PR titles on the work units, and
    // which branches merged.
    const insertUnit = db.prepare(
      `INSERT INTO work_units (id, repo, branch, pr_number, pr_title, pr_labels, feature_key, feature_name, status, first_seen_at, last_seen_at, github_enriched_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const insertMerge = db.prepare(`INSERT INTO branch_merges (repo, branch, merged_at, source_sha, detected_at) VALUES (?, ?, ?, ?, ?)`);
    for (const pr of PRS) {
      const repo = pr.project.repo!;
      const span = events.filter((e) => e.repo === repo && e.branch === pr.branch).map((e) => e.timestamp).sort();
      const merged = pr.mergedDaysAgo === null ? null : localAt(pr.mergedDaysAgo, 11, 20).toISOString();
      // Named the way enrichment names it, by the attribution chain.
      const named = attribute({ repo, branch: pr.branch, prTitle: pr.title, prLabels: pr.labels });
      insertUnit.run(`wu-${repo}-${pr.branch}`, repo, pr.branch, pr.number, pr.title, JSON.stringify(pr.labels), named.featureKey, named.featureName,
        merged ? 'merged' : 'active', span[0] ?? merged, span[span.length - 1] ?? merged, now.toISOString());
      if (merged) insertMerge.run(repo, pr.branch, merged, hex(40), merged);
    }
    // The last PR lookup ran an hour ago, with a token.
    recordPrLookup(db, { at: new Date(nowMs - 55 * 60_000).toISOString(), token: true });
  });
  tx();

  seedLimitReadings(db, now);
  const usd = events.reduce((n, e) => n + e.estimated_cost_usd, 0);
  return { sessions: SESSIONS.length + COPILOT.length, events: events.length, usd: Math.round(usd * 100) / 100 };
}

/**
 * After the demo's one rollup, give its findings the history a daemon would
 * have built up, so Worth a look shows each state: first seen on their own
 * day rather than all at once, the oldest dismissed, one snoozed, the cache
 * rebuilds reopened after they settled, and the biggest day raised to high.
 */
export function seedDemoFindingStates(db: DatabaseType.Database, now: Date = new Date()): void {
  const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const day = 86_400_000;
  const nowMs = now.getTime();
  const tx = db.transaction(() => {
    // Seen on the evening of its own day; rolling findings three days ago.
    db.prepare(
      `UPDATE anomalies SET first_seen_at = CASE
         WHEN kind IN ('burning_feature', 'cache_rebuild') THEN ?
         ELSE strftime('%Y-%m-%dT%H:%M:%SZ', date || ' 20:00:00', 'utc') END`
    ).run(iso(nowMs - 3 * day));
    const spikes = db.prepare(`SELECT id FROM anomalies WHERE kind = 'spike_day' ORDER BY date`).all() as Array<{ id: number }>;
    if (spikes.length >= 3) {
      db.prepare(`UPDATE anomalies SET dismissed_at = ? WHERE id = ?`).run(iso(nowMs - 20 * day), spikes[0]!.id);
      db.prepare(`UPDATE anomalies SET snoozed_until = ? WHERE id = ?`).run(iso(nowMs + 3 * day), spikes[1]!.id);
    }
    const biggest = db.prepare(`SELECT id, first_seen_at AS seen FROM anomalies WHERE kind = 'spike_day' AND severity = 'high' ORDER BY amount DESC LIMIT 1`).get() as
      | { id: number; seen: string }
      | undefined;
    if (biggest) db.prepare(`UPDATE anomalies SET raised_at = ? WHERE id = ?`).run(iso(Date.parse(biggest.seen) + 2 * 3_600_000), biggest.id);
    db.prepare(`UPDATE anomalies SET first_seen_at = ?, reopened_at = ? WHERE kind = 'cache_rebuild'`).run(iso(nowMs - 12 * day), iso(nowMs - day));
    // The retry loop, first seen the evening it ran.
    const loopEvening = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 2, 20).getTime();
    db.prepare(`UPDATE anomalies SET first_seen_at = ? WHERE kind = 'retry_loop'`).run(iso(loopEvening));
    // One fresh change for the menu bar to notify about: a feature whose
    // burn grew three hours ago.
    db.prepare(`UPDATE anomalies SET raised_at = ? WHERE kind = 'burning_feature' AND feature_key = 'offline-maps'`)
      .run(iso(nowMs - 3 * 3_600_000));
  });
  tx();
}

// The weekly limit resets this long after `now`.
const RESET_IN_MS = 1.6 * 86_400_000;
const WEEK_MS = 7 * 86_400_000;

function currentReset(now: Date): string {
  return new Date(Math.round((now.getTime() + RESET_IN_MS) / 3_600_000) * 3_600_000).toISOString();
}

/**
 * Readings of the weekly limit every two hours for the past six weeks, as
 * the daemon would have stored them. They follow the ledger's own Claude
 * Code spend, so the meter audit lines up, at a rate that puts this week on
 * course to run out a little before it resets.
 */
function seedLimitReadings(db: DatabaseType.Database, now: Date): void {
  const resets = Date.parse(currentReset(now));
  const spendBetween = db.prepare(
    `SELECT COALESCE(SUM(estimated_cost_usd), 0) AS usd FROM usage_events WHERE source = 'jsonl' AND timestamp >= ? AND timestamp < ?`
  );
  const spend = (a: number, b: number) => (spendBetween.get(new Date(a).toISOString(), new Date(b).toISOString()) as { usd: number }).usd;
  // Points of the weekly limit per dollar of Claude Code spend, set so this
  // week stands at 84% with a day and a half to go.
  const weekStart = resets - WEEK_MS;
  const perUsd = 84 / Math.max(1, spend(weekStart, now.getTime()));
  const claudeCodeShare = 86;
  for (let w = 5; w >= 0; w--) {
    const end = resets - w * WEEK_MS;
    const begin = end - WEEK_MS;
    const times: number[] = [];
    for (let t = begin + 2 * 3_600_000; t <= Math.min(end, now.getTime()); t += 2 * 3_600_000) times.push(t);
    // And one just now, as the running daemon would have: the sessions still
    // going are part of this week's figure.
    if (w === 0) times.push(now.getTime());
    for (const t of times) {
      const pct = Math.min(100, Math.round(spend(begin, t) * perUsd * 10) / 10);
      recordLimitReadings(db, limitsAt(new Date(t), new Date(end).toISOString(), pct, claudeCodeShare));
    }
  }
}

function limitsAt(at: Date, weeklyResetsAt: string, weeklyPct: number, claudeCodeShare: number): ClaudeLimits {
  return {
    plan: DEMO_PLAN,
    session: { label: 'Current session', pct: 38, resetsAt: new Date(at.getTime() + 2.2 * 3_600_000).toISOString(), severity: 'normal' },
    weekly: { label: 'Weekly · all models', pct: weeklyPct, resetsAt: weeklyResetsAt, severity: weeklyPct >= 80 ? 'warning' : 'normal' },
    models: [{ label: 'Fable', pct: Math.round(weeklyPct * 0.3), resetsAt: weeklyResetsAt, severity: 'normal' }],
    credits: { enabled: true, usedUsd: 0, limitUsd: 50, pct: 0, currency: 'USD', disabledReason: null },
    breakdown: [
      { key: 'claude_code', label: 'Claude Code', pct: claudeCodeShare },
      { key: 'chat', label: 'Chat', pct: 100 - claudeCodeShare },
    ],
    fetchedAt: at.toISOString(),
    stale: false,
    note: null,
  };
}

/** The limits the demo's menu bar and statusline see, with the weekly forecast. */
export function demoLimits(db: DatabaseType.Database, nowMs: number = Date.now()): LimitsWithForecast {
  const latest = db
    .prepare(`SELECT pct, resets_at AS resetsAt FROM limit_readings WHERE window = 'weekly' ORDER BY fetched_at DESC LIMIT 1`)
    .get() as { pct: number; resetsAt: string } | undefined;
  const now = new Date(nowMs);
  const limits = limitsAt(now, latest?.resetsAt ?? currentReset(now), latest?.pct ?? 0, 86);
  return withWeeklyForecast(db, limits, nowMs);
}

// The calls the demo's transcripts hold: every call of each session last seen
// in the past TRANSCRIPT_DAYS. A session that began before that comes whole,
// so its first calls are older than the window.
const TRANSCRIPT_CALLS = `FROM usage_events e JOIN sessions s ON s.session_id = e.session_id
        WHERE e.source = 'jsonl' AND s.last_seen_at >= ?`;

function transcriptSince(now: Date): string {
  return new Date(now.getTime() - TRANSCRIPT_DAYS * 86_400_000).toISOString();
}

/** The calls, cost and sessions writeDemoTranscripts writes at `now`: what reading them back must give. */
export function demoTranscriptTotals(db: DatabaseType.Database, now: Date = new Date()): { calls: number; usd: number; sessions: number } {
  return db
    .prepare(
      `SELECT COUNT(*) AS calls, COALESCE(SUM(e.estimated_cost_usd), 0) AS usd, COUNT(DISTINCT e.session_id) AS sessions
         ${TRANSCRIPT_CALLS}`
    )
    .get(transcriptSince(now)) as { calls: number; usd: number; sessions: number };
}

/**
 * Claude Code transcripts for the demo's recent sessions, under
 * `<claudeDir>/projects`, the way Claude Code lays them out. Older sessions
 * get none, as if cleanup had removed them. Returns the files written.
 */
export function writeDemoTranscripts(
  db: DatabaseType.Database,
  claudeDir: string,
  opts: { now?: Date; mtimes?: boolean } = {}
): number {
  const now = opts.now ?? new Date();
  const rows = db
    .prepare(
      `SELECT e.id, e.session_id AS sessionId, e.timestamp, e.model, e.input_tokens AS input, e.output_tokens AS output,
              e.cache_write_tokens AS write, e.cache_write_1h_tokens AS write1h, e.cache_read_tokens AS read,
              e.agent_id AS agentId, e.workflow_id AS workflowId, e.branch, e.project_dir AS dir, s.title,
              e.speed, e.web_search_requests AS searches
         ${TRANSCRIPT_CALLS}
        ORDER BY e.timestamp`
    )
    .all(transcriptSince(now)) as Array<{
    id: string; sessionId: string; timestamp: string; model: string; input: number; output: number; write: number;
    write1h: number; read: number; agentId: string | null; workflowId: string | null; branch: string | null; dir: string;
    title: string | null; speed: string | null; searches: number;
  }>;

  const files = new Map<string, string[]>();
  const lastAt = new Map<string, string>();
  const TOOLS = ['Read', 'Grep', 'Edit', 'Bash', 'Glob'];
  rows.forEach((r, i) => {
    const folder = join(claudeDir, 'projects', r.dir.replace(/[^A-Za-z0-9]/g, '-'));
    const file = r.agentId
      ? join(folder, r.sessionId, 'subagents', ...(r.workflowId ? ['workflows', r.workflowId] : []), `agent-${r.agentId}.jsonl`)
      : join(folder, `${r.sessionId}.jsonl`);
    let lines = files.get(file);
    if (!lines) {
      lines = [];
      files.set(file, lines);
      if (!r.agentId) {
        lines.push(JSON.stringify({ type: 'user', sessionId: r.sessionId, timestamp: r.timestamp, cwd: r.dir, gitBranch: r.branch ?? undefined, message: { role: 'user', content: r.title ?? 'Pick up where we left off.' } }));
      }
    }
    lastAt.set(file, r.timestamp);
    const tool = TOOLS[i % TOOLS.length]!;
    const content = i % 4 === 0
      ? [{ type: 'text', text: 'Done. The change is in place and the tests pass.' }]
      : [{ type: 'tool_use', id: `toolu_demo_${i}`, name: tool, input: tool === 'Bash' ? { command: 'npm test' } : { file_path: `${r.dir}/src/index.ts` } }];
    lines.push(JSON.stringify({
      type: 'assistant',
      sessionId: r.sessionId,
      uuid: `demo-${i}`,
      timestamp: r.timestamp,
      cwd: r.dir,
      gitBranch: r.branch ?? undefined,
      ...(r.agentId ? { isSidechain: true, agentId: r.agentId } : {}),
      message: {
        id: r.id,
        type: 'message',
        role: 'assistant',
        model: r.model,
        content,
        usage: {
          input_tokens: r.input,
          output_tokens: r.output,
          cache_creation_input_tokens: r.write,
          cache_read_input_tokens: r.read,
          cache_creation: { ephemeral_5m_input_tokens: r.write - r.write1h, ephemeral_1h_input_tokens: r.write1h },
          ...(r.searches ? { server_tool_use: { web_search_requests: r.searches } } : {}),
          ...(r.speed ? { speed: r.speed } : {}),
        },
      },
    }));
  });
  for (const [file, lines] of files) {
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, lines.join('\n') + '\n');
    // As if Claude Code wrote each file at its last call: the first run picks
    // the last week's files by modification time.
    const at = lastAt.get(file);
    if (opts.mtimes && at) utimesSync(file, new Date(at), new Date(at));
  }
  return files.size;
}

/**
 * What the demo's statusline "said" about one session's cache, so "Running
 * now" shows a reported countdown beside the inferred ones. The real daemon
 * keeps these in memory from POST /api/statusline.
 */
export function demoCacheReports(db: DatabaseType.Database, nowMs: number = Date.now()): Map<string, CacheReport> {
  const last = db
    .prepare(
      `SELECT e.session_id AS id, e.timestamp AS at, e.input_tokens + e.cache_read_tokens + e.cache_write_tokens AS prompt
         FROM usage_events e JOIN sessions s ON s.session_id = e.session_id
        WHERE s.title = ? AND e.agent_id IS NULL ORDER BY e.timestamp DESC LIMIT 1`
    )
    .get(DEMO_REPORTED_SESSION_TITLE) as { id: string; at: string; prompt: number } | undefined;
  const reports = new Map<string, CacheReport>();
  if (!last) return reports;
  const expires = Date.parse(last.at) + 5 * 60_000;
  reports.set(last.id, {
    receivedAt: Math.max(nowMs, Date.parse(last.at)), ttl: '5m', warm: expires > nowMs,
    expiresAt: new Date(expires).toISOString(), recacheTokens: last.prompt,
  });
  return reports;
}
