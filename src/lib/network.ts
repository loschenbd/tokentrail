import net from 'node:net';
import { getConfig } from './config.js';
import { resolveLlmBackend } from './llm-backend.js';
import { readSettings, writeSettings, type Settings } from './settings.js';

// Every host Tokentrail can contact, and the switches that govern them.
// The README's network table, `tokentrail doctor --network` and the call
// sites all read this one list; a test keeps the README in step with it.
//
// Off means off: each call site asks networkAllowed() first and skips the
// call when it says no. In offline mode a fence also refuses any
// non-loopback connection the process opens, as a backstop.

export type SurfaceId = 'claude-limits' | 'rates' | 'github' | 'notion' | 'cursor-cloud' | 'openrouter';

export type Surface = {
  id: SurfaceId;
  host: string;
  /** What it's for, and what it sends. */
  purpose: string;
  when: string;
  byDefault: string;
  offSwitch: string;
};

export const SURFACES: readonly Surface[] = [
  {
    id: 'claude-limits',
    host: 'api.anthropic.com',
    purpose: "Your Claude plan's 5-hour and weekly limits. Sends Claude Code's saved login token, read from the Keychain and never refreshed.",
    when: 'The daemon, every 3 minutes (every 15 while the statusline reports the limits)',
    byDefault: 'On, when Claude Code is logged in on this Mac. When `tokentrail setup` installs the daemon, off until you say yes',
    offSwitch: '`tokentrail network claude-limits off`',
  },
  {
    id: 'rates',
    host: 'platform.claude.com',
    purpose: "Anthropic's public pricing page, for new models and price changes. Sends nothing about you.",
    when: 'The daemon and `run-all`, at most once a day; `tokentrail pricing refresh`',
    byDefault: 'On',
    offSwitch: '`tokentrail network rates off`',
  },
  {
    id: 'github',
    host: 'api.github.com',
    purpose: 'Pull requests for the branches in your ledger: titles, states, merge dates. Sends repo and branch names, with your token.',
    when: 'The daemon, hourly; `enrich`, `prs --backfill`, `run-all`',
    byDefault: 'Off until you set `GITHUB_TOKEN`',
    offSwitch: 'Unset `GITHUB_TOKEN`',
  },
  {
    id: 'notion',
    host: 'api.notion.com',
    purpose: "Writes each day's cost by feature to your Notion database.",
    when: '`tokentrail sync`; `run-all` without `--skip-sync`',
    byDefault: 'Off until you set `NOTION_TOKEN` and `NOTION_DATABASE_ID`',
    offSwitch: 'Unset `NOTION_TOKEN`',
  },
  {
    id: 'cursor-cloud',
    host: 'cursor.com',
    purpose: "Cursor's account-wide spend this billing cycle. Sends the session token Cursor keeps in its local storage.",
    when: '`tokentrail cursor`, `run-all`',
    byDefault: 'Off; `tokentrail network cursor-cloud on` turns it on',
    offSwitch: '`tokentrail network cursor-cloud off`',
  },
  {
    id: 'openrouter',
    host: 'openrouter.ai',
    purpose: 'Names and groups features. Sends session titles, commit subjects and hashes, and feature names.',
    when: "`rollup`, `cluster`, `infer-mainline`, `run-all`; the dashboard's infer-mainline button",
    byDefault: 'Off until you add an OpenRouter key',
    offSwitch: 'Remove the key, or set `TOKENTRAIL_LLM_BACKEND=none`',
  },
];

export type NetworkInputs = {
  env: NodeJS.ProcessEnv;
  /** Null when settings.json can't be read: then Tokentrail stays offline. */
  settings: Settings | null;
  /** The config file's cursorCloudSpend: false forces Cursor off, true opts in. */
  cursorCloudSpend: boolean | null;
};

export function readNetworkInputs(env: NodeJS.ProcessEnv = process.env): NetworkInputs {
  let settings: Settings | null;
  try {
    settings = readSettings();
  } catch {
    settings = null;
  }
  let cursorCloudSpend: boolean | null = null;
  try {
    cursorCloudSpend = getConfig().cursorCloudSpend;
  } catch {
    /* an unreadable config file leaves Cursor at its default, off */
  }
  return { env, settings, cursorCloudSpend };
}

const truthy = (v: string | undefined): boolean => !!v && v !== '0' && v.toLowerCase() !== 'false';

/** Why Tokentrail is offline, or null when it isn't. */
export function offlineReason(i: NetworkInputs): string | null {
  if (truthy(i.env.TOKENTRAIL_OFFLINE)) return 'offline for this command (--offline or TOKENTRAIL_OFFLINE)';
  if (!i.settings) return "offline: settings.json can't be read, so Tokentrail stays offline until it's fixed";
  if (i.settings.network.offline) return 'offline (`tokentrail network offline on`)';
  return null;
}

export type SurfaceState = { on: boolean; why: string };

