import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs';
import type { UsageIteration } from '../lib/cost.js';
import { owningProjectFolder, remoteSessionId } from '../lib/attribution.js';
import { isoTimestamp } from '../lib/local-day.js';
import { createReadStream } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

export type AssistantUsage = {
  // Unique event id — prefer message.id (msg_…), fall back to event uuid.
  eventId: string;
  sessionId: string;
  timestamp: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  // The 1-hour-TTL part of cacheWriteTokens (usage.cache_creation
  // .ephemeral_1h_input_tokens), which bills at 2x input against 1.25x.
  cacheWrite1hTokens: number;
  // Tokens in a usage.cache_creation bucket other than the 5-minute and
  // 1-hour ones, by key, across the response and its iterations. They are
  // in cacheWriteTokens, so they price at the 5-minute rate; ingest reports
  // them. null when there are none.
  unpricedCacheBuckets: Record<string, number> | null;
  // Billing modifiers from the usage block (see estimateCostUsd).
  speed: string | null;
  inferenceGeo: string | null;
  webSearchRequests: number;
  refusalCategory: string | null;
  iterations: UsageIteration[] | null;
  // Set for a subagent's events (null on the main thread): its id, its
  // type as Claude Code records it ("general-purpose", "Explore",
  // "workflow-subagent", a plugin agent), and the Workflow run it belongs to.
  agentId: string | null;
  agentType: string | null;
  workflowId: string | null;
  // How Claude Code was started: 'cli' (interactive) or 'sdk-cli' (`claude -p`).
  entrypoint: string | null;
  // Encoded project directory string from the path under ~/.claude/projects/<this>.
  projectDirEncoded: string;
};

// One subagent run, from its transcript and the agent-<id>.meta.json beside it.
export type AgentRunMeta = {
  agentId: string;
  sessionId: string;
  workflowId: string | null;
  agentType: string | null;
  // What it was launched to do: the Agent tool's description, else the
  // start of its brief.
  description: string | null;
};

export type SessionMeta = {
  sessionId: string;
  title: string | null;
  // The folder the session belongs to: the one its first line was written
  // in (see owningProjectFolder). Settled only by a read of the main
  // transcript from its start (projectSettled); a tail read or a subagent's
  // transcript just fills it in when nothing has yet.
  projectDirEncoded: string;
  projectSettled: boolean;
  firstSeenAt: string | null;
  lastSeenAt: string | null;
};

// Where a session worked, from its transcript lines: the working directory
// ('cwd'), the checked-out branch ('branch', the line's gitBranch) and the
// claude.ai session id a remote_session_change attachment named ('remote').
// One entry per (session, kind, value) with the first and last time seen.
export type GitSignal = {
  sessionId: string;
  kind: 'cwd' | 'branch' | 'remote';
  value: string;
  firstAt: string;
  lastAt: string;
};

// A tool call, by the response (usage event) that made it, with a hash of
// its name and input so a repeat of the same call can be told apart from a
// new one. The input itself is never kept.
// A prompt typed in a session's main thread: the start of a turn. promptId
// is Claude Code's id for the turn (the record's uuid when it has none); a
// second prompt carrying the same id is part of the same turn.
export type TurnPrompt = { sessionId: string; promptId: string; at: string; prompt: string | null };

/** How much of a prompt is kept. */
export const PROMPT_MAX = 1000;

export type ToolCall = { toolUseId: string; eventId: string; sig: string; at: string };
// A tool call's result: only whether it failed. Its content is never kept.
export type ToolResult = { toolUseId: string; isError: boolean };

/** `Name:` and 16 hex digits of a hash of the call's name and input. */
export function toolSignature(name: string, input: unknown): string {
  const hash = createHash('sha256').update(name).update('\u0000').update(JSON.stringify(input ?? null)).digest('hex');
  return `${name}:${hash.slice(0, 16)}`;
}

