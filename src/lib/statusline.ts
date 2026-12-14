// The Claude Code statusline: what Claude Code hands the command on stdin,
// what the daemon answers, and the one line printed from the two. Pure, with
// no database import, so `tokentrail statusline` starts fast and the daemon
// and the command share one parser.
//
// Claude Code's statusline input is documented at
// https://code.claude.com/docs/en/statusline. Every field may be absent:
// rate_limits only reaches Pro, Max and Ultra subscribers, and only after the
// session's first response; prompt_cache needs v2.1.251+.

import { canonicalModelId } from './rate-book.js';
import { isStale, type TrailStatus } from './status-file.js';
import { clockLeft } from './countdown.js';

export type StatuslineWindow = { pct: number; resetsAt: string | null };

export type StatuslineCache = {
  warm: boolean;           // the cached prefix is still inside its TTL
  observed: boolean;       // caching has been seen in this session at all
  ttl: '5m' | '1h' | null;
  expiresAt: string | null;
  recacheTokens: number | null; // tokens to write again if it goes cold
};

export type StatuslineInput = {
  sessionId: string | null;
  cwd: string | null;
  model: string | null;
  costUsd: number | null; // Claude Code's own estimate for the session
  rateLimits: { session: StatuslineWindow | null; weekly: StatuslineWindow | null } | null;
  cache: StatuslineCache | null;
};

/** What POST /api/statusline answers. Every figure is an estimate. */
export type StatuslineData = {
  schema: 'tokentrail.statusline.v1';
  estimated: true;
  todayUsd: number | null;
  session: { usd: number; agentUsd: number; agentRuns: number } | null;
  feature: { key: string; name: string } | null;
  fiveHour: StatuslineWindow | null;
  week: (StatuslineWindow & { projectedPct: number | null }) | null;
  cacheLapseUsd: number | null; // extra cost of rewriting the cache instead of reading it
  alert: { kind: string; title: string } | null;
  lastEventAt: string | null;
};

const WEEK_MS = 7 * 86_400_000;

function obj(v: unknown): Record<string, unknown> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

