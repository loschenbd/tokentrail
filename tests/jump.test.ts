// ⌘K's search (data/jump.ts) and its route: the grammar, the ranking, hidden
// projects, and that every link it hands out opens a page. Over the
// fictional demo ledger.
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
import { runRollup } from '../src/commands/rollup.js';
import { DEMO_HIDDEN_PATTERN, seedDemoLedger } from '../src/demo/ledger.js';
import { buildServer } from '../src/dashboard/server.js';
import { JUMP_KINDS, jumpScore, parseDay, parseJumpQuery, searchJump } from '../src/dashboard/data/jump.js';
import { addDays, localYmd } from '../src/dashboard/data/spend.js';
import type { JumpResponse } from '../src/dashboard/client/payload-types.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3') as typeof DatabaseType;

// Saturday 12 December 2026, noon, local time.
const SAT = new Date(2026, 11, 12, 12, 0, 0);

describe('parseDay: a day as people write one, never after today', () => {
  test('month and day, either way round, with or without the year', () => {
    assert.equal(parseDay('dec 9', SAT), '2026-12-09');
    assert.equal(parseDay('Dec 9', SAT), '2026-12-09');
    assert.equal(parseDay('december 9th', SAT), '2026-12-09');
    assert.equal(parseDay('9 dec', SAT), '2026-12-09');
    assert.equal(parseDay('9 December 2025', SAT), '2025-12-09');
    assert.equal(parseDay('sept 3', SAT), '2026-09-03');
    assert.equal(parseDay('2026-12-09', SAT), '2026-12-09');
  });

  test('a day still to come this year means last year’s', () => {
    assert.equal(parseDay('dec 25', SAT), '2025-12-25');
    assert.equal(parseDay('dec 12', SAT), '2026-12-12');
    assert.equal(parseDay('dec 13', SAT), '2025-12-13');
  });

  test('a dated day after today, or no such day, is no day', () => {
    assert.equal(parseDay('2026-12-13', SAT), null);
    assert.equal(parseDay('dec 13 2026', SAT), null);
    assert.equal(parseDay('feb 30', SAT), null);
    assert.equal(parseDay('2026-02-30', SAT), null);
  });

  test('today, yesterday and weekdays count back from today', () => {
    assert.equal(parseDay('today', SAT), '2026-12-12');
    assert.equal(parseDay('yesterday', SAT), '2026-12-11');
    assert.equal(parseDay('monday', SAT), '2026-12-07');
    assert.equal(parseDay('fri', SAT), '2026-12-11');
    assert.equal(parseDay('saturday', SAT), '2026-12-12');
  });

  test('words that only start like a month or a day are not days', () => {
    for (const t of ['dec', 'decoder 9', 'de 9', 'atlas', 'mo', '9', 'sundry']) assert.equal(parseDay(t, SAT), null, t);
  });
});

describe('parseJumpQuery: the grammar', () => {
  test('pr:212, #212 and a bare number ask for pull request 212', () => {
    assert.deepEqual(pick(parseJumpQuery('pr:212', SAT)), { kind: 'pr', pr: 212, day: null });
    assert.deepEqual(pick(parseJumpQuery('PR: 212', SAT)), { kind: 'pr', pr: 212, day: null });
    assert.deepEqual(pick(parseJumpQuery('#212', SAT)), { kind: 'pr', pr: 212, day: null });
    assert.deepEqual(pick(parseJumpQuery('212', SAT)), { kind: null, pr: 212, day: null });
  });

  test('a kind prefix narrows the search to that kind; an unknown one is just text', () => {
    const q = parseJumpQuery('project:  Atlas ', SAT);
    assert.equal(q.kind, 'project');
    assert.equal(q.text, 'atlas');
    const u = parseJumpQuery('foo:bar', SAT);
    assert.equal(u.kind, null);
    assert.equal(u.text, 'foo:bar');
  });

  test('a day, unless the prefix asks for another kind', () => {
    assert.equal(parseJumpQuery('dec 9', SAT).day, '2026-12-09');
    assert.equal(parseJumpQuery('day:dec 9', SAT).day, '2026-12-09');
    assert.equal(parseJumpQuery('session:dec 9', SAT).day, null);
  });

  function pick(q: ReturnType<typeof parseJumpQuery>) {
    return { kind: q.kind, pr: q.pr, day: q.day };
  }
});

