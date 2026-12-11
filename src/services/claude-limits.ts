import { execFile } from 'node:child_process';
import { networkAllowed } from '../lib/network.js';
import { getDb } from '../db/db.js';
import { recordLimitReadings, recordWindowReadings } from './limit-readings.js';

// Claude subscription usage limits (the 5-hour and weekly windows), read the
// way Moshi and CodexBar do: Claude Code's own OAuth login from the macOS
// Keychain, sent to Anthropic's undocumented usage endpoint. Read-only by
// design: we never refresh the token. Users report Claude Code's refresh
// tokens behave as single-use (anthropics/claude-code#54443), so a refresh
// from here could strand Claude Code with a dead one and force a re-login.
// An expired token just leaves the last numbers stale until Claude Code
// renews it on its next run.

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const OAUTH_BETA = 'oauth-2025-04-20';
const KEYCHAIN_SERVICE = 'Claude Code-credentials';

const OK_INTERVAL_MS = 3 * 60_000;          // a fresh reading every 3 min at most
const RATE_LIMIT_BACKOFF_MS = 10 * 60_000;  // floor after a 429
const ERROR_RETRY_MS = 5 * 60_000;          // 5xx / unexpected shape
const NETWORK_RETRY_MS = 60_000;            // connect failures are usually our own blocked event loop
const TICK_MS = 30_000;                     // how often the daemon checks whether a refresh is due
const FIRST_WAIT_MS = 1500;                 // the menu bar's request timeout is 2 s
const LOGIN_RETRY_MS = 60_000;              // expired or rejected: re-read the Keychain soon
const NO_LOGIN_RETRY_MS = 10 * 60_000;      // no subscription login on this Mac
// While Claude Code's statusline keeps handing us the 5-hour and weekly
// windows, the endpoint is only needed for what the statusline lacks (model
// caps, credits, product shares), so it is asked far less often.
const FEED_FRESH_MS = 10 * 60_000;          // a statusline reading this recent counts as a live feed
const FED_INTERVAL_MS = 15 * 60_000;        // endpoint cadence while the feed is live
const FEED_RECORD_MS = 5 * 60_000;          // store an unchanged statusline reading at most this often

const NOTE_EXPIRED = "Claude Code's login has expired. It renews the next time Claude Code runs.";
const NOTE_REJECTED = 'Claude rejected the saved login. It renews the next time Claude Code runs.';
const NOTE_RATE_LIMITED = 'Usage checks are rate-limited. Retrying shortly.';
const NOTE_UNREACHABLE = "Couldn't reach Claude to check usage.";
const NOTE_BAD_SHAPE = "Claude's usage response changed shape.";

export type LimitWindow = {
  label: string;
  pct: number;              // 0–100
  resetsAt: string | null;  // ISO
  severity: string | null;  // Anthropic's own rating ("normal", …) when given
};

// Usage credits (formerly "extra usage"): the dollars a subscription spends
// past its limits, against a monthly spend limit. The only real money on a
// subscription; everything inside the limits is unmetered.
export type UsageCredits = {
  enabled: boolean;
  usedUsd: number;               // this calendar month's spend
  limitUsd: number | null;       // the monthly spend limit, when one is set
  pct: number | null;            // usedUsd as a share of limitUsd, 0–100
  currency: string;
  disabledReason: string | null; // Anthropic's code when off ("out_of_credits")
};

// Each product's share of this week's usage. Shares of one limit, not
// separate quotas.
export type ProductShare = {
  key: string;    // "claude_code", "chat", "cowork", "other"
  label: string;  // "Claude Code"
  pct: number;    // share of the week's usage so far, 0–100
};

export type ClaudeLimits = {
  plan: string | null;            // "Ultra"
  session: LimitWindow | null;    // the 5-hour window; Ultra accounts have none
  weekly: LimitWindow | null;
  models: LimitWindow[];          // per-model weekly caps ("Fable")
  credits: UsageCredits | null;   // null when the response doesn't carry them
  breakdown: ProductShare[] | null;
  fetchedAt: string | null;       // when these numbers were read; null if never
  stale: boolean;                 // the latest refresh failed; numbers are from fetchedAt
  note: string | null;            // why, when stale
};

export type ClaudeCredentials = { accessToken: string; expiresAt: number | null; plan: string | null };

