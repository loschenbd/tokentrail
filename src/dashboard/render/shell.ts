import { SCOPE_LABELS, type SourceScope } from '../data/scoped-rollup.js';
import type { TrailHealth } from '../lib/trail-health.js';
import { html, join, raw, type SafeHtml } from '../ui/html.js';

// Which page this is. The four main sections are in the nav, Settings sits
// behind the gear and Welcome is in the footer; the deeper pages (feature,
// project, receipts) are placed by a breadcrumb trail instead.
export type ShellPage =
  | 'today' | 'spend' | 'findings' | 'limits' | 'settings' | 'welcome'
  | 'feature' | 'project' | 'receipt';

/** One step of a breadcrumb trail. The last step is the page itself. */
export type Crumb = { label: string; href?: string };

export type ShellOptions = {
  title: string;
  activeTab?: ShellPage;
  days: number;          // current time-window selection
  // Deeper pages: the trail from a main section down to this page.
  crumbs?: Crumb[];
  showDismissed?: boolean;
  // Harness scope for the Overview's source picker. `scope` is the current
  // selection; `scopes` is which sources have data (>= ['all']). Only rendered
  // on the Overview, and only when more than one source exists.
  scope?: SourceScope;
  scopes?: SourceScope[];
  // Page-only scripts from /static, loaded after dashboard.js.
  scripts?: string[];
  // Whether the ledger is keeping up, shown in the header. Absent: no dot.
  health?: TrailHealth | null;
};

type NavKey = 'today' | 'spend' | 'findings' | 'limits';

// The main sections, in order. Today is home: it's where a day starts.
const NAV: ReadonlyArray<{ key: NavKey; href: string; label: string }> = [
  { key: 'today', href: '/', label: 'Today' },
  { key: 'spend', href: '/spend', label: 'Spend' },
  { key: 'findings', href: '/findings', label: 'Findings' },
  { key: 'limits', href: '/limits', label: 'Limits' },
];

// Inline icons (currentColor, 22px): trusted markup.
const icon = (paths: string): SafeHtml =>
  raw(`<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`);
const ICONS: Record<NavKey | 'settings', SafeHtml> = {
  today: icon('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'),
  spend: icon('<path d="M3 3v18h18"/><path d="M7 14l3-4 3 3 4-6"/>'),
  findings: icon('<path d="M12 3l2.5 5.5L20 9l-4 4 1 6-5-3-5 3 1-6-4-4 5.5-.5z"/>'),
  limits: icon('<path d="M4 17a8 8 0 0 1 16 0"/><path d="M12 17l4-5"/><path d="M3 21h18"/>'),
  settings: icon('<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1"/>'),
};

// The Window selector shows only where it scopes what's on the page: Spend
// and the project and feature pages it leads to.
const WINDOWED: ReadonlySet<ShellPage> = new Set<ShellPage>(['spend', 'feature', 'project']);

/** The header's trail-health readout: a dot, and its words beside it on wider screens. */
function healthBadge(health: TrailHealth | null | undefined): SafeHtml | null {
  if (!health) return null;
  return html`<span class="trail-health" data-state="${health.state}" role="status" title="${health.detail ?? health.label}"><span class="health-dot" aria-hidden="true"></span><span class="health-label">${health.label}</span></span>`;
}

/** "atlas · Tokentrail" or "Tokentrail · Spend" → the page's own name. */
function pageName(title: string): string {
  return title.replace(/ · Tokentrail$/, '').replace(/^Tokentrail · /, '');
}

function filters(opts: ShellOptions): SafeHtml | null {
  const page = opts.activeTab;
  const showWindow = page !== undefined && WINDOWED.has(page);
  // Source picker: Spend only, and only when there's more than one harness
  // to pick between. 'all' is always first. Each selector carries the other's
  // current value as a hidden field so switching one keeps the other.
  const scope = opts.scope ?? 'all';
  const scopes = opts.scopes ?? ['all'];
  const showSource = page === 'spend' && scopes.length > 1;
  if (!showWindow && !showSource) return null;

  const selected = (on: boolean) => raw(on ? ' selected' : '');
  const source = showSource && html`<form method="get" class="range-form source-form">
      <label class="label" for="source">Source</label>
      <input type="hidden" name="days" value="${opts.days}">
      <select id="source" name="source" onchange="this.form.submit()">${scopes.map(
        (s) => html`<option value="${s}"${selected(s === scope)}>${SCOPE_LABELS[s]}</option>`,
      )}</select>
    </form>`;
  const window = showWindow && html`<form method="get" class="range-form">
      <label class="label" for="days">Window</label>
      ${showSource && html`<input type="hidden" name="source" value="${scope}">`}
      <select id="days" name="days" onchange="this.form.submit()">${[7, 30, 90, 365].map(
        (d) => html`<option value="${d}"${selected(d === opts.days)}>${d === 365 ? 'all' : `${d}d`}</option>`,
      )}</select>
    </form>`;
  return html`<div class="page-filters">${source}${window}</div>`;
}

