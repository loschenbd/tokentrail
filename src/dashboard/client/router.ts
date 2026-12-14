// Moving between pages without loading them. A click on a link to another
// dashboard page, or a GET form such as a filter, fetches the next page and
// swaps its <main> into this document: the header, the scripts and the
// styles stay, the address changes with pushState, and Back and Forward
// swap pages the same way, each back where it was scrolled. The rules for
// which clicks it takes are in ui/swap-rules.ts; everything else (Cmd or
// middle click, a new tab, a download, no JavaScript at all) stays the
// browser's, so every link still works as a link.
//
// Also here:
// - Folder tabs whose sheets the server drew together ([data-sheet]) switch
//   on the spot, with no request.
// - A link is fetched ahead when a pointer rests on it, or on touchstart,
//   and kept a few seconds.
// - The new page fades in, and appears at once for anyone who asks for
//   reduced motion. Not through a view transition: while one runs, Chrome
//   sends every click to the document itself, and a quick second click
//   would be lost.
// - Anything unexpected (an error, a page from another version, a script
//   written into the page) falls back to loading the page in full.
import { endPage, restartPage, setNavigation } from './page.js';
import {
  BUSY_AFTER_MS,
  HOVER_INTENT_MS,
  PageCache,
  SHELL_META,
  SWAP_HEADER,
  formUrl,
  isPlainClick,
  pageKey,
  scrollPlan,
  swapUrl,
  type ScrollPlan,
} from '../ui/swap-rules.js';

type How = 'push' | 'replace' | 'pop';
type Fetched = { url: string; html: string };
/**
 * Where a control that asked for this page again (a tab, a filter) sits: the
 * element, and a selector its twin on the new copy answers to, within the
 * labelled part of the page it's in (another link with the same href may come
 * first on the page).
 */
type Keep = { el: Element; sel: string };
/**
 * The control that asked for the new page, to put the keyboard back on its
 * twin there (by `href` or `name`), and to keep its place on screen (`keep`).
 */
type Hint = { href?: string; name?: string; keep?: Keep } | null;

const SCROLLS_KEY = 'tt-scrolls';
const SCROLLS_KEPT = 50;
const FADE_MS = 160;
const FADE_FROM = 0.25;

let clickRoute: ((e: MouseEvent, a: HTMLAnchorElement) => void) | null = null;

/**
 * Follow a link the router's way, for a handler that has stopped the click
 * from reaching the document (a cost that opens its receipt).
 */
export function followLink(e: MouseEvent, a: HTMLAnchorElement): void {
  clickRoute?.(e, a);
}

function linkOf(a: HTMLAnchorElement) {
  return {
    href: a.getAttribute('href') ?? '',
    target: a.getAttribute('target') ?? '',
    download: a.hasAttribute('download'),
    noSwap: a.hasAttribute('data-no-swap'),
  };
}

function shellOf(d: Document): string | null {
  return d.querySelector(`meta[name="${SHELL_META}"]`)?.getAttribute('content') ?? null;
}

function stillPlease(): boolean {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function readScrolls(): Record<string, number> {
  try {
    const o: unknown = JSON.parse(sessionStorage.getItem(SCROLLS_KEY) || '{}');
    return o && typeof o === 'object' ? (o as Record<string, number>) : {};
  } catch {
    return {};
  }
}

const newKey = (): string => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);

function stateOf(): Record<string, unknown> {
  const s: unknown = history.state;
  return s && typeof s === 'object' ? { ...(s as Record<string, unknown>) } : {};
}

function copyAttr(to: Element, from: Element, name: string): void {
  const v = from.getAttribute(name);
  if (v === null) to.removeAttribute(name);
  else if (to.getAttribute(name) !== v) to.setAttribute(name, v);
}

