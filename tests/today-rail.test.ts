import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type DatabaseType from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { runMigrations } from '../src/db/migrations.js';
import { _setDbForTest } from '../src/db/db.js';
import { _setSettingsDirForTest } from '../src/lib/settings.js';
import { resetConfigCache } from '../src/lib/config.js';
import { seedDemoFindingStates, seedDemoLedger } from '../src/demo/ledger.js';
import { runRollup } from '../src/commands/rollup.js';
import { buildServer } from '../src/dashboard/server.js';
import { buildReceipts } from '../src/dashboard/data/pr-receipts.js';
import { buildRailFindings, prCosts, RAIL_FINDINGS, type RailFinding } from '../src/dashboard/data/today-rail.js';
import { findingValue, renderRailFindings, renderShippedToday, shippedSentence } from '../src/dashboard/render/today-rail.js';
import { countInWords } from '../src/dashboard/render/honest.js';
import { activity, cacheShare, renderRunning } from '../src/dashboard/render/running.js';
import type { RunningSession } from '../src/dashboard/data/running.js';
import type { TodayVM } from '../src/dashboard/data/today.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3') as typeof DatabaseType;

const NOW = new Date('2026-12-11T15:00:00Z');
const DAY = 86_400_000;

// ── Findings ─────────────────────────────────────────────────────────────────

function findingsDb(): DatabaseType.Database {
  const db = new Database(':memory:');
  runMigrations(db);
  return db;
}

type Seed = {
  kind?: string;
  feature?: string | null;
  session?: string | null;
  severity?: 'low' | 'medium' | 'high';
  extra?: number | null;
  mult?: number;
  sessions?: string[];
  firstSeenDaysAgo?: number;
  dismissed?: boolean;
  snoozed?: boolean;
  resolved?: boolean;
  reason?: string;
};

