// ⌘K: the palette behind the header's "Jump to…" button. It opens on ⌘K or
// Ctrl-K anywhere, on "/" outside a text field, and on a #jump address
// (the menu bar's "Jump to…" opens /#jump). Each keystroke asks /api/jump
// (data/jump.ts), and the results are a listbox the arrow keys walk.
//
// It starts once, not per page: the button and the dialog sit outside
// <main>, so the router's swaps never replace them (render/shell.ts).
import { go } from './page.js';
import type { JumpKind, JumpResponse, JumpResult } from './payload-types.js';

const GROUP_NAMES: Record<JumpKind, string> = {
  day: 'Day',
  project: 'Projects',
  feature: 'Features',
  pr: 'Pull requests',
  branch: 'Branches',
  session: 'Sessions',
};
/** Long enough to skip the keystrokes of a word typed quickly. */
const DEBOUNCE_MS = 60;

const isMac = (): boolean => /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent);

function editable(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false;
  if (t.isContentEditable) return true;
  const tag = t.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

/** A result's row: a link, so a Cmd-click or a middle click still opens a tab. */
function optionEl(r: JumpResult, id: string): HTMLAnchorElement {
  const a = document.createElement('a');
  a.className = 'jump-item';
  a.id = id;
  a.href = r.href;
  a.setAttribute('role', 'option');
  a.setAttribute('aria-selected', 'false');
  a.tabIndex = -1;
  const label = document.createElement('span');
  label.className = 'jump-item-label';
  label.textContent = r.label;
  const detail = document.createElement('span');
  detail.className = 'jump-item-detail';
  detail.textContent = r.detail;
  a.append(label, detail);
  return a;
}

export function initJump(): void {
  // No page around it (the offline copy, a test's empty page), or a browser
  // with no modal dialogs: nothing to start.
  const dialog = document.getElementById('jump-dialog') as HTMLDialogElement | null;
  const input = document.getElementById('jump-input') as HTMLInputElement | null;
  const list = document.getElementById('jump-list');
  const hint = document.getElementById('jump-hint');
  if (!dialog || !input || !list || !hint || typeof dialog.showModal !== 'function') return;

  const mac = isMac();
  const mod = mac ? '⌘' : 'Ctrl ';
  if (!mac) for (const k of Array.from(document.querySelectorAll('.jump-key'))) k.textContent = 'Ctrl K';
  // A touch screen has no arrow keys to name.
  const keysHint = window.matchMedia('(hover: none)').matches ? '' : `↑↓ to move · ↵ to open · ${mod}↵ in a new tab`;

  let options: HTMLAnchorElement[] = [];
  let active = -1;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inflight: AbortController | null = null;
  let asked = 0;
  /** The query the list on screen answers. */
  let shown: string | null = null;
  /** Enter pressed before the list caught up: open its first result (in a new tab when true). */
  let pendingOpen: boolean | null = null;

  const setHint = (text: string): void => {
    hint.textContent = text;
  };

  const setActive = (i: number, scroll: boolean): void => {
    if (options[active]) options[active]!.setAttribute('aria-selected', 'false');
    active = options.length ? (i + options.length) % options.length : -1;
    const el = options[active];
    if (el) {
      el.setAttribute('aria-selected', 'true');
      input.setAttribute('aria-activedescendant', el.id);
      if (scroll) el.scrollIntoView({ block: 'nearest' });
    } else input.removeAttribute('aria-activedescendant');
  };

  const draw = (res: JumpResponse): void => {
    list.textContent = '';
    options = [];
    active = -1;
    let group: HTMLElement | null = null;
    let kind: JumpKind | null = null;
    res.results.forEach((r, i) => {
      if (r.kind !== kind || !group) {
        kind = r.kind;
        const n = list.childElementCount;
        group = document.createElement('div');
        group.setAttribute('role', 'group');
        group.setAttribute('aria-labelledby', `jump-g-${n}`);
        const name = document.createElement('div');
        name.className = 'jump-group';
        name.id = `jump-g-${n}`;
        name.setAttribute('role', 'presentation');
        name.textContent = GROUP_NAMES[r.kind];
        group.append(name);
        list.append(group);
      }
      const el = optionEl(r, `jump-o-${i}`);
      options.push(el);
      group.append(el);
    });
    input.setAttribute('aria-expanded', options.length ? 'true' : 'false');
    setActive(0, false);
    list.scrollTop = 0;
    const typed = res.query.trim();
    if (!typed) setHint(options.length ? `Recent work. Type a name, pr:212 or a day such as dec 9.` : 'Type a name, pr:212 or a day such as dec 9.');
    else if (!options.length) setHint(`Nothing on the trail matches “${typed}”.`);
    else setHint(keysHint);
    shown = res.query;
    if (pendingOpen !== null && caughtUp()) {
      const newTab = pendingOpen;
      pendingOpen = null;
      if (options[0]) follow(options[0], newTab);
    }
  };

  /** The list on screen answers what's in the field now. */
  const caughtUp = (): boolean => timer === null && shown === input.value.slice(0, 200);

  const search = (): void => {
    if (timer) clearTimeout(timer);
    timer = null;
    inflight?.abort();
    const ctl = new AbortController();
    inflight = ctl;
    const n = ++asked;
    fetch(`/api/jump?q=${encodeURIComponent(input.value)}`, { signal: ctl.signal, headers: { Accept: 'application/json' } })
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json() as Promise<JumpResponse>;
      })
      .then((res) => {
        if (n === asked && dialog.open) draw(res);
      })
      .catch((err: unknown) => {
        if (ctl.signal.aborted || n !== asked) return;
        console.error('[tokentrail] jump search failed', err);
        list.textContent = '';
        options = [];
        setActive(-1, false);
        input.setAttribute('aria-expanded', 'false');
        setHint('Search isn’t answering: the dashboard may have stopped.');
      });
  };

  const open = (): void => {
    if (dialog.open) return;
    input.value = '';
    list.textContent = '';
    options = [];
    active = -1;
    shown = null;
    pendingOpen = null;
    setHint('');
    dialog.showModal();
    input.focus();
    search();
  };

  const close = (): void => {
    if (dialog.open) dialog.close();
  };
  // However it closes (Esc, the backdrop, a result): stop asking.
  dialog.addEventListener('close', () => {
    if (timer) clearTimeout(timer);
    timer = null;
    inflight?.abort();
    pendingOpen = null;
    input.setAttribute('aria-expanded', 'false');
  });

  /** Open a result: here, or in a new tab with ⌘/Ctrl. */
  function follow(el: HTMLAnchorElement, newTab: boolean): void {
    const href = el.getAttribute('href');
    if (!href) return;
    if (newTab) {
      window.open(href, '_blank', 'noopener');
      return;
    }
    close();
    go(href);
  }

  input.addEventListener('input', () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(search, DEBOUNCE_MS);
  });
  input.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      setActive(active + (e.key === 'ArrowDown' ? 1 : -1), true);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const newTab = e.metaKey || e.ctrlKey;
      const el = options[active];
      if (caughtUp()) {
        if (el) follow(el, newTab);
        return;
      }
      // Typed faster than the list: ask now, and open the first of what comes back.
      pendingOpen = newTab;
      if (timer) search();
    }
  });
  list.addEventListener('pointermove', (e) => {
    const el = e.target instanceof Element ? e.target.closest<HTMLAnchorElement>('.jump-item') : null;
    const i = el ? options.indexOf(el) : -1;
    if (i >= 0 && i !== active) setActive(i, false);
  });
  // Before the router's own click handler on the document: a plain click
  // closes the dialog first, so the page swaps in behind no modal.
  list.addEventListener('click', (e) => {
    const el = e.target instanceof Element ? e.target.closest<HTMLAnchorElement>('.jump-item') : null;
    if (!el || e.button !== 0 || e.shiftKey || e.altKey) return;
    if (e.metaKey || e.ctrlKey) return;
    e.preventDefault();
    follow(el, false);
  });
  // A click on the backdrop lands on the dialog itself; the panel fills the rest.
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog) close();
  });

  document.addEventListener('click', (e) => {
    const t = e.target instanceof Element ? e.target : null;
    if (t?.closest('[data-jump-open]')) {
      e.preventDefault();
      open();
    } else if (t?.closest('[data-jump-close]')) {
      e.preventDefault();
      close();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.isComposing) return;
    if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if (dialog.open) close();
      else open();
    } else if (e.key === '/' && !e.metaKey && !e.ctrlKey && !e.altKey && !dialog.open && !editable(e.target)) {
      e.preventDefault();
      open();
    }
  });

  // /#jump: open it, and take the fragment off so a reload doesn't again.
  const fromAddress = (): void => {
    if (location.hash !== '#jump') return;
    history.replaceState(history.state, '', location.pathname + location.search);
    open();
  };
  window.addEventListener('hashchange', fromAddress);
  fromAddress();
}
