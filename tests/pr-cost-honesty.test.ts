// Guard: on every surface, a cost-per-PR figure travels with its method,
// price basis and coverage, and unshipped work is never called abandoned or
// waste. Runs over the demo ledger, which holds each PR standing: survived,
// new (settling), and reverted.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/db/migrations.js';
import { seedDemoLedger } from '../src/demo/ledger.js';
import { runRollup } from '../src/commands/rollup.js';
import { _setDbForTest } from '../src/db/db.js';
import { resetConfigCache } from '../src/lib/config.js';
import { buildFeatureDetail } from '../src/dashboard/data/feature.js';
import { renderFeature } from '../src/dashboard/render/feature.js';
import { buildPrReceipt, buildSessionReceipt } from '../src/dashboard/data/receipt.js';
import { PR_TABS, renderPrPage } from '../src/dashboard/render/pr.js';
import { buildSessionPage } from '../src/dashboard/data/session-page.js';
import { renderSessionPage, SESSION_TABS } from '../src/dashboard/render/session-page.js';
import { buildReceipts, costPerPr, costPerPrJson, loadPrStandings } from '../src/dashboard/data/pr-receipts.js';
import { receiptLines, receiptShipped } from '../src/commands/prs.js';
import { callTool } from '../src/mcp/tools.js';
import { TranscriptLocator } from '../src/services/transcripts.js';

const UNKIND = /abandon|\bwaste/i;
const BASIS = /API list prices on the day of use|recorded cost/;
// The feature page's cost-per-PR figure.
const PER_PR = /<span class="k">Per PR<\/span>/;

const roots: string[] = [];
const savedConfig = process.env.TOKENTRAIL_CONFIG;
let db: Database.Database;
let transcripts: TranscriptLocator;

before(async () => {
  // An empty config: the default 14-day survival, no overrides of this machine's.
  const dir = mkdtempSync(join(tmpdir(), 'tt-pr-honesty-'));
  roots.push(dir);
  writeFileSync(join(dir, 'config.json'), '{}');
  process.env.TOKENTRAIL_CONFIG = join(dir, 'config.json');
  resetConfigCache();
  transcripts = new TranscriptLocator(join(dir, 'projects'));
  db = new Database(':memory:');
  runMigrations(db);
  seedDemoLedger(db);
  _setDbForTest(db);
  const log = console.log;
  console.log = () => {};
  try {
    await runRollup({ cluster: false });
  } finally {
    console.log = log;
  }
});
after(() => {
  _setDbForTest(null);
  if (savedConfig === undefined) delete process.env.TOKENTRAIL_CONFIG;
  else process.env.TOKENTRAIL_CONFIG = savedConfig;
  resetConfigCache();
  for (const d of roots) rmSync(d, { recursive: true, force: true });
});

const DAYS = 60;
const featureKeys = () =>
  (db.prepare(`SELECT DISTINCT feature_key AS k FROM feature_rollups ORDER BY k`).all() as Array<{ k: string }>).map((r) => r.k);
const mergedPrs = () =>
  db
    .prepare(`SELECT DISTINCT repo, pr_number AS n FROM session_prs WHERE merged_at IS NOT NULL ORDER BY repo, n`)
    .all() as Array<{ repo: string; n: number }>;
const sessionsWithPrs = () =>
  (db.prepare(`SELECT DISTINCT session_id AS id FROM session_commits ORDER BY id`).all() as Array<{ id: string }>).map((r) => r.id);

describe('the demo holds every PR standing', () => {
  test('survived, new and reverted PRs, each where the feature page shows it', () => {
    const outcome = (feature: string, n: number) =>
      buildFeatureDetail(db, { featureKey: feature, days: DAYS })!
        .releases.flatMap((g) => g.prs)
        .find((p) => p.prNumber === n)?.standing?.outcome;
    assert.equal(outcome('load-plugins-from-a-manifest', 88), 'survived');
    assert.equal(outcome('saved-searches', 412), 'settling');
    assert.equal(outcome('rank-search-results-by-recency', 398), 'reverted');
  });
});

