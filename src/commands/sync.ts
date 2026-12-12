import { getDb } from '../db/db.js';
import { offlineReason, readNetworkInputs } from '../lib/network.js';
import {
  NotionService,
  buildRollupBody,
  type RollupBodyContext,
  type RollupPagePayload,
} from '../services/notion.js';
import { buildDigestBody, type DigestContext } from '../services/notion-digest.js';
import type { AnomalyKind } from '../../config/anomaly.js';
import { chooseTopAnomaly, type DetectedAnomaly } from '../services/anomalies.js';
import { dashboardBaseUrl } from '../lib/daemon-identity.js';
import { recordNotionSync } from '../lib/enrichment-state.js';
import { FailureTally, classifyNotionError, failureWords } from '../lib/lookup-failure.js';

export type SyncOptions = {
  days?: number;
  force?: boolean;
  delayMs?: number;
  // Re-write the page BODY (Sessions / PRs / Commits sections) for
  // every rollup synced this run. Heavy — issues list+delete+append
  // per page. Use when adding the body feature for the first time or
  // after substantial data changes; not needed for routine syncs.
  rebuildBodies?: boolean;
  /** The fetch the Notion client uses; tests pass one. */
  fetch?: typeof fetch;
};

export type SyncSummary = {
  scanned: number;
  upserted: number;
  skipped: number;
};