export type SessionScan = {
  meta: SessionMeta;
  // Set when the file is a subagent's transcript.
  agent: AgentRunMeta | null;
  signals: GitSignal[];
  // Subagents a forked skill (`context: fork`) started, named by the Skill
  // result's toolUseResult in this transcript. Their own meta.json carries
  // no description, so this is the only record of what launched them.
  forkedSkills: Array<{ agentId: string; skill: string }>;
  // The tool calls this read saw, and the results it saw, for retry loops
  // (services/retry-loops.ts). A result can arrive in a later read than its
  // call; ingest pairs them.
  toolCalls: ToolCall[];
  toolResults: ToolResult[];
  // The prompts this read saw in the main thread (none for a subagent's
  // transcript), and the latest title Claude Code gave the session.
  turns: TurnPrompt[];
  aiTitle: string | null;
  // Absolute byte offset just past the last line this scan parsed. Feed it
  // back as `start` next time to read only what was appended since.
  consumedBytes: number;
};

// Scan one session transcript in a single pass, starting at byte `start`.
// Emits every assistant usage event through `onUsage` and collects the
// per-file SessionMeta (title, time bounds) from the same parse — the
// file is read and JSON-parsed exactly once.
//
// Byte accounting makes tail reads safe on append-only transcripts:
// lines are split on raw \n bytes (never a UTF-8 continuation byte), and
// consumedBytes only advances past lines that were actually parsed. A
// trailing fragment with no newline is parsed only if it is valid JSON
// (a complete line the writer just hadn't newline-terminated yet); an
// unparseable fragment is a mid-write line, so consumedBytes stops before
// it and the next scan re-reads the whole line once it's complete.
//
// A tail scan (start > 0) can't see the session's opening lines, so
// meta.title may be null and firstSeenAt reflects only the tail; callers
// must merge against previously stored values rather than overwrite.
export async function scanSessionFile(
  file: string,
  start: number,
  onUsage: (usage: AssistantUsage) => void
): Promise<SessionScan> {
  const identity = sessionFileIdentity(file);
  const { projectDirEncoded, sessionId, isSubagent } = identity;
  // Which folders also hold this session's transcript (a moved or
  // hard-linked session), asked once per folder.
  const root = projectsRootOf(file, isSubagent);
  const holds = new Map<string, boolean>();
  const holdsSession = (folder: string): boolean => {
    let v = holds.get(folder);
    if (v === undefined) {
      v = existsSync(join(root, folder, `${sessionId}.jsonl`));
      holds.set(folder, v);
    }
    return v;
  };
  // A cwd's real path, when it's reached through a symlink; null when it
  // isn't, or no longer exists.
  const reals = new Map<string, string | null>();
  const realPath = (dir: string): string | null => {
    let v = reals.get(dir);
    if (v === undefined) {
      try {
        v = realpathSync(dir);
        if (v === dir) v = null;
      } catch {
        v = null;
      }
      reals.set(dir, v);
    }
    return v;
  };
  const anchorOf = (cwd: string) => owningProjectFolder(projectDirEncoded, cwd, holdsSession, realPath);
  // The folder each line belongs to, carried forward over lines whose cwd
  // can't say (see owningProjectFolder). A read that doesn't start at the
  // session's first line (a tail read, a subagent's transcript) starts from
  // the folder that line belongs to.
  let lineFolder: string | null = null;
  if (isSubagent || start > 0) {
    const cwd = firstCwd(join(root, projectDirEncoded, `${sessionId}.jsonl`));
    if (cwd) lineFolder = anchorOf(cwd);
  }
  let sessionFolder: string | null = null;
  const forkedSkills: Array<{ agentId: string; skill: string }> = [];
  const toolCalls: ToolCall[] = [];
  const toolResults: ToolResult[] = [];
  const runMeta = isSubagent ? readAgentMeta(file) : null;
  let agentType = runMeta?.agentType ?? null;
  let brief: string | null = null;
  let title: string | null = null;
  const turns: TurnPrompt[] = [];
  let aiTitle: string | null = null;
  let firstSeenAt: string | null = null;
  let lastSeenAt: string | null = null;
  let consumedBytes = start;
  const signals = new Map<string, GitSignal>();
  const noteSignal = (sid: string, kind: GitSignal['kind'], value: string, ts: string): void => {
    const key = `${sid}\x1f${kind}\x1f${value}`;
    const prev = signals.get(key);
    if (!prev) {
      signals.set(key, { sessionId: sid, kind, value, firstAt: ts, lastAt: ts });
      return;
    }
    if (ts < prev.firstAt) prev.firstAt = ts;
    if (ts > prev.lastAt) prev.lastAt = ts;
  };

  const processLine = (raw: string): void => {
    if (!raw.trim()) return;
    let row: unknown;
    try {
      row = JSON.parse(raw);
    } catch {
      return;
    }
    if (!isRecord(row)) return;
    const cwd = asString(row.cwd);
    if (cwd) lineFolder = anchorOf(cwd) ?? lineFolder;
    const usage = extractAssistantUsage(row, sessionId, lineFolder ?? projectDirEncoded);
    if (usage && isSubagent) {
      // The line's own fields first; the path and meta file otherwise.
      usage.agentId = usage.agentId ?? identity.agentId;
      agentType = usage.agentType ?? agentType;
      usage.agentType = agentType;
      usage.workflowId = identity.workflowId;
    }
    if (usage) onUsage(usage);
    noteTools(row, usage, toolCalls, toolResults);
    if (!isSubagent && row.type === 'ai-title') {
      const t = asString(row.aiTitle)?.replace(/\s+/g, ' ').trim();
      if (t) aiTitle = truncate(t, 200);
      return;
    }
    // A compaction summary carries the time it was written, which for a
    // precomputed compaction is hours before it was applied. It's context,
    // not activity: it doesn't date the session, its signals or its title.
    if (row.isCompactSummary === true) return;
    if (sessionFolder === null) sessionFolder = lineFolder;
    const tur = row.toolUseResult;
    if (isRecord(tur) && tur.status === 'forked') {
      const agentId = asString(tur.agentId);
      const skill = asString(tur.commandName);
      if (agentId && skill) forkedSkills.push({ agentId, skill });
    }
    const ts = asString(row.timestamp);
    if (ts) {
      if (!firstSeenAt || ts < firstSeenAt) firstSeenAt = ts;
      if (!lastSeenAt || ts > lastSeenAt) lastSeenAt = ts;
      const sid = asString(row.sessionId) ?? sessionId;
      if (cwd) noteSignal(sid, 'cwd', cwd, ts);
      const branch = asString(row.gitBranch);
      if (branch && branch !== 'HEAD') noteSignal(sid, 'branch', branch, ts);
      const att = row.attachment;
      if (isRecord(att) && att.type === 'remote_session_change') {
        const remote = remoteSessionId(asString(att.url));
        if (remote) noteSignal(sid, 'remote', remote, ts);
      }
    }
    // A turn starts with a prompt typed in the main thread. Hook and skill
    // injections (isMeta), compaction summaries (returned above) and a
    // subagent's brief are not prompts.
    if (!isSubagent && row.type === 'user' && row.isSidechain !== true && row.isMeta !== true && row.isVisibleInTranscriptOnly !== true) {
      const at = asString(row.timestamp);
      const typed = typedPrompt(row.message);
      const promptId = asString(row.promptId) ?? asString(row.uuid);
      if (at && typed && promptId) {
        turns.push({ sessionId: asString(row.sessionId) ?? sessionId, promptId, at, prompt: typed.text });
      }
    }
    // A subagent's first prompt is its task brief, not the session's title.
    if (!title && !brief && row.type === 'user') {
      const t = extractFirstUserText(row.message);
      if (t && isSubagent) brief = truncate(t, 120);
      else if (t) title = truncate(t, 200);
    }
  };

  const stream = createReadStream(file, { start });
  let leftover: Buffer = Buffer.alloc(0);
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    let data = leftover.length > 0 ? Buffer.concat([leftover, chunk]) : chunk;
    let nl: number;
    while ((nl = data.indexOf(0x0a)) !== -1) {
      const lineEnd = nl > 0 && data[nl - 1] === 0x0d ? nl - 1 : nl;
      processLine(data.subarray(0, lineEnd).toString('utf8'));
      consumedBytes += nl + 1;
      data = data.subarray(nl + 1);
    }
    leftover = data;
  }
  if (leftover.length > 0) {
    // No trailing newline. Parse the remainder only if it's a complete
    // JSON line; JSON.parse of a truncated object always throws, so a
    // mid-write fragment never advances the watermark.
    const raw = leftover.toString('utf8');
    try {
      JSON.parse(raw);
      processLine(raw);
      consumedBytes += leftover.length;
    } catch {
      // fragment — leave for the next scan
    }
  }

  const agent: AgentRunMeta | null =
    isSubagent && identity.agentId
      ? {
          agentId: identity.agentId,
          sessionId,
          workflowId: identity.workflowId,
          agentType,
          description: runMeta?.description ?? brief,
        }
      : null;
  return {
    meta: {
      sessionId,
      title,
      projectDirEncoded: sessionFolder ?? projectDirEncoded,
      projectSettled: !isSubagent && start === 0,
      firstSeenAt,
      lastSeenAt,
    },
    agent,
    signals: [...signals.values()],
    forkedSkills,
    toolCalls,
    toolResults,
    turns,
    aiTitle,
    consumedBytes,
  };
}

