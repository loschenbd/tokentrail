import type DatabaseType from 'better-sqlite3';
import { getDb } from '../db/db.js';
import { hiddenProjectPatterns } from '../dashboard/lib/hidden-projects.js';

// Shared plumbing for the reporting commands' --json and --csv output.
// Each command builds its data once; the text renderer, the JSON envelope
// and the CSV table all read that same object.

export type OutputFormat = 'text' | 'json' | 'csv';

export const ESTIMATE_NOTE =
  "Costs are estimated from Tokentrail's rate card (API-equivalent list prices), not billed amounts.";

export type Envelope<T> = {
  schema: string;
  estimated: true;
  note: string;
  generatedAt: string;
  // How many settings.hiddenProjects patterns were applied (0 = none).
  hiddenProjectPatterns: number;
} & T;

/** The versioned JSON envelope every structured command prints. */
export function envelope<T extends object>(
  command: string,
  body: T,
  meta: { hiddenPatterns?: number; now?: Date } = {}
): Envelope<T> {
  return {
    schema: `tokentrail.${command}.v1`,
    estimated: true,
    note: ESTIMATE_NOTE,
    generatedAt: (meta.now ?? new Date()).toISOString(),
    hiddenProjectPatterns: meta.hiddenPatterns ?? 0,
    ...body,
  };
}

export type CsvCell = string | number | boolean | null | undefined;
export type CsvColumn<R> = { header: string; value: (row: R) => CsvCell };

/** RFC 4180 quoting: wrap in quotes when the value holds a comma, quote or newline. */
export function csvCell(v: CsvCell): string {
  if (v === null || v === undefined) return '';
  const s = typeof v === 'number' ? (Number.isFinite(v) ? String(v) : '') : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * A CSV document: one `# …` comment line (which must say the figures are
 * estimated), a header row, then the rows. Ends with a newline.
 */
export function toCsv<R>(comment: string, columns: Array<CsvColumn<R>>, rows: R[]): string {
  const head = comment.replace(/[\r\n]+/g, ' ').trim();
  const lines = [
    head.startsWith('#') ? head : `# ${head}`,
    columns.map((c) => csvCell(c.header)).join(','),
    ...rows.map((r) => columns.map((c) => csvCell(c.value(r))).join(',')),
  ];
  return lines.join('\n') + '\n';
}

export function printJson(value: unknown): void {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n');
}

export function printCsv(csv: string): void {
  process.stdout.write(csv);
}

/** Report a usage error without polluting stdout in a structured mode. */
export function fail(message: string): void {
  console.error(message);
  process.exitCode = 1;
}

/**
 * Open the ledger for a structured command. Startup migrations can log a
 * line (a reprice, a repo heal) with console.log; in --json/--csv mode that
 * would corrupt stdout, so those lines go to stderr while the DB opens.
 */
export function openDbFor(format: OutputFormat): DatabaseType.Database {
  if (format === 'text') return getDb();
  const log = console.log;
  console.log = (...args: unknown[]) => console.error(...args);
  try {
    return getDb();
  } finally {
    console.log = log;
  }
}

/** settings.hiddenProjects patterns, or none when settings.json is unreadable. */
export function hiddenPatternsSafe(): string[] {
  try {
    return hiddenProjectPatterns();
  } catch {
    return [];
  }
}

/** settings.hiddenProjects patterns a command applies. Every output honors them;
 *  `format` stays in the signature so a command reads its patterns one way. */
export function patternsFor(_format: OutputFormat): string[] {
  return hiddenPatternsSafe();
}

/** Text output's last line when hidden projects were left out, so a total that
 *  looks low says why. Nothing when no patterns applied. */
export function printHiddenNote(patterns: number): void {
  if (patterns <= 0) return;
  console.log(`\nHidden projects left out (${patterns} pattern${patterns === 1 ? '' : 's'} in settings.json).`);
}

export function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
