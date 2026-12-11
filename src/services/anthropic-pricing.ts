import type Database from 'better-sqlite3';
import { networkGate } from '../lib/network.js';
import type { RateEntry } from '../../config/pricing.js';
import { modelIdFromLabel } from '../lib/rate-book.js';
import { loadRateBook, saveRate } from '../db/model-rates.js';
import { repriceUsageEvents } from '../db/reprice.js';

// Anthropic's docs serve every page as markdown at the same path + ".md".
export const ANTHROPIC_PRICING_URL = 'https://platform.claude.com/docs/en/about-claude/pricing.md';
const REFRESH_INTERVAL_MS = 24 * 60 * 60_000;
const FETCH_TIMEOUT_MS = 15_000;
const LAST_ATTEMPT_KEY = 'pricing_refresh_attempted_at';
const LAST_RESULT_KEY = 'pricing_refresh_result';

export type ParsedRate = Omit<RateEntry, 'effectiveFrom' | 'source'>;

export class PricingParseError extends Error {}

const MODEL_COLUMNS = {
  model: 'model',
  input: 'base input tokens',
  cacheWrite5m: '5m cache writes',
  cacheWrite1h: '1h cache writes',
  cacheRead: 'cache hits and refreshes',
  output: 'output tokens',
} as const;

type Table = { heading: string; header: string[]; rows: string[][] };

function cells(line: string): string[] {
  return line
    .trim()
    .replace(/^\||\|$/g, '')
    .split('|')
    .map((c) => c.trim());
}

