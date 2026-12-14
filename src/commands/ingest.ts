import { statSync } from 'node:fs';
import { getDb } from '../db/db.js';
import {
  listSessionFiles,
  scanSessionFile,
} from '../services/jsonl-reader.js';
import type { AssistantUsage, GitSignal, ToolCall, ToolResult, TurnPrompt } from '../services/jsonl-reader.js';
import { ANOMALY } from '../../config/anomaly.js';
import { decodeProjectDir, repoContextFor } from '../services/git.js';
import { knownSlugForDir } from '../db/repo-heal.js';
import { estimateCostUsd } from '../lib/cost.js';
import { markCostsChanged, rowRepricer } from '../db/reprice.js';
import { loadRateBook } from '../db/model-rates.js';
import { refreshWorkUnits } from '../services/work-units.js';
import type DatabaseType from 'better-sqlite3';
import {
  applyHookSnapshots,
  hookLogPath,
  loadLatestHookSnapshots,
} from '../services/hook-snapshots.js';

export type IngestSummary = {
  newEvents: number;
  sessionsTouched: number;
  filesScanned: number;
  filesSkipped: number;
  workUnitsInserted: number;
  workUnitsUpdated: number;
  // Models among the new events that the rate card has no exact entry for,
  // so they were priced as their family's newest model (or as Sonnet).
  unrecognisedModels: Array<{ model: string; events: number; pricedAs: string }>;
  // Cache writes among the new events in a bucket the rate card has no rate
  // for (a TTL other than 5 minutes or an hour), priced at the 5-minute rate.
  unpricedCacheBuckets: Array<{ bucket: string; events: number; tokens: number }>;
};

// Bump to force a full re-read of files whose (size, mtime) watermark is
// unchanged — needed when parsing improves in place (e.g. better title
// extraction or project-dir decoding) and should re-stamp old sessions.
//
// v2: `size` now records the byte offset after the last line the scan
// actually parsed (== file size when the file ends with a newline), and
// a grown file is re-read from that offset instead of byte 0. v1 stored
// the raw stat size, which could sit past an unparsed mid-write line
// fragment — unsafe to resume from, hence the bump.
//
// v3: events record cache_write_1h_tokens and the billing modifiers (speed,
// inference_geo, web searches, refusal category, iterations), and keep the
// largest output_tokens seen for a message. Re-reading every transcript
// once backfills them on rows ingested earlier and reprices those rows. Subagent transcripts are listed from v3 too;
// they're new paths, so they're read in full anyway.
//
// v4: subagent events record agent_id, agent_type and workflow_id, and each
// subagent run gets a row in agents (with its description from the
// .meta.json beside the transcript).
//
// v5: events record entrypoint ('cli' or 'sdk-cli'), which the meter audit
// splits by: headless use is reported to drain limits faster per token.
//
// v6: each transcript line's cwd, gitBranch and remote_session_change
// attachment land in session_git_signals, so commit linking can tell which
// worktrees and branches a session (and its subagents) worked in and which
// Claude-Session trailer id is its own.
//
// v7: a session written under two project folders (moved by EnterWorktree,
// or hard-linked into a renamed or symlinked project's folder) credits each
// line to the same folder whichever copy is read first (see
// owningProjectFolder), and the session to the folder it started in; a
// compaction summary no longer dates the session; a forked skill's subagent
// records the skill (agents.skill). Before, the copy read last won.
//
// v8: each turn records whether its tool calls failed or succeeded
// (usage_events.tool_outcome) and a hash of a failed call, for retry loops.
//
// v9: each prompt typed in a session's main thread lands in session_turns,
// and the session keeps the title Claude Code gave it (sessions.ai_title),
// for the session page's turns and heading.
const INGEST_SCAN_VERSION = 9;

export type IngestOptions = {
  // Read only these transcripts (the daemon's live tick passes the active
  // ones); every other file waits for a full scan. Omitted: list them all.
  files?: string[];
  // Called after each changed file is read: how many are done, of how many.
  onProgress?: (done: number, total: number) => void;
};

// The hook log each database last had applied, by size and mtime.
const appliedHookLog = new WeakMap<DatabaseType.Database, string>();

