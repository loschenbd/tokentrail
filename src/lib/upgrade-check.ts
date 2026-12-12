import { spawn } from 'node:child_process';
import type DatabaseType from 'better-sqlite3';
import { readBackupRecord, type BackupRecord } from './ledger-backup.js';

// After an upgrade the daemon runs `tokentrail smoke` once, in a child
// process, and keeps the answer in the ledger beside the backup's. Trail
// health reads both: a failed check or a missing backup for the running
// version shows in the header, the menu bar and `tokentrail doctor`.

export const UPGRADE_SMOKE_KEY = 'upgrade_smoke';
/** Long enough for the daemon's first freshen (a full re-read after some upgrades) to go first. */
export const UPGRADE_SMOKE_DELAY_MS = 60_000;
export const UPGRADE_SMOKE_TIMEOUT_MS = 120_000;
/**
 * The daemon's statusline limit. Release CI holds the real budget (a second);
 * on a busy Mac just after an upgrade this asks only that it works.
 */
export const UPGRADE_SMOKE_BUDGET_MS = 5_000;

export const SMOKE_LABELS: Record<string, string> = {
  ledger: 'Ledger',
  rollup: 'Rollup',
  dashboard: 'Dashboard',
  statusline: 'Statusline',
  app: 'Menu-bar app',
  run: 'Smoke test',
};

export type SmokeRecord = {
  version: string;
  ok: boolean;
  at: string;
  /** The checks that failed, in order. */
  failed: Array<{ id: string; label: string; detail: string }>;
};

export type UpgradeReadings = {
  /** The version of the code reading them. */
  running: string | null;
  backup: BackupRecord | null;
  smoke: SmokeRecord | null;
};

type Step = { id: string; status: string; detail: string };

/** What a smoke run comes to, for the ledger. */
export function smokeRecord(r: { ok: boolean; steps: Step[] }, version: string, at: Date): SmokeRecord {
  return {
    version,
    ok: r.ok,
    at: at.toISOString(),
    failed: r.steps
      .filter((s) => s.status === 'fail')
      .map((s) => ({ id: s.id, label: SMOKE_LABELS[s.id] ?? s.id, detail: s.detail })),
  };
}

export function recordSmoke(db: DatabaseType.Database, r: SmokeRecord): void {
  db.prepare(
    `INSERT INTO app_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).run(UPGRADE_SMOKE_KEY, JSON.stringify(r));
}

export function readSmokeRecord(db: DatabaseType.Database): SmokeRecord | null {
  const row = db.prepare(`SELECT value FROM app_meta WHERE key = ?`).get(UPGRADE_SMOKE_KEY) as { value: string } | undefined;
  if (!row) return null;
  try {
    const r = JSON.parse(row.value) as SmokeRecord;
    return typeof r?.version === 'string' && typeof r.ok === 'boolean' && Array.isArray(r.failed) ? r : null;
  } catch {
    return null;
  }
}

export function upgradeReadings(db: DatabaseType.Database, running: string | null): UpgradeReadings {
  return { running, backup: readBackupRecord(db), smoke: readSmokeRecord(db) };
}

export type SmokeRun = { code: number | null; stdout: string; stderr: string; timedOut: boolean };
export type SmokeSpawn = (args: string[], timeoutMs: number) => Promise<SmokeRun>;

/** The smoke's answer, or why there wasn't one. */
export function parseSmokeRun(run: SmokeRun, version: string, at: Date): SmokeRecord {
  if (!run.timedOut) {
    try {
      const out = JSON.parse(run.stdout) as { ok?: unknown; steps?: unknown };
      if (typeof out.ok === 'boolean' && Array.isArray(out.steps)) return smokeRecord(out as { ok: boolean; steps: Step[] }, version, at);
    } catch {
      /* not JSON: said below */
    }
  }
  const why = run.timedOut
    ? `Didn't finish in ${Math.round(UPGRADE_SMOKE_TIMEOUT_MS / 60_000)} minutes.`
    : `Couldn't run: ${run.stderr.trim().split('\n')[0] || `exited ${run.code}`}`;
  return { version, ok: false, at: at.toISOString(), failed: [{ id: 'run', label: SMOKE_LABELS.run!, detail: why }] };
}

/**
 * Spawns this same tokentrail as a child: argv[1] is its entry, and
 * execArgv carries tsx in a dev checkout.
 */
export const makeSpawnSmoke = (
  entry: string = process.argv[1] ?? '',
  execArgv: string[] = process.execArgv
): SmokeSpawn => (args, timeoutMs) =>
  new Promise((done) => {
    const env = { ...process.env };
    // The child isn't the daemon, whatever launchd told its parent.
    delete env.XPC_SERVICE_NAME;
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let child;
    try {
      child = spawn(process.execPath, [...execArgv, entry, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      done({ code: null, stdout: '', stderr: err instanceof Error ? err.message : String(err), timedOut: false });
      return;
    }
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    child.stdout.on('data', (b: Buffer) => { stdout += b.toString(); });
    child.stderr.on('data', (b: Buffer) => { stderr += b.toString(); });
    child.on('error', (err) => { stderr += err.message; });
    child.on('close', (code) => { clearTimeout(timer); done({ code, stdout, stderr, timedOut }); });
  });

/**
 * Run the smoke once for this version: nothing when the ledger already holds
 * an answer for it. Returns what it recorded.
 */
export async function runUpgradeSmoke(o: {
  db: () => DatabaseType.Database;
  version: string | null;
  spawn?: SmokeSpawn;
  now?: () => Date;
}): Promise<SmokeRecord | null> {
  if (!o.version) return null;
  if (readSmokeRecord(o.db())?.version === o.version) return null;
  const run = await (o.spawn ?? makeSpawnSmoke())(
    ['smoke', '--json', '--statusline-budget', String(UPGRADE_SMOKE_BUDGET_MS)],
    UPGRADE_SMOKE_TIMEOUT_MS
  );
  const record = parseSmokeRun(run, o.version, (o.now ?? (() => new Date()))());
  recordSmoke(o.db(), record);
  return record;
}
