import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { addSlotCents, fetchMeteredUsd } from '../src/services/cursor-cloud.js';
import { buildDayTrail, toolAdds } from '../src/dashboard/data/day-trail.js';
import { buildTodayFigures } from '../src/dashboard/data/today-figures.js';
import { buildBudget } from '../src/dashboard/data/budget.js';
import { cursorByDay, cursorUsd } from '../src/dashboard/data/cursor-spend.js';
import { renderFigures, renderTrailCard } from '../src/dashboard/render/today-head.js';
import { soloTrailSvg, toolTrailSvg } from '../src/dashboard/ui/tool-trail-svg.js';
import type { DayTrailPayload } from '../src/dashboard/client/payload-types.js';

// A Thursday afternoon, local time.
const NOW = new Date(2026, 11, 10, 14, 30);
const at = (daysAgo: number, h: number, m = 0) => new Date(2026, 11, 10 - daysAgo, h, m).toISOString();

function ledger() {
  const db = new Database(':memory:');
  runMigrations(db);
  let n = 0;
  const call = (ts: string, usd: number, source = 'jsonl') => db.prepare(
    `INSERT INTO usage_events (id, session_id, timestamp, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, estimated_cost_usd, source)
     VALUES (?, 's', ?, 'm', 0, 0, 0, 0, ?, ?)`).run(`e${++n}`, ts, usd, source);
  const slot = (ts: string, usd: number) => db.prepare(`INSERT INTO cursor_slot_cost (at, usd, updated_at) VALUES (?, ?, 'x')`).run(ts, usd);
  return { db, call, slot };
}

describe('Cursor by the quarter hour', () => {
  const T = Date.UTC(2026, 11, 10, 9, 0);
  const ev = (min: number, cents: number) => ({ timestamp: String(T + min * 60_000), chargedCents: cents });

  test('cents land in their quarter hour, and a slot across two pages adds up unrounded', () => {
    const into = new Map<string, number>();
    addSlotCents([ev(20, 5), ev(14.9, 0.4)], T, into);
    addSlotCents([ev(2, 0.4), ev(-1, 99)], T, into);
    assert.deepEqual([...into], [['2026-12-10T09:15:00.000Z', 5], ['2026-12-10T09:00:00.000Z', 0.8]]);
  });

  test('a fetch returns them beside the days', async () => {
    const page = { totalUsageEventsCount: 2, usageEventsDisplay: [ev(20, 150), ev(0, 50), ev(-60, 9)] };
    const got = await fetchMeteredUsd('c', T, (async () => ({ ok: true, json: async () => page })) as unknown as typeof fetch);
    assert.deepEqual(got?.bySlot, { '2026-12-10T09:15:00.000Z': 1.5, '2026-12-10T09:00:00.000Z': 0.5 });
    assert.equal(got?.usd, 2);
  });

  test('a day with only its daily row still counts, and one with both counts once', () => {
    const { db, slot } = ledger();
    const day = db.prepare(`INSERT INTO cursor_daily_cost (date, usd, updated_at) VALUES (?, ?, 'x')`);
    day.run('2026-12-08', 3);
    day.run('2026-12-09', 7);
    slot('2026-12-09T18:00:00.000Z', 7);
    assert.equal(cursorUsd(db, new Date(2026, 11, 7), NOW), 10);
    assert.equal(cursorByDay(db, '2026-12-01', '2027-01-01').reduce((s, r) => s + r.u, 0), 10);
    db.close();
  });
});

