import { createReadStream, existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Transform } from 'node:stream';
import * as zlib from 'node:zlib';
import { getConfig } from '../lib/config.js';
import { isoTimestamp } from '../lib/local-day.js';
import { openAiTier } from '../lib/openai-rates.js';

// Reads the sessions the Codex CLI, app and IDE extension keep under
// ~/.codex, read-only. Format notes: docs/plans/codex-source-plan.md.

/** One billed Codex API response (or, before Codex 0.153, one step of the running total). */
export type CodexUsage = {
  /** The ledger's event id: the same response has the same id in every file it's copied to. */
  id: string;
  /**
   * Ids an ancestor thread's row for this same usage would have. A fork made
   * by an older Codex opens with a copy of its parent's totals.
   */
  ancestorIds: string[];
  sessionId: string;
  /** The subagent's thread; null on the session's main thread. */
  agentId: string | null;
  agentType: string | null;
  timestamp: string;
  model: string;
  /** Input at the full rate: neither read from the cache nor written to it. */
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Reasoning included, as OpenAI bills it. */
  outputTokens: number;
  /** Service tier when it isn't Standard: fast, ultrafast or flex. */
  speed: string | null;
  cwd: string | null;
  branch: string | null;
  commitSha: string | null;
  repositoryUrl: string | null;
};

export function codexHome(): string {
  return getConfig().codexHome || process.env.CODEX_HOME || join(homedir(), '.codex');
}

const ROLLOUT_FILE = /^rollout-.+\.jsonl(\.zst)?$/;
const plainPath = (path: string) => path.replace(/\.zst$/, '');

/** Every rollout file, archived ones too, oldest session first. */
export function listRollouts(home: string): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isDirectory()) walk(join(dir, e.name));
      else if (e.isFile() && ROLLOUT_FILE.test(e.name)) found.push(join(dir, e.name));
    }
  };
  for (const dir of ['sessions', 'archived_sessions']) if (existsSync(join(home, dir))) walk(join(home, dir));
  // Mid-compression a session has both files; the plain one is the live one.
  const plain = new Set(found.filter((p) => !p.endsWith('.zst')));
  return found
    .filter((p) => !p.endsWith('.zst') || !plain.has(plainPath(p)))
    .sort((a, b) => basename(a).localeCompare(basename(b)));
}

/** False for a compressed rollout on a Node too old to open it (zstd came in 22.15). */
export function canRead(path: string): boolean {
  return !path.endsWith('.zst') || zstd() !== null;
}

function zstd(): (() => Transform) | null {
  return (zlib as unknown as { createZstdDecompress?: () => Transform }).createZstdDecompress ?? null;
}

export async function readRollout(path: string): Promise<CodexUsage[]> {
  const file = createReadStream(path);
  let input: Readable = file;
  if (path.endsWith('.zst')) {
    const unzip = zstd()!();
    file.on('error', (err) => unzip.destroy(err));
    input = file.pipe(unzip);
  }
  const parser = new RolloutParser();
  const out: CodexUsage[] = [];
  let failed: Error | null = null;
  // readline doesn't pass on its input's errors; it only ends.
  input.on('error', (err) => { failed = err; });
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    const usage = parser.line(line);
    if (usage) out.push(usage);
  }
  if (failed) throw failed;
  return out;
}

type Json = Record<string, unknown>;
type BilledTo = Pick<CodexUsage, 'id'> & Partial<Pick<CodexUsage, 'ancestorIds' | 'agentId' | 'agentType'>> & {
  model?: string | null;
  sessionId?: string | null;
};
type Counts = { input: number; cached: number; written: number; output: number; reasoning: number; total: number };

// A line's kind is in its first characters, ahead of any content, so a line
// that isn't wanted (a screenshot can run to megabytes) is never parsed.
const HEAD_CHARS = 400;
const WANTED = /"(?:session_meta|turn_context|token_usage_record|token_count|thread_settings_applied|raw_response_completed)"/;

// The first Codex to write a token_usage_record per response.
const RECORDS_SINCE = [0, 153];

/** Reads one rollout, line by line, into the usage it bills. */
export class RolloutParser {
  private threadId: string | null = null;
  private sessionId: string | null = null;
  private agentType: string | null = null;
  private git: Json = {};
  private startCwd: string | null = null;
  private cwd: string | null = null;
  private model: string | null = null;
  private speed: string | null = null;
  private readonly ancestors = new Set<string>();
  // Whether token_usage_record lines carry this file's usage. Known from the
  // version that made the file, or from the first record in an older file
  // that a newer Codex resumed.
  private records = false;
  private previous: Counts | null = null;

  line(text: string): CodexUsage | null {
    if (!WANTED.test(text.slice(0, HEAD_CHARS))) return null;
    let row: Json;
    try {
      row = obj(JSON.parse(text));
    } catch {
      return null; // the last line, still being written
    }
    const payload = obj(row.payload);
    const at = isoTimestamp(str(row.timestamp) ?? '');
    switch (row.type) {
      case 'session_meta':
        this.meta(payload);
        return null;
      case 'turn_context':
        this.model = str(payload.model) ?? this.model;
        this.cwd = str(payload.cwd) ?? this.cwd;
        return null;
      case 'token_usage_record':
        return this.record(payload, at);
      case 'event_msg':
        break;
      default:
        return null;
    }
    switch (payload.type) {
      case 'thread_settings_applied':
        this.speed = openAiTier(str(obj(payload.thread_settings).service_tier));
        return null;
      case 'raw_response_completed':
        return this.reviewer(payload, at);
      case 'token_count':
        return this.count(payload, at);
      default:
        return null;
    }
  }