export function surfaceState(
  id: SurfaceId,
  i: NetworkInputs,
  opts: { explicit?: boolean } = {}
): SurfaceState {
  const offline = offlineReason(i);
  if (offline) return { on: false, why: offline };
  const s = i.settings!;
  const env = i.env;
  switch (id) {
    case 'claude-limits':
      return s.network.claudeLimits
        ? { on: true, why: 'when Claude Code is logged in on this Mac' }
        : { on: false, why: 'turned off (`tokentrail network claude-limits on`)' };
    case 'rates':
      if (opts.explicit) return { on: true, why: 'asked for by name' };
      return s.pricing.autoRefresh
        ? { on: true, why: 'at most once a day' }
        : { on: false, why: 'turned off (`tokentrail network rates on`)' };
    case 'github':
      return env.GITHUB_TOKEN ? { on: true, why: 'GITHUB_TOKEN is set' } : { on: false, why: 'no GITHUB_TOKEN' };
    case 'notion':
      return env.NOTION_TOKEN && env.NOTION_DATABASE_ID
        ? { on: true, why: 'NOTION_TOKEN and NOTION_DATABASE_ID are set' }
        : { on: false, why: 'no NOTION_TOKEN and NOTION_DATABASE_ID' };
    case 'cursor-cloud':
      if (i.cursorCloudSpend === false) return { on: false, why: 'the config file sets cursorCloudSpend to false' };
      if (opts.explicit) return { on: true, why: 'asked for with --spend' };
      if (s.network.cursorCloud) return { on: true, why: 'turned on' };
      if (i.cursorCloudSpend === true) return { on: true, why: 'the config file sets cursorCloudSpend to true' };
      return { on: false, why: 'off until you turn it on (`tokentrail network cursor-cloud on`)' };
    case 'openrouter': {
      const key = env.OPENROUTER_API_KEY || s.llm.openrouter.apiKey;
      if (resolveLlmBackend(s, env) === 'openrouter' && key) return { on: true, why: 'an OpenRouter key is set' };
      return { on: false, why: key ? 'the LLM backend is not OpenRouter' : 'no OpenRouter key' };
    }
  }
}

/** May this process contact `id` now? Reads settings.json live, so a switch applies without a restart. */
export function networkAllowed(id: SurfaceId, opts: { explicit?: boolean } = {}): boolean {
  return surfaceState(id, readNetworkInputs(), opts).on;
}

/** The same answer with its reason, for a skip message. */
export function networkGate(id: SurfaceId, opts: { explicit?: boolean } = {}): SurfaceState {
  return surfaceState(id, readNetworkInputs(), opts);
}

// ── Switches (`tokentrail network <switch> on|off`) ─────────────────────

export const SWITCHES = {
  offline: {
    describe: 'Nothing leaves this Mac: every host below is skipped.',
    get: (s: Settings) => s.network.offline,
    set: (s: Settings, on: boolean) => { s.network.offline = on; },
  },
  'claude-limits': {
    describe: "Read your Claude plan's limits from api.anthropic.com.",
    get: (s: Settings) => s.network.claudeLimits,
    set: (s: Settings, on: boolean) => { s.network.claudeLimits = on; },
  },
  rates: {
    describe: "Check Anthropic's pricing page once a day for new models and prices.",
    get: (s: Settings) => s.pricing.autoRefresh,
    set: (s: Settings, on: boolean) => { s.pricing.autoRefresh = on; },
  },
  'cursor-cloud': {
    describe: "Read Cursor's account-wide spend from cursor.com, with Cursor's local session token.",
    get: (s: Settings) => s.network.cursorCloud,
    set: (s: Settings, on: boolean) => { s.network.cursorCloud = on; },
  },
} as const;

export type SwitchName = keyof typeof SWITCHES;
const SWITCH_NAMES = Object.keys(SWITCHES).join(', ');

const TOKEN_GOVERNED: Partial<Record<string, string>> = {
  github: 'GitHub is on only while GITHUB_TOKEN is set; unset it to turn GitHub off.',
  notion: 'Notion is on only while NOTION_TOKEN and NOTION_DATABASE_ID are set; unset them to turn Notion off.',
  openrouter: 'OpenRouter is on only while a key is set; remove it, or set TOKENTRAIL_LLM_BACKEND=none.',
};

export function setSwitch(name: SwitchName, on: boolean): void {
  if (!Object.hasOwn(SWITCHES, name)) {
    const hint = TOKEN_GOVERNED[name as string];
    throw new Error(hint ? `${name} has no switch. ${hint}` : `Unknown switch "${name}". Switches: ${SWITCH_NAMES}.`);
  }
  const s = readSettings();
  SWITCHES[name].set(s, on);
  writeSettings(s);
}

// ── Rendering ───────────────────────────────────────────────────────────

/** The README's table, byte for byte (between the network-table markers). */
export function renderNetworkTable(): string {
  const lines = [
    '| Host | What for, and what it sends | When | Default | Off switch |',
    '|---|---|---|---|---|',
    ...SURFACES.map((s) => `| ${s.host} | ${s.purpose} | ${s.when} | ${s.byDefault} | ${s.offSwitch} |`),
  ];
  return lines.join('\n') + '\n';
}