describe('a cost per PR never shows without its method, price basis and coverage', () => {
  test('feature pages: the Per PR figure comes with its label line', () => {
    let chips = 0;
    for (const key of featureKeys()) {
      const vm = buildFeatureDetail(db, { featureKey: key, days: DAYS });
      if (!vm) continue;
      const html = renderFeature(vm, { days: DAYS });
      assert.doesNotMatch(html, UNKIND, key);
      assert.doesNotMatch(html, /\/ merged PR/, `${key}: the old total ÷ count chip`);
      if (!PER_PR.test(html)) continue;
      chips++;
      const line = html.match(/<p class="b-note">(Per PR: [^<]*)<\/p>/)?.[1] ?? '';
      assert.match(line, /merged 14\+ days ago with no revert seen/, key);
      assert.match(line, /session-joined/, key);
      assert.match(line, BASIS, key);
      assert.match(line, /\d+% of this feature&#39;s spend/, key);
      assert.match(html, /A unit cost, not a productivity score/, key);
    }
    assert.ok(chips > 0, 'some demo feature has a cost per PR');
  });

  test('a PR that is new or reverted is not in the median', () => {
    const ranking = buildFeatureDetail(db, { featureKey: 'rank-search-results-by-recency', days: DAYS })!;
    assert.equal(ranking.costPerPr?.prsReverted, 1);
    assert.equal(ranking.costPerPr?.medianUsd, null);
    assert.doesNotMatch(renderFeature(ranking, { days: DAYS }), PER_PR);
    const saved = buildFeatureDetail(db, { featureKey: 'saved-searches', days: DAYS })!;
    assert.equal(saved.costPerPr?.prsSettling, 1);
    assert.equal(saved.costPerPr?.medianUsd, null);
    assert.match(renderFeature(saved, { days: DAYS }), /title="Merged 9 days ago; the cost per PR counts it after 14 days\.">new</);
  });

  test('PR pages state the standing, method, basis and coverage', () => {
    const seen = new Set<string>();
    for (const { repo, n } of mergedPrs()) {
      const vm = buildPrReceipt(db, { repo, number: n });
      if (!vm) continue;
      const key = `${repo}#${n}`;
      // Every sheet of the page: the figures and track are on each.
      const html = PR_TABS.map((tab) => renderPrPage({ vm, tab, all: true, findings: null })).join('\n');
      assert.doesNotMatch(html, UNKIND, key);
      assert.match(html, /Session-joined: each PR gets the spend of the sessions that made its commits/, key);
      assert.match(html, BASIS, key);
      // Coverage: its calls of theirs, and its share of their spend.
      assert.match(html, /[\d,]+ of these sessions' [\d,]+ calls?, (&lt;1|\d+)% of their \$[\d,.]+\./, key);
      // The standing, as a figure with its reason, and in the track.
      const figure = html.match(/<span class="k">Cost per PR<\/span><b>(counted|not yet|left out)<\/b><em>([^<]+)<\/em>/);
      assert.ok(figure, key);
      seen.add(figure[1]!);
      assert.match(html, /<li class="step (done|now|todo)"><span class="sr-only">[^<]+<\/span>(Counted|Left out)<small>/, key);
    }
    // The demo holds a PR in each standing that has a page.
    assert.deepEqual([...seen].sort(), ['counted', 'left out', 'not yet']);
  });

  test('session receipts and `tokentrail prs` say how each PR figure was cut and priced', () => {
    let withPrs = 0;
    for (const id of sessionsWithPrs()) {
      const vm = buildSessionReceipt(db, id, {}, { transcripts });
      const page = vm ? buildSessionPage(db, vm) : null;
      if (vm && page) {
        // Every sheet of the session's page.
        const html = SESSION_TABS.map((tab) => renderSessionPage({ page, receipt: vm, tab, order: 'cost', all: true, trail: '' })).join('\n');
        assert.doesNotMatch(html, UNKIND, id);
        if (vm.shipped.length > 0) assert.match(html, /Session-joined: each call counts toward the first commit or merge after it, at API list prices/);
      }
      const r = buildReceipts(db, [id]);
      const standings = loadPrStandings(db, r.assignment);
      const c = costPerPr(r, standings);
      const text = receiptLines(r, standings, c).join('\n');
      assert.doesNotMatch(text, UNKIND, id);
      if (r.byPr.size === 0) continue;
      withPrs++;
      assert.match(text, /session-joined/);
      assert.match(text, /Priced at API list prices on the day of use\./);
      assert.match(text, /hold \d+% of this session's spend/);
      const json = costPerPrJson(c);
      assert.equal(json.method, 'session-joined');
      assert.equal(json.priceBasis, 'list-price');
      assert.ok(json.coverage.share !== null);
      assert.ok(receiptShipped(r, standings).every((s) => s.outcome !== null));
    }
    assert.ok(withPrs > 0);
  });

  test('MCP feature_detail: costPerPr is an object with what it rests on', () => {
    const ctx = { db, salt: 'test', hidden: () => [] };
    let figures = 0;
    for (const key of featureKeys()) {
      const res = callTool(ctx, 'feature_detail', { feature: key, days: DAYS, names: true });
      if (res.isError) continue;
      const text = res.content[0]!.text;
      assert.doesNotMatch(text, UNKIND, key);
      assert.doesNotMatch(text, /usdPerMergedPr/);
      const shipped = (res.structuredContent as { shipped?: { costPerPr?: Record<string, unknown> | null } }).shipped;
      const c = shipped?.costPerPr;
      if (!c || c.medianUsd === null) continue;
      figures++;
      assert.equal(c.method, 'session-joined');
      assert.equal(c.priceBasis, 'list-price');
      assert.equal(c.counts, 'PRs merged 14+ days ago with no revert seen');
      assert.equal(typeof (c.coverage as { share: number }).share, 'number');
    }
    assert.ok(figures > 0);
  });

  test("the README's receipts section says the same", () => {
    const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
    const section = readme.slice(readme.indexOf('### Per-PR receipts'), readme.indexOf('## Commands'));
    assert.doesNotMatch(section, UNKIND);
    assert.match(section, /session-joined/);
    assert.match(section, /list price/);
    assert.match(section, /14 days/);
    assert.match(section, /prSurvivalDays/);
  });
});
