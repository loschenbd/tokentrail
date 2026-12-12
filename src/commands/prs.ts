import type DatabaseType from 'better-sqlite3';
import { offlineReason, readNetworkInputs } from '../lib/network.js';
import { getDb } from '../db/db.js';
import { prLinkStands } from '../lib/attribution.js';
import { buildReceipts, costPerPr, costPerPrJson, loadPrStandings, type CostPerPr, type Receipt } from '../dashboard/data/pr-receipts.js';
import type { PrStanding } from '../lib/attribution.js';
import { GitHubService, parseRepoOwnerName } from '../services/github.js';
import { envelope, openDbFor, printCsv, printJson, round4, toCsv, type OutputFormat } from '../lib/output-format.js';
import { matchSession, reportSessionMatchError } from './session-match.js';
import { readGithubHealth, readPrLookup, recordGithubHealth, recordPrLookup } from '../lib/enrichment-state.js';
import { FailureTally, classifyGithubError, failureWords } from '../lib/lookup-failure.js';

export type PrsBackfillOptions = {
  force?: boolean;
  delayMs?: number;
};

// Mainline names we never look PRs up for.
const MAINLINE = new Set(['main', 'master', 'develop', 'staging']);

export type PrCandidateTuple = { sessionId: string; repo: string; branch: string };

// Discover (session, repo, branch) tuples that need a PR lookup. Two sources:
//   1. usage_events.branch — the branch actually checked out when Claude Code
//      was running. Captured live from JSONL, reliable.
//   2. session_commits.branch — the branch each linked commit was made on
//      (older rows hold git decoration, which expandBranches unpacks). This
//      is how a session reaches the branches its subagents committed to in
//      their own worktrees.
// We union both sources so PR enrichment isn't gated on either alone.
//
// Without force, a tuple whose branch already has a MERGED PR row for that
// session is settled and skipped. Everything else stays a candidate every
// run, so a PR that merges after its first scan still gets picked up, and a
// session that gains a new branch is looked up even if another of its
// branches already merged.
export function findPrCandidateTuples(
  db: DatabaseType.Database,
  opts: { force?: boolean } = {}
): PrCandidateTuple[] {
  const rows = db
    .prepare(
      `SELECT DISTINCT session_id, repo, branch FROM (
         SELECT u.session_id AS session_id, u.repo AS repo, u.branch AS branch
           FROM usage_events u
          WHERE u.repo IS NOT NULL AND u.repo != ''
            AND u.repo NOT LIKE 'local/%'
            AND u.branch IS NOT NULL AND u.branch != ''
            AND u.branch NOT IN ('main','master','develop','staging')
         UNION ALL
         SELECT c.session_id AS session_id, c.repo AS repo, c.branch AS branch
           FROM session_commits c
          WHERE c.repo IS NOT NULL AND c.repo != ''
            AND c.repo NOT LIKE 'local/%'
            AND c.branch IS NOT NULL AND c.branch != ''
       ) AS sources`
    )
    .all() as Array<{ session_id: string; repo: string; branch: string }>;

  const settled = new Set<string>();
  if (!opts.force) {
    for (const p of db
      .prepare(
        `SELECT session_id, repo, head_branch FROM session_prs
          WHERE merged_at IS NOT NULL AND head_branch IS NOT NULL`
      )
      .all() as Array<{ session_id: string; repo: string; head_branch: string }>) {
      settled.add(`${p.session_id}::${p.repo}::${p.head_branch.replace(/^origin\//, '')}`);
    }
  }

  // session_commits.branch may carry git decoration ("HEAD -> feat/foo,
  // origin/feat/foo"); usage_events.branch is already a clean name.
  // expandBranches handles both — a clean name returns itself.
  const tuples: PrCandidateTuple[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    for (const branch of expandBranches(r.branch)) {
      const key = `${r.session_id}::${r.repo}::${branch}`;
      if (seen.has(key) || settled.has(key)) continue;
      seen.add(key);
      tuples.push({ sessionId: r.session_id, repo: r.repo, branch });
    }
  }
  return tuples;
}

