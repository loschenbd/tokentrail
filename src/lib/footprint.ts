// How much CPU and memory the daemon uses. Two readers:
//
// - `tokentrail footprint` runs daemons on the demo's made-up ledger in a
//   temporary folder and holds them to the published budget below. The
//   release gate runs it on a clean Mac, with `--app`: an isolated copy of
//   the menu-bar app beside the idle daemon, its panel opened and closed a
//   few times, held to the app's lines of the same budget.
// - The live daemon keeps a meter of its own: CPU over the last ten minutes
//   (its short-lived rollup children included) and its resident memory. It
//   lands in status.json, where `tokentrail doctor` reads it.

/** The published budget, for the demo ledger in a sandbox (README: Footprint). */
export const FOOTPRINT_BUDGET = {
  /** Average CPU, rollup children and start-up included, with nothing writing. */
  idleCpuPct: 0.5,
  /** The same while a session adds a turn each minute, on the demo ledger. */
  activeCpuPct: 2,
  /**
   * The same on the large history. A line of its own because the release
   * gate's runners vary in speed by up to about 2.8× a Mac's, and this run
   * reads 1.1–1.2% on a Mac: the active line left it no room.
   */
  largeCpuPct: 4,
  /** The daemon's resident memory at its largest. */
  rssMb: 150,
  /** Slowest answer to the menu bar's poll. */
  pollMs: 1_000,
  /** The menu-bar app's average CPU once its panel has been opened and closed. */
  appCpuPct: 0.5,
  /** The app's resident memory at its largest. */
  appRssMb: 150,
} as const;

/**
 * idle: the demo ledger, nothing writing. active: the demo ledger, a turn
 * each minute. large: a year of heavy use (LARGE_HISTORY, 378,000 calls), a
 * turn each minute, held to its own line.
 */
export type FootprintPhase = 'idle' | 'active' | 'large';

/**
 * When a run's polls and turns came, in seconds from the first daemon's
 * start: one clock for every run, so a red run shows what met what.
 */
export type FootprintTimeline = {
  startedAtS: number;
  polls: Array<{ atS: number; ms: number; ok: boolean }>;
  turnsAtS: number[];
};

export type FootprintRun = {
  phase: FootprintPhase;
  /** CPU seconds the daemon took to start, up to the mark (its own only: no child runs before it). */
  startCpuS: number;
  /** Seconds from the mark to the daemon's exit. */
  wallS: number;
  /** CPU seconds from the mark to the exit, user and system, reaped children included. */
  cpuS: number;
  /** The daemon's own resident memory: largest and last sample, MB. */
  rssMaxMb: number;
  rssEndMb: number;
  /** Largest resident memory of any process in the run (a rollup child, say), MB. */
  peakAnyMb: number;
  polls: { ok: number; failed: number; slowestMs: number };
  /** Turns appended to a transcript during the run: none when idle. */
  turns: number;
  timeline: FootprintTimeline;
};

export type FootprintCheck = {
  id: `${FootprintPhase | 'app'}-cpu` | `${FootprintPhase | 'app'}-memory` | `${FootprintPhase | 'app'}-polls`;
  status: 'ok' | 'fail';
  value: number;
  limit: number;
  detail: string;
};

const pct = (v: number) => `${v.toFixed(2)}%`;
const mb = (v: number) => `${Math.round(v)} MB`;
const secs = (s: number) => `${Math.round(s)} s`;

