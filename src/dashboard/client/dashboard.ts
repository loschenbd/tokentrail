// Every dashboard page: links that carry the window, receipts, the feature
// activity chart, tooltips, Running now, the theme control and anomaly
// actions. Page-specific bundles (session-trail, settings, trail-map) load
// after this one.
import { featureChartSvg, featureDaysHtml, featureLegendHtml, isFeatureChart } from '../ui/feature-activity-svg.js';
import { escapeHtml } from '../ui/html.js';
import { initChartTips } from './chart-tip.js';
import { liftDomBands } from './palette.js';
import type { FeatureActivityPayload, HourBurnPayload } from './payload-types.js';
import { cssVar } from './theme.js';

function main(): void {
  // One tooltip for every chart's marks: hover, tap and keyboard.
  initChartTips();
  // Keep the chosen window (?days=) when following a link to a feature or a
  // project; without it a 90-day view's links opened 30-day pages, and an
  // older feature looked missing. Rewritten at click time so links drawn
  // later (chart tooltips) carry it too.
  const windowDays = new URLSearchParams(location.search).get('days');
  function withWindow(href: string): string;
  function withWindow(href: string | null): string | null;
  function withWindow(href: string | null): string | null {
    if (!windowDays || !href) return href;
    let url: URL;
    try { url = new URL(href, location.origin); } catch (e) { return href; }
    if (url.origin !== location.origin || !/^\/(feature|project)\//.test(url.pathname) || url.searchParams.has('days')) return href;
    url.searchParams.set('days', windowDays);
    return url.pathname + url.search + url.hash;
  }
  function carryWindow(e: MouseEvent): void {
    const a = e.target instanceof Element ? e.target.closest('a[href]') : null;
    if (!a) return;
    const href = a.getAttribute('href');
    const next = withWindow(href);
    if (next !== href && next) a.setAttribute('href', next);
  }
  document.addEventListener('click', carryWindow, true);
  document.addEventListener('auxclick', carryWindow, true);

  // Costs open their receipts. A cost inside a row that is itself a link is a
  // span (links can't nest), routed here. Either way the row's own handlers
  // (expand, legend focus) stay out of the click.
  function openReceipt(e: MouseEvent | KeyboardEvent, el: Element): void {
    const href = el.getAttribute('data-receipt');
    if (!href) return;
    e.preventDefault();
    if (e.metaKey || e.ctrlKey) window.open(href, '_blank', 'noopener');
    else window.location.href = href;
  }
  document.addEventListener('click', (e) => {
    const el = e.target instanceof Element ? e.target.closest('[data-receipt]') : null;
    if (!el) return;
    e.stopPropagation();
    if (el.tagName !== 'A') openReceipt(e, el);
  }, true);
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const el = e.target instanceof Element && e.target.matches('span[data-receipt]') ? e.target : null;
    if (!el) return;
    e.stopPropagation();
    openReceipt(e, el);
  }, true);

  // Cost & activity on a feature page (ui/feature-activity-svg.ts draws it):
  // a daily chart for five active days or more, else a list of the days. The
  // server already drew one; the chart is drawn again at the element's real
  // width, and again whenever that width changes. Its marks carry data-tip,
  // so chart-tip.ts shows them on hover, tap and the arrow keys.
  function renderFeatureActivity(): void {
    const node = document.getElementById('feature-activity');
    const dataNode = document.getElementById('feature-activity-data');
    if (!node || !dataNode) return;
    let payload: FeatureActivityPayload | null;
    try { payload = JSON.parse(dataNode.textContent || 'null'); } catch (e) { return; }
    if (!payload || !Array.isArray(payload.dailySeries)) return;
    const p: FeatureActivityPayload = { ...payload, events: Array.isArray(payload.events) ? payload.events : [] };
    if (isFeatureChart(p)) renderFeatureChart(node, p);
    else renderFeatureDaysList(node, p);
  }

  function renderFeatureDaysList(node: HTMLElement, p: FeatureActivityPayload): void {
    node.innerHTML = featureDaysHtml(p);
  }

  function renderFeatureChart(node: HTMLElement, p: FeatureActivityPayload): void {
    let drawnAt = 0;
    const draw = () => {
      const w = Math.round(node.getBoundingClientRect().width);
      if (w <= 0 || w === drawnAt) return;
      drawnAt = w;
      node.innerHTML = featureChartSvg(p, w) + featureLegendHtml(p);
    };
    draw();
    let frame = 0;
    window.addEventListener('resize', () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(draw);
    });
  }

  // Position a body-appended fixed tip near its target rect: centered
  // horizontally (viewport-clamped), above the target — flipped below it
  // when the viewport top would clip the tip. Measure after display:flex.
  function positionChartTip(tip: HTMLElement, rect: DOMRect): void {
    const x = Math.max(8, Math.min(
      rect.left + rect.width / 2 - tip.offsetWidth / 2,
      window.innerWidth - tip.offsetWidth - 8,
    ));
    const above = rect.top - tip.offsetHeight - 6;
    tip.style.left = x + 'px';
    tip.style.top = (above >= 8 ? above : rect.bottom + 6) + 'px';
  }

  // Honest-state reasons (render/honest.ts): one shared tip for every
  // [data-why], on hover, keyboard focus, or a tap. A tap on a marker that
  // isn't inside a link toggles its tip; inside a link the tap still follows
  // the link (the page it opens explains in full).
  let whyTip: HTMLDivElement | null = null;
  let whyOpen: Element | null = null;
  function showWhy(el: Element): void {
    if (!whyTip) {
      whyTip = document.createElement('div');
      whyTip.className = 'chart-tooltip why-tip';
      whyTip.setAttribute('role', 'tooltip');
      whyTip.style.display = 'none';
      document.body.appendChild(whyTip);
    }
    whyTip.textContent = el.getAttribute('data-why') || '';
    whyTip.style.display = 'block';
    positionChartTip(whyTip, el.getBoundingClientRect());
    whyOpen = el;
  }
  function hideWhy(): void {
    if (whyTip) whyTip.style.display = 'none';
    whyOpen = null;
  }
  // Touch taps also fire mouseover and focus; let the tap alone decide there.
  let whyTouch = false;
  document.addEventListener('pointerdown', (e) => { whyTouch = e.pointerType !== 'mouse'; }, true);
  document.addEventListener('keydown', () => { whyTouch = false; }, true);
  const whyTarget = (e: Event) => (e.target instanceof Element ? e.target.closest('[data-why]') : null);
  document.addEventListener('mouseover', (e) => {
    const el = whyTarget(e);
    if (el && !whyTouch) showWhy(el);
  });
  document.addEventListener('mouseout', (e) => {
    const el = whyTarget(e);
    if (el && !whyTouch && !(e.relatedTarget instanceof Node && el.contains(e.relatedTarget))) hideWhy();
  });
  document.addEventListener('focusin', (e) => {
    if (whyTouch) return;
    const el = whyTarget(e);
    if (el) showWhy(el); else hideWhy();
  });
  document.addEventListener('focusout', () => { if (!whyTouch) hideWhy(); });
  document.addEventListener('click', (e) => {
    const el = whyTarget(e);
    if (!el) { hideWhy(); return; }
    if (!whyTouch || el.closest('a')) return;
    e.preventDefault();
    if (whyOpen === el) hideWhy(); else showWhy(el);
  });
  window.addEventListener('scroll', hideWhy, { passive: true });

  // Hour-bar tooltips (Today page). Payload: [{hour, usd, projects:[{name,usd,color}]}].
  // One shared body-level singleton,
  // pointer-events:none via .chart-tooltip, display-before-measure,
  // viewport-clamped. Zero-spend hours are absent from the payload and
  // get no listeners.
  let hourTip: HTMLDivElement | null = null;
  function ensureHourTip(): HTMLDivElement {
    if (!hourTip) {
      hourTip = document.createElement('div');
      hourTip.className = 'chart-tooltip hour-tooltip';
      hourTip.style.display = 'none';
      document.body.appendChild(hourTip);
    }
    return hourTip;
  }

  function renderHourBarTips(): void {
    const dataNode = document.getElementById('hour-burn-data');
    if (!dataNode) return;
    let payload: HourBurnPayload | null;
    try { payload = JSON.parse(dataNode.textContent || 'null'); } catch (e) { return; }
    if (!Array.isArray(payload)) return;
    const byHour = new Map(payload.map((h) => [h.hour, h]));
    const MAX_ROWS = 6;

    document.querySelectorAll<HTMLElement>('.hour-bar[data-hour]').forEach((bar) => {
      const entry = byHour.get(Number(bar.dataset.hour));
      if (!entry || !(entry.usd > 0)) return;
      bar.addEventListener('mouseenter', () => {
        const tip = ensureHourTip();
        const hh = String(entry.hour).padStart(2, '0');
        const next = String((entry.hour + 1) % 24).padStart(2, '0');
        const projects = Array.isArray(entry.projects) ? entry.projects : [];
        const rows = projects.slice(0, MAX_ROWS).map((p) => {
          const usd = Number(p.usd) || 0;
          return `<div class="hour-tip-row">` +
            `<span class="swatch" style="background:${esc(p.color || cssVar('--color-swatch-fallback','#a8a29a'))}"></span>` +
            `<span class="name">${esc(p.name || '')}</span>` +
            `<span class="amt">$${usd < 1 ? usd.toFixed(2) : usd.toFixed(0)}</span>` +
            `</div>`;
        });
        if (projects.length > MAX_ROWS) {
          rows.push(`<div class="hour-tip-row hour-tip-more">+${projects.length - MAX_ROWS} more</div>`);
        }
        tip.innerHTML =
          `<div class="hour-tip-head">${hh}:00–${next}:00 · $${entry.usd.toFixed(2)}</div>` + rows.join('');
        // Display before measuring — offsetWidth is 0 while display:none.
        tip.style.display = 'flex';
        positionChartTip(tip, bar.getBoundingClientRect());
      });
      bar.addEventListener('mouseleave', () => {
        if (hourTip) hourTip.style.display = 'none';
      });
    });
  }

  // Text and attribute escaping (ui/html.ts); takes numbers too.
  function esc(s: unknown): string {
    return escapeHtml(String(s));
  }
  function niceTicks(min: number, max: number, n: number): number[] {
    const range = max - min;
    const step = Math.pow(10, Math.floor(Math.log10(range / n)));
    const err = (n / range) * step;
    const mult = err <= 0.15 ? 10 : err <= 0.35 ? 5 : err <= 0.75 ? 2 : 1;
    const niceStep = mult * step;
    const ticks: number[] = [];
    for (let v = Math.ceil(min / niceStep) * niceStep; v <= max; v += niceStep) ticks.push(v);
    return ticks;
  }

  function niceTimeTicks(minMs: number, maxMs: number, n: number): number[] {
    const span = maxMs - minMs;
    const dayMs = 86400000;
    // pick a stride in days
    const candidates = [1, 2, 5, 7, 14, 30, 60, 90, 180, 365];
    const stride = candidates.find((d) => span / (d * dayMs) <= n) || 365;
    const ticks: number[] = [];
    const startDay = Math.ceil(minMs / dayMs) * dayMs;
    for (let t = startDay; t <= maxMs; t += stride * dayMs) ticks.push(t);
    return ticks;
  }

  function fmtTickDate(ms: number): string {
    const d = new Date(ms);
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }

  function setupRowExpanders(): void {
    document.querySelectorAll('[data-expand-target]').forEach((row) => {
      row.addEventListener('click', (e) => {
        if (e.target instanceof Element && e.target.closest('a, [data-receipt]')) return;
        const targetId = row.getAttribute('data-expand-target');
        if (!targetId) return;
        const target = document.getElementById(targetId);
        if (target) target.classList.toggle('open');
      });
    });
  }

  function setupClusterJumps(): void {
    document.querySelectorAll<HTMLElement>('[data-cluster-sessions]').forEach((row) => {
      row.addEventListener('click', () => {
        const ids = (row.getAttribute('data-cluster-sessions') || '').trim().split(/\s+/);
        if (!ids.length) return;
        const first = document.getElementById(ids[0]!);
        if (!first) return;
        const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        first.scrollIntoView({ behavior: still ? 'auto' : 'smooth', block: 'center' });
        first.classList.add('flash');
        setTimeout(() => first.classList.remove('flash'), 1200);
      });
      row.style.cursor = 'pointer';
    });
  }

  function wireInferMainlineCta(btn: HTMLButtonElement | null, status: HTMLElement | null): void {
    if (!btn || !status) return;
    const original = btn.innerHTML;
    btn.addEventListener('click', () => {
      btn.disabled = true;
      btn.textContent = 'Running…';
      status.hidden = false;
      status.innerHTML = 'Starting…';
      const evt = new EventSource('/api/infer-mainline/stream');
      let lastCurrent = 0;
      let lastTotal = 0;
      evt.addEventListener('start', (e: MessageEvent<string>) => {
        const d = JSON.parse(e.data);
        status.innerHTML = `Retrying ${d.retriedSessions || 0} stuck sessions…`;
      });
      evt.addEventListener('progress', (e: MessageEvent<string>) => {
        const p = JSON.parse(e.data);
        lastCurrent = p.current; lastTotal = p.total;
        const t = (p.title || '(untitled)').slice(0, 60);
        const verb = p.action === 'skip' ? 'skipping' : p.action === 'llm' ? 'LLM' : 'rules';
        status.innerHTML = `Session <b>${p.current}/${p.total}</b> · ${verb}<br><span class="muted">${t}</span>`;
      });
      evt.addEventListener('rollup', () => { status.innerHTML = `Re-rolling up ${lastTotal || ''} sessions…`; });
      evt.addEventListener('done', (e: MessageEvent<string>) => {
        const d = JSON.parse(e.data);
        const s = d.summary || {};
        status.innerHTML = `Retried ${d.retriedSessions || 0}, relabeled ${s.sessionsRelabeled || 0} sessions (${s.eventsRelabeled || 0} events). Reloading…`;
        evt.close();
        setTimeout(() => location.reload(), 800);
      });
      // The server sends its own 'error' events with a message; a dropped or
      // refused connection fires a plain Event with no data.
      evt.addEventListener('error', (e: Event) => {
        try {
          const raw = e instanceof MessageEvent ? (e.data as string | undefined) : undefined;
          const d = raw ? JSON.parse(raw) : null;
          if (d && d.message) status.textContent = 'Error: ' + d.message;
          else if (lastCurrent > 0) status.textContent = `Connection dropped at session ${lastCurrent}/${lastTotal}. Reload and try again.`;
          // Refused before the stream opened — most likely a 403 (no edit session).
          else status.textContent = 'Could not start. Edits need your own session — open the dashboard from the menu-bar app, or run `tokentrail dashboard`.';
        } catch { /* ignore */ }
        evt.close();
        btn.disabled = false;
        btn.innerHTML = original;
      });
    });
  }

  function wireProjectUnattCta(): void {
    const btn = document.querySelector<HTMLButtonElement>('.project-page [data-project-cta]');
    if (!btn) return;
    const parent = btn.parentElement;
    const status = parent ? parent.querySelector<HTMLElement>('.unatt-cta-status') : null;
    wireInferMainlineCta(btn, status);
  }

  document.addEventListener('DOMContentLoaded', () => {
    renderFeatureActivity();

    // Generic expand/collapse for any folded tail (features list, branch table).
    document.querySelectorAll('[data-tail-toggle]').forEach((btn) => {
      const body = btn.nextElementSibling;
      if (!body) return;
      const label = btn.querySelector('.tail-toggle-label');
      const caret = btn.querySelector('.tail-toggle-caret');
      const collapsedLabel = label ? label.textContent : '';
      btn.addEventListener('click', () => {
        const willOpen = body.hasAttribute('hidden');
        body.toggleAttribute('hidden');
        btn.setAttribute('aria-expanded', String(willOpen));
        if (label) label.textContent = willOpen ? 'Collapse' : collapsedLabel;
        if (caret) caret.textContent = willOpen ? '⌄' : '›';
      });
    });

    renderHourBarTips();
    setupRowExpanders();
    setupClusterJumps();
    wireProjectUnattCta();
    liftDomBands();   // after all swatch/sub-bar rendering; lifts hues on dark
    startRunningNow();
  });

  // "Running now": tick each cache countdown every second, and fetch the card
  // again each minute so sessions that start or stop show up without a reload.
  function startRunningNow(): void {
    const found = document.getElementById('running-slot');
    if (!found) return;
    const slot: HTMLElement = found;
    function fmt(ms: number): string {
      const s = Math.ceil(ms / 1000);
      return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0') + ' left';
    }
    function tick() {
      slot.querySelectorAll('[data-expires]').forEach(function (el) {
        const left = Date.parse(el.getAttribute('data-expires') ?? '') - Date.now();
        const row = el.closest<HTMLElement>('.rn-row');
        // The bar is what's left of the cache's lifetime; the last minute
        // turns it to the warning ink.
        const bar = row ? row.querySelector<HTMLElement>('.rn-bar i') : null;
        const ttl = row ? Number(row.dataset.ttlMs) : NaN;
        if (left > 0 && !(row && row.classList.contains('rn-lapsed'))) {
          el.textContent = fmt(left);
          if (bar && ttl > 0) bar.style.setProperty('--p', Math.min(100, (left / ttl) * 100).toFixed(1) + '%');
          if (row) row.classList.toggle('rn-soon', left < 60000);
        } else {
          el.textContent = 'lapsed';
          if (bar) bar.style.setProperty('--p', '0%');
          if (row) { row.classList.add('rn-lapsed'); row.classList.remove('rn-soon'); }
        }
      });
    }
    tick();
    setInterval(tick, 1000);
    setInterval(function () {
      if (document.hidden) return;
      fetch('/fragment/running', { credentials: 'same-origin' })
        .then(function (r) { return r.ok ? r.text() : null; })
        .then(function (html) { if (html !== null) { slot.innerHTML = html; tick(); } })
        .catch(function () { /* keep the last card */ });
    }, 60000);
  }

  // Theme preference. Stored in localStorage as 'system' | 'light' | 'dark'.
  // The inline <head> script applies light/dark before first paint; 'system'
  // (or absent) leaves no data-theme so the CSS follows prefers-color-scheme.
  // The control lives on the Settings page (Appearance) — there is no header
  // toggle. applyTheme also rebuilds any chart that bakes its colours into a
  // canvas (the session trail registers window.__ttRerenderChart).
  function applyTheme(pref: string): void {
    const root = document.documentElement;
    if (pref === 'light' || pref === 'dark') root.setAttribute('data-theme', pref);
    else root.removeAttribute('data-theme');   // 'system' → follow the OS
    try { localStorage.setItem('tt-theme', pref); } catch (err) { /* private mode */ }
    if (window.__ttRerenderChart) window.__ttRerenderChart();
    liftDomBands();   // recolor server/JS band swatches + sub-bars for the new theme
  }

  // Wire the Settings appearance radios (present only on /settings): reflect the
  // stored preference and apply changes live.
  (function wireThemeControl() {
    const radios = document.querySelectorAll<HTMLInputElement>('input[name="theme-pref"]');
    if (!radios.length) return;
    let stored = 'system';
    try { stored = localStorage.getItem('tt-theme') || 'system'; } catch (e) { /* ignore */ }
    if (stored !== 'light' && stored !== 'dark') stored = 'system';
    radios.forEach((r) => {
      r.checked = r.value === stored;
      r.addEventListener('change', () => { if (r.checked) applyTheme(r.value); });
    });
  })();

  // In 'system' mode a live OS light/dark flip recolors the CSS on its own, but
  // a canvas chart bakes its colours, so rebuild it when the OS theme changes.
  try {
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', function () {
      let pref = 'system';
      try { pref = localStorage.getItem('tt-theme') || 'system'; } catch (e) { /* ignore */ }
      if (pref !== 'light' && pref !== 'dark') {
        if (window.__ttRerenderChart) window.__ttRerenderChart();
        liftDomBands();
      }
    });
  } catch (e) { /* older Safari lacks addEventListener on MediaQueryList */ }

  // Finding actions on Findings: dismiss, restore and snooze one finding,
  // mute or unmute its kind. Delegated handler so we don't need to re-bind
  // after server-rendered re-renders.
  document.addEventListener('click', async function (e) {
    const btn = e.target instanceof Element ? e.target.closest<HTMLButtonElement>('.anomaly-action') : null;
    if (!btn) return;
    // A row on the Findings page, or a finding in Today's rail.
    const row = btn.closest<HTMLElement>('[data-anomaly-id]');
    if (!row) return;
    const id = row.dataset.anomalyId;
    const action = btn.dataset.action;
    const url = !id ? null
      : action === 'dismiss' || action === 'restore' || action === 'snooze'
        ? '/api/anomalies/' + encodeURIComponent(id) + '/' + action
        : (action === 'mute' || action === 'unmute') && btn.dataset.kind
          ? '/api/anomaly-kinds/' + encodeURIComponent(btn.dataset.kind) + '/' + action
          : null;
    if (!url) return;

    btn.disabled = true;
    try {
      const res = await fetch(url, { method: 'POST' });
      // 204: state flipped. 409: another tab already flipped it — treat as
      // success so the visual state catches up rather than nagging the user.
      if (!res.ok && res.status !== 409) throw new Error(res.status === 403 ? 'forbidden' : 'HTTP ' + res.status);

      // Set aside while set-aside rows are hidden: fade the row out.
      // Anything else (a restore, a mute, which changes every row of its
      // kind, or a set-aside row that stays listed with new buttons): let
      // the server draw the page again.
      const showDismissed = document.body.dataset.showDismissed === '1';
      if (!showDismissed && (action === 'dismiss' || action === 'snooze')) {
        row.style.transition = 'opacity 200ms';
        row.style.opacity = '0';
        setTimeout(function () { row.remove(); }, 200);
        return;
      }
      location.reload();
    } catch (err) {
      btn.disabled = false;
      // Inline ephemeral error message next to the button. Guard against a
      // detached button (e.g. the row was removed between click and rejection).
      const parent = btn.parentElement;
      if (parent) {
        const errSpan = document.createElement('span');
        errSpan.className = 'anomaly-error';
        errSpan.textContent = err instanceof Error && err.message === 'forbidden'
          ? ' (needs your session — open the dashboard from the menu bar)'
          : ' (failed — try again)';
        parent.appendChild(errSpan);
        setTimeout(function () { errSpan.remove(); }, 4000);
      }
    }
  });
}

main();