/**
 * The text of a prompt someone typed, or null when the user record isn't
 * one: a tool result, a command's output, an interruption notice or a
 * whole-message system reminder. A prompt with no text (an image alone)
 * comes back as { text: null }. A slash command reads as "/name args".
 */
export function typedPrompt(msg: unknown): { text: string | null } | null {
  if (!isRecord(msg)) return null;
  const content = msg.content;
  const parts: string[] = [];
  let images = 0;
  if (typeof content === 'string') {
    parts.push(content);
  } else if (Array.isArray(content)) {
    for (const block of content) {
      if (!isRecord(block)) continue;
      if (block.type === 'tool_result') return null;
      if (block.type === 'image') images++;
      if (block.type === 'text') {
        const t = asString(block.text);
        if (t) parts.push(t);
      }
    }
  } else {
    return null;
  }
  const kept: string[] = [];
  for (const raw of parts) {
    const s = raw.trim();
    if (s.startsWith('<local-command-') || s.startsWith('[Request interrupted')) return null;
    const name = s.match(/<command-name>([^<]+)<\/command-name>/i)?.[1]?.trim();
    if (name) {
      const args = s.match(/<command-args>([\s\S]*?)<\/command-args>/i)?.[1]?.trim();
      kept.push(args ? `${name} ${args}` : name);
      continue;
    }
    // A hook's reminder rides along with the prompt; the prompt is the rest.
    const t = s.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '').replace(/\s+/g, ' ').trim();
    if (t) kept.push(t);
  }
  const text = kept.join(' ');
  if (text) return { text: truncate(text, PROMPT_MAX) };
  return images > 0 ? { text: null } : null;
}

