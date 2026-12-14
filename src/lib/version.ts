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

/**
 * Orders two versions as semver does. x.y.z compares numerically, and a part
 * that isn't a number reads as 0. A pre-release (0.27.0-beta.1) comes before
 * its release. Two pre-releases compare field by field: numbers as numbers,
 * a number before text, text as text, and a shorter list first when the rest
 * match. Build metadata (+...) is ignored.
 */
export function compareVersions(a: string, b: string): number {
  const va = splitVersion(a);
  const vb = splitVersion(b);
  for (let i = 0; i < Math.max(va.core.length, vb.core.length); i++) {
    const d = (va.core[i] ?? 0) - (vb.core[i] ?? 0);
    if (d !== 0) return Math.sign(d);
  }
  if (va.pre === null || vb.pre === null) return va.pre === vb.pre ? 0 : va.pre === null ? 1 : -1;
  for (let i = 0; i < Math.max(va.pre.length, vb.pre.length); i++) {
    const x = va.pre[i];
    const y = vb.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xNum = /^\d+$/.test(x);
    const yNum = /^\d+$/.test(y);
    if (xNum && yNum) {
      const d = Number(x) - Number(y);
      if (d !== 0) return Math.sign(d);
    } else if (xNum !== yNum) {
      return xNum ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

function splitVersion(v: string): { core: number[]; pre: string[] | null } {
  const noBuild = v.split('+')[0]!;
  const dash = noBuild.indexOf('-');
  const core = dash < 0 ? noBuild : noBuild.slice(0, dash);
  return {
    core: core.split('.').map((n) => Number.parseInt(n, 10) || 0),
    pre: dash < 0 ? null : noBuild.slice(dash + 1).split('.'),
  };
}
