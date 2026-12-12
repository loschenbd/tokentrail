// The Findings page: Fix now, Habits and FYI, the most at stake first; when
// the checks last ran; the trail's own health on top when it isn't keeping up.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type DatabaseType from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { buildWorthALook, groupFindings, type WorthALookItem, type WorthALookVM } from '../src/dashboard/data/worth-a-look.js';
import { FINDINGS_SHOWN, checkedText, renderWorthALook } from '../src/dashboard/render/worth-a-look.js';
import { renderShell } from '../src/dashboard/render/shell.js';
import type { TrailHealth } from '../src/dashboard/lib/trail-health.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3') as typeof DatabaseType;

const NOW = new Date('2026-12-12T15:00:00');

let nextId = 1;
const item = (over: Partial<WorthALookItem> = {}): WorthALookItem => ({
  id: nextId++, kind: 'spike_day', date: '2026-12-10', featureKey: null, sessionId: null,
  amount: 60, baseline: 20, reason: 'r', multiplier: 3, dismissed: false, snoozedUntil: null,
  severity: 'medium', state: 'ongoing', extraUsd: null, fix: null, sessions: [], evidence: null, muted: false,
  group: 'fyi', impactUsd: 40, current: true, ...over,
});
const vm = (items: WorthALookItem[], over: Partial<WorthALookVM> = {}): WorthALookVM => ({
  showDismissed: false, dismissedCount: 0, checkedAt: '2026-12-12T14:20:00', items, ...over,
});
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
const section = (html: string, group: string) =>
  html.match(new RegExp(`<section class="card fgroup" data-group="${group}"[\\s\\S]*?</section>`))?.[0] ?? '';
const ids = (html: string) => [...html.matchAll(/data-anomaly-id="(\d+)"/g)].map((m) => Number(m[1]));

describe('groupFindings', () => {
  test('each to its group; what is still going on first, then the dollars, then the latest; set-aside apart', () => {
    const oldBig = item({ current: false, impactUsd: 500, date: '2026-11-02' });
    const small = item({ impactUsd: 10 });
    const big = item({ impactUsd: 90 });
    const tieLate = item({ impactUsd: 10, date: '2026-12-11' });
    const loop = item({ kind: 'retry_loop', group: 'fix', impactUsd: 6 });
    const habit = item({ kind: 'cache_rebuild', group: 'habit', impactUsd: 7 });
    const aside = item({ dismissed: true, impactUsd: 1000 });
    const g = groupFindings([oldBig, small, aside, big, tieLate, loop, habit]);
    assert.deepEqual(g.fyi.map((i) => i.id), [big.id, tieLate.id, small.id, oldBig.id]);
    assert.deepEqual(g.fix.map((i) => i.id), [loop.id]);
    assert.deepEqual(g.habit.map((i) => i.id), [habit.id]);
    assert.deepEqual(g.setAside.map((i) => i.id), [aside.id]);
  });
});

