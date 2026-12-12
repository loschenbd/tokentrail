import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pkgRoot } from './pkg-root.js';

// The running code's version, and how two versions compare. Lives here, not
// in commands/self-update.ts, so opening the ledger (db/db.ts) can ask
// without loading the daemon's upgrade machinery into every command.

/** The `version` in a package.json, or null when it can't be read. */
export function readPackageVersion(pkgJson: string): string | null {
  try {
    const v = (JSON.parse(readFileSync(pkgJson, 'utf8')) as { version?: unknown }).version;
    return typeof v === 'string' && v ? v : null;
  } catch {
    return null;
  }
}

/** The version of the code this process loaded. */
export function packageVersion(root: string = pkgRoot()): string | null {
  return readPackageVersion(join(root, 'package.json'));
}

/** Numeric x.y.z comparison; anything after a non-digit in a part is ignored. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split('.').map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return Math.sign(d);
  }
  return 0;
}
