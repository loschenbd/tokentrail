// Transcripts built from the transcript shapes that made other trackers
// double-count or drop spend (Langfuse's Claude Code plugin issues #19741,
// #19738 and #19930), plus the ordinary cases they sit beside. Every message
// is listed in COUNT_TRUTH with the folder, session, local day and agent it
// belongs to, so a test can check that every total sums exactly this set.
//
// The rows keep only the fields Tokentrail reads, in the shapes Claude Code
// writes them. Folders are encoded paths that needn't exist on disk.
import { linkSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const APP = '-work-acme-app'; // /work/acme/app
export const WT = '-work-acme-app--claude-worktrees-wt'; // its EnterWorktree worktree
export const SITE = '-work-acme-site'; // /work/acme/site
export const APP_DIR = '/work/acme/app';
export const WT_DIR = '/work/acme/app/.claude/worktrees/wt';
export const SITE_DIR = '/work/acme/site';

// Local wall-clock times on the three days before today (day 0 to 2), so the
// midnight case spans midnight in any zone. The dashboard's windows use
// SQLite's own date('now'), which a test can't move, so the fixtures move.
const MIDNIGHT = new Date();
MIDNIGHT.setHours(0, 0, 0, 0);
export const at = (day: number, h: number, m: number, s = 0, ms = 0): string =>
  new Date(MIDNIGHT.getFullYear(), MIDNIGHT.getMonth(), MIDNIGHT.getDate() - 3 + day, h, m, s, ms).toISOString();
export const localDay = (day: number): string => {
  const d = new Date(MIDNIGHT.getFullYear(), MIDNIGHT.getMonth(), MIDNIGHT.getDate() - 3 + day);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
// Earlier today (day 3): a fraction of the way from midnight to now.
const NOW_MS = Date.now();
export const today = (frac: number): string => new Date(MIDNIGHT.getTime() + frac * (NOW_MS - MIDNIGHT.getTime())).toISOString();

export type TruthRow = {
  id: string;
  session: string;
  folder: string;
  day: number;
  agent: string | null;
  outputTokens: number;
};

// The full set: each message exactly once, where it belongs.
export const COUNT_TRUTH: TruthRow[] = [
  // An ordinary session. msg_p1 streams over three lines with growing output.
  { id: 'msg_p1', session: 'sess-plain', folder: APP, day: 0, agent: null, outputTokens: 2_000 },
  { id: 'msg_p2', session: 'sess-plain', folder: APP, day: 0, agent: null, outputTokens: 400 },
  // A Workflow agent of that session.
  { id: 'msg_f1', session: 'sess-plain', folder: APP, day: 0, agent: 'wf9', outputTokens: 8_000 },
  // A session across local midnight: each half on its own day.
  { id: 'msg_m1', session: 'sess-midnight', folder: SITE, day: 0, agent: null, outputTokens: 1_500 },
  { id: 'msg_m2', session: 'sess-midnight', folder: SITE, day: 1, agent: null, outputTokens: 2_500 },
  // EnterWorktree: the transcript is written again under the worktree's
  // folder with every earlier row copied, same session id (#19741). The
  // earlier turns belong to the folder they were made in.
  { id: 'msg_w1', session: 'sess-moved', folder: APP, day: 1, agent: null, outputTokens: 1_200 },
  { id: 'msg_w2', session: 'sess-moved', folder: APP, day: 1, agent: null, outputTokens: 1_300 },
  { id: 'msg_w3a', session: 'sess-moved', folder: APP, day: 1, agent: null, outputTokens: 150 },
  { id: 'msg_w3', session: 'sess-moved', folder: WT, day: 1, agent: null, outputTokens: 3_000 },
  { id: 'msg_w4', session: 'sess-moved', folder: WT, day: 1, agent: null, outputTokens: 3_500 },
  // A precomputed auto-compaction whose summary row is stamped 68 h early (#19738).
  { id: 'msg_c1', session: 'sess-compact', folder: APP, day: 2, agent: null, outputTokens: 700 },
  { id: 'msg_c2', session: 'sess-compact', folder: APP, day: 2, agent: null, outputTokens: 900 },
  { id: 'msg_c3', session: 'sess-compact', folder: APP, day: 2, agent: null, outputTokens: 1_100 },
  // A forked skill (`context: fork`): its subagent's only link to the
  // launch is toolUseResult.agentId on the Skill result (#19930).
  { id: 'msg_s1', session: 'sess-skill', folder: SITE, day: 2, agent: null, outputTokens: 120 },
  { id: 'msg_s2', session: 'sess-skill', folder: SITE, day: 2, agent: null, outputTokens: 260 },
  { id: 'msg_k1', session: 'sess-skill', folder: SITE, day: 2, agent: 'afffc4f0415fa1052', outputTokens: 6_000 },
  { id: 'msg_k2', session: 'sess-skill', folder: SITE, day: 2, agent: 'afffc4f0415fa1052', outputTokens: 9_000 },
  // Today, for the today views.
  { id: 'msg_t1', session: 'sess-today', folder: SITE, day: 3, agent: null, outputTokens: 1_800 },
  { id: 'msg_t2', session: 'sess-today', folder: SITE, day: 3, agent: null, outputTokens: 2_200 },
];

// sess-compact's first real line, and the backdated summary's stamp.
export const COMPACT_FIRST_ROW = at(2, 8, 0);
export const COMPACT_SUMMARY_STAMP = new Date(Date.parse(at(2, 14, 11, 56, 232)) - 68 * 3_600_000).toISOString();
export const FORKED_SKILL = { agentId: 'afffc4f0415fa1052', command: 'code-review' };

type Row = Record<string, unknown>;
const line = (r: Row) => JSON.stringify(r) + '\n';

function base(session: string, cwd: string, branch: string, ts: string, extra: Row = {}): Row {
  return { sessionId: session, cwd, gitBranch: branch, timestamp: ts, version: '2.1.320', ...extra };
}

export function user(session: string, cwd: string, branch: string, ts: string, content: unknown, extra: Row = {}): string {
  return line({ type: 'user', uuid: `u-${session}-${ts}`, ...base(session, cwd, branch, ts, extra), message: { role: 'user', content } });
}

export function assistant(
  session: string,
  cwd: string,
  branch: string,
  ts: string,
  id: string,
  output: number,
  opts: { model?: string; content?: unknown[]; extra?: Row; input?: number; cacheRead?: number; cacheWrite?: number } = {}
): string {
  return line({
    type: 'assistant',
    uuid: `a-${id}-${output}`,
    ...base(session, cwd, branch, ts, opts.extra),
    message: {
      id,
      role: 'assistant',
      model: opts.model ?? 'claude-opus-5-5',
      content: opts.content ?? [{ type: 'text', text: '…' }],
      stop_reason: 'end_turn',
      usage: {
        input_tokens: opts.input ?? 40,
        output_tokens: output,
        cache_read_input_tokens: opts.cacheRead ?? 20_000,
        cache_creation_input_tokens: opts.cacheWrite ?? 1_500,
      },
    },
  });
}

export type CountFiles = {
  projects: string;
  // Every transcript, in the order a plain directory listing gives no promise about.
  files: string[];
  // The two copies of the moved session: the original folder's, then the worktree's.
  moved: [string, string];
};

/** Write the fixtures under <claudeDir>/projects and list every transcript. */
export function writeCountTranscripts(claudeDir: string): CountFiles {
  const projects = join(claudeDir, 'projects');
  for (const f of [APP, WT, SITE]) mkdirSync(join(projects, f), { recursive: true });
  const files: string[] = [];
  const put = (path: string, body: string) => {
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, body);
    files.push(path);
  };

  // sess-plain: msg_p1 streams over three lines, output growing to 2,000.
  put(
    join(projects, APP, 'sess-plain.jsonl'),
    user('sess-plain', APP_DIR, 'main', at(0, 10, 0), 'Add the export button') +
      assistant('sess-plain', APP_DIR, 'main', at(0, 10, 1), 'msg_p1', 100, { content: [{ type: 'thinking', thinking: '' }] }) +
      assistant('sess-plain', APP_DIR, 'main', at(0, 10, 1, 5), 'msg_p1', 900, { content: [{ type: 'text', text: '…' }] }) +
      assistant('sess-plain', APP_DIR, 'main', at(0, 10, 1, 9), 'msg_p1', 2_000, { content: [{ type: 'tool_use', id: 'toolu_p', name: 'Edit', input: {} }] }) +
      user('sess-plain', APP_DIR, 'main', at(0, 10, 2), [{ type: 'tool_result', tool_use_id: 'toolu_p', content: 'ok' }]) +
      assistant('sess-plain', APP_DIR, 'main', at(0, 10, 5), 'msg_p2', 400)
  );
  put(
    join(projects, APP, 'sess-plain', 'subagents', 'workflows', 'wf_1', 'agent-wf9.jsonl'),
    user('sess-plain', APP_DIR, 'main', at(0, 10, 3), 'Check the export path', { isSidechain: true, agentId: 'wf9' }) +
      assistant('sess-plain', APP_DIR, 'main', at(0, 10, 4), 'msg_f1', 8_000, {
        model: 'claude-haiku-5-5',
        extra: { isSidechain: true, agentId: 'wf9', attributionAgent: 'workflow-subagent' },
      })
  );

  // sess-midnight: 23:50 and 00:10 local.
  put(
    join(projects, SITE, 'sess-midnight.jsonl'),
    user('sess-midnight', SITE_DIR, 'main', at(0, 23, 49), 'Fix the footer') +
      assistant('sess-midnight', SITE_DIR, 'main', at(0, 23, 50), 'msg_m1', 1_500) +
      user('sess-midnight', SITE_DIR, 'main', at(1, 0, 9), 'And the header') +
      assistant('sess-midnight', SITE_DIR, 'main', at(1, 0, 10), 'msg_m2', 2_500)
  );

  // sess-moved: two turns in the app, the EnterWorktree call, then the
  // session continues in the worktree. The worktree's copy starts with
  // every earlier row, unchanged.
  const before =
    user('sess-moved', APP_DIR, 'main', at(1, 9, 0), 'Start the refactor') +
    assistant('sess-moved', APP_DIR, 'main', at(1, 9, 1), 'msg_w1', 1_200) +
    user('sess-moved', APP_DIR, 'main', at(1, 9, 10), 'Now move it to a worktree') +
    assistant('sess-moved', APP_DIR, 'main', at(1, 9, 11), 'msg_w2', 1_300) +
    assistant('sess-moved', APP_DIR, 'main', at(1, 9, 12), 'msg_w3a', 150, {
      content: [{ type: 'tool_use', id: 'toolu_wt', name: 'EnterWorktree', input: { name: 'wt' } }],
    });
  const after =
    user('sess-moved', WT_DIR, 'worktree-wt', at(1, 9, 13), [{ type: 'tool_result', tool_use_id: 'toolu_wt', content: 'Switched' }]) +
    assistant('sess-moved', WT_DIR, 'worktree-wt', at(1, 9, 21), 'msg_w3', 3_000) +
    user('sess-moved', WT_DIR, 'worktree-wt', at(1, 9, 29), 'Run the tests') +
    assistant('sess-moved', WT_DIR, 'worktree-wt', at(1, 9, 30), 'msg_w4', 3_500);
  const movedA = join(projects, APP, 'sess-moved.jsonl');
  const movedB = join(projects, WT, 'sess-moved.jsonl');
  put(movedA, before);
  put(movedB, before + after);

  // sess-compact: a morning turn, then at 14:11 a precomputed compaction
  // whose summary row carries the time it was built, 68 h earlier.
  put(
    join(projects, APP, 'sess-compact.jsonl'),
    user('sess-compact', APP_DIR, 'main', COMPACT_FIRST_ROW, 'Profile the import') +
      assistant('sess-compact', APP_DIR, 'main', at(2, 8, 1), 'msg_c1', 700) +
      user('sess-compact', APP_DIR, 'main', at(2, 14, 11, 56, 232), 'Keep going with the import') +
      line({ type: 'system', subtype: 'compact_boundary', ...base('sess-compact', APP_DIR, 'main', at(2, 14, 11, 56, 849)), compactMetadata: { trigger: 'auto', precomputed: true } }) +
      user('sess-compact', APP_DIR, 'main', COMPACT_SUMMARY_STAMP, 'This session is being continued from a previous conversation that ran out of context.', { isCompactSummary: true }) +
      assistant('sess-compact', APP_DIR, 'main', at(2, 14, 12, 18), 'msg_c2', 900) +
      assistant('sess-compact', APP_DIR, 'main', at(2, 14, 13, 32, 671), 'msg_c3', 1_100)
  );

  // sess-skill: /code-review runs forked. The subagent's meta has no
  // toolUseId or description; the Skill result names it.
  put(
    join(projects, SITE, 'sess-skill.jsonl'),
    user('sess-skill', SITE_DIR, 'main', at(2, 11, 0), '/code-review') +
      assistant('sess-skill', SITE_DIR, 'main', at(2, 11, 0, 30), 'msg_s1', 120, {
        content: [{ type: 'tool_use', id: 'toolu_sk', name: 'Skill', input: { skill: 'code-review' } }],
      }) +
      user('sess-skill', SITE_DIR, 'main', at(2, 11, 9), [{ type: 'tool_result', tool_use_id: 'toolu_sk', content: 'Skill "code-review" completed (forked execution).' }], {
        toolUseResult: { success: true, commandName: FORKED_SKILL.command, status: 'forked', agentId: FORKED_SKILL.agentId, result: '…' },
      }) +
      assistant('sess-skill', SITE_DIR, 'main', at(2, 11, 10), 'msg_s2', 260)
  );
  const sub = join(projects, SITE, 'sess-skill', 'subagents');
  put(
    join(sub, `agent-${FORKED_SKILL.agentId}.jsonl`),
    user('sess-skill', SITE_DIR, 'main', at(2, 11, 1), 'You are reviewing the current diff for correctness bugs…', { isSidechain: true, agentId: FORKED_SKILL.agentId }) +
      assistant('sess-skill', SITE_DIR, 'main', at(2, 11, 4), 'msg_k1', 6_000, { extra: { isSidechain: true, agentId: FORKED_SKILL.agentId } }) +
      assistant('sess-skill', SITE_DIR, 'main', at(2, 11, 8), 'msg_k2', 9_000, { extra: { isSidechain: true, agentId: FORKED_SKILL.agentId } })
  );
  writeFileSync(
    join(sub, `agent-${FORKED_SKILL.agentId}.meta.json`),
    JSON.stringify({ agentType: 'general-purpose', spawnDepth: 1, requestShape: 'foreground', requestNonInteractive: true })
  );

  put(
    join(projects, SITE, 'sess-today.jsonl'),
    user('sess-today', SITE_DIR, 'main', today(0.5), 'Tidy the copy') +
      assistant('sess-today', SITE_DIR, 'main', today(0.6), 'msg_t1', 1_800) +
      assistant('sess-today', SITE_DIR, 'main', today(0.7), 'msg_t2', 2_200)
  );

  return { projects, files, moved: [movedA, movedB] };
}

/**
 * The other shape seen on a real Mac: one transcript hard-linked into a
 * second project folder (after the project folder was renamed), so both
 * copies are the same file. Returns the second path.
 */
export function hardLinkCopy(projects: string, folder: string, session: string, intoFolder: string): string {
  mkdirSync(join(projects, intoFolder), { recursive: true });
  const to = join(projects, intoFolder, `${session}.jsonl`);
  linkSync(join(projects, folder, `${session}.jsonl`), to);
  return to;
}

// What the session-end hook recorded for each session: its repo and branch.
// sess-plain (acme/app) and sess-midnight (acme/site) are on a branch of the
// same name on the same day, so one feature spans two repos.
export const HOOK_BRANCHES: Record<string, { repo: string; branch: string }> = {
  'sess-plain': { repo: 'acme/app', branch: 'fix/readme' },
  'sess-midnight': { repo: 'acme/site', branch: 'fix/readme' },
  'sess-moved': { repo: 'acme/app', branch: 'refactor-import' },
  'sess-compact': { repo: 'acme/app', branch: 'perf-import' },
  'sess-skill': { repo: 'acme/site', branch: 'review-pass' },
  'sess-today': { repo: 'acme/site', branch: 'copy-edits' },
};

/** Write the session-end hook's log, as the Stop hook would. */
export function writeHookLog(hooksDir: string): void {
  mkdirSync(hooksDir, { recursive: true });
  const rows = Object.entries(HOOK_BRANCHES).map(([session_id, h]) =>
    JSON.stringify({
      type: 'stop',
      timestamp: at(3, 0, 0),
      session_id,
      remote: `git@github.com:${h.repo}.git`,
      branch: h.branch,
      commit_sha: '0000000000000000000000000000000000000000',
    })
  );
  writeFileSync(join(hooksDir, 'session-hooks.jsonl'), rows.join('\n') + '\n');
}
