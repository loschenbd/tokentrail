import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { DAEMON_NODE_OPTIONS } from '../lib/daemon-node-options.js';
import { daemonPlistPath } from './init.js';
import { isLaunchdDaemon } from './self-update.js';

// The launchd daemon runs with DAEMON_NODE_OPTIONS, which `tokentrail init`
// writes into its plist. Plists written before that don't have them, and
// launchd reads a plist only when it loads the job (at login, or on
// `tokentrail init`), so an upgrade alone never brings them. At start, the
// daemon fixes both places:
//   - its plist gains NODE_OPTIONS, so every later load has it;
//   - if this process was started without it, it runs itself again in place
//     with it (process.execve keeps the pid, so launchd's job is untouched).
// A NODE_OPTIONS of someone's own, in the plist or the process, is left as it is.

const ENV_DICT = /(<key>EnvironmentVariables<\/key>\s*<dict>)([\s\S]*?)(\n?[ \t]*<\/dict>)/;

/** The plist with NODE_OPTIONS added, or null when it already sets NODE_OPTIONS or isn't a plist this reads. */
export function plistWithNodeOptions(xml: string): string | null {
  const entry = (indent: string) =>
    `${indent}<key>NODE_OPTIONS</key>\n${indent}<string>${DAEMON_NODE_OPTIONS}</string>`;
  const env = ENV_DICT.exec(xml);
  if (env) {
    if (/<key>NODE_OPTIONS<\/key>/.test(env[2]!)) return null;
    const at = env.index + env[1]!.length + env[2]!.length;
    return `${xml.slice(0, at)}\n${entry('    ')}${xml.slice(at)}`;
  }
  const close = xml.lastIndexOf('</dict>');
  if (close < 0 || !xml.includes('<plist')) return null;
  const line = xml.lastIndexOf('\n', close) + 1;
  const block = `  <key>EnvironmentVariables</key>\n  <dict>\n${entry('    ')}\n  </dict>\n`;
  return xml.slice(0, line) + block + xml.slice(line);
}

type Execve = (file: string, argv: string[], env: Record<string, string>) => void;
export type DaemonOptions = {
  plist: 'updated' | 'current' | 'kept' | 'missing' | 'failed';
  process: 'running-with' | 're-exec' | 'kept' | 'no-execve' | 'exec-failed';
};

/** Daemon-only, first thing at start. Null for anything that isn't the launchd daemon. */
export function ensureDaemonNodeOptions(o: {
  env?: NodeJS.ProcessEnv;
  plistPath?: string;
  /** null: this Node has no process.execve (before 22.15). */
  execve?: Execve | null;
  execPath?: string;
  argv?: string[];
  execArgv?: string[];
  log?: (line: string) => void;
} = {}): DaemonOptions | null {
  const env = o.env ?? process.env;
  if (!isLaunchdDaemon(env)) return null;
  const log = o.log ?? ((l: string) => console.log(l));
  const plistPath = o.plistPath ?? daemonPlistPath();
  const plist = refreshPlist(plistPath, log);

  const running = env.NODE_OPTIONS ?? '';
  if (running === DAEMON_NODE_OPTIONS) return { plist, process: 'running-with' };
  if (running !== '') return { plist, process: 'kept' };
  const execve = o.execve === undefined ? defaultExecve() : o.execve;
  if (!execve) {
    log(`[daemon] this Node can't restart in place, so the daemon runs with NODE_OPTIONS=${DAEMON_NODE_OPTIONS} from its next load (the next login, or \`tokentrail init\`).`);
    return { plist, process: 'no-execve' };
  }
  const execPath = o.execPath ?? process.execPath;
  const argv = o.argv ?? process.argv;
  const next: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) next[k] = v;
  next.NODE_OPTIONS = DAEMON_NODE_OPTIONS;
  log(`[daemon] started without NODE_OPTIONS=${DAEMON_NODE_OPTIONS}; running again in place with it.`);
  try {
    execve(execPath, [execPath, ...(o.execArgv ?? process.execArgv), ...argv.slice(1)], next);
  } catch (err) {
    // execve throws with an errno code and leaves this process as it was.
    // Carry on without the options rather than exit: KeepAlive would only
    // start the daemon into the same failure again.
    log(`[daemon] couldn't run again with NODE_OPTIONS (${err instanceof Error ? err.message : String(err)}); carrying on without it until the next load.`);
    return { plist, process: 'exec-failed' };
  }
  return { plist, process: 're-exec' };
}

function refreshPlist(plistPath: string, log: (line: string) => void): DaemonOptions['plist'] {
  let xml: string;
  try {
    xml = readFileSync(plistPath, 'utf8');
  } catch {
    return 'missing';
  }
  const updated = plistWithNodeOptions(xml);
  if (updated === null) {
    const value = /<key>NODE_OPTIONS<\/key>\s*<string>([^<]*)<\/string>/.exec(xml)?.[1];
    return value === DAEMON_NODE_OPTIONS ? 'current' : 'kept';
  }
  const tmp = `${plistPath}.tokentrail-${process.pid}`;
  try {
    writeFileSync(tmp, updated);
    renameSync(tmp, plistPath);
  } catch (err) {
    rmSync(tmp, { force: true });
    log(`[daemon] couldn't add NODE_OPTIONS to ${plistPath}: ${err instanceof Error ? err.message : String(err)}`);
    return 'failed';
  }
  log(`[daemon] added NODE_OPTIONS=${DAEMON_NODE_OPTIONS} to ${plistPath}, so launchd starts the daemon with it from now on.`);
  return 'updated';
}

function defaultExecve(): Execve | null {
  const p = process as { execve?: Execve };
  return typeof p.execve === 'function' ? p.execve.bind(process) : null;
}
