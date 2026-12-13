// A made-up history the size of a year of heavy use, for the footprint
// check: the demo ledger is a few thousand calls, and a daemon that redid
// every date on each rollup looked fine on it. This writes ~380,000 calls
// over 365 days, ~76,000 of them in the last 30 (the window the findings
// read), with what the rollup and its findings read: repos and branches
// with their work units, subagents and Workflow runs, cache reads and
// writes, failed tool calls, and commits linked to sessions. A full
// rebuild's cost grows with the whole history, and a rollup of the dates
// one turn touched doesn't, so at this size the check tells them apart.
//
// It also holds one long PR (LARGE_PR), worked on and committed to from
// every recent session on a feature branch, ~49,500 calls in all: a real
// PR's page reads that many when long sessions build it, and the daemon
// opens it in the footprint check to show what such a page costs.
//
// Deterministic (no randomness), every name made up, every cost priced by
// the rate book as ingest would price it.

import type DatabaseType from 'better-sqlite3';
import { loadRateBook } from '../db/model-rates.js';
import { costOfRow, repriceUsageEvents } from '../db/reprice.js';

export type LargeHistoryShape = {
  days: number;
  /** The most recent days, which get recentSessions a day; the rest get olderSessions. */
  recentDays: number;
  recentSessions: number;
  olderSessions: number;
  callsPerSession: number;
};

/** 378,000 calls: 30 days × 17 sessions + 335 days × 6, at 150 calls each. */
export const LARGE_HISTORY: LargeHistoryShape = {
  days: 365,
  recentDays: 30,
  recentSessions: 17,
  olderSessions: 6,
  callsPerSession: 150,
};

/**
 * The long PR, with a commit from each session that worked on it. Merged an
 * hour before the history ends: commits count toward a PR only once it merged.
 */
export const LARGE_PR = { repo: 'demo/atlas', number: 1, branch: 'feat/long-haul', title: 'Made-up long-running work' } as const;

const REPOS = ['atlas', 'lanterns', 'field-notes', 'harbor', 'orchard', 'quarry', 'meadow', 'beacon'];
const OPUS = 'claude-opus-5-5';
const SONNET = 'claude-sonnet-5-5';
const MINUTE = 60_000;

export type LargeHistorySummary = {
  events: number;
  sessions: number;
  commits: number;
  /** Sessions that worked on the long PR. */
  prSessions: number;
  /** Rows the closing reprice changed: none, when each call was priced as ingest prices it. */
  repriced: number;
};

/**
 * Writes the history into `db` (migrated), ending a little before `now`.
 * Sessions start 8 hours before `now` on each day, half an hour apart, a call
 * every 20 s, so every call is in the past.
 */
