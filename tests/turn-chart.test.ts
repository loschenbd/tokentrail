// The session page's turn chart: the runs and merges it places on turns
// (data/session-page.ts), how it lays out and draws them
// (ui/turn-chart-svg.ts), the card a turn in focus gets, and the card the
// page renders around it (render/turn-chart.ts).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import type DatabaseType from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { buildSessionReceipt } from '../src/dashboard/data/receipt.js';
import { buildSessionPage, type SessionPageVM } from '../src/dashboard/data/session-page.js';
import type { TurnChartPayload, TurnChartTurn } from '../src/dashboard/client/payload-types.js';
import { ASK_CHARS, renderTurnChart, turnChartPayload } from '../src/dashboard/render/turn-chart.js';
import {
  BREAK_MAX,
  niceEvery,
  SMALL_W,
  turnAt,
  turnCardHtml,
  turnChartSvg,
  turnFocus,
  turnLayout,
  turnRows,
  turnSpoken,
} from '../src/dashboard/ui/turn-chart-svg.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3') as typeof DatabaseType;

const MIN = 60_000;
const T0 = Date.parse('2026-12-01T09:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();

// --- A session in four turns, with runs, merges and a call no rate prices ---

type Call = { at: number; usd: number; agent?: string; type?: string; workflow?: string; model?: string };

function makeDb(prompt1 = 'Cache the tiles'): DatabaseType.Database {
  const db = new Database(':memory:');
  runMigrations(db);
  const calls: Call[] = [
    { at: T0 + 1 * MIN, usd: 0.5 },
    { at: T0 + 2 * MIN, usd: 0.1, agent: 'ea', type: 'Explore' },
    { at: T0 + 3 * MIN, usd: 0.2, agent: 'eb', type: 'Explore' },
    { at: T0 + 11 * MIN, usd: 0.5 },
    { at: T0 + 12 * MIN, usd: 0.3, agent: 'w-a', type: 'general-purpose', workflow: 'wf1' },
    { at: T0 + 21 * MIN, usd: 0.5 },
    { at: T0 + 22 * MIN, usd: 0.3, agent: 'w-b', type: 'general-purpose', workflow: 'wf1' },
    { at: T0 + 23 * MIN, usd: 0.4, model: 'mystery-model-9' },
    { at: T0 + 31 * MIN, usd: 0.5 },
    { at: T0 + 32 * MIN, usd: 0.25, agent: 'g1' },
  ];
  const ins = db.prepare(
    `INSERT INTO usage_events (id, session_id, timestamp, model, input_tokens, output_tokens, cache_write_tokens, cache_read_tokens,
       estimated_cost_usd, source, agent_id, agent_type, workflow_id, repo, branch)
     VALUES (?, 's', ?, ?, 10, 100, 1000, 5000, ?, 'jsonl', ?, ?, ?, 'acme/atlas', 'feat/tiles')`
  );
  calls.forEach((c, i) => ins.run(`m${i}`, iso(c.at), c.model ?? 'claude-opus-5-5', c.usd, c.agent ?? null, c.type ?? null, c.workflow ?? null));
  db.prepare(`INSERT INTO sessions (session_id, title, project_dir, first_seen_at, last_seen_at) VALUES ('s', 'Tiles', '/work/atlas', ?, ?)`)
    .run(iso(T0), iso(T0 + 32 * MIN));
  const turn = db.prepare(`INSERT INTO session_turns (session_id, prompt_id, at, prompt) VALUES ('s', ?, ?, ?)`);
  turn.run('p1', iso(T0), prompt1);
  turn.run('p2', iso(T0 + 10 * MIN), 'Now the workflow');
  turn.run('p3', iso(T0 + 20 * MIN), 'Try the other model');
  turn.run('p4', iso(T0 + 30 * MIN), 'Wrap up');
  const pr = db.prepare(`INSERT INTO session_prs (session_id, repo, pr_number, pr_title, pr_state, merged_at) VALUES ('s', 'acme/atlas', ?, ?, ?, ?)`);
  pr.run(1, 'Before it began', 'merged', iso(T0 - 60 * MIN));
  pr.run(2, 'Midway', 'merged', iso(T0 + 25 * MIN));
  pr.run(3, 'Days later', 'merged', iso(T0 + 3 * 86_400_000));
  pr.run(4, 'Still open', 'open', null);
  return db;
}

function pageOf(db: DatabaseType.Database): SessionPageVM {
  return buildSessionPage(db, buildSessionReceipt(db, 's', {})!, { now: new Date(T0 + 3_600_000) })!;
}

describe('turn chart data', () => {
  const page = pageOf(makeDb());

  test('runs across turns: one per subagent or Workflow, those of a kind over the same turns as one', () => {
    assert.deepEqual(page.runs, [
      { from: 0, to: 0, kind: 'Explore', count: 2, calls: 2, usd: 0.3 },
      { from: 1, to: 2, kind: 'Workflow', count: 1, calls: 2, usd: 0.6 },
      { from: 3, to: 3, kind: 'general', count: 1, calls: 1, usd: 0.25 },
    ]);
  });

  test('a merge sits at the turn it followed: the first, a later one, or the last when it came after', () => {
    assert.deepEqual(page.merges.map((m) => [m.number, m.turn]), [[1, 0], [2, 2], [3, 3]]);
  });

  test('a call the rate card can’t price is not split, and counts in the total', () => {
    const t = page.turns!;
    assert.deepEqual(t.map((x) => x.unsplitUsd), [0, 0, 0.4, 0]);
    const kinds = Object.values(t[2]!.kinds).reduce((a, b) => a + b, 0);
    assert.ok(Math.abs(kinds + t[2]!.unsplitUsd - t[2]!.usd) < 0.02);
    assert.equal(t[3]!.afterUsd, 3.55);
  });
});

// --- Layout and drawing, on payloads made up here -----------------------------

function turn(n: number, usd: number, o: Partial<TurnChartTurn> = {}): TurnChartTurn {
  return {
    n, clock: '09:00', usd, after: 0, k: [usd * 0.5, usd * 0.2, usd * 0.3, 0, 0], u: 0, calls: 3, idle: null,
    rebuild: null, commits: 0, agentsUsd: 0, ask: `Ask ${n}`, ...o,
  };
}

function payload(turns: TurnChartTurn[], o: Partial<TurnChartPayload> = {}): TurnChartPayload {
  let total = 0;
  for (const t of turns) {
    total += t.usd;
    t.after = Math.round(total * 100) / 100;
  }
  return { totalUsd: Math.round(total * 100) / 100, turns, runs: [], merges: [], callsHref: '?tab=calls#detail', label: 'Each turn', ...o };
}

const many = (n: number, f: (i: number) => Partial<TurnChartTurn> = () => ({})) =>
  Array.from({ length: n }, (_, i) => turn(i + 1, 1 + (i % 4) * 0.5, f(i)));

/** Texts on the turn-number row: [x, text, clay]. */
function turnLabels(svg: string, y: number): Array<[number, string, boolean]> {
  return [...svg.matchAll(/<text( class="tc-rb")? x="([\d.]+)" y="(\d+)" text-anchor="middle">(\d+)<\/text>/g)]
    .filter((m) => Number(m[3]) === y)
    .map((m) => [Number(m[2]), m[4]!, Boolean(m[1])]);
}
const w12 = (s: string) => s.length * 6.6;

describe('turn chart layout', () => {
  test('equal slots for every turn; a folded gap adds a narrow break, and the plot still ends at the edge', () => {
    const p = payload(many(30, (i) => (i === 8 || i === 17 ? { idle: '12 min' } : {})));
    const lay = turnLayout(p, 1176);
    assert.equal(lay.breakW, BREAK_MAX);
    for (let i = 1; i < 30; i++) {
      const step = lay.xs[i]! - lay.xs[i - 1]!;
      assert.ok(Math.abs(step - (i === 8 || i === 17 ? lay.slot + lay.breakW : lay.slot)) < 1e-9, `step before turn ${i + 1}`);
    }
    assert.ok(Math.abs(lay.xs[29]! + lay.slot - (lay.W - lay.R)) < 1e-6);
    // Many gaps share at most 30% of the plot, and it still fits.
    const crowded = turnLayout(payload(many(60, (i) => (i % 2 ? { idle: '6 min' } : {}))), 1176);
    assert.ok(crowded.breakW < BREAK_MAX && crowded.breakW * 30 <= (crowded.W - crowded.L - crowded.R) * 0.3 + 1e-6);
    assert.ok(Math.abs(crowded.xs[59]! + crowded.slot - (crowded.W - crowded.R)) < 1e-6);
    // The first turn has nothing before it to fold.
    assert.equal(turnLayout(payload(many(3, (i) => (i === 0 ? { idle: '2 h' } : {}))), 900).breakW, 0);
  });

  test('turnAt: the slot under the pointer; in a folded gap, the nearer turn; past either end, the end', () => {
    const p = payload(many(10, (i) => (i === 5 ? { idle: '40 min' } : {})));
    const lay = turnLayout(p, 1000);
    lay.xs.forEach((x, i) => assert.equal(turnAt(lay, x + lay.slot / 2), i));
    const gapStart = lay.xs[4]! + lay.slot;
    assert.equal(turnAt(lay, gapStart + 2), 4);
    assert.equal(turnAt(lay, lay.xs[5]! - 2), 5);
    assert.equal(turnAt(lay, -50), 0);
    assert.equal(turnAt(lay, 5000), 9);
    assert.equal(turnAt(turnLayout(payload([]), 900), 100), -1);
  });

  test('the y scales leave room above the tallest bar and the total, but not much', () => {
    const lay = turnLayout(payload([turn(1, 2.9), turn(2, 0.4), turn(3, 68.2)]), 1176);
    assert.ok(lay.maxB >= 68.2 && lay.maxB < 68.2 * 1.3, `maxB ${lay.maxB}`);
    assert.ok(lay.maxA >= 71.5 && lay.maxA < 71.5 * 1.3, `maxA ${lay.maxA}`);
  });

  test('the agents lane: at most three rows, labelled where there is room, the chart taller for each row', () => {
    const spread = payload(many(30), { runs: [0, 10, 20].map((f) => ({ from: f, to: f + 2, label: 'Explore', calls: 4, usd: 0.5 })) });
    const one = turnLayout(spread, 1176);
    assert.equal(one.laneRows, 1);
    assert.ok(one.runs.every((r) => r.label === 'right'));
    const piled = payload(many(30), { runs: Array.from({ length: 5 }, () => ({ from: 3, to: 9, label: 'general-purpose', calls: 2, usd: 1 })) });
    const three = turnLayout(piled, 1176);
    assert.equal(three.laneRows, 3);
    assert.equal(three.runs.filter((r) => r.label).length, 3, 'past the third row a run shares one, unlabelled');
    assert.ok(three.H > one.H);
    assert.equal(turnLayout(payload(many(30)), 1176).laneRows, 0);
    // Two labelled runs in one row never overlap, labels included.
    const near = payload(many(40), { runs: [0, 4, 8, 12, 16].map((f) => ({ from: f, to: f + 1, label: 'Explore ×2', calls: 2, usd: 0.25 })) });
    const lay = turnLayout(near, 1176);
    const spans = lay.runs.map((r) => [r.row, r.x0, r.label === 'right' ? r.x1 + w12('Explore ×2 · $0.25') : r.x1] as const);
    for (const a of spans) for (const b of spans) if (a !== b && a[0] === b[0]) assert.ok(a[2] <= b[1] || b[2] <= a[1], 'overlap in a row');
  });

  test('niceEvery: 1, 2, 3, 5, then 10, 20, 25, 50 and on', () => {
    assert.deepEqual([0.4, 1, 1.3, 2.5, 4, 6, 11, 21, 26, 120, 2600].map(niceEvery), [1, 1, 2, 3, 5, 10, 20, 25, 50, 200, 5000]);
  });
});

describe('turn chart drawing', () => {
  test('a phone keeps each turn’s cost alone: no running total, no panel title, the idle label kept', () => {
    const p = payload(many(20, (i) => (i === 10 ? { idle: '15 h' } : {})));
    const wide = turnChartSvg(p, 1176);
    assert.match(wide, /class="tc-line"/);
    assert.match(wide, />Running total</);
    assert.match(wide, />Cost of each turn</);
    const narrow = turnChartSvg(p, SMALL_W - 1);
    assert.ok(turnLayout(p, SMALL_W - 1).small && !turnLayout(p, SMALL_W).small);
    assert.doesNotMatch(narrow, /tc-line|Running total|Cost of each turn|tc-end/);
    assert.match(narrow, /class="tc-idle"[^>]*>15 h idle</);
    assert.match(narrow, /class="tc-k"/);
  });

  test('bars: a path for each kind with cost, the unsplit part in grey on top only when there is one', () => {
    const plain = payload(many(6).map((t) => ({ ...t, k: [t.usd * 0.6, 0, t.usd * 0.4, 0, 0] as TurnChartTurn['k'] })));
    const svg = turnChartSvg(plain, 1000);
    assert.deepEqual([...svg.matchAll(/class="tc-k" data-k="(\w+)"/g)].map((m) => m[1]), ['1', '3']);
    // One rect per bar in each path; the top one rounded.
    const reads = /data-k="1" d="([^"]+)"/.exec(svg)![1]!;
    const output = /data-k="3" d="([^"]+)"/.exec(svg)![1]!;
    assert.equal(reads.match(/M/g)!.length, 6);
    assert.equal(output.match(/Q/g)!.length, 12, 'output is on top of every bar: two rounded corners each');
    const grey = payload([turn(1, 1), turn(2, 1, { k: [0.5, 0, 0.2, 0, 0], u: 0.3 }), turn(3, 0, { k: [0, 0, 0, 0, 0] })]);
    const g = turnChartSvg(grey, 1000);
    assert.equal(/data-k="other" d="([^"]+)"/.exec(g)![1]!.match(/M/g)!.length, 1);
    assert.equal(/data-k="1" d="([^"]+)"/.exec(g)![1]!.match(/M/g)!.length, 2, 'a turn that cost nothing draws nothing');
    // A sliver of a kind on a tall bar isn't drawn as a cap of its colour…
    const sliver = turnChartSvg(payload([turn(1, 5, { k: [5, 0, 0, 0.0001, 0] })]), 1000);
    assert.doesNotMatch(sliver, /data-k="4"/);
    // …but a turn that cost a sliver still shows, a pixel tall, in its largest kind.
    const tiny = turnChartSvg(payload([turn(1, 50), turn(2, 0.001, { k: [0.0002, 0, 0.0008, 0, 0] })]), 1000);
    assert.equal(/data-k="3" d="([^"]+)"/.exec(tiny)![1]!.match(/M/g)!.length, 2);
    assert.equal(/data-k="1" d="([^"]+)"/.exec(tiny)![1]!.match(/M/g)!.length, 1);
  });

  test('the running total: a smooth curve through each turn, broken over each folded gap, ending at the total', () => {
    const p = payload(many(12, (i) => (i === 4 || i === 9 ? { idle: '30 min' } : {})));
    const svg = turnChartSvg(p, 1176);
    const d = /class="tc-line" d="([^"]+)"/.exec(svg)![1]!;
    assert.equal(d.match(/M/g)!.length, 3, 'one piece between each folded gap');
    assert.equal(d.match(/C/g)!.length, 12, 'a curve for each turn');
    assert.doesNotMatch(d, /L/, 'no straight segments');
    assert.match(svg, new RegExp(`class="tc-end"[^>]*>\\$${p.totalUsd.toFixed(2)}<`));
    const big = payload([turn(1, 900), turn(2, 450.5)]);
    assert.match(turnChartSvg(big, 1176), /class="tc-end"[^>]*>\$1,351</, 'past $1,000 the total drops its cents');
  });

  test('turn numbers never collide; a lapsed rebuild’s is always there, in clay, under “rebuilt”', () => {
    // Turn 81 comes right after a number the axis would show (80), with no
    // fold between them (its thread's pause was a subagent's): it still wins.
    const p = payload(many(200, (i) => (i === 80 ? { rebuild: { lapsed: true, why: 'x', tokens: 128_000, usd: 2.06 } } : i === 120 ? { rebuild: { lapsed: false, why: 'the context was compacted', tokens: 90_000, usd: 1.1 } } : {})));
    for (const W of [1176, 700, 360]) {
      const lay = turnLayout(p, W);
      const svg = turnChartSvg(p, W);
      const labels = turnLabels(svg, lay.B1 + 16).sort((a, b) => a[0] - b[0]);
      assert.ok(labels.length >= 3, `${W}: some numbers`);
      for (let i = 1; i < labels.length; i++) {
        const [x0, t0] = labels[i - 1]!;
        const [x1, t1] = labels[i]!;
        assert.ok(x1 - x0 >= (w12(t0) + w12(t1)) / 2 + 12 - 1e-6, `${W}: ${t0} and ${t1} too close`);
      }
      assert.deepEqual(labels.filter((l) => l[2]).map((l) => l[1]), ['81'], `${W}: the lapsed turn, in clay`);
      assert.equal(svg.match(/>rebuilt</g)?.length, 1, `${W}: only a lapsed rebuild is marked`);
    }
    // Close together, numbers count from the first turn: 1, 3, 5…
    const near = turnLabels(turnChartSvg(payload(many(45)), 1176), turnLayout(payload(many(45)), 1176).B1 + 16).map((l) => l[1]);
    assert.deepEqual(near.slice(0, 4), ['1', '3', '5', '7']);
  });

  test('idle labels: over each gap where they fit, never over another; every gap keeps its line', () => {
    const few = payload(many(30, (i) => (i === 5 || i === 15 || i === 25 ? { idle: `${i} min` } : {})));
    const svg = turnChartSvg(few, 1176);
    assert.deepEqual([...svg.matchAll(/class="tc-idle"[^>]*>([^<]+)</g)].map((m) => m[1]), ['5 min idle', '15 min idle', '25 min idle']);
    const crowd = payload(many(60, (i) => (i % 2 ? { idle: '1 h 12 min' } : {})));
    const c = turnChartSvg(crowd, 1176);
    assert.equal(c.match(/class="tc-gap"/g)!.length, 30);
    const shown = [...c.matchAll(/class="tc-idle" x="([\d.]+)"[^>]*>([^<]+)</g)].map((m) => [Number(m[1]), m[2]!] as const);
    assert.ok(shown.length > 0 && shown.length < 30);
    for (let i = 1; i < shown.length; i++) assert.ok(shown[i]![0] - shown[i - 1]![0] >= w12(shown[i]![1]) + 6 - 1e-6);
  });

  test('commits and merges sit on the running total, wide only', () => {
    const p = payload(many(10, (i) => (i === 2 ? { commits: 1 } : i === 6 ? { commits: 3 } : {})), {
      merges: [{ at: 9, number: 212, title: 'Offline tiles' }],
    });
    const svg = turnChartSvg(p, 1176);
    assert.deepEqual([...svg.matchAll(/class="tc-commit"[^>]*><title>([^<]+)</g)].map((m) => m[1]), ['1 commit in turn 3', '3 commits in turn 7']);
    assert.match(svg, /<title>#212 Offline tiles, merged<\/title>/);
    assert.match(svg, />#212 merged</);
    assert.doesNotMatch(turnChartSvg(p, 400), /tc-commit|tc-merge/);
  });

  test('ledger text is escaped: run labels, PR titles, idle text and the label', () => {
    const p = payload(many(6, (i) => (i === 3 ? { idle: '<i>5</i>' } : {})), {
      runs: [{ from: 0, to: 1, label: '<b>x</b>', calls: 1, usd: 1 }],
      merges: [{ at: 5, number: 1, title: '<img src=x>' }],
      label: '"quoted" & <tagged>',
    });
    const svg = turnChartSvg(p, 1176);
    assert.doesNotMatch(svg, /<b>|<img|<i>/);
    assert.match(svg, /&lt;b&gt;x&lt;\/b&gt;/);
    assert.match(svg, /aria-label="&quot;quoted&quot; &amp; &lt;tagged&gt;"/);
  });

  test('the focus: a wash over the column, a ring round the bar, a dot on the total when it’s drawn', () => {
    const p = payload(many(8));
    const wide = turnFocus(p, turnLayout(p, 1176), 3);
    assert.match(wide.wash, /class="tc-col"/);
    assert.match(wide.marks, /class="tc-ring"/);
    assert.match(wide.marks, /class="tc-dot"/);
    assert.doesNotMatch(turnFocus(p, turnLayout(p, 360), 3).marks, /tc-dot/);
    // Hundreds of turns on a phone: the wash stays wide enough to see.
    const lots = payload(many(500));
    const w = Number(/width="([\d.]+)"/.exec(turnFocus(lots, turnLayout(lots, 360), 250).wash)![1]);
    assert.ok(w >= 6);
    assert.deepEqual(turnFocus(p, turnLayout(p, 1176), 99), { wash: '', marks: '' });
    // The layers the client fills are in every drawing, behind and in front.
    const svg = turnChartSvg(p, 1176);
    assert.ok(svg.indexOf('class="tc-wash"') < svg.indexOf('class="tc-k"') && svg.indexOf('class="tc-k"') < svg.indexOf('class="tc-focus"'));
  });
});

