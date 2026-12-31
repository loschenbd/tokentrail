import { statSync } from 'node:fs';
import type DatabaseType from 'better-sqlite3';
import { getDb } from '../db/db.js';
import { knownSlugForDir } from '../db/repo-heal.js';
import { costOfRow } from '../db/reprice.js';
import { loadRateBook } from '../db/model-rates.js';
import { parseRepoSlug, repoContextFor } from '../services/git.js';
import { refreshWorkUnits } from '../services/work-units.js';
import { canRead, codexHome, listRollouts, readRollout, type CodexUsage } from '../services/codex-rollout-reader.js';
import type { RepoContext } from '../lib/types.js';

// Bump to read every rollout again after a parser change that finds usage it
// missed. Rows already in the ledger keep their values.
const CODEX_SCAN_VERSION = 1;

export type CodexSummary = { newEvents: number; sessionsTouched: number; filesRead: number; filesFailed: number };

// Ingest Codex sessions into usage_events (source='codex'), priced at
// OpenAI's API list prices. Reads local files only: no network, and never
// auth.json. See docs/plans/codex-source-plan.md.
export async function runCodex(opts: { db?: DatabaseType.Database; quiet?: boolean } = {}): Promise<CodexSummary> {
  const db = opts.db ?? getDb();
  const say = (line: string) => { if (!opts.quiet) console.log(line); };

  const seen = db.prepare(`SELECT size, mtime_ms, scan_version FROM ingest_file_state WHERE path = ?`);
  const remember = db.prepare(
    `INSERT INTO ingest_file_state (path, size, mtime_ms, scan_version) VALUES (@path, @size, @mtime, @version)
     ON CONFLICT(path) DO UPDATE SET size = excluded.size, mtime_ms = excluded.mtime_ms, scan_version = excluded.scan_version`
  );
  const has = db.prepare(`SELECT 1 FROM usage_events WHERE id = ?`);
  const insert = db.prepare(`
    INSERT OR IGNORE INTO usage_events (
      id, session_id, timestamp, repo, branch, commit_sha, model,
      input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
      speed, estimated_cost_usd, source, project_dir, agent_id, agent_type
    ) VALUES (
      @id, @session_id, @timestamp, @repo, @branch, @commit_sha, @model,
      @input_tokens, @output_tokens, @cache_read_tokens, @cache_write_tokens,
      @speed, @estimated_cost_usd, 'codex', @project_dir, @agent_id, @agent_type
    )
  `);
  const book = loadRateBook(db);
  const contextOf = repoContexts(db);

  const summary: CodexSummary = { newEvents: 0, sessionsTouched: 0, filesRead: 0, filesFailed: 0 };
  const sessions = new Set<string>();
  let tooOld = 0;

  // Oldest first, so a fork finds its parent's rows already in the ledger.
  for (const path of listRollouts(codexHome())) {
    if (!canRead(path)) {
      tooOld++;
      continue;
    }
    let usage: CodexUsage[];
    let state: { path: string; size: number; mtime: number; version: number };
    try {
      // Measured before the read: a line written during it moves both on.
      const st = statSync(path);
      state = { path, size: st.size, mtime: Math.trunc(st.mtimeMs), version: CODEX_SCAN_VERSION };
      const last = seen.get(path) as { size: number; mtime_ms: number; scan_version: number } | undefined;
      if (last && last.size === state.size && last.mtime_ms === state.mtime && last.scan_version === state.version) continue;
      usage = await readRollout(path);
    } catch (err) {
      summary.filesFailed++;
      console.warn(`Codex: could not read ${path} (${(err as Error).message}). Skipping it.`);
      continue;
    }
    summary.filesRead++;

    db.transaction(() => {
      // A copied opening ends at the first total no ancestor has.
      let copied = true;
      for (const u of usage) {
        copied &&= u.ancestorIds.some((id) => has.get(id) !== undefined);
        if (copied) continue;
        const ctx = contextOf(u);
        const row = {
          timestamp: u.timestamp,
          model: u.model,
          input_tokens: u.inputTokens,
          output_tokens: u.outputTokens,
          cache_read_tokens: u.cacheReadTokens,
          cache_write_tokens: u.cacheWriteTokens,
          speed: u.speed,
        };
        const cost = costOfRow(
          {
            ...row, source: 'codex', cache_write_1h_tokens: 0, inference_geo: null, web_search_requests: 0,
            refusal_category: null, iterations_json: null,
          },
          book
        );
        const { changes } = insert.run({
          ...row,
          id: u.id,
          session_id: u.sessionId,
          repo: ctx.repo,
          branch: u.branch ?? ctx.branch,
          commit_sha: u.commitSha ?? ctx.commitSha,
          estimated_cost_usd: cost,
          project_dir: u.cwd,
          agent_id: u.agentId,
          agent_type: u.agentType,
        });
        if (changes > 0) {
          summary.newEvents++;
          sessions.add(u.sessionId);
        }
      }
      remember.run(state);
    })();
  }
  summary.sessionsTouched = sessions.size;

  if (tooOld > 0) {
    say(`Codex: ${tooOld} compressed session file${tooOld === 1 ? '' : 's'} skipped; reading them needs Node 22.15 or newer.`);
  }
  if (summary.newEvents === 0) {
    say('Codex: no new usage events.');
    return summary;
  }
  say(
    `Codex: ingested ${summary.newEvents} new usage event${summary.newEvents === 1 ? '' : 's'} ` +
      `from ${sessions.size} session${sessions.size === 1 ? '' : 's'} (estimated at OpenAI's API list prices).`
  );
  refreshWorkUnits(db);
  return summary;
}

/** The repo a call ran in, asking git once per folder. */
function repoContexts(db: DatabaseType.Database): (u: CodexUsage) => RepoContext {
  const byDir = new Map<string, RepoContext>();
  return (u) => {
    if (!u.cwd) return { repo: parseRepoSlug(u.repositoryUrl), branch: null, commitSha: null };
    let ctx = byDir.get(u.cwd);
    if (!ctx) {
      ctx = repoContextFor(u.cwd);
      byDir.set(u.cwd, ctx);
    }
    // A folder since deleted, or with no remote, is still the repo Codex
    // recorded, or one this ledger already knows the folder by.
    if (!ctx.repo || ctx.repo.startsWith('local/')) {
      const slug = parseRepoSlug(u.repositoryUrl) ?? knownSlugForDir(db, u.cwd);
      if (slug) return { ...ctx, repo: slug };
    }
    return ctx;
  };
}