export function seedLargeHistory(
  db: DatabaseType.Database,
  opts: { now?: Date; shape?: LargeHistoryShape } = {}
): LargeHistorySummary {
  const now = (opts.now ?? new Date()).getTime();
  const shape = opts.shape ?? LARGE_HISTORY;
  const book = loadRateBook(db);
  const iso = (ms: number) => new Date(ms).toISOString();

  const insertEvent = db.prepare(`
    INSERT INTO usage_events (id, session_id, timestamp, repo, branch, model, input_tokens, output_tokens,
      cache_read_tokens, cache_write_tokens, cache_write_1h_tokens, estimated_cost_usd, source, project_dir,
      agent_id, agent_type, workflow_id, tool_outcome, tool_error_sig)
    VALUES (@id, @session_id, @timestamp, @repo, @branch, @model, @input_tokens, @output_tokens,
      @cache_read_tokens, @cache_write_tokens, 0, @cost, 'jsonl', @project_dir,
      @agent_id, @agent_type, @workflow_id, @tool_outcome, @tool_error_sig)`);
  const insertSession = db.prepare(`
    INSERT OR IGNORE INTO sessions (session_id, title, project_dir, first_seen_at, last_seen_at)
    VALUES (?, ?, ?, ?, ?)`);
  const insertAgent = db.prepare(`
    INSERT OR IGNORE INTO agents (agent_id, session_id, workflow_id, agent_type, description) VALUES (?, ?, ?, ?, ?)`);
  const insertWorkUnit = db.prepare(`
    INSERT OR IGNORE INTO work_units (id, repo, branch, feature_key, feature_name, first_seen_at, last_seen_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const insertCommit = db.prepare(`
    INSERT OR IGNORE INTO session_commits (session_id, commit_sha, subject, authored_at, branch, repo, link_source)
    VALUES (?, ?, ?, ?, ?, ?, 'synthetic')`);
  const insertPr = db.prepare(`
    INSERT OR IGNORE INTO session_prs (session_id, repo, pr_number, pr_title, pr_url, pr_state, head_branch, merged_at)
    VALUES (?, ?, ?, ?, NULL, 'merged', ?, ?)`);
  const prMergedAt = iso(now - 60 * MINUTE);

  let events = 0;
  let sessions = 0;
  let commits = 0;
  let prSessions = 0;
  db.transaction(() => {
    for (let d = shape.days - 1; d >= 0; d--) {
      const perDay = d < shape.recentDays ? shape.recentSessions : shape.olderSessions;
      const dayStart = now - d * 1440 * MINUTE - 8 * 60 * MINUTE;
      for (let s = 0; s < perDay; s++) {
        const sessionId = `large-${d}-${s}`;
        const name = REPOS[(d * 7 + s) % REPOS.length]!;
        const repo = `demo/${name}`;
        const topic = (d + s) % 40;
        const branch = s % 3 === 0 ? 'main' : `feat/topic-${topic}`;
        const projectDir = `/Users/demo/Projects/${name}`;
        const model = s % 4 === 3 ? SONNET : OPUS;
        const start = dayStart + s * 30 * MINUTE;
        const at = (i: number) => start + i * 20_000;
        if (branch !== 'main') {
          insertWorkUnit.run(`large-wu-${name}-${topic}`, repo, branch, `${name}-topic-${topic}`, `${name}: topic ${topic}`, iso(start), iso(at(shape.callsPerSession)));
        }
        insertSession.run(sessionId, `Made-up session ${d}.${s}`, projectDir, iso(start), iso(at(shape.callsPerSession - 1)));
        sessions++;
        for (let i = 0; i < shape.callsPerSession; i++) {
          // Calls 60–99 of every other session are subagents (two of them);
          // calls 100–129 of every fifth are a Workflow run's agents.
          let agentId: string | null = null;
          let workflowId: string | null = null;
          if (s % 2 === 0 && i >= 60 && i < 100) {
            agentId = `${sessionId}-a${Math.floor((i - 60) / 20)}`;
            insertAgent.run(agentId, sessionId, null, 'general-purpose', `Step ${i < 80 ? 'one' : 'two'} of ${name}`);
          } else if (s % 5 === 0 && i >= 100 && i < 130) {
            workflowId = `wf-${sessionId}`;
            agentId = `${sessionId}-w${Math.floor((i - 100) / 10)}`;
            insertAgent.run(agentId, sessionId, workflowId, 'workflow-step', `Workflow step for ${name}`);
          }
          const failed = i % 9 === 4;
          const row = {
            timestamp: iso(at(i)),
            model,
            input_tokens: 6,
            output_tokens: 300 + ((i * 37) % 1500),
            cache_read_tokens: i === 0 ? 0 : 40_000 + ((i * 911) % 100_000),
            cache_write_tokens: i === 0 ? 30_000 : i % 25 === 0 ? 8_000 : 400,
            cache_write_1h_tokens: 0,
            speed: null,
            inference_geo: null,
            web_search_requests: 0,
            refusal_category: null,
            iterations_json: null,
          };
          insertEvent.run({
            ...row,
            id: `${sessionId}-${i}`,
            session_id: sessionId,
            repo,
            branch,
            cost: costOfRow(row, book),
            project_dir: projectDir,
            agent_id: agentId,
            agent_type: agentId ? (workflowId ? 'workflow-step' : 'general-purpose') : null,
            workflow_id: workflowId,
            tool_outcome: failed ? 0 : 1,
            // Some sessions retry the same failing command a few times running.
            tool_error_sig: failed ? (s % 4 === 1 ? 'Bash:npm test exit 1' : `Bash:exit ${i % 3}`) : null,
          });
          events++;
        }
        if (branch !== 'main') {
          for (let k = 0; k < 2; k++) {
            insertCommit.run(sessionId, `${d.toString(16).padStart(4, '0')}${s.toString(16).padStart(2, '0')}${k}abc`, `feat: ${name} topic ${topic}, part ${k + 1}`, iso(at(70 + k * 40)), branch, repo);
            commits++;
          }
          if (d < shape.recentDays) {
            // A recent session on a feature branch also works on the long PR.
            const sha = `${d.toString(16).padStart(4, '0')}${s.toString(16).padStart(2, '0')}fed`;
            insertCommit.run(sessionId, sha, `feat: long-running work, from session ${d}.${s}`, iso(at(140)), LARGE_PR.branch, LARGE_PR.repo);
            insertPr.run(sessionId, LARGE_PR.repo, LARGE_PR.number, LARGE_PR.title, LARGE_PR.branch, prMergedAt);
            commits++;
            prSessions++;
          }
        }
      }
    }
  })();
  // Records the rate book's fingerprint and covers these rows, so the
  // daemon's start has nothing left to reprice. They are priced already.
  const repriced = repriceUsageEvents(db);
  return { events, sessions, commits, prSessions, repriced };
}