// resets_at / expires_at are Unix seconds; ISO strings are taken too.
function when(v: unknown): string | null {
  const t = typeof v === 'number' ? v * 1000 : typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

function window(v: unknown): StatuslineWindow | null {
  const o = obj(v);
  const pct = num(o?.used_percentage);
  return o && pct !== null ? { pct, resetsAt: when(o.resets_at) } : null;
}

/** Reads Claude Code's statusline JSON. Anything malformed comes back null. */
export function parseStatuslineInput(json: unknown): StatuslineInput {
  const o = obj(json) ?? {};
  const rl = obj(o.rate_limits);
  const session = window(rl?.five_hour);
  const weekly = window(rl?.seven_day);
  const pc = obj(o.prompt_cache);
  const ttl = pc?.ttl === '5m' || pc?.ttl === '1h' ? pc.ttl : null;
  return {
    sessionId: str(o.session_id),
    cwd: str(o.cwd) ?? str(obj(o.workspace)?.current_dir),
    model: str(obj(o.model)?.id),
    costUsd: num(obj(o.cost)?.total_cost_usd),
    rateLimits: session || weekly ? { session, weekly } : null,
    cache: pc
      ? {
          warm: pc.warm === true,
          observed: pc.caching_observed === true || pc.warm === true,
          ttl,
          expiresAt: when(pc.expires_at),
          recacheTokens: num(pc.recache_tokens_if_cold),
        }
      : null,
  };
}

/**
 * The part of the statusline input the daemon needs, in Claude Code's own
 * shape so the daemon reads it with the same parser. Leaves out the
 * transcript path, the session title and everything else.
 */
export function daemonBody(json: unknown): Record<string, unknown> {
  const o = obj(json) ?? {};
  const pc = obj(o.prompt_cache);
  return {
    session_id: o.session_id,
    cwd: o.cwd ?? obj(o.workspace)?.current_dir,
    model: { id: obj(o.model)?.id },
    rate_limits: o.rate_limits,
    prompt_cache: pc
      ? { warm: pc.warm, caching_observed: pc.caching_observed, ttl: pc.ttl, expires_at: pc.expires_at, recache_tokens_if_cold: pc.recache_tokens_if_cold }
      : undefined,
  };
}

// ── Formatting ───────────────────────────────────────────────────────────

export type FormatOptions = {
  now: number;
  columns: number; // Claude Code sets $COLUMNS for each run
  color: boolean;
  /** status.json (lib/status-file.ts), when there is one. */
  status?: TrailStatus | null;
};

type Tone = 'plain' | 'warn' | 'bad';

type Segment = {
  variants: string[]; // longest first
  drop: number;       // dropped (after shortening) in descending order; 0 never drops
  tone: Tone;
};

/** "~$3.20": the tilde marks every figure as an estimate. */
export function usd(n: number): string {
  if (n >= 100) return `~$${Math.round(n).toLocaleString('en-US')}`;
  return `~$${n.toFixed(2)}`;
}

/** Where an even pace through the week would be now, 0–100: the share of the
 *  window gone, as the steady-pace tick on Limits. Null without a reset time. */
export function paceAt(week: StatuslineWindow, now: number): number | null {
  const reset = week.resetsAt ? Date.parse(week.resetsAt) : NaN;
  if (!Number.isFinite(reset)) return null;
  return Math.min(1, Math.max(0, (now - (reset - WEEK_MS)) / WEEK_MS)) * 100;
}

/** Points ahead of (positive) or under (negative) an even pace through the week. */
export function paceDelta(week: StatuslineWindow, now: number): number | null {
  const at = paceAt(week, now);
  return at === null ? null : week.pct - at;
}

function pct(n: number): string {
  return `${Math.round(n)}%`;
}

/** A cache's time left: a clock in its last five minutes ("3:12", as Running
 *  now counts it), whole minutes before that ("22m"). */
export function cacheLeft(ms: number): string {
  return ms < CLOCK_UNDER_MS ? clockLeft(ms) : `${Math.ceil(ms / 60_000)}m`;
}

const CLOCK_UNDER_MS = 5 * 60_000;

/** Cut to at most `max` terminal columns, ending in an ellipsis when cut. It
 *  cuts between characters as a person sees them, never inside an emoji
 *  sequence or before a combining accent. */
export function clip(s: string, max: number): string {
  if (columnsOf(s) <= max) return s;
  let out = '';
  let used = 0;
  for (const { segment } of graphemes.segment(s)) {
    const w = graphemeColumns(segment);
    if (used + w > max - 1) break;
    out += segment;
    used += w;
  }
  return out + '…';
}

/** Terminal columns a plain string takes. A branch or feature name can be in
 *  Chinese, Japanese or Korean, or carry an emoji, each of which a terminal
 *  draws two columns wide; a line that counted them as one would wrap. */
export function columnsOf(s: string): number {
  const plain = s.replace(/\x1b\[[0-9;]*m/g, '');
  let n = 0;
  for (const { segment } of graphemes.segment(plain)) n += graphemeColumns(segment);
  return n;
}

const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' });

/** Columns one grapheme takes. Overcounting a doubtful one is safe: the line
 *  is a little short. Undercounting wraps it. */
function graphemeColumns(g: string): number {
  // The warning sign: some terminals draw it two wide.
  if (g === '⚠') return 2;
  // An emoji drawn as one (a flag's two letters included), or text drawn as emoji.
  if (/\p{Emoji_Presentation}/u.test(g) || (/\p{Extended_Pictographic}/u.test(g) && g.includes('️'))) return 2;
  const cp = g.codePointAt(0) ?? 0;
  if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0) || /^[\p{Mn}\p{Me}\p{Cf}]+$/u.test(g)) return 0;
  return WIDE.some(([lo, hi]) => cp >= lo && cp <= hi) ? 2 : 1;
}

/** East Asian Wide and Fullwidth blocks (Unicode's EastAsianWidth.txt, by block). */
const WIDE: readonly (readonly [number, number])[] = [
  [0x1100, 0x115f], // Hangul Jamo initials
  [0x2e80, 0x303e], // CJK radicals, Kangxi, CJK symbols and punctuation
  [0x3041, 0x33ff], // Hiragana, Katakana, Bopomofo, Hangul compatibility, CJK compatibility
  [0x3400, 0x4dbf], // CJK extension A
  [0x4e00, 0x9fff], // CJK unified ideographs
  [0xa000, 0xa4cf], // Yi
  [0xa960, 0xa97f], // Hangul Jamo extended A
  [0xac00, 0xd7a3], // Hangul syllables
  [0xf900, 0xfaff], // CJK compatibility ideographs
  [0xfe10, 0xfe19], // vertical forms
  [0xfe30, 0xfe6f], // CJK compatibility forms, small forms
  [0xff00, 0xff60], // fullwidth forms
  [0xffe0, 0xffe6], // fullwidth signs
  [0x20000, 0x3fffd], // CJK extensions B onward
];