// Remove session ↔ PR links that no longer stand (see prLinkStands): the PR
// merged before the session began, or its head branch is no longer one the
// session is linked to — typically left behind by an older commit scan that
// credited the session with another session's commits. Local only; needs no
// GitHub token. Returns the number of links removed.
export function prunePrLinks(db: DatabaseType.Database): number {
  const candidates = new Map<string, Set<string>>();
  for (const t of findPrCandidateTuples(db, { force: true })) {
    const key = `${t.sessionId}::${t.repo}`;
    const set = candidates.get(key);
    if (set) set.add(t.branch);
    else candidates.set(key, new Set([t.branch]));
  }
  const links = db
    .prepare(
      `SELECT p.session_id, p.repo, p.pr_number, p.head_branch, p.merged_at, s.first_seen_at
         FROM session_prs p LEFT JOIN sessions s ON s.session_id = p.session_id`
    )
    .all() as Array<{
    session_id: string;
    repo: string;
    pr_number: number;
    head_branch: string | null;
    merged_at: string | null;
    first_seen_at: string | null;
  }>;
  const drop = db.prepare(
    `DELETE FROM session_prs WHERE session_id = ? AND repo = ? AND pr_number = ?`
  );
  let removed = 0;
  db.transaction(() => {
    for (const l of links) {
      const stands = prLinkStands({
        mergedAt: l.merged_at,
        sessionFirstSeenAt: l.first_seen_at,
        headBranch: l.head_branch,
        candidateBranches: candidates.get(`${l.session_id}::${l.repo}`) ?? new Set(),
      });
      if (!stands) {
        drop.run(l.session_id, l.repo, l.pr_number);
        removed++;
      }
    }
  })();
  return removed;
}

export async function backfillPrs(opts: PrsBackfillOptions = {}): Promise<void> {
  const pruned = prunePrLinks(getDb());
  if (pruned > 0) {
    console.log(`Removed ${pruned} session ↔ PR link${pruned === 1 ? '' : 's'} that no longer stand.`);
  }
  const token = process.env.GITHUB_TOKEN;
  if (!token) {
    const db = getDb();
    // Keep when a token was last seen, so trail health can tell a token that
    // went missing from GitHub never being set up. A lookup recorded before
    // this record existed counts as the last sighting.
    const prev = readGithubHealth(db);
    const lookup = readPrLookup(db);
    const tokenSeenAt = prev ? prev.tokenSeenAt : lookup?.token ? lookup.at : null;
    recordGithubHealth(db, { failure: null, tokenSeenAt });
    recordPrLookup(db, { at: new Date().toISOString(), token: false });
    console.log(
      'GITHUB_TOKEN not set. Add it to .env to enrich sessions with PR data.'
    );
    return;
  }
  // Offline leaves the last lookup on record, so nothing reads as freshly checked.
  const offline = offlineReason(readNetworkInputs());
  if (offline) {
    console.log(`GitHub: skipped PR lookups (${offline}).`);
    return;
  }

  const db = getDb();
  const deduped = findPrCandidateTuples(db, { force: opts.force });

  if (deduped.length === 0) {
    const at = new Date().toISOString();
    recordPrLookup(db, { at, token: true });
    recordGithubHealth(db, { failure: null, tokenSeenAt: at });
    console.log('No session/repo/branch tuples need a PR lookup.');
    return;
  }

  const failures = new FailureTally(classifyGithubError);
  const gh = new GitHubService(token, { onError: (err) => failures.note(err) });
  const firstSeen = new Map(
    (db.prepare(`SELECT session_id, first_seen_at FROM sessions`).all() as Array<{
      session_id: string;
      first_seen_at: string | null;
    }>).map((r) => [r.session_id, r.first_seen_at])
  );
  const insert = db.prepare(`
    INSERT OR REPLACE INTO session_prs (
      session_id, repo, pr_number, pr_title, pr_url, pr_state, head_branch, merged_at
    ) VALUES (
      @session_id, @repo, @pr_number, @pr_title, @pr_url, @pr_state, @head_branch, @merged_at
    )
  `);

  // Cache PR lookups by (repo, branch) so concurrent sessions on the same
  // branch (resume points, multiple terminals) don't burn extra calls.
  type PrCache = { number: number; title: string; state: 'open' | 'closed'; mergedAt: string | null } | null;
  const prCache = new Map<string, PrCache>();
  const delayMs = opts.delayMs ?? 200;

  let inserted = 0;
  let prFound = 0;
  let apiCalls = 0;

  for (const t of deduped) {
    const cacheKey = `${t.repo}::${t.branch}`;
    let pr = prCache.get(cacheKey);
    if (pr === undefined) {
      const parsed = parseRepoOwnerName(t.repo);
      if (!parsed) {
        prCache.set(cacheKey, null);
        pr = null;
      } else {
        const result = await gh.findPrByBranch(parsed.owner, parsed.repo, t.branch);
        apiCalls++;
        // A refused token, a rate limit or no network: every call left would
        // fail the same way.
        if (failures.stopped) break;
        if (delayMs > 0) await sleep(delayMs);
        if (result) {
          pr = {
            number: result.number,
            title: result.title,
            state: result.state,
            mergedAt: result.mergedAt,
          };
          prCache.set(cacheKey, pr);
          prFound++;
        } else {
          prCache.set(cacheKey, null);
          pr = null;
        }
      }
    }

    if (!pr) continue;
    // A PR merged before this session began isn't work the session shipped.
    if (
      !prLinkStands({
        mergedAt: pr.mergedAt,
        sessionFirstSeenAt: firstSeen.get(t.sessionId) ?? null,
        headBranch: null,
        candidateBranches: new Set(),
      })
    ) {
      continue;
    }

    const parsed = parseRepoOwnerName(t.repo);
    if (!parsed) continue;
    insert.run({
      session_id: t.sessionId,
      repo: t.repo,
      pr_number: pr.number,
      pr_title: pr.title,
      pr_url: `https://github.com/${parsed.owner}/${parsed.repo}/pull/${pr.number}`,
      pr_state: pr.mergedAt ? 'merged' : pr.state,
      head_branch: t.branch,
      merged_at: pr.mergedAt,
    });
    inserted++;
  }

  const at = new Date().toISOString();
  const failure = failures.summary(at);
  recordGithubHealth(db, { failure, tokenSeenAt: at });
  // Only a run where every lookup got an answer counts as a fresh lookup:
  // otherwise pages would read a missed PR as "none merged".
  if (!failure) recordPrLookup(db, { at, token: true });
  if (failure?.stopped) {
    console.log(
      `PR lookups stopped: ${failureWords('GitHub', failure)}. ` +
        `${inserted} session ↔ PR link${inserted === 1 ? '' : 's'} written before then.`
    );
    return;
  }
  console.log(
    `PR backfill complete: ${inserted} session ↔ PR links written. ` +
      `${prFound} unique PRs found across ${apiCalls} GitHub call${apiCalls === 1 ? '' : 's'}.` +
      (failure ? ` ${failure.calls} failed: ${failureWords('GitHub', failure)}.` : '')
  );
}