function tables(md: string): Table[] {
  const out: Table[] = [];
  let heading = '';
  let current: Table | null = null;
  for (const line of md.split('\n')) {
    if (line.startsWith('#')) heading = line.replace(/^#+\s*/, '').trim();
    if (!line.trimStart().startsWith('|')) {
      current = null;
      continue;
    }
    const row = cells(line);
    if (!current) {
      current = { heading, header: row.map((h) => h.toLowerCase()), rows: [] };
      out.push(current);
    } else if (!row.every((c) => /^:?-+:?$/.test(c))) {
      current.rows.push(row);
    }
  }
  return out;
}

// "[limited availability](https://…)" → "limited availability"; drops
// <sup> footnote markers.
function plain(cell: string): string {
  return cell
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<sup>.*?<\/sup>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function dollars(cell: string, what: string): number {
  const m = plain(cell).match(/\$\s*([\d,]*\.?\d+)/);
  if (!m) throw new PricingParseError(`no dollar amount in ${what}: "${cell}"`);
  return Number(m[1]!.replace(/,/g, ''));
}

// "(for prompts over 100,000 tokens)", "over 200k tokens", "over 1M tokens".
// A label that says "over" in some other way throws: reading it as the base
// tier would store a surcharge as the model's normal rate.
function promptOverOf(label: string): number {
  const m = label.match(/\bover\s+([\d,]*\.?\d+)\s*([km])?\s*tokens\b/i);
  if (!m) {
    if (/\bover\b/i.test(label)) throw new PricingParseError(`can't read the prompt-size tier in "${label}"`);
    return 0;
  }
  const unit = { k: 1_000, m: 1_000_000 }[(m[2] ?? '').toLowerCase()] ?? 1;
  return Math.round(Number(m[1]!.replace(/,/g, '')) * unit);
}

function displayLabel(label: string, promptOver: number): string {
  const name = label.match(/^Claude\s+\w+\s+\d+(?:\.\d+)?/i)?.[0] ?? label;
  return promptOver > 0 ? `${name} (prompts over ${promptOver.toLocaleString('en-US')} tokens)` : name;
}

/**
 * Read the per-model rate table and the fast-mode table from the markdown
 * of Anthropic's pricing page. Columns are found by header name, so a
 * reordered table still parses; a renamed column, an unreadable price or
 * an implausible row throws PricingParseError rather than guessing.
 */
export function parsePricingMarkdown(md: string): ParsedRate[] {
  const all = tables(md);
  const modelTable = all.find((t) => Object.values(MODEL_COLUMNS).every((c) => t.header.includes(c)));
  if (!modelTable) {
    throw new PricingParseError(`no table with columns: ${Object.values(MODEL_COLUMNS).join(', ')}`);
  }
  const col = Object.fromEntries(
    Object.entries(MODEL_COLUMNS).map(([k, name]) => [k, modelTable.header.indexOf(name)])
  ) as Record<keyof typeof MODEL_COLUMNS, number>;

  const rates: ParsedRate[] = [];
  for (const row of modelTable.rows) {
    const label = plain(row[col.model] ?? '');
    const model = modelIdFromLabel(label);
    if (!model) continue;
    const promptOver = promptOverOf(label);
    const r: ParsedRate = {
      model,
      label: displayLabel(label, promptOver),
      promptOver,
      input: dollars(row[col.input] ?? '', `${label} input`),
      output: dollars(row[col.output] ?? '', `${label} output`),
      cacheWrite5m: dollars(row[col.cacheWrite5m] ?? '', `${label} 5m cache write`),
      cacheWrite1h: dollars(row[col.cacheWrite1h] ?? '', `${label} 1h cache write`),
      cacheRead: dollars(row[col.cacheRead] ?? '', `${label} cache read`),
      fastInput: null,
      fastOutput: null,
    };
    // Loose shape checks that hold for every Claude model so far. A
    // failure most likely means the columns moved, so stop.
    const plausible =
      r.input > 0 &&
      r.output >= r.input &&
      r.cacheRead < r.input &&
      r.cacheWrite5m >= r.input &&
      r.cacheWrite1h >= r.cacheWrite5m;
    if (!plausible) throw new PricingParseError(`implausible rates for ${label}: ${JSON.stringify(r)}`);
    rates.push(r);
  }
  if (rates.length < 5) throw new PricingParseError(`only ${rates.length} models parsed`);
  const seen = new Set<string>();
  for (const r of rates) {
    const key = `${r.model}:${r.promptOver}`;
    if (seen.has(key)) throw new PricingParseError(`two rows for ${r.label}`);
    seen.add(key);
  }

  const fastTable = all.find(
    (t) => /fast mode/i.test(t.heading) && t.header.join('|') === 'model|input|output'
  );
  for (const row of fastTable?.rows ?? []) {
    const fastIn = dollars(row[1] ?? '', 'fast input');
    const fastOut = dollars(row[2] ?? '', 'fast output');
    // One row can name several models: "Claude Opus 5 / Claude Opus 4.8".
    for (const name of plain(row[0] ?? '').split('/')) {
      const model = modelIdFromLabel(name);
      const base = rates.find((r) => r.model === model && r.promptOver === 0);
      if (base) {
        base.fastInput = fastIn;
        base.fastOutput = fastOut;
      }
    }
  }
  return rates;
}

const RATE_FIELDS = ['input', 'output', 'cacheWrite5m', 'cacheWrite1h', 'cacheRead', 'fastInput', 'fastOutput'] as const;

// `current` is the book's entry, `page` what the pricing page says now. A
// model dropping out of the fast-mode table means fast mode was withdrawn
// (Opus 4.8's ended 2026-11-30), not repriced: keep the old fast rate for
// the events that used it rather than recording a change.
function sameRates(current: ParsedRate, page: ParsedRate): boolean {
  return RATE_FIELDS.every((f) => {
    const x = current[f];
    const y = page[f];
    if (y == null && (f === 'fastInput' || f === 'fastOutput')) return true;
    if (x == null || y == null) return x == null && y == null;
    return Math.abs(x - y) < 1e-9;
  });
}

export type RefreshResult = {
  // off: the network switch said no (offline, or daily checks turned off).
  status: 'updated' | 'unchanged' | 'skipped' | 'failed' | 'off';
  added: string[];
  changed: string[];
  repriced: number;
  message: string;
};

/**
 * Compare Anthropic's published rates with the published part of the rate
 * book (bundled and fetched; rates set by hand are left alone and keep
 * overriding) and record what differs in model_rates, source
 * 'anthropic-docs':
 *   - a model with no published rate is added undated, so all of its
 *     events (priced until now as their family) move to its real rate;
 *   - a changed rate, or a new long-context tier on a known model, is
 *     dated today, so it applies from now on and earlier events keep theirs.
 * Runs at most once a day unless `force`. Never throws: a fetch or parse
 * failure is returned (and stored for `tokentrail pricing`) so the
 * pipeline carries on with the rates it has.
 */
export async function refreshRatesFromAnthropic(
  db: Database.Database,
  // explicit: `tokentrail pricing refresh`, which runs even with daily checks off.
  opts: { force?: boolean; now?: Date; fetchMarkdown?: () => Promise<string>; explicit?: boolean } = {}
): Promise<RefreshResult> {
  const now = opts.now ?? new Date();
  if (!opts.fetchMarkdown) {
    const gate = networkGate('rates', { explicit: opts.explicit });
    if (!gate.on) return { status: 'off', added: [], changed: [], repriced: 0, message: gate.why };
  }
  const meta = db.prepare('SELECT value FROM app_meta WHERE key = ?');
  const setMeta = db.prepare(
    `INSERT INTO app_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  );
  const lastAttempt = (meta.get(LAST_ATTEMPT_KEY) as { value: string } | undefined)?.value;
  if (!opts.force && lastAttempt && now.getTime() - Date.parse(lastAttempt) < REFRESH_INTERVAL_MS) {
    return { status: 'skipped', added: [], changed: [], repriced: 0, message: `last checked ${lastAttempt}` };
  }
  setMeta.run(LAST_ATTEMPT_KEY, now.toISOString());

  const finish = (r: RefreshResult): RefreshResult => {
    setMeta.run(LAST_RESULT_KEY, JSON.stringify({ at: now.toISOString(), ...r }));
    return r;
  };

  let parsed: ParsedRate[];
  try {
    const md = await (opts.fetchMarkdown ?? fetchPricingMarkdown)();
    parsed = parsePricingMarkdown(md);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return finish({ status: 'failed', added: [], changed: [], repriced: 0, message });
  }

  const book = loadRateBook(db);
  const today = now.toISOString().slice(0, 10);
  const added: string[] = [];
  const changed: string[] = [];
  db.transaction(() => {
    for (const p of parsed) {
      const current = book.current(p.model, p.promptOver, today, 'published');
      if (!current && !book.hasModel(p.model, 'published')) {
        saveRate(db, { ...p, effectiveFrom: null, source: 'anthropic-docs' });
        added.push(p.label);
      } else if (!current || !sameRates(current, p)) {
        saveRate(db, { ...p, effectiveFrom: today, source: 'anthropic-docs' });
        changed.push(p.label);
      }
    }
  })();

  if (added.length === 0 && changed.length === 0) {
    return finish({ status: 'unchanged', added, changed, repriced: 0, message: `${parsed.length} rates match` });
  }
  const repriced = repriceUsageEvents(db);
  return finish({
    status: 'updated',
    added,
    changed,
    repriced,
    message: `${added.length} added, ${changed.length} changed from ${today}, ${repriced} events repriced`,
  });
}

export async function fetchPricingMarkdown(): Promise<string> {
  const res = await fetch(ANTHROPIC_PRICING_URL, {
    headers: { 'User-Agent': 'tokentrail-pricing-refresh', Accept: 'text/markdown' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`GET ${ANTHROPIC_PRICING_URL} returned ${res.status}`);
  return res.text();
}

export function lastRefreshResult(db: Database.Database): (RefreshResult & { at: string }) | null {
  const row = db.prepare('SELECT value FROM app_meta WHERE key = ?').get(LAST_RESULT_KEY) as
    | { value: string }
    | undefined;
  if (!row) return null;
  try {
    return JSON.parse(row.value) as RefreshResult & { at: string };
  } catch {
    return null;
  }
}
