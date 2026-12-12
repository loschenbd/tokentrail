import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type DatabaseType from 'better-sqlite3';
import { compareVersions } from './version.js';

// Before a newer version first touches the ledger (its migrations, a re-read
// of every transcript, a repricing), copy the ledger as the older version
// left it: backups/tracker.before-<version>.db beside it. Whichever process
// opens the ledger first on the new version makes the copy (a 120 MB ledger
// takes about half a second), then stamps the ledger with its version so
// nobody copies it again. An older version never copies or re-stamps, so a
// dev checkout and an installed release sharing one ledger don't copy it
// back and forth. The two newest copies are kept.

export const BACKUP_DIR = 'backups';
export const BACKUPS_KEPT = 2;
export const LEDGER_VERSION_KEY = 'ledger_version';
export const UPGRADE_BACKUP_KEY = 'upgrade_backup';
/** A half-written copy older than this belongs to a process that died. */
const ABANDONED_TMP_MS = 10 * 60_000;

export type BackupRecord = {
  /** The version that opened the ledger and made (or tried to make) the copy. */
  version: string;
  /** The version that opened it before; null for ledgers from before 0.25. */
  from: string | null;
  at: string;
  file?: string;
  bytes?: number;
  ms?: number;
  /** Set when the copy failed; the ledger was opened anyway. */
  error?: string;
};

const BACKUP_NAME = /^tracker\.before-.+\.db$/;
const TMP_NAME = /^tracker\.before-.+\.db\.tmp-\d+$/;

/** A file this module writes in backups/: a copy, or one still being written. */
export function isLedgerBackupName(name: string): boolean {
  return BACKUP_NAME.test(name) || TMP_NAME.test(name);
}

// backups/ tells git to leave it alone, so a ledger kept in a git checkout (a
// dev checkout's data/, a dotfiles repo) never has a copy staged by `git add
// -A`: each copy holds every call and prompt in the ledger. It's written when
// a copy is made and backups/ has no .gitignore yet, never over one that's
// there, and not into a folder that holds anyone else's files.
export const BACKUPS_GITIGNORE = '# Copies of the Tokentrail ledger, made before each upgrade. Never commit them.\n*\n';

/** True for the .gitignore this module writes into backups/. */
export function isBackupsGitignore(path: string): boolean {
  try {
    return basename(path) === '.gitignore' && readFileSync(path, 'utf8') === BACKUPS_GITIGNORE;
  } catch {
    return false;
  }
}

function keepOutOfGit(dir: string): void {
  try {
    if (readdirSync(dir).some((n) => !isLedgerBackupName(n) && n !== '.DS_Store' && n !== '.gitignore')) return;
    writeFileSync(join(dir, '.gitignore'), BACKUPS_GITIGNORE, { flag: 'wx' });
  } catch {
    // There already, or it can't be written: the copy still goes ahead.
  }
}

export function backupDir(ledgerPath: string): string {
  return join(dirname(ledgerPath), BACKUP_DIR);
}

export function backupFile(ledgerPath: string, version: string): string {
  return join(backupDir(ledgerPath), `tracker.before-${version}.db`);
}

function hasTable(db: DatabaseType.Database, name: string): boolean {
  return db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name) !== undefined;
}

