// How much CPU and memory the daemon uses. Two readers:
//
// - `tokentrail footprint` runs daemons on the demo's made-up ledger in a
//   temporary folder and holds them to the published budget below. The
//   release gate runs it on a clean Mac.
// - The live daemon keeps a meter of its own: CPU over the last ten minutes
//   (its short-lived rollup children included) and its resident memory. It
//   lands in status.json, where `tokentrail doctor` reads it.

/** The published budget, for the demo ledger in a sandbox (README: Footprint). */
export const FOOTPRINT_BUDGET = {
  /** Average CPU, rollup children and start-up included, with nothing writing. */
  idleCpuPct: 0.5,
  /** The same while a session adds a turn each minute. */
  activeCpuPct: 2,
  /** The daemon's resident memory at its largest. */
  rssMb: 150,
  /** Slowest answer to the menu bar's poll. */
  pollMs: 1_000,
} as const;

export type FootprintPhase = 'idle' | 'active';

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
};

export type FootprintCheck = {
  id: `${FootprintPhase}-cpu` | `${FootprintPhase}-memory` | `${FootprintPhase}-polls`;
  status: 'ok' | 'fail';
  value: number;
  limit: number;
  detail: string;
};

const pct = (v: number) => `${v.toFixed(2)}%`;
const mb = (v: number) => `${Math.round(v)} MB`;

/** Each run against the budget: CPU, memory, and the polls it answered. */
export function judgeFootprint(r: FootprintRun, budget: typeof FOOTPRINT_BUDGET = FOOTPRINT_BUDGET): FootprintCheck[] {
  const cpuPct = r.wallS > 0 ? (100 * r.cpuS) / r.wallS : Number.POSITIVE_INFINITY;
  const cpuLimit = r.phase === 'idle' ? budget.idleCpuPct : budget.activeCpuPct;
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
        ? `${r.polls.ok === 1 ? '1 poll' : `${r.polls.ok} polls`} answered, the slowest in ${r.polls.slowestMs} ms (limit ${budget.pollMs.toLocaleString('en-US')} ms)`
        : r.polls.ok + r.polls.failed === 0
          ? 'no poll was made'
          : `${r.polls.failed} of ${r.polls.ok + r.polls.failed} polls went unanswered`,
    },
  ];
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