export type SessionPr = {
  repo: string;
  prNumber: number;
  title: string;
  url: string;
  state: string;
  mergedAt: string | null;
};

export function buildSessionPrs(db: DatabaseType.Database, sessionId: string): SessionPr[] {
  return db
    .prepare(
      `SELECT repo, pr_number AS prNumber, pr_title AS title, pr_url AS url, pr_state AS state, merged_at AS mergedAt
       FROM session_prs WHERE session_id = ?
       ORDER BY repo, pr_number`
    )
    .all(sessionId) as SessionPr[];
}

export async function showPrs(sessionPrefix: string, format: OutputFormat = 'text'): Promise<void> {
  const db = openDbFor(format);
  const match = matchSession(db, sessionPrefix);
  if (!match.ok) {
    reportSessionMatchError(match, format);
    return;
  }
  const session = match.session;
  const prs = buildSessionPrs(db, session.sessionId);
  const receipt = buildReceipts(db, [session.sessionId]);
  const standings = loadPrStandings(db, receipt.assignment);
  const perPr = costPerPr(receipt, standings);
  const shipped = receiptShipped(receipt, standings);

  if (format === 'json') {
    printJson(
      envelope('prs', {
        command: 'prs',
        session,
        prs,
        receipt:
          receipt.totalUsd > 0
            ? {
                totalUsd: round4(receipt.totalUsd),
                method: perPr.method,
                methodText: perPr.methodText,
                priceBasis: perPr.priceBasis,
                priceBasisText: perPr.priceBasisText,
                shipped: shipped.map((s) => ({ ...s, usd: round4(s.usd) })),
                otherCommitsUsd: round4(receipt.otherCommitsUsd),
                afterLastCommitUsd: round4(receipt.notShippedUsd),
                costPerPr: costPerPrJson(perPr),
              }
            : null,
      })
    );
    return;
  }
  if (format === 'csv') {
    printCsv(
      toCsv(
        `# tokentrail prs · session ${session.sessionId} · PRs linked to the session · receipt_usd is the session's estimated spend up to each merged PR (session-joined${perPr.priceBasisText ? `, at ${perPr.priceBasisText}` : ''}) · outcome: survived = merged ${perPr.survivalDays}+ days ago with no revert seen`,
        [
          { header: 'repo', value: (p: SessionPr) => p.repo },
          { header: 'pr_number', value: (p) => p.prNumber },
          { header: 'state', value: (p) => p.state },
          { header: 'merged_at', value: (p) => p.mergedAt },
          { header: 'title', value: (p) => p.title },
          { header: 'url', value: (p) => p.url },
          {
            header: 'receipt_usd',
            value: (p) => {
              const s = shipped.find((x) => x.repo === p.repo && x.prNumber === p.prNumber);
              return s ? round4(s.usd) : null;
            },
          },
          {
            header: 'outcome',
            value: (p) => shipped.find((x) => x.repo === p.repo && x.prNumber === p.prNumber)?.outcome ?? null,
          },
        ],
        prs
      )
    );
    return;
  }

  console.log(`Session ${session.sessionId.slice(0, 8)} — ${session.title ?? '(no title)'}`);
  console.log('─'.repeat(96));
  if (prs.length === 0) {
    console.log('No PRs found for this session.');
    console.log('Run `tokentrail prs --backfill` first.');
  }
  for (const p of prs) {
    console.log(`[${p.state.padEnd(6)}]  ${p.repo}#${p.prNumber}  ${p.title}`);
    console.log(`            ${p.url}`);
  }
  const lines = receiptLines(receipt, standings, perPr);
  if (lines.length > 0) {
    console.log('');
    for (const l of lines) console.log(l);
  }
}

