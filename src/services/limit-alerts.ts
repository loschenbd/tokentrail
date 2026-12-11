import type DatabaseType from 'better-sqlite3';
import type { LimitWindow } from './claude-limits.js';
import type { LimitsWithForecast } from './limit-forecast.js';
import { readingsSince, type LimitReading } from './limit-readings.js';
import type { LimitAlertSettings } from '../lib/settings.js';

// Only the limit switches; `alerts.findings` belongs to services/finding-alerts.
export type AlertSettings = LimitAlertSettings;

// Alerts about the Claude subscription windows, worked out by the daemon so
// the menu bar, the CLI and the statusline say the same thing. Each alert
// is a condition that holds right now, with an id that names the window
// instance it belongs to: a client notifies once per id, so each alert
// fires at most once per window and comes back on its own after the reset.
//
// Kinds (settings.json `alerts`):
//   run_out            a window reaches 100% before it resets, at the current
//                      pace (on by default)
//   use_it_or_lose_it  the week resets within a day with half or more left
//   reset              a window you nearly used up has started over
//
// Paces are straight lines, so every message says "at this pace".

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const SESSION_MS = 5 * HOUR;
const WEEK_MS = 7 * DAY;

const SESSION_MIN_ELAPSED = 30 * MIN;  // a 5-hour pace from less than this is noise
const SESSION_MIN_PCT = 10;
const MODEL_MIN_ELAPSED = 6 * HOUR;
const MODEL_MIN_PCT = 5;
const SESSION_MARGIN = 10 * MIN;       // running out this close to the reset isn't worth a ping
const WEEK_MARGIN = HOUR;
const USE_IT_WITHIN = DAY;
const USE_IT_MAX_PCT = 50;
const RESET_PEAK_PCT = 95;
const RESET_RECENT = { session: HOUR, weekly: 6 * HOUR } as const;

export type LimitAlertKind = 'run_out' | 'use_it_or_lose_it' | 'reset';

export type LimitAlert = {
  id: string;           // "<kind>:<window>:<window's reset, to the hour>"
  kind: LimitAlertKind;
  window: string;       // 'session' | 'weekly' | 'model:<name>'
  title: string;
  body: string;
  at: string | null;    // run_out: when it reaches 100%; reset: when it reset
};


// resets_at wobbles by seconds (and the per-model caps by a few minutes)
// between readings; the hour names the window instance.
function windowKey(resetsAt: string): string {
  return new Date(Math.round(Date.parse(resetsAt) / HOUR) * HOUR).toISOString();
}

function weekday(iso: string): string {
  return new Date(iso).toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit' });
}

function clock(iso: string): string {
  return new Date(iso).toLocaleString('en-US', { hour: 'numeric', minute: '2-digit' });
}

