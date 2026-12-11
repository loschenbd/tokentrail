import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _setSettingsDirForTest } from '../src/lib/settings.js';
import Database from 'better-sqlite3';
import { bundledRateBook } from '../src/lib/rate-book.js';
import { runMigrations } from '../src/db/migrations.js';
import { loadRateBook, saveRate, storedRates } from '../src/db/model-rates.js';
import {
  PricingParseError,
  parsePricingMarkdown,
  refreshRatesFromAnthropic,
} from '../src/services/anthropic-pricing.js';

const SONNET = '| Claude Sonnet 4.5 | $3 / MTok | $3.75 / MTok | $6 / MTok | $0.30 / MTok | $15 / MTok |';
const FIXTURE = readFileSync(new URL('./fixtures/anthropic-pricing-2026-11-29.md', import.meta.url), 'utf8');

describe('parsePricingMarkdown', () => {
  const rates = parsePricingMarkdown(FIXTURE);
  const find = (model: string, promptOver = 0) => rates.find((r) => r.model === model && r.promptOver === promptOver);

  test('reads every model row, including footnoted and retired ones', () => {
    // The model table's 22 rows; the fast-mode table adds rates, not rows.
    assert.equal(rates.length, 22);
    assert.deepEqual(
      { ...find('claude-opus-5-5') },
      {
        model: 'claude-opus-5-5',
        label: 'Claude Opus 5.5',
        promptOver: 0,
        input: 4,
        output: 20,
        cacheWrite5m: 5,
        cacheWrite1h: 8,
        cacheRead: 0.2,
        fastInput: 8,
        fastOutput: 40,
      }
    );
    assert.equal(find('claude-opus-4')?.output, 75);
    assert.equal(find('claude-mythos-5-2')?.fastOutput, 80);
  });

  test('splits combined fast-mode rows and long-context tiers', () => {
    assert.equal(find('claude-opus-5')?.fastInput, 10);
    assert.equal(find('claude-opus-4-8')?.fastInput, 10);
    assert.equal(find('claude-opus-4-7')?.fastInput, null);
    assert.equal(find('claude-haiku-5-5')?.input, 0.1);
    assert.equal(find('claude-haiku-5-5', 100_000)?.input, 0.5);
  });

  test('matches the bundled rates in effect on the fixture date', () => {
    for (const r of rates) {
      const bundled = bundledRateBook().current(r.model, r.promptOver, '2026-11-29');
      assert.ok(bundled, `${r.model} is on the pricing page but not in config/pricing.ts`);
      for (const f of ['input', 'output', 'cacheWrite5m', 'cacheWrite1h', 'cacheRead', 'fastInput', 'fastOutput'] as const) {
        assert.equal(bundled[f], r[f], `${r.model} ${f}`);
      }
    }
  });

  test('refuses a page whose table no longer has the expected columns', () => {
    assert.throws(() => parsePricingMarkdown(FIXTURE.replace('5m cache writes', '5-minute writes')), PricingParseError);
    assert.throws(() => parsePricingMarkdown('# nothing here'), PricingParseError);
  });

  test('reads tiers written as "over 200k tokens" and refuses ambiguous rows', () => {
    const tier = '| Claude Sonnet 4.5 (prompts over 200k tokens) | $6 / MTok | $7.50 / MTok | $12 / MTok | $0.60 / MTok | $22.50 / MTok |';
    const parsed = parsePricingMarkdown(FIXTURE.replace(SONNET, `${SONNET}\n${tier}`));
    const sonnet = parsed.filter((r) => r.model === 'claude-sonnet-4-5').map((r) => [r.promptOver, r.input]);
    assert.deepEqual(sonnet, [[0, 3], [200_000, 6]]);

    assert.throws(() => parsePricingMarkdown(FIXTURE.replace(SONNET, `${SONNET}\n${SONNET}`)), PricingParseError);
    const vague = tier.replace('over 200k tokens', 'over two hundred thousand tokens');
    assert.throws(() => parsePricingMarkdown(FIXTURE.replace(SONNET, `${SONNET}\n${vague}`)), PricingParseError);
  });

  test('refuses implausible rows rather than storing them', () => {
    // Output and input swapped for one model.
    const swapped = FIXTURE.replace(
      '| Claude Opus 5.5 | $4 / MTok | $5 / MTok | $8 / MTok | $0.20 / MTok<sup>2</sup> | $20 / MTok |',
      '| Claude Opus 5.5 | $20 / MTok | $5 / MTok | $8 / MTok | $0.20 / MTok<sup>2</sup> | $4 / MTok |'
    );
    assert.notEqual(swapped, FIXTURE);
    assert.throws(() => parsePricingMarkdown(swapped), PricingParseError);
  });
});