function meta(db: DatabaseType.Database, key: string): string | null {
  if (!hasTable(db, 'app_meta')) return null;
  const row = db.prepare(`SELECT value FROM app_meta WHERE key = ?`).get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

/** The newest version that has opened this ledger; null before 0.25 stamped it. */
export function ledgerVersion(db: DatabaseType.Database): string | null {
  return meta(db, LEDGER_VERSION_KEY);
}

function holdsCalls(db: DatabaseType.Database): boolean {
  return hasTable(db, 'usage_events') && db.prepare(`SELECT 1 FROM usage_events LIMIT 1`).get() !== undefined;
}

/** A copy is due when a newer version opens a ledger that holds calls. */
export function needsBackup(stored: string | null, running: string | null, holdsData: boolean): boolean {
  if (!running || !holdsData) return false;
  return stored === null || compareVersions(running, stored) > 0;
}

function vacuumInto(db: DatabaseType.Database, target: string): void {
  db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
}

/**
 * Copy the ledger before `running` first changes it, when that's due. Never
 * throws: a failed copy comes back as a record with `error`, and the ledger
 * opens anyway. Call before the migrations; null when no copy was due.
 */
export function backupBeforeUpgrade(
  db: DatabaseType.Database,
  ledgerPath: string,
  running: string | null,
  o: { now?: Date; keep?: number; copy?: (db: DatabaseType.Database, target: string) => void } = {}
): BackupRecord | null {
  if (!running || ledgerPath === ':memory:' || ledgerPath === '') return null;
  let stored: string | null;
  try {
    stored = ledgerVersion(db);
    if (!needsBackup(stored, running, holdsCalls(db))) return null;
  } catch {
    return null;
  }
  const at = (o.now ?? new Date()).toISOString();
  const target = backupFile(ledgerPath, running);
  const tmp = `${target}.tmp-${process.pid}`;
  const started = performance.now();
  try {
    mkdirSync(backupDir(ledgerPath), { recursive: true });
    keepOutOfGit(backupDir(ledgerPath));
    rmSync(tmp, { force: true });
    // Wait out another process's write, as the migrations will.
    db.pragma('busy_timeout = 5000');
    (o.copy ?? vacuumInto)(db, tmp);
    renameSync(tmp, target);
    const record: BackupRecord = {
      version: running, from: stored, at, file: target, bytes: statSync(target).size, ms: Math.round(performance.now() - started),
    };
    pruneBackups(backupDir(ledgerPath), o.keep ?? BACKUPS_KEPT, o.now ?? new Date());
    return record;
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch { /* the error below says enough */ }
    return { version: running, from: stored, at, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Remove all but the `keep` newest copies, and half-written ones a dead process left. Returns what it removed. */
export function pruneBackups(dir: string, keep: number, now: Date = new Date()): string[] {
  const removed: string[] = [];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return removed;
  }
  const copies = names
    .filter((n) => BACKUP_NAME.test(n))
    .map((n) => ({ path: join(dir, n), mtime: statSync(join(dir, n)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime || basename(b.path).localeCompare(basename(a.path)));
  for (const c of copies.slice(keep)) {
    rmSync(c.path, { force: true });
    removed.push(c.path);
  }
  for (const n of names.filter((x) => TMP_NAME.test(x))) {
    const p = join(dir, n);
    if (now.getTime() - statSync(p).mtimeMs > ABANDONED_TMP_MS) {
      rmSync(p, { force: true });
      removed.push(p);
    }
  }
  return removed;
}

/**
 * After the migrations: stamp the ledger with `running` when it's newer than
 * the stamp, and keep what the copy did for trail health. Writes nothing when
 * the stamp is already this version, so an ordinary open stays read-only.
 */
export function recordLedgerVersion(db: DatabaseType.Database, running: string | null, backup: BackupRecord | null): void {
  if (!running) return;
  const stored = ledgerVersion(db);
  const stamp = stored === null || compareVersions(running, stored) > 0;
  if (!stamp && !backup) return;
  const upsert = db.prepare(
    `INSERT INTO app_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  );
  db.transaction(() => {
    if (stamp) upsert.run(LEDGER_VERSION_KEY, running);
    if (backup) upsert.run(UPGRADE_BACKUP_KEY, JSON.stringify(backup));
  })();
}

export function readBackupRecord(db: DatabaseType.Database): BackupRecord | null {
  const raw = meta(db, UPGRADE_BACKUP_KEY);
  if (!raw) return null;
  try {
    const r = JSON.parse(raw) as BackupRecord;
    return typeof r?.version === 'string' ? r : null;
  } catch {
    return null;
  }
}