export function startRouter(): void {
  if (!document.getElementById('main') || typeof DOMParser === 'undefined' || typeof window.fetch !== 'function') return;
  const shell = shellOf(document);
  if (!shell) return;

  // ── Where each page in this tab's history was left ──────────────────────
  const scrolls = readScrolls();
  history.scrollRestoration = 'manual';
  let key = typeof stateOf().ttKey === 'string' ? (stateOf().ttKey as string) : newKey();
  history.replaceState({ ...stateOf(), ttKey: key }, '');
  /** The address of the page on screen. */
  let shown = new URL(location.href);

  const remember = (): void => {
    scrolls[key] = Math.round(window.scrollY);
    const keys = Object.keys(scrolls);
    for (const k of keys.slice(0, Math.max(0, keys.length - SCROLLS_KEPT))) delete scrolls[k];
    try {
      sessionStorage.setItem(SCROLLS_KEY, JSON.stringify(scrolls));
    } catch {
      /* private mode: the positions last as long as the page */
    }
  };
  window.addEventListener('pagehide', remember);
  // A reload, or a return through history to a page loaded in full: the
  // browser leaves scrolling to us now, so put it back.
  const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
  const savedY = scrolls[key];
  if (savedY !== undefined && (nav?.type === 'reload' || nav?.type === 'back_forward')) {
    const restore = (): void => window.scrollTo(0, savedY);
    if (document.readyState === 'complete') restore();
    else window.addEventListener('load', restore, { once: true });
  }

  // ── A thin bar for a slow page, and aria-busy while it loads ────────────
  let bar: HTMLElement | null = null;
  let busyTimer = 0;
  const busy = (on: boolean): void => {
    window.clearTimeout(busyTimer);
    const main = document.getElementById('main');
    if (!on) {
      main?.removeAttribute('aria-busy');
      document.documentElement.classList.remove('tt-loading');
      return;
    }
    main?.setAttribute('aria-busy', 'true');
    busyTimer = window.setTimeout(() => {
      if (!bar) {
        bar = document.createElement('div');
        bar.className = 'nav-progress';
        bar.setAttribute('aria-hidden', 'true');
        document.body.append(bar);
      }
      document.documentElement.classList.add('tt-loading');
    }, BUSY_AFTER_MS);
  };

  // ── Fetching, with a short-lived cache for pages fetched ahead ──────────
  const cache = new PageCache<Promise<Fetched>>();
  let prefetching = 0;

  const fetchPage = async (url: URL, signal?: AbortSignal): Promise<Fetched> => {
    const res = await fetch(url.href, { credentials: 'same-origin', headers: { [SWAP_HEADER]: '1', accept: 'text/html' }, signal });
    // An error page, or anything that isn't one of ours: the browser shows it.
    if (res.status >= 500 || !(res.headers.get('content-type') || '').includes('text/html')) throw new Error(`not a page (${res.status})`);
    return { url: res.url || url.href, html: await res.text() };
  };

  /** The page a click is loading now, so a hover that lands meanwhile doesn't ask for it again. */
  let loading: string | null = null;

  const prefetch = (url: URL): void => {
    const k = pageKey(url);
    // One at a time: the server draws one page at once, and a click shouldn't wait behind a guess.
    if (k === pageKey(shown) || k === loading || cache.get(k) || prefetching > 0) return;
    if ((navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData) return;
    prefetching++;
    const p = fetchPage(url);
    p.catch(() => cache.delete(k)).finally(() => { prefetching--; });
    cache.set(k, p);
  };

  const load = async (url: URL, how: How, signal: AbortSignal): Promise<Fetched> => {
    const k = pageKey(url);
    // Drawn again after a change: nothing fetched ahead can be trusted now.
    if (how === 'replace') cache.clear();
    const ahead = how === 'replace' ? undefined : cache.get(k);
    if (ahead) {
      try {
        return await ahead;
      } catch {
        cache.delete(k);
      }
    }
    return fetchPage(url, signal);
  };

  const fullLoad = (url: URL, how: How): void => {
    if (how === 'pop') location.reload();
    else if (how === 'replace') location.replace(url.href);
    else location.assign(url.href);
  };

  // A page can be swapped in when it wears this shell and runs no script of its own inline.
  const swappable = (doc: Document): boolean => {
    if (shellOf(doc) !== shell) return false;
    const main = doc.getElementById('main');
    if (!main) return false;
    for (const s of Array.from(main.querySelectorAll('script'))) {
      if (!s.hasAttribute('src') && !/json/i.test(s.getAttribute('type') ?? '')) return false;
    }
    return true;
  };

  // ── Putting the new page in ─────────────────────────────────────────────
  // The scripts this tab has run. Read at the first swap, not now: the router
  // starts inside dashboard.js, before the page's own scripts below it are
  // parsed, and the first page's <main> (which may hold one) is still here then.
  let loaded: Set<string> | null = null;
  const addScripts = (doc: Document): void => {
    loaded ??= new Set(Array.from(document.scripts, (s) => s.getAttribute('src')).filter((s): s is string => !!s));
    for (const s of Array.from(doc.querySelectorAll('script[src]'))) {
      const src = s.getAttribute('src')!;
      if (loaded.has(src)) continue;
      loaded.add(src);
      const el = document.createElement('script');
      el.src = src;
      el.async = false;
      document.body.append(el);
    }
  };

  // The header stays: only which tab is current, and the trail's health, change.
  const syncChrome = (doc: Document): void => {
    for (const sel of ['.header', '.bottom-nav', '.site-footer']) {
      const now = document.querySelector(sel);
      const next = doc.querySelector(sel);
      if (!now || !next) continue;
      const a = now.querySelectorAll('a');
      const b = next.querySelectorAll('a');
      if (a.length !== b.length) {
        now.replaceWith(document.adoptNode(next));
        continue;
      }
      a.forEach((el, i) => {
        for (const name of ['href', 'class', 'aria-current']) copyAttr(el, b[i]!, name);
      });
    }
    const dot = document.querySelector('.header .trail-health');
    const nextDot = doc.querySelector('.header .trail-health');
    if (dot && nextDot) {
      if (dot.outerHTML !== nextDot.outerHTML) dot.replaceWith(document.adoptNode(nextDot));
    } else if (nextDot) document.querySelector('.header-right')?.prepend(document.adoptNode(nextDot));
    else dot?.remove();
    for (const attr of Array.from(document.body.attributes)) if (!doc.body.hasAttribute(attr.name)) document.body.removeAttribute(attr.name);
    for (const attr of Array.from(doc.body.attributes)) document.body.setAttribute(attr.name, attr.value);
  };

  const place = (plan: ScrollPlan): void => {
    if (plan.to === 'top') window.scrollTo(0, 0);
    else if (plan.to === 'saved') window.scrollTo(0, plan.y);
    else if (plan.to === 'hash') {
      const el = document.getElementById(plan.id);
      if (el) el.scrollIntoView();
      else window.scrollTo(0, 0);
    }
  };

  const twinOf = (main: HTMLElement, hint: Hint): HTMLElement | null => {
    if (!hint) return null;
    const kept = hint.keep ? main.querySelector<HTMLElement>(hint.keep.sel) : null;
    const named =
      hint.href !== undefined ? main.querySelector<HTMLElement>(`[href="${CSS.escape(hint.href)}"]`)
      : hint.name ? main.querySelector<HTMLElement>(`[name="${CSS.escape(hint.name)}"]`) : null;
    // A link's twin in the same part of the page first; a control that's out
    // of sight now (in a closed popover) gives way to the one that stayed put.
    for (const t of hint.href !== undefined ? [kept, named] : [named, kept]) if (t?.getClientRects().length) return t;
    return null;
  };

  /** A selector for the closest labelled part of <main> around `el`, to find its twin by. */
  const partOf = (el: Element, main: HTMLElement): string | null => {
    for (let e = el.parentElement; e && e !== main; e = e.parentElement) {
      for (const attr of ['id', 'aria-labelledby', 'aria-label']) {
        const v = e.getAttribute(attr);
        if (v) return attr === 'id' ? `#${CSS.escape(v)}` : `${e.localName}[${attr}="${CSS.escape(v)}"]`;
      }
    }
    return null;
  };

  /** Where `el` sits, for its twin on a new copy of this page to sit there too. */
  const keepOf = (el: Element | null, sel: string, to: URL): Keep | undefined => {
    const main = document.getElementById('main');
    if (!el || !main?.contains(el) || to.pathname !== shown.pathname || !el.getClientRects().length) return undefined;
    const part = partOf(el, main);
    return { el, sel: part ? `${part} ${sel}` : sel };
  };

  // ── Holding the page still ──────────────────────────────────────────────
  // A change within this page (a tab, a filter) leaves the page where it was.
  // The part that changed keeps its height for now, so what's below it doesn't
  // rise, and the page doesn't get shorter under the reader, which would pull
  // the scroll up. The room it keeps goes once it's out of sight: below the
  // screen as it is, or above it, with the scroll moved up by as much.
  const holds = new Map<HTMLElement, number>();
  let holdFrame = 0;
  const letGo = (): void => {
    window.cancelAnimationFrame(holdFrame);
    holdFrame = 0;
    for (const el of holds.keys()) el.style.minHeight = '';
    holds.clear();
  };
  /** Keep `el` at least `px` tall for now. */
  const holdHeight = (el: HTMLElement, px: number): void => {
    if (px <= 0) return;
    holds.set(el, px);
    el.style.minHeight = `${px}px`;
  };
  /** Where `el`'s own content ends on screen, above any room held under it. */
  const contentEnd = (el: HTMLElement): number => {
    const cs = getComputedStyle(el);
    let end = el.getBoundingClientRect().top + parseFloat(cs.borderTopWidth) + parseFloat(cs.paddingTop);
    for (const c of Array.from(el.children)) {
      if (!c.getClientRects().length) continue;
      const ccs = getComputedStyle(c);
      if (ccs.position === 'absolute' || ccs.position === 'fixed') continue;
      end = Math.max(end, c.getBoundingClientRect().bottom + Math.max(0, parseFloat(ccs.marginBottom) || 0));
    }
    return end + parseFloat(cs.paddingBottom) + parseFloat(cs.borderBottomWidth);
  };
  const checkHolds = (): void => {
    holdFrame = 0;
    for (const el of holds.keys()) {
      if (!el.isConnected) {
        holds.delete(el);
        continue;
      }
      const end = el.getBoundingClientRect().bottom;
      const ends = contentEnd(el);
      const below = ends >= window.innerHeight;
      if (!below && end > 0) continue;
      const y = window.scrollY;
      holds.delete(el);
      el.style.minHeight = '';
      if (below) continue;
      // Above the screen: a browser that anchors its scroll moves it up as it
      // lays the page out again (read here); for one that doesn't, this does.
      const want = y - Math.max(0, end - ends);
      void el.offsetHeight;
      if (Math.abs(window.scrollY - want) >= 0.5) window.scrollTo(window.scrollX, want);
    }
  };
  const watchHolds = (): void => {
    if (holds.size && !holdFrame) holdFrame = window.requestAnimationFrame(checkHolds);
  };
  window.addEventListener('scroll', watchHolds, { passive: true });
  window.addEventListener('resize', watchHolds, { passive: true });

  /**
   * Scroll so `el`'s lower edge sits `bottom` pixels down the screen again.
   * The lower edge, because an open folder tab is taller than the rest and
   * rises from the strip's line: the line is what stays.
   */
  const keepAt = (el: Element, bottom: number): void => {
    const by = el.getBoundingClientRect().bottom - bottom;
    if (Math.abs(by) >= 0.5) window.scrollTo(window.scrollX, window.scrollY + by);
  };

  // The keyboard goes to the new page's heading, so a screen reader reads
  // where it is; after a filter, to the same control on the new page.
  const settleFocus = (main: HTMLElement, how: How, hint: Hint, wasInMain: boolean): void => {
    const twin = twinOf(main, hint);
    if (twin) {
      twin.focus({ preventScroll: true });
      return;
    }
    if (how === 'replace' && !wasInMain) return;
    const h = main.querySelector<HTMLElement>('h1') ?? main;
    if (!h.hasAttribute('tabindex')) h.setAttribute('tabindex', '-1');
    h.focus({ preventScroll: true });
  };

  const show = (doc: Document, plan: ScrollPlan, how: How, hint: Hint, samePage: boolean): void => {
    const oldMain = document.getElementById('main')!;
    const wasInMain = oldMain.contains(document.activeElement);
    const oldHeight = oldMain.offsetHeight;
    // Read now, not at the click: the reader may have scrolled while it loaded.
    const keep = samePage && hint?.keep && oldMain.contains(hint.keep.el) ? hint.keep : null;
    const asked = keep ? keep.el.getBoundingClientRect().bottom : null;
    document.dispatchEvent(new CustomEvent('tt:beforeswap'));
    endPage();
    letGo();
    document.title = doc.title;
    // Before <main> leaves the parsed page: some pages write their script
    // inside it. An added script runs only after this task, on the new page.
    addScripts(doc);
    const fresh = document.adoptNode(doc.getElementById('main')!);
    oldMain.replaceWith(fresh);
    syncChrome(doc);
    restartPage();
    // A tab or a filter on this page: its twin where it was, and the page no
    // shorter, rather than a jump to the folder's #detail or a pulled scroll.
    const twin = keep ? fresh.querySelector(keep.sel) : null;
    if (samePage) holdHeight(fresh, oldHeight);
    if (twin && asked !== null && twin.getClientRects().length) keepAt(twin, asked);
    else place(plan);
    settleFocus(fresh, how, hint, wasInMain);
    // Only a new page fades in. A change to this one shows in place, as
    // itself, not as a page loading again.
    if (!samePage && !stillPlease() && typeof fresh.animate === 'function') {
      // From part-way, so the paper never shows bare under the header.
      fresh.animate([{ opacity: FADE_FROM }, { opacity: 1 }], { duration: FADE_MS, easing: 'ease-out' });
    }
    document.dispatchEvent(new CustomEvent('tt:navigated', { detail: { url: location.href } }));
  };

  // ── Navigating ──────────────────────────────────────────────────────────
  let seq = 0;
  let inflight: AbortController | null = null;

  const navigate = async (target: URL, how: How, hint: Hint = null): Promise<void> => {
    const mine = ++seq;
    inflight?.abort();
    const ctrl = new AbortController();
    inflight = ctrl;
    busy(true);
    window.clearTimeout(hoverTimer);
    loading = pageKey(target);
    let page: Fetched;
    try {
      page = await load(target, how, ctrl.signal);
    } catch (err) {
      if (mine !== seq) return;
      loading = null;
      busy(false);
      if (err instanceof DOMException && err.name === 'AbortError') return;
      fullLoad(target, how);
      return;
    }
    if (mine !== seq) return;
    loading = null;
    const doc = new DOMParser().parseFromString(page.html, 'text/html');
    const final = new URL(page.url);
    final.hash = target.hash;
    if (!swappable(doc)) {
      busy(false);
      fullLoad(final, how);
      return;
    }
    if (how !== 'pop') remember();
    const from = shown;
    if (how === 'push') {
      key = newKey();
      history.pushState({ ttKey: key }, '', final.href);
    } else if (how === 'replace' || location.href !== final.href) {
      history.replaceState({ ...stateOf(), ttKey: key }, '', final.href);
    }
    shown = final;
    try {
      const samePage = how !== 'pop' && final.pathname === from.pathname;
      show(doc, scrollPlan(how, from, final, how === 'pop' ? scrolls[key] : undefined), how, hint, samePage);
    } catch (err) {
      console.error('[tokentrail] swapping the page in failed; loading it in full', err);
      location.reload();
      return;
    } finally {
      busy(false);
    }
  };

  // ── Folder tabs drawn together switch with no request ───────────────────
  const switchSheet = (a: HTMLAnchorElement): boolean => {
    const name = a.getAttribute('data-sheet');
    const strip = a.closest<HTMLElement>('.ftabs');
    const box = strip?.parentElement;
    if (!name || !strip || !box) return false;
    const sheets = Array.from(box.querySelectorAll<HTMLElement>(':scope > [data-sheet-for]'));
    const sheet = sheets.find((s) => s.getAttribute('data-sheet-for') === name);
    if (!sheet) return false;
    document.dispatchEvent(new CustomEvent('tt:beforeswap'));
    const line = a.getBoundingClientRect().bottom;
    const before = box.offsetHeight;
    for (const t of Array.from(strip.querySelectorAll('a[data-sheet]'))) {
      if (t === a) t.setAttribute('aria-current', 'page');
      else t.removeAttribute('aria-current');
    }
    for (const s of sheets) s.hidden = s !== sheet;
    // A shorter sheet doesn't shorten the page under the reader.
    holdHeight(box, before);
    keepAt(a, line);
    const url = new URL(a.href);
    url.hash = '';
    history.replaceState({ ...stateOf(), ttKey: key }, '', url.pathname + url.search);
    shown = new URL(location.href);
    keepSheetInLinks(strip, url);
    document.dispatchEvent(new CustomEvent('tt:sheet', { detail: { sheet: name } }));
    return true;
  };

  // Links back to this page (a window, a month) keep the tab now shown, as
  // the server would have written them had it drawn this tab.
  const keepSheetInLinks = (strip: HTMLElement, url: URL): void => {
    const param = strip.getAttribute('data-sheet-param');
    const fallback = strip.getAttribute('data-sheet-default');
    const main = document.getElementById('main');
    if (!param || !main) return;
    const value = url.searchParams.get(param);
    const keep = value && value !== fallback ? value : null;
    for (const link of Array.from(main.querySelectorAll<HTMLAnchorElement>('a[href]'))) {
      if (strip.contains(link)) continue;
      let u: URL;
      try {
        u = new URL(link.getAttribute('href')!, location.href);
      } catch {
        continue;
      }
      if (u.origin !== location.origin || u.pathname !== location.pathname) continue;
      if (keep) u.searchParams.set(param, keep);
      else u.searchParams.delete(param);
      link.setAttribute('href', u.pathname + u.search + u.hash);
    }
    for (const form of Array.from(main.querySelectorAll<HTMLFormElement>('form'))) {
      if (new URL(form.getAttribute('action') || location.href, location.href).pathname !== location.pathname) continue;
      let input = form.querySelector<HTMLInputElement>(`input[type="hidden"][name="${CSS.escape(param)}"]`);
      if (!keep) {
        input?.remove();
        continue;
      }
      if (!input) {
        input = document.createElement('input');
        input.type = 'hidden';
        input.name = param;
        form.append(input);
      }
      input.value = keep;
    }
  };

  // ── Clicks, forms, history ──────────────────────────────────────────────
  clickRoute = (e: MouseEvent, a: HTMLAnchorElement): void => {
    if (!isPlainClick(e)) return;
    if (switchSheet(a)) {
      e.preventDefault();
      return;
    }
    const url = swapUrl(linkOf(a), location.href);
    if (!url) return;
    e.preventDefault();
    const href = a.getAttribute('href')!;
    void navigate(url, 'push', { href, keep: keepOf(a, `a[href="${CSS.escape(href)}"]`, url) });
  };
  document.addEventListener('click', (e) => {
    const a = e.target instanceof Element ? e.target.closest('a[href]') : null;
    if (a instanceof HTMLAnchorElement) clickRoute!(e, a);
  });

  document.addEventListener('submit', (e) => {
    if (e.defaultPrevented) return;
    const form = e.target;
    if (!(form instanceof HTMLFormElement)) return;
    const submitter = (e as SubmitEvent).submitter ?? null;
    let fd: FormData;
    try {
      fd = submitter ? new FormData(form, submitter) : new FormData(form);
    } catch {
      fd = new FormData(form);
    }
    const entries = Array.from(fd.entries(), ([k, v]) => [k, typeof v === 'string' ? v : { name: v.name }] as const);
    const url = formUrl(
      { action: form.getAttribute('action') ?? '', method: form.getAttribute('method') ?? 'get', target: form.getAttribute('target') ?? '', noSwap: form.hasAttribute('data-no-swap') },
      entries,
      location.href,
    );
    if (!url) return;
    e.preventDefault();
    const control = document.activeElement;
    const name = control instanceof HTMLElement && form.contains(control) ? control.getAttribute('name') : null;
    // What stays put: a form in a popover (Spend's Custom…) by the button
    // that opened it, for the popover closes; any other by the control that asked.
    const pop = form.closest<HTMLElement>('[popover][id]');
    const opener = pop ? `[popovertarget="${CSS.escape(pop.id)}"]` : null;
    const keep = opener
      ? keepOf(document.querySelector(`#main ${opener}`), opener, url)
      : name ? keepOf(control, `[name="${CSS.escape(name)}"]`, url) : undefined;
    void navigate(url, 'push', name || keep ? { name: name ?? undefined, keep } : null);
  });

  window.addEventListener('popstate', (e) => {
    const st: unknown = e.state;
    const ours = !!st && typeof st === 'object' && typeof (st as { ttKey?: unknown }).ttKey === 'string';
    const url = new URL(location.href);
    // Only the fragment moved (a link within this page): that's the browser's.
    if (!ours && pageKey(url) === pageKey(shown)) return;
    remember();
    key = ours ? ((st as { ttKey: string }).ttKey) : newKey();
    if (!ours) history.replaceState({ ...stateOf(), ttKey: key }, '');
    void navigate(url, 'pop');
  });

  // ── Fetching ahead ──────────────────────────────────────────────────────
  const aheadUrl = (t: EventTarget | null): URL | null => {
    const a = t instanceof Element ? t.closest('a[href]') : null;
    if (!(a instanceof HTMLAnchorElement) || a.hasAttribute('data-sheet')) return null;
    return swapUrl(linkOf(a), location.href);
  };
  let hoverLink: Element | null = null;
  let hoverTimer = 0;
  document.addEventListener('mouseover', (e) => {
    const a = e.target instanceof Element ? e.target.closest('a[href]') : null;
    if (a === hoverLink) return;
    hoverLink = a;
    window.clearTimeout(hoverTimer);
    const url = aheadUrl(e.target);
    if (url) hoverTimer = window.setTimeout(() => prefetch(url), HOVER_INTENT_MS);
  }, { passive: true });
  document.addEventListener('mouseout', (e) => {
    if (!hoverLink || (e.relatedTarget instanceof Node && hoverLink.contains(e.relatedTarget))) return;
    hoverLink = null;
    window.clearTimeout(hoverTimer);
  }, { passive: true });
  document.addEventListener('touchstart', (e) => {
    const url = aheadUrl(e.target);
    if (url) prefetch(url);
  }, { passive: true, capture: true });

  setNavigation(
    (href) => {
      const url = swapUrl({ href, target: '', download: false, noSwap: false }, location.href);
      if (url) void navigate(url, 'push');
      else location.assign(href);
    },
    () => void navigate(new URL(location.href), 'replace'),
  );
}