function hookLogSignature(): string {
  const path = hookLogPath();
  try {
    const st = statSync(path);
    return `${path}:${st.size}:${st.mtimeMs}`;
  } catch {
    return `${path}:none`;
  }
}

export async function runIngest(opts: IngestOptions = {}): Promise<IngestSummary> {
  const allFiles = opts.files ?? listSessionFiles();
  if (allFiles.length === 0 && !opts.files) {
    console.log(
      'No Claude session logs found. Trail is empty — nothing to ingest.'
    );
    return {
      newEvents: 0,
      sessionsTouched: 0,
      filesScanned: 0,
      filesSkipped: 0,
      workUnitsInserted: 0,
      workUnitsUpdated: 0,
      unrecognisedModels: [],
      unpricedCacheBuckets: [],
    };
  }

  const db = getDb();

  // Skip files whose (size, mtime) match the last successful scan.
  // Transcripts are append-only, so a file that merely GREW is resumed
  // from the stored offset — only the appended tail is read and parsed.
  // Anything else (new file, shrunk file, same-size mtime change, scan
  // version bump) is read from byte 0. Event inserts are OR IGNORE, so
  // overlapping re-reads are safe. Stats are captured before reading:
  // a file that grows mid-read gets re-scanned next cycle.
  const stateStmt = db.prepare(
    `SELECT size, mtime_ms FROM ingest_file_state
     WHERE path = ? AND scan_version = ?`
  );
  const files: Array<{ path: string; offset: number }> = [];
  const scannedStats = new Map<string, { mtimeMs: number }>();
  let filesSkipped = 0;
  for (const file of allFiles) {
    let st;
    try {
      st = statSync(file);
    } catch {
      continue;
    }
    const mtimeMs = Math.trunc(st.mtimeMs);
    const prev = stateStmt.get(file, INGEST_SCAN_VERSION) as
      | { size: number; mtime_ms: number }
      | undefined;
    if (prev && prev.size === st.size && prev.mtime_ms === mtimeMs) {
      filesSkipped++;
      continue;
    }
    const offset = prev && st.size > prev.size ? prev.size : 0;
    files.push({ path: file, offset });
    scannedStats.set(file, { mtimeMs });
  }
  const insert = db.prepare(`
    INSERT OR IGNORE INTO usage_events (
      id, session_id, timestamp, repo, branch, commit_sha,
      model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
      cache_write_1h_tokens, speed, inference_geo, web_search_requests,
      refusal_category, iterations_json, estimated_cost_usd, source, project_dir,
      agent_id, agent_type, workflow_id, entrypoint
    ) VALUES (
      @id, @session_id, @timestamp, @repo, @branch, @commit_sha,
      @model, @input_tokens, @output_tokens, @cache_read_tokens, @cache_write_tokens,
      @cache_write_1h_tokens, @speed, @inference_geo, @web_search_requests,
      @refusal_category, @iterations_json, @estimated_cost_usd, 'jsonl', @project_dir,
      @agent_id, @agent_type, @workflow_id, @entrypoint
    )
  `);

  // One API response is written as several transcript lines that share
  // message.id. Older Claude Code versions stamped every line with the
  // usage known when the stream started, so output_tokens could be tiny on
  // the first line and complete only on the last; keep the largest. The
  // same pass fills the pricing columns on rows ingested before they
  // existed. Each value only grows or goes from NULL to set, so repeated
  // scans converge. The cost is recomputed from the stored row in the same
  // transaction, never from one line: a crash after the batch commits would
  // otherwise leave a filled row at its old cost, and the next scan, finding
  // nothing to fill, would never revisit it.
  const backfillPricing = db.prepare(`
    UPDATE usage_events SET
      output_tokens         = MAX(output_tokens, @output_tokens),
      cache_write_1h_tokens = MAX(cache_write_1h_tokens, @cache_write_1h_tokens),
      web_search_requests   = MAX(web_search_requests, @web_search_requests),
      speed                 = COALESCE(speed, @speed),
      inference_geo         = COALESCE(inference_geo, @inference_geo),
      refusal_category      = COALESCE(refusal_category, @refusal_category),
      -- The attempts list from the line with the most output, like output_tokens.
      iterations_json       = CASE WHEN @iterations_json IS NOT NULL AND @output_tokens > output_tokens
                                   THEN @iterations_json ELSE COALESCE(iterations_json, @iterations_json) END,
      agent_id              = COALESCE(agent_id, @agent_id),
      agent_type            = COALESCE(agent_type, @agent_type),
      workflow_id           = COALESCE(workflow_id, @workflow_id),
      entrypoint            = COALESCE(entrypoint, @entrypoint)
    WHERE id = @id AND source = 'jsonl' AND (
      output_tokens < @output_tokens
      OR cache_write_1h_tokens < @cache_write_1h_tokens
      OR web_search_requests < @web_search_requests
      OR (speed IS NULL AND @speed IS NOT NULL)
      OR (inference_geo IS NULL AND @inference_geo IS NOT NULL)
      OR (refusal_category IS NULL AND @refusal_category IS NOT NULL)
      OR (iterations_json IS NULL AND @iterations_json IS NOT NULL)
      OR (agent_id IS NULL AND @agent_id IS NOT NULL)
      OR (agent_type IS NULL AND @agent_type IS NOT NULL)
      OR (workflow_id IS NULL AND @workflow_id IS NOT NULL)
      OR (entrypoint IS NULL AND @entrypoint IS NOT NULL)
    )
  `);
  let backfilled = 0;
  let repriced = 0;
  const book = loadRateBook(db);
  const repriceRow = rowRepricer(db, book);
  const unrecognised = new Map<string, { events: number; pricedAs: string }>();
  // Per event in the current batch, then per bucket over the new events.
  const unpricedByEvent = new Map<string, Record<string, number>>();
  const unpriced = new Map<string, { events: number; tokens: number }>();

  // Backfill project_dir on existing rows. We overwrite previous values too
  // because the fs-aware decoder gives better paths than older naive
  // decodes (e.g. "foo/bar" → "foo-bar" when foo-bar exists as a single dir).
  const backfillProjectDir = db.prepare(`
    UPDATE usage_events SET project_dir = @project_dir
    WHERE id = @id AND (project_dir IS NULL OR project_dir != @project_dir)
  `);

  // Backfill repo/branch/commit on rows where the decoded project dir is
  // now a git repo but the row still has null repo. Hook snapshots remain
  // the strongest signal, so we don't touch rows that already have a branch.
  const backfillRepoCtx = db.prepare(`
    UPDATE usage_events
    SET repo = @repo,
        branch = @branch,
        commit_sha = @commit_sha
    WHERE id = @id
      AND (repo IS NULL OR repo = '')
  `);

  // Cache repo context per encoded project dir — running git per event is wasteful.
  const repoCache = new Map<string, ReturnType<typeof repoContextFor>>();

  let newEvents = 0;
  let backfilledDir = 0;
  let backfilledRepo = 0;
  const sessions = new Set<string>();

  const tx = db.transaction((rows: Array<Record<string, unknown>>) => {
    let batchRepriced = 0;
    for (const row of rows) {
      const result = insert.run(row);
      if (result.changes > 0) {
        newEvents++;
        const priced = book.resolve(row.model as string, null);
        if (priced.match === 'family' || priced.match === 'unknown') {
          const u = unrecognised.get(row.model as string) ?? { events: 0, pricedAs: priced.pricedAs };
          u.events++;
          unrecognised.set(row.model as string, u);
        }
        for (const [bucket, tokens] of Object.entries(unpricedByEvent.get(row.id as string) ?? {})) {
          const u = unpriced.get(bucket) ?? { events: 0, tokens: 0 };
          u.events++;
          u.tokens += tokens;
          unpriced.set(bucket, u);
        }
      } else {
        const filled = backfillPricing.run({
          id: row.id,
          output_tokens: row.output_tokens,
          cache_write_1h_tokens: row.cache_write_1h_tokens,
          web_search_requests: row.web_search_requests,
          speed: row.speed,
          inference_geo: row.inference_geo,
          refusal_category: row.refusal_category,
          iterations_json: row.iterations_json,
          agent_id: row.agent_id,
          agent_type: row.agent_type,
          workflow_id: row.workflow_id,
          entrypoint: row.entrypoint,
        });
        if (filled.changes > 0) {
          backfilled++;
          if (repriceRow(row.id as string)) batchRepriced++;
        }
        if (row.project_dir) {
          const r = backfillProjectDir.run({
            id: row.id,
            project_dir: row.project_dir,
          });
          if (r.changes > 0) backfilledDir++;
        }
        if (row.repo) {
          const r = backfillRepoCtx.run({
            id: row.id,
            repo: row.repo,
            branch: row.branch,
            commit_sha: row.commit_sha,
          });
          if (r.changes > 0) backfilledRepo++;
        }
      }
      sessions.add(row.session_id as string);
      unpricedByEvent.delete(row.id as string);
    }
    if (batchRepriced > 0) {
      repriced += batchRepriced;
      markCostsChanged(db);
    }
  });

  const batch: Array<Record<string, unknown>> = [];
  const BATCH_SIZE = 500;

  // Decoded paths cached alongside ctx so we don't re-resolve per event.
  const dirCache = new Map<string, string>();

  const onUsage = (event: AssistantUsage): void => {
    let ctx = repoCache.get(event.projectDirEncoded);
    let projectDir = dirCache.get(event.projectDirEncoded);
    if (!ctx) {
      const dir = decodeProjectDir(event.projectDirEncoded);
      projectDir = dir;
      dirCache.set(event.projectDirEncoded, dir);
      ctx = repoContextFor(dir);
      // A local/<basename> fallback for a dir that previously produced a
      // remote slug is the same project — stamp the slug, don't fragment.
      if (ctx.repo?.startsWith('local/')) {
        const known = knownSlugForDir(db, dir);
        if (known) ctx = { ...ctx, repo: known };
      }
      repoCache.set(event.projectDirEncoded, ctx);
    }

    const cost = estimateCostUsd(
      {
        model: event.model,
        timestamp: event.timestamp,
        inputTokens: event.inputTokens,
        outputTokens: event.outputTokens,
        cacheWriteTokens: event.cacheWriteTokens,
        cacheWrite1hTokens: event.cacheWrite1hTokens,
        cacheReadTokens: event.cacheReadTokens,
        speed: event.speed,
        inferenceGeo: event.inferenceGeo,
        webSearchRequests: event.webSearchRequests,
        refusalCategory: event.refusalCategory,
        iterations: event.iterations,
      },
      book
    );

    if (event.unpricedCacheBuckets) unpricedByEvent.set(event.eventId, event.unpricedCacheBuckets);
    batch.push({
      id: event.eventId,
      session_id: event.sessionId,
      timestamp: event.timestamp,
      repo: ctx.repo,
      branch: ctx.branch,
      commit_sha: ctx.commitSha,
      model: event.model,
      input_tokens: event.inputTokens,
      output_tokens: event.outputTokens,
      cache_read_tokens: event.cacheReadTokens,
      cache_write_tokens: event.cacheWriteTokens,
      cache_write_1h_tokens: event.cacheWrite1hTokens,
      speed: event.speed,
      inference_geo: event.inferenceGeo,
      web_search_requests: event.webSearchRequests,
      refusal_category: event.refusalCategory,
      iterations_json: event.iterations ? JSON.stringify(event.iterations) : null,
      estimated_cost_usd: cost,
      project_dir: projectDir ?? null,
      agent_id: event.agentId,
      agent_type: event.agentType,
      workflow_id: event.workflowId,
      entrypoint: event.entrypoint,
    });

    if (batch.length >= BATCH_SIZE) {
      tx(batch);
      batch.length = 0;
    }
  };

  const upsertSession = db.prepare(`
    INSERT INTO sessions (session_id, title, project_dir, first_seen_at, last_seen_at, ai_title)
    VALUES (@session_id, @title, @project_dir, @first_seen_at, @last_seen_at, @ai_title)
    ON CONFLICT(session_id) DO UPDATE SET
      -- Rewrite title from the JSONL on re-ingest so improved title
      -- extraction (e.g. stripping noise wrappers) takes effect. Falls
      -- back to the prior value when extraction returned NULL — which is
      -- also the normal case for a tail scan that never saw the session's
      -- opening lines.
      title = COALESCE(excluded.title, sessions.title),
      -- Claude Code retitles a session as it goes: the latest read wins,
      -- and a read that saw no title keeps the one stored.
      ai_title = COALESCE(excluded.ai_title, sessions.ai_title),
      -- Only a read of the main transcript from its start settles the
      -- folder (both copies of a moved session agree on it); a tail read
      -- or a subagent's transcript only fills it in.
      project_dir = CASE WHEN @project_settled = 1
                         THEN COALESCE(excluded.project_dir, sessions.project_dir)
                         ELSE COALESCE(sessions.project_dir, excluded.project_dir) END,
      -- Scalar MIN/MAX return NULL if either side is NULL, which would
      -- wipe stored bounds when a scan saw no timestamps; COALESCE each
      -- side against the other so a NULL never wins.
      first_seen_at = MIN(COALESCE(sessions.first_seen_at, excluded.first_seen_at),
                          COALESCE(excluded.first_seen_at, sessions.first_seen_at)),
      last_seen_at  = MAX(COALESCE(sessions.last_seen_at, excluded.last_seen_at),
                          COALESCE(excluded.last_seen_at, sessions.last_seen_at))
  `);
  // A tail scan of a subagent file sees no brief and may see no type, so
  // never replace a stored value with null.
  const upsertAgent = db.prepare(`
    INSERT INTO agents (agent_id, session_id, workflow_id, agent_type, description)
    VALUES (@agent_id, @session_id, @workflow_id, @agent_type, @description)
    ON CONFLICT(agent_id) DO UPDATE SET
      workflow_id = COALESCE(excluded.workflow_id, agents.workflow_id),
      agent_type  = COALESCE(excluded.agent_type, agents.agent_type),
      description = COALESCE(excluded.description, agents.description)
  `);
  // A forked skill's subagent, named from the Skill result in its session.
  const upsertSkill = db.prepare(`
    INSERT INTO agents (agent_id, session_id, skill) VALUES (@agentId, @sessionId, @skill)
    ON CONFLICT(agent_id) DO UPDATE SET skill = excluded.skill
  `);
  // MIN/MAX keep re-reads (scan-version bumps, tail scans) idempotent.
  const upsertSignal = db.prepare(`
    INSERT INTO session_git_signals (session_id, kind, value, first_at, last_at)
    VALUES (@sessionId, @kind, @value, @firstAt, @lastAt)
    ON CONFLICT(session_id, kind, value) DO UPDATE SET
      first_at = MIN(first_at, excluded.first_at),
      last_at  = MAX(last_at, excluded.last_at)
  `);
  // A tool result marks the turn that made the call: bit 1 failed, bit 2
  // succeeded. OR-ing bits and keeping the least signature make a re-read
  // land on the same values in any order.
  const markTurn = db.prepare(`
    UPDATE usage_events SET
      tool_outcome   = COALESCE(tool_outcome, 0) | @bit,
      tool_error_sig = CASE WHEN @sig IS NOT NULL AND (tool_error_sig IS NULL OR @sig < tool_error_sig)
                            THEN @sig ELSE tool_error_sig END
    WHERE id = @eventId
  `);
  const openCall = db.prepare(
    `INSERT OR IGNORE INTO tool_calls_open (tool_use_id, event_id, sig, at) VALUES (@toolUseId, @eventId, @sig, @at)`
  );
  // A prompt is stored once: a re-read, or a second copy of a moved
  // session, finds it already there.
  const insertTurn = db.prepare(
    `INSERT OR IGNORE INTO session_turns (session_id, prompt_id, at, prompt) VALUES (@sessionId, @promptId, @at, @prompt)`
  );
  const findOpenCall = db.prepare(`SELECT event_id AS eventId, sig FROM tool_calls_open WHERE tool_use_id = ?`);
  const closeCall = db.prepare(`DELETE FROM tool_calls_open WHERE tool_use_id = ?`);
  const markOutcome = (call: { eventId: string; sig: string }, isError: boolean): void => {
    markTurn.run({ eventId: call.eventId, bit: isError ? 1 : 2, sig: isError ? call.sig : null });
  };

  let sessionsIndexed = 0;
  const sessionTx = db.transaction(
    (metas: Array<Record<string, unknown>>) => {
      for (const m of metas) {
        const { agent, signals, forkedSkills, toolCalls, toolResults, turns, ...session } = m as Record<string, unknown> & {
          agent?: Record<string, unknown> | null;
          signals?: GitSignal[];
          forkedSkills?: Array<{ agentId: string; skill: string }>;
          toolCalls?: ToolCall[];
          toolResults?: ToolResult[];
          turns?: TurnPrompt[];
        };
        upsertSession.run(session);
        for (const t of turns ?? []) insertTurn.run(t);
        if (agent) upsertAgent.run(agent);
        for (const sig of signals ?? []) upsertSignal.run(sig);
        for (const f of forkedSkills ?? []) upsertSkill.run({ ...f, sessionId: session.session_id });
        // Pair each result with its call: from this read, or else one an
        // earlier read left open. A call still without a result stays open.
        const calls = new Map((toolCalls ?? []).map((c) => [c.toolUseId, c]));
        for (const r of toolResults ?? []) {
          const call = calls.get(r.toolUseId);
          if (call) {
            markOutcome(call, r.isError);
            calls.delete(r.toolUseId);
            continue;
          }
          const earlier = findOpenCall.get(r.toolUseId) as { eventId: string; sig: string } | undefined;
          if (!earlier) continue;
          markOutcome(earlier, r.isError);
          closeCall.run(r.toolUseId);
        }
        for (const c of calls.values()) openCall.run(c);
        sessionsIndexed++;
      }
    }
  );

  // Single pass per changed file: usage events and session metadata come
  // out of one read of (only) the bytes appended since the last scan.
  const metaBatch: Array<Record<string, unknown>> = [];
  // Tool outcomes mark usage events, so the events read so far go in first.
  const flushMeta = (): void => {
    if (batch.length > 0) {
      tx(batch);
      batch.length = 0;
    }
    if (metaBatch.length > 0) {
      sessionTx(metaBatch);
      metaBatch.length = 0;
    }
  };
  const consumedBytes = new Map<string, number>();
  let filesDone = 0;
  for (const { path: file, offset } of files) {
    const scan = await scanSessionFile(file, offset, onUsage);
    consumedBytes.set(file, scan.consumedBytes);
    opts.onProgress?.(++filesDone, files.length);
    const m = scan.meta;
    metaBatch.push({
      session_id: m.sessionId,
      title: m.title,
      project_dir: m.projectDirEncoded
        ? decodeProjectDir(m.projectDirEncoded)
        : null,
      project_settled: m.projectSettled ? 1 : 0,
      first_seen_at: m.firstSeenAt,
      last_seen_at: m.lastSeenAt,
      ai_title: scan.aiTitle,
      turns: scan.turns,
      signals: scan.signals,
      forkedSkills: scan.forkedSkills,
      toolCalls: scan.toolCalls,
      toolResults: scan.toolResults,
      agent: scan.agent
        ? {
            agent_id: scan.agent.agentId,
            session_id: scan.agent.sessionId,
            workflow_id: scan.agent.workflowId,
            agent_type: scan.agent.agentType,
            description: scan.agent.description,
          }
        : null,
    });
    if (metaBatch.length >= 200) flushMeta();
  }
  flushMeta();
  // A call whose result never came (the session was killed mid-call) is
  // past any loop the window can see.
  if (files.length > 0) {
    db.prepare(`DELETE FROM tool_calls_open WHERE at < ?`)
      .run(new Date(Date.now() - ANOMALY.retryLoop.windowDays * 86_400_000).toISOString());
  }

  // Record watermarks only after the scan over the changed files
  // completed, so a crash mid-ingest re-reads them next cycle. `size`
  // stores the offset the scan actually consumed (not the stat size):
  // the next cycle resumes exactly where parsing stopped.
  const upsertState = db.prepare(`
    INSERT INTO ingest_file_state (path, size, mtime_ms, scan_version)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(path) DO UPDATE SET
      size = excluded.size,
      mtime_ms = excluded.mtime_ms,
      scan_version = excluded.scan_version
  `);
  db.transaction(() => {
    for (const [path, st] of scannedStats) {
      const consumed = consumedBytes.get(path);
      if (consumed === undefined) continue;
      upsertState.run(path, consumed, st.mtimeMs, INGEST_SCAN_VERSION);
    }
  })();

  // Merge Stop-hook snapshots before computing work_units. Hook data is
  // a stronger branch signal than ingest-time HEAD, so apply it first.
  // The log is read whole (it costs more than the rest of a quiet cycle),
  // and applying the same snapshots to the same rows changes nothing, so
  // it's skipped unless the log changed or this cycle read transcript bytes
  // (only scans write the rows a snapshot refines).
  const hookSig = hookLogSignature();
  let hookResult = { updated: 0, sessionsCovered: 0 };
  if (files.length > 0 || appliedHookLog.get(db) !== hookSig) {
    hookResult = applyHookSnapshots(db, await loadLatestHookSnapshots());
    appliedHookLog.set(db, hookSig);
  }

  // work_units are a deterministic function of usage_events (with hook-refined
  // branches applied above). If this cycle inserted no new events AND hook
  // application changed nothing, the full GROUP BY would rebuild byte-identical
  // rows — so skip it. This keeps an idle menubar poll (every ~60s) from
  // re-scanning all usage_events when there is provably nothing to recompute.
  let inserted = 0;
  let updated = 0;
  if (newEvents > 0 || hookResult.updated > 0) {
    ({ inserted, updated } = refreshWorkUnits(db));
  }

  // The daemon's live tick reads the active transcripts each minute: it
  // only logs when one moved.
  if (!opts.files || files.length > 0) console.log(
    `Trail updated: ${newEvents} new usage event${newEvents === 1 ? '' : 's'} ` +
      `from ${sessions.size} session${sessions.size === 1 ? '' : 's'} ` +
      `across ${files.length} changed file${files.length === 1 ? '' : 's'}` +
      (filesSkipped > 0 ? ` (${filesSkipped} unchanged skipped)` : '') +
      `.`
  );
  if (backfilled > 0) {
    console.log(
      `Pricing backfill: filled usage details on ${backfilled} event` +
        `${backfilled === 1 ? '' : 's'}, repriced ${repriced}.`
    );
  }
  const unrecognisedModels = [...unrecognised.entries()]
    .map(([model, u]) => ({ model, ...u }))
    .sort((a, b) => b.events - a.events);
  for (const u of unrecognisedModels) {
    console.log(
      `Rate card: ${u.events} event${u.events === 1 ? '' : 's'} from ${u.model}, which has no rate ` +
        `of its own, priced as ${u.pricedAs}. Run \`tokentrail pricing refresh\`, or set one with ` +
        `\`tokentrail pricing set\`.`
    );
  }
  const unpricedCacheBuckets = [...unpriced.entries()]
    .map(([bucket, u]) => ({ bucket, ...u }))
    .sort((a, b) => b.tokens - a.tokens);
  for (const u of unpricedCacheBuckets) {
    console.log(
      `Rate card: ${u.events} event${u.events === 1 ? '' : 's'} wrote ${u.tokens.toLocaleString('en-US')} tokens ` +
        `to the cache as ${u.bucket}, which has no rate, so they're priced at the 5-minute write rate. ` +
        `A newer Tokentrail may price it.`
    );
  }
  if (hookResult.sessionsCovered > 0) {
    console.log(
      `Hook backfill: refined ${hookResult.updated} event${hookResult.updated === 1 ? '' : 's'} ` +
        `across ${hookResult.sessionsCovered} session${hookResult.sessionsCovered === 1 ? '' : 's'}.`
    );
  }
  if (backfilledDir > 0) {
    console.log(
      `Project dir backfill: stamped ${backfilledDir} pre-existing event${backfilledDir === 1 ? '' : 's'}.`
    );
  }
  if (backfilledRepo > 0) {
    console.log(
      `Repo backfill: attributed ${backfilledRepo} pre-existing event${backfilledRepo === 1 ? '' : 's'} to a now-detectable repo.`
    );
  }
  console.log(
    `Work units: ${inserted} new, ${updated} updated.`
  );

  return {
    newEvents,
    sessionsTouched: sessions.size,
    filesScanned: files.length,
    filesSkipped,
    workUnitsInserted: inserted,
    workUnitsUpdated: updated,
    unrecognisedModels,
    unpricedCacheBuckets,
  };
}
