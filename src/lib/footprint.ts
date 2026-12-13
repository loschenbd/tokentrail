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
//
// Memory is judged as phys_footprint on macOS: the memory a process has
// written, which Activity Monitor shows as Memory and the system has to keep
// or compress. Resident memory, what ps shows, also counts clean pages mapped
// from files and frameworks, which the system drops at will, so it is
// reported but not judged. Elsewhere, resident memory is all there is.

/** The published budget, for the demo ledger in a sandbox (README: Footprint). */
export const FOOTPRINT_BUDGET = {
  /** Average CPU, rollup children and start-up included, with nothing writing. */
  idleCpuPct: 0.5,
  /** The same while a session adds a turn each minute, on the demo ledger. */
  activeCpuPct: 2,
  /**
   * The same on the large history. A line of its own because the release
   * gate's runners vary in speed by up to about 2.8× a Mac's, and this run
   * reads about 1% on a Mac: the active line left it no room.
   */
  largeCpuPct: 4,
  /** The daemon's memory at its peak: phys_footprint on macOS, resident memory elsewhere. */
  memoryMb: 150,
  /** Slowest answer to the menu bar's poll. */
  pollMs: 1_000,
  /** The menu-bar app's average CPU once its panel has been opened and closed. */
  appCpuPct: 0.5,
  /** The app's memory at its peak, measured as the daemon's is. */
  appMemoryMb: 150,
} as const;

/** What a run's memory figures measure. */
export type MemoryMeasure = 'phys_footprint' | 'rss';

/** A process's memory, as the budget judges it. */
export type FootprintMemory = {
  measure: MemoryMeasure;
  /** At its peak. phys_footprint: the process's own peak, from /usr/bin/time. rss: the largest sample. */
  maxMb: number;
  /** Just before it was stopped, when it could be read. */
  endMb: number | null;
};

/** A page the daemon was asked for once, early, so its memory figure covers it. */
export type FootprintPage = { path: string; name: string; atS: number; ms: number; status: number | null };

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
  /** `why`, on an unanswered poll only: "no answer in 2 s", "refused", "answered 500", or what broke. */
  polls: Array<{ atS: number; ms: number; ok: boolean; why?: string }>;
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
  /** The daemon's own resident memory, sampled: largest and last, MB. Reported, not judged. */
  rssMaxMb: number;
  rssEndMb: number;
  /** Largest resident memory of any process in the run (a rollup child, say), MB. */
  peakAnyMb: number;
  /** The daemon's memory as the budget judges it. */
  memory: FootprintMemory;
  /** The pages it was asked for before the mark: on the large history, Spend and the long PR's. */
  pages: FootprintPage[];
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

const MEASURE_WORD: Record<MemoryMeasure, string> = { phys_footprint: 'phys_footprint', rss: 'resident' };

/** The memory check's words, and whether every page it covers opened. */
function memoryCheck(m: FootprintMemory, pages: FootprintPage[], limitMb: number): { ok: boolean; detail: string } {
  const tail = `(${MEASURE_WORD[m.measure]}; limit ${mb(limitMb)})`;
  const shut = pages.find((p) => p.status !== 200);
  if (shut) {
    const why = shut.status === null ? "it didn't answer" : `it answered ${shut.status}`;
    return { ok: false, detail: `not measured on ${shut.name}: ${why}; ${mb(m.maxMb)} at most without it ${tail}` };
  }
  const end = m.endMb === null ? '' : `, ${mb(m.endMb)} at the end`;
  const after = pages.length ? `, after ${pages.map((p) => `${p.name} (${p.ms} ms)`).join(' and ')}` : '';
  return { ok: m.maxMb <= limitMb, detail: `${mb(m.maxMb)} at most${end}${after} ${tail}` };
}

/** The poll check's words: the slowest poll's time, and when it's slow, every poll and turn. */
function pollDetail(r: FootprintRun, limitMs: number): string {
  const t = r.timeline;
  const slowest = t.polls.find((p) => p.ms === r.polls.slowestMs);
  const head = `${r.polls.ok === 1 ? '1 poll' : `${r.polls.ok} polls`} answered, the slowest in ${r.polls.slowestMs} ms`
    + `${slowest ? ` at ${secs(slowest.atS)}` : ''} (limit ${limitMs.toLocaleString('en-US')} ms)`;
  if (r.polls.slowestMs <= limitMs || !t.polls.length) return head;
  return `${head}. ${runTimeline(r)}`;
}

/** An unanswered poll's words: when and why, then the run's timeline. */
function unansweredDetail(r: FootprintRun): string {
  const head = `${r.polls.failed} of ${r.polls.ok + r.polls.failed} polls went unanswered`;
  const missed = r.timeline.polls.filter((p) => !p.ok);
  if (!missed.length) return head;
  return `${head}: ${missed.map((p) => `at ${secs(p.atS)}${p.why ? `, ${p.why}` : ''}`).join('; ')}. ${runTimeline(r)}`;
}

/** Every poll, page and turn, on one clock: what met what in a red run. */
function runTimeline(r: FootprintRun): string {
  const t = r.timeline;
  const polls = t.polls.map((p) => (p.ok ? `${p.ms} ms at ${secs(p.atS)}` : `none at ${secs(p.atS)}`)).join(', ');
  const pages = r.pages.length ? `pages: ${r.pages.map((p) => `${p.name} at ${secs(p.atS)} (${p.ms} ms)`).join(', ')}; ` : '';
  const turns = t.turnsAtS.length ? `turns at ${t.turnsAtS.map(secs).join(', ')}` : 'no turns';
  return `Polls: ${polls}; ${pages}${turns}; this daemon started at ${secs(t.startedAtS)}, and seconds count from the first one's start`;
}