function segments(input: StatuslineInput, data: StatuslineData | null, now: number, status: TrailStatus | null): Segment[] {
  const out: Segment[] = [];
  // Trail health, only where it touches the figures on this line: a stalled
  // capture makes them stale, and a model with no rate prices the session by
  // another's. The rest is for the menu bar and doctor. A stale file says
  // nothing: it describes a daemon that may be gone.
  const issues = status && !isStale(status, now) ? status.issues : [];

  if (issues.some((i) => i.id === 'capture-stalled')) {
    out.push({ variants: ['capture stalled'], drop: 0, tone: 'bad' });
  }

  if (data?.alert) {
    const t = data.alert.title;
    out.push({ variants: [`⚠ ${clip(t, 48)}`, `⚠ ${clip(t, 18)}`], drop: 0, tone: 'warn' });
  }

  if (data?.feature) out.push({ variants: [clip(data.feature.name, 28), clip(data.feature.name, 14)], drop: 6, tone: 'plain' });

  const sessionUsd = data?.session?.usd ?? input.costUsd;
  if (sessionUsd !== null && sessionUsd !== undefined) {
    const agents = data?.session && data.session.agentUsd >= 0.01 ? ` (agents ${usd(data.session.agentUsd)})` : '';
    const bare = `session ${usd(sessionUsd)}`;
    out.push({ variants: agents ? [bare + agents, bare] : [bare], drop: 2, tone: 'plain' });
  }

  // Only the daemon's figure is priced by Tokentrail's rates.
  if (data?.session && input.model) {
    const model = canonicalModelId(input.model);
    const borrowed = issues.find((i) => i.id === 'unpriced-models')?.models?.find((m) => m.model === model);
    if (borrowed) out.push({ variants: [`priced as ${borrowed.pricedAs}`], drop: 7, tone: 'warn' });
  }

  if (data?.todayUsd !== null && data?.todayUsd !== undefined) {
    out.push({ variants: [`today ${usd(data.todayUsd)}`], drop: 3, tone: 'plain' });
  }

  const five = data?.fiveHour ?? input.rateLimits?.session ?? null;
  const week = data?.week ?? input.rateLimits?.weekly ?? null;
  if (five || week) {
    const fiveText = five ? `5h ${pct(five.pct)}` : null;
    let full: string | null = null;
    let short: string | null = null;
    let tone: Tone = 'plain';
    if (week) {
      // Two numbers read faster than their difference: used, and where an
      // even pace would be now. Narrow lines keep the used figure alone.
      const at = paceAt(week, now);
      const d = paceDelta(week, now);
      short = `wk ${pct(week.pct)}`;
      full = short + (at === null ? '' : ` · pace ${pct(at)}`);
      const projected = data?.week?.projectedPct ?? null;
      if (week.pct >= 95) tone = 'bad';
      else if ((projected !== null && projected >= 100) || (d !== null && d >= 10)) tone = 'warn';
    }
    if (five && five.pct >= 95) tone = 'bad';
    const join = (...parts: Array<string | null>) => parts.filter(Boolean).join(' · ');
    const variants = [join(fiveText, full), join(fiveText, short), join(short) || join(fiveText)];
    out.push({ variants: [...new Set(variants.filter(Boolean))], drop: 1, tone });
  }

  const c = input.cache;
  if (c && c.observed) {
    const left = c.expiresAt ? Date.parse(c.expiresAt) - now : NaN;
    const warm = c.warm && Number.isFinite(left) && left > 0;
    const base = warm ? `cache ${cacheLeft(left)}` : 'cache lapsed';
    const lapse = data?.cacheLapseUsd;
    const v = lapse !== null && lapse !== undefined && lapse >= 0.01 ? [`${base} (rebuild ${usd(lapse)})`, base] : [base];
    out.push({ variants: v, drop: 4, tone: 'plain' });
  }

  return out;
}

const SGR: Record<Tone, string> = { plain: '', warn: '\x1b[33m', bad: '\x1b[31m' };

/**
 * One line, at most `columns - 6` wide (Claude Code asks for four spare
 * columns, plus any padding). Narrow terminals get shorter forms first, then
 * lose segments: a borrowed rate, the feature name, the cache, today, the
 * session; the limits, any alert and a stalled capture stay. "—" when there
 * is nothing to show.
 */
export function formatStatusline(input: StatuslineInput, data: StatuslineData | null, o: FormatOptions): string {
  const segs = segments(input, data, o.now, o.status ?? null).map((seg) => ({ seg, pick: 0, live: true }));
  if (segs.length === 0) return '—';
  const budget = Math.max(20, (Number.isFinite(o.columns) && o.columns > 0 ? o.columns : 120) - 6);
  const sep = ' · ';
  const text = (s: { seg: Segment; pick: number }) => s.seg.variants[s.pick] ?? '';
  const width = () => {
    const shown = segs.filter((s) => s.live);
    return shown.reduce((n, s) => n + columnsOf(text(s)), 0) + sep.length * Math.max(0, shown.length - 1);
  };

  // Shorter forms everywhere before anything goes, then drop in order.
  const byDrop = [...segs].sort((a, b) => b.seg.drop - a.seg.drop);
  for (const s of byDrop) while (width() > budget && s.pick < s.seg.variants.length - 1) s.pick++;
  for (const s of byDrop) if (width() > budget && s.seg.drop > 0) s.live = false;

  const shown = segs.filter((s) => s.live);
  const parts = shown.map((s) => (o.color && s.seg.tone !== 'plain' ? `${SGR[s.seg.tone]}${text(s)}\x1b[0m` : text(s)));
  let line = parts.join(o.color ? `\x1b[2m${sep}\x1b[0m` : sep);
  if (columnsOf(line) > budget) line = clip(shown.map(text).join(sep), budget);
  return line || '—';
}