/** The poll check's words: the slowest poll's time, and when it's slow, every poll and turn. */
function pollDetail(r: FootprintRun, limitMs: number): string {
  const t = r.timeline;
  const slowest = t.polls.find((p) => p.ms === r.polls.slowestMs);
  const head = `${r.polls.ok === 1 ? '1 poll' : `${r.polls.ok} polls`} answered, the slowest in ${r.polls.slowestMs} ms`
    + `${slowest ? ` at ${secs(slowest.atS)}` : ''} (limit ${limitMs.toLocaleString('en-US')} ms)`;
  if (r.polls.slowestMs <= limitMs || !t.polls.length) return head;
  // Only answered polls get here: one unanswered fails the check with its own words.
  const polls = t.polls.map((p) => `${p.ms} ms at ${secs(p.atS)}`).join(', ');
  const turns = t.turnsAtS.length ? `turns at ${t.turnsAtS.map(secs).join(', ')}` : 'no turns';
  return `${head}. Polls: ${polls}; ${turns}; this daemon started at ${secs(t.startedAtS)}, and seconds count from the first one's start`;
}

/** Each run against the budget: CPU, memory, and the polls it answered. */
export function judgeFootprint(r: FootprintRun, budget: typeof FOOTPRINT_BUDGET = FOOTPRINT_BUDGET): FootprintCheck[] {
  const cpuPct = r.wallS > 0 ? (100 * r.cpuS) / r.wallS : Number.POSITIVE_INFINITY;
  const cpuLimit = r.phase === 'idle' ? budget.idleCpuPct : r.phase === 'large' ? budget.largeCpuPct : budget.activeCpuPct;
  const answered = r.polls.ok > 0 && r.polls.failed === 0;
  return [
    {
      id: `${r.phase}-cpu`, status: cpuPct <= cpuLimit ? 'ok' : 'fail', value: +cpuPct.toFixed(3), limit: cpuLimit,
      detail: `${pct(cpuPct)} of a core over ${Math.round(r.wallS)} s once started (limit ${pct(cpuLimit)}); starting took ${r.startCpuS.toFixed(1)} s of CPU`,
    },
    {
      id: `${r.phase}-memory`, status: r.rssMaxMb <= budget.rssMb ? 'ok' : 'fail', value: Math.round(r.rssMaxMb), limit: budget.rssMb,
      detail: `${mb(r.rssMaxMb)} at most, ${mb(r.rssEndMb)} at the end (limit ${mb(budget.rssMb)})`,
    },
    {
      id: `${r.phase}-polls`, status: answered && r.polls.slowestMs <= budget.pollMs ? 'ok' : 'fail',
      value: r.polls.slowestMs, limit: budget.pollMs,
      detail: answered
        ? pollDetail(r, budget.pollMs)
        : r.polls.ok + r.polls.failed === 0
          ? 'no poll was made'
          : `${r.polls.failed} of ${r.polls.ok + r.polls.failed} polls went unanswered`,
    },
  ];
}

// ── The menu-bar app ────────────────────────────────────────────────────

/**
 * The panel drill the app's copy runs (FootprintDrill in Tokentrail.swift,
 * which must match): openings 20 s apart from 30 s after launch, 3 s each.
 */
export const APP_DRILL = { openings: 5, firstAtS: 30, everyS: 20, openForS: 3 } as const;

/** When the app's idle stretch starts: ten seconds after the last closing. */
export function appIdleMarkMs(d: { openings: number; firstAtS: number; everyS: number; openForS: number } = APP_DRILL): number {
  return (d.firstAtS + (d.openings - 1) * d.everyS + d.openForS + 10) * 1000;
}

/**
 * The most polls an app may make in `ranS` seconds: one at launch, one a
 * minute, one per opening, and one for the timer's slack. An app that adds a
 * poll timer with each opening, as 0.24.1 did, goes well past it.
 */
export function appPollLimit(ranS: number, openings: number): number {
  return 2 + Math.floor(ranS / 60) + openings;
}

export type AppFootprintRun = {
  /** CPU seconds up to 25 s after launch. */
  startCpuS: number;
  /** CPU seconds from then to the idle mark: the panel drill. */
  drillCpuS: number;
  /** Seconds from the idle mark to the end, and the CPU seconds in them. */
  wallS: number;
  cpuS: number;
  rssMaxMb: number;
  rssEndMb: number;
  /** Seconds from launch to the end. */
  ranS: number;
  /** Openings asked for, and how many the app's own store counted. */
  panel: { asked: number; opened: number };
  /** Requests for Today the app made, and how many went unanswered. */
  polls: { made: number; failed: number };
  /** Why the run doesn't count: the app quit early, or found no menu-bar item. */
  problem: string | null;
};

