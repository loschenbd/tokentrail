import type DatabaseType from 'better-sqlite3';
import { aggregateUsageDetail } from '../lib/feature-aggregate.js';
import {
  eventsVisiblePredicate,
  hiddenFeatureKeys,
  matchesHiddenPattern,
} from '../dashboard/lib/hidden-projects.js';
import { bucketProject } from '../dashboard/lib/project-bucket.js';
import {
  csvCell,
  fail,
  hiddenPatternsSafe,
  openDbFor,
  printCsv,
} from '../lib/output-format.js';

// `tokentrail export --focus`: the ledger as a FinOps FOCUS cost-and-usage
// CSV, so spend can sit beside cloud bills in FinOps tools.
//
// Columns follow FOCUS 1.5 (focus.finops.org). One row per local day ×
// service (Claude Code, GitHub Copilot, Codex) × model × feature. Every cost column
// carries the same API-equivalent estimate: nothing here is a billed amount.
// Tokentrail-specific columns use the spec's x_ prefix for custom columns.

export const FOCUS_VERSION = '1.5';

export const FOCUS_COLUMNS = [
  'BillingPeriodStart',
  'BillingPeriodEnd',
  'ChargePeriodStart',
  'ChargePeriodEnd',
  'BillingAccountId',
  'BillingAccountName',
  'BillingCurrency',
  'BilledCost',
  'EffectiveCost',
  'ListCost',
  'ContractedCost',
  'ChargeCategory',
  'ChargeClass',
  'ChargeFrequency',
  'ChargeDescription',
  'ServiceProviderName',
  'HostProviderName',
  'InvoiceIssuerName',
  'ServiceName',
  'ServiceCategory',
  'ServiceSubcategory',
  'ResourceId',
  'ResourceName',
  'ResourceType',
  'ConsumedQuantity',
  'ConsumedUnit',
  'PricingQuantity',
  'PricingUnit',
  'Tags',
  'x_Estimated',
  'x_Source',
  'x_InputTokens',
  'x_OutputTokens',
  'x_CacheReadTokens',
  'x_CacheWriteTokens',
  'x_Events',
  'x_Sessions',
] as const;

export type FocusColumn = (typeof FOCUS_COLUMNS)[number];
export type FocusRow = Record<FocusColumn, string | number | null>;

type Service = { key: string; name: string; provider: string };

// usage_events.source → the FOCUS service it belongs to. Claude Code writes
// both 'jsonl' (transcripts) and 'hook' (session-end snapshots).
function serviceFor(source: string): Service {
  if (source === 'jsonl' || source === 'hook') return { key: 'claude', name: 'Claude Code', provider: 'Anthropic' };
  if (source === 'copilot') return { key: 'copilot', name: 'GitHub Copilot', provider: 'GitHub' };
  if (source === 'codex') return { key: 'codex', name: 'Codex', provider: 'OpenAI' };
  return { key: source, name: source, provider: source };
}

const pad2 = (n: number): string => String(n).padStart(2, '0');