// The tool calls on an assistant line (one response is written as a line
// per block, so a response's calls can span lines) and the results on a
// user line. A call is kept only when its response is a usage event, so it
// has a turn to land on.
function noteTools(row: Record<string, unknown>, usage: AssistantUsage | null, calls: ToolCall[], results: ToolResult[]): void {
  const msg = row.message;
  if (!isRecord(msg) || !Array.isArray(msg.content)) return;
  for (const block of msg.content) {
    if (!isRecord(block)) continue;
    if (block.type === 'tool_use' && usage) {
      const toolUseId = asString(block.id);
      const name = asString(block.name);
      if (toolUseId && name) calls.push({ toolUseId, eventId: usage.eventId, sig: toolSignature(name, block.input), at: usage.timestamp });
    } else if (block.type === 'tool_result') {
      const toolUseId = asString(block.tool_use_id);
      if (toolUseId) results.push({ toolUseId, isError: block.is_error === true });
    }
  }
}

// The cwd of a session transcript's first line that has one, from its first
// 64 KB. Transcripts only grow, so a found value never changes.
const firstCwds = new Map<string, string>();
function firstCwd(file: string): string | null {
  const known = firstCwds.get(file);
  if (known !== undefined) return known;
  let head: string;
  try {
    const fd = openSync(file, 'r');
    try {
      const buf = Buffer.alloc(65_536);
      head = buf.toString('utf8', 0, readSync(fd, buf, 0, buf.length, 0));
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
  for (const line of head.split('\n')) {
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(row)) continue;
    const cwd = asString(row.cwd);
    if (cwd) {
      firstCwds.set(file, cwd);
      return cwd;
    }
  }
  return null;
}

// The projects root a transcript sits under: <root>/<folder>/<session>.jsonl,
// or <root>/<folder>/<session>/subagents/[workflows/<id>/]agent-<id>.jsonl.
function projectsRootOf(file: string, isSubagent: boolean): string {
  let dir = dirname(file);
  if (isSubagent) {
    while (basename(dir) !== 'subagents' && dirname(dir) !== dir) dir = dirname(dir);
    dir = dirname(dirname(dir)); // <root>/<folder>
  }
  return dirname(dir);
}

// agent-<id>.meta.json, written by Claude Code beside a subagent transcript:
// {"agentType":"Explore","description":"Find the rollup code",...}. Absent
// for older runs; unreadable or malformed means "no metadata".
function readAgentMeta(file: string): { agentType: string | null; description: string | null } | null {
  try {
    const meta = JSON.parse(readFileSync(file.replace(/\.jsonl$/, '.meta.json'), 'utf8')) as unknown;
    if (!isRecord(meta)) return null;
    const description = asString(meta.description);
    return {
      agentType: asString(meta.agentType),
      description: description ? truncate(description, 120) : null,
    };
  } catch {
    return null;
  }
}

function extractFirstUserText(msg: unknown): string | null {
  if (!isRecord(msg)) return null;
  const content = msg.content;
  if (typeof content === 'string') {
    if (isNoiseText(content)) return null;
    return cleanTitle(content);
  }
  if (!Array.isArray(content)) return null;
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type !== 'text') continue;
    const t = asString(block.text);
    if (!t) continue;
    // Skip the giant hook-injected system context that some sessions get.
    if (isNoiseText(t)) continue;
    const cleaned = cleanTitle(t);
    if (cleaned) return cleaned;
  }
  return null;
}