/** Each run against the budget: CPU, memory, and the polls it answered. */
export function judgeFootprint(r: FootprintRun, budget: typeof FOOTPRINT_BUDGET = FOOTPRINT_BUDGET): FootprintCheck[] {
  const cpuPct = r.wallS > 0 ? (100 * r.cpuS) / r.wallS : Number.POSITIVE_INFINITY;
  const cpuLimit = r.phase === 'idle' ? budget.idleCpuPct : r.phase === 'large' ? budget.largeCpuPct : budget.activeCpuPct;
  const answered = r.polls.ok > 0 && r.polls.failed === 0;
  const memory = memoryCheck(r.memory, r.pages, budget.memoryMb);
  return [
    {
      id: `${r.phase}-cpu`, status: cpuPct <= cpuLimit ? 'ok' : 'fail', value: +cpuPct.toFixed(3), limit: cpuLimit,
      detail: `${pct(cpuPct)} of a core over ${Math.round(r.wallS)} s once started (limit ${pct(cpuLimit)}); starting took ${r.startCpuS.toFixed(1)} s of CPU`,
    },
    {
      id: `${r.phase}-memory`, status: memory.ok ? 'ok' : 'fail', value: Math.round(r.memory.maxMb), limit: budget.memoryMb,
      detail: memory.detail,
    },
    {
      id: `${r.phase}-polls`, status: answered && r.polls.slowestMs <= budget.pollMs ? 'ok' : 'fail',
      value: r.polls.slowestMs, limit: budget.pollMs,
      detail: answered
        ? pollDetail(r, budget.pollMs)
        : r.polls.ok + r.polls.failed === 0
          ? 'no poll was made'
          : unansweredDetail(r),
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
  /** Resident memory, sampled: reported, not judged. An app's counts the frameworks every app shares. */
  rssMaxMb: number;
  rssEndMb: number;
  /** Its memory as the budget judges it. */
  memory: FootprintMemory;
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
      { id: 'app-memory', status: 'fail', value: Math.round(r.memory.maxMb), limit: budget.appMemoryMb, detail: not },
      { id: 'app-polls', status: 'fail', value: r.polls.made, limit, detail: r.problem },
    ];
  }
  const cpuPct = r.wallS > 0 ? (100 * r.cpuS) / r.wallS : Number.POSITIVE_INFINITY;
  const opened = r.panel.opened >= r.panel.asked;
  const pollsOk = opened && r.polls.made >= 1 && r.polls.made <= limit && r.polls.failed === 0;
  const times = (n: number) => (n === 1 ? 'once' : `${n} times`);
  const memory = memoryCheck(r.memory, [], budget.appMemoryMb);
  return [
    {
      id: 'app-cpu', status: cpuPct <= budget.appCpuPct ? 'ok' : 'fail', value: +cpuPct.toFixed(3), limit: budget.appCpuPct,
      detail: `${pct(cpuPct)} of a core over ${Math.round(r.wallS)} s after its panel opened and closed ${times(r.panel.asked)} (limit ${pct(budget.appCpuPct)}); `
        + `starting took ${r.startCpuS.toFixed(1)} s of CPU and the openings ${r.drillCpuS.toFixed(1)} s`,
    },
    {
      id: 'app-memory', status: memory.ok ? 'ok' : 'fail', value: Math.round(r.memory.maxMb), limit: budget.appMemoryMb,
      detail: memory.detail,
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

/**
 * `/usr/bin/time -l` (macOS) or `-v` (GNU): CPU seconds, the largest resident
 * set (MB), and on macOS 13 and later the child's own phys_footprint at its
 * peak (MB; its children not included), else null.
 */
export function parseTimeReport(text: string): { cpuS: number; maxRssMb: number; peakFootprintMb: number | null } | null {
  const bsd = text.match(/([\d.]+)\s+user\s+([\d.]+)\s+sys/);
  const bsdRss = text.match(/(\d+)\s+maximum resident set size/);
  if (bsd && bsdRss) {
    const peak = text.match(/(\d+)\s+peak memory footprint/);
    return {
      cpuS: Number(bsd[1]) + Number(bsd[2]), maxRssMb: Number(bsdRss[1]) / 1_048_576,
      peakFootprintMb: peak ? Number(peak[1]) / 1_048_576 : null,
    };
  }
  const user = text.match(/User time \(seconds\):\s*([\d.]+)/);
  const sys = text.match(/System time \(seconds\):\s*([\d.]+)/);
  const gnuRss = text.match(/Maximum resident set size \(kbytes\):\s*(\d+)/);
  if (user && sys && gnuRss) return { cpuS: Number(user[1]) + Number(sys[1]), maxRssMb: Number(gnuRss[1]) / 1024, peakFootprintMb: null };
  return null;
}

/** `footprint --noCategories -f bytes <pid>` (macOS): the process's phys_footprint now, MB, or null. */
export function parseFootprintTool(text: string): number | null {
  const m = text.match(/^\s*phys_footprint:\s+(\d+)\s+B\s*$/m);
  return m ? Number(m[1]) / 1_048_576 : null;
}

// ── The live meter ──────────────────────────────────────────────────────

export const FOOTPRINT_WINDOW_MS = 10 * 60_000;

export type FootprintReading = {
  /** Resident memory now, MB: the daemon has no cheap way to read its own phys_footprint. */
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
    `  · The daemon: ${f.rssMb} MB of resident memory, ${f.cpuPct.toFixed(2)}% of a core over the last ${f.windowMin} min, its rollups included.`,
    '  · `tokentrail footprint` measures it on made-up data against the published budget, which judges phys_footprint: memory it has written, not pages mapped from files.',
  ];
}
