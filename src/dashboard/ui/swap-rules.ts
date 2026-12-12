// The rules the dashboard's in-page navigation follows (client/router.ts):
// which clicks and forms it answers by swapping the page's content in place,
// and which it leaves to the browser. Pure, so the tests run them without a
// browser.
//
// What stays the browser's: a click with Cmd, Ctrl, Shift or Alt, or with
// any button but the first (a new tab, a new window, a download); a link with
// a target or a download attribute, or one marked data-no-swap; anything off
// this dashboard or not a page (the API, static files); and a link to another
// part of the page already shown, which the browser scrolls to itself.

/** The meta tag naming the shell a page was drawn with. A page from another version loads in full. */
export const SHELL_META = 'tt-shell';

/** Sent with each fetch the router makes; the server draws the same page either way. */
export const SWAP_HEADER = 'x-tt-swap';

/** How long a prefetched page stays good. Spend moves, so not long. */
export const PREFETCH_TTL_MS = 10_000;
/** A pointer resting this long on a link prefetches it; a pointer passing over doesn't. */
export const HOVER_INTENT_MS = 65;
/** Prefetched pages kept at once. */
export const PREFETCH_MAX = 6;
/** A load slower than this shows the progress bar; a quicker one shows nothing. */
export const BUSY_AFTER_MS = 120;

const NOT_PAGES = /^\/(api|static|fragment)(\/|$)|^\/sw\.js$|\.(js|css|json|webmanifest|png|svg|ico|woff2|csv|txt|md)$/i;

/** Whether a path is one of the dashboard's pages, rather than its API or a file. */
export function isPagePath(pathname: string): boolean {
  return !NOT_PAGES.test(pathname);
}

export type ClickLike = {
  button: number;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  defaultPrevented: boolean;
};

/** A plain click of the first button that nothing else has claimed. */
export function isPlainClick(e: ClickLike): boolean {
  return !e.defaultPrevented && e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;
}

export type LinkLike = {
  /** The href attribute as written, relative or not. */
  href: string;
  /** The target attribute, '' when there is none. */
  target: string;
  download: boolean;
  /** data-no-swap: this link always loads its page in full. */
  noSwap: boolean;
};

/** The address to swap in for a link, or null when the browser should follow it. */
export function swapUrl(link: LinkLike, current: string): URL | null {
  if (link.download || link.noSwap) return null;
  if (link.target !== '' && link.target.toLowerCase() !== '_self') return null;
  if (/^\s*(javascript|mailto|tel):/i.test(link.href)) return null;
  let url: URL;
  let here: URL;
  try {
    url = new URL(link.href, current);
    here = new URL(current);
  } catch {
    return null;
  }
  if (url.origin !== here.origin || !isPagePath(url.pathname)) return null;
  // Another part of the page already shown: the browser scrolls there.
  if (url.hash !== '' && url.pathname === here.pathname && url.search === here.search) return null;
  return url;
}

/**
 * The address a GET form goes to, or null when the browser should submit it
 * (a POST, a file, a target, another origin). `entries` are the form's
 * fields as FormData lists them, the pressed button's included.
 */
export function formUrl(
  form: { action: string; method: string; target: string; noSwap: boolean },
  entries: ReadonlyArray<readonly [string, string | { name: string }]>,
  current: string,
): URL | null {
  if (form.noSwap || form.method.toLowerCase() !== 'get') return null;
  if (form.target !== '' && form.target.toLowerCase() !== '_self') return null;
  let url: URL;
  try {
    url = new URL(form.action || current, current);
  } catch {
    return null;
  }
  if (url.origin !== new URL(current).origin || !isPagePath(url.pathname)) return null;
  const q = new URLSearchParams();
  for (const [k, v] of entries) {
    if (typeof v !== 'string') return null;
    q.append(k, v);
  }
  // A GET form replaces the action's query with its fields, as browsers do.
  url.search = q.toString();
  url.hash = '';
  return url;
}

/** What the prefetch cache keys a page by: its path and query, without the fragment. */
export function pageKey(url: URL): string {
  return url.pathname + url.search;
}

/**
 * Pages fetched ahead, kept a few seconds. Holds whatever the router stores
 * (the fetch's promise, so a click during a prefetch waits for it rather
 * than asking again). The oldest goes first once it's full.
 */
export class PageCache<V> {
  private readonly entries = new Map<string, { at: number; value: V }>();

  constructor(
    private readonly ttlMs: number = PREFETCH_TTL_MS,
    private readonly max: number = PREFETCH_MAX,
    private readonly now: () => number = Date.now,
  ) {}

  get(key: string): V | undefined {
    const e = this.entries.get(key);
    if (!e) return undefined;
    if (this.now() - e.at > this.ttlMs) {
      this.entries.delete(key);
      return undefined;
    }
    return e.value;
  }

  set(key: string, value: V): void {
    this.entries.delete(key);
    this.entries.set(key, { at: this.now(), value });
    while (this.entries.size > this.max) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

/**
 * Where the page should be once new content is in. A move to another page
 * starts at its top, or at the part its address names; a back or forward
 * returns to where that page was left; a filter on the same page, or the
 * page drawn again, stays where the reader is.
 */
export type ScrollPlan = { to: 'top' } | { to: 'hash'; id: string } | { to: 'saved'; y: number } | { to: 'stay' };

export function scrollPlan(how: 'push' | 'replace' | 'pop', from: URL, to: URL, saved: number | undefined): ScrollPlan {
  if (how === 'pop') return saved !== undefined ? { to: 'saved', y: saved } : to.hash.length > 1 ? { to: 'hash', id: decodeURIComponent(to.hash.slice(1)) } : { to: 'top' };
  if (to.hash.length > 1) return { to: 'hash', id: decodeURIComponent(to.hash.slice(1)) };
  if (how === 'replace' || to.pathname === from.pathname) return { to: 'stay' };
  return { to: 'top' };
}