function localDate(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** Local midnight of a YYYY-MM-DD day (plus `addDays`), as FOCUS's UTC YYYY-MM-DDTHH:mm:ssZ. */
export function localMidnightUtc(day: string, addDays = 0, addMonths = 0): string {
  const [y, m, d] = day.split('-').map((s) => Number.parseInt(s, 10)) as [number, number, number];
  return new Date(y, m - 1 + addMonths, d + addDays).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

const round6 = (n: number): number => Math.round(n * 1e6) / 1e6;

export function buildFocusRows(
  db: DatabaseType.Database,
  opts: { days: number; now?: Date; hidden?: string[] }
): FocusRow[] {
  const days = Math.max(1, opts.days);
  const now = opts.now ?? new Date();
  const fromDate = localDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() - (days - 1)));
  const toDate = localDate(now);
  const hidden = opts.hidden ?? [];
  const hiddenKeys = hiddenFeatureKeys(db, hidden);
  const hiddenKeySet = new Set(hiddenKeys);

  const detail = aggregateUsageDetail(db, {
    fromDate,
    toDate,
    visibleSql: eventsVisiblePredicate(hidden, hiddenKeys, 'e'),
  });

  // Merge Claude's two source tags into one service row.
  type Acc = {
    date: string;
    service: Service;
    sources: Set<string>;
    model: string;
    featureKey: string;
    featureName: string;
    repos: Set<string>;
    branches: Set<string>;
    sessions: Set<string>;
    events: number;
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    cost: number;
  };
  const merged = new Map<string, Acc>();
  for (const r of detail) {
    const service = serviceFor(r.source);
    const id = [r.date, service.key, r.model, r.featureKey].join('\u0000');
    let a = merged.get(id);
    if (!a) {
      a = {
        date: r.date, service, sources: new Set(), model: r.model, featureKey: r.featureKey,
        featureName: r.featureName, repos: new Set(), branches: new Set(), sessions: new Set(),
        events: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0,
      };
      merged.set(id, a);
    }
    a.sources.add(r.source);
    for (const x of r.repos) a.repos.add(x);
    for (const x of r.branches) a.branches.add(x);
    for (const x of r.sessionIds) a.sessions.add(x);
    a.events += r.events;
    a.input += r.inputTokens;
    a.output += r.outputTokens;
    a.cacheRead += r.cacheReadTokens;
    a.cacheWrite += r.cacheWriteTokens;
    a.cost += r.cost;
  }

  const rows: FocusRow[] = [];
  const sorted = [...merged.values()].sort(
    (a, b) => a.date.localeCompare(b.date) || a.service.key.localeCompare(b.service.key) ||
      a.model.localeCompare(b.model) || a.featureKey.localeCompare(b.featureKey)
  );
  for (const a of sorted) {
    const repoCsv = [...a.repos].sort().join(',');
    const project = bucketProject({ featureKey: a.featureKey, featureName: a.featureName, repo: repoCsv || null });
    if (
      hiddenKeySet.has(a.featureKey) ||
      matchesHiddenPattern(hidden, project.projectKey, project.projectName, a.featureKey, a.featureName)
    ) {
      continue;
    }
    const tokens = a.input + a.output + a.cacheRead + a.cacheWrite;
    const cost = round6(a.cost);
    const monthStart = `${a.date.slice(0, 7)}-01`;
    const tags: Record<string, string> = {
      feature: a.featureKey,
      feature_name: a.featureName,
      project: project.projectName,
    };
    if (a.branches.size > 0) tags.branch = [...a.branches].sort().join(',');
    if (repoCsv) tags.repo = repoCsv;
    rows.push({
      BillingPeriodStart: localMidnightUtc(monthStart),
      BillingPeriodEnd: localMidnightUtc(monthStart, 0, 1),
      ChargePeriodStart: localMidnightUtc(a.date),
      ChargePeriodEnd: localMidnightUtc(a.date, 1),
      BillingAccountId: 'tokentrail-local',
      BillingAccountName: 'Tokentrail local ledger',
      BillingCurrency: 'USD',
      BilledCost: cost,
      EffectiveCost: cost,
      ListCost: cost,
      ContractedCost: cost,
      ChargeCategory: 'Usage',
      ChargeClass: null,
      ChargeFrequency: 'Usage-Based',
      ChargeDescription:
        `Estimated cost of ${a.model} tokens in ${a.service.name} for feature "${a.featureName}" ` +
        '(API-equivalent list price; estimated, not a billed amount)',
      ServiceProviderName: a.service.provider,
      HostProviderName: a.service.provider,
      InvoiceIssuerName: a.service.provider,
      ServiceName: a.service.name,
      ServiceCategory: 'AI and Machine Learning',
      ServiceSubcategory: 'Generative AI',
      ResourceId: a.model,
      ResourceName: a.model,
      ResourceType: 'Model',
      ConsumedQuantity: tokens,
      ConsumedUnit: 'Tokens',
      PricingQuantity: round6(tokens / 1_000_000),
      PricingUnit: '1000000 Tokens',
      Tags: JSON.stringify(tags),
      x_Estimated: 'true',
      x_Source: [...a.sources].sort().join(','),
      x_InputTokens: a.input,
      x_OutputTokens: a.output,
      x_CacheReadTokens: a.cacheRead,
      x_CacheWriteTokens: a.cacheWrite,
      x_Events: a.events,
      x_Sessions: a.sessions.size,
    });
  }
  return rows;
}

export function focusCsv(rows: FocusRow[], opts: { days: number; comment?: boolean }): string {
  const lines: string[] = [];
  if (opts.comment !== false) {
    lines.push(
      `# Tokentrail FOCUS ${FOCUS_VERSION} export · last ${opts.days} day${opts.days === 1 ? '' : 's'} · ` +
        'every cost column (BilledCost, EffectiveCost, ListCost, ContractedCost) is the same estimate at API list prices, not a billed amount'
    );
  }
  lines.push(FOCUS_COLUMNS.join(','));
  for (const r of rows) lines.push(FOCUS_COLUMNS.map((c) => csvCell(r[c])).join(','));
  return lines.join('\n') + '\n';
}

export async function runExport(opts: { focus?: boolean; days?: number; comment?: boolean }): Promise<void> {
  if (!opts.focus) {
    fail('Choose an export format. Today there is one: tokentrail export --focus [--days N]');
    return;
  }
  const db = openDbFor('csv');
  const days = Math.max(1, opts.days ?? 30);
  const rows = buildFocusRows(db, { days, hidden: hiddenPatternsSafe() });
  printCsv(focusCsv(rows, { days, comment: opts.comment }));
}
