// Whether the ledger is keeping up with the work, for the dot in the header,
// the status file (lib/status-file.ts) and `tokentrail doctor`. One answer
// instead of scattered "as of" labels: up to date, or the worst of what's
// wrong, with the rest listed. Pure, so each rule is tested on its own;
// freshen.ts supplies this process's readings and the ledger's.

import type { GithubHealth, NotionSync, PrLookup } from '../../lib/enrichment-state.js';
import { failureWords, type LookupFailure } from '../../lib/lookup-failure.js';
import type { UpgradeReadings } from '../../lib/upgrade-check.js';

export type TrailHealthState =
  | 'ok' | 'behind' | 'stalled' | 'demo' | 'enrich-failing' | 'sync-failing' | 'unpriced' | 'upgrade-failing';

export type IssueId =
  | 'capture-stalled' | 'github-failing' | 'github-token-missing' | 'enrichment-behind'
  | 'notion-failing' | 'unpriced-models' | 'upgrade-check-failed' | 'upgrade-backup-failed';

export type UnpricedModel = {
  model: string;
  /** Its calls in the last 30 days. */
  calls: number;
  /** The rate it borrows, e.g. "Claude Opus 5.5". */
  pricedAs: string;
  /** A Codex model: its rates come with a release, not from Anthropic's page. */
  openai?: boolean;
};

export type TrailIssue = {
  id: IssueId;
  state: TrailHealthState;
  /** "bad": the figures are stale. "warn": something needs a look. */
  level: 'bad' | 'warn';
  label: string;
  detail: string;
  /** What to do about it, when there is something. */
  fix?: string;
  /** For unpriced-models: which. */
  models?: UnpricedModel[];
};

export type TrailHealth = {
  state: TrailHealthState;
  /** A few words for the header. */
  label: string;
  /** One sentence for the tooltip. */
  detail?: string;
  /** Everything wrong, worst first; empty when up to date. */
  issues?: TrailIssue[];
};

/** What the ledger holds about the runs that leave this Mac, and about prices. */
export type LedgerReadings = {
  prLookup: PrLookup | null;
  github: GithubHealth | null;
  notion: NotionSync | null;
  unpriced: UnpricedModel[];
  /** The backup and the smoke test after the last upgrade. */
  upgrade?: UpgradeReadings;
};

export type FreshnessReadings = {
  /** When this process began. */
  startedAt: number;
  /** Whether the once-a-minute transcript read is running in this process. */
  liveIngest: boolean;
  /** Last transcript read that finished without an error; 0 if none yet. */
  lastIngestOkAt: number;
  /** Failed reads since the last good one. */
  ingestFailures: number;
  /** Whether commit and PR enrichment runs in this process at all. */
  enrichEnabled: boolean;
  /** Whether an enrichment run is going now. */
  enrichInFlight: boolean;
  /** Last enrichment run whose commit step succeeded; 0 if none yet. */
  lastEnrichOkAt: number;
};

/** With the live read on, a gap this long means capture has stopped. */
export const STALL_AFTER_MS = 15 * 60_000;
/** Enrichment runs hourly; three hours without a good run is behind. */
export const BEHIND_AFTER_MS = 3 * 60 * 60_000;
/** Failed reads in a row before the dot calls it a stall. */
export const STALL_FAILURES = 2;
/** A failure nothing has run past in a week is old news: the dot lets it go. */
export const ERROR_TTL_MS = 7 * 24 * 60 * 60_000;

const HOUR_MS = 60 * 60_000;

export const DEMO_HEALTH: TrailHealth = {
  state: 'demo',
  label: 'Demo data',
  detail: 'A fictional ledger: nothing here was read from this machine.',
};

const clock = (ms: number): string => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

const day = (ms: number): string => new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

const sameDay = (a: number, b: number): boolean => new Date(a).toDateString() === new Date(b).toDateString();

/** "09:05" today, "Dec 9, 09:05" before. */
const when = (ms: number, now: number): string => (sameDay(ms, now) ? clock(ms) : `${day(ms)}, ${clock(ms)}`);

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

function captureIssue(r: FreshnessReadings, now: number): TrailIssue | null {
  const stalled = (detail: string): TrailIssue => ({
    id: 'capture-stalled', state: 'stalled', level: 'bad', label: 'Capture stalled', detail,
  });
  if (r.ingestFailures >= STALL_FAILURES) {
    return stalled(r.lastIngestOkAt
      ? `Reading transcripts has failed ${r.ingestFailures} times in a row; the last good read was at ${clock(r.lastIngestOkAt)}.`
      : `Reading transcripts has failed ${r.ingestFailures} times in a row.`);
  }
  // Without the live read, transcripts are read when a page asks, so a quiet
  // spell is not a stall.
  if (r.liveIngest) {
    const since = r.lastIngestOkAt || r.startedAt;
    if (now - since > STALL_AFTER_MS) {
      return stalled(r.lastIngestOkAt
        ? `No transcript has been read since ${clock(r.lastIngestOkAt)}.`
        : `No transcript has been read since the dashboard started at ${clock(r.startedAt)}.`);
    }
  }
  return null;
}