// First-pass skip for whole-message noise: system reminders, the
// "Caveat: The messages below were generated by the user while running
// local commands" wrapper Claude Code injects for slash-command sessions,
// and the local-command stdout/stderr envelopes.
function isNoiseText(t: string): boolean {
  const s = t.trimStart();
  if (s.startsWith('<system-reminder>')) return true;
  if (s.startsWith('<local-command-')) return true;
  // Bare slash command with no args — e.g. /clear, /compact, /init.
  // These are session-lifecycle commands, not task prompts. A slash
  // command WITH args (e.g. "/superpowers:brainstorming Research…") is
  // meaningful and kept.
  if (/^\/[a-z0-9:_-]+\s*$/i.test(s)) return true;
  return false;
}

// Strip <command-message>/<command-name>/<command-args> wrappers around
// slash-command invocations so the visible title is the command + args,
// not the markup. Keep the useful command identifier when present.
function cleanTitle(raw: string): string | null {
  let s = raw.trim();
  // Pull out command pieces if present.
  const name = s.match(/<command-name>([^<]+)<\/command-name>/i)?.[1]?.trim();
  const args = s.match(/<command-args>([\s\S]*?)<\/command-args>/i)?.[1]?.trim();
  if (name) {
    // Bare lifecycle commands (/clear, /init, /compact) are not task
    // titles. Keep only commands that came with arguments.
    if (!args || args.trim() === '') return null;
    return `${name} ${args}`;
  }
  // No command markup — strip any stray angle-bracket tags and return body.
  s = s.replace(/<[^>]+>/g, '').trim();
  return s.length > 0 ? s : null;
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return s.slice(0, max - 1).trimEnd() + '…';
}

