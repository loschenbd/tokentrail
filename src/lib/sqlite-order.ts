/**
 * Compares text as SQLite's BINARY collation does, for code that carries on
 * a MIN, MAX or ORDER BY in JS. BINARY compares UTF-8 bytes, which sort as
 * code points. JS `<` compares UTF-16 code units, which put U+E000–U+FFFF
 * after the characters past U+FFFF (surrogate pairs).
 */
export function compareText(a: string, b: string): number {
  if (a === b) return 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(i);
    if (x === y) continue;
    const xs = x >= 0xd800 && x <= 0xdfff;
    const ys = y >= 0xd800 && y <= 0xdfff;
    if (xs === ys) return x - y;
    return xs ? 1 : -1; // a surrogate starts a character past U+FFFF
  }
  return a.length - b.length;
}
