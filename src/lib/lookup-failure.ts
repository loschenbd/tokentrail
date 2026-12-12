// What went wrong with a call to GitHub or Notion, in a form trail health
// can explain. The PR lookup and the Notion sync each count their failed
// calls with a FailureTally, stop when going on can't help (a refused
// token, a rate limit, no network), and record the summary in the ledger
// (enrichment-state.ts). Both clients already log each failure and carry
// on; this only keeps what they logged.

export type FailureKind = 'auth' | 'access' | 'rate-limit' | 'network' | 'server' | 'other';

export type Classified = {
  kind: FailureKind;
  /** The HTTP status, or null when no answer came back. */
  status: number | null;
  /** The error's first line, cut short. */
  message: string;
};

export type LookupFailure = Classified & {
  /** ISO time the run ended. */
  at: string;
  /** Failed calls in the run. */
  calls: number;
  /** Whether the run gave up early. */
  stopped: boolean;
};

/** Every later call would fail the same way, so a run stops at the first. */
const STOPS: ReadonlySet<FailureKind> = new Set(['auth', 'rate-limit', 'network']);

const MESSAGE_MAX = 160;

function firstLine(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const line = raw.split('\n').map((l) => l.trim()).find(Boolean) ?? '';
  return line.length > MESSAGE_MAX ? `${line.slice(0, MESSAGE_MAX - 1)}…` : line;
}

function byStatus(status: number | null): FailureKind {
  if (status === null) return 'network';
  if (status === 401) return 'auth';
  if (status === 429) return 'rate-limit';
  if (status === 403 || status === 404) return 'access';
  if (status >= 500) return 'server';
  return 'other';
}

/**
 * An error from @octokit/rest. Its RequestError carries `status` and, when
 * GitHub answered, `response`; a fetch that never got an answer comes back
 * as status 500 with no response. A 403 is a rate limit when the headers
 * say none are left or the message says so (the secondary limit).
 */
export function classifyGithubError(err: unknown): Classified {
  const e = (err ?? {}) as { status?: unknown; response?: { headers?: Record<string, unknown> } };
  const message = firstLine(err);
  const answered = typeof e.status === 'number' && e.response !== undefined;
  const status = answered ? (e.status as number) : null;
  if (status === 403) {
    const left = e.response?.headers?.['x-ratelimit-remaining'];
    if (left === '0' || left === 0 || /rate limit/i.test(message)) return { kind: 'rate-limit', status, message };
    return { kind: 'access', status, message };
  }
  return { kind: byStatus(status), status, message };
}

/**
 * An error from @notionhq/client: an HTTP answer carries `status`; a
 * timeout or a fetch that failed does not. A 404 on the database means it
 * isn't shared with the integration.
 */
export function classifyNotionError(err: unknown): Classified {
  const e = (err ?? {}) as { status?: unknown };
  const status = typeof e.status === 'number' ? e.status : null;
  return { kind: byStatus(status), status, message: firstLine(err) };
}

/** Counts one run's failed calls and keeps the one worth explaining. */
export class FailureTally {
  private calls = 0;
  private kept: Classified | null = null;
  private stop = false;

  constructor(private readonly classify: (err: unknown) => Classified) {}

  note(err: unknown): void {
    const c = this.classify(err);
    this.calls += 1;
    // The failure that stopped the run explains it better than an earlier blip.
    if (!this.kept || STOPS.has(c.kind)) this.kept = c;
    if (STOPS.has(c.kind)) this.stop = true;
  }

  /** Failed calls so far. */
  get count(): number {
    return this.calls;
  }

  /** True once going on would only fail the same way. */
  get stopped(): boolean {
    return this.stop;
  }

  summary(at: string): LookupFailure | null {
    if (!this.kept) return null;
    return { at, ...this.kept, calls: this.calls, stopped: this.stop };
  }
}

/** "GitHub answered 401 (Bad credentials)", or "couldn't reach GitHub (…)". */
export function failureWords(service: string, f: Classified): string {
  return f.status === null
    ? `couldn't reach ${service} (${f.message})`
    : `${service} answered ${f.status} (${f.message})`;
}
