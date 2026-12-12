// A calendar day as charts and their tips write it, from a yyyy-mm-dd (any
// time after it ignored) with no timezone shift: "Jun 3", or "Wed, Jun 3".

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export const DAY_MS = 86_400_000;

/** Days since 1970 for a date, or null when it isn't one. */
export function dayNum(date: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(date));
  return m ? Math.round(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / DAY_MS) : null;
}

/** "Jun 3" for a day number. */
export function dayShort(n: number): string {
  const d = new Date(n * DAY_MS);
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

/** "Wed, Jun 3" for a day number. */
export function dayLong(n: number): string {
  return `${WEEKDAYS[new Date(n * DAY_MS).getUTCDay()]}, ${dayShort(n)}`;
}

/** "Wed, Jun 3" for a yyyy-mm-dd; the string itself when it isn't a date. */
export function isoDayLong(iso: string): string {
  const n = dayNum(iso);
  return n === null ? iso : dayLong(n);
}