/** The app against its lines of the budget: CPU once idle, memory, and its polls. */
export function judgeAppFootprint(r: AppFootprintRun, budget: typeof FOOTPRINT_BUDGET = FOOTPRINT_BUDGET): FootprintCheck[] {
  const limit = appPollLimit(r.ranS, r.panel.asked);
  if (r.problem) {
    const not = 'not measured: the run did not finish';
    return [
      { id: 'app-cpu', status: 'fail', value: 0, limit: budget.appCpuPct, detail: not },
      { id: 'app-memory', status: 'fail', value: Math.round(r.rssMaxMb), limit: budget.appRssMb, detail: not },
      { id: 'app-polls', status: 'fail', value: r.polls.made, limit, detail: r.problem },
    ];
  }
  const cpuPct = r.wallS > 0 ? (100 * r.cpuS) / r.wallS : Number.POSITIVE_INFINITY;
  const opened = r.panel.opened >= r.panel.asked;
  const pollsOk = opened && r.polls.made >= 1 && r.polls.made <= limit && r.polls.failed === 0;
  const times = (n: number) => (n === 1 ? 'once' : `${n} times`);
  return [
    {
      id: 'app-cpu', status: cpuPct <= budget.appCpuPct ? 'ok' : 'fail', value: +cpuPct.toFixed(3), limit: budget.appCpuPct,
      detail: `${pct(cpuPct)} of a core over ${Math.round(r.wallS)} s after its panel opened and closed ${times(r.panel.asked)} (limit ${pct(budget.appCpuPct)}); `
        + `starting took ${r.startCpuS.toFixed(1)} s of CPU and the openings ${r.drillCpuS.toFixed(1)} s`,
    },
    {
      id: 'app-memory', status: r.rssMaxMb <= budget.appRssMb ? 'ok' : 'fail', value: Math.round(r.rssMaxMb), limit: budget.appRssMb,
      detail: `${mb(r.rssMaxMb)} at most, ${mb(r.rssEndMb)} at the end (limit ${mb(budget.appRssMb)})`,
    },
    {
      id: 'app-polls', status: pollsOk ? 'ok' : 'fail', value: r.polls.made, limit,
      detail: !opened
        ? `the panel opened ${r.panel.opened} of the ${r.panel.asked} times asked`
        : r.polls.failed > 0
          ? `${r.polls.failed} of ${r.polls.made} polls went unanswered`
          : r.polls.made === 0
            ? 'no poll was made'
            : `${r.polls.made} polls in ${Math.round(r.ranS / 60)} min with the panel opened ${times(r.panel.opened)} (at most ${limit})`,
    },
  ];
}

/** The drill's log: the openings the app's store counted, or why there were none. */
export function parseDrillLog(text: string): { opened: number; problem: string | null } {
  if (/^no status item$/m.test(text)) return { opened: 0, problem: "the app's copy found no menu-bar item to click" };
  let opened = 0;
  for (const m of text.matchAll(/^open \d+ counted (\d+)$/gm)) opened = Math.max(opened, Number(m[1]));
  return { opened, problem: null };
}

/** `ps -o time=`: "M:SS.ss", "H:MM:SS" or "D-HH:MM:SS", as seconds. */
export function cpuSeconds(t: string): number {
  const [days, rest] = t.trim().includes('-') ? t.trim().split('-') : ['0', t.trim()];
  const secs = rest!.split(':').reverse().reduce((acc, part, i) => acc + Number(part) * 60 ** i, 0);
  return Number(days) * 86_400 + secs;
}

