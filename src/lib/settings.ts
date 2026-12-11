import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { homedir, platform } from 'node:os';
import { dirname, join } from 'node:path';

export type LLMBackend = 'openrouter' | 'ollama' | 'none' | 'auto';

// Which Claude limit alerts the daemon raises (services/limit-alerts). Only
// run-out is on by default: the others are useful to some and noise to most.
export type LimitAlertSettings = { runOut: boolean; useItOrLoseIt: boolean; reset: boolean };
// Plus findings (services/finding-alerts): the menu-bar app notifies when a
// finding it counts is new, grew more severe or came back, at most once an
// hour. On by default.
export type AlertSettings = LimitAlertSettings & { findings: boolean };
export const ALERT_KEYS = ['runOut', 'useItOrLoseIt', 'reset', 'findings'] as const satisfies ReadonlyArray<keyof AlertSettings>;

export type Settings = {
  llm: {
    backend: LLMBackend;
    openrouter: { apiKey: string | null; model: string };
    ollama: { baseUrl: string; model: string };
  };
  // Project name/repo/path substrings to hide from the dashboard and
  // menubar. Display-only: ingest, rollups, and detail-page deep links
  // are untouched, so removing an entry restores the project everywhere.
  hiddenProjects: string[];
  pricing: {
    // Let the dashboard daemon check Anthropic's pricing page once a day
    // and record new models and price changes (`tokentrail pricing
    // refresh`). Off means rates change only with a release or `pricing set`.
    autoRefresh: boolean;
  };
  alerts: AlertSettings;
  // Anomaly kinds (config/anomaly.ts) left out of the menu bar's count and
  // Today. The Worth a look page still lists them. `tokentrail anomaly mute
  // <kind>` and `unmute` edit this. Absent means none.
  mutedAnomalyKinds?: string[];
  // What Tokentrail may contact (lib/network.ts). `tokentrail network
  // <switch> on|off` edits these; every call site reads them live.
  network: {
    // Nothing leaves this Mac: every outbound call is skipped, and a fence
    // refuses any non-loopback connection. TOKENTRAIL_OFFLINE=1 and
    // --offline do the same for one process.
    offline: boolean;
    // The daemon reads your Claude plan's limits from api.anthropic.com.
    claudeLimits: boolean;
    // Cursor's account-wide spend from cursor.com, signed in with the token
    // in Cursor's local storage. Opt-in.
    cursorCloud: boolean;
  };
};

const DEFAULTS: Settings = {
  llm: {
    backend: 'auto',
    openrouter: { apiKey: null, model: 'anthropic/claude-haiku-4.5' },
    ollama: { baseUrl: 'http://localhost:11434/v1', model: 'qwen2.5:3b' },
  },
  hiddenProjects: [],
  pricing: { autoRefresh: true },
  alerts: { runOut: true, useItOrLoseIt: false, reset: false, findings: true },
  mutedAnomalyKinds: [],
  network: { offline: false, claudeLimits: true, cursorCloud: false },
};

let testDir: string | null = null;

/** Test hook — production code should never call this. */
export function _setSettingsDirForTest(dir: string | null): void {
  testDir = dir;
}

export function settingsDir(): string {
  if (testDir) return testDir;
  // `tokentrail demo` keeps its settings in the demo folder.
  const override = process.env.TOKENTRAIL_SETTINGS_DIR;
  if (override && override.trim()) return override;
  if (platform() === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'Tokentrail');
  }
  const xdg = process.env.XDG_CONFIG_HOME;
  return join(xdg && xdg.trim() ? xdg : join(homedir(), '.config'), 'tokentrail');
}

export function settingsPath(): string {
  return join(settingsDir(), 'settings.json');
}

export function readSettings(): Settings {
  const path = settingsPath();
  if (!existsSync(path)) return structuredClone(DEFAULTS);
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (e) {
    throw new Error(`settings.json unreadable at ${path}: ${(e as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error(`settings.json invalid JSON at ${path}: ${(e as Error).message}`);
  }
  return mergeWithDefaults(parsed);
}

export function writeSettings(next: Settings): void {
  const path = settingsPath();
  mkdirSync(dirname(path), { recursive: true });
  const tmp = path + '.tmp';
  writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8');
  if (process.platform !== 'win32') chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

function mergeWithDefaults(parsed: unknown): Settings {
  const merged = structuredClone(DEFAULTS);
  if (!parsed || typeof parsed !== 'object') return merged;
  const llm = (parsed as { llm?: unknown }).llm;
  if (llm && typeof llm === 'object') {
    const l = llm as Record<string, unknown>;
    if (typeof l['backend'] === 'string' && ['openrouter', 'ollama', 'none', 'auto'].includes(l['backend'])) {
      merged.llm.backend = l['backend'] as LLMBackend;
    }
    const or = l['openrouter'];
    if (or && typeof or === 'object') {
      const o = or as Record<string, unknown>;
      if (typeof o['apiKey'] === 'string') merged.llm.openrouter.apiKey = o['apiKey'];
      if (typeof o['model'] === 'string') merged.llm.openrouter.model = o['model'];
    }
    const olla = l['ollama'];
    if (olla && typeof olla === 'object') {
      const o = olla as Record<string, unknown>;
      if (typeof o['baseUrl'] === 'string') merged.llm.ollama.baseUrl = o['baseUrl'];
      if (typeof o['model'] === 'string') merged.llm.ollama.model = o['model'];
    }
  }
  const pricing = (parsed as { pricing?: unknown }).pricing;
  if (pricing && typeof pricing === 'object') {
    const auto = (pricing as Record<string, unknown>)['autoRefresh'];
    if (typeof auto === 'boolean') merged.pricing.autoRefresh = auto;
  }
  const alerts = (parsed as { alerts?: unknown }).alerts;
  if (alerts && typeof alerts === 'object') {
    const a = alerts as Record<string, unknown>;
    for (const k of ALERT_KEYS) {
      if (typeof a[k] === 'boolean') merged.alerts[k] = a[k] as boolean;
    }
  }
  const network = (parsed as { network?: unknown }).network;
  if (network && typeof network === 'object') {
    const n = network as Record<string, unknown>;
    for (const k of ['offline', 'claudeLimits', 'cursorCloud'] as const) {
      if (typeof n[k] === 'boolean') merged.network[k] = n[k] as boolean;
    }
  }
  const muted = (parsed as { mutedAnomalyKinds?: unknown }).mutedAnomalyKinds;
  if (Array.isArray(muted)) {
    merged.mutedAnomalyKinds = [...new Set(muted.filter((k): k is string => typeof k === 'string' && k.length > 0))];
  }
  const hidden = (parsed as { hiddenProjects?: unknown }).hiddenProjects;
  if (Array.isArray(hidden)) {
    merged.hiddenProjects = hidden.filter(
      (p): p is string => typeof p === 'string' && p.trim().length > 0
    );
  }
  return merged;
}
