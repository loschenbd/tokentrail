// Every dashboard page: links that carry the window, receipts, the Overview
// trend chart, burn-path sub-bars, tooltips, Running now, the theme control
// and anomaly actions. Page-specific bundles (session-trail, settings,
// trail-map) load after this one.
import { shadeForFeature } from '../lib/feature-colors.js';
import { escapeHtml } from '../ui/html.js';
import { darkFor, liftDomBands } from './palette.js';
import type { BurnPathsPayload, FeatureActivityPayload, HourBurnPayload, TrendPayload } from './payload-types.js';
import { cssVar, isDark } from './theme.js';

function main(): void {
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

  // The trend chart's node carries its live uPlot so a re-render can tear it
  // down first.
  type ChartNode = HTMLElement & { __uplot?: uPlot | null };

  function renderTrend(): void {
    const node = document.getElementById('trend-chart') as ChartNode | null;
    const dataNode = document.getElementById('trend-data');
    if (!node || !dataNode || typeof uPlot === 'undefined') return;
    // Narrowed copy for the hoisted function declarations below, which don't
    // see the null check above.
    const chartNode: ChartNode = node;
    // Re-entrant: a theme toggle calls renderTrend again to recolor axes/grid.
    // Tear down the prior uPlot (it owns appended canvas + a resize listener)
    // before rebuilding, or they'd stack.
    if (node.__uplot) { try { node.__uplot.destroy(); } catch (e) { /* noop */ } node.__uplot = null; }
    node.innerHTML = '';
    let payload: TrendPayload | null;
    try { payload = JSON.parse(dataNode.textContent || 'null'); } catch (e) { return; }
    if (!payload || !Array.isArray(payload.days) || payload.days.length === 0) {
      node.innerHTML = '<div class="muted" style="padding:24px;text-align:center">No data in window.</div>';
      return;
    }
    const days = payload.days;
    // Read project-first payload (Task 3). Ignore any legacy `features` key.
    const projects = payload.projects || [];
    if (projects.length === 0) {
      node.innerHTML = '<div class="muted" style="padding:24px;text-align:center">No data in window.</div>';
      return;
    }

    // In dark mode, every colour the chart paints (bands, tooltip swatches,
    // feature shades) goes through `lift`, the same darkFor that liftDomBands
    // applies to the DOM swatches, so chart and page always match. Re-runs on
    // toggle (renderTrend is re-entrant).
    const dark = isDark();
    const lift = (c: string) => (dark ? darkFor(c) : c);

    // Server-resolved LIGHT project colours, the base for feature shades.
    const rawProjectColors = payload.projectColors || {};
    for (const p of projects) p.color = lift(p.color);
    // Feature dots in the tooltip take the same path as the burn-path
    // sub-bars: shade the server-resolved LIGHT project colour, then swap for
    // dark. So the two always match. (This used to be a hand-copied twin that
    // had drifted to a wider ±18 spread.)
    function colorForFeatureInProject(projectKey: string, featureKey: string): string {
      const base = rawProjectColors[projectKey];
      if (!base) return cssVar('--color-swatch-fallback', '#a8a29a');
      return lift(shadeForFeature(base, featureKey));
    }

    // Stack order: bottom first (lowest stackPosition = largest project = bottom of stack).
    type Project = TrendPayload['projects'][number];
    const stackOrder = projects.slice().sort((a, b) => a.stackPosition - b.stackPosition);
    const xs = days.map((d) => new Date(d.date + 'T00:00:00').getTime() / 1000);

    // Per-series cumulative ys (each series carries the running sum up to its band, inclusive).
    const seriesYs = stackOrder.map((_proj, idx) => {
      return days.map((d) => {
        let sum = 0;
        for (let i = 0; i <= idx; i++) sum += d.bands[stackOrder[i]!.key] || 0;
        return sum;
      });
    });

    const tooltip = document.createElement('div');
    tooltip.className = 'chart-tooltip';
    tooltip.style.display = 'none';
    node.style.position = 'relative';
    node.appendChild(tooltip);

    function fmtDate(unixSec: number): string {
      return new Date(unixSec * 1000).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
    }
    function hexToRgba(hex: string, alpha: number): string {
      const m = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
      if (!m) return hex;
      return `rgba(${parseInt(m[1],16)},${parseInt(m[2],16)},${parseInt(m[3],16)},${alpha})`;
    }

    // Helper: determine which project band (if any) the y-value falls into at a given x-index.
    function hitBand(yVal: number, idx: number): Project | null {
      for (let i = 0; i < stackOrder.length; i++) {
        const bandTop = seriesYs[i]![idx]!;
        const bandBot = i === 0 ? 0 : seriesYs[i - 1]![idx]!;
        if (yVal >= bandBot && yVal <= bandTop) return stackOrder[i];
      }
      return null;
    }

    // Build tooltip HTML.
    // Top block: per-project $ totals for the hovered day, sorted $ desc.
    // Bottom block (only when activeProjectKey is a real project): up to 3 feature rows
    //   for that project on that day, with clickable <a> links.
    function renderTooltip(idx: number, activeProjectKey: string | null): string {
      const day = days[idx];
      if (!day || day.total === 0) {
        return `<div class="chart-tooltip-header">${esc(fmtDate(xs[idx]!))}</div>`;
      }
      const perProject = Object.entries(day.bands)
        .filter(([, usd]) => usd > 0)
        .sort((a, b) => b[1] - a[1])
        .map(([key, usd]) => {
          const proj = stackOrder.find((p) => p.key === key);
          const color = proj ? proj.color : cssVar('--color-swatch-fallback','#a8a29a');
          const name = proj ? proj.name : key;
          const activeCls = key === activeProjectKey ? ' chart-tooltip-row--active' : '';
          return `<div class="chart-tooltip-row${activeCls}"><span class="swatch" style="background:${esc(color)}"></span>${esc(name)}<span class="amt">${fmtUsd(usd)}</span></div>`;
        }).join('');

      // Bottom block skips when the active project has ≤1 feature — that case
      // would just duplicate the top row's total, adding no information.
      let bottom = '';
      if (activeProjectKey && activeProjectKey !== '__other__') {
        const active = stackOrder.find((p) => p.key === activeProjectKey);
        const feats = (day.featureBands && day.featureBands[activeProjectKey]) || {};
        const entries = Object.entries(feats)
          .filter(([, usd]) => usd > 0)
          .sort((a, b) => b[1] - a[1]);
        if (entries.length > 1) {
          const shown = entries.slice(0, 3);
          const more = entries.length - shown.length;
          const rows = shown.map(([key, usd]) => {
            if (key === '__unattributed__') {
              return `<div class="chart-tooltip-row chart-tooltip-row--unatt"><span class="swatch swatch--striped"></span>unattributed<span class="amt">${fmtUsd(usd)}</span></div>`;
            }
            return `<a class="chart-tooltip-row chart-tooltip-link" href="/feature/${encodeURIComponent(key)}"><span class="swatch" style="background:${esc(colorForFeatureInProject(activeProjectKey, key))}"></span>${esc(key)}<span class="amt">${fmtUsd(usd)}</span></a>`;
          }).join('');
          const label = active ? `${active.name}'s features` : `${activeProjectKey}'s features`;
          bottom = `<div class="chart-tooltip-subhead">${esc(label)}</div>${rows}${more > 0 ? `<div class="chart-tooltip-more">+ ${more} more</div>` : ''}`;
        }
      }
      return `<div class="chart-tooltip-header">${esc(fmtDate(xs[idx]!))}</div><div class="chart-tooltip-label">Projects</div><div class="chart-tooltip-rows">${perProject}</div>${bottom}`;
    }

    // uPlot series + bands wiring.
    // series[0] is the x-axis pseudo-series. Real series start at 1.
    // Trend chart uses solid hex fills only (no stripes — makeStripePattern lives on in Task 5/6).
    // stroke/fill are FUNCTIONS so hover isolation re-resolves them per
    // draw: when a project is active (legend hover or cursor inside its
    // band), every other band ghosts to low opacity in place.
    let activeKey: string | null = null;
    const colorByKey: Record<string, string> = {};
    stackOrder.forEach((proj) => { colorByKey[proj.key] = proj.color; });
    // Fills/strokes are FUNCTIONS of activeKey. uPlot re-resolves them via its
    // internal cacheStrokeFill on setData/setSize (e.g. a mobile-layout resize),
    // so those paths recompute the focus effect correctly instead of reverting
    // to a static default. Plain redraw() does NOT re-run them — the drawClear
    // hook (applyFocusFills) covers that path. Between the two, no uPlot redraw
    // can clobber the effect. When a project is focused, EVERY stacked band
    // ghosts to ~12% (the focused project is redrawn on the overlay below).
    //
    // Monotone-cubic spline paths (matching the native menubar chart's
    // `.interpolationMethod(.monotone)`) round the day-to-day peaks into
    // flowing bands instead of jagged linear segments. uPlot's spline is
    // monotone — it never overshoots, so stacked bands stay ordered and no
    // band dips below the one under it.
    const splinePaths = uPlot.paths.spline ? uPlot.paths.spline() : undefined;
    // No per-band stroke: the stacked bands are pure fills, matching the native
    // menu-bar chart's stroke-less AreaMark. A 1px stroke in each band's own
    // color used to trace the stack's top silhouette — and since the topmost
    // band is usually the gray "Other" project, that read as a light-gray
    // outline on the chart in dark mode. Only the focused overlay (below) draws
    // a crisp top line, exactly like the menu-bar chart's LineMark.
    const series: uPlot.Series[] = [{} as uPlot.Series].concat(stackOrder.map((proj) => ({
      label: proj.name,
      stroke: () => 'rgba(0,0,0,0)',
      fill: () => (activeKey ? hexToRgba(proj.color, 0.12) : hexToRgba(proj.color, 0.92)),
      width: 0,
      paths: splinePaths,
      points: { show: false },
    })));
    // Focus overlay: the active project's own daily $ (un-stacked, from zero),
    // drawn last so it sits on top of the ghosted stack; transparent until a
    // project is focused.
    series.push({
      label: '__focus__',
      stroke: () => (activeKey ? hexToRgba(colorByKey[activeKey] || '#888888', 0.95) : 'rgba(0,0,0,0)'),
      fill: () => (activeKey ? hexToRgba(colorByKey[activeKey] || '#888888', 0.85) : 'rgba(0,0,0,0)'),
      width: 1.5,
      paths: splinePaths,
      points: { show: false },
    });
    // Bands: each band fills between series idx and idx-1 (stacked area). The
    // overlay series is intentionally outside every band so uPlot fills it to
    // the zero baseline.
    const bands: uPlot.Band[] = [];
    for (let i = 1; i < stackOrder.length; i++) {
      bands.push({ series: [i + 1, i] });
    }

    // The overlay column: the focused project's raw daily values, or nulls
    // (uPlot draws nothing) when nothing is focused.
    const focusYs = (): (number | null)[] => {
      const key = activeKey;
      return key ? days.map((d) => d.bands[key] || 0) : days.map(() => null);
    };
    const data: uPlot.AlignedData = [xs, ...seriesYs, focusYs()];

    // Re-resolve every series' cached _fill/_stroke by re-invoking its
    // fill/stroke FUNCTION (which reads activeKey). Runs from the uPlot
    // `drawClear` hook on every draw, so plain redraw() — which otherwise
    // reuses the stale cached value — re-derives the focus effect. Paired with
    // the fill functions (which uPlot re-resolves on resize/setData), this
    // makes the effect robust to every redraw path. (Writing _fill once in
    // setActiveKey was fragile: hover masked it via continuous re-assertion on
    // every mouse move, but a single touch tap had none and a later resize
    // reverted it.)
    // _fill/_stroke are uPlot's resolved-value caches: internal, so untyped.
    type CachedSeries = uPlot.Series & { _fill?: unknown; _stroke?: unknown };
    function applyFocusFills(u: uPlot): void {
      for (let i = 1; i < u.series.length; i++) {
        const s = u.series[i] as CachedSeries;
        if (typeof s.fill === 'function') s._fill = s.fill(u, i);
        if (typeof s.stroke === 'function') s._stroke = s.stroke(u, i);
      }
    }

    // Declare setActiveKey before opts so it can be safely called from hooks.
    let chartCanvas: HTMLCanvasElement | null = null;
    function setActiveKey(key: string | null): void {
      if (!chartCanvas) return;
      if (key !== activeKey) {
        activeKey = key;
        const u = chartNode.__uplot;
        if (u) {
          // Swap the overlay column in place (the focused project's daily $,
          // un-stacked from the baseline) and repaint. Fills are re-derived by
          // the drawClear hook, so we only own the data + the redraw here.
          // Rebuild paths but DON'T recompute scales: the stack total always
          // sets y-max and the overlay can never exceed it.
          (u.data as (number | null)[][])[stackOrder.length + 1] = focusYs();
          u.redraw(true, false);
        }
      }
      if (legend) {
        legend.querySelectorAll('.trend-legend-row').forEach((li) => {
          li.classList.toggle('active', li.getAttribute('data-project-key') === key);
          li.classList.toggle('inactive', !!key && li.getAttribute('data-project-key') !== key);
        });
      }
    }

    // Hover vs touch: cursor-driven focus (below, in setCursor) and legend
    // hover are desktop affordances. On touch there is no persistent cursor,
    // so a phantom setCursor firing after a legend tap would clobber the
    // tap-driven focus — hence gate cursor focus on canHover.
    const canHover = window.matchMedia('(hover: hover)').matches;

    const opts: uPlot.Options = {
      width: node.clientWidth,
      height: 280,
      legend: { show: false },     // we render our own
      cursor: { drag: { x: false, y: false }, points: { size: 5 } },
      scales: { x: { time: true } },
      series: series,
      bands: bands,
      axes: (() => {
        // Themed at build time (and rebuilt on toggle via renderTrend re-entry).
        const axisStroke = cssVar('--color-chart-axis', '#524d46');
        const gridStroke = cssVar('--color-chart-grid', 'rgba(60,58,54,0.09)');
        return [
          { stroke: axisStroke, grid: { stroke: gridStroke } },
          { stroke: axisStroke, grid: { stroke: gridStroke }, values: (_s: uPlot, ticks: number[]) => ticks.map((t) => '$' + Math.round(t)) },
        ];
      })(),
      hooks: {
        // Re-derive focus fills from activeKey before every draw, so no
        // internal uPlot redraw can revert the ghost/overlay effect.
        drawClear: [(u: uPlot) => applyFocusFills(u)],
        setCursor: [
          (() => {
            // Track prior state so we only re-render on real changes. Every
            // mouse move fires setCursor, but tooltip content only depends
            // on (idx, activeProjectKey) — re-rendering on every rAF makes
            // the tooltip flicker/rewrite while the user tries to reach a
            // drill-down link, and the link disappears out from under them.
            let lastIdx: number | null = null;
            let lastKey: string | null = null;
            return (self: uPlot) => {
              const idx = self.cursor.idx;
              if (idx == null || idx < 0 || idx >= days.length) {
                // Don't hide the tooltip — cursor.idx = null also fires when
                // the mouse crosses onto a .chart-tooltip-link (pointer-events:
                // auto). Hiding here kills the link before the click lands.
                // node.mouseleave owns actual dismissal.
                return;
              }
              const yVal = self.posToVal(self.cursor.top!, 'y');
              const band = hitBand(yVal, idx);
              const activeProjectKey = band ? band.key : null;
              // Only let the chart cursor drive focus on hover devices. On
              // touch, focus is owned by legend taps; a phantom cursor update
              // here (fired after the tap's redraw) would otherwise reset it.
              if (canHover) setActiveKey(activeProjectKey);

              // Skip re-render if content unchanged — keeps drill-down link
              // positions stable so the user can reach them.
              if (idx === lastIdx && activeProjectKey === lastKey) return;
              lastIdx = idx; lastKey = activeProjectKey;

              tooltip.innerHTML = renderTooltip(idx, activeProjectKey);
              tooltip.style.display = 'block';

              // Position tooltip pinned to the TOP of the plot area, offset
              // horizontally to the current x. It never moves in y, so it
              // never overlaps the cursor and the drill-down link never
              // steals mouseleave events from u-over as the user reaches it.
              const left = self.valToPos(xs[idx]!, 'x');
              const rect = chartNode.getBoundingClientRect();
              const tw = tooltip.offsetWidth;
              let px = left + 12;
              if (px + tw > rect.width) px = left - tw - 12;
              // Clamp inside the chart node: near the left edge the flip
              // above goes negative and a wide tooltip flows out of view.
              px = Math.max(8, Math.min(px, rect.width - tw - 8));
              tooltip.style.left = px + 'px';
              tooltip.style.top = '8px';
            };
          })(),
        ],
      },
    };
    const u = new uPlot(opts, data, node);
    node.__uplot = u;

    const legend: HTMLElement | null = document.getElementById('trend-legend');
    chartCanvas = node.querySelector('canvas');

    if (legend) {
      legend.querySelectorAll('.trend-legend-row').forEach((li) => {
        const key = li.getAttribute('data-project-key');
        const clickable = li.getAttribute('data-clickable') === '1';
        const expandable = li.getAttribute('data-expandable') === '1';
        // Desktop: hover focuses (brings the project to the front). On touch,
        // hover events are unreliable, so focus is driven by tap below.
        li.addEventListener('mouseenter', () => { if (canHover) setActiveKey(key); });
        li.addEventListener('mouseleave', () => { if (canHover) setActiveKey(null); });
        if (canHover) {
          // Desktop click navigates (the nav chevron is hidden on desktop).
          if (clickable && key) {
            li.addEventListener('click', (e) => {
              if ((e.target as Element).closest('.legend-nav')) return;
              window.location.href = withWindow('/project/' + encodeURIComponent(key));
            });
          }
        } else if (key && !expandable) {
          // Touch: tapping a project row toggles its focus; tapping it again
          // (or another row) clears/switches. The chevron (.legend-nav) still
          // navigates to the project page.
          li.addEventListener('click', (e) => {
            if ((e.target as Element).closest('.legend-nav')) return;
            setActiveKey(activeKey === key ? null : key);
          });
        }
      });
      // Expandable Other row: toggle the tail-project sub-list.
      const legendEl = legend;
      const otherRow = legend.querySelector('[data-expandable="1"]');
      if (otherRow) {
        const toggleOther = (): void => {
          const expanded = legendEl.classList.toggle('other-expanded');
          otherRow.setAttribute('aria-expanded', expanded ? 'true' : 'false');
          const chevron = otherRow.querySelector('.chevron');
          if (chevron) chevron.textContent = expanded ? '▾' : '▸';
        };
        otherRow.addEventListener('click', toggleOther);
        otherRow.addEventListener('keydown', (e: Event) => {
          if (!(e instanceof KeyboardEvent)) return;
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleOther(); }
        });
      }
      // Sub-rows navigate to their project page. No band highlight on hover:
      // the Other band is an aggregate — there is nothing to isolate.
      legend.querySelectorAll('.trend-legend-subrow').forEach((li) => {
        const key = li.getAttribute('data-project-key');
        if (!key) return;
        li.addEventListener('click', () => {
          window.location.href = withWindow('/project/' + encodeURIComponent(key));
        });
      });
    }

    // Chart click: derive the active project band from cursor position and navigate.
    node.addEventListener('click', () => {
      const cu = node.__uplot;
      if (!cu) return;
      const clickIdx = cu.cursor.idx;
      if (clickIdx == null) return;
      const yVal = cu.posToVal(cu.cursor.top!, 'y');
      const active = hitBand(yVal, clickIdx);
      if (active && active.clickable !== false && active.key !== '__other__') {
        window.location.href = withWindow('/project/' + encodeURIComponent(active.key));
      }
    });

    // Mouseleave guard: skip tooltip dismissal if the cursor entered the legend OR the tooltip itself.
    // Symmetric listener on the tooltip lets the user click the feature <a> links inside it.
    node.addEventListener('mouseleave', () => {
      if (legend && legend.matches(':hover')) return;
      if (tooltip && tooltip.matches(':hover')) return;
      setActiveKey(null);
      tooltip.style.display = 'none';
    });
    tooltip.addEventListener('mouseleave', () => {
      if (legend && legend.matches(':hover')) return;
      if (node && node.matches(':hover')) return;
      setActiveKey(null);
      tooltip.style.display = 'none';
    });
  }

  function featureDayMs(d: string): number { return new Date(String(d) + 'T12:00:00').getTime(); }
  // Semver-ish compare so "v0.9.0" sorts before "v0.10.0" (lexicographic wouldn't).
  function cmpVer(a: string, b: string): number {
    const A = String(a).replace(/^v/, '').split('.').map(Number);
    const B = String(b).replace(/^v/, '').split('.').map(Number);
    for (let i = 0; i < Math.max(A.length, B.length); i++) {
      const d = (A[i] || 0) - (B[i] || 0);
      if (d) return d;
    }
    return 0;
  }

  // Adaptive cost & activity view: a full daily-cost chart with commits/PRs/
  // releases overlaid when the feature spans enough active days, else a compact
  // event strip for sparse features. Replaces the old cumulative "trail elevation".
  type DailyPoint = FeatureActivityPayload['dailySeries'][number];
  type ActivityEvent = FeatureActivityPayload['events'][number];

  function renderFeatureActivity(): void {
    const node = document.getElementById('feature-activity');
    const dataNode = document.getElementById('feature-activity-data');
    if (!node || !dataNode) return;
    let payload: FeatureActivityPayload | null;
    try { payload = JSON.parse(dataNode.textContent || 'null'); } catch (e) { return; }
    if (!payload || !Array.isArray(payload.dailySeries)) return;
    const events = Array.isArray(payload.events) ? payload.events : [];
    const activeDays = payload.activeDays || payload.dailySeries.length;
    node.style.position = 'relative';
    if (activeDays >= 5 && payload.dailySeries.length >= 2) {
      renderFeatureChart(node, payload.dailySeries, events);
    } else {
      renderFeatureDaysList(node, payload.dailySeries, events);
    }
  }

  function featureLegend(): string {
    return '<div class="fp-strip-legend">' +
      '<span><i class="fp-lg-commit"></i> commit</span>' +
      '<span><i class="fp-lg-pr"></i> merged PR</span>' +
      '<span><i class="fp-lg-rel"></i> release</span>' +
      '</div>';
  }

  // Sparse features (few active days) collapse every event onto 1-2 x-positions,
  // so a timeline reads as empty with markers piled at the edges. Instead show a
  // per-day breakdown: one row per active day with a cost bar (magnitude) + that
  // day's event summary. Shows cost, groups events sensibly, never looks broken.
  function renderFeatureDaysList(node: HTMLElement, dailySeries: DailyPoint[], events: ActivityEvent[]): void {
    if (!dailySeries.length) {
      node.innerHTML = '<div class="muted" style="padding:16px">No activity in this window yet.</div>';
      return;
    }
    const byDay: Record<string, { commit: number; pr: number; rel: string[] }> = {};
    events.forEach((e) => {
      const d = String(e.date).slice(0, 10);
      const b = byDay[d] || (byDay[d] = { commit: 0, pr: 0, rel: [] });
      if (e.type === 'commit') b.commit++;
      else if (e.type === 'pr') b.pr++;
      else if (e.type === 'release') b.rel.push(e.label);
    });
    const maxTotal = Math.max.apply(null, dailySeries.map((d) => d.total).concat([1]));
    const days = dailySeries.slice().sort((a, b) => (a.date < b.date ? 1 : -1)); // newest first
    const rows = days.map((d) => {
      const ev = byDay[String(d.date).slice(0, 10)] || { commit: 0, pr: 0, rel: [] };
      const w = Math.max(2, (d.total / maxTotal) * 100);
      const parts = [];
      if (ev.commit) parts.push(ev.commit + ' commit' + (ev.commit === 1 ? '' : 's'));
      if (ev.pr) parts.push(ev.pr + ' PR' + (ev.pr === 1 ? '' : 's'));
      if (ev.rel.length) {
        const vs = ev.rel.slice().sort(cmpVer);
        parts.push(vs.length === 1 ? vs[0] : vs[0] + '–' + vs[vs.length - 1]);
      }
      const summary = parts.length ? parts.join(' · ') : 'no commits or PRs';
      return '<div class="fp-day">' +
        '<div class="fp-day-head">' +
          '<span class="fp-day-date">' + esc(fmtTickDate(featureDayMs(d.date))) + '</span>' +
          '<span class="fp-day-bar"><i style="width:' + w.toFixed(1) + '%"></i></span>' +
          '<span class="fp-day-amt">$' + Math.round(d.total) + '</span>' +
        '</div>' +
        '<div class="fp-day-events">' + esc(summary) + '</div>' +
      '</div>';
    }).join('');
    node.innerHTML = '<div class="fp-days">' + rows + '</div>';
  }

  function renderFeatureChart(node: HTMLElement, dailySeries: DailyPoint[], events: ActivityEvent[]): void {
    const W = node.clientWidth || 640, H = 200;
    const pad = { l: 44, r: 12, t: 16, b: 26 };
    const innerW = W - pad.l - pad.r, innerH = H - pad.t - pad.b;
    const days = dailySeries.slice().sort((a, b) => (a.date < b.date ? -1 : 1));
    const times = days.map((d) => featureDayMs(d.date));
    let xMin = times[0]!, xMax = times[times.length - 1]!;
    if (xMin === xMax) { xMin -= 86400000; xMax += 86400000; }
    const yMax = Math.max.apply(null, days.map((d) => d.total).concat([1])) * 1.15;
    const xPos = (t: number) => pad.l + ((t - xMin) / (xMax - xMin)) * innerW;
    const yPos = (v: number) => pad.t + innerH - (v / yMax) * innerH;
    const baseline = pad.t + innerH;
    const bw = Math.max(3, Math.min(28, (innerW / days.length) * 0.55));

    let svg = '<svg viewBox="0 0 ' + W + ' ' + H + '" width="100%" height="' + H + '" class="fp-chart">';
    niceTicks(0, yMax, 4).forEach((v) => {
      const y = yPos(v).toFixed(1);
      svg += '<line class="fp-chart-grid" x1="' + pad.l + '" x2="' + (W - pad.r) + '" y1="' + y + '" y2="' + y + '"/>';
      svg += '<text class="fp-chart-axis-label" x="' + (pad.l - 6) + '" y="' + (yPos(v) + 3).toFixed(1) + '" text-anchor="end">$' + Math.round(v) + '</text>';
    });
    niceTimeTicks(xMin, xMax, 6).forEach((t) => {
      svg += '<text class="fp-chart-axis-label" x="' + xPos(t).toFixed(1) + '" y="' + (H - 8) + '" text-anchor="middle">' + esc(fmtTickDate(t)) + '</text>';
    });
    days.forEach((d) => {
      const x = xPos(featureDayMs(d.date)) - bw / 2;
      const y = yPos(d.total);
      svg += '<rect class="fp-chart-bar" x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + Math.max(0, baseline - y).toFixed(1) + '" rx="2"><title>' + esc(fmtTickDate(featureDayMs(d.date))) + ' · $' + d.total.toFixed(2) + '</title></rect>';
    });
    events.forEach((e) => {
      const x = xPos(featureDayMs(e.date));
      if (e.type === 'release') {
        svg += '<line class="fp-chart-rel" x1="' + x.toFixed(1) + '" x2="' + x.toFixed(1) + '" y1="' + pad.t + '" y2="' + baseline + '"><title>' + esc(e.label) + '</title></line>';
      } else if (e.type === 'pr') {
        const cy = pad.t + 4;
        svg += '<rect class="fp-chart-di" x="' + (x - 4).toFixed(1) + '" y="' + (cy - 4) + '" width="8" height="8" transform="rotate(45 ' + x.toFixed(1) + ' ' + cy + ')"><title>' + esc(e.label) + '</title></rect>';
      } else {
        svg += '<line class="fp-chart-tick" x1="' + x.toFixed(1) + '" x2="' + x.toFixed(1) + '" y1="' + (baseline - 8) + '" y2="' + baseline + '"><title>' + esc(e.label) + '</title></line>';
      }
    });
    svg += '</svg>';
    node.innerHTML = svg + featureLegend();
  }

  function renderBurnPathsSubBars(): void {
    const dataNode = document.getElementById('burn-paths-data');
    if (!dataNode) return;
    let payload: BurnPathsPayload | null;
    try { payload = JSON.parse(dataNode.textContent || 'null'); } catch (e) { return; }
    if (!Array.isArray(payload)) return;

    payload.forEach((entry) => {
      const container = document.querySelector<HTMLElement>(`.subbar[data-project-key="${cssEscape(entry.projectKey)}"]`);
      if (!container) return;
      const total = entry.features.reduce((s, f) => s + f.totalUsd, 0);
      if (total <= 0) return;

      // Enforce minimum visible segment width (2px). Small segments aggregate into a
      // trailing "other-features" neutral bucket to preserve legibility.
      const minPct = 2 / (container.clientWidth || 480) * 100;
      const kept: Array<{ key: string; name: string; color: string; totalUsd: number; pct: number }> = [];
      let otherUsd = 0;
      entry.features.forEach((f) => {
        const pct = (f.totalUsd / total) * 100;
        if (pct >= minPct) kept.push({ ...f, pct });
        else otherUsd += f.totalUsd;
      });
      if (otherUsd > 0) {
        kept.push({ key: '__other_features__', name: 'other features', color: cssVar('--color-swatch-fallback','#a8a29a'), totalUsd: otherUsd, pct: (otherUsd / total) * 100 });
      }

      container.innerHTML = kept.map((f) => {
        const striped = f.color === '__striped__' ? ' subbar-segment--striped' : '';
        const bg = f.color === '__striped__' ? '' : `background:${esc(f.color)};`;
        const swatch = f.color === '__striped__' ? cssVar('--color-stripe-fg', '#78716a') : f.color;
        return `<div class="subbar-segment${striped}" style="${bg}width:${f.pct.toFixed(2)}%" data-feature-name="${esc(f.name)}" data-usd="${f.totalUsd.toFixed(0)}" data-swatch="${esc(swatch)}"></div>`;
      }).join('');
      container.querySelectorAll<HTMLElement>('.subbar-segment').forEach(attachSubbarSegmentTip);
    });
  }

  // One shared tooltip for all subbar segments, appended to <body> so the
  // subbar's overflow:hidden can't clip it. It sits directly above the
  // hovered segment, so it must be pointer-events:none (set in CSS) or it
  // would intercept the very hover that opened it.
  let subbarTip: HTMLDivElement | null = null;
  function ensureSubbarTip(): HTMLDivElement {
    if (!subbarTip) {
      subbarTip = document.createElement('div');
      subbarTip.className = 'chart-tooltip subbar-tooltip';
      subbarTip.style.display = 'none';
      document.body.appendChild(subbarTip);
    }
    return subbarTip;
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

  function attachSubbarSegmentTip(seg: HTMLElement): void {
    seg.addEventListener('mouseenter', () => {
      const tip = ensureSubbarTip();
      tip.innerHTML = `<span class="swatch" style="background:${esc(seg.dataset.swatch || cssVar('--color-swatch-fallback','#a8a29a'))}"></span>` +
        `<span class="name">${esc(seg.dataset.featureName || '')}</span>` +
        `<span class="amt">$${esc(seg.dataset.usd || '0')}</span>`;
      // Display before measuring — offsetWidth is 0 while display:none.
      // 'flex', not 'block': the inline style overrides the stylesheet's
      // display:flex, and block layout drops the swatch/name/amt gap.
      tip.style.display = 'flex';
      positionChartTip(tip, seg.getBoundingClientRect());
    });
    seg.addEventListener('mouseleave', () => {
      if (subbarTip) subbarTip.style.display = 'none';
    });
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
  // Same conventions as the subbar tip: shared body-level singleton,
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

  function fmtUsd(n: number | string): string {
    return '$' + (typeof n === 'number' ? n.toFixed(2) : n);
  }
  // Text and attribute escaping (ui/html.ts); takes numbers too.
  function esc(s: unknown): string {
    return escapeHtml(String(s));
  }
  // For a value inside a double-quoted CSS attribute selector.
  function cssEscape(s: string): string {
    return String(s).replace(/["\\]/g, '\\$&');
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

  function renderUnattributedCard(): void {
    const card = document.getElementById('unattributed-card');
    const dataNode = document.getElementById('trend-data');
    if (!card || !dataNode) return;
    let payload: TrendPayload | null;
    try { payload = JSON.parse(dataNode.textContent || 'null'); } catch (e) { return; }
    const u = payload && payload.unattributed;
    if (!u) {
      card.innerHTML = `
        <div class="label">Unattributed</div>
        <div class="unatt-hero-empty">$0 <span class="muted">· all sessions attributed</span></div>
        <div class="muted unatt-empty-note">Every session in this window is tied to a project. Nothing to reconcile.</div>
      `;
      return;
    }

    const spark = drawSparkline(u.sparkline);
    const projRows = u.topProjects.map((p) => {
      const pct = p.projectTotalUsd > 0 ? (p.unattributedUsd / p.projectTotalUsd) * 100 : 0;
      return `<div class="unatt-project">
        <div class="unatt-project-head">
          <span class="swatch" style="background:${esc(p.color)}"></span>
          <span class="name">${esc(p.name)}</span>
          <span class="amt">${fmtUsd(p.unattributedUsd)}</span>
        </div>
        <div class="unatt-project-bar"><div style="width:${pct.toFixed(1)}%"></div></div>
      </div>`;
    }).join('');

    card.innerHTML = `
      <div class="label">Unattributed</div>
      <div class="unatt-hero">${fmtUsd(u.totalUsd)} <span class="muted">· ${u.pctOfTrail.toFixed(0)}% of trail</span></div>
      <div class="unatt-sparkline">${spark}</div>
      <div class="unatt-projects">${projRows}</div>
      <button class="unatt-cta" type="button">Run <code>tokentrail infer-mainline</code> →</button>
      <div class="unatt-cta-status" role="status" aria-live="polite" hidden></div>
    `;

    const btn = card.querySelector<HTMLButtonElement>('.unatt-cta');
    const status = card.querySelector<HTMLElement>('.unatt-cta-status');
    wireInferMainlineCta(btn, status);
  }

  function drawSparkline(points: Array<{ date: string; usd: number }>): string {
    if (!points || points.length === 0) return '';
    const w = 220, h = 40, pad = 2;
    const max = Math.max(1, ...points.map((p) => p.usd));
    const stepX = (w - pad * 2) / Math.max(1, points.length - 1);
    const pts = points.map((p, i) => {
      const x = pad + i * stepX;
      const y = h - pad - (p.usd / max) * (h - pad * 2);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    }).join(' ');
    return `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true">
      <polyline points="${pts}" fill="none" stroke="${cssVar('--color-stripe-fg', '#78716a')}" stroke-width="1.5" />
    </svg>`;
  }

  function wireProjectUnattCta(): void {
    const btn = document.querySelector<HTMLButtonElement>('.project-page [data-project-cta]');
    if (!btn) return;
    const parent = btn.parentElement;
    const status = parent ? parent.querySelector<HTMLElement>('.unatt-cta-status') : null;
    wireInferMainlineCta(btn, status);
  }

  // Let the theme toggle recolor the uPlot axes/grid (which are baked at build
  // time) by rebuilding the chart after a theme flip.
  window.__ttRerenderChart = renderTrend;

  document.addEventListener('DOMContentLoaded', () => {
    renderTrend();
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

    renderBurnPathsSubBars();
    renderHourBarTips();
    renderUnattributedCard();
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
  // toggle. applyTheme also rebuilds the uPlot chart, which bakes its colors.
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
  // the uPlot canvas bakes its colors — so rebuild it when the OS theme changes.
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