export type DaemonNetworkView = { offline: string | null; surfaces: Array<{ id: SurfaceId } & SurfaceState> };

/** What the daemon process itself would do: its own environment and settings. */
export function daemonNetworkView(i: NetworkInputs = readNetworkInputs()): DaemonNetworkView {
  return { offline: offlineReason(i), surfaces: SURFACES.map((s) => ({ id: s.id, ...surfaceState(s.id, i) })) };
}

/**
 * `tokentrail doctor --network`: the README's rows, each with what's on now
 * in this shell, and in the daemon when it answered (its environment can
 * differ: on a Homebrew install it reads its own .env).
 */
export function renderNetworkReport(i: NetworkInputs, daemon?: DaemonNetworkView | 'unreachable'): string {
  const offline = offlineReason(i);
  const out = [
    'Network',
    '  Tokentrail has no telemetry: no analytics, crash reports or update checks.',
    '  These are the only hosts it can contact.',
    offline
      ? `  Offline: on. Tokentrail is ${offline}.`
      : '  Offline: off. `tokentrail network offline on` turns every host below off;',
    ...(offline ? [] : ['  `tokentrail --offline <command>` does it for one command.']),
  ];
  if (daemon === 'unreachable') out.push("  The daemon didn't answer, so this shows this shell only.");
  for (const s of SURFACES) {
    const now = surfaceState(s.id, i);
    out.push(
      '',
      `  ${s.host}`,
      `    What for: ${s.purpose}`,
      `    When: ${s.when}`,
      `    Default: ${s.byDefault}`,
      `    Off switch: ${s.offSwitch}`,
      `    Now: ${now.on ? 'on' : 'off'} (${now.why})`
    );
    if (daemon && daemon !== 'unreachable') {
      const d = daemon.surfaces.find((x) => x.id === s.id);
      if (d) out.push(`    The daemon: ${d.on ? 'on' : 'off'} (${d.why})`);
    }
  }
  out.push(
    '',
    '  Ollama, if you pick it as the LLM backend, runs at the address you give it:',
    '  this Mac by default, which offline mode still allows.',
    ''
  );
  return out.join('\n');
}

// ── Loopback and the offline fence ──────────────────────────────────────

export function isLoopbackHost(host: string): boolean {
  let h = host.trim().toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  if (h === 'localhost' || h === '::1') return true;
  if (h.startsWith('::ffff:')) h = h.slice('::ffff:'.length);
  return net.isIPv4(h) && h.startsWith('127.');
}

/** A URL whose host is loopback; false for anything unparseable. */
export function isLoopbackUrl(url: string): boolean {
  try {
    return isLoopbackHost(new URL(url).hostname);
  } catch {
    return false;
  }
}

type Dest = { host: string; port: string; local: boolean };

// Socket#connect takes (options), (port[, host]), (path), or the array of
// normalized arguments net.connect / tls.connect pass it.
function destinationOf(args: unknown[]): Dest | null {
  let first = args[0];
  if (Array.isArray(first)) first = first[0];
  if (first && typeof first === 'object') {
    const o = first as { path?: unknown; host?: unknown; port?: unknown };
    if (typeof o.path === 'string' && o.path) return { host: o.path, port: '', local: true };
    const host = typeof o.host === 'string' && o.host ? o.host : 'localhost';
    return { host, port: String(o.port ?? ''), local: isLoopbackHost(host) };
  }
  if (typeof first === 'string' && !/^\d+$/.test(first)) return { host: first, port: '', local: true };
  if (typeof first === 'number' || typeof first === 'string') {
    const host = typeof args[1] === 'string' ? (args[1] as string) : 'localhost';
    return { host, port: String(first), local: isLoopbackHost(host) };
  }
  return null;
}

let fenceInstalled = false;
const refused = new Set<string>();

/**
 * While offline, refuse every connection this process opens to anything but
 * loopback or a local socket, before any DNS lookup. Checks the offline
 * state per connection, so it follows the settings live. Idempotent.
 */
export function installOfflineFence(): void {
  if (fenceInstalled) return;
  fenceInstalled = true;
  const original = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function fencedConnect(this: net.Socket, ...args: unknown[]) {
    const dest = destinationOf(args);
    if (dest && !dest.local) {
      const reason = offlineReason(readNetworkInputs());
      if (reason) {
        const where = dest.port ? `${dest.host}:${dest.port}` : dest.host;
        const err = Object.assign(
          new Error(`Tokentrail is offline, so it refused a connection to ${where}.`),
          { code: 'ETOKENTRAILOFFLINE' }
        );
        if (!refused.has(where)) {
          refused.add(where);
          console.error(`[offline] Refused a connection to ${where}. Something skipped its offline check.`);
        }
        process.nextTick(() => this.destroy(err));
        return this;
      }
    }
    return (original as (...a: unknown[]) => net.Socket).apply(this, args);
  } as typeof original;
}