// Push feature_rollups rows into the configured Notion database.
//
// Default behavior:
//   - Only sync rows updated since their last Notion sync (or never synced).
//   - --force re-pushes everything.
//   - --days restricts to a recent window.
//
// Notion is treated as a mirror; we never read from it as truth.
export async function runSync(opts: SyncOptions = {}): Promise<SyncSummary> {
  const token = process.env.NOTION_TOKEN;
  const databaseId = process.env.NOTION_DATABASE_ID;
  if (!token || !databaseId) {
    console.log(
      'NOTION_TOKEN or NOTION_DATABASE_ID not set. Add them to .env to sync to Notion.'
    );
    return { scanned: 0, upserted: 0, skipped: 0 };
  }
  const offline = offlineReason(readNetworkInputs());
  if (offline) {
    console.log(`Notion: skipped the sync (${offline}).`);
    return { scanned: 0, upserted: 0, skipped: 0 };
  }

  const db = getDb();
  const params: Record<string, string | number> = {};
  let where = '1=1';
  if (opts.days && opts.days > 0) {
    where += ` AND date >= date('now', '-' || @days || ' days')`;
    params.days = opts.days;
  }
  if (!opts.force) {
    // Sync only rows whose updated_at is newer than synced_to_notion_at
    // (or were never synced). updated_at is bumped on every rollup run, so
    // genuinely-unchanged rollups don't re-push.
    where += ` AND (synced_to_notion_at IS NULL OR updated_at > synced_to_notion_at)`;
  }

  const rows = db
    .prepare(
      `SELECT
         id, date, feature_key, feature_name, repo, branches,
         total_input_tokens, total_output_tokens, total_cost_usd,
         sessions_count, notion_page_id, commit_summary, session_ids
       FROM feature_rollups
       WHERE ${where}
       ORDER BY date DESC, total_cost_usd DESC`
    )
    .all(params) as Array<{
    id: string;
    date: string;
    feature_key: string;
    feature_name: string;
    repo: string | null;
    branches: string | null;
    total_input_tokens: number;
    total_output_tokens: number;
    total_cost_usd: number;
    sessions_count: number;
    notion_page_id: string | null;
    commit_summary: string | null;
    session_ids: string | null;
  }>;

  if (rows.length === 0) {
    recordNotionSync(db, { at: new Date().toISOString(), pushed: 0, failure: null });
    console.log('Notion is already in step with the ledger. Nothing to sync.');
    return { scanned: 0, upserted: 0, skipped: 0 };
  }

  // Each failed call is counted, so trail health can say the sync is failing.
  const failures = new FailureTally(classifyNotionError);
  const notion = new NotionService(token, databaseId, { onError: (err) => failures.note(err), fetch: opts.fetch });
  const markSynced = db.prepare(`
    UPDATE feature_rollups
    SET notion_page_id = @page_id,
        synced_to_notion_at = datetime('now'),
        body_synced_at = COALESCE(@body_synced_at, body_synced_at)
    WHERE id = @id
  `);

  // Prepared statements for body context lookup.
  const sessionsForRollup = db.prepare(`
    SELECT s.session_id, s.title,
           (SELECT COALESCE(SUM(estimated_cost_usd), 0) FROM usage_events e
            WHERE e.session_id = s.session_id) AS cost
    FROM sessions s
    WHERE s.session_id IN (SELECT value FROM json_each(?))
    ORDER BY cost DESC
  `);
  const commitsForRollup = db.prepare(`
    SELECT commit_sha AS sha, subject, repo
    FROM session_commits
    WHERE session_id IN (SELECT value FROM json_each(?))
    ORDER BY authored_at
  `);
  const prsForRollup = db.prepare(`
    SELECT repo, pr_number AS prNumber, pr_title AS title,
           pr_url AS url, pr_state AS state
    FROM session_prs
    WHERE session_id IN (SELECT value FROM json_each(?))
    ORDER BY repo, pr_number
  `);
  const anomaliesForRollup = db.prepare(`
    SELECT kind, date, feature_key, session_id, amount, baseline, multiplier, reason
    FROM anomalies
    WHERE dismissed_at IS NULL
      AND ((feature_key = @feature_key AND date = @date)
        OR (date = @date AND feature_key IS NULL))
  `);

  let upserted = 0;
  let skipped = 0;
  let bodiesWritten = 0;
  const delayMs = opts.delayMs ?? 350;

  for (const r of rows) {
    const rowAnomalies = anomaliesForRollup.all({
      feature_key: r.feature_key,
      date: r.date,
    }) as Array<{
      kind: AnomalyKind;
      date: string;
      feature_key: string | null;
      session_id: string | null;
      amount: number;
      baseline: number;
      multiplier: number;
      reason: string;
    }>;
    const top = chooseTopAnomaly(
      rowAnomalies.map((a) => ({
        kind: a.kind,
        date: a.date,
        feature_key: a.feature_key,
        session_id: a.session_id,
        amount: a.amount,
        baseline: a.baseline,
        multiplier: a.multiplier,
        reason: a.reason,
      })) as DetectedAnomaly[]
    );

    const payload: RollupPagePayload = {
      date: r.date,
      featureKey: r.feature_key,
      featureName: r.feature_name,
      repo: r.repo,
      branches: r.branches ?? '',
      totalInputTokens: r.total_input_tokens,
      totalOutputTokens: r.total_output_tokens,
      totalCostUsd: r.total_cost_usd,
      sessions: r.sessions_count,
      commitSummary: r.commit_summary,
      isAnomaly: top !== null,
      anomalyReason: top?.reason ?? null,
      type: 'Rollup',
    };

    let pageId = r.notion_page_id;
    if (!pageId) {
      const before = failures.count;
      pageId = await notion.findExistingPage(r.feature_key, r.date);
      // A lookup that failed can't say there's no page yet: creating one
      // could leave two pages for the same day. Leave the row for next time.
      if (failures.count > before) {
        skipped++;
        if (failures.stopped) break;
        if (delayMs > 0) await sleep(delayMs);
        continue;
      }
    }

    // Build body context once per row — both the create path (children)
    // and the rebuild path (rebuildPageBody) use the same shape.
    const sessionIds = (r.session_ids ?? '')
      .split(',')
      .filter((s) => s.length > 0);
    const body = sessionIds.length > 0
      ? buildBodyContext(sessionIds, {
          sessionsForRollup,
          commitsForRollup,
          prsForRollup,
        })
      : null;
    const dashboardUrl = `${dashboardBaseUrl()}/feature/${encodeURIComponent(r.feature_key)}?days=30`;
    const children = body ? buildRollupBody(body, { dashboardUrl }) : [];

    const result = await notion.upsertPage(
      payload,
      pageId,
      children.length > 0 ? children : undefined
    );
    if (!result) {
      skipped++;
      if (failures.stopped) break;
      if (delayMs > 0) await sleep(delayMs);
      continue;
    }

    let bodySyncedAt: string | null = null;
    if (result.created) {
      // pages.create already wrote the children — stamp body_synced_at.
      bodySyncedAt = new Date().toISOString();
      bodiesWritten++;
    } else if (opts.rebuildBodies && children.length > 0) {
      // For existing pages, rebuild the body when explicitly requested.
      const ok = await notion.rebuildPageBody(result.pageId, children);
      if (ok) {
        bodySyncedAt = new Date().toISOString();
        bodiesWritten++;
      }
      // Heavy operation — give Notion extra breathing room afterward.
      if (delayMs > 0) await sleep(delayMs);
    }

    markSynced.run({
      id: r.id,
      page_id: result.pageId,
      body_synced_at: bodySyncedAt,
    });
    upserted++;
    if (delayMs > 0) await sleep(delayMs);
  }

  const bodyNote = bodiesWritten > 0
    ? ` (${bodiesWritten} ${bodiesWritten === 1 ? 'body' : 'bodies'} written)`
    : '';
  if (failures.stopped) {
    const f = failures.summary(new Date().toISOString())!;
    recordNotionSync(db, { at: f.at, pushed: upserted, failure: f });
    const left = rows.length - upserted;
    console.log(
      `Notion sync stopped: ${failureWords('Notion', f)}. ` +
        `${upserted} page${upserted === 1 ? '' : 's'} upserted; ${left} left for the next sync${bodyNote}.`
    );
    return { scanned: rows.length, upserted, skipped: left };
  }
  console.log(
    `Notion sync complete: ${upserted} page${upserted === 1 ? '' : 's'} ` +
      `upserted, ${skipped} skipped${bodyNote}.`
  );

  const digestResult = await syncWeeklyDigest(db, notion);
  if (digestResult) {
    console.log(`Weekly digest synced for week of ${digestResult.weekStart}.`);
  }

  const failure = failures.summary(new Date().toISOString());
  recordNotionSync(db, { at: new Date().toISOString(), pushed: upserted, failure });
  if (failure) {
    console.log(`${failure.calls} Notion call${failure.calls === 1 ? '' : 's'} failed: ${failureWords('Notion', failure)}.`);
  }
  return { scanned: rows.length, upserted, skipped };
}