function behindIssue(r: FreshnessReadings, now: number): TrailIssue | null {
  if (!r.enrichEnabled || r.enrichInFlight) return null;
  const since = r.lastEnrichOkAt || r.startedAt;
  const gap = now - since;
  if (gap <= BEHIND_AFTER_MS) return null;
  return {
    id: 'enrichment-behind',
    state: 'behind',
    level: 'warn',
    label: `Enrichment ${Math.floor(gap / HOUR_MS)} h behind`,
    detail: r.lastEnrichOkAt
      ? `Commits and PRs were last matched to sessions at ${clock(r.lastEnrichOkAt)}; spend is current.`
      : 'Commits and PRs have not been matched to sessions since the dashboard started; spend is current.',
  };
}

const fresh = (f: LookupFailure | null | undefined, now: number): f is LookupFailure =>
  !!f && now - Date.parse(f.at) <= ERROR_TTL_MS;

// The daemon reads .env once, at start (beside settings.json on a Homebrew
// install), and its hourly lookups inherit what it read.
const RESTART = 'then restart the daemon: `launchctl kickstart -k gui/$(id -u)/com.tokentrail.daemon`';

function githubIssue(l: LedgerReadings, now: number): TrailIssue | null {
  const f = l.github?.failure;
  if (fresh(f, now)) {
    const at = when(Date.parse(f.at), now);
    const issue = (label: string, detail: string, fix?: string): TrailIssue => ({
      id: 'github-failing', state: 'enrich-failing', level: 'warn', label, detail, ...(fix ? { fix } : {}),
    });
    const current = 'PRs stay as they were at the last good lookup; spend is current.';
    switch (f.kind) {
      case 'auth':
        return issue('GitHub refused the token',
          `PR lookups stopped: at ${at} ${failureWords('GitHub', f)}, so the token may have expired or been revoked. ${current}`,
          `Put a new GITHUB_TOKEN in .env, ${RESTART}.`);
      case 'rate-limit':
        return issue('GitHub rate limit',
          `At ${at} GitHub's rate limit stopped the PR lookups; the next hourly run tries again. ${current}`);
      case 'network':
        return issue("Can't reach GitHub",
          `At ${at} the PR lookups ${failureWords('GitHub', f)}; the next hourly run tries again. ${current}`);
      case 'access':
        return issue('GitHub refused access',
          `At ${at} ${failureWords('GitHub', f)}: the token can't read that repository. ${current}`,
          `Give GITHUB_TOKEN read access to the repository's pull requests, ${RESTART}.`);
      default:
        return issue('PR lookups failing',
          `${plural(f.calls, 'PR lookup')} failed at ${at}; the last: ${failureWords('GitHub', f)}. ` +
            `The next hourly run tries them again. ${current}`);
    }
  }
  // A token that went missing: earlier runs had one, the last didn't. It
  // may be on purpose (unsetting it is how GitHub is turned off), so it
  // clears a week after the token was last seen.
  const seen = l.github?.tokenSeenAt ? Date.parse(l.github.tokenSeenAt) : NaN;
  if (l.prLookup && !l.prLookup.token && Number.isFinite(seen) && now - seen <= ERROR_TTL_MS) {
    const last = Date.parse(l.prLookup.at);
    return {
      id: 'github-token-missing',
      state: 'enrich-failing',
      level: 'warn',
      label: 'No GitHub token',
      detail:
        `PR lookups had GITHUB_TOKEN until ${day(seen)}, but the last one, at ${when(last, now)}, had none, ` +
        `so PRs stay as they were then; spend is current. If you took it out on purpose, this clears on ${day(seen + ERROR_TTL_MS)}.`,
      fix: `Put GITHUB_TOKEN back in .env, ${RESTART}.`,
    };
  }
  return null;
}

function notionIssue(l: LedgerReadings, now: number): TrailIssue | null {
  const f = l.notion?.failure;
  if (!fresh(f, now)) return null;
  const at = when(Date.parse(f.at), now);
  const again = 'Run `tokentrail sync` again';
  const [detail, fix] = ((): [string, string] => {
    switch (f.kind) {
      case 'auth':
        return [`The sync stopped: at ${at} ${failureWords('Notion', f)}, so the token may have expired or been revoked.`,
          'Put a new NOTION_TOKEN in .env, then run `tokentrail sync`.'];
      case 'access':
        return [`At ${at} ${failureWords('Notion', f)}: the database may not be shared with your integration.`,
          'In Notion, add your integration to the database (… → Connections), then run `tokentrail sync`.'];
      case 'rate-limit':
        return [`At ${at} Notion's rate limit stopped the sync.`, `${again} in a few minutes.`];
      case 'network':
        return [`At ${at} the sync ${failureWords('Notion', f)}.`, `${again} once this Mac is online.`];
      default:
        return [`${plural(f.calls, 'Notion call')} failed in the sync at ${at}; the last: ${failureWords('Notion', f)}.`,
          `${again}; pages that failed are sent again.`];
    }
  })();
  return { id: 'notion-failing', state: 'sync-failing', level: 'warn', label: 'Notion sync failing', detail, fix };
}

