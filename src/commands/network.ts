import { currentUid, dashboardBaseUrl } from '../lib/daemon-identity.js';
import { envelope } from '../lib/output-format.js';
import { recordLimitsChoice } from '../lib/setup-steps.js';
import { settingsDir } from '../lib/settings.js';
import {
  SURFACES,
  SWITCHES,
  readNetworkInputs,
  renderNetworkReport,
  setSwitch,
  surfaceState,
  offlineReason,
  type DaemonNetworkView,
  type SwitchName,
} from '../lib/network.js';

// `tokentrail doctor --network` and `tokentrail network <switch> on|off`.

const DAEMON_TIMEOUT_MS = 2000;

/**
 * The daemon's own view, or 'unreachable'. Only trusts an answer from this
 * account's daemon: another account's (or another program on the port)
 * would describe the wrong environment.
 */
export async function fetchDaemonNetworkView(
  deps: { fetchImpl?: typeof fetch; baseUrl?: string; uid?: number | null } = {}
): Promise<DaemonNetworkView | 'unreachable'> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const abort = new AbortController();
  // A ref'd timer: AbortSignal.timeout's is unref'd and may never fire.
  const timer = setTimeout(() => abort.abort(), DAEMON_TIMEOUT_MS);
  try {
    const r = await fetchImpl(`${deps.baseUrl ?? dashboardBaseUrl()}/api/network`, { signal: abort.signal });
    if (!r.ok) return 'unreachable';
    const body = (await r.json()) as { app?: unknown; uid?: unknown } & Partial<DaemonNetworkView>;
    const uid = deps.uid === undefined ? currentUid() : deps.uid;
    if (body.app !== 'tokentrail' || body.uid !== uid || !Array.isArray(body.surfaces)) return 'unreachable';
    return { offline: typeof body.offline === 'string' ? body.offline : null, surfaces: body.surfaces };
  } catch {
    return 'unreachable';
  } finally {
    clearTimeout(timer);
  }
}

export function networkJson(daemon: DaemonNetworkView | 'unreachable') {
  const i = readNetworkInputs();
  return {
    telemetry: false,
    offline: offlineReason(i),
    daemon: daemon === 'unreachable' ? null : { offline: daemon.offline },
    hosts: SURFACES.map((s) => {
      const now = surfaceState(s.id, i);
      const d = daemon === 'unreachable' ? null : daemon.surfaces.find((x) => x.id === s.id) ?? null;
      return {
        id: s.id, host: s.host, purpose: s.purpose, when: s.when, default: s.byDefault, offSwitch: s.offSwitch,
        now: { on: now.on, why: now.why },
        daemon: d ? { on: d.on, why: d.why } : null,
      };
    }),
  };
}

export async function runDoctorNetwork(opts: { json?: boolean } = {}): Promise<void> {
  const daemon = await fetchDaemonNetworkView();
  if (opts.json) {
    console.log(JSON.stringify(envelope('network', networkJson(daemon)), null, 2));
    return;
  }
  process.stdout.write(renderNetworkReport(readNetworkInputs(), daemon));
}

const STATES: Record<string, boolean> = { on: true, off: false };

/** `tokentrail network [<switch> <on|off>]`. Returns the exit code. */
export async function runNetwork(name?: string, state?: string): Promise<number> {
  if (!name) {
    await runDoctorNetwork();
    return 0;
  }
  const on = state === undefined ? undefined : STATES[state.toLowerCase()];
  if (on === undefined) {
    console.error(`Usage: tokentrail network <${Object.keys(SWITCHES).join('|')}> <on|off>`);
    return 1;
  }
  try {
    setSwitch(name as SwitchName, on);
    // A deliberate choice: set-up won't turn plan limits off behind it.
    if (name === 'claude-limits') recordLimitsChoice(settingsDir(), on);
  } catch (e) {
    console.error((e as Error).message);
    return 1;
  }
  const sw = SWITCHES[name as SwitchName];
  console.log(`${name}: ${on ? 'on' : 'off'}. ${sw.describe}`);
  console.log('Saved to settings.json. Tokentrail reads it before every call, so nothing needs a restart.');
  const offline = offlineReason(readNetworkInputs());
  if (name !== 'offline' && on && offline) console.log(`Nothing is contacted while Tokentrail is ${offline}.`);
  return 0;
}