let seeded = 0;
function seedFinding(db: DatabaseType.Database, o: Seed): number {
  const iso = (daysAgo: number) => new Date(NOW.getTime() - daysAgo * DAY).toISOString();
  // (kind, date, feature, session) is unique: each gets its own session. The
  // date is recent, so "new" turns on first_seen_at alone.
  const date = '2026-12-10';
  const session = o.session ?? `seed-${seeded++}`;
  const info = db.prepare(
    `INSERT INTO anomalies (kind, date, feature_key, session_id, amount, baseline, multiplier, reason, severity,
                            extra_usd, evidence_json, first_seen_at, last_seen_at, dismissed_at, snoozed_until, resolved_at)
     VALUES (?, ?, ?, ?, 40, 10, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    o.kind ?? 'spike_day',
    date,
    o.feature ?? null,
    session,
    o.mult ?? 2,
    o.reason ?? 'a reason',
    o.severity ?? 'medium',
    o.extra ?? null,
    o.sessions ? JSON.stringify({ sessions: o.sessions.map((sessionId) => ({ sessionId })) }) : null,
    iso(o.firstSeenDaysAgo ?? 30),
    iso(0),
    o.dismissed ? iso(1) : null,
    // The snooze check reads SQLite's clock, not NOW, so a snooze dated from
    // NOW runs out on the real calendar (NOW + 3 days did, on 2026-12-14).
    o.snoozed ? '2999-01-01T00:00:00Z' : null,
    o.resolved ? iso(0) : null,
  );
  return Number(info.lastInsertRowid);
}

describe('buildRailFindings', () => {
  test('new first, then priced, then severity; set-aside and settled ones wait on the Findings page', () => {
    const db = findingsDb();
    // Each pair differs in one thing, and the tie-breaks after it (a bigger
    // multiplier, an earlier row) would put the wrong one first.
    const oldPriced = seedFinding(db, { severity: 'high', extra: 50, mult: 9, reason: 'old priced high' });
    const newHigh = seedFinding(db, { severity: 'high', firstSeenDaysAgo: 0, mult: 9, reason: 'new high' });
    const newPriced = seedFinding(db, { kind: 'cache_rebuild', severity: 'low', extra: 7.05, firstSeenDaysAgo: 0, sessions: ['s-a', 's-b', 's-c'], reason: 'new priced' });
    seedFinding(db, { severity: 'high', firstSeenDaysAgo: 0, dismissed: true });
    seedFinding(db, { severity: 'high', firstSeenDaysAgo: 0, snoozed: true });
    seedFinding(db, { severity: 'high', firstSeenDaysAgo: 0, resolved: true });
    const f = buildRailFindings(db, { now: NOW });
    assert.deepEqual(f.items.map((i) => i.id), [newPriced, newHigh, oldPriced]);
    assert.equal(f.active, 3);
    assert.equal(f.fresh, 2);
    // Among old, unpriced ones, the more severe leads, even with a smaller multiplier.
    const db2 = findingsDb();
    const low = seedFinding(db2, { severity: 'low', mult: 9 });
    const high = seedFinding(db2, { severity: 'high', mult: 2 });
    assert.deepEqual(buildRailFindings(db2, { now: NOW }).items.map((i) => i.id), [high, low]);
    // A finding over several sessions opens the costliest, and says how many.
    assert.equal(f.items[0]!.href, '/session/s-a');
    assert.equal(f.items[0]!.sessions, 3);
  });

  test(`shows at most ${RAIL_FINDINGS}; a feature finding opens the feature, a meter one opens limits, a day its day`, () => {
    const db = findingsDb();
    seedFinding(db, { kind: 'burning_feature', feature: 'offline maps', severity: 'high' });
    seedFinding(db, { kind: 'meter_drift', severity: 'high' });
    for (let i = 0; i < 4; i++) seedFinding(db, { kind: 'hot_session' });
    const f = buildRailFindings(db, { now: NOW });
    assert.equal(f.items.length, RAIL_FINDINGS);
    assert.equal(f.active, 6);
    // The two high ones lead; a finding with its own session opens that.
    assert.deepEqual(f.items.slice(0, 2).map((i) => i.href).sort(), ['/feature/offline%20maps', '/limits']);
    assert.match(f.items[2]!.href!, /^\/session\/seed-\d+$/);
    assert.equal(f.items[2]!.sessions, 1);
    // A heavy day opens Spend on that day.
    const db2 = findingsDb();
    seedFinding(db2, { kind: 'spike_day' });
    assert.equal(buildRailFindings(db2, { now: NOW }).items[0]!.href, '/spend?from=2026-12-10&to=2026-12-10');
  });

  test("a feature's or project's page keeps the findings on its features or its sessions", () => {
    const db = findingsDb();
    const onFeature = seedFinding(db, { feature: 'offline-maps' });
    const ownSession = seedFinding(db, { session: 's-own' });
    const ofSeveral = seedFinding(db, { kind: 'cache_rebuild', sessions: ['s-elsewhere', 's-own'] });
    seedFinding(db, { feature: 'saved-searches' });
    seedFinding(db, { session: 's-other' });
    seedFinding(db, { kind: 'meter_drift' });
    const kept = (within: { featureKeys: string[]; sessionIds: string[] }) =>
      buildRailFindings(db, { now: NOW, within }).items.map((i) => i.id).sort((a, b) => a - b);
    assert.deepEqual(kept({ featureKeys: ['offline-maps'], sessionIds: ['s-own'] }), [onFeature, ownSession, ofSeveral]);
    assert.deepEqual(kept({ featureKeys: ['offline-maps'], sessionIds: [] }), [onFeature]);
    // Nothing to keep: nothing kept, not everything.
    assert.deepEqual(kept({ featureKeys: [], sessionIds: [] }), []);
    assert.equal(buildRailFindings(db, { now: NOW, within: { featureKeys: [], sessionIds: [] } }).active, 0);
  });

  test('hidden projects keep their findings off Today too', () => {
    const db = findingsDb();
    db.prepare(`INSERT INTO feature_rollups (id, date, feature_key, feature_name, repo, total_cost_usd)
                VALUES ('r1', '2026-12-10', 'secret-plan', 'Secret plan', 'fernwood/secret-garden', 5)`).run();
    seedFinding(db, { feature: 'secret-plan', severity: 'high' });
    const visible = seedFinding(db, {});
    const f = buildRailFindings(db, { now: NOW, hidden: ['secret-garden'] });
    assert.deepEqual(f.items.map((i) => i.id), [visible]);
  });

  test('a muted kind stays on the Findings page and out of the count', () => {
    const db = findingsDb();
    seedFinding(db, { kind: 'retry_loop', severity: 'high', firstSeenDaysAgo: 0, extra: 9 });
    const heard = seedFinding(db, {});
    const f = buildRailFindings(db, { now: NOW, muted: ['retry_loop'] });
    assert.deepEqual(f.items.map((i) => i.id), [heard]);
    assert.equal(f.active, 1);
    assert.equal(f.fresh, 0);
  });
});

// ── Running now ──────────────────────────────────────────────────────────────

function session(over: Omit<Partial<RunningSession>, 'cache'> & { cache?: Partial<RunningSession['cache']> } = {}): RunningSession {
  const at = NOW.getTime();
  return {
    sessionId: 's1',
    title: 'Tighten the tile eviction',
    href: '/session/s1',
    feature: { key: 'offline-maps', name: 'Offline maps', href: '/feature/offline-maps' },
    usd: 13.19,
    lastHourUsd: 4.2,
    calls: 70,
    lastCallAt: new Date(at - 30_000).toISOString(),
    ...over,
    cache: {
      ttl: '5m',
      expiresAt: new Date(at + 3 * 60_000).toISOString(),
      msLeft: 3 * 60_000,
      warm: true,
      tokens: 90_000,
      rebuildUsd: 0.95,
      basis: 'inferred',
      from: new Date(at - 2 * 60_000).toISOString(),
      ...over.cache,
    },
  };
}

describe('Running now, the glass panel', () => {
  test("each session's bar is what's left of its cache, ticking from data-expires and data-ttl-ms", () => {
    assert.equal(cacheShare(3 * 60_000, '5m'), '60%');
    assert.equal(cacheShare(30 * 60_000, '1h'), '50%');
    assert.equal(cacheShare(-1, '5m'), '0%');
    assert.equal(cacheShare(10 * 60_000, '5m'), '100%');
    const html = renderRunning([session()], NOW.getTime());
    assert.match(html, /<section class="card glass running-card" id="running-card"/);
    assert.match(html, /<h2 class="label" id="running-h">Running now/);
    assert.match(html, /<span class="pill live">1 live<\/span>/);
    assert.match(html, /<li class="rn-row" data-ttl-ms="300000">/);
    assert.match(html, /<div class="rn-bar" aria-hidden="true" data-cache="[^"]+" data-tip="[^"]+"><i style="--p:60%"><\/i><\/div>/);
    assert.match(html, /data-expires="/);
    assert.match(html, /rebuild ≈ \$0\.95 if it lapses/);
  });

  test('the last minute is marked; a lapsed cache has an empty bar', () => {
    const soon = renderRunning([session({ cache: { msLeft: 40_000 } })], NOW.getTime());
    assert.match(soon, /class="rn-row rn-soon"/);
    // Claude Code can report a cache lapsed with time still on its clock.
    const lapsed = renderRunning([session({ cache: { msLeft: 120_000, warm: false, basis: 'reported' } })], NOW.getTime());
    assert.match(lapsed, /class="rn-row rn-lapsed"/);
    assert.match(lapsed, /--p:0%/);
    assert.doesNotMatch(lapsed, /rn-soon/);
  });

  test("active while calls come in, then quiet: it doesn't claim to know why", () => {
    assert.deepEqual(activity(new Date(NOW.getTime() - 30_000).toISOString(), NOW.getTime()), { text: 'active', active: true });
    assert.deepEqual(activity(new Date(NOW.getTime() - 4 * 60_000 - 5_000).toISOString(), NOW.getTime()), { text: 'quiet 4 min', active: false });
    const quiet = renderRunning([session({ lastCallAt: new Date(NOW.getTime() - 14 * 60_000).toISOString() })], NOW.getTime());
    assert.match(quiet, /<span class="pill idle">quiet 14 min<\/span>/);
    assert.doesNotMatch(quiet, /waiting on you/);
  });
});

// ── The rail's findings ──────────────────────────────────────────────────────

function railFinding(over: Partial<RailFinding> = {}): RailFinding {
  return {
    id: 7, kind: 'cache_rebuild', title: 'The cache lapsed before 9 calls', detail: 'Most came after 5–60 minutes idle.',
    extraUsd: 7.05, multiplier: 2, fix: 'Compact before a long break.', href: '/session/s-a', sessions: 1, fresh: true, ...over,
  };
}

describe('renderRailFindings', () => {
  test('each finding: a mark, what happened, its price, the figures, and what to do about it', () => {
    const html = renderRailFindings({ items: [railFinding()], active: 1, fresh: 1 });
    assert.match(html, /<div class="find" data-anomaly-id="7">/);
    assert.match(html, /<span class="g" aria-hidden="true">↻<\/span><span class="t">The cache lapsed before 9 calls<\/span>/);
    assert.match(html, /<span class="v num"[^>]*>\$7\.05<\/span>/);
    assert.match(html, /<span class="d">Most came after 5–60 minutes idle\.<\/span>\s*<span class="d">Compact before a long break\.<\/span>/);
    // Snooze and dismiss post to the same routes the Findings page uses.
    // They wrap as a pair.
    assert.match(html, /<a href="\/session\/s-a">Open the session<\/a><span class="acts-set"><button type="button" class="anomaly-action" data-action="snooze" title="[^"]+">Snooze a week<\/button><button type="button" class="anomaly-action" data-action="dismiss">Dismiss<\/button><\/span>/);
    assert.match(renderRailFindings({ items: [railFinding({ kind: 'retry_loop' })], active: 1, fresh: 1 }), /<span class="g" aria-hidden="true">⟲<\/span>/);
    assert.match(html, /<a class="rail-aside" href="\/findings">1 new<\/a>/);
    assert.doesNotMatch(html, /All \d+ findings/);
  });

  test('a multiplier shows only when it is a real ratio; 9999× means nothing to compare with', () => {
    assert.match(findingValue(railFinding({ extraUsd: null, multiplier: 2.04 })), />2\.0×</);
    assert.equal(findingValue(railFinding({ extraUsd: null, multiplier: 9999 })), '');
    assert.equal(findingValue(railFinding({ extraUsd: null, multiplier: 1 })), '');
  });

  test('escapes what it is given, names the costliest of several sessions, and links to the rest', () => {
    const html = renderRailFindings({
      items: [railFinding({ title: '<img src=x>', detail: '', fix: null, sessions: 3 })],
      active: 13, fresh: 0,
    });
    assert.doesNotMatch(html, /<img/);
    assert.match(html, /&lt;img src=x&gt;/);
    assert.match(html, />Open the costliest of 3 sessions</);
    assert.match(html, />13 open</);
    assert.match(html, /<a href="\/findings">All 13 findings<\/a>/);
  });

  test('nothing to look at says so, calmly', () => {
    const html = renderRailFindings({ items: [], active: 0, fresh: 0 });
    assert.match(html, /Nothing needs a look/);
    assert.doesNotMatch(html, /rail-aside|data-anomaly-id/);
  });
});

// ── Shipped today ────────────────────────────────────────────────────────────

const notFetched = { kind: 'not-fetched' as const, reason: 'Commits since the last PR lookup are not checked yet.' };
const notRecorded = { kind: 'not-recorded' as const, reason: 'No GitHub remote.' };

function shipped(over: Partial<TodayVM['shipped']> = {}): TodayVM['shipped'] {
  return { prCount: 0, mergedCount: 0, commitCount: 0, items: [], merged: [], knowledge: { commits: null, prs: null }, ...over };
}

describe('counts in words', () => {
  test('complete, partial, unknown and not recorded never look alike', () => {
    const pr = { one: 'PR merged', many: 'PRs merged', bare: 'PRs' };
    assert.equal(countInWords(2, pr, null), '2 PRs merged');
    assert.equal(countInWords(1, pr, null), '1 PR merged');
    assert.equal(countInWords(0, pr, null), '0 PRs merged');
    const partial = countInWords(2, pr, notFetched, { capital: true });
    assert.match(partial, /^At least 2 PRs merged <span class="hv hv-note" tabindex="0" data-why="Maybe more: Commits since/);
    assert.match(partial, />\(not all checked yet\)</);
    assert.doesNotMatch(partial, /\+\?/);
    assert.match(countInWords(0, pr, notFetched, { capital: true }), /hv-unfetched[^>]*>PRs not checked yet/);
    assert.match(countInWords(0, pr, notRecorded, { capital: true }), /hv-none[^>]*><span aria-hidden="true">No PRs on record/);
    assert.equal(countInWords(3, pr, notRecorded), '3 PRs merged');
  });

  test('the sentence carries both counts and the open PRs', () => {
    assert.equal(shippedSentence(shipped({ prCount: 3, mergedCount: 2, commitCount: 5 })), '2 PRs merged and 5 commits. 1 PR open, not merged yet.');
    assert.match(shippedSentence(shipped({ prCount: 2, mergedCount: 2, commitCount: 1, knowledge: { prs: notFetched, commits: null } })), /^At least 2 PRs merged .*\(not all checked yet\).* and 1 commit\.$/);
  });
});

describe('renderShippedToday', () => {
  const merged = [{ repo: 'fernwood/lanterns', number: 88, title: 'Load plugins from a manifest', at: '2026-12-11T10:40:00' }];

  test('each merged PR opens its receipt, with what it cost and how that was worked out', () => {
    const costs = new Map([['fernwood/lanterns#88', { usd: 38.1, basis: 'list-price' as const }]]);
    const html = renderShippedToday(shipped({ prCount: 1, mergedCount: 1, commitCount: 3, merged }), costs);
    assert.match(html, /<p class="ship-sum">1 PR merged and 3 commits\.<\/p>/);
    assert.match(html, /<a href="\/pr\/fernwood\/lanterns\/88"><b>#88 Load plugins from a manifest<\/b><\/a><span class="num">≈ \$38\.10<\/span>/);
    assert.match(html, /lanterns · merged 10:40 · <span class="hv" tabindex="0" data-why="Session-joined: each PR gets the spend of the sessions that made its commits[^"]*Priced at API list prices on the day of use\.">joined by session, list price on the day<\/span>/);
  });

  test("a PR with no spend joined to it says the cost is unknown, never $0", () => {
    const html = renderShippedToday(shipped({ prCount: 1, mergedCount: 1, merged }), new Map());
    assert.match(html, /hv-none[^>]*><span aria-hidden="true">cost unknown/);
    assert.doesNotMatch(html, /≈ \$0/);
  });

  test('nothing to list: one line that says whether anyone looked', () => {
    assert.match(renderShippedToday(shipped(), new Map()), /Nothing shipped yet\. The trail is still being walked\./);
    const unchecked = renderShippedToday(shipped({ prCount: 1, mergedCount: 0, knowledge: { commits: notFetched, prs: null } }), new Map());
    assert.match(unchecked, /Today&#39;s commits <span class="hv hv-unfetched"|Today's commits <span class="hv hv-unfetched"/);
    assert.match(unchecked, /1 PR open, not merged yet\./);
    assert.doesNotMatch(unchecked, /ship-list/);
    assert.match(renderShippedToday(shipped({ knowledge: { commits: notRecorded, prs: null } }), new Map()), /Not recorded: No GitHub remote\./);
  });

  test('commits but no merged PR: the commits are the list', () => {
    const html = renderShippedToday(shipped({ commitCount: 1, items: [{ kind: 'commit', title: 'fix: <b>tiles</b>', at: '' }] }), new Map());
    assert.match(html, /<li class="ship-commit"><span>fix: &lt;b&gt;tiles&lt;\/b&gt;<\/span><\/li>/);
  });
});

// ── Over the demo ledger ─────────────────────────────────────────────────────

describe('prCosts', () => {
  test("a merged PR's cost is its receipt's figure; an open PR has none yet", () => {
    const db = new Database(':memory:');
    runMigrations(db);
    seedDemoLedger(db, { now: new Date() });
    const ids = (n: number) => (db.prepare(`SELECT DISTINCT session_id AS id FROM session_prs WHERE repo = 'fernwood/atlas' AND pr_number = ?`).all(n) as Array<{ id: string }>).map((r) => r.id);
    const want = buildReceipts(db, ids(412)).byPr.get('fernwood/atlas#412')!;
    assert.ok(want > 0);
    const costs = prCosts(db, [{ repo: 'fernwood/atlas', number: 412 }, { repo: 'fernwood/atlas', number: 418 }, { repo: 'fernwood/atlas', number: 9999 }]);
    assert.equal(costs.get('fernwood/atlas#412')!.usd, Math.round(want * 100) / 100);
    assert.equal(costs.get('fernwood/atlas#412')!.basis, 'list-price');
    assert.equal(costs.has('fernwood/atlas#418'), false);
    assert.equal(costs.has('fernwood/atlas#9999'), false);
    assert.equal(prCosts(db, []).size, 0);
  });
});

describe('GET / (Today): the rail', () => {
  let app: FastifyInstance;
  let dir: string;
  const env = process.env.TOKENTRAIL_CONFIG;

  // As `tokentrail demo` builds it: the ledger, a rollup (which raises the
  // findings), then the findings' states.
  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'tt-today-rail-'));
    _setSettingsDirForTest(dir);
    writeFileSync(join(dir, 'config.json'), '{}');
    process.env.TOKENTRAIL_CONFIG = join(dir, 'config.json');
    resetConfigCache();
    const db = new Database(':memory:');
    runMigrations(db);
    seedDemoLedger(db, { now: new Date() });
    _setDbForTest(db);
    const log = console.log;
    console.log = () => {};
    try {
      await runRollup({ cluster: false });
    } finally {
      console.log = log;
    }
    seedDemoFindingStates(db);
    app = buildServer({ defaultDays: 30, authToken: null, freshen: false, limits: async () => null });
  });

  after(async () => {
    await app.close();
    _setDbForTest(null);
    _setSettingsDirForTest(null);
    if (env === undefined) delete process.env.TOKENTRAIL_CONFIG;
    else process.env.TOKENTRAIL_CONFIG = env;
    resetConfigCache();
    rmSync(dir, { recursive: true, force: true });
  });

  test('Running now first, then the findings, then Shipped today', async () => {
    const page = (await app.inject({ url: '/' })).body;
    const order = ['<aside class="side-col">', '<div id="running-slot" class="running-slot"><section class="card glass running-card"', '<section class="card find-card"', '<section class="card shipped-card"'];
    const at = order.map((s) => page.indexOf(s));
    assert.ok(at.every((i) => i > 0), `missing: ${order.filter((_, i) => at[i]! < 0).join(', ')}`);
    assert.deepEqual([...at].sort((a, b) => a - b), at, 'in that order');
    assert.match(page, /<div class="layout today-layout">/);
    const finds = (page.match(/<div class="find" data-anomaly-id="\d+">/g) ?? []).length;
    assert.ok(finds >= 1 && finds <= RAIL_FINDINGS, `${finds} findings`);
    // The old side column is gone: no "+?" and no list of bare anomaly rows.
    assert.doesNotMatch(page, /hv-partial|class="anomaly-row"|No anomalies today/);
  });

  test('the panel Today refetches each minute is the same glass one', async () => {
    const frag = (await app.inject({ url: '/fragment/running' })).body;
    assert.match(frag, /^<section class="card glass running-card" id="running-card"/);
  });
});
