import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import type DatabaseType from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { buildDayTrail } from '../src/dashboard/data/day-trail.js';
import { buildWhatItBuilt, type WhatItBuilt } from '../src/dashboard/data/what-it-built.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3') as typeof DatabaseType;

// A Thursday afternoon, local time, over a made-up ledger that has every
// outcome: a branch whose PR merged mid-day (with spend after the merge), an
// open PR, a branch with no PR, a branch git saw merge with no PR, a topic on
// the main line, an unsorted main line, a labelled session, a folder outside
// git, a scratchpad, yesterday, and a hidden project.
const NOW = new Date(2026, 11, 10, 14, 30);
const at = (h: number, m = 0, daysAgo = 0) => new Date(2026, 11, 10 - daysAgo, h, m).toISOString();
const ATLAS = 'acme/atlas';

type Ev = {
  ts: string; usd: number; session?: string; repo?: string | null; branch?: string | null; dir?: string;
  topic?: [string, string]; model?: string; input?: number; output?: number; read?: number; write?: number; write1h?: number;
};

let seq = 0;
function ev(db: DatabaseType.Database, e: Ev): void {
  db.prepare(
    `INSERT INTO usage_events (id, session_id, timestamp, model, estimated_cost_usd, repo, branch, project_dir,
                               inferred_feature_key, inferred_feature_name,
                               input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cache_write_1h_tokens)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    `e${++seq}`, e.session ?? 's1', e.ts, e.model ?? 'claude-opus-5-5', e.usd, e.repo === undefined ? ATLAS : e.repo,
    e.branch === undefined ? 'main' : e.branch, e.dir ?? '/Users/demo/code/atlas', e.topic?.[0] ?? null, e.topic?.[1] ?? null,
    e.input ?? 0, e.output ?? 0, e.read ?? 0, e.write ?? 0, e.write1h ?? 0
  );
}

function pr(db: DatabaseType.Database, repo: string, n: number, branch: string, state: string, mergedAt: string | null): void {
  db.prepare(`INSERT INTO session_prs (session_id, repo, pr_number, pr_title, pr_state, head_branch, merged_at) VALUES ('s1', ?, ?, ?, ?, ?, ?)`)
    .run(repo, n, `PR ${n}`, state, branch, mergedAt);
}

function ledger(): DatabaseType.Database {
  const db = new Database(':memory:');
  runMigrations(db);
  // feat/maps: $10 before PR #5 merged at noon, $2 after it.
  ev(db, { ts: at(9), usd: 10, branch: 'feat/maps' });
  ev(db, { ts: at(13), usd: 2, branch: 'feat/maps' });
  pr(db, ATLAS, 5, 'feat/maps', 'merged', at(12));
  // Its PR named it, from the label: a name given, not inferred.
  db.prepare(
    `INSERT INTO work_units (id, repo, branch, feature_key, feature_name, first_seen_at, last_seen_at, status, pr_title, pr_labels, github_enriched_at)
     VALUES ('w1', ?, 'feat/maps', 'offline-maps', 'Offline maps', ?, ?, 'merged', 'Cache map tiles', '["Offline maps"]', ?)`
  ).run(ATLAS, at(9), at(13), at(13));
  // feat/tiles has an open PR; feat/nopr has none; feat/direct merged in git.
  ev(db, { ts: at(10), usd: 4, branch: 'feat/tiles' });
  pr(db, ATLAS, 6, 'origin/feat/tiles', 'open', null);
  ev(db, { ts: at(10, 30), usd: 3, branch: 'feat/nopr' });
  ev(db, { ts: at(11), usd: 5, branch: 'feat/direct' });
  db.prepare(`INSERT INTO branch_merges (repo, branch, merged_at, source_sha) VALUES (?, 'feat/direct', ?, 'abc')`).run(ATLAS, at(12, 30));
  // The main line: a topic, an unsorted stretch, and plain main.
  ev(db, { ts: at(11, 30), usd: 6, topic: ['offline-search', 'Offline search'] });
  ev(db, { ts: at(11, 40), usd: 1, topic: ['uncategorized-mainline', 'Unattributed'] });
  ev(db, { ts: at(11, 50), usd: 1.5 });
  // A labelled session on main; a folder outside git; a scratchpad.
  ev(db, { ts: at(12, 10), usd: 2, session: 's-label' });
  db.prepare(`INSERT INTO sessions (session_id, feature_override, feature_override_name) VALUES ('s-label', 'tour', 'Onboarding tour')`).run();
  ev(db, { ts: at(12, 20), usd: 0.5, session: 's-recipes', repo: null, branch: null, dir: '/Users/demo/Documents/recipes' });
  ev(db, { ts: at(12, 40), usd: 0.25, session: 's-scratch', repo: null, branch: null, dir: '/private/tmp/claude-1000/x/scratchpad' });
  // Off the day: yesterday, and a hidden project (with a merged PR of its own).
  ev(db, { ts: at(9, 0, 1), usd: 100, branch: 'feat/maps' });
  ev(db, { ts: at(9), usd: 50, repo: 'acme/secret-garden', branch: 'feat/x', dir: '/Users/demo/code/secret-garden' });
  pr(db, 'acme/secret-garden', 7, 'feat/x', 'merged', at(12));
  return db;
}

const HIDDEN = ['secret-garden'];
const slice = (b: WhatItBuilt, o: string) => b.flow.find((s) => s.outcome === o)!;
const featureOn = (b: WhatItBuilt, branch: string) => b.features.find((f) => f.branch === branch);

describe('buildWhatItBuilt: the outcome bar', () => {
  test('places every dollar of the day, and adds up to the trail', () => {
    const db = ledger();
    const b = buildWhatItBuilt(db, { now: NOW, hidden: HIDDEN });
    assert.equal(b.totalUsd, 35.25);
    assert.equal(b.totalUsd, buildDayTrail(db, { now: NOW, hidden: HIDDEN }).totalUsd);
    const sum = b.flow.reduce((a, s) => a + s.usd, 0);
    assert.ok(Math.abs(sum - b.totalUsd) < 0.005, `outcomes ${sum} != ${b.totalUsd}`);
    assert.deepEqual(b.flow.map((s) => s.outcome), ['shipped', 'in-flight', 'exploring', 'main']);
  });

  test('shipped: before a PR merged, or a merge git saw; counted apart', () => {
    const s = slice(buildWhatItBuilt(ledger(), { now: NOW, hidden: HIDDEN }), 'shipped');
    assert.equal(s.usd, 15);
    assert.equal(s.count, 1);
    assert.equal(s.gitMerges, 1);
  });

  test('in flight: after the merge, an open PR, no PR; one count per branch', () => {
    const s = slice(buildWhatItBuilt(ledger(), { now: NOW, hidden: HIDDEN }), 'in-flight');
    assert.equal(s.usd, 9);
    assert.equal(s.count, 3);
  });

  test('exploring: a topic, a labelled session, a folder outside git', () => {
    const s = slice(buildWhatItBuilt(ledger(), { now: NOW, hidden: HIDDEN }), 'exploring');
    assert.equal(s.usd, 8.5);
    assert.equal(s.count, 3);
  });

  test('main & unplaced: unsorted main line, plain main, a scratchpad', () => {
    const s = slice(buildWhatItBuilt(ledger(), { now: NOW, hidden: HIDDEN }), 'main');
    assert.equal(s.usd, 2.75);
    assert.equal(s.count, 0);
  });

  test('hidden projects are off the bar, and so are their merges', () => {
    const db = ledger();
    const shown = buildWhatItBuilt(db, { now: NOW });
    assert.equal(shown.totalUsd, 85.25);
    assert.equal(slice(shown, 'shipped').count, 2, 'shown, the secret branch shipped with its PR');
    assert.equal(slice(shown, 'shipped').usd, 65);
    const hidden = buildWhatItBuilt(db, { now: NOW, hidden: HIDDEN });
    assert.equal(slice(hidden, 'shipped').count, 1);
    assert.ok(!hidden.features.some((f) => f.projectName.includes('secret')));
    assert.ok(!hidden.projects.some((p) => p.name.includes('secret')));
  });

  test('a day with no calls is all zeros', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    const b = buildWhatItBuilt(db, { now: NOW });
    assert.equal(b.totalUsd, 0);
    assert.ok(b.flow.every((s) => s.usd === 0));
    assert.deepEqual(b.features, []);
  });
});

describe('buildWhatItBuilt: features', () => {
  test('the merged PR a feature led to, and its given name', () => {
    const f = featureOn(buildWhatItBuilt(ledger(), { now: NOW, hidden: HIDDEN }), 'feat/maps')!;
    assert.equal(f.name, 'Offline maps');
    assert.equal(f.outcome, 'shipped');
    assert.deepEqual(f.pr, { repo: ATLAS, number: 5, state: 'merged' });
    assert.equal(f.usd, 12);
    assert.equal(f.inferred, null);
  });

  test('a git merge has no PR number; an open PR is named; no PR is null', () => {
    const b = buildWhatItBuilt(ledger(), { now: NOW, hidden: HIDDEN });
    assert.deepEqual(featureOn(b, 'feat/direct')!.pr, { repo: ATLAS, number: null, state: 'merged' });
    assert.deepEqual(featureOn(b, 'feat/tiles')!.pr, { repo: ATLAS, number: 6, state: 'open' });
    assert.equal(featureOn(b, 'feat/nopr')!.pr, null);
    assert.equal(featureOn(b, 'feat/nopr')!.outcome, 'in-flight');
  });

  test('a name from a branch says how it was worked out', () => {
    const f = featureOn(buildWhatItBuilt(ledger(), { now: NOW, hidden: HIDDEN }), 'feat/nopr')!;
    assert.match(f.inferred?.how ?? '', /branch name "feat\/nopr"/);
  });

  test('main-line work has no branch of its own, and exploring work is marked', () => {
    const b = buildWhatItBuilt(ledger(), { now: NOW, hidden: HIDDEN });
    const topic = b.features.find((f) => f.name === 'Offline search')!;
    assert.equal(topic.outcome, 'exploring');
    assert.equal(topic.branch, null);
    const tour = b.features.find((f) => f.name === 'Onboarding tour')!;
    assert.equal(tour.outcome, 'exploring');
    assert.equal(tour.inferred, null, 'a label you gave is not inferred');
  });

  test('main & unplaced work knows where it ran', () => {
    const b = buildWhatItBuilt(ledger(), { now: NOW, hidden: HIDDEN });
    const main = b.features.filter((f) => f.outcome === 'main');
    const scratch = main.find((f) => f.key === 'outside:scratch')!;
    assert.equal(scratch.place, 'outside-git');
    assert.equal(scratch.branch, null);
    const mainline = main.find((f) => f.key.startsWith('mainline-'))!;
    assert.equal(mainline.place, 'main-line');
  });

  test('costliest first, with their sessions counted', () => {
    const b = buildWhatItBuilt(ledger(), { now: NOW, hidden: HIDDEN });
    const usd = b.features.map((f) => f.usd);
    assert.deepEqual(usd, [...usd].sort((x, y) => y - x));
    assert.equal(b.features.find((f) => f.name === 'Onboarding tour')!.sessions, 1);
  });
});

describe('buildWhatItBuilt: projects, models and token kinds', () => {
  test('each project splits its own spend by outcome', () => {
    const b = buildWhatItBuilt(ledger(), { now: NOW, hidden: HIDDEN });
    const atlas = b.projects.find((p) => p.key === `repo:${ATLAS}`)!;
    // Everything but the recipes folder and the scratchpad ran in atlas.
    assert.equal(atlas.usd, 34.5);
    assert.deepEqual(atlas.byOutcome, { shipped: 15, 'in-flight': 9, exploring: 6 + 2, main: 2.5 });
    const parts = Object.values(atlas.byOutcome).reduce((a, x) => a + x, 0);
    assert.ok(Math.abs(parts - atlas.usd) < 0.005);
  });

  test('models group under their canonical id', () => {
    const db = ledger();
    ev(db, { ts: at(13, 30), usd: 1, model: 'claude-opus-5-5-20261101' });
    ev(db, { ts: at(13, 40), usd: 0.5, model: 'claude-haiku-5-5' });
    const m = buildWhatItBuilt(db, { now: NOW, hidden: HIDDEN }).models;
    assert.deepEqual(m.map((x) => x.model), ['claude-opus-5-5', 'claude-haiku-5-5']);
    assert.equal(m[0]!.calls, 12);
  });

  test('token kinds split each call by the rate card and add up to its cost', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    ev(db, { ts: at(9), usd: 3, input: 1000, output: 20_000, read: 400_000, write: 50_000, write1h: 10_000 });
    const k = buildWhatItBuilt(db, { now: NOW }).kinds;
    const by = Object.fromEntries(k.rows.map((r) => [r.kind, r]));
    assert.equal(by.cacheRead!.tokens, 400_000);
    assert.equal(by.cacheWrite!.tokens, 50_000, '1-hour writes are part of the writes, not added on');
    assert.equal(by.output!.tokens, 20_000);
    assert.equal(by.input!.tokens, 1000);
    assert.ok(!('webSearch' in by), 'no searches, no row');
    const sum = k.rows.reduce((a, r) => a + r.usd, 0);
    assert.ok(Math.abs(sum - 3) < 0.02, `kinds ${sum} != 3`);
    assert.ok(by.output!.usd > by.input!.usd);
    assert.equal(k.unsplitUsd, 0);
  });

  test('a model the rate card does not price stays unsplit', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    ev(db, { ts: at(9), usd: 2, model: 'mystery-model-9', input: 1000, output: 1000 });
    const k = buildWhatItBuilt(db, { now: NOW }).kinds;
    assert.equal(k.unsplitUsd, 2);
    assert.ok(k.rows.every((r) => r.usd === 0));
  });
});