export function claudeProjectsDir(): string {
  const envDir = process.env.CLAUDE_CONFIG_DIR;
  if (envDir) return join(envDir, 'projects');
  return join(homedir(), '.claude', 'projects');
}

// Transcripts live at <root>/<project>/<session>.jsonl, and each subagent a
// session spawns writes its own under <root>/<project>/<session>/subagents/:
// agent-<id>.jsonl directly, or workflows/<wf_id>/agent-<id>.jsonl for
// workflow agents. Subagent lines carry the parent's sessionId, so their
// usage attributes to the parent session.
export const SUBAGENT_MAX_DEPTH = 4;
export function listSessionFiles(root = claudeProjectsDir()): string[] {
  if (!existsSync(root)) return [];
  const out: string[] = [];
  for (const projectName of safeReaddir(root)) {
    const projectPath = join(root, projectName);
    if (!safeIsDir(projectPath)) continue;
    for (const entry of safeReaddir(projectPath)) {
      const entryPath = join(projectPath, entry);
      if (entry.endsWith('.jsonl')) {
        out.push(entryPath);
        continue;
      }
      const subagentDir = join(entryPath, 'subagents');
      if (safeIsDir(subagentDir)) collectJsonl(subagentDir, SUBAGENT_MAX_DEPTH, out);
    }
  }
  return out;
}

function collectJsonl(dir: string, depth: number, out: string[]): void {
  for (const entry of safeReaddir(dir)) {
    const p = join(dir, entry);
    if (entry.endsWith('.jsonl')) out.push(p);
    else if (depth > 1 && safeIsDir(p)) collectJsonl(p, depth - 1, out);
  }
}

export function sessionFileIdentity(file: string): {
  projectDirEncoded: string;
  sessionId: string;
  isSubagent: boolean;
  agentId: string | null;
  workflowId: string | null;
} {
  // <project>/<session>/subagents/[workflows/<wf_id>/]agent-<id>.jsonl
  const parts = file.split(/[\\/]/);
  const at = parts.lastIndexOf('subagents');
  if (at >= 2 && at < parts.length - 1) {
    const name = basename(file, '.jsonl');
    return {
      projectDirEncoded: parts[at - 2]!,
      sessionId: parts[at - 1]!,
      isSubagent: true,
      agentId: name.startsWith('agent-') ? name.slice('agent-'.length) : name,
      workflowId: parts[at + 1] === 'workflows' && at + 3 < parts.length ? parts[at + 2]! : null,
    };
  }
  return {
    projectDirEncoded: basename(dirname(file)),
    sessionId: basename(file, '.jsonl'),
    isSubagent: false,
    agentId: null,
    workflowId: null,
  };
}