type UsageWindows = Pick<ClaudeLimits, 'session' | 'weekly' | 'models' | 'credits' | 'breakdown'>;

// Anthropic renamed the plans on 2026-10-30: Max 20x became Ultra and Max 5x
// became plain Max. Credentials still say subscriptionType "max" with a
// rateLimitTier of "default_claude_max_20x" (checked 2026-12-09), so the
// name comes from the tier.
export function planLabel(subscriptionType: string | null | undefined, rateLimitTier: string | null | undefined): string | null {
  const sub = (subscriptionType ?? '').trim().toLowerCase();
  if (!sub) return null;
  if (sub === 'max') {
    const mult = Number(/(\d+)x/.exec(rateLimitTier ?? '')?.[1]);
    return mult >= 20 ? 'Ultra' : 'Max';
  }
  return sub[0]!.toUpperCase() + sub.slice(1);
}

export function parseCredentials(raw: string): ClaudeCredentials | null {
  try {
    const o = JSON.parse(raw)?.claudeAiOauth;
    if (!o || typeof o.accessToken !== 'string' || !o.accessToken) return null;
    return {
      accessToken: o.accessToken,
      expiresAt: typeof o.expiresAt === 'number' ? o.expiresAt : null,
      plan: planLabel(o.subscriptionType, o.rateLimitTier),
    };
  } catch { return null; }
}

function num(v: unknown): number | null {
  if (v == null) return null;
  const n = Number(v); return Number.isFinite(n) ? n : null;
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v ? v : null;
}