describe('refreshRatesFromAnthropic', () => {
  let db: Database.Database;
  const now = new Date('2026-12-15T12:00:00Z');

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db);
  });
  afterEach(() => db.close());

  test('stores nothing when the page matches the bundled card', async () => {
    const r = await refreshRatesFromAnthropic(db, { now, fetchMarkdown: async () => FIXTURE });
    assert.equal(r.status, 'unchanged', JSON.stringify(r));
    assert.deepEqual(storedRates(db), []);
  });

  test('a changed price is stored from today; a new model for all history', async () => {
    const page =
      FIXTURE.replace(
        '| Claude Opus 5.5 | $4 / MTok | $5 / MTok | $8 / MTok | $0.20 / MTok<sup>2</sup> | $20 / MTok |',
        '| Claude Opus 5.5 | $4 / MTok | $5 / MTok | $8 / MTok | $0.20 / MTok<sup>2</sup> | $16 / MTok |'
      ) +
      '\n| Model | Base input tokens | 5m cache writes | 1h cache writes | Cache hits and refreshes | Output tokens |\n';
    const withNewModel = page.replace(
      '| Claude Fable 5.2 |',
      '| Claude Opus 6 | $6 / MTok | $7.50 / MTok | $12 / MTok | $0.30 / MTok | $30 / MTok |\n| Claude Fable 5.2 |'
    );
    const r = await refreshRatesFromAnthropic(db, { now, fetchMarkdown: async () => withNewModel });
    assert.equal(r.status, 'updated');
    assert.deepEqual(r.added, ['Claude Opus 6']);
    assert.deepEqual(r.changed, ['Claude Opus 5.5']);
    const stored = storedRates(db).map((e) => [e.model, e.effectiveFrom, e.output]);
    assert.deepEqual(stored.sort(), [
      ['claude-opus-5-5', '2026-12-15', 16],
      ['claude-opus-6', null, 30],
    ]);

    // Same page again the next day: nothing new to record.
    const again = await refreshRatesFromAnthropic(db, {
      now: new Date('2026-12-16T13:00:00Z'),
      fetchMarkdown: async () => withNewModel,
    });
    assert.equal(again.status, 'unchanged');
  });

  test('a rate set by hand survives a published price change', async () => {
    const opus = loadRateBook(db).current('claude-opus-5-5')!;
    saveRate(db, { ...opus, source: 'manual', output: 18 });
    assert.equal((await refreshRatesFromAnthropic(db, { now, fetchMarkdown: async () => FIXTURE })).status, 'unchanged');

    const cut = FIXTURE.replace(
      '| Claude Opus 5.5 | $4 / MTok | $5 / MTok | $8 / MTok | $0.20 / MTok<sup>2</sup> | $20 / MTok |',
      '| Claude Opus 5.5 | $4 / MTok | $5 / MTok | $8 / MTok | $0.20 / MTok<sup>2</sup> | $16 / MTok |'
    );
    const r = await refreshRatesFromAnthropic(db, { now, force: true, fetchMarkdown: async () => cut });
    assert.deepEqual(r.changed, ['Claude Opus 5.5']);
    assert.equal(loadRateBook(db).resolve('claude-opus-5-5', '2026-12-20T00:00:00Z').card.output, 18);
  });

  test('a new long-context tier on a known model applies from today', async () => {
    const tier = '| Claude Sonnet 4.5 (prompts over 200k tokens) | $6 / MTok | $7.50 / MTok | $12 / MTok | $0.60 / MTok | $22.50 / MTok |';
    const r = await refreshRatesFromAnthropic(db, { now, fetchMarkdown: async () => FIXTURE.replace(SONNET, `${SONNET}\n${tier}`) });
    assert.equal(r.status, 'updated');
    assert.deepEqual(
      storedRates(db).map((e) => [e.model, e.promptOver, e.effectiveFrom]),
      [['claude-sonnet-4-5', 200_000, '2026-12-15']]
    );
  });

  test('a model leaving the fast-mode table is not a price change', async () => {
    const page = FIXTURE.replace('| Claude Opus 5 / Claude Opus 4.8 |', '| Claude Opus 5 |');
    assert.notEqual(page, FIXTURE);
    const r = await refreshRatesFromAnthropic(db, { now, fetchMarkdown: async () => page });
    assert.equal(r.status, 'unchanged', JSON.stringify(r));
  });

  test('runs at most once a day unless forced', async () => {
    await refreshRatesFromAnthropic(db, { now, fetchMarkdown: async () => FIXTURE });
    const later = new Date(now.getTime() + 60 * 60_000);
    let fetched = false;
    const fetchMarkdown = async () => {
      fetched = true;
      return FIXTURE;
    };
    assert.equal((await refreshRatesFromAnthropic(db, { now: later, fetchMarkdown })).status, 'skipped');
    assert.equal(fetched, false);
    await refreshRatesFromAnthropic(db, { now: later, fetchMarkdown, force: true });
    assert.equal(fetched, true);
  });

  test('a fetch failure is reported, not thrown, and stores nothing', async () => {
    const r = await refreshRatesFromAnthropic(db, {
      now,
      fetchMarkdown: async () => {
        throw new Error('getaddrinfo ENOTFOUND');
      },
    });
    assert.equal(r.status, 'failed');
    assert.match(r.message, /ENOTFOUND/);
    assert.deepEqual(storedRates(db), []);
  });
});

