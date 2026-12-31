// Money as the terminal prints it, in report's and budget's text output.

/** "$1,234.56": cents, with thousands separators. */
export function cliUsd(n: number): string {
  return `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** The line every money table ends with (constitution rule 3). */
export const LIST_PRICES = 'Estimated at list prices.';
/** Codex's: on a ChatGPT plan none of it is billed per token. */
export const CODEX_PRICES = "API-equivalent estimate at OpenAI's list prices. A ChatGPT plan isn't billed per token.";

/**
 * Rows of cells as aligned columns, two spaces apart: text columns padded
 * on the right, figures ('right') padded on the left so their last digits
 * line up. Each column is as wide as its widest cell.
 */
export function columns(rows: readonly string[][], align: ReadonlyArray<'left' | 'right'>): string[] {
  const widths = align.map((_, i) => Math.max(0, ...rows.map((r) => (r[i] ?? '').length)));
  return rows.map((r) =>
    align
      .map((a, i) => (a === 'right' ? (r[i] ?? '').padStart(widths[i]!) : (r[i] ?? '').padEnd(widths[i]!)))
      .join('  ')
      .trimEnd(),
  );
}