// A receipt's shipped PRs in the order they shipped, with what each took
// and how each stands (survived, settling, reverted, revert).
export function receiptShipped(
  r: Receipt,
  standings: Map<string, PrStanding> = new Map()
): Array<{ repo: string | null; prNumber: number | null; title: string | null; usd: number; outcome: string | null; mergedOn: string | null }> {
  return [...r.byPr.entries()]
    .map(([key, usd]) => ({ key, usd, at: r.assignment.shipped.get(key)?.at ?? '', pr: r.assignment.shipped.get(key)?.pr }))
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
    .map((s) => ({
      repo: s.pr?.repo ?? null,
      prNumber: s.pr?.prNumber ?? null,
      title: s.pr?.title ?? null,
      usd: s.usd,
      outcome: standings.get(s.key)?.outcome ?? null,
      mergedOn: standings.get(s.key)?.mergedOn ?? null,
    }));
}

const STANDING_TAG: Record<string, string> = {
  settling: ' (new)',
  reverted: ' (reverted)',
  revert: ' (a revert)',
};

// The session's spend sliced at its commits and merges: what each shipped PR
// took, what went to other commits, and what came after the last one.
export function receiptLines(r: Receipt, standings: Map<string, PrStanding> = new Map(), perPr?: CostPerPr): string[] {
  if (r.totalUsd <= 0) return [];
  const usd = (n: number) => `$${n.toFixed(2)}`.padStart(10);
  const label = (s: string) => (s.length > 72 ? s.slice(0, 71) + '…' : s).padEnd(74);
  const rows: string[] = ['Receipt (estimated)'];
  const shipped = [...r.byPr.entries()]
    .map(([key, cost]) => ({ key, cost, at: r.assignment.shipped.get(key)?.at ?? '', pr: r.assignment.shipped.get(key)?.pr }))
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  for (const s of shipped) {
    const tag = STANDING_TAG[standings.get(s.key)?.outcome ?? ''] ?? '';
    const name = s.pr ? `${s.pr.repo}#${s.pr.prNumber}  ${s.pr.title}` : 'PR';
    // The tag stays visible when a long title is cut.
    const room = 72 - tag.length;
    rows.push(`  ${label((name.length > room ? name.slice(0, room - 1) + '…' : name) + tag)}${usd(s.cost)}`);
  }
  if (r.otherCommitsUsd > 0) rows.push(`  ${label('Commits outside merged PRs')}${usd(r.otherCommitsUsd)}`);
  if (r.notShippedUsd > 0) rows.push(`  ${label('After the last commit (exploration, or work not committed yet)')}${usd(r.notShippedUsd)}`);
  rows.push(`  ${label('Session total')}${usd(r.totalUsd)}`);
  if (shipped.length > 0) {
    const c = perPr;
    rows.push('');
    rows.push(`  Each PR's figure is session-joined: ${c?.methodText ?? 'the spend up to each commit and its merge'}.`);
    if (c?.priceBasisText) rows.push(`  Priced at ${c.priceBasisText}.`);
    if (c) {
      const pct = c.coverage.share === null ? 0 : Math.round(c.coverage.share * 100);
      rows.push(
        `  PRs merged ${c.survivalDays}+ days ago with no revert seen hold ${pct}% of this session's spend` +
          `${c.prsCounted < shipped.length ? '; (new), (reverted) and (a revert) PRs are not counted' : ''}.`
      );
    }
  }
  return rows;
}

// Decorations look like "HEAD -> main, origin/main" or
// "tag: v1, origin/feat/foo, feat/foo". Strip HEAD pointer, tag:
// prefixes, the "origin/" remote prefix, drop mainline, dedupe.
export function expandBranches(raw: string): string[] {
  const out = new Set<string>();
  for (const piece of raw.split(',')) {
    let s = piece.trim();
    if (!s) continue;
    s = s.replace(/^HEAD -> /, '');
    if (s.startsWith('tag:')) continue;
    s = s.replace(/^origin\//, '');
    if (s === 'HEAD' || s === 'origin') continue;
    if (MAINLINE.has(s.toLowerCase())) continue;
    out.add(s);
  }
  return [...out];
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