// Anthropic sends microseconds and an offset ("…:00.162905+00:00"); clients
// get plain millisecond ISO, which every date parser takes.
function iso(v: unknown): string | null {
  const t = typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

function legacyWindow(label: string, v: unknown): LimitWindow | null {
  if (typeof v !== 'object' || v === null) return null;
  const o = v as Record<string, unknown>;
  const pct = num(o.utilization_precise) ?? num(o.utilization);
  return pct === null ? null : { label, pct, resetsAt: iso(o.resets_at), severity: null };
}

// { amount_minor: 2000, exponent: 2 } → 20
function money(v: unknown): number | null {
  if (typeof v !== 'object' || v === null) return null;
  const o = v as Record<string, unknown>;
  const minor = num(o.amount_minor);
  const exp = num(o.exponent);
  return minor === null || exp === null ? null : minor / 10 ** exp;
}

// From `extra_usage`, whose amounts are in minor units (`decimal_places`),
// preferring the newer `spend` block's explicit amounts when it has them.
// Field names are reverse-engineered (CodexBar documents the same ones), so
// anything missing reads as "not reported" rather than zero.
export function parseCredits(json: unknown): UsageCredits | null {
  if (typeof json !== 'object' || json === null) return null;
  const o = json as Record<string, any>;
  const x = o.extra_usage;
  if (typeof x !== 'object' || x === null) return null;
  const scale = 10 ** (num(x.decimal_places) ?? 2);
  const minor = (v: unknown): number | null => { const n = num(v); return n === null ? null : n / scale; };
  const usedUsd = money(o.spend?.used) ?? minor(x.used_credits);
  if (usedUsd === null) return null;
  const limitUsd = money(o.spend?.limit) ?? minor(x.monthly_limit);
  const enabled = x.is_enabled === true;
  return {
    enabled,
    usedUsd,
    limitUsd: limitUsd !== null && limitUsd > 0 ? limitUsd : null,
    pct: limitUsd !== null && limitUsd > 0 ? (usedUsd / limitUsd) * 100 : null,
    currency: str(x.currency) ?? 'USD',
    disabledReason: enabled ? null : str(x.disabled_reason),
  };
}

export function parseBreakdown(json: unknown): ProductShare[] | null {
  if (typeof json !== 'object' || json === null) return null;
  const rows = (json as Record<string, any>).seven_day_breakdown?.rows;
  if (!Array.isArray(rows)) return null;
  const shares: ProductShare[] = [];
  for (const r of rows) {
    const key = str(r?.key);
    const pct = num(r?.percent);
    if (key && pct !== null) shares.push({ key, label: str(r.display_name) ?? key, pct });
  }
  return shares.length ? shares : null;
}

// Prefers the structured `limits` list; falls back to the older five_hour /
// seven_day / seven_day_<model> fields. Null when neither window is present.
// A missing 5-hour window is normal: Ultra accounts don't have one.
export function parseUsage(json: unknown): UsageWindows | null {
  if (typeof json !== 'object' || json === null) return null;
  const o = json as Record<string, any>;
  let session: LimitWindow | null = null;
  let weekly: LimitWindow | null = null;
  const models: LimitWindow[] = [];

  if (Array.isArray(o.limits)) {
    for (const l of o.limits) {
      if (typeof l !== 'object' || l === null) continue;
      const pct = num(l.percent_precise) ?? num(l.percent);
      if (pct === null) continue;
      const w = (label: string): LimitWindow => ({ label, pct, resetsAt: iso(l.resets_at), severity: str(l.severity) });
      if (l.kind === 'session') session = w('5-hour');
      else if (l.kind === 'weekly_all') weekly = w('Weekly');
      else if (l.kind === 'weekly_scoped') {
        const name = str(l.scope?.model?.display_name);
        if (name) models.push(w(name));
      }
    }
  }
  if (!session && !weekly) {
    session = legacyWindow('5-hour', o.five_hour);
    weekly = legacyWindow('Weekly', o.seven_day);
    for (const [key, label] of [['seven_day_opus', 'Opus'], ['seven_day_sonnet', 'Sonnet']] as const) {
      const m = legacyWindow(label, o[key]);
      if (m) models.push(m);
    }
  }
  if (!session && !weekly) return null;
  return { session, weekly, models, credits: parseCredits(o), breakdown: parseBreakdown(o) };
}

export async function readKeychainCredentials(): Promise<ClaudeCredentials | null> {
  if (process.platform !== 'darwin') return null;
  return new Promise((resolve) => {
    execFile('/usr/bin/security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-w'],
      { timeout: 5000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => resolve(err ? null : parseCredentials(stdout)));
  });
}

type FetchResult =
  | { ok: true; json: unknown }
  | { ok: false; status: number; retryAfterMs: number | null; error?: string };

async function fetchUsage(token: string, fetchImpl: typeof fetch): Promise<FetchResult> {
  try {
    const res = await fetchImpl(USAGE_URL, {
      headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': OAUTH_BETA, 'User-Agent': 'tokentrail' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      const secs = num(res.headers.get('retry-after'));
      return { ok: false, status: res.status, retryAfterMs: secs === null ? null : secs * 1000 };
    }
    return { ok: true, json: await res.json() };
  } catch (err) {
    const e = err as Error & { cause?: { code?: string } };
    return { ok: false, status: 0, retryAfterMs: null, error: e.cause?.code ?? e.name ?? 'error' };
  }
}

// A window whose reset has passed has started over; showing its old
// percentage (from a snapshot we couldn't refresh) would overstate it.
function resetIfPassed(w: LimitWindow | null, now: number): LimitWindow | null {
  if (!w?.resetsAt) return w;
  const t = Date.parse(w.resetsAt);
  return Number.isFinite(t) && t <= now ? { label: w.label, pct: 0, resetsAt: null, severity: null } : w;
}

export type LimitsDeps = {
  // May the monitor ask api.anthropic.com? Checked before every refresh,
  // ahead of the Keychain read. Absent means yes (tests).
  allowed?: () => boolean;
  readCredentials: () => Promise<ClaudeCredentials | null>;
  fetchImpl: typeof fetch;
  now: () => number;
  log: (msg: string) => void;
  // Called with each fresh reading (not stale ones). Must not throw.
  onReading?: (limits: ClaudeLimits) => void;
  // Called with statusline windows worth storing. Must not throw.
  onWindows?: (windows: ObservedWindows, fetchedAt: string) => void;
};

/** The two windows Claude Code passes its statusline (rate_limits.five_hour / seven_day). */
export type ObservedWindows = {
  session: { pct: number; resetsAt: string | null } | null;
  weekly: { pct: number; resetsAt: string | null } | null;
};

const SAME_WINDOW_MS = 2 * 60 * 60_000; // resets_at wobbles; a new window is days (or hours) later

/**
 * Whether a statusline window is news. Claude Code keeps passing a session's
 * last-seen rate_limits while that session sits idle, so a reading can be
 * hours old. Within one window usage only rises: a lower reading than the
 * one held is old, and so is one for a window that already reset.
 */
export function acceptObserved(
  held: LimitWindow | null,
  seen: { pct: number; resetsAt: string | null } | null,
  now: number,
): boolean {
  if (!seen || !Number.isFinite(seen.pct)) return false;
  const seenReset = seen.resetsAt ? Date.parse(seen.resetsAt) : NaN;
  if (Number.isFinite(seenReset) && seenReset <= now) return false;
  const heldReset = held?.resetsAt ? Date.parse(held.resetsAt) : NaN;
  if (!held || !Number.isFinite(heldReset) || !Number.isFinite(seenReset)) return true;
  if (seenReset > heldReset + SAME_WINDOW_MS) return true;   // a newer window
  if (seenReset < heldReset - SAME_WINDOW_MS) return false;  // an older one
  return seen.pct >= held.pct;
}

// Refreshes run on the daemon's own timer, never from a request. A request
// to /api/today also kicks ingest, whose synchronous stretches stall the
// event loop; a fetch started alongside it has its connect attempts time out
// (ETIMEDOUT), and a request-triggered refresh would collide every time.
export class ClaudeLimitsMonitor {
  private current: ClaudeLimits | null = null;
  private nextAttemptAt = 0;
  private inFlight: Promise<void> | null = null;
  private settledOnce = false;
  private rejectedToken: string | null = null;
  private lastLogged: string | null = null;
  private timer: NodeJS.Timeout | null = null;
  private lastOkAt = 0;
  private lastFedAt = 0;
  private lastRecorded: { key: string; at: number } | null = null;

  constructor(private readonly deps: LimitsDeps) {}

  private fedRecently(now: number): boolean {
    return now - this.lastFedAt < FEED_FRESH_MS;
  }

  /**
   * Takes the windows Claude Code handed its statusline. They are newer
   * than the last endpoint reading, so they replace its 5-hour and weekly
   * numbers; the model caps, credits and shares stay as last read.
   */
  observe(observed: ObservedWindows, at: number = this.deps.now()): void {
    const prev = this.current;
    if (prev?.fetchedAt && Date.parse(prev.fetchedAt) > at) return;
    const windows: ObservedWindows = {
      session: acceptObserved(prev?.session ?? null, observed.session, at) ? observed.session : null,
      weekly: acceptObserved(prev?.weekly ?? null, observed.weekly, at) ? observed.weekly : null,
    };
    if (!windows.session && !windows.weekly) return;
    const fetchedAt = new Date(at).toISOString();
    const win = (label: string, w: { pct: number; resetsAt: string | null } | null, old: LimitWindow | null): LimitWindow | null =>
      w ? { label: old?.label ?? label, pct: w.pct, resetsAt: w.resetsAt, severity: old?.severity ?? null } : old;
    this.current = {
      plan: prev?.plan ?? null,
      session: win('5-hour', windows.session, prev?.session ?? null),
      weekly: win('Weekly', windows.weekly, prev?.weekly ?? null),
      models: prev?.models ?? [],
      credits: prev?.credits ?? null,
      breakdown: prev?.breakdown ?? null,
      fetchedAt,
      stale: false,
      note: null,
    };
    this.lastFedAt = at;
    this.settledOnce = true;
    const key = JSON.stringify([windows.session, windows.weekly]);
    if (this.lastRecorded?.key === key && at - this.lastRecorded.at < FEED_RECORD_MS) return;
    this.lastRecorded = { key, at };
    try { this.deps.onWindows?.(windows, fetchedAt); } catch { /* the readings only feed the forecast */ }
  }

  /** Checks every TICK_MS whether a refresh is due. Daemon only. */
  start(): void {
    if (this.timer) return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
  }

  /** Refreshes if one is due; resolves when any refresh in flight is done. */
  tick(): Promise<void> {
    const now = this.deps.now();
    const due = now >= this.nextAttemptAt && (!this.fedRecently(now) || now - this.lastOkAt >= FED_INTERVAL_MS);
    if (!this.inFlight && due) {
      this.inFlight = this.refresh().finally(() => { this.inFlight = null; this.settledOnce = true; });
    }
    return this.inFlight ?? Promise.resolve();
  }

  // The latest reading. Before the very first refresh has finished it waits
  // briefly, so the menu bar usually has numbers on its first poll, but never
  // long enough to push /api/today past the app's request timeout.
  async snapshot(): Promise<ClaudeLimits | null> {
    if (!this.settledOnce) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([this.tick(), new Promise((r) => { timer = setTimeout(r, FIRST_WAIT_MS); })]);
      clearTimeout(timer);
    }
    const s = this.current;
    if (!s) return null;
    const now = this.deps.now();
    const weekly = resetIfPassed(s.weekly, now);
    return { ...s, session: resetIfPassed(s.session, now), weekly,
      models: s.models.map((m) => resetIfPassed(m, now)!),
      // The shares describe the week that just ended once it resets.
      breakdown: weekly !== s.weekly ? null : s.breakdown };
  }

  private async refresh(): Promise<void> {
    const now = this.deps.now();
    if (this.deps.allowed && !this.deps.allowed()) {
      // Turned off, or offline: no Keychain read, no request. The
      // statusline's feed comes from Claude Code itself, so its numbers stay.
      if (!this.fedRecently(now)) this.current = null;
      this.nextAttemptAt = now + TICK_MS;
      return;
    }
    let creds: ClaudeCredentials | null = null;
    try { creds = await this.deps.readCredentials(); } catch { creds = null; }
    if (!creds) {
      // No login to ask with, but a live statusline feed still has numbers.
      if (!this.fedRecently(now)) this.current = null;
      this.nextAttemptAt = now + NO_LOGIN_RETRY_MS;
      return;
    }
    if (creds.expiresAt !== null && creds.expiresAt <= now) return this.fail(creds, NOTE_EXPIRED, now + LOGIN_RETRY_MS);
    if (creds.accessToken === this.rejectedToken) return this.fail(creds, NOTE_REJECTED, now + LOGIN_RETRY_MS);

    const res = await fetchUsage(creds.accessToken, this.deps.fetchImpl);
    if (res.ok) {
      const usage = parseUsage(res.json);
      if (!usage) return this.fail(creds, NOTE_BAD_SHAPE, now + ERROR_RETRY_MS);
      this.current = { plan: creds.plan, ...usage, fetchedAt: new Date(now).toISOString(), stale: false, note: null };
      this.nextAttemptAt = now + OK_INTERVAL_MS;
      this.lastOkAt = now;
      this.lastLogged = null;
      try { this.deps.onReading?.(this.current); } catch { /* the readings only feed the forecast */ }
      return;
    }
    if (res.status === 401 || res.status === 403) {
      this.rejectedToken = creds.accessToken;
      return this.fail(creds, NOTE_REJECTED, now + LOGIN_RETRY_MS);
    }
    if (res.status === 429) {
      return this.fail(creds, NOTE_RATE_LIMITED, now + Math.max(RATE_LIMIT_BACKOFF_MS, res.retryAfterMs ?? 0));
    }
    if (res.status === 0) return this.fail(creds, NOTE_UNREACHABLE, now + NETWORK_RETRY_MS, res.error);
    this.fail(creds, NOTE_UNREACHABLE, now + ERROR_RETRY_MS, `HTTP ${res.status}`);
  }

  // Keep the last good numbers, flag them stale, and log once per new reason.
  private fail(creds: ClaudeCredentials, note: string, nextAttemptAt: number, detail?: string): void {
    const prev = this.current;
    // A live statusline feed keeps the 5-hour and weekly numbers current.
    const fed = this.fedRecently(this.deps.now());
    this.current = {
      plan: creds.plan,
      session: prev?.session ?? null,
      weekly: prev?.weekly ?? null,
      models: prev?.models ?? [],
      credits: prev?.credits ?? null,
      breakdown: prev?.breakdown ?? null,
      fetchedAt: prev?.fetchedAt ?? null,
      stale: !fed,
      note: fed ? null : note,
    };
    this.nextAttemptAt = nextAttemptAt;
    const line = `Claude limits: ${note}${detail ? ` (${detail})` : ''}`;
    if (line !== this.lastLogged) { this.deps.log(line); this.lastLogged = line; }
  }
}

let monitor: ClaudeLimitsMonitor | null = null;

export function claudeLimitsMonitor(): ClaudeLimitsMonitor {
  monitor ??= new ClaudeLimitsMonitor({
    allowed: () => networkAllowed('claude-limits'),
    readCredentials: readKeychainCredentials,
    fetchImpl: fetch,
    now: Date.now,
    log: (msg) => console.warn(msg),
    onReading: (l) => recordLimitReadings(getDb(), l),
    onWindows: (w, at) => recordWindowReadings(getDb(), w, at),
  });
  return monitor;
}