/** `/usr/bin/time -l` (macOS) or `-v` (GNU): CPU seconds and the largest resident set, MB. */
export function parseTimeReport(text: string): { cpuS: number; maxRssMb: number } | null {
  const bsd = text.match(/([\d.]+)\s+user\s+([\d.]+)\s+sys/);
  const bsdRss = text.match(/(\d+)\s+maximum resident set size/);
  if (bsd && bsdRss) return { cpuS: Number(bsd[1]) + Number(bsd[2]), maxRssMb: Number(bsdRss[1]) / 1_048_576 };
  const user = text.match(/User time \(seconds\):\s*([\d.]+)/);
  const sys = text.match(/System time \(seconds\):\s*([\d.]+)/);
  const gnuRss = text.match(/Maximum resident set size \(kbytes\):\s*(\d+)/);
  if (user && sys && gnuRss) return { cpuS: Number(user[1]) + Number(sys[1]), maxRssMb: Number(gnuRss[1]) / 1024 };
  return null;
}

// ── The live meter ──────────────────────────────────────────────────────

export const FOOTPRINT_WINDOW_MS = 10 * 60_000;

export type FootprintReading = {
  /** Resident memory now, MB. */
  rssMb: number;
  /** Average CPU over the window, % of one core, rollup children included. */
  cpuPct: number;
  /** Minutes the average covers: less than ten just after a start. */
  windowMin: number;
};

type Sample = { at: number; cpuUs: number };

/**
 * Samples the daemon's CPU (its own plus what its rollup children reported)
 * and keeps the last ten minutes. Readers are injectable for tests.
 */
export function createFootprintMeter(o: {
  cpuUs?: () => number;
  rssBytes?: () => number;
  windowMs?: number;
} = {}) {
  const cpuUs = o.cpuUs ?? (() => { const u = process.cpuUsage(); return u.user + u.system; });
  const rssBytes = o.rssBytes ?? (() => process.memoryUsage().rss);
  const windowMs = o.windowMs ?? FOOTPRINT_WINDOW_MS;
  let childUs = 0;
  const samples: Sample[] = [];
  const total = () => cpuUs() + childUs;
  return {
    /** A rollup child's CPU, as it reported on exit. */
    addChild(us: number): void {
      if (Number.isFinite(us) && us > 0) childUs += us;
    },
    /** All the CPU children have reported, in microseconds. */
    childCpuUs(): number {
      return childUs;
    },
    sample(now: number): void {
      samples.push({ at: now, cpuUs: total() });
      while (samples.length > 1 && now - samples[1]!.at >= windowMs) samples.shift();
    },
    /** Null until two samples a minute apart exist. */
    reading(now: number): FootprintReading | null {
      const first = samples[0];
      if (!first || now - first.at < 60_000) return null;
      const spanMs = now - first.at;
      return {
        rssMb: Math.round(rssBytes() / 1_048_576),
        cpuPct: +((100 * (total() - first.cpuUs) / 1000) / spanMs).toFixed(2),
        windowMin: Math.round(spanMs / 60_000),
      };
    },
  };
}

export type FootprintMeter = ReturnType<typeof createFootprintMeter>;

/** A reading as status.json holds it, or null for anything else. */
export function asFootprintReading(v: unknown): FootprintReading | null {
  const f = v as Partial<FootprintReading> | null | undefined;
  const ok = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n >= 0;
  return f && ok(f.rssMb) && ok(f.cpuPct) && ok(f.windowMin) ? { rssMb: f.rssMb!, cpuPct: f.cpuPct!, windowMin: f.windowMin! } : null;
}

/** What `tokentrail doctor` prints under Footprint. */
export function footprintLines(f: FootprintReading | null): string[] {
  if (!f) return ['  - No reading from the daemon yet: it reports its CPU and memory once it has run a minute.'];
  return [
    `  · The daemon: ${f.rssMb} MB of memory, ${f.cpuPct.toFixed(2)}% of a core over the last ${f.windowMin} min, its rollups included.`,
    '  · `tokentrail footprint` measures it on made-up data against the published budget.',
  ];
}
