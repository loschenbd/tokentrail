import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type DatabaseType from 'better-sqlite3';
import { _setDbForTest } from '../../src/db/db.js';
import { runRollup } from '../../src/commands/rollup.js';

// A small made-up ledger for the structured-output, FOCUS and MCP tests.
//
//   acme/widgets   feat/alpha  → feature "alpha" (Alpha feature)    visible
//   acme/hush-lab  feat/quiet  → feature "quiet" (Quiet feature)    hidden by the "hush-lab" pattern
//
// Today: two Claude sessions on alpha (one jsonl, one with a hook row),
// one Copilot call on alpha, one Claude session on quiet. Yesterday: one
// Claude session on alpha. Every session has a first-prompt title, which is
// transcript text and must never reach MCP output.

export const HIDDEN_PATTERN = 'hush-lab';
export const SESSION_TITLES = [
  'Please refactor the widget gearbox module',
  'Draft the alpha launch checklist for me',
  'Look into the quiet lab experiment',
  'Yesterday: tidy the widget tests',
];
export const RUNAWAY_REASON_TASK = 'Audit every gearbox file line by line';

const pad2 = (n: number): string => String(n).padStart(2, '0');
export const localDay = (d: Date): string => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;

/** Local noon, `daysAgo` days back, as an ISO timestamp (safe from midnight edges). */
export function atLocalNoon(daysAgo: number, minutes = 0): string {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo, 12, minutes).toISOString();
}

type Event = {
  id: string;
  session: string;
  ts: string;
  repo: string;
  branch: string;
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  source: string;
  agentId?: string;
};

export const EVENTS: Event[] = [
  { id: 'e1', session: 'sess-alpha-1111', ts: atLocalNoon(0, 0), repo: 'acme/widgets', branch: 'feat/alpha', model: 'claude-opus-5-5', input: 1000, output: 2000, cacheRead: 30000, cacheWrite: 4000, cost: 4.0, source: 'jsonl' },
  { id: 'e2', session: 'sess-alpha-1111', ts: atLocalNoon(0, 5), repo: 'acme/widgets', branch: 'feat/alpha', model: 'claude-haiku-5-5', input: 500, output: 500, cacheRead: 0, cacheWrite: 0, cost: 0.5, source: 'jsonl', agentId: 'agent-a' },
  { id: 'e3', session: 'sess-alpha-2222', ts: atLocalNoon(0, 10), repo: 'acme/widgets', branch: 'feat/alpha', model: 'claude-opus-5-5', input: 100, output: 900, cacheRead: 10000, cacheWrite: 0, cost: 2.0, source: 'hook' },
  { id: 'e4', session: 'cop-3333', ts: atLocalNoon(0, 15), repo: 'acme/widgets', branch: 'feat/alpha', model: 'gpt-5.4', input: 2000, output: 800, cacheRead: 0, cacheWrite: 0, cost: 0.25, source: 'copilot' },
  { id: 'e5', session: 'sess-quiet-4444', ts: atLocalNoon(0, 20), repo: 'acme/hush-lab', branch: 'feat/quiet', model: 'claude-opus-5-5', input: 100, output: 100, cacheRead: 0, cacheWrite: 0, cost: 9.0, source: 'jsonl' },
  { id: 'e6', session: 'sess-alpha-5555', ts: atLocalNoon(1, 0), repo: 'acme/widgets', branch: 'feat/alpha', model: 'claude-sonnet-5', input: 100, output: 400, cacheRead: 0, cacheWrite: 0, cost: 1.5, source: 'jsonl' },
];

