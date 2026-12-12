import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { settingsDir } from './settings.js';
import type { TrailHealth, TrailHealthState, TrailIssue } from '../dashboard/lib/trail-health.js';
import type { FootprintReading } from './footprint.js';

// status.json, beside settings.json: what trail health says now. The daemon
// writes it; the menu-bar app, the statusline and `tokentrail doctor` read
// it, so all three say the same thing without asking the daemon. A file
// the daemon hasn't touched in a quarter hour describes a daemon that may
// be gone, and readers treat it as no status at all.
//
// The menu-bar app decodes this shape too (TrailStatus in Tokentrail.swift):
// change both together, and bump the schema for anything that isn't additive.

export const STATUS_SCHEMA = 'tokentrail.status.v1';
export const STATUS_FILE = 'status.json';
/** Unchanged, the daemon rewrites the file this often, so readers can tell it's alive. */
export const STATUS_HEARTBEAT_MS = 5 * 60_000;
/** Older than this, the file is taken to describe a daemon that has stopped. */
export const STATUS_STALE_MS = 15 * 60_000;

export type TrailStatus = {
  schema: typeof STATUS_SCHEMA;
  /** ISO time the daemon wrote it. */
  writtenAt: string;
  pid: number;
  version: string | null;
  state: TrailHealthState;
  label: string;
  detail: string | null;
  /** Everything wrong, worst first; empty when up to date. */
  issues: TrailIssue[];
  /** The daemon's own CPU and memory (lib/footprint.ts); absent from older daemons and in its first minute. */
  footprint?: FootprintReading | null;
};

export function statusPath(dir: string = settingsDir()): string {
  return join(dir, STATUS_FILE);
}

export function buildStatus(
  h: TrailHealth,
  o: { now: number; pid: number; version: string | null; footprint?: FootprintReading | null },
): TrailStatus {
  return {
    schema: STATUS_SCHEMA,
    writtenAt: new Date(o.now).toISOString(),
    pid: o.pid,
    version: o.version,
    state: h.state,
    label: h.label,
    detail: h.detail ?? null,
    issues: h.issues ?? [],
    footprint: o.footprint ?? null,
  };
}

/** Writes beside the target and renames over it, so a reader never sees half a file. */
export function writeStatus(path: string, s: TrailStatus): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(s, null, 2) + '\n', { mode: 0o644 });
  renameSync(tmp, path);
}

/** The status on disk, or null when there is none, it doesn't parse, or it's another schema. */
export function readStatus(path: string = statusPath()): TrailStatus | null {
  let v: Partial<TrailStatus>;
  try {
    v = JSON.parse(readFileSync(path, 'utf8')) as Partial<TrailStatus>;
  } catch {
    return null;
  }
  if (!v || v.schema !== STATUS_SCHEMA || typeof v.writtenAt !== 'string' || !Number.isFinite(Date.parse(v.writtenAt))) return null;
  if (typeof v.state !== 'string' || typeof v.label !== 'string' || !Array.isArray(v.issues)) return null;
  return v as TrailStatus;
}

export function isStale(s: TrailStatus, now: number): boolean {
  return now - Date.parse(s.writtenAt) > STATUS_STALE_MS;
}

/**
 * A tick for the daemon's timer: writes when what it says changed, or as a
 * heartbeat, and returns whether it wrote. A write that fails is logged
 * once, not every minute, and tried again on the next tick.
 */
export function statusWriter(o: {
  path: string;
  build: (now: number) => TrailStatus;
  heartbeatMs?: number;
  log?: (message: string) => void;
}): (now: number) => boolean {
  const heartbeat = o.heartbeatMs ?? STATUS_HEARTBEAT_MS;
  const log = o.log ?? ((m: string) => console.error(m));
  let lastSaid: string | null = null;
  let lastAt = 0;
  let warned = false;
  return (now: number) => {
    const s = o.build(now);
    // The footprint moves a little every minute; it rides on the heartbeat
    // rather than counting as news, or the file would be rewritten each minute.
    const said = JSON.stringify({ ...s, writtenAt: null, footprint: null });
    if (said === lastSaid && now - lastAt < heartbeat) return false;
    try {
      writeStatus(o.path, s);
    } catch (err) {
      if (!warned) log(`[daemon] couldn't write ${o.path}: ${err instanceof Error ? err.message : String(err)}`);
      warned = true;
      return false;
    }
    lastSaid = said;
    lastAt = now;
    warned = false;
    return true;
  };
}
