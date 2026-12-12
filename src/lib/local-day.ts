// Local days as ranges of stored timestamps.
//
// A call belongs to the local day it was made on, the day
// date(timestamp, 'localtime') names. Filtering on that expression makes
// SQLite convert every row in the ledger to local time and skip the
// timestamp index, so queries filter on the day's bounds instead:
// `timestamp >= start AND timestamp < end`, with start the first instant of
// the local day and end the first instant of the next, both as UTC ISO
// strings. That is the same set of rows, DST days included, because stored
// timestamps are UTC ISO strings (isoTimestamp, at ingest), which sort in
// time order and compare correctly against these whole-second bounds.

const YMD = /^(\d{4})-(\d{2})-(\d{2})$/;

function parts(ymd: string): [number, number, number] {
  const m = YMD.exec(ymd);
  const y = Number(m?.[1]);
  const mo = Number(m?.[2]);
  const d = Number(m?.[3]);
  // Calendar check by round trip, so 2026-02-30 is refused, not rolled on.
  const t = new Date(Date.UTC(y, mo - 1, d));
  if (!m || t.getUTCFullYear() !== y || t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d) {
    throw new RangeError(`not a YYYY-MM-DD day: ${JSON.stringify(ymd)}`);
  }
  return [y, mo, d];
}

/** The first instant of a local day, as a UTC ISO string. On a day whose
 *  midnight a DST change skips, that is the first local time it has. */
function startOf(ymd: string): string {
  const [y, m, d] = parts(ymd);
  return new Date(y, m - 1, d).toISOString();
}

/** UTC ISO bounds for the local days from startYmd up to but not including endYmd (both YYYY-MM-DD). Rows match `timestamp >= start AND timestamp < end`. */
export function localRange(startYmd: string, endYmd: string): { start: string; end: string } {
  return { start: startOf(startYmd), end: startOf(endYmd) };
}

/** The same for one local day. */
export function localDay(ymd: string): { start: string; end: string } {
  return localRange(ymd, nextYmd(ymd));
}

/** The local YYYY-MM-DD of `now`. */
export function localToday(now: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

/** The local day after ymd (for inclusive `to` dates: localRange(from, nextYmd(to))). */
export function nextYmd(ymd: string): string {
  const [y, m, d] = parts(ymd);
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}

// UTC, 'T', whole seconds, and either no fraction or milliseconds: the forms
// that compare in time order against the bounds above.
const COMPARABLE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;

/**
 * A timestamp as ingest stores it. Already comparable: unchanged. Anything
 * else that parses (an offset, a space for the 'T', no zone, which SQLite
 * reads as UTC and so does this): its toISOString() form. Unreadable: as given.
 */
export function isoTimestamp(raw: string): string {
  if (COMPARABLE.test(raw)) return raw;
  let s = raw.trim().replace(/^(\d{4}-\d{2}-\d{2}) /, '$1T');
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s)) s += 'Z';
  const t = Date.parse(s);
  return Number.isFinite(t) ? new Date(t).toISOString() : raw;
}