function extractAssistantUsage(
  row: unknown,
  sessionFallback: string,
  projectDirEncoded: string
): AssistantUsage | null {
  if (!isRecord(row)) return null;
  if (row.type !== 'assistant') return null;
  const msg = row.message;
  if (!isRecord(msg)) return null;
  const usage = msg.usage;
  if (!isRecord(usage)) return null;

  const eventId =
    asString(msg.id) ?? asString(row.uuid) ?? `${asString(row.timestamp)}-${Math.random()}`;
  const sessionId = asString(row.sessionId) ?? sessionFallback;
  // Stored as UTC ISO, so time filters can compare it against day bounds
  // (lib/local-day.ts). Claude Code already writes that form.
  const raw = asString(row.timestamp);
  const timestamp = raw ? isoTimestamp(raw) : new Date().toISOString();
  const model = asString(msg.model) ?? 'unknown';
  // When the iterations are what is billed, the top-level counts are one of them.
  const iterations = billedIterations(usage.iterations, model);
  const billedBlocks: unknown[] = iterations ? (usage.iterations as unknown[]) : [usage];

  return {
    eventId,
    sessionId,
    timestamp,
    model,
    projectDirEncoded,
    inputTokens: asNumber(usage.input_tokens) ?? 0,
    outputTokens: asNumber(usage.output_tokens) ?? 0,
    cacheReadTokens: asNumber(usage.cache_read_input_tokens) ?? 0,
    cacheWriteTokens: asNumber(usage.cache_creation_input_tokens) ?? 0,
    cacheWrite1hTokens: cacheWrite1h(usage),
    unpricedCacheBuckets: unpricedCacheBuckets(billedBlocks),
    speed: asString(usage.speed),
    inferenceGeo: asString(usage.inference_geo),
    webSearchRequests: isRecord(usage.server_tool_use)
      ? asNumber(usage.server_tool_use.web_search_requests) ?? 0
      : 0,
    refusalCategory:
      msg.stop_reason === 'refusal'
        ? (isRecord(msg.stop_details) ? asString(msg.stop_details.category) : null) ?? 'none'
        : null,
    iterations,
    agentId: row.isSidechain === true ? asString(row.agentId) : null,
    agentType: row.isSidechain === true ? asString(row.attributionAgent) : null,
    workflowId: null,
    entrypoint: asString(row.entrypoint),
  };
}

function cacheWrite1h(usage: Record<string, unknown>): number {
  return isRecord(usage.cache_creation)
    ? asNumber(usage.cache_creation.ephemeral_1h_input_tokens) ?? 0
    : 0;
}

// The cache-write buckets the rate card prices; any other key in
// usage.cache_creation is a TTL it has no rate for.
const PRICED_CACHE_BUCKETS = new Set(['ephemeral_5m_input_tokens', 'ephemeral_1h_input_tokens']);

function unpricedCacheBuckets(blocks: unknown[]): Record<string, number> | null {
  let out: Record<string, number> | null = null;
  for (const b of blocks) {
    if (!isRecord(b) || !isRecord(b.cache_creation)) continue;
    for (const [key, value] of Object.entries(b.cache_creation)) {
      const n = asNumber(value) ?? 0;
      if (PRICED_CACHE_BUCKETS.has(key) || n <= 0) continue;
      out ??= {};
      out[key] = (out[key] ?? 0) + n;
    }
  }
  return out;
}

// usage.iterations is the per-attempt billing record. The top-level counts
// cover only the attempt that produced the reply, so iterations matter
// when there was more than that one plain attempt: a refusal fallback, an
// advisor call, server compaction, or a server-tool loop. Returns null for
// the usual single plain attempt, which the top-level counts already cover.
function billedIterations(raw: unknown, model: string): UsageIteration[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const its = raw.filter(isRecord);
  const plain =
    its.length === 1 &&
    its[0]!.type === 'message' &&
    (asString(its[0]!.model) ?? model) === model;
  if (plain) return null;
  return its.map((it) => ({
    type: asString(it.type) ?? 'message',
    model: asString(it.model),
    inputTokens: asNumber(it.input_tokens) ?? 0,
    outputTokens: asNumber(it.output_tokens) ?? 0,
    cacheWriteTokens: asNumber(it.cache_creation_input_tokens) ?? 0,
    cacheWrite1hTokens: cacheWrite1h(it),
    cacheReadTokens: asNumber(it.cache_read_input_tokens) ?? 0,
  }));
}

function safeReaddir(p: string): string[] {
  try {
    return readdirSync(p);
  } catch {
    return [];
  }
}

function safeIsDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function asString(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

function asNumber(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}