describe('renderWorthALook', () => {
  test('a sentence for what is open, with what a fix would have saved, and when it was checked', () => {
    const html = renderWorthALook(vm([
      item({ kind: 'retry_loop', group: 'fix', extraUsd: 6.39, impactUsd: 6.39 }),
      item({ kind: 'cache_rebuild', group: 'habit', extraUsd: 7.05, impactUsd: 7.05 }),
      item({ kind: 'runaway_agent', group: 'habit', extraUsd: 79.09, impactUsd: 79.09 }),
      item({}), item({}),
    ]), { now: NOW });
    assert.match(html, /<h1>1 to fix now, 2 habits worth changing and 2 changes in spend to know about\.<\/h1>/);
    assert.match(html, /A mechanical fix would have saved about \$92\.53\./);
    assert.match(html, /<p class="meta">Checked at 14:20 /);
    // Each group: its name, what it means, and what fixing it is worth.
    assert.match(text(section(html, 'fix')), /Fix now ~\$6\.39 a fix would have saved Something keeps failing/);
    assert.match(text(section(html, 'habit')), /Habits ~\$86\.14 a fix would have saved A way of working/);
    assert.match(text(section(html, 'fyi')), /FYI 2 findings Spend moved/);
  });

  test('calm, and says so with when it last looked; never looked says that', () => {
    const calm = renderWorthALook(vm([]), { now: NOW });
    assert.match(calm, /<h1>The trail is calm\.<\/h1>/);
    assert.match(calm, /Checked at 14:20/);
    assert.match(calm, /No findings are open\./);
    // Every group is still there, with its empty line.
    assert.match(section(calm, 'fix'), /Nothing to fix\./);
    assert.match(section(calm, 'habit'), /No habit stands out\./);
    assert.match(section(calm, 'fyi'), /Spend is close to usual\./);
    const never = renderWorthALook(vm([], { checkedAt: null }), { now: NOW });
    assert.match(never, /Not checked yet/);
    assert.match(never, /nothing has been checked yet/);
    assert.equal(checkedText('2026-12-09T09:05:00', NOW), 'Checked 9 Dec, 09:05');
  });

  test(`a group shows ${FINDINGS_SHOWN} and folds the rest`, () => {
    const many = Array.from({ length: FINDINGS_SHOWN + 3 }, (_, i) => item({ impactUsd: 100 - i }));
    const html = renderWorthALook(vm(many), { now: NOW });
    const fyi = section(html, 'fyi');
    const [shown, folded] = fyi.split('<div class="tail-body" hidden>');
    assert.deepEqual(ids(shown!), many.slice(0, FINDINGS_SHOWN).map((i) => i.id));
    assert.deepEqual(ids(folded!), many.slice(FINDINGS_SHOWN).map((i) => i.id));
    assert.match(fyi, /<button class="tail-toggle" type="button" data-tail-toggle aria-expanded="false"><span class="tail-toggle-label">\+ 3 more<\/span>/);
  });

  test('a row: title, figure, when, the figures, the sessions, the fix, the rule, and what to do', () => {
    const row = item({
      kind: 'cache_rebuild', group: 'habit', severity: 'low', state: 'reopened', date: '2026-12-12',
      amount: 7.05, baseline: 0.86, multiplier: 9.15, extraUsd: 7.05, impactUsd: 7.05, fix: 'Compact before a long break.',
      evidence: { windowDays: 7, rebuilds: 9, mainCause: 'idle_short', sessions: [{ sessionId: 'a', extraUsd: 3.98 }, { sessionId: 'b', extraUsd: 2.16 }] },
    });
    const html = renderWorthALook(vm([row]), { now: NOW });
    const t = text(section(html, 'habit'));
    assert.match(t, /The cache lapsed before 9 calls in 2 sessions \$7\.05 Low · reopened · the 7 days to 12 Dec Each re-sent/);
    assert.match(t, /In 2 sessions: \$3\.98 , \$2\.16 \. Fix: Compact before a long break\. Rule, cache rebuilds: 3 or more calls/);
    assert.match(t, /Open the costliest of 2 sessions Snooze a week Dismiss Mute cache rebuilds/);
    assert.match(html, /<a href="\/session\/b" aria-label="Open the session that added \$2\.16">\$2\.16<\/a>/);
    // Raw kinds and markdown stay off the page.
    assert.doesNotMatch(t, /cache_rebuild|`/);
  });

  test('set-aside findings wait in their own group, and only with Show dismissed', () => {
    const aside = item({ dismissed: true });
    const hidden = renderWorthALook(vm([item({})], { dismissedCount: 1 }), { now: NOW });
    assert.doesNotMatch(hidden, /data-group="set-aside"/);
    assert.match(hidden, /Show dismissed \(1\)/);
    const shown = renderWorthALook(vm([item({}), aside], { showDismissed: true, dismissedCount: 1 }), { now: NOW });
    assert.deepEqual(ids(section(shown, 'set-aside')), [aside.id]);
    assert.match(section(shown, 'set-aside'), /data-action="restore"/);
  });

  test('"Show dismissed" lives inside the page, not on <body>, so a swapped-in page carries its own', () => {
    const on = renderWorthALook(vm([], { showDismissed: true }), { now: NOW });
    assert.match(on, /^<div class="findings-page" data-show-dismissed="1">/);
    assert.doesNotMatch(renderWorthALook(vm([]), { now: NOW }), /data-show-dismissed/);
    const page = renderShell({ title: 'Findings', activeTab: 'findings', days: 30 }, on);
    assert.match(page, /<body>/);
    assert.match(page, /<main id="main">[\s\S]*data-show-dismissed="1"[\s\S]*<\/main>/);
    // And the click handler reads it from the shown page.
    const client = readFileSync(new URL('../src/dashboard/client/dashboard.ts', import.meta.url), 'utf8');
    assert.match(client, /querySelector\('main \[data-show-dismissed\]'\)/);
    assert.doesNotMatch(client, /body\.dataset\.showDismissed/);
  });

  test("the trail's own problems come first, and only when there are some", () => {
    const behind: TrailHealth = {
      state: 'stalled', label: 'Capture stalled',
      issues: [
        { id: 'capture-stalled', state: 'stalled', level: 'bad', label: 'Capture stalled', detail: 'No transcript has been read since 09:05.' },
        { id: 'unpriced-models', state: 'unpriced', level: 'warn', label: '1 model unpriced', detail: 'claude-x borrows a rate.', fix: 'Update the rate book.' },
      ],
    };
    const html = renderWorthALook(vm([item({})]), { now: NOW, health: behind });
    const block = html.match(/<section class="card health-block" id="trail-health"[\s\S]*?<\/section>/)?.[0] ?? '';
    assert.match(text(block), /Trail health Capture stalled No transcript has been read since 09:05\. 1 model unpriced claude-x borrows a rate\. Fix: Update the rate book\./);
    assert.ok(html.indexOf('trail-health') < html.indexOf('data-group="fix"'));
    assert.doesNotMatch(renderWorthALook(vm([]), { now: NOW, health: { state: 'ok', label: 'Up to date' } }), /health-block/);
    assert.doesNotMatch(renderWorthALook(vm([]), { now: NOW, health: null }), /health-block/);
  });
});

describe('buildWorthALook: the facts each row needs', () => {
  test('group, impact, baseline and evidence; what is still going on is current', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    const add = db.prepare(`INSERT INTO anomalies (kind, date, amount, baseline, multiplier, reason, severity, extra_usd, evidence_json, first_seen_at, raised_at)
                            VALUES (?, ?, ?, ?, 3, 'r', 'medium', ?, ?, '2026-11-01T00:00:00Z', ?)`);
    add.run('retry_loop', '2026-12-12', 6.39, 0.18, 6.39, '{"loops":1}', null);
    add.run('spike_day', '2026-11-02', 80, 20, null, 'not json', null);
    add.run('spike_day', '2026-11-03', 70, 20, null, null, '2026-12-11T00:00:00Z');
    const items = buildWorthALook(db, { showDismissed: false, now: NOW }).items;
    const byDate = (d: string) => items.find((i) => i.date === d)!;
    assert.deepEqual(
      [byDate('2026-12-12').group, byDate('2026-12-12').impactUsd, byDate('2026-12-12').baseline, byDate('2026-12-12').evidence],
      ['fix', 6.39, 0.18, { loops: 1 }],
    );
    assert.equal(byDate('2026-12-12').current, true);
    // Old, unless raised again lately. Bad evidence reads as none.
    assert.deepEqual([byDate('2026-11-02').current, byDate('2026-11-02').impactUsd, byDate('2026-11-02').evidence], [false, 60, null]);
    assert.equal(byDate('2026-11-03').current, true);
  });
});
