import { createHash } from 'node:crypto';

// The dashboard's styles and scripts carry an ETag. A browser that loads a
// page in full asks for each of them again; with the tag it asks "still
// this one?" and gets a 304 with no body, rather than the whole file.
// `no-cache` keeps it asking every time, so a new build shows at once.

export const STATIC_CACHE_CONTROL = 'no-cache';

/** A strong tag for these bytes. */
export function etagFor(body: Buffer | string): string {
  return `"${createHash('sha1').update(body).digest('base64url')}"`;
}

/** Whether an If-None-Match header names this tag (or is `*`). */
export function matchesEtag(ifNoneMatch: string | string[] | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const header = Array.isArray(ifNoneMatch) ? ifNoneMatch.join(',') : ifNoneMatch;
  return header.split(',').some((t) => {
    const tag = t.trim();
    return tag === '*' || tag.replace(/^W\//, '') === etag;
  });
}