export async function seedLedger(db: DatabaseType.Database): Promise<void> {
  const now = new Date().toISOString();
  const wu = db.prepare(
    `INSERT INTO work_units (id, repo, branch, feature_key, feature_name, first_seen_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  );
  wu.run('wu-alpha', 'acme/widgets', 'feat/alpha', 'alpha', 'Alpha feature', now, now);
  wu.run('wu-quiet', 'acme/hush-lab', 'feat/quiet', 'quiet', 'Quiet feature', now, now);

  const ev = db.prepare(
    `INSERT INTO usage_events (id, session_id, timestamp, repo, branch, model, input_tokens, output_tokens,
       cache_read_tokens, cache_write_tokens, estimated_cost_usd, source, project_dir, agent_id)
     VALUES (@id, @session, @ts, @repo, @branch, @model, @input, @output, @cacheRead, @cacheWrite, @cost, @source, @dir, @agentId)`
  );
  for (const e of EVENTS) {
    ev.run({ ...e, dir: `/work/${e.repo.split('/')[1]}`, agentId: e.agentId ?? null });
  }

  const sess = db.prepare(
    `INSERT INTO sessions (session_id, title, project_dir, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?)`
  );
  sess.run('sess-alpha-1111', SESSION_TITLES[0], '/work/widgets', atLocalNoon(0, 0), atLocalNoon(0, 5));
  sess.run('sess-alpha-2222', SESSION_TITLES[1], '/work/widgets', atLocalNoon(0, 10), atLocalNoon(0, 10));
  sess.run('cop-3333', null, '/work/widgets', atLocalNoon(0, 15), atLocalNoon(0, 15));
  sess.run('sess-quiet-4444', SESSION_TITLES[2], '/work/hush-lab', atLocalNoon(0, 20), atLocalNoon(0, 20));
  sess.run('sess-alpha-5555', SESSION_TITLES[3], '/work/widgets', atLocalNoon(1, 0), atLocalNoon(1, 0));

  db.prepare(
    `INSERT INTO session_commits (session_id, commit_sha, subject, authored_at, branch, repo)
     VALUES ('sess-alpha-1111', 'abc1234def', 'feat: gearbox ratios', ?, 'feat/alpha', 'acme/widgets')`
  ).run(atLocalNoon(0, 4));
  db.prepare(
    `INSERT INTO session_prs (session_id, repo, pr_number, pr_title, pr_url, pr_state, head_branch, merged_at)
     VALUES ('sess-alpha-1111', 'acme/widgets', 7, 'Gearbox ratios', 'https://github.com/acme/widgets/pull/7', 'merged', 'feat/alpha', ?)`
  ).run(atLocalNoon(0, 30));

  // Rollups the way the pipeline writes them.
  _setDbForTest(db);
  const log = console.log;
  console.log = () => {};
  try {
    await runRollup({ cluster: false });
  } finally {
    console.log = log;
  }

  // Anomalies after the rollup (it recomputes the table).
  db.exec(`DELETE FROM anomalies`);
  const an = db.prepare(
    `INSERT INTO anomalies (kind, date, feature_key, session_id, amount, baseline, multiplier, reason)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  );
  an.run('runaway_agent', localDay(new Date()), null, 'sess-alpha-1111', 3.5, 0.7, 5, `general-purpose "${RUNAWAY_REASON_TASK}" · $3.50, ~$2.80 above a typical big run (5.0×).`);
  // Mechanical waste carries its severity, the extra and the evidence behind it.
  db.prepare(
    `UPDATE anomalies SET severity = 'high', extra_usd = 2.8, first_seen_at = ?, last_seen_at = ?,
            evidence_json = '{"runId":"agent-1","runKind":"subagent","agents":1,"othersFlagged":0}'
     WHERE kind = 'runaway_agent'`
  ).run(new Date().toISOString(), new Date().toISOString());
  an.run('burning_feature', localDay(new Date()), 'quiet', null, 9, 0, Number.POSITIVE_INFINITY, 'quiet — $9 this week (new this period).');
  an.run('burning_feature', localDay(new Date()), 'alpha', null, 8.25, 2, 4.1, 'alpha — $8 this week, up from $2.');

  // Subscription readings: a weekly window two days in, and a 5-hour window.
  const lr = db.prepare(`INSERT INTO limit_readings (window, fetched_at, pct, resets_at) VALUES (?, ?, ?, ?)`);
  const weeklyReset = new Date(Date.now() + 5 * 86_400_000).toISOString();
  lr.run('weekly', new Date(Date.now() - 30 * 3_600_000).toISOString(), 10, weeklyReset);
  lr.run('weekly', new Date(Date.now() - 10 * 60_000).toISOString(), 24, weeklyReset);
  lr.run('session', new Date(Date.now() - 10 * 60_000).toISOString(), 40, new Date(Date.now() + 2 * 3_600_000).toISOString());
  // What else the usage endpoint reports: the plan, each product's share of
  // the week, and usage credits.
  const readAt = new Date(Date.now() - 10 * 60_000).toISOString();
  lr.run('share:claude_code', readAt, 18, weeklyReset);
  lr.run('share:chat', readAt, 6, weeklyReset);
  db.prepare(`INSERT INTO app_meta (key, value) VALUES ('claude_limits_extras', ?)`).run(
    JSON.stringify({
      fetchedAt: readAt,
      plan: 'Max',
      credits: { enabled: true, usedUsd: 4.5, limitUsd: 50, pct: 9, currency: 'USD', disabledReason: null },
      breakdown: [
        { key: 'claude_code', label: 'Claude Code', pct: 18 },
        { key: 'chat', label: 'Chat', pct: 6 },
      ],
    })
  );
}

/** A settings dir whose settings.json hides the "hush-lab" project. */
export function hiddenSettingsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tt-settings-'));
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({ hiddenProjects: [HIDDEN_PATTERN] }));
  return dir;
}

/** Everything written to stdout and console.log while `fn` runs. */
export async function captureStdout(fn: () => unknown): Promise<string> {
  let out = '';
  const write = process.stdout.write.bind(process.stdout);
  const log = console.log;
  (process.stdout as unknown as { write: (chunk: unknown) => boolean }).write = (chunk: unknown) => {
    out += String(chunk);
    return true;
  };
  console.log = (...args: unknown[]) => {
    out += args.map(String).join(' ') + '\n';
  };
  try {
    await fn();
  } finally {
    (process.stdout as unknown as { write: typeof write }).write = write;
    console.log = log;
  }
  return out;
}
