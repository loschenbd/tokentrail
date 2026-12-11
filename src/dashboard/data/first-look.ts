import type DatabaseType from 'better-sqlite3';
import { buildFirstLook, type FirstLook } from '../../commands/welcome.js';

const pad2 = (n: number): string => String(n).padStart(2, '0');
const localDate = (d: Date): string => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;

/**
 * The figure the first run prints, for /welcome: the last 7 local days,
 * hidden projects left out. Null when there's nothing priced in them, so the
 * page doesn't lead with $0.
 */
export function weekLook(db: DatabaseType.Database, hidden: string[], now: Date = new Date()): FirstLook | null {
  const to = localDate(now);
  const from = localDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6));
  const look = buildFirstLook(db, { from, to, hidden, now });
  return look.totalUsd > 0 ? look : null;
}
