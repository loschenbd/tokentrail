import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { pkgRoot } from '../lib/pkg-root.js';

export type InstallSkillsOptions = {
  dryRun?: boolean;
  force?: boolean;
  /** Override ~/.claude root (for tests). */
  claudeHome?: string;
  /** Override templates source (for tests). */
  templatesDir?: string;
  /** Only relink our own links that point into an old Homebrew Cellar
   *  version; create nothing else. The daemon runs this at start. */
  repairOnly?: boolean;
};

// On a Homebrew install pkgRoot() is the versioned Cellar libexec, which the
// next `brew upgrade` deletes. A link made through it dangles after that.
const VERSIONED_CELLAR_LIBEXEC = /^(.*)\/Cellar\/tokentrail\/[^/]+\/libexec\/?$/;
// A link into a versioned tokentrail Cellar can only have come from us.
const OUR_CELLAR_LINK = /\/Cellar\/tokentrail\/[^/]+\/libexec\/templates\//;

/**
 * The install root to link through: on Homebrew, the prefix's
 * `opt/tokentrail/libexec`, which every upgrade repoints at the new version.
 */
export function stableInstallRoot(root: string, exists: (p: string) => boolean = existsSync): string {
  const m = root.match(VERSIONED_CELLAR_LIBEXEC);
  if (!m) return root;
  const opt = join(m[1]!, 'opt', 'tokentrail', 'libexec');
  return exists(opt) ? opt : root;
}

export type InstallSkillsResult = {
  linked: string[];
  alreadyLinked: string[];
  skipped: string[];
  replaced: string[];
};

/** Where links point by default: the templates under the stable install root. */
export function defaultTemplatesDir(root: string = pkgRoot(), exists: (p: string) => boolean = existsSync): string {
  return join(stableInstallRoot(root, exists), 'templates');
}

export function runInstallSkills(opts: InstallSkillsOptions = {}): InstallSkillsResult {
  const claudeHome = opts.claudeHome ?? join(homedir(), '.claude');
  const templatesDir = opts.templatesDir ?? defaultTemplatesDir();

  const result: InstallSkillsResult = {
    linked: [],
    alreadyLinked: [],
    skipped: [],
    replaced: [],
  };

  installFromDir(
    join(templatesDir, 'skills'),
    join(claudeHome, 'skills'),
    opts,
    result,
    'skill'
  );
  installFromDir(
    join(templatesDir, 'commands'),
    join(claudeHome, 'commands'),
    opts,
    result,
    'command'
  );

  return result;
}

function installFromDir(
  srcRoot: string,
  dstRoot: string,
  opts: InstallSkillsOptions,
  result: InstallSkillsResult,
  label: string
): void {
  if (!existsSync(srcRoot)) {
    console.warn(`[tokentrail] templates dir missing: ${srcRoot}`);
    return;
  }
  if (!opts.dryRun && !opts.repairOnly) mkdirSync(dstRoot, { recursive: true });
  if (opts.repairOnly && !existsSync(dstRoot)) return;

  for (const name of readdirSync(srcRoot)) {
    const src = join(srcRoot, name);
    const dst = join(dstRoot, name);
    installSymlink(src, dst, opts, result, label);
  }
}

function installSymlink(
  src: string,
  dst: string,
  opts: InstallSkillsOptions,
  result: InstallSkillsResult,
  label: string
): void {
  // lstat doesn't follow the link, so we can detect symlinks pointing nowhere.
  let existing: ReturnType<typeof lstatSync> | undefined;
  try {
    existing = lstatSync(dst);
  } catch {
    /* no entry — proceed to create */
  }

  let ours = false;
  if (existing?.isSymbolicLink()) {
    try {
      const target = readlinkSync(dst);
      if (target === src) {
        if (!opts.repairOnly) console.log(`[ok] ${label} already linked: ${dst}`);
        result.alreadyLinked.push(dst);
        return;
      }
      ours = OUR_CELLAR_LINK.test(target);
    } catch {
      /* unreadable symlink — fall through to replace */
    }
  }
  if (opts.repairOnly && !ours) return;

  if (existing) {
    if (ours) {
      console.log(`[fix] ${dst} pointed into a Homebrew folder that \`brew upgrade\` deletes; relinking.`);
    } else if (!opts.force) {
      console.log(`[skip] ${dst} exists — pass --force to replace.`);
      result.skipped.push(dst);
      return;
    }
    if (!opts.dryRun) unlinkSync(dst);
    result.replaced.push(dst);
  }

  if (opts.dryRun) {
    console.log(`[dry] would link ${label}: ${dst} → ${src}`);
  } else {
    symlinkSync(src, dst);
    console.log(`[linked] ${label}: ${dst} → ${src}`);
  }
  result.linked.push(dst);
}