describe("the day's trail, by tool", () => {
  function busy() {
    const l = ledger();
    for (const [w, usd] of [[7, 3], [14, 5], [21, 7]] as const) {
      l.call(at(w, 9), usd);
      l.call(at(w, 16), usd);
      l.call(at(w, 10), 1, 'codex');
      l.call(at(w, 20), 2, 'codex');
    }
    l.call(at(0, 9), 19);
    l.call(at(0, 10), 6, 'codex');
    l.slot(at(0, 11), 4);
    l.slot(at(0, 14, 15), 1); // still running at 14:30
    return l;
  }

  test("the total holds every tool, and each tool's trail its own share", () => {
    const { db } = busy();
    const t = buildDayTrail(db, { now: NOW, marks: false });
    assert.equal(t.totalUsd, 30);
    assert.deepEqual(t.tools.map((x) => [x.key, x.totalUsd]), [['claude', 19], ['codex', 6], ['cursor', 5]]);
    assert.deepEqual(t.line.at(-1), [14.5, 30]);
    const cursor = t.tools.find((x) => x.key === 'cursor')!;
    assert.deepEqual(cursor.line, [[0, 0], [11.25, 0], [11.25, 4], [14.5, 4], [14.5, 5]], 'a quarter hour lands when it is over');
    db.close();
  });

  test('a usual day and a projection come from that tool alone, and only with the history for one', () => {
    const { db } = busy();
    const t = buildDayTrail(db, { now: NOW, marks: false });
    const by = Object.fromEntries(t.tools.map((x) => [x.key, x]));
    assert.equal(by.claude!.band?.median[24], 10, "Codex's calls stay out of Claude Code's band");
    assert.equal(by.codex!.band?.median[24], 3);
    assert.equal(by.codex!.projection?.usd, 8);
    assert.equal(by.cursor!.band, null, 'first used today');
    assert.equal(by.cursor!.projection, null);
    assert.equal(t.band?.median[24], 13, 'the whole day has them all');
    assert.equal(toolAdds(by.codex!), true);
    assert.equal(toolAdds(by.cursor!), false);
    db.close();
  });

  test('the table adds up to its total, with a budget and without', () => {
    const { db } = busy();
    const cent = (n: number) => Math.round(n * 100) / 100;
    for (const budget of [null, buildBudget(db, { budgetUsd: 100, cycleStartDay: 1, today: '2026-12-10' })]) {
      const f = buildTodayFigures(db, { now: NOW, budget });
      assert.equal(cent(f.tools.reduce((s, x) => s + x.weekUsd, 0)), f.week.usd);
      assert.equal(cent(f.tools.reduce((s, x) => s + x.monthUsd, 0)), f.month.usd);
      assert.equal(f.month.usd, 39, 'this Thursday and last');
    }
    db.close();
  });

  test('the page lists each tool most-spent first, then all of them; the chart opens by tool', () => {
    const { db } = busy();
    const t = buildDayTrail(db, { now: NOW });
    const figs = String(renderFigures(t, buildTodayFigures(db, { now: NOW }), NOW));
    assert.deepEqual([...figs.matchAll(/<span>([A-Z][^<]+)<\/span>(?:<\/button>|<\/span>)/g)].map((m) => m[1]), ['Claude Code', 'Codex', 'Cursor', 'All tools']);
    assert.match(figs, /today-top alone/, 'no limits read, no limits card');
    const card = String(renderTrailCard(t, ''));
    assert.match(card, /data-trail-view="tools" aria-pressed="true"/);
    assert.match(card, /id="day-trail"[^>]* hidden>/);
    assert.match(card, /<th class="r">Codex<\/th>/, 'the table view has a column for each');
    db.close();
  });

  test("a tool that isn't used here is never named, on the page or to the menu bar", () => {
    const { db, call } = ledger();
    call(at(0, 9), 19);
    call(at(0, 10), 6, 'codex');
    const t = buildDayTrail(db, { now: NOW });
    const page = String(renderFigures(t, buildTodayFigures(db, { now: NOW }), NOW)) + String(renderTrailCard(t, ''));
    assert.match(page, /Codex/);
    assert.doesNotMatch(page, /cursor|copilot/i);
    // The menu bar's list is made from these.
    assert.deepEqual(t.tools.map((x) => x.key), ['claude', 'codex']);
    db.close();
  });

  test('one tool alone keeps the plain chart, and no total under its own row', () => {
    const { db, call } = ledger();
    call(at(0, 9), 19);
    const t = buildDayTrail(db, { now: NOW });
    assert.doesNotMatch(String(renderFigures(t, buildTodayFigures(db, { now: NOW }), NOW)), /All tools|data-tool-row/);
    const card = String(renderTrailCard(t, ''));
    assert.doesNotMatch(card, /By tool</);
    assert.doesNotMatch(card, /id="day-trail"[^>]* hidden/);
    db.close();
  });
});

describe('the chart by tool', () => {
  const p = (nowH = 14.5): DayTrailPayload => ({
    nowH, totalUsd: 30, line: [[0, 0], [9, 0], [9, 30], [nowH, 30]], band: null, projection: { usd: 36, low: 33, high: 40 }, merges: [], rebuilds: [], label: 'x',
    tools: [
      { key: 'claude', totalUsd: 19, line: [[0, 0], [9, 19]], band: null, projection: { usd: 22, low: 20, high: 25 } },
      { key: 'codex', totalUsd: 6, line: [[0, 0], [9, 6]], band: null, projection: { usd: 7.4, low: 6.5, high: 9 } },
      { key: 'cursor', totalUsd: 4.6, line: [[0, 0], [9, 4.6]], band: null, projection: null },
      { key: 'copilot', totalUsd: 0, line: [[0, 0]], band: null, projection: { usd: 1, low: 0, high: 2 } },
    ],
  });
  const labels = (svg: string) => [...svg.matchAll(/<text class="lbl" x="[^"]+" y="([^"]+)">([^<]*)</g)].map((m) => ({ y: Number(m[1]), text: m[2]! }));

  test('a line for each tool with spend and one for all; a fan only where there is a forecast', () => {
    const svg = toolTrailSvg(p(), 780);
    assert.equal(svg.match(/class="tt-line"/g)?.length, 4);
    assert.equal(svg.match(/class="tt-fan"/g)?.length, 3);
    assert.ok(svg.lastIndexOf('tt-fan') < svg.indexOf('tt-line'), 'fans are under every line');
    assert.deepEqual(labels(svg).map((l) => l.text).sort(), ['All tools ≈ $36', 'Claude ≈ $22', 'Codex ≈ $7.40', 'Cursor $4.60']);
  });

  test('labels never overlap or leave the chart, on a desk or a phone, at any hour', () => {
    for (const w of [330, 780]) for (const h of [7, 14.5, 23.9]) {
      const tall = w < 520 ? 280 : 330;
      const ys = labels(toolTrailSvg(p(h), w)).map((l) => l.y).sort((a, b) => a - b);
      for (let i = 1; i < ys.length; i++) assert.ok(ys[i]! - ys[i - 1]! >= 19.9, `${w}px at ${h}: ${ys}`);
      assert.ok(ys[0]! > 26 && ys.at(-1)! < tall - 20, `${w}px at ${h}: ${ys}`);
    }
  });

  test('one tool on its own is scaled to itself', () => {
    const svg = soloTrailSvg(p(), 'codex', 780);
    assert.match(svg, /now · \$6</);
    assert.match(svg, /dt-fan/);
    assert.doesNotMatch(svg, />\$30</);
    assert.equal(soloTrailSvg({ ...p(), tools: [] }, 'codex', 780), '');
  });
});