function breadcrumbs(crumbs: Crumb[] | undefined): SafeHtml | null {
  if (!crumbs?.length) return null;
  const last = crumbs.length - 1;
  const items = crumbs.map((c, i) =>
    i < last && c.href
      ? html`<li><a href="${c.href}">${c.label}</a></li>`
      : html`<li${raw(i === last ? ' aria-current="page"' : '')}>${c.label}</li>`,
  );
  return html`<nav class="crumbs" aria-label="Breadcrumb"><ol>${items}</ol></nav>`;
}

export function renderShell(opts: ShellOptions, body: string): string {
  const page = opts.activeTab;
  const current = (key: ShellPage) => raw(page === key ? ' aria-current="page"' : '');
  const active = (key: ShellPage) => (page === key ? ' active' : '');

  const topNav = html`<nav class="nav-tabs" aria-label="Main">
      ${join(NAV.map((n) => html`<a class="nav-tab${active(n.key)}" href="${n.href}"${current(n.key)}>${n.label}</a>`), '\n      ')}
    </nav>`;
  const gear = html`<a class="nav-gear${active('settings')}" href="/settings" aria-label="Settings" title="Settings"${current('settings')}>${ICONS.settings}</a>`;
  // Phones: the same four sections in a bottom bar, with Settings as a fifth.
  const bottomItems = [...NAV, { key: 'settings' as const, href: '/settings', label: 'Settings' }];
  const bottomNav = html`<nav class="bottom-nav" aria-label="Main">
      ${join(
        bottomItems.map((n) => html`<a class="bottom-nav-item${active(n.key)}" href="${n.href}"${current(n.key)}>${ICONS[n.key]}<span>${n.label}</span></a>`),
        '\n      ',
      )}
    </nav>`;

  const crumbs = breadcrumbs(opts.crumbs);
  const pageFilters = filters(opts);
  const pageBar = (crumbs || pageFilters) && html`<div class="page-bar">${crumbs}${pageFilters}</div>`;
  // One h1 per page. Pages that draw their own keep it; the rest get their
  // name as a heading for screen readers. Their cards already show it.
  const heading = /<h1[\s>]/.test(body) ? null : html`<h1 class="sr-only">${pageName(opts.title)}</h1>`;

  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<title>${opts.title}</title>
<script>
// Apply the saved theme before first paint so there's no light-mode flash on
// a dark-preferred load. No stored choice = fall through to the CSS
// prefers-color-scheme default.
(function(){try{var t=localStorage.getItem('tt-theme');if(t==='dark'||t==='light')document.documentElement.setAttribute('data-theme',t);}catch(e){}})();
</script>
<link rel="icon" type="image/svg+xml" href="/static/favicon.svg">
<link rel="icon" type="image/png" href="/static/logo.png">
<link rel="apple-touch-icon" href="/static/logo.png">
<link rel="manifest" href="/manifest.webmanifest">
<meta name="theme-color" content="#f3f1eb" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#1a1917" media="(prefers-color-scheme: dark)">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="default">
<meta name="apple-mobile-web-app-title" content="Tokentrail">
<link rel="stylesheet" href="/static/fonts.css">
<link rel="stylesheet" href="/static/uPlot.min.css">
<link rel="stylesheet" href="/static/dashboard.css">
</head>
<body${raw(opts.showDismissed ? ' data-show-dismissed="1"' : '')}>
<a class="skip-link" href="#main">Skip to content</a>
<header class="header">
  <div class="header-left">
    <a class="brand-link" href="/">
      <img class="brand-mark" src="/static/logo.png" alt="" width="36" height="36">
      <span class="brand">Tokentrail</span>
    </a>
    <span class="brand-tag">· the trail so far</span>
  </div>
  <div class="header-center">${topNav}</div>
  <div class="header-right">${healthBadge(opts.health)}${gear}</div>
</header>
<main id="main">${pageBar}${heading}${raw(body)}</main>
<footer class="site-footer"><a href="/welcome"${current('welcome')}>Welcome and setup</a></footer>
${bottomNav}
<script src="/static/uPlot.iife.min.js"></script>
<script src="/static/dashboard.js"></script>
${(opts.scripts ?? []).map((name) => html`<script src="/static/${name}"></script>`)}
<script>if('serviceWorker' in navigator){window.addEventListener('load',function(){navigator.serviceWorker.register('/sw.js').catch(function(){});});}</script>
</body>
</html>`.toString();
}

// The escaping helpers live with the html template in ../ui/html.ts; these
// re-exports keep the renderers' existing imports working.
export { escapeHtml, jsonForScriptTag } from '../ui/html.js';