describe('the turn’s card', () => {
  const lapsed = turn(18, 2.94, {
    clock: '12:08', idle: '48 min', k: [0.2, 2.1, 0.5, 0.14, 0], calls: 14, after: 0,
    rebuild: { lapsed: true, why: 'the 5-minute cache had lapsed', tokens: 128_000, usd: 2.06 }, ask: 'Back from lunch: <pick> up the size cap',
  });
  const p = payload([turn(17, 19.77), lapsed]);

  test('when, what was asked, the rewrite, the kinds by cost, the total after', () => {
    const card = turnCardHtml(p, 1, null);
    assert.match(card, /<b>Turn 18 · 12:08<\/b><span>after 48 min idle<\/span>/);
    assert.match(card, /<p class="tc-ask">Back from lunch: &lt;pick&gt; up the size cap<\/p>/);
    const rows = [...card.matchAll(/<i class="tc-sw" data-k="(\w*)"><\/i>([^<]+)(?:<span[^>]*>[^<]*<\/span>)?<\/span><span class="num">([^<]+)</g)].map((m) => [m[1], m[2], m[3]]);
    // The rewrite first; then the costliest three kinds, the writes less the rewrite; the rest in one line.
    assert.deepEqual(rows, [
      ['2', 'rewrote the cache, 128k tok', '$2.06'],
      ['3', 'output', '$0.50'],
      ['1', 'cache reads', '$0.20'],
      ['4', 'fresh input', '$0.14'],
      ['', 'the rest', '$0.04'],
    ]);
    assert.match(card, /<b>\$2\.94<\/b> · \$22\.71/);
    assert.doesNotMatch(card, /tc-why/, 'a lapse is said in the head already');
  });

  test('a mouse is told to click; a tap or a key gets a link to the turn’s calls', () => {
    assert.match(turnCardHtml(p, 1, null), /<span class="tc-hint">Click for its calls<\/span>/);
    const pinned = turnCardHtml(p, 1, '/session/s?tab=calls&turn=18#detail');
    assert.match(pinned, /<a class="tc-open" href="\/session\/s\?tab=calls&amp;turn=18#detail">Open its 14 calls<\/a>/);
    assert.doesNotMatch(pinned, /tc-hint/);
  });

  test('other turns: a rewrite with no pause says why; turn 0, an image, a part not split', () => {
    const compacted = payload([turn(4, 1.5, { rebuild: { lapsed: false, why: 'the context was compacted', tokens: 90_000, usd: 1 } })]);
    assert.match(turnCardHtml(compacted, 0, null), /rewrote the cache, 90k tok<span class="tc-why">the context was compacted<\/span>/);
    const zero = payload([turn(0, 0.4, { ask: null, calls: 1 })]);
    const z = turnCardHtml(zero, 0, '/x');
    assert.match(z, /<b>Before the first prompt<\/b>/);
    assert.doesNotMatch(z, /tc-ask/);
    assert.match(z, /Open its call</);
    assert.match(turnCardHtml(payload([turn(2, 1, { ask: null })]), 0, null), /An image, with no text/);
    assert.match(turnCardHtml(payload([turn(2, 1, { u: 0.25 })]), 0, null), /data-k="other"><\/i>not split by kind<\/span><span class="num">\$0\.25/);
    assert.match(turnCardHtml(payload([turn(2, 1, { commits: 2, agentsUsd: 0.4 })]), 0, null), /3 calls · \$0\.40 in subagents · 2 commits/);
    assert.equal(turnCardHtml(p, 9, null), '');
  });

  test('what a screen reader hears as the focus moves', () => {
    assert.equal(turnSpoken(p, 1), 'Turn 18 of 2, 12:08, after 48 min idle: $2.94, rewrote the cache for $2.06. Total after it $22.71. Enter opens its calls.');
  });
});