  // The first session_meta is this file's own. A fork that copied its
  // parent's history has the parent's after it.
  private meta(p: Json): void {
    const id = str(p.id);
    const subagent = obj(p.source).subagent;
    const parent = str(p.parent_thread_id) ?? str(obj(obj(subagent).thread_spawn).parent_thread_id);
    if (this.threadId === null) {
      this.threadId = id;
      // Before session_id, a subagent named only its parent.
      this.sessionId = str(p.session_id) ?? parent ?? id;
      this.agentType = str(p.agent_role) ?? str(p.agent_type) ?? str(obj(obj(subagent).thread_spawn).agent_role) ?? str(subagent);
      this.git = obj(p.git);
      this.startCwd = this.cwd = str(p.cwd);
      this.records = writesRecords(str(p.cli_version));
    } else if (id) {
      this.ancestors.add(id);
    }
    for (const a of [str(p.forked_from_id), parent]) if (a) this.ancestors.add(a);
    if (this.threadId) this.ancestors.delete(this.threadId);
  }

  private record(p: Json, at: string): CodexUsage | null {
    this.records = true;
    const responseId = str(p.response_id);
    if (!responseId) return null;
    // A copied record still names the thread and session it was billed to.
    const thread = str(p.thread_id) ?? this.threadId;
    const session = str(p.session_id) ?? this.sessionId;
    return this.usage(countsOf(p.usage), at, {
      id: `codex:${responseId}`,
      model: str(p.model),
      sessionId: session,
      agentId: thread !== session ? thread : null,
      agentType: thread === this.threadId ? this.agentType : null,
    });
  }

  /** An approval reviewer's response, which Codex notes on the turn that asked for it. */
  private reviewer(p: Json, at: string): CodexUsage | null {
    const guardian = obj(p.guardian);
    const responseId = str(p.response_id);
    if (!responseId || !str(guardian.model)) return null;
    return this.usage(countsOf(p.token_usage), at, {
      id: `codex:${responseId}`,
      model: str(guardian.model),
      agentId: 'guardian',
      agentType: 'guardian',
    });
  }

  private count(p: Json, at: string): CodexUsage | null {
    if (this.records) return null;
    const info = obj(p.info);
    if (!info.total_token_usage) return null; // a rate-limit reading alone
    const total = countsOf(info.total_token_usage);
    const before = this.previous;
    this.previous = total;
    let step: Counts;
    if (before) {
      // Totals only grow, until a full context window sets them back to zero.
      const reset = COUNT_KEYS.some((k) => total[k] < before[k]);
      step = reset ? total : (Object.fromEntries(COUNT_KEYS.map((k) => [k, total[k] - before[k]])) as Counts);
    } else {
      // A fork can carry on its parent's total without copying what led to it.
      step = this.ancestors.size > 0 && info.last_token_usage ? countsOf(info.last_token_usage) : total;
    }
    const mark = `t${COUNT_KEYS.map((k) => total[k]).join('-')}`;
    return this.usage(step, at, {
      id: `codex:${this.threadId}:${mark}`,
      ancestorIds: [...this.ancestors].map((a) => `codex:${a}:${mark}`),
    });
  }

  private usage(c: Counts, at: string, o: BilledTo): CodexUsage | null {
    // input_tokens counts cached and cache-write tokens too.
    const cacheReadTokens = Math.min(c.cached, c.input);
    const cacheWriteTokens = Math.min(c.written, c.input - cacheReadTokens);
    const sessionId = o.sessionId ?? this.sessionId;
    if (!sessionId || c.input + c.output === 0) return null;
    // The branch and commit are the ones the session started on.
    const git = this.cwd === this.startCwd ? this.git : {};
    return {
      id: o.id,
      ancestorIds: o.ancestorIds ?? [],
      sessionId,
      agentId: o.agentId !== undefined ? o.agentId : this.threadId !== sessionId ? this.threadId : null,
      agentType: o.agentType !== undefined ? o.agentType : this.agentType,
      timestamp: at,
      model: o.model ?? this.model ?? 'unknown',
      inputTokens: c.input - cacheReadTokens - cacheWriteTokens,
      cacheReadTokens,
      cacheWriteTokens,
      outputTokens: c.output,
      speed: this.speed,
      cwd: this.cwd,
      branch: str(git.branch),
      commitSha: str(git.commit_hash),
      repositoryUrl: str(git.repository_url),
    };
  }
}

const COUNT_KEYS = ['input', 'cached', 'written', 'output', 'reasoning', 'total'] as const;

function countsOf(v: unknown): Counts {
  const u = obj(v);
  const n = (k: string) => {
    const x = Number(u[k]);
    return Number.isFinite(x) && x > 0 ? Math.trunc(x) : 0;
  };
  return {
    input: n('input_tokens'),
    cached: n('cached_input_tokens'),
    written: n('cache_write_input_tokens'),
    output: n('output_tokens'),
    reasoning: n('reasoning_output_tokens'),
    total: n('total_tokens'),
  };
}

function writesRecords(version: string | null): boolean {
  const m = version?.match(/^(\d+)\.(\d+)/);
  if (!m) return false;
  const [major, minor] = [Number(m[1]), Number(m[2])];
  return major > RECORDS_SINCE[0]! || (major === RECORDS_SINCE[0] && minor >= RECORDS_SINCE[1]!);
}

function obj(v: unknown): Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Json) : {};
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v !== '' ? v : null;
}