function buildBodyContext(
  sessionIds: string[],
  prepared: {
    sessionsForRollup: ReturnType<typeof getDb>['prepare'] extends (s: string) => infer R
      ? R
      : never;
    commitsForRollup: ReturnType<typeof getDb>['prepare'] extends (s: string) => infer R
      ? R
      : never;
    prsForRollup: ReturnType<typeof getDb>['prepare'] extends (s: string) => infer R
      ? R
      : never;
  }
): RollupBodyContext {
  const json = JSON.stringify(sessionIds);
  const sessions = (prepared.sessionsForRollup.all(json) as Array<{
    session_id: string;
    title: string | null;
    cost: number;
  }>).map((r) => ({
    sessionId: r.session_id,
    title: r.title,
    cost: r.cost ?? 0,
  }));
  const commits = (prepared.commitsForRollup.all(json) as Array<{
    sha: string;
    subject: string;
    repo: string | null;
  }>).map((r) => ({ sha: r.sha, subject: r.subject, repo: r.repo }));
  // Dedupe PRs across sessions (multiple sessions can point at the same PR).
  const prMap = new Map<string, RollupBodyContext['prs'][number]>();
  for (const p of prepared.prsForRollup.all(json) as Array<{
    repo: string;
    prNumber: number;
    title: string;
    url: string;
    state: string;
  }>) {
    const k = `${p.repo}#${p.prNumber}`;
    if (!prMap.has(k)) prMap.set(k, p);
  }
  return { sessions, commits, prs: [...prMap.values()] };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function syncWeeklyDigest(
  db: ReturnType<typeof getDb>,
  notion: NotionService
): Promise<{ weekStart: string } | null> {
  // Monday of the current week. SQLite: 'weekday 0' goes to next Sunday;
  // shifting back 6 days lands on the most recent Monday (works for any
  // day of the week including Monday itself).
  const weekStart = (db
    .prepare(`SELECT date('now', 'weekday 0', '-6 days') AS d`)
    .get() as { d: string }).d;
  const weekEnd = (db.prepare(`SELECT date(?, '+6 days') AS d`).get(weekStart) as { d: string }).d;
  const priorStart = (db.prepare(`SELECT date(?, '-7 days') AS d`).get(weekStart) as { d: string }).d;
  const priorEnd = (db.prepare(`SELECT date(?, '-1 days') AS d`).get(weekStart) as { d: string }).d;

  const weekTotal = (db
    .prepare(`SELECT COALESCE(SUM(total_cost_usd), 0) AS t FROM feature_rollups WHERE date >= ? AND date <= ?`)
    .get(weekStart, weekEnd) as { t: number }).t;
  const priorTotal = (db
    .prepare(`SELECT COALESCE(SUM(total_cost_usd), 0) AS t FROM feature_rollups WHERE date >= ? AND date <= ?`)
    .get(priorStart, priorEnd) as { t: number }).t;

  const topFeatures = db
    .prepare(`
      SELECT feature_key AS featureKey,
             MAX(feature_name) AS featureName,
             ROUND(SUM(total_cost_usd), 2) AS costUsd,
             SUM(sessions_count) AS sessions
      FROM feature_rollups
      WHERE date >= ? AND date <= ?
      GROUP BY feature_key
      ORDER BY costUsd DESC
      LIMIT 5
    `)
    .all(weekStart, weekEnd) as DigestContext['topFeatures'];

  const anomalies = db
    .prepare(`SELECT kind, date, reason FROM anomalies WHERE dismissed_at IS NULL AND date >= ? AND date <= ? ORDER BY multiplier DESC`)
    .all(weekStart, weekEnd) as DigestContext['anomalies'];

  const recentCommits = db
    .prepare(`SELECT commit_sha AS sha, subject, repo FROM session_commits WHERE authored_at IS NOT NULL ORDER BY authored_at DESC LIMIT 10`)
    .all() as DigestContext['recentCommits'];

  const openPrs = db
    .prepare(`SELECT DISTINCT repo, pr_number AS prNumber, pr_title AS title, pr_url AS url, pr_state AS state FROM session_prs WHERE pr_state = 'open' ORDER BY repo, pr_number LIMIT 20`)
    .all() as DigestContext['openPrs'];

  const body = buildDigestBody({
    weekStart,
    weekTotalUsd: weekTotal,
    priorWeekTotalUsd: priorTotal,
    topFeatures,
    anomalies,
    recentCommits,
    openPrs,
  });
  const pageId = await notion.upsertDigestPage(weekStart, weekTotal, body);
  return pageId ? { weekStart } : null;
}