describe('the turn chart’s card on the page', () => {
  const opts = { callsHref: '?tab=calls#detail', tableHref: '?tab=turns&order=time&all=1#detail', filtered: false };

  test('its payload: the page’s turns, a running total that ends at the cost, the prompt’s start', () => {
    const page = pageOf(makeDb());
    const p = turnChartPayload(page, opts.callsHref)!;
    assert.deepEqual(p.turns.map((t) => [t.n, t.usd, t.after, t.u]), page.turns!.map((t) => [t.n, t.usd, t.afterUsd, t.unsplitUsd]));
    assert.equal(p.totalUsd, 3.55);
    assert.deepEqual(p.runs.map((r) => [r.from, r.to, r.label]), [[0, 0, 'Explore ×2'], [1, 2, 'Workflow'], [3, 3, 'general']]);
    assert.deepEqual(p.merges.map((m) => [m.at, m.number]), [[0, 1], [2, 2], [3, 3]]);
    assert.equal(p.turns[0]!.ask, 'Cache the tiles');
    assert.match(p.label, /^Each of 4 turns and what it cost, adding up to an estimated \$3\.55\./);
  });

  test('a long prompt is cut to one line; a prompt that tries to close the script stays inside it', () => {
    const long = `${'Make the tiles load faster '.repeat(10)}\n\n  and then  more`;
    const p = turnChartPayload(pageOf(makeDb(long)), '')!;
    assert.equal(p.turns[0]!.ask!.length, ASK_CHARS);
    assert.ok(p.turns[0]!.ask!.endsWith('…') && !p.turns[0]!.ask!.includes('\n'));
    const evil = 'Fix </script><script>alert(1)</script> & go';
    const html = renderTurnChart(pageOf(makeDb(evil)), opts);
    const island = /<script type="application\/json" id="turn-chart-data">([\s\S]*?)<\/script>/.exec(html)![1]!;
    assert.equal((JSON.parse(island) as TurnChartPayload).turns[0]!.ask, evil);
    assert.equal(html.match(/<script/g)!.length, 1);
  });

  test('the card: its note, the chart, the legend for what’s drawn, and the table', () => {
    const html = renderTurnChart(pageOf(makeDb()), opts);
    assert.match(html, /<h2 class="label" id="tc-h">How the cost built up <span class="muted">· estimated<\/span><\/h2>/);
    assert.match(html, /<div id="turn-chart" class="tc-chart"><svg class="tc-svg"/);
    assert.match(html, /<div id="turn-chart-card" class="tc-tip" hidden><\/div>/);
    assert.match(html, /<p id="turn-chart-live" class="sr-only" aria-live="polite"><\/p>/);
    // The keys need the script, so they wait for it.
    assert.match(html, /<span class="tc-js" hidden> <kbd>J<\/kbd> <kbd>K<\/kbd> step through turns\.<\/span>/);
    const legend = /<ul class="legend tc-legend">([\s\S]*?)<\/ul>/.exec(html)![1]!;
    const items = [...legend.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/g)].map((m) => m[1]!.replace(/<[^>]+>/g, ''));
    // Fresh input here rounds to nothing in every turn, so it draws nothing and isn't named.
    assert.deepEqual(items, ['cache reads', 'cache writes', 'output', 'not split by kind', 'subagent run', 'Show as a table']);
    assert.match(legend, /<a href="\?tab=turns&amp;order=time&amp;all=1#detail">Show as a table<\/a>/);
    assert.match(renderTurnChart(pageOf(makeDb()), { ...opts, filtered: true }), /· estimated · all of this session/);
  });

  test('no turns on record, no chart', () => {
    const db = makeDb();
    db.prepare(`DELETE FROM session_turns`).run();
    const page = pageOf(db);
    assert.equal(page.turns, null);
    assert.equal(turnChartPayload(page, ''), null);
    assert.equal(renderTurnChart(page, opts), '');
  });
});

