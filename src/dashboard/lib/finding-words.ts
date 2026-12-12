// A finding in words, for every place the dashboard shows one: a sentence
// title, a line of detail, and the rule that fired. Built from the stored
// figures and evidence rather than the detection's `reason`, which the CLI
// and Notion keep. The rules read their numbers from the detection's own
// config, so what a page says fired is what did.
import {
  ANOMALY,
  FINDING_GROUP,
  type AnomalyKind,
  type FindingGroup,
} from '../../../config/anomaly.js';
import { DRIFT } from '../../services/meter-audit.js';
import { REBUILD_WHEN, toolLabel } from '../../services/anomalies.js';
import { money } from '../ui/day-trail-svg.js';
import { dayNum } from '../ui/day-label.js';

/** What a finding's words are made from: one anomalies row, read back. */
export type FindingFacts = {
  kind: string;
  date: string;
  featureKey: string | null;
  sessionId: string | null;
  amount: number;
  baseline: number;
  multiplier: number;
  extraUsd: number | null;
  evidence: Record<string, unknown> | null;
  reason: string;
};

/** Past this a multiplier means "nothing to compare with" (a feature new this
 *  week is stored as 9999×), not a real ratio. */
export const NO_BASELINE_MULT = 999;

const isKind = (k: string): k is AnomalyKind => Object.prototype.hasOwnProperty.call(FINDING_GROUP, k);

/** Fix now, Habits or FYI. A kind from an older version is FYI. */
export function findingGroup(kind: string): FindingGroup {
  return isKind(kind) ? FINDING_GROUP[kind] : 'fyi';
}

export const GROUP_NAMES: Record<FindingGroup, string> = { fix: 'Fix now', habit: 'Habits', fyi: 'FYI' };

/** Each kind's name, plural, for the rule line and the mute button. */
const KIND_NAMES: Record<AnomalyKind, string> = {
  retry_loop: 'Retry loops',
  cache_rebuild: 'Cache rebuilds',
  runaway_agent: 'Runaway agents',
  spike_day: 'Heavy days',
  burning_feature: 'Busy features',
  hot_session: 'Costly sessions',
  meter_drift: 'Meter drift',
};