describe('jumpScore: names first, then where they start, then anywhere', () => {
  const c = { kind: 'feature' as const, name: 'saved searches', also: 'saved-searches fernwood/atlas' };
  const s = (q: string) => jumpScore(c, parseJumpQuery(q, SAT));
  test('ranks an exact name over its start over a word start over the inside over the other text', () => {
    assert.equal(s('saved searches'), 100);
    assert.equal(s('saved'), 80);
    assert.equal(s('sea'), 60);
    assert.equal(s('ear'), 40);
    assert.equal(s('atlas'), 20);
    assert.equal(s('atlas saved'), 20);
    assert.equal(s('lanterns'), 0);
  });
  test('every word must be found', () => {
    assert.equal(s('saved lanterns'), 0);
  });
  test('a session’s id answers to its start only', () => {
    const sess = { kind: 'session' as const, name: 'fix a flaky test', also: '', id: 'eaea5414-a13c-43f9-ab71-e4fc80489ae3' };
    assert.equal(jumpScore(sess, parseJumpQuery('eaea5414', SAT)), 100);
    assert.equal(jumpScore(sess, parseJumpQuery('a13c43', SAT)), 0);
    assert.equal(jumpScore(sess, parseJumpQuery('eaea5', SAT)), 0, 'too short to be an id');
  });
});