describe('the rows a turn in focus lights', () => {
  // A stand-in for the Turns table's rows: just what turnRows reads.
  type Row = { name: string; nextElementSibling: Row | null; classList: { contains(c: string): boolean } };
  const rows = (...specs: string[]): Row[] => {
    const out: Row[] = specs.map((s) => {
      const [name, cls] = s.split('.');
      return { name: name!, nextElementSibling: null, classList: { contains: (c: string) => c === cls } };
    });
    out.forEach((r, i) => { r.nextElementSibling = out[i + 1] ?? null; });
    return out;
  };

  test('its own row and the subagent rows under it, up to the next turn', () => {
    const t = rows('turn-1', 'wf.sp-agent', 'task.sp-agent', 'turn-2', 'other.sp-agent');
    assert.deepEqual(turnRows(t[0]!).map((r) => r.name), ['turn-1', 'wf', 'task']);
    assert.deepEqual(turnRows(t[3]!).map((r) => r.name), ['turn-2', 'other']);
  });

  test('a turn with no subagents is its row alone; no row, nothing', () => {
    const t = rows('turn-1', 'turn-2.sp-agent');
    assert.deepEqual(turnRows(rows('turn-1', 'turn-2')[0]!).map((r) => r.name), ['turn-1']);
    assert.deepEqual(turnRows(t[1]!).map((r) => r.name), ['turn-2']);
    assert.deepEqual(turnRows(null), []);
  });
});