function span(ms: number): string {
  const m = Math.max(0, Math.round(ms / MIN));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** When a window started at `pct` reaches 100% at its average pace so far; null if it doesn't before the reset. */
export function averagePaceRunOut(
  w: Pick<LimitWindow, 'pct' | 'resetsAt'>,
  lengthMs: number,
  now: number,
): string | null {
  if (!w.resetsAt) return null;
  const reset = Date.parse(w.resetsAt);
  if (!Number.isFinite(reset) || reset <= now) return null;
  if (w.pct >= 100) return new Date(now).toISOString();
  const elapsed = now - (reset - lengthMs);
  if (elapsed <= 0 || w.pct <= 0) return null;
  const at = now + ((100 - w.pct) / w.pct) * elapsed;
  return at < reset ? new Date(at).toISOString() : null;
}

function runOutAlert(window: string, name: string, w: LimitWindow, at: string, margin: number, pace: string): LimitAlert | null {
  const reset = Date.parse(w.resetsAt!);
  const t = Date.parse(at);
  if (w.pct < 100 && t > reset - margin) return null;
  const used = w.pct >= 100;
  return {
    id: `run_out:${window}:${windowKey(w.resetsAt!)}`,
    kind: 'run_out',
    window,
    title: used ? `${name} limit reached` : `${name} limit: runs out ${window === 'session' ? clock(at) : weekday(at)}`,
    body: used
      ? `It resets ${window === 'session' ? `in ${span(reset - t)}` : weekday(w.resetsAt!)}.`
      : `At ${pace}, it reaches 100% about ${span(reset - t)} before the reset.`,
    at,
  };
}

export type AlertInput = {
  limits: LimitsWithForecast;
  now: number;
  settings: AlertSettings;
  // Readings for the reset rule, oldest first (any window; filtered here).
  sessionReadings?: LimitReading[];
  weeklyReadings?: LimitReading[];
};

export function limitAlerts(input: AlertInput): LimitAlert[] {
  const { limits: l, now, settings } = input;
  // Stale numbers can't say what's happening now.
  if (l.stale) return [];
  const out: LimitAlert[] = [];

  if (settings.runOut) {
    const w = l.weekly;
    const f = l.forecast;
    if (w?.resetsAt && f) {
      const recent = f.recent?.runsOutAt ?? null;
      const week = f.week?.runsOutAt ?? null;
      const at = recent ?? week;
      const a = at && runOutAlert('weekly', 'Weekly', w, at, WEEK_MARGIN, recent ? "the last day's pace" : "this week's pace");
      if (a) out.push(a);
    }
    const s = l.session;
    if (s?.resetsAt) {
      const elapsed = now - (Date.parse(s.resetsAt) - SESSION_MS);
      if (s.pct >= 100 || (elapsed >= SESSION_MIN_ELAPSED && s.pct >= SESSION_MIN_PCT)) {
        const at = averagePaceRunOut(s, SESSION_MS, now);
        const a = at && runOutAlert('session', '5-hour', s, at, SESSION_MARGIN, "this window's pace");
        if (a) out.push(a);
      }
    }
    for (const m of l.models) {
      if (!m.resetsAt) continue;
      const elapsed = now - (Date.parse(m.resetsAt) - WEEK_MS);
      if (m.pct < 100 && (elapsed < MODEL_MIN_ELAPSED || m.pct < MODEL_MIN_PCT)) continue;
      const at = averagePaceRunOut(m, WEEK_MS, now);
      const a = at && runOutAlert(`model:${m.label}`, `${m.label} weekly`, m, at, WEEK_MARGIN, "this week's pace");
      if (a) out.push(a);
    }
  }

  if (settings.useItOrLoseIt) {
    const w = l.weekly;
    if (w?.resetsAt) {
      const left = Date.parse(w.resetsAt) - now;
      if (left > 0 && left <= USE_IT_WITHIN && w.pct < USE_IT_MAX_PCT) {
        out.push({
          id: `use_it_or_lose_it:weekly:${windowKey(w.resetsAt)}`,
          kind: 'use_it_or_lose_it',
          window: 'weekly',
          title: `Weekly limit: ${Math.round(100 - w.pct)}% left, resets ${weekday(w.resetsAt)}`,
          body: "What's left of the week doesn't carry over.",
          at: null,
        });
      }
    }
  }

  if (settings.reset) {
    for (const [window, name, readings] of [
      ['session', '5-hour', input.sessionReadings ?? []],
      ['weekly', 'Weekly', input.weeklyReadings ?? []],
    ] as const) {
      const r = lastReset(readings, now);
      if (!r || now - Date.parse(r.resetsAt) > RESET_RECENT[window] || r.peak < RESET_PEAK_PCT) continue;
      out.push({
        id: `reset:${window}:${windowKey(r.resetsAt)}`,
        kind: 'reset',
        window,
        title: `${name} limit has reset`,
        body: `The last window peaked at ${Math.round(r.peak)}%.`,
        at: r.resetsAt,
      });
    }
  }

  return out;
}

// The most recent window in `readings` whose reset has passed, with the
// highest reading it reached.
function lastReset(readings: LimitReading[], now: number): { resetsAt: string; peak: number } | null {
  const byWindow = new Map<string, { resetsAt: string; peak: number }>();
  for (const r of readings) {
    if (!r.resetsAt) continue;
    const t = Date.parse(r.resetsAt);
    if (!Number.isFinite(t) || t > now) continue;
    const key = windowKey(r.resetsAt);
    const w = byWindow.get(key);
    if (w) w.peak = Math.max(w.peak, r.pct);
    else byWindow.set(key, { resetsAt: r.resetsAt, peak: r.pct });
  }
  let best: { resetsAt: string; peak: number } | null = null;
  for (const w of byWindow.values()) {
    if (!best || Date.parse(w.resetsAt) > Date.parse(best.resetsAt)) best = w;
  }
  return best;
}

export type LimitsWithAlerts = LimitsWithForecast & { alerts: LimitAlert[] };

/** The limits with alerts from the stored readings. Never throws. */
export function withLimitAlerts(
  db: DatabaseType.Database,
  limits: LimitsWithForecast,
  now: number,
  settings: AlertSettings,
): LimitsWithAlerts {
  try {
    const since = new Date(now - 8 * DAY).toISOString();
    const alerts = limitAlerts({
      limits,
      now,
      settings,
      sessionReadings: settings.reset ? readingsSince(db, 'session', new Date(now - 6 * HOUR).toISOString()) : [],
      weeklyReadings: settings.reset ? readingsSince(db, 'weekly', since) : [],
    });
    return { ...limits, alerts };
  } catch {
    return { ...limits, alerts: [] };
  }
}
