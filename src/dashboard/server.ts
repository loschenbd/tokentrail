import { TOOL_NAMES, type OtherTool } from './lib/other-tools.js';
import { readFile } from 'node:fs/promises';
import { daemonNetworkView, isLoopbackUrl, offlineReason, readNetworkInputs } from '../lib/network.js';
import { userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { getDb } from '../db/db.js';
import { materializeScopedRollup, presentScopes, isSourceScope, type SourceScope } from './data/scoped-rollup.js';
import { renderLedgerEmpty } from './render/ledger-empty.js';
import { buildCalendar, buildSpendHead, monthTrail, parseCalendarMonth, parseSpendRange, parseSpendWindow, windowDays, windowRange } from './data/spend.js';
import { buildSpendBreakdown, spendTab } from './data/spend-breakdown.js';
import { buildPrStrip } from './data/spend-prs.js';
import { searchJump } from './data/jump.js';
import { renderSpendTop } from './render/spend.js';
import { renderSpendBreakdown } from './render/spend-breakdown.js';
import { escapeHtml, renderShell, type Crumb, type ShellOptions } from './render/shell.js';
import { tokensCss } from './tokens.js';
import { CLIENT_ENTRIES, clientEntryFor, devClientBundle } from './client-bundle.js';
import { buildFeatureDetail, windowCoveringFeature } from './data/feature.js';
import { featureTab, renderFeature } from './render/feature.js';
import { buildProjectDetail } from './data/project.js';
import { buildRunning, observeCacheReport, type CacheReport } from './data/running.js';
import { buildRailFindings, prCosts } from './data/today-rail.js';
import { buildWhatItBuilt } from './data/what-it-built.js';
import { renderRunning } from './render/running.js';
import { buildSessionTrail } from './data/session-trail.js';
import { renderSessionTrail } from './render/session-trail.js';
import { projectTab, renderProject } from './render/project.js';
import { buildWorthALook } from './data/worth-a-look.js';
import { renderWorthALook } from './render/worth-a-look.js';
import { renderLimits } from './render/limits.js';
import { buildLimitsPage } from './data/limits-page.js';
import { meterAudit } from '../services/meter-audit.js';
import { planFit } from '../services/plan-fit.js';
import { buildToday, type TodayPayload, type TodayResponse } from './data/api.js';
import { buildGlance, type Glance } from './data/glance.js';
import type { ClaudeLimits, ObservedWindows } from '../services/claude-limits.js';
import { parseStatuslineInput } from '../lib/statusline.js';
import { buildStatusline } from './data/statusline.js';
import type { LimitsWithForecast } from '../services/limit-forecast.js';
import { buildTodayVM } from './data/today.js';
import { renderToday } from './render/today.js';
import { builtTab } from './render/what-it-built.js';
import { renderTrailMap } from './render/trail-map.js';
import { weekLook } from './data/first-look.js';
import { currentHealth, freshenIfStale } from './freshen.js';
import type { TrailHealth } from './lib/trail-health.js';
import { buildCall, buildPrReceipt, buildScopeReceipt, buildSessionReceipt, type ReceiptFilter } from './data/receipt.js';
import { prReceiptHref, renderCallDetail, renderScopeReceipt, shortTitle } from './render/receipt.js';
import { prTab, renderPrPage } from './render/pr.js';
import { buildSessionPage } from './data/session-page.js';
import { renderSessionPage, sessionTab, sessionTitle } from './render/session-page.js';
import { findCallLines } from '../services/transcripts.js';
import { readSetupStatus } from './data/setup-status.js';
import { runInstallSkills } from '../commands/install-skills.js';
import { installMenubarApp, installDaemon } from '../commands/init.js';
import { pkgRoot } from '../lib/pkg-root.js';
import { buildSettingsVM } from './data/settings.js';
import { renderSettings } from './render/settings.js';
import { ALERT_KEYS, readSettings, writeSettings, type Settings } from '../lib/settings.js';
import { hiddenFeatureKeys, hiddenProjectPatterns, mutedAnomalyKinds } from './lib/hidden-projects.js';
import { findingAlerts } from '../services/finding-alerts.js';
import { setKindMuted, snoozeRow, validSnoozeDays } from '../commands/anomaly.js';
import { allowedHostsFromEnv, hostAllowed, HOST_DENIED } from './lib/host-check.js';
import { getLLMClient } from '../lib/llm.js';
import { getConfig, saveBudgetConfig, type BudgetPatch, type SourceBudgets } from '../lib/config.js';
import { buildBudget } from './data/budget.js';
import { buildDayTrail } from './data/day-trail.js';
import { buildTodayFigures } from './data/today-figures.js';
import { serviceWorkerJs } from './sw.js';
import { STATIC_CACHE_CONTROL, etagFor, matchesEtag } from './lib/etag.js';
import {
  TOKEN_HEADER,
  TOKEN_QUERY,
  UID_HEADER,
  currentUid,
  dashboardBaseUrl,
  dashboardPort,
  tokenCookieName,
  tokensMatch,
} from '../lib/daemon-identity.js';

const STATIC_DIR = resolve(dirname(fileURLToPath(import.meta.url)), 'static');

export type ServerOptions = {
  defaultDays: number;
  /**
   * Per-user secret that mutating routes require (see lib/daemon-identity).
   * null disables the check — tests only; runDashboard always passes one.
   */
  authToken: string | null;
  /** Port the server is bound to; drives the links /api/today hands out. */
  port?: number;
  /**
   * Claude subscription limits for /api/today. runDashboard wires the
   * Keychain-backed monitor; left unset (tests) the payload carries null.
   */
  limits?: () => Promise<LimitsWithForecast | ClaudeLimits | null>;
  /**
   * Host names answered besides loopback. Defaults to
   * TOKENTRAIL_ALLOWED_HOSTS; tests pass it directly.
   */
  allowedHosts?: string[];
  /** Feeds the 5-hour and weekly windows a statusline run passed along. */
  observeLimits?: (windows: ObservedWindows, at: number) => void;
  /**
   * Ingest, roll up and enrich on page loads (default true). `tokentrail
   * demo` turns it off: its ledger is made up, and refreshing would read the
   * real transcripts and call GitHub.
   */
  freshen?: boolean;
  /** The clock for "Running now" and its cache countdowns (tests pin it). */
  now?: () => number;
  /** Statusline cache reports to start from (the demo seeds one). */
  cacheReports?: Map<string, CacheReport>;
  /** The header's trail-health readout. Defaults to this process's ingest and enrichment state. */
  health?: () => TrailHealth | null;
};

const EDIT_DENIED =
  'Edits need your own Tokentrail session. Open the dashboard from the menu-bar app, or run `tokentrail dashboard`.';

export function buildServer(opts: ServerOptions): FastifyInstance {
  const app = Fastify({ logger: false });
  const port = opts.port ?? dashboardPort();
  const baseUrl = dashboardBaseUrl(port);
  const cookieName = tokenCookieName(port);
  const uid = currentUid();
  const now = opts.now ?? Date.now;
  // What each session's statusline last said about its prompt cache, kept in
  // memory: "Running now" prefers it to the ledger's inference.
  const cacheReports = opts.cacheReports ?? new Map<string, CacheReport>();
  const running = () => buildRunning(getDb(), { now: now(), hidden: hiddenProjectPatterns(), baseUrl, reports: cacheReports });
  // The panel itself, on Today and Spend and as the fragment both refetch.
  const runningHtml = () => renderRunning(running(), now());
  // The menu bar's glance, per poll: the trail's projection moves with the
  // clock. Null if it can't be built, so the rest of the poll still answers.
  const glance = (today: TodayResponse, limits: TodayPayload['limits'], hidden: string[], muted: string[]): Glance | null => {
    try {
      const db = getDb();
      const at = new Date(now());
      return buildGlance({
        trail: buildDayTrail(db, { now: at, hidden, marks: false }),
        limits: buildLimitsPage({ now: at, limits, budget: today.budget }),
        findings: buildRailFindings(db, { hidden, now: at, muted }),
        now: at,
      });
    } catch (e) {
      console.error(`[dashboard] the menu bar's glance failed: ${(e as Error).message}`);
      return null;
    }
  };

  // Every response names the uid that owns this daemon, so the menu-bar app
  // can tell when it has reached another macOS user's server on loopback.
  app.addHook('onSend', async (_req, reply, payload) => {
    if (uid !== null) reply.header(UID_HEADER, String(uid));
    return payload;
  });

  // Before anything else, reads included: refuse requests addressed to
  // another name (DNS rebinding; see lib/host-check).
  const extraHosts = opts.allowedHosts ?? allowedHostsFromEnv();
  app.addHook('onRequest', async (req, reply) => {
    if (hostAllowed(req.headers.host, extraHosts)) return;
    return reply.code(421).type('text/plain; charset=utf-8').send(HOST_DENIED);
  });

  app.addHook('onRequest', async (req, reply) => {
    const token = opts.authToken;
    if (!token) return;
    const q = req.url.indexOf('?');
    const path = q === -1 ? req.url : req.url.slice(0, q);
    const params = new URLSearchParams(q === -1 ? '' : req.url.slice(q + 1));

    // One-time link (`?tt=<token>`) from the menu-bar app or the CLI: trade
    // it for a cookie, then redirect so the token never sits in the address
    // bar or history. The browser re-applies any #fragment itself.
    const given = params.get(TOKEN_QUERY);
    if (given !== null && (req.method === 'GET' || req.method === 'HEAD')) {
      params.delete(TOKEN_QUERY);
      if (tokensMatch(token, given)) {
        reply.header(
          'set-cookie',
          `${cookieName}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=34560000`,
        );
      }
      const rest = params.toString();
      return reply.code(302).header('location', path + (rest ? `?${rest}` : '')).send();
    }

    if (!needsAuth(req.method, path)) return;
    const header = req.headers[TOKEN_HEADER];
    if (tokensMatch(token, header) || tokensMatch(token, readCookie(req.headers.cookie, cookieName))) return;
    return reply.code(403).send({ ok: false, error: EDIT_DENIED });
  });

  app.get('/api/whoami', async () => ({
    app: 'tokentrail',
    uid,
    user: safeUsername(),
    pid: process.pid,
    port,
  }));

  // What this daemon may contact, as its own environment and settings.json
  // decide (`tokentrail doctor --network`). Booleans and reasons only.
  app.get('/api/network', async () => ({ app: 'tokentrail', uid, ...daemonNetworkView() }));

  // Breadcrumbs. Deeper pages start at Spend, in the window they were
  // opened in, so going back up keeps it.
  const daysQuery = (days: number) => (days === opts.defaultDays ? '' : `?days=${days}`);
  const spendCrumb = (days: number): Crumb => ({ label: 'Spend', href: `/spend${daysQuery(days)}` });
  // The header's trail-health dot. Without the live reads there is nothing
  // to report, so no dot (the demo passes its own).
  const health = opts.health ?? (opts.freshen !== false ? () => currentHealth(Date.now()) : () => null);
  const shell = (o: ShellOptions, body: string): string => renderShell({ ...o, health: health() }, body);
  // Old addresses (bookmarks, the menu-bar app) land on the page that
  // replaced them, query and all.
  const moved = (to: string) => async (req: FastifyRequest, reply: FastifyReply) => {
    const q = req.url.indexOf('?');
    return reply.code(302).header('location', to + (q >= 0 ? req.url.slice(q) : '')).send();
  };
  const sessionName = (title: string | null, tool: OtherTool | null) =>
    title ? shortTitle(title, 60) : tool ? `${TOOL_NAMES[tool]} session` : 'Session';

  // Spend: any window of the ledger. The masthead, filters, calendar and PR
  // strip sit on top; below them, the window broken down five ways (?by=).
  // ?from=&to= is a custom range of fixed dates, and wins over ?days=.
  app.get('/spend', async (req, reply) => {
    const query = (typeof req.query === 'object' && req.query !== null ? req.query : {}) as Record<string, unknown>;
    const now = new Date();
    const window = parseSpendRange(query.from, query.to, now) ?? parseSpendWindow(query.days, opts.defaultDays);
    // Project pages and receipts take a number of days ending today: links
    // reach back to the window's start, and receipts open only when the
    // window ends today, so their figures are the window's.
    const { reach: days, exact: receiptDays } = windowDays(window, now);
    const db = getDb();
    const scopes = presentScopes(db);
    // Requested harness scope, falling back to 'all' if absent/unknown or the
    // source has no data (e.g. a stale ?source=cursor link after Cursor data
    // ages out). materializeScopedRollup returns the real feature_rollups for
    // 'all' and a per-source temp table otherwise.
    const requested = parseSource(req.query);
    const scope: SourceScope = requested && scopes.includes(requested) ? requested : 'all';
    const rollupTable = materializeScopedRollup(db, scope);
    const hidden = hiddenProjectPatterns();
    const range = windowRange(window, now);
    const by = spendTab(query.by);
    const breakdown = buildSpendBreakdown(db, { window, from: range.from, to: range.to, scope, rollupTable, hidden, now });
    // The budget sentence is about the calendar month, so only a budget
    // whose cycle is the calendar month joins it.
    const cfg = getConfig();
    const budgetUsd = cfg.budgetCycleStartDay !== 1 ? null : scope === 'all' ? cfg.monthlyBudgetUsd : cfg.sourceBudgets[scope];
    // The budget's own count of the month, hidden projects included, so the
    // sentence comparing the month with the budget agrees with Today and the menu bar.
    const report = budgetUsd ? buildBudget(db, { budgetUsd: cfg.monthlyBudgetUsd, cycleStartDay: cfg.budgetCycleStartDay, sourceBudgets: cfg.sourceBudgets }) : null;
    const budget = !report ? null : scope === 'all' ? (report.budgetUsd > 0 ? report : null) : (report.sources.find((s) => s.key === scope) ?? null);
    // The masthead's lead project is the breakdown's first row.
    const projects = breakdown.built?.projects.map((p) => ({ key: p.key, name: p.name, totalUsd: p.usd }));
    const head = buildSpendHead(db, { window, now, rollupTable, hidden, scope, budgetUsd, budget, projects });
    const month = parseCalendarMonth(query.month, now);
    // The calendar opens on the month the window ends in: this month, or a custom range's last.
    const calendar = buildCalendar(db, { month: month ?? range.to.slice(0, 7), now, rollupTable, hidden });
    const trail = monthTrail(calendar, { forecast: head.month.forecast, budgetUsd });
    const setBudget = scope === 'all' ? cfg.monthlyBudgetUsd : cfg.sourceBudgets[scope];
    const budgetNote =
      budgetUsd === null && setBudget && setBudget > 0
        ? `Your budget runs from day ${cfg.budgetCycleStartDay} of each month, so the calendar month isn't measured against it.`
        : null;
    // PRs have no source: the strip prices each one from all of its sessions.
    const prs = buildPrStrip(db, { from: head.from, to: head.to, hidden, now });
    // An empty ledger gets the onboarding; a quiet window is just quiet.
    const body = head.hasData
      ? `${renderSpendTop({ head, calendar, trail, prs, budgetNote, scopes, month, days, by }).value}\n${renderSpendBreakdown({ vm: breakdown, by, window, scope, month, receiptDays, prs }).value}`
      : renderLedgerEmpty();
    reply.type('text/html; charset=utf-8');
    return shell({ title: 'Spend · Tokentrail', activeTab: 'spend', days }, body);
  });

  app.get<{ Params: { key: string } }>('/feature/:key', async (req, reply) => {
    const asked = parseDays(req.query, opts.defaultDays);
    let days = asked;
    let vm = buildFeatureDetail(getDb(), { featureKey: req.params.key, days });
    // No spend in this window isn't "not found": widen to the window that
    // reaches the feature's last spend, and say so on the page.
    const wider = vm && vm.totalUsd > 0 ? null : windowCoveringFeature(getDb(), req.params.key, days);
    if (wider) {
      days = wider;
      vm = buildFeatureDetail(getDb(), { featureKey: req.params.key, days });
    }
    if (!vm) {
      reply.code(404).type('text/html; charset=utf-8');
      return shell(
        { title: 'Feature not found', days, crumbs: [spendCrumb(days), { label: 'Not found' }] },
        '<div class="card"><div class="hero">Not found</div><div class="muted">No feature with this key has any recorded spend.</div></div>'
      );
    }
    const q = (typeof req.query === 'object' && req.query !== null ? req.query : {}) as Record<string, unknown>;
    // What's worth a look on this feature or in its sessions.
    const findings = buildRailFindings(getDb(), {
      hidden: hiddenProjectPatterns(),
      muted: mutedAnomalyKinds(),
      within: { featureKeys: [vm.featureKey], sessionIds: vm.sessions.map((s) => s.sessionId) },
    });
    const body = renderFeature(vm, {
      days,
      ...(wider ? { widenedFrom: asked } : {}),
      tab: featureTab(q.tab),
      all: q.all === '1',
      findings,
    });
    // Spend › its project › this feature.
    const crumbs: Crumb[] = [spendCrumb(days)];
    if (vm.project && !vm.project.projectKey.startsWith('__') && vm.project.projectName !== vm.featureName) {
      crumbs.push({ label: vm.project.projectName, href: `/project/${encodeURIComponent(vm.project.projectKey)}?days=${days}` });
    }
    crumbs.push({ label: vm.featureName });
    reply.type('text/html; charset=utf-8');
    return shell({ title: `${vm.featureName} · Tokentrail`, activeTab: 'feature', days, crumbs }, body);
  });

  // Receipts: the calls behind a cost, and how they were attributed.
  const notFound = (reply: FastifyReply, days: number, what: string) => {
    reply.code(404).type('text/html; charset=utf-8');
    return shell(
      { title: 'Not found', days, activeTab: 'receipt', crumbs: [spendCrumb(days), { label: 'Not found' }] },
      `<div class="card"><div class="hero">Not found</div><div class="muted">${escapeHtml(what)}</div></div>`
    );
  };
  // `crumbs` runs from Spend to the page; the last is the page itself.
  const receiptPage = (reply: FastifyReply, title: string, body: string, crumbs: Crumb[], scripts?: string[]) => {
    reply.type('text/html; charset=utf-8');
    return shell({ title: `${title} · Receipt · Tokentrail`, days: opts.defaultDays, activeTab: 'receipt', crumbs, scripts }, body);
  };

  app.get<{ Params: { id: string } }>('/session/:id', async (req, reply) => {
    const q = (typeof req.query === 'object' && req.query !== null ? req.query : {}) as Record<string, unknown>;
    const filter = parseReceiptFilter(q);
    // One turn's calls: the Turns sheet links each cost here.
    const turn = typeof q.turn === 'string' && /^\d{1,6}$/.test(q.turn) ? Number(q.turn) : null;
    if (turn !== null) filter.turn = turn;
    const pageNo = Number.parseInt(String(q.page ?? '1'), 10);
    const db = getDb();
    const vm = buildSessionReceipt(db, req.params.id, filter, { page: Number.isFinite(pageNo) ? pageNo : 1 });
    if (!vm) return notFound(reply, opts.defaultDays, 'No session with this id is in the ledger.');
    // The figures, rail and crumbs speak for the whole session, whatever the Calls sheet is filtered to.
    const whole = vm.filter ? buildSessionReceipt(db, req.params.id, {}, { page: 1 })! : vm;
    const page = buildSessionPage(db, whole, { hidden: hiddenProjectPatterns(), muted: mutedAnomalyKinds() });
    if (!page) return notFound(reply, opts.defaultDays, 'No session with this id is in the ledger.');
    const tab = sessionTab(q.tab, page, Boolean(vm.filter));
    // The calls' trail lives in the Calls sheet; the turn chart above the tabs.
    const trail = tab === 'calls' ? buildSessionTrail(db, req.params.id) : null;
    const scripts = [...(page.turns?.length ? ['turn-chart.js'] : []), ...(trail ? ['session-trail.js'] : [])];
    const name = shortTitle(sessionTitle(page) ?? sessionName(vm.title, vm.tool), 60);
    // Spend › project › feature › this session, each step that has a page of its own.
    const crumbs: Crumb[] = [spendCrumb(opts.defaultDays)];
    if (page.head.projectKey && page.head.projectName && !page.head.projectKey.startsWith('__')) {
      crumbs.push({ label: page.head.projectName, href: `/project/${encodeURIComponent(page.head.projectKey)}` });
    }
    if (page.head.featureKey && page.head.featureName && !page.head.featureKey.startsWith('__') && page.head.featureName !== page.head.projectName) {
      crumbs.push({ label: page.head.featureName, href: `/feature/${encodeURIComponent(page.head.featureKey)}` });
    }
    crumbs.push({ label: 'Session' });
    const body = renderSessionPage({
      page,
      receipt: vm,
      tab,
      order: q.order === 'time' ? 'time' : 'cost',
      all: q.all === '1',
      trail: trail ? renderSessionTrail(trail, { filtered: Boolean(vm.filter) }) : '',
    });
    return receiptPage(reply, name, body, crumbs, scripts);
  });

  app.get<{ Params: { id: string; eventId: string } }>('/session/:id/call/:eventId', async (req, reply) => {
    const found = buildCall(getDb(), req.params.id, req.params.eventId);
    if (!found) return notFound(reply, opts.defaultDays, 'No call with this id is in this session.');
    const lines = found.file ? await findCallLines(found.file, req.params.eventId) : [];
    return receiptPage(
      reply,
      'Call',
      renderCallDetail({ sessionId: req.params.id, sessionTitle: found.sessionTitle, sessionTool: found.sessionTool, call: found.call, file: found.file, lines }),
      [
        spendCrumb(opts.defaultDays),
        { label: sessionName(found.sessionTitle, found.sessionTool), href: `/session/${encodeURIComponent(req.params.id)}` },
        { label: 'Call' },
      ]
    );
  });

  app.get<{ Params: { key: string } }>('/receipt/feature/:key', async (req, reply) => {
    const asked = parseDays(req.query, opts.defaultDays);
    let days = asked;
    let vm = buildScopeReceipt(getDb(), { kind: 'feature', featureKey: req.params.key, days });
    const wider = vm ? null : windowCoveringFeature(getDb(), req.params.key, days);
    if (wider) {
      days = wider;
      vm = buildScopeReceipt(getDb(), { kind: 'feature', featureKey: req.params.key, days });
    }
    if (!vm) return notFound(reply, asked, 'No feature with this key has any recorded spend.');
    return receiptPage(reply, vm.name, renderScopeReceipt(vm, wider ? { widenedFrom: asked } : {}), [
      spendCrumb(days),
      { label: vm.name, href: `/feature/${encodeURIComponent(req.params.key)}${daysQuery(days)}` },
      { label: 'Receipt' },
    ]);
  });

  app.get<{ Params: { key: string } }>('/receipt/project/:key', async (req, reply) => {
    const days = parseDays(req.query, opts.defaultDays);
    const vm = buildScopeReceipt(getDb(), { kind: 'project', projectKey: req.params.key, days });
    if (!vm) return notFound(reply, days, 'No project with this key.');
    return receiptPage(reply, vm.name, renderScopeReceipt(vm), [
      spendCrumb(days),
      { label: vm.name, href: `/project/${encodeURIComponent(req.params.key)}${daysQuery(days)}` },
      { label: 'Receipt' },
    ]);
  });

  // A PR and what it cost to make (render/pr.ts). ?feature= and ?days=
  // narrow it to the spend on one feature in a window, as a feature page's
  // cost per PR counts it.
  app.get<{ Params: { owner: string; repo: string; n: string } }>('/pr/:owner/:repo/:n', async (req, reply) => {
    const q = (typeof req.query === 'object' && req.query !== null ? req.query : {}) as Record<string, unknown>;
    const repo = `${req.params.owner}/${req.params.repo}`;
    const n = /^\d{1,9}$/.test(req.params.n) ? Number(req.params.n) : 0;
    const feature = typeof q.feature === 'string' && q.feature ? q.feature : undefined;
    const days = typeof q.days === 'string' ? parseDays(q, opts.defaultDays) : undefined;
    const db = getDb();
    const vm = n > 0 ? buildPrReceipt(db, { repo, number: n, featureKey: feature, days }) : null;
    if (!vm) return notFound(reply, opts.defaultDays, 'No spend is counted toward this PR. A PR gets its spend once it merges and a session made one of its commits or worked on its branch.');
    const findings = buildRailFindings(db, {
      hidden: hiddenProjectPatterns(),
      muted: mutedAnomalyKinds(),
      within: { featureKeys: [], sessionIds: vm.sessions.map((s) => s.sessionId) },
    });
    const body = renderPrPage({ vm, tab: prTab(q.tab), all: q.all === '1', findings });
    // Spend › its project › the feature it's narrowed to, or the one most of it counted toward › this PR.
    const back = days ?? opts.defaultDays;
    const crumbs: Crumb[] = [spendCrumb(back)];
    if (vm.project && !vm.project.projectKey.startsWith('feature:')) {
      crumbs.push({ label: vm.project.projectName, href: `/project/${encodeURIComponent(vm.project.projectKey)}${daysQuery(back)}` });
    }
    const f = vm.feature ?? vm.features[0] ?? null;
    if (f && !f.key.startsWith('__') && f.name !== vm.project?.projectName) {
      crumbs.push({ label: f.name, href: `/feature/${encodeURIComponent(f.key)}${daysQuery(back)}` });
    }
    crumbs.push({ label: `PR #${vm.number}` });
    reply.type('text/html; charset=utf-8');
    return shell({ title: `#${vm.number}${vm.title ? ` ${shortTitle(vm.title, 60)}` : ''} · Tokentrail`, activeTab: 'receipt', days: back, crumbs }, body);
  });

  // The PR receipt's old address: its links keep working.
  app.get('/receipt/pr', async (req, reply) => {
    const q = req.query as Record<string, unknown>;
    const repo = typeof q.repo === 'string' ? q.repo : '';
    const n = /^\d{1,9}$/.test(String(q.n ?? '')) ? Number(q.n) : 0;
    if (!repo.includes('/') || n <= 0) return notFound(reply, opts.defaultDays, 'No PR has this address.');
    const feature = typeof q.feature === 'string' && q.feature ? q.feature : undefined;
    const days = typeof q.days === 'string' ? parseDays(q, opts.defaultDays) : undefined;
    return reply.code(302).header('location', prReceiptHref(repo, n, { featureKey: feature, days })).send();
  });

  app.get<{ Params: { key: string } }>('/project/:key', async (req, reply) => {
    const days = parseDays(req.query, opts.defaultDays);
    const vm = buildProjectDetail(getDb(), { projectKey: req.params.key, days });
    if (!vm) {
      reply.code(404).type('text/html; charset=utf-8');
      return shell(
        { title: 'Project not found', days, crumbs: [spendCrumb(days), { label: 'Not found' }] },
        '<div class="card"><div class="hero">Not found</div></div>'
      );
    }
    const q = (typeof req.query === 'object' && req.query !== null ? req.query : {}) as Record<string, unknown>;
    // What's worth a look on its features or in its sessions.
    const findings = buildRailFindings(getDb(), {
      hidden: hiddenProjectPatterns(),
      muted: mutedAnomalyKinds(),
      within: { featureKeys: vm.features.map((f) => f.featureKey), sessionIds: vm.sessions.map((s) => s.sessionId) },
    });
    const body = renderProject({ vm, tab: projectTab(q.tab), all: q.all === '1', findings });
    reply.type('text/html; charset=utf-8');
    return shell(
      { title: `${vm.projectName} · Tokentrail`, activeTab: 'project', days, crumbs: [spendCrumb(days), { label: vm.projectName }] },
      body
    );
  });

  // Today is home. A window or source in the query means an old Overview
  // link (Spend lives at /spend now), so it goes there instead.
  app.get('/', async (req, reply) => {
    const q = req.query as Record<string, unknown> | undefined;
    if (q && (q.days !== undefined || q.source !== undefined)) return moved('/spend')(req, reply);
    if (opts.freshen !== false) freshenIfStale();
    const db = getDb();
    const hidden = hiddenProjectPatterns();
    const now = new Date();
    const vm = buildTodayVM(db, { hidden });
    const cfg = getConfig();
    const budget = buildBudget(db, { budgetUsd: cfg.monthlyBudgetUsd, cycleStartDay: cfg.budgetCycleStartDay, sourceBudgets: cfg.sourceBudgets });
    const limits = opts.limits ? ((await opts.limits().catch(() => null)) as ClaudeLimits | null) : null;
    const head = {
      trail: buildDayTrail(db, { now, hidden }),
      figures: buildTodayFigures(db, { now, hidden, budget, limits }),
      now,
      built: { built: buildWhatItBuilt(db, { now, hidden }), by: builtTab(q?.by) },
      rail: {
        running: runningHtml(),
        findings: buildRailFindings(db, { hidden, now, muted: mutedAnomalyKinds() }),
        costs: prCosts(db, vm.shipped.merged ?? []),
      },
    };
    reply.type('text/html; charset=utf-8');
    return shell(
      { title: 'Today · Tokentrail', activeTab: 'today', days: opts.defaultDays, scripts: ['today.js'] },
      renderToday(vm, head)
    );
  });

  app.get('/welcome', async (_req, reply) => {
    reply.type('text/html; charset=utf-8');
    return shell(
      { title: 'Welcome · Tokentrail', activeTab: 'welcome', days: opts.defaultDays },
      renderTrailMap({ mode: 'welcome', setupStatus: readSetupStatus(), firstLook: weekLook(getDb(), hiddenProjectPatterns()) }),
    );
  });

  app.get('/findings', async (req, reply) => {
    const showDismissed = parseShowDismissed(req.query);
    const vm = buildWorthALook(getDb(), { showDismissed, hidden: hiddenProjectPatterns(), muted: mutedAnomalyKinds() });
    reply.type('text/html; charset=utf-8');
    // The trail's own health heads the page when something's wrong; the
    // header's dot links here.
    const trail = health();
    return renderShell(
      { title: 'Findings · Tokentrail', activeTab: 'findings', days: opts.defaultDays, health: trail },
      renderWorthALook(vm, { health: trail })
    );
  });

  app.get('/limits', async (_req, reply) => {
    const db = getDb();
    const cfg = getConfig();
    const budget = buildBudget(db, { budgetUsd: cfg.monthlyBudgetUsd, cycleStartDay: cfg.budgetCycleStartDay, sourceBudgets: cfg.sourceBudgets });
    const limits = opts.limits ? await opts.limits().catch(() => null) : null;
    const vm = buildLimitsPage({ now: new Date(), limits, budget });
    reply.type('text/html; charset=utf-8');
    return shell(
      { title: 'Limits · Tokentrail', activeTab: 'limits', days: opts.defaultDays },
      renderLimits(vm, { planFit: planFit(db), audit: meterAudit(db) })
    );
  });

  app.get('/today', moved('/'));
  app.get('/worth-a-look', moved('/findings'));
  app.get('/meter', moved('/limits'));

  app.get('/api/meter', async () => ({ schema: 'tokentrail.meter.v1', estimated: true, ...meterAudit(getDb()) }));

  app.get('/api/plan-fit', async () => ({ schema: 'tokentrail.plan.v1', ...planFit(getDb()) }));

  // ⌘K asks on each keystroke (client/jump.ts). Never freshens: typing
  // shouldn't run an ingest, and what it names changes slowly.
  app.get('/api/jump', async (req, reply) => {
    const q = (req.query as Record<string, unknown> | null)?.q;
    reply.header('Cache-Control', 'no-store');
    return searchJump(getDb(), typeof q === 'string' ? q : '', { hidden: hiddenProjectPatterns(), now: new Date(now()) });
  });

  app.get('/api/today', async (_req, reply) => {
    if (opts.freshen !== false) freshenIfStale();
    const hidden = hiddenProjectPatterns();
    const muted = mutedAnomalyKinds();
    const today = buildToday(getDb(), { hidden, baseUrl, muted });
    const limits = opts.limits ? await opts.limits().catch(() => null) : null;
    // Outside buildToday's cache: the countdowns and what counts as a fresh
    // change move with the clock.
    const alerts = readSettings().alerts.findings
      ? findingAlerts(getDb(), { hiddenKeys: hiddenFeatureKeys(getDb(), hidden), muted, now: new Date(now()) })
      : [];
    const payload: TodayPayload = { ...today, limits, running: running(), findingAlerts: alerts, glance: glance(today, limits, hidden, muted) };
    reply.type('application/json; charset=utf-8');
    return payload;
  });

  // Today fetches its "Running now" panel again each minute.
  app.get('/fragment/running', async (_req, reply) => {
    reply.type('text/html; charset=utf-8').header('Cache-Control', 'no-store');
    return runningHtml();
  });

  // `tokentrail statusline` posts what Claude Code handed it and prints a
  // line from the answer. A POST, so it carries the daemon token: it also
  // stores the limit windows. Never waits on ingest.
  app.post('/api/statusline', async (req, reply) => {
    const input = parseStatuslineInput(req.body);
    const now = Date.now();
    if (input.rateLimits && opts.observeLimits) {
      try { opts.observeLimits(input.rateLimits, now); } catch { /* the line still prints */ }
    }
    if (input.sessionId && input.cache?.observed) {
      const { ttl, warm, expiresAt, recacheTokens } = input.cache;
      observeCacheReport(cacheReports, input.sessionId, { ttl, warm, expiresAt, recacheTokens }, (opts.now ?? Date.now)());
    }
    if (opts.freshen !== false) freshenIfStale();
    const limits = opts.limits ? ((await opts.limits().catch(() => null)) as TodayPayload['limits']) : null;
    reply.type('application/json; charset=utf-8');
    return buildStatusline(getDb(), input, { now, limits, hidden: hiddenProjectPatterns(), baseUrl });
  });

  app.post<{ Params: { id: string } }>('/api/anomalies/:id/dismiss', async (req, reply) => {
    return setAnomalyDismissed(req.params.id, true, reply);
  });

  app.post<{ Params: { id: string } }>('/api/anomalies/:id/restore', async (req, reply) => {
    return setAnomalyDismissed(req.params.id, false, reply);
  });

  // Snooze from Findings: `?days=` (whole days, 1 to 365; 7 when absent),
  // the same rule as `tokentrail anomaly snooze`.
  app.post<{ Params: { id: string }; Querystring: { days?: string } }>('/api/anomalies/:id/snooze', async (req, reply) => {
    const id = parseAnomalyId(req.params.id);
    const days = req.query.days === undefined ? 7 : Number(req.query.days);
    if (id === null || !validSnoozeDays(days)) return reply.code(400).send({ error: 'invalid id or days' });
    const db = getDb();
    if (snoozeRow(db, id, days, new Date(now())) !== null) return reply.code(204).send();
    if (!db.prepare('SELECT 1 FROM anomalies WHERE id = ?').get(id)) return reply.code(404).send({ error: 'not found' });
    return reply.code(409).send({ error: 'dismissed or settled' });
  });

  // Mute or unmute a kind (settings.json `mutedAnomalyKinds`), as
  // `tokentrail anomaly mute|unmute` does.
  app.post<{ Params: { kind: string; action: string } }>('/api/anomaly-kinds/:kind/:action', async (req, reply) => {
    const { kind, action } = req.params;
    if (action !== 'mute' && action !== 'unmute') return reply.code(404).send({ error: 'not found' });
    if (!setKindMuted(kind, action === 'mute')) return reply.code(400).send({ error: 'unknown kind' });
    return reply.code(204).send();
  });

  // Returns the SetupStatus object — no action performed.
  app.post('/api/setup/status', async (_req, reply) => {
    reply.type('application/json; charset=utf-8');
    return { ok: true, status: readSetupStatus() };
  });

  app.post('/api/setup/menubar-app', async (_req, reply) => {
    reply.type('application/json; charset=utf-8');
    try {
      installMenubarApp({}, pkgRoot());
      return { ok: true, status: readSetupStatus() };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        status: readSetupStatus(),
      };
    }
  });

  app.post('/api/setup/daemon', async (_req, reply) => {
    reply.type('application/json; charset=utf-8');
    try {
      installDaemon({}, pkgRoot());
      return { ok: true, status: readSetupStatus() };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        status: readSetupStatus(),
      };
    }
  });

  app.post('/api/setup/skills', async (_req, reply) => {
    reply.type('application/json; charset=utf-8');
    try {
      runInstallSkills();
      return { ok: true, status: readSetupStatus() };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        status: readSetupStatus(),
      };
    }
  });

  app.get('/settings', async (_req, reply) => {
    const vm = buildSettingsVM(getDb());
    const body = renderSettings(vm);
    reply.type('text/html; charset=utf-8');
    return shell({ title: 'Tokentrail · Settings', activeTab: 'settings', days: opts.defaultDays }, body);
  });

  app.get('/api/settings', async () => buildSettingsVM(getDb()));

  // Partial update: a body may carry `llm`, `hiddenProjects`, or both.
  // Whatever it omits is preserved from the file, so the LLM form and the
  // hidden-projects controls can save independently.
  app.post('/api/settings', async (req, reply) => {
    const body = req.body as Partial<Settings>;
    const current = readSettings();

    let llm = current.llm;
    if (body?.llm !== undefined) {
      const backend = body.llm?.backend;
      if (!backend || !['ollama', 'openrouter', 'none', 'auto'].includes(backend)) {
        reply.code(400);
        return { error: 'invalid backend' };
      }
      llm = {
        backend,
        openrouter: {
          apiKey: body.llm?.openrouter?.apiKey === '__KEEP__'
            ? current.llm.openrouter.apiKey
            : (body.llm?.openrouter?.apiKey ?? null),
          model: body.llm?.openrouter?.model ?? current.llm.openrouter.model,
        },
        ollama: {
          baseUrl: body.llm?.ollama?.baseUrl ?? current.llm.ollama.baseUrl,
          model: body.llm?.ollama?.model ?? current.llm.ollama.model,
        },
      };
    }

    let hiddenProjects = current.hiddenProjects;
    if (body?.hiddenProjects !== undefined) {
      if (!Array.isArray(body.hiddenProjects)) {
        reply.code(400);
        return { error: 'hiddenProjects must be an array of strings' };
      }
      hiddenProjects = body.hiddenProjects
        .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
        .map((p) => p.trim());
    }

    let alerts = current.alerts;
    if (body?.alerts !== undefined) {
      const a = body.alerts as unknown;
      if (!a || typeof a !== 'object') {
        reply.code(400);
        return { error: 'alerts must be an object' };
      }
      alerts = { ...current.alerts };
      for (const k of ALERT_KEYS) {
        const v = (a as Record<string, unknown>)[k];
        if (v === undefined) continue;
        if (typeof v !== 'boolean') {
          reply.code(400);
          return { error: `alerts.${k} must be true or false` };
        }
        alerts[k] = v;
      }
    }

    if (body?.llm === undefined && body?.hiddenProjects === undefined && body?.alerts === undefined) {
      reply.code(400);
      return { error: 'empty settings update' };
    }

    // Spread current so settings this form doesn't edit (pricing) survive a save.
    writeSettings({ ...current, llm, hiddenProjects, alerts });
    return { ok: true };
  });

  // Budget config lives in the Tokentrail config file, not settings.json —
  // kept as a separate endpoint so the two forms save independently.
  app.post('/api/budget', async (req, reply) => {
    const body = req.body as {
      monthlyBudgetUsd?: unknown; budgetCycleStartDay?: unknown;
      sourceBudgets?: { claude?: unknown; copilot?: unknown; codex?: unknown; cursor?: unknown };
    };
    // Maps blank/whitespace/null/undefined/0 -> null (no cap), matching the
    // config's canonical meaning (lib/config.ts positiveOrNull collapses
    // 0 -> null on load, so persisting 0 as a literal would silently
    // "reset" on the next read). Negative/NaN -> undefined (invalid -> 400).
    const posOrNull = (v: unknown): number | null | undefined => {
      if (v === null || v === undefined || String(v).trim() === '') return null;
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0) return undefined; // undefined = invalid
      if (n === 0) return null; // 0 means "no cap", same as blank
      return n;
    };
    const patch: BudgetPatch = {};
    if ('monthlyBudgetUsd' in body) {
      const m = posOrNull(body.monthlyBudgetUsd);
      if (m === undefined) { reply.code(400); return { error: 'monthlyBudgetUsd must be >= 0 or blank' }; }
      patch.monthlyBudgetUsd = m;
    }
    if ('budgetCycleStartDay' in body && body.budgetCycleStartDay != null) {
      const d = Number(body.budgetCycleStartDay);
      if (!Number.isInteger(d) || d < 1 || d > 28) { reply.code(400); return { error: 'budgetCycleStartDay must be 1-28' }; }
      patch.budgetCycleStartDay = d;
    }
    if (body.sourceBudgets) {
      const sb: Partial<SourceBudgets> = {};
      for (const k of ['claude', 'copilot', 'codex', 'cursor'] as const) {
        if (k in body.sourceBudgets) {
          const v = posOrNull((body.sourceBudgets as Record<string, unknown>)[k]);
          if (v === undefined) { reply.code(400); return { error: `${k} cap must be >= 0 or blank` }; }
          sb[k] = v;
        }
      }
      patch.sourceBudgets = sb;
    }
    try {
      const { path } = saveBudgetConfig(patch);
      return { ok: true, path };
    } catch (err) {
      reply.code(500);
      return { error: err instanceof Error ? err.message : String(err) };
    }
  });

  app.get('/api/infer-mainline/stream', async (_req, reply) => {
    const { inferMainlineFeatures } = await import('../services/mainline-inference.js');
    const { runRollup } = await import('../commands/rollup.js');
    const { getLLMClient } = await import('../lib/llm.js');
    const { getDb } = await import('../db/db.js');

    reply.raw.setHeader('Content-Type', 'text/event-stream');
    reply.raw.setHeader('Cache-Control', 'no-cache');
    reply.raw.setHeader('Connection', 'keep-alive');
    reply.raw.setHeader('X-Accel-Buffering', 'no');
    reply.raw.flushHeaders?.();

    const send = (event: string, data: unknown) => {
      reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    try {
      const db = getDb();
      const stuckCleared = db
        .prepare(
          `DELETE FROM mainline_inference_runs
           WHERE session_id IN (
             SELECT DISTINCT session_id FROM usage_events
             WHERE inferred_feature_key = 'uncategorized-mainline'
           )`
        )
        .run().changes;
      send('start', { retriedSessions: stuckCleared });

      const summary = await inferMainlineFeatures(db, {
        getLLMClient,
        onProgress: (p) => send('progress', p),
      });
      send('rollup', {});
      await runRollup();
      send('done', { summary, retriedSessions: stuckCleared });
    } catch (e) {
      send('error', { message: e instanceof Error ? e.message : String(e) });
    } finally {
      reply.raw.end();
    }
  });

  app.get('/api/ollama/models', async (req) => {
    const q = req.query as { baseUrl?: string };
    const baseUrl = q.baseUrl || readSettings().llm.ollama.baseUrl;
    // Ollama's model list lives at /api/tags on the root host — not on the
    // OpenAI-compat /v1 subpath. Strip a trailing /v1 if the user configured
    // the OpenAI-compat base URL (which is what Save writes by default).
    const tagsUrl = baseUrl.replace(/\/v1\/?$/, '').replace(/\/$/, '') + '/api/tags';
    const offline = offlineReason(readNetworkInputs());
    if (offline && !isLoopbackUrl(tagsUrl)) return { ok: false, error: `Tokentrail is ${offline}` };
    try {
      const r = await fetch(tagsUrl);
      if (!r.ok) return { ok: false, error: `tags ${r.status}` };
      const data = (await r.json()) as { models?: Array<{ name: string }> };
      return { ok: true, models: (data.models ?? []).map((m) => m.name).sort() };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });

  app.post('/api/settings/test', async (req) => {
    const { backend, model } = req.body as { backend: string; model?: string };
    const c = getLLMClient({ backend: backend as any, model });
    if (!c) {
      const offline = offlineReason(readNetworkInputs());
      return { ok: false, error: offline ? `Tokentrail is ${offline}` : 'backend not configured' };
    }
    const t0 = Date.now();
    try {
      await c.client.chat.completions.create({
        model: c.model,
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: 1,
      });
      return { ok: true, latencyMs: Date.now() - t0 };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });

  app.get('/manifest.webmanifest', async (_req, reply) => {
    reply.type('application/manifest+json; charset=utf-8');
    return {
      name: 'Tokentrail',
      short_name: 'Tokentrail',
      description: 'The trail-map and ledger for AI spend.',
      start_url: '/',
      scope: '/',
      display: 'standalone',
      orientation: 'portrait',
      background_color: '#f3f1eb',
      theme_color: '#f3f1eb',
      icons: [
        { src: '/static/icon-192.png', sizes: '192x192', type: 'image/png' },
        { src: '/static/icon-512.png', sizes: '512x512', type: 'image/png' },
        { src: '/static/icon-512-maskable.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      ],
    };
  });

  app.get('/sw.js', async (_req, reply) => {
    reply.type('text/javascript; charset=utf-8');
    reply.header('cache-control', 'no-cache');
    return serviceWorkerJs();
  });

  // Static asset serving — small bespoke handler instead of @fastify/static
  // to keep dep count low. Only allows files whose basename matches a
  // whitelist (no path traversal).
  const STATIC_ALLOW = new Set([
    // Every browser bundle, so a new entry can't be built and then refused.
    ...CLIENT_ENTRIES.map((entry) => `${entry}.js`),
    'dashboard.css',
    'uPlot.iife.min.js',
    'uPlot.min.css',
    'logo.png',
    'favicon.svg',
    'trail-map.css',
    'fonts.css',
    'icon-192.png',
    'icon-512.png',
    'icon-512-maskable.png',
  ]);

  app.get('/static/fonts/:name', async (req, reply) => {
    const name = (req.params as { name: string }).name;
    // Same no-traversal rule as /static/:name — a single flat basename.
    if (!/^[a-z0-9-]+\.woff2$/.test(name)) return reply.code(404).send('not found');
    try {
      const data = await readFile(join(STATIC_DIR, 'fonts', name));
      reply.type('font/woff2');
      reply.header('cache-control', 'public, max-age=86400');
      return data;
    } catch {
      return reply.code(404).send('not found');
    }
  });

  // Styles and scripts: answered with a 304 when the browser already has them.
  const sendStatic = (req: FastifyRequest, reply: FastifyReply, body: Buffer | string): FastifyReply | Buffer | string => {
    const etag = etagFor(body);
    reply.header('etag', etag);
    reply.header('cache-control', STATIC_CACHE_CONTROL);
    if (matchesEtag(req.headers['if-none-match'], etag)) return reply.code(304).send();
    return body;
  };

  app.get('/static/tokens.css', async (req, reply) => {
    reply.type('text/css; charset=utf-8');
    return sendStatic(req, reply, tokensCss());
  });

  app.get('/static/:name', async (req, reply) => {
    const name = (req.params as { name: string }).name;
    if (!STATIC_ALLOW.has(name)) return reply.code(404).send('not found');
    let data: Buffer | string;
    try {
      data = await readFile(join(STATIC_DIR, name));
    } catch (err) {
      // A source checkout has no prebuilt client bundles (the build makes
      // them), so bundle the page script from its TypeScript source.
      const entry = clientEntryFor(name);
      if (!entry) throw err;
      data = await devClientBundle(entry);
    }
    if (name.endsWith('.css')) reply.type('text/css; charset=utf-8');
    else if (name.endsWith('.js')) reply.type('application/javascript; charset=utf-8');
    else if (name.endsWith('.png')) reply.type('image/png');
    else if (name.endsWith('.svg')) reply.type('image/svg+xml');
    return sendStatic(req, reply, data);
  });

  return app;
}

// Reads are open to anything on this machine that can reach the port (the
// Host check keeps web pages out); writes need the token.
// The inference stream is a GET but rewrites attribution, so it counts as one.
function needsAuth(method: string, path: string): boolean {
  if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') return true;
  return path === '/api/infer-mainline/stream';
}

function readCookie(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq !== -1 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

function safeUsername(): string | null {
  try {
    return userInfo().username;
  } catch {
    return null;
  }
}

// A receipt's filters from its query string. Each part is optional; a
// malformed one is dropped rather than guessed at.
function parseReceiptFilter(query: unknown): ReceiptFilter {
  const q = (typeof query === 'object' && query !== null ? query : {}) as Record<string, unknown>;
  const out: ReceiptFilter = {};
  if (typeof q.feature === 'string' && q.feature) out.featureKey = q.feature;
  if (typeof q.project === 'string' && q.project) out.projectKey = q.project;
  if (typeof q.days === 'string') {
    const d = parseDays(q, 0);
    if (d > 0) out.days = d;
  }
  if (typeof q.pr === 'string') {
    const at = q.pr.lastIndexOf('#');
    const n = Number.parseInt(q.pr.slice(at + 1), 10);
    if (at > 0 && Number.isInteger(n) && n > 0) out.pr = { repo: q.pr.slice(0, at), number: n };
  }
  return out;
}

function parseDays(query: unknown, fallback: number): number {
  if (typeof query !== 'object' || query === null) return fallback;
  const raw = (query as Record<string, unknown>).days;
  if (typeof raw !== 'string') return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0 || n > 730) return fallback;
  return n;
}

function parseSource(query: unknown): SourceScope | null {
  if (typeof query !== 'object' || query === null) return null;
  const raw = (query as Record<string, unknown>).source;
  return isSourceScope(raw) ? raw : null;
}

function parseShowDismissed(query: unknown): boolean {
  if (typeof query !== 'object' || query === null) return false;
  const raw = (query as Record<string, unknown>).showDismissed;
  return raw === '1' || raw === 'true' || raw === 'on';
}

/** A positive integer id written plainly ("12", not "012" or "12a"), or null. */
function parseAnomalyId(rawId: string): number | null {
  const id = Number.parseInt(rawId, 10);
  return Number.isFinite(id) && id > 0 && String(id) === rawId ? id : null;
}

function setAnomalyDismissed(rawId: string, dismiss: boolean, reply: FastifyReply): FastifyReply {
  const id = parseAnomalyId(rawId);
  if (id === null) {
    return reply.code(400).send({ error: 'invalid id' });
  }
  const db = getDb();
  // Race-free: the guarded UPDATE is the source of truth. If it changes 0 rows,
  // either the row doesn't exist OR it's already in the requested state — a
  // follow-up SELECT disambiguates so the response code is correct under
  // concurrent double-clicks.
  const updateSql = dismiss
    ? `UPDATE anomalies SET dismissed_at = datetime('now') WHERE id = ? AND dismissed_at IS NULL`
    : `UPDATE anomalies SET dismissed_at = NULL, snoozed_until = NULL
       WHERE id = ? AND (dismissed_at IS NOT NULL OR snoozed_until IS NOT NULL)`;
  const info = db.prepare(updateSql).run(id);
  if (info.changes === 1) {
    return reply.code(204).send();
  }
  const row = db.prepare('SELECT 1 FROM anomalies WHERE id = ?').get(id);
  if (!row) {
    return reply.code(404).send({ error: 'not found' });
  }
  return reply.code(409).send({ error: dismiss ? 'already dismissed' : 'already active' });
}
