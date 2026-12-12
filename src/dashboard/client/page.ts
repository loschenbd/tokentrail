// What each page script does when a page starts, and stops when it ends.
// The router (router.ts) swaps a new page's content into the document
// rather than loading it, so a script's start-up runs again for each page it
// swaps in, and what one page started (a timer, a listener on the window, a
// chart) stops before the next one starts.
//
// Every bundle carries its own copy of this module, so the list of
// start-ups lives on window: a script that loads later, or before
// dashboard.js (settings.js sits inside the page), joins the same list.

type Init = () => void | (() => void);

type Pages = {
  inits: Init[];
  /** Run after every other start-up: dark-mode colouring reads what they drew. */
  lasts: Init[];
  cleanups: Array<() => void>;
  started: boolean;
  /** Set by the router: follow a link with a swap. */
  navigate?: (href: string) => void;
  /** Set by the router: draw the shown page again, in place. */
  reload?: () => void;
};

declare global {
  interface Window {
    __ttPage?: Pages;
  }
}

function pages(): Pages {
  return (window.__ttPage ??= { inits: [], lasts: [], cleanups: [], started: false });
}

function run(p: Pages, init: Init): void {
  try {
    const stop = init();
    if (typeof stop === 'function') p.cleanups.push(stop);
  } catch (err) {
    console.error('[tokentrail] a page script failed to start', err);
  }
}

/**
 * Run `init` on each page: now, if the page has started, and again on every
 * page swapped in after. It returns what stops it, if anything needs
 * stopping. With `last`, it runs after every other start-up.
 */
export function onPage(init: Init, opts: { last?: boolean } = {}): void {
  const p = pages();
  (opts.last ? p.lasts : p.inits).push(init);
  if (!p.started) return;
  run(p, init);
  // A script that arrived after the page started: let the last ones see what it drew.
  if (!opts.last) for (const l of p.lasts) run(p, l);
}

/** The first page: start every script once the document is parsed. */
export function startPage(): void {
  const p = pages();
  const go = (): void => {
    if (p.started) return;
    p.started = true;
    for (const i of p.inits) run(p, i);
    for (const l of p.lasts) run(p, l);
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', go, { once: true });
  else go();
}

/** Before a swap: stop what the shown page started, newest first. */
export function endPage(): void {
  const p = pages();
  p.started = false;
  const stops = p.cleanups.splice(0).reverse();
  for (const stop of stops) {
    try {
      stop();
    } catch (err) {
      console.error('[tokentrail] a page script failed to stop', err);
    }
  }
}

/** After a swap: start every script again, on the new content. */
export function restartPage(): void {
  const p = pages();
  p.started = true;
  for (const i of p.inits) run(p, i);
  for (const l of p.lasts) run(p, l);
}

/** Follow a link as a click would: swapped in when the router can, else a full load. */
export function go(href: string): void {
  const nav = window.__ttPage?.navigate;
  if (nav) nav(href);
  else window.location.assign(href);
}

/** Draw the shown page again from the server: in place when the router can. */
export function reloadPage(): void {
  const again = window.__ttPage?.reload;
  if (again) again();
  else window.location.reload();
}

/** Lets the router hand pages its navigate and reload. */
export function setNavigation(navigate: (href: string) => void, reload: () => void): void {
  const p = pages();
  p.navigate = navigate;
  p.reload = reload;
}