describe('the network switch for platform.claude.com', () => {
  const now = new Date('2026-12-15T12:00:00Z');
  let db: Database.Database;
  let fetched: string[];
  const origFetch = global.fetch;
  const savedOffline = process.env.TOKENTRAIL_OFFLINE;
  const settingsWith = (obj: unknown): void => {
    const dir = mkdtempSync(join(tmpdir(), 'tt-rates-net-'));
    writeFileSync(join(dir, 'settings.json'), JSON.stringify(obj));
    _setSettingsDirForTest(dir);
  };
  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db);
    fetched = [];
    global.fetch = (async (url: string) => { fetched.push(String(url)); return new Response(FIXTURE); }) as unknown as typeof fetch;
    delete process.env.TOKENTRAIL_OFFLINE;
  });
  afterEach(() => {
    global.fetch = origFetch;
    _setSettingsDirForTest(null);
    if (savedOffline === undefined) delete process.env.TOKENTRAIL_OFFLINE; else process.env.TOKENTRAIL_OFFLINE = savedOffline;
    db.close();
  });
  const attempted = () => db.prepare(`SELECT value FROM app_meta WHERE key = 'pricing_refresh_attempted_at'`).get();

  test('offline: no request, and no attempt recorded (so the next online run still checks)', async () => {
    settingsWith({});
    process.env.TOKENTRAIL_OFFLINE = '1';
    const r = await refreshRatesFromAnthropic(db, { now, explicit: true });
    assert.equal(r.status, 'off');
    assert.deepEqual(fetched, []);
    assert.equal(attempted(), undefined);
  });
  test('daily checks off: the daily run asks nothing', async () => {
    settingsWith({ pricing: { autoRefresh: false } });
    assert.equal((await refreshRatesFromAnthropic(db, { now })).status, 'off');
    assert.deepEqual(fetched, []);
  });
  test('daily checks off: `tokentrail pricing refresh` still checks when asked', async () => {
    settingsWith({ pricing: { autoRefresh: false } });
    const r = await refreshRatesFromAnthropic(db, { now, explicit: true });
    assert.equal(r.status, 'unchanged', JSON.stringify(r));
    assert.equal(fetched.length, 1);
  });
});