function unpricedIssue(l: LedgerReadings): TrailIssue | null {
  const ms = l.unpriced;
  if (ms.length === 0) return null;
  const first = ms[0]!;
  const listed = ms.slice(0, 3).map((m) => `${m.model} (${plural(m.calls, 'call')}) as ${m.pricedAs}`);
  const more = ms.length > 3 ? ` and ${ms.length - 3} more` : '';
  const list = listed.length > 1 && !more
    ? `${listed.slice(0, -1).join(', ')} and ${listed[listed.length - 1]}`
    : listed.join(', ') + more;
  return {
    id: 'unpriced-models',
    state: 'unpriced',
    level: 'warn',
    label: `No rate for ${plural(ms.length, 'model')}`,
    detail: ms.length === 1
      ? `${first.model} has no rate of its own, so its ${plural(first.calls, 'call')} in the last 30 days are priced as ${first.pricedAs}.`
      : `${ms.length} models have no rate of their own, so their calls in the last 30 days are priced as the nearest model: ${list}.`,
    fix: [
      ms.some((m) => !m.openai) ? 'Run `tokentrail pricing refresh` for the latest rates, or set one with `tokentrail pricing set`.' : '',
      ms.some((m) => m.openai) ? 'OpenAI rates come with Tokentrail, so a newer version may have them.' : '',
    ].filter(Boolean).join(' '),
    models: ms,
  };
}

/**
 * What went wrong at the last upgrade, while that version is the one
 * running: the smoke test failed, or the ledger couldn't be copied first. A
 * newer version replaces both answers, so neither outlives its upgrade.
 */
function upgradeIssues(u: UpgradeReadings | undefined): TrailIssue[] {
  if (!u) return [];
  const out: TrailIssue[] = [];
  const s = u.smoke;
  if (s && s.version === u.running && !s.ok) {
    const [first, ...more] = s.failed;
    const what = first ? `${first.label}: ${first.detail}` : 'a check failed.';
    const also = more.length > 0 ? ` Also: ${more.map((f) => f.label).join(', ')}.` : '';
    out.push({
      id: 'upgrade-check-failed',
      state: 'upgrade-failing',
      level: 'warn',
      label: 'Upgrade check failed',
      detail: `After the upgrade to ${s.version}, the smoke test failed. ${what}${also}`,
      fix: 'Run `tokentrail smoke` to see each check, then `tokentrail smoke --record` once it passes. The ledger from before the upgrade is in its backups folder; `tokentrail doctor` shows where.',
    });
  }
  const b = u.backup;
  if (b && b.version === u.running && b.error) {
    out.push({
      id: 'upgrade-backup-failed',
      state: 'upgrade-failing',
      level: 'warn',
      label: `No backup before ${b.version}`,
      detail: `The ledger couldn't be copied before ${b.version} first opened it: ${b.error}`,
      fix: 'Check the disk has room for a copy of the ledger. The next upgrade tries again.',
    });
  }
  return out;
}

/** What the ledger says is wrong, without this process's readings: for `tokentrail doctor` when no daemon writes a status. */
export function ledgerIssues(l: LedgerReadings, now: number): TrailIssue[] {
  return [...upgradeIssues(l.upgrade), githubIssue(l, now), notionIssue(l, now), unpricedIssue(l)]
    .filter((i): i is TrailIssue => i !== null);
}

export function trailHealth(r: FreshnessReadings, now: number, ledger?: LedgerReadings): TrailHealth {
  const fromLedger = ledger ? ledgerIssues(ledger, now) : [];
  const issues = [
    captureIssue(r, now),
    ...fromLedger.filter((i) => i.state === 'upgrade-failing'),
    ...fromLedger.filter((i) => i.state === 'enrich-failing'),
    behindIssue(r, now),
    ...fromLedger.filter((i) => i.state !== 'enrich-failing' && i.state !== 'upgrade-failing'),
  ].filter((i): i is TrailIssue => i !== null);
  const [worst, ...rest] = issues;
  if (worst) {
    const also = rest.length > 0 ? ` Also: ${rest.map((i) => i.label).join('; ')}.` : '';
    return { state: worst.state, label: worst.label, detail: `${worst.detail}${also}`, issues };
  }
  const read = r.lastIngestOkAt ? `Transcripts read at ${clock(r.lastIngestOkAt)}` : 'Transcripts are read when a page loads';
  const enriched = r.enrichInFlight
    ? '; commits and PRs are being matched now'
    : r.lastEnrichOkAt
      ? `; commits and PRs matched at ${clock(r.lastEnrichOkAt)}`
      : '';
  return { state: 'ok', label: 'Up to date', detail: `${read}${enriched}.`, issues: [] };
}
