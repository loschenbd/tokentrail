import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

// `tokentrail demo`: a made-up ledger in a folder of its own, served on its
// own port. It never opens the real ledger, reads real transcripts, or calls
// GitHub or Anthropic: the database, config, settings and Claude Code folder
// all point into the demo folder before anything opens them, and the server
// runs with the per-request refresh off.

export const DEMO_MARKER = '.tokentrail-demo';
// Above the per-user dashboard ports (4920 and up), so the two never meet.
const DEMO_PORT_OFFSET = 1000;

export type DemoDir = { dir: string; created: boolean };

/**
 * The folder the demo builds in. With no `dir`, a new temp folder. A given
 * folder must be empty or an earlier demo's, and must not hold the live
 * ledger: the demo replaces what it finds there.
 */
export function prepareDemoDir(dir: string | undefined, liveDbPath: string): DemoDir {
  if (!dir) {
    const made = mkdtempSync(join(tmpdir(), 'tokentrail-demo-'));
    writeFileSync(join(made, DEMO_MARKER), '');
    return { dir: made, created: true };
  }
  const abs = resolve(dir);
  if (resolve(dirname(liveDbPath)) === abs) {
    throw new Error(`${abs} holds your live ledger. Pick another folder for the demo.`);
  }
  if (existsSync(abs)) {
    const entries = readdirSync(abs);
    if (entries.length > 0 && !entries.includes(DEMO_MARKER)) {
      throw new Error(`${abs} is not a Tokentrail demo folder and isn't empty. Pick an empty folder, or leave out --dir.`);
    }
    for (const e of entries) if (e !== DEMO_MARKER) rmSync(join(abs, e), { recursive: true, force: true });
  } else {
    mkdirSync(abs, { recursive: true });
  }
  writeFileSync(join(abs, DEMO_MARKER), '');
  return { dir: abs, created: false };
}

export type DemoOptions = { port?: number; dir?: string; open?: boolean; serve?: boolean };

export async function runDemo(opts: DemoOptions = {}): Promise<void> {
  const { resolveTrackerDbPath } = await import('../lib/tracker-db-path.js');
  const live = resolve(resolveTrackerDbPath());
  const { dir, created } = prepareDemoDir(opts.dir, live);
  const dbPath = join(dir, 'tracker.db');
  if (resolve(dbPath) === live) throw new Error('The demo would open your live ledger. Pick another folder.');

  // Everything the app reads from outside the database, pointed into the demo.
  process.env.TRACKER_DB_PATH = dbPath;
  process.env.TOKENTRAIL_CONFIG = join(dir, 'config.json');
  process.env.TOKENTRAIL_SETTINGS_DIR = join(dir, 'settings');
  process.env.CLAUDE_CONFIG_DIR = join(dir, 'claude');
  delete process.env.GITHUB_TOKEN;
  delete process.env.NOTION_TOKEN;

  const { closeDb, getDb } = await import('../db/db.js');
  const { resetConfigCache } = await import('../lib/config.js');
  const { writeSettings, readSettings } = await import('../lib/settings.js');
  const { DEMO_HIDDEN_PATTERN, DEMO_PLAN, demoCacheReports, demoLimits, seedDemoLedger, writeDemoTranscripts } = await import('../demo/ledger.js');
  const { runRollup } = await import('./rollup.js');

  closeDb();
  resetConfigCache();
  writeFileSync(
    process.env.TOKENTRAIL_CONFIG,
    JSON.stringify({ monthlyBudgetUsd: 600, sourceBudgets: { claude: 560, copilot: 40 }, claudePlan: DEMO_PLAN }, null, 2) + '\n'
  );
  writeSettings({
    ...readSettings(),
    hiddenProjects: [DEMO_HIDDEN_PATTERN],
    llm: { ...readSettings().llm, backend: 'none' },
    pricing: { autoRefresh: false },
  });

  const db = getDb();
  const summary = seedDemoLedger(db);
  const transcripts = writeDemoTranscripts(db, process.env.CLAUDE_CONFIG_DIR);
  const log = console.log;
  console.log = () => {};
  try {
    await runRollup({ cluster: false });
  } finally {
    console.log = log;
  }
  console.log(`Demo ledger: ${summary.sessions} sessions, ${summary.events.toLocaleString('en-US')} calls, ~$${summary.usd.toFixed(2)} (estimated, all made up).`);
  console.log(`  ${dir}  (${transcripts} transcript files)`);
  if (opts.serve === false) return;

  const { buildServer } = await import('../dashboard/server.js');
  const { defaultDashboardPort, TOKEN_QUERY } = await import('../lib/daemon-identity.js');
  const port = opts.port ?? defaultDashboardPort() + DEMO_PORT_OFFSET;
  const token = randomBytes(16).toString('hex');
  const app = buildServer({
    defaultDays: 30, authToken: token, port, freshen: false,
    limits: async () => demoLimits(getDb()),
    cacheReports: demoCacheReports(getDb()),
  });
  await app.listen({ port, host: '127.0.0.1' });
  const url = `http://127.0.0.1:${port}/?${TOKEN_QUERY}=${token}`;
  console.log(`Serving the demo on ${url}`);
  console.log('Ctrl-C stops it' + (created ? ' and deletes the folder.' : '.'));
  if (opts.open) {
    const { default: open } = await import('open');
    await open(url).catch(() => {});
  }

  const stop = async () => {
    await app.close().catch(() => {});
    closeDb();
    if (created) rmSync(dir, { recursive: true, force: true });
    process.exit(0);
  };
  process.on('SIGINT', () => void stop());
  process.on('SIGTERM', () => void stop());
}
