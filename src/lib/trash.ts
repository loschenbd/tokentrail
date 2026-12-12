import { existsSync, mkdirSync, renameSync } from 'node:fs';
import { basename, extname, join } from 'node:path';

/**
 * Move a file or folder to ~/.Trash, named the way Finder would ("Tokentrail
 * 2.app") when the name is taken. Nothing is deleted, so it can be put back
 * until the Trash is emptied. Returns where it went; throws when it can't be
 * moved, for example from another volume.
 */
export function moveToTrash(home: string, path: string): string {
  const trash = join(home, '.Trash');
  mkdirSync(trash, { recursive: true });
  const name = basename(path);
  const ext = extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  let dest = join(trash, name);
  for (let n = 2; existsSync(dest); n++) dest = join(trash, `${stem} ${n}${ext}`);
  try {
    renameSync(path, dest);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EXDEV') {
      throw new Error(`${path} is on another disk from the Trash; move or delete it by hand.`);
    }
    throw err;
  }
  return dest;
}