export function kindName(kind: string): string {
  if (isKind(kind)) return KIND_NAMES[kind];
  const words = kind.replace(/_/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * The dollars a finding is ranked on: what a mechanical fix would have saved,
 * or how far spend ran past its usual. A meter rate has none.
 */
export function impactUsd(f: Pick<FindingFacts, 'kind' | 'amount' | 'baseline' | 'extraUsd'>): number {
  if (f.extraUsd !== null) return Math.max(0, f.extraUsd);
  if (f.kind === 'meter_drift') return 0;
  return Math.max(0, f.amount - f.baseline);
}

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
const times = (m: number): string => `${m.toFixed(1)}×`;
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const obj = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

/** "Sunday 7 December", from a yyyy-mm-dd, with no timezone shift. */
function longDay(ymd: string): string {
  const n = dayNum(ymd);
  if (n === null) return ymd;
  return new Date(n * 86_400_000).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
}

/** "7 Dec". */
export function shortDay(ymd: string): string {
  const n = dayNum(ymd);
  if (n === null) return ymd;
  return new Date(n * 86_400_000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
}

/** The cents a small figure needs: "$6.39", "$251". */
const dollars = (n: number): string => (n < 100 ? money(n, n % 1 !== 0) : money(n));

/** The sessions behind a finding, costliest first, with what each added when known. */
export function findingSessions(f: Pick<FindingFacts, 'sessionId' | 'evidence'>): Array<{ sessionId: string; extraUsd: number | null }> {
  const list = f.evidence?.sessions;
  if (Array.isArray(list)) {
    const out = list
      .map((s) => obj(s))
      .filter((s): s is Record<string, unknown> => s !== null && str(s.sessionId) !== null)
      .map((s) => ({ sessionId: s.sessionId as string, extraUsd: num(s.extraUsd) }));
    if (out.length > 0) return out;
  }
  return f.sessionId ? [{ sessionId: f.sessionId, extraUsd: null }] : [];
}

/** What happened, in one sentence with no full stop. */
export function findingTitle(f: FindingFacts): string {
  const ev = f.evidence;
  switch (f.kind) {
    case 'spike_day':
      return `${longDay(f.date)} came to ${money(f.amount)}`;
    case 'burning_feature':
      return `${f.featureKey ?? 'A feature'} took ${money(f.amount)} this week`;
    case 'hot_session':
      return `One session cost ${money(f.amount)} on ${shortDay(f.date)}`;
    case 'runaway_agent': {
      const what = str(ev?.runKind) === 'workflow' ? 'Workflow' : str(ev?.agentType) ?? 'subagent';
      return f.multiplier < NO_BASELINE_MULT
        ? `One ${what} run cost ${times(f.multiplier)} a typical big run`
        : `One ${what} run cost ${money(f.amount)}`;
    }
    case 'cache_rebuild': {
      const n = num(ev?.rebuilds);
      const sessions = findingSessions(f).length;
      const where = sessions > 1 ? ` in ${sessions} sessions` : '';
      if (n === null) return 'The cache was re-written instead of read';
      return str(ev?.mainCause) === 'other'
        ? `${plural(n, 'call')} re-wrote the cache after a change of model or settings`
        : `The cache lapsed before ${plural(n, 'call')}${where}`;
    }
    case 'retry_loop': {
      const longest = obj(ev?.longest);
      const turns = num(longest?.failedTurns);
      const tool = str(longest?.tool);
      if (turns === null || tool === null) return 'Tool calls kept failing in a row';
      const run = num(longest?.tools) === 1
        ? `${turns} failed ${toolLabel(tool)} calls in a row`
        : `${turns} failed calls in a row, mostly ${toolLabel(tool)}`;
      const loops = num(ev?.loops) ?? 1;
      return loops > 1 ? `${plural(loops, 'retry loop')}; the longest, ${run}` : run;
    }
    case 'meter_drift': {
      const drop = f.baseline > 0 ? Math.round((1 - f.amount / f.baseline) * 100) : null;
      return drop !== null && drop > 0
        ? `A point of the weekly limit bought ${drop}% less`
        : 'A point of the weekly limit bought less';
    }
    default:
      return f.reason.replace(/`/g, '');
  }
}

/** The figures behind the title, as sentences. Empty when there's nothing to add. */
export function findingDetail(f: FindingFacts): string {
  const ev = f.evidence;
  const realRatio = f.multiplier > 1 && f.multiplier < NO_BASELINE_MULT;
  switch (f.kind) {
    case 'spike_day':
      return realRatio
        ? `${times(f.multiplier)} the median day of the week before, ${money(f.baseline)}.`
        : '';
    case 'burning_feature':
      return f.baseline > 0
        ? `Up from ${money(f.baseline)} the week before${realRatio ? ` (${times(f.multiplier)})` : ''}.`
        : 'None the week before.';
    case 'hot_session':
      return realRatio
        ? `${times(f.multiplier)} a usual big session: the 90th percentile of the last ${ANOMALY.hotSession.windowDays} days is ${money(f.baseline)}.`
        : '';
    case 'runaway_agent': {
      const description = str(ev?.description);
      const agents = num(ev?.agents);
      const what = str(ev?.runKind) === 'workflow'
        ? agents !== null ? `${plural(agents, 'agent')}, ` : ''
        : description ? `“${description}”, ` : '';
      const others = num(ev?.othersFlagged) ?? 0;
      const more = others > 0 ? ` ${plural(others, 'other run')} in the session went past it too.` : '';
      return `${what}${money(f.amount)} against ${dollars(f.baseline)} for a typical big run.${more}`;
    }
    case 'cache_rebuild': {
      const days = num(ev?.windowDays) ?? ANOMALY.cacheRebuild.windowDays;
      const cause = str(ev?.mainCause);
      const when = cause && cause in REBUILD_WHEN ? REBUILD_WHEN[cause as keyof typeof REBUILD_WHEN] : null;
      const extra = f.extraUsd ?? f.amount;
      return `Each re-sent the whole context at the write rate: ~${dollars(extra)} more than a warm cache over ${days} days`
        + `${when ? `. Most came ${when}` : ''}.`;
    }
    case 'retry_loop': {
      const days = num(ev?.windowDays) ?? ANOMALY.retryLoop.windowDays;
      const unchanged = num(obj(ev?.longest)?.unchanged) ?? 0;
      const extra = f.extraUsd ?? f.amount;
      const same = unchanged > 0 ? ` In the longest, ${plural(unchanged, 'call was', 'calls were')} the same call unchanged.` : '';
      return `~${dollars(extra)} over ${days} days went to calls that failed again.${same}`;
    }
    case 'meter_drift':
      return `${money(f.amount, true)} of Claude Code use per point in the week to ${shortDay(f.date)}, `
        + `against ${money(f.baseline, true)} in the weeks before. The model mix or cache use may explain it.`;
    default:
      return '';
  }
}

/** The rule that fired, from the thresholds detection uses. Null for a kind it no longer has. */
export function findingRule(kind: string): string | null {
  switch (kind) {
    case 'spike_day': {
      const r = ANOMALY.spikeDay;
      return `a day at ${r.multiplier}× or more the median of the ${r.windowDays} days before it, and $${r.floorUsd} or more.`;
    }
    case 'burning_feature': {
      const r = ANOMALY.burningFeature;
      return `a feature's last 7 days at ${r.multiplier}× or more its 7 days before, and $${r.floorUsd} or more.`;
    }
    case 'hot_session': {
      const r = ANOMALY.hotSession;
      return `a session at ${r.multiplier}× or more the 90th-percentile session of the last ${r.windowDays} days, and $${r.floorUsd} or more.`;
    }
    case 'runaway_agent': {
      const r = ANOMALY.runawayAgent;
      return `a subagent or Workflow run at ${r.multiplier}× or more the 90th-percentile run of its kind over ${r.windowDays} days, `
        + `and $${r.floorUsd} or more. It needs ${r.minRuns} runs to compare with.`;
    }
    case 'cache_rebuild': {
      const r = ANOMALY.cacheRebuild;
      return `${r.minRebuilds} or more calls in ${r.windowDays} days that re-wrote a large context instead of reading it from the cache, `
        + `priced as the extra over a warm cache, and $${r.floorUsd} or more. Compaction's rewrite doesn't count.`;
    }
    case 'retry_loop': {
      const r = ANOMALY.retryLoop;
      return `${r.minFailedTurns} or more turns in a row whose tool calls all failed, priced as every turn after the first, `
        + `and $${r.floorUsd} or more over ${r.windowDays} days.`;
    }
    case 'meter_drift':
      return `a closed week whose limit points each bought ${Math.round(DRIFT.drop * 100)}% less use or worse than the median of the ${DRIFT.baselineWeeks} weeks before.`;
    default:
      return null;
  }
}

/** Where a finding opens: the feature, the day, limits, or the costliest session. */
export function findingHref(f: Pick<FindingFacts, 'kind' | 'date' | 'featureKey' | 'sessionId' | 'evidence'>): string | null {
  if (f.featureKey) return `/feature/${encodeURIComponent(f.featureKey)}`;
  if (f.kind === 'meter_drift') return '/limits';
  if (f.kind === 'spike_day' && dayNum(f.date) !== null) {
    const d = f.date.slice(0, 10);
    return `/spend?from=${d}&to=${d}`;
  }
  const first = findingSessions(f)[0];
  return first ? `/session/${encodeURIComponent(first.sessionId)}` : null;
}

/** What a finding's "Open" does, said plainly. */
export function openText(href: string, sessions: number): string {
  if (href.startsWith('/feature/')) return 'Open the feature';
  if (href.startsWith('/session/')) return sessions > 1 ? `Open the costliest of ${sessions} sessions` : 'Open the session';
  if (href.startsWith('/spend?')) return 'Open the day';
  if (href === '/limits') return 'Open limits';
  return 'Open';
}