describe('searchJump over the demo ledger', () => {
  let db: DatabaseType.Database;
  let app: FastifyInstance;
  let settingsDir: string;
  const now = new Date();
  const hidden = [DEMO_HIDDEN_PATTERN];
  const search = (q: string, h: string[] = hidden) => searchJump(db, q, { hidden: h, now }).results;

  before(async () => {
    settingsDir = mkdtempSync(join(tmpdir(), 'tt-jump-'));
    _setSettingsDirForTest(settingsDir);
    writeFileSync(join(settingsDir, 'settings.json'), JSON.stringify({ hiddenProjects: [DEMO_HIDDEN_PATTERN] }));
    db = new Database(':memory:');
    runMigrations(db);
    seedDemoLedger(db, { now });
    _setDbForTest(db);
    const log = console.log;
    console.log = () => {};
    try {
      await runRollup({ cluster: false });
    } finally {
      console.log = log;
    }
    app = buildServer({ defaultDays: 30, authToken: null, freshen: false });
  });

  after(async () => {
    await app?.close();
    _setDbForTest(null);
    _setSettingsDirForTest(null);
    rmSync(settingsDir, { recursive: true, force: true });
  });

  test('a project’s name puts the project first, then what it holds, a group per kind', () => {
    const r = search('atlas');
    assert.equal(r[0]?.kind, 'project');
    assert.equal(r[0]?.label, 'atlas');
    assert.equal(r[0]?.href, '/project/repo%3Afernwood%2Fatlas');
    const kinds = r.map((x) => x.kind);
    const groups = kinds.filter((k, i) => k !== kinds[i - 1]);
    assert.equal(new Set(groups).size, groups.length, `each kind once, together: ${kinds.join(' ')}`);
    assert.ok(kinds.includes('feature') && kinds.includes('pr') && kinds.includes('session'));
  });

  test('pr:412 and #412 find that pull request and nothing else', () => {
    for (const q of ['pr:412', '#412', '412']) {
      assert.deepEqual(search(q), [{ kind: 'pr', label: '#412 Saved searches', detail: 'atlas · merged', href: '/pr/fernwood/atlas/412' }], q);
    }
    assert.deepEqual(search('pr:9999'), []);
  });

  test('an open PR has no page of its own yet: it opens the feature its branch counts toward', () => {
    assert.deepEqual(search('pr:418'), [{ kind: 'pr', label: '#418 Cache map tiles for offline use', detail: 'atlas · open', href: '/feature/offline-maps' }]);
  });

  test('a day comes first and opens that day on Spend', () => {
    const y = addDays(localYmd(now), -1);
    const r = search('yesterday');
    assert.equal(r[0]?.kind, 'day');
    assert.equal(r[0]?.href, `/spend?from=${y}&to=${y}`);
  });

  test('a kind prefix keeps to its kind', () => {
    for (const kind of ['project', 'feature', 'branch', 'session'] as const) {
      const r = search(`${kind}:`);
      assert.ok(r.length > 0, kind);
      assert.ok(r.every((x) => x.kind === kind), kind);
    }
    assert.ok(search('branch:feat/').every((x) => x.kind === 'branch' && x.label.startsWith('feat/')));
  });

  test('nothing typed: recent features and sessions, a few of each', () => {
    const r = search('');
    assert.ok(r.length > 0);
    assert.ok(r.every((x) => x.kind === 'feature' || x.kind === 'session'));
    assert.ok(r.filter((x) => x.kind === 'feature').length <= 4);
    assert.ok(r.filter((x) => x.kind === 'session').length <= 4);
  });

  test('a broad query stays short: a handful of each kind', () => {
    const r = search('e');
    const per = Object.fromEntries(JUMP_KINDS.map((k) => [k, r.filter((x) => x.kind === k).length]));
    assert.ok(r.length <= 26, JSON.stringify(per));
    assert.ok(per.session! <= 6 && per.feature! <= 6 && per.pr! <= 5 && per.project! <= 4 && per.branch! <= 4, JSON.stringify(per));
  });

  test('a hidden project stays out: its project, features, branches and sessions', () => {
    const shown = search('garden', []);
    assert.ok(shown.some((x) => x.kind === 'project' && x.label === 'secret-garden'), 'found when nothing is hidden');
    assert.ok(search('planner', []).length > 0, 'its feature, when nothing is hidden');
    assert.deepEqual(search('garden'), []);
    assert.deepEqual(search('planner'), []);
    const ids = (db.prepare(`SELECT session_id AS id FROM sessions WHERE project_dir LIKE '%secret-garden%'`).all() as Array<{ id: string }>).map((r) => r.id);
    assert.ok(ids.length > 0);
    for (const id of ids) {
      assert.equal(search(id.slice(0, 8), []).length, 1, 'its session by id, when nothing is hidden');
      assert.deepEqual(search(id.slice(0, 8)), []);
    }
  });

  test('a session id’s start finds that session', () => {
    const { id } = db.prepare(`SELECT session_id AS id FROM sessions WHERE project_dir LIKE '%atlas%' LIMIT 1`).get() as { id: string };
    const r = search(id.slice(0, 8));
    assert.equal(r[0]?.href, `/session/${id}`);
  });

  test('every link it hands out opens a page', async () => {
    const hrefs = new Set<string>();
    for (const q of ['', 'atlas', 'lanterns', 'field', 'feat/', 'main', 'pr:', 'session:', 'project:', 'yesterday', 'saved', 'tile', 'scratch']) {
      for (const r of search(q)) hrefs.add(r.href);
    }
    assert.ok(hrefs.size > 30, `only ${hrefs.size} links`);
    for (const href of hrefs) {
      const res = await app.inject({ method: 'GET', url: href });
      assert.equal(res.statusCode, 200, href);
    }
  });

  test('GET /api/jump answers with the search, hidden projects out, never cached', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/jump?q=pr%3A412' });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['cache-control'], 'no-store');
    const body = res.json() as JumpResponse;
    assert.equal(body.query, 'pr:412');
    assert.deepEqual(body.results.map((r) => r.href), ['/pr/fernwood/atlas/412']);
    const garden = (await app.inject({ method: 'GET', url: '/api/jump?q=garden' })).json() as JumpResponse;
    assert.deepEqual(garden.results, []);
    const none = (await app.inject({ method: 'GET', url: '/api/jump' })).json() as JumpResponse;
    assert.equal(none.query, '');
    assert.ok(none.results.length > 0);
    const long = (await app.inject({ method: 'GET', url: `/api/jump?q=${'a'.repeat(500)}` })).json() as JumpResponse;
    assert.equal(long.query.length, 200);
  });
});
