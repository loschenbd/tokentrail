import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { compareText } from '../src/lib/sqlite-order.js';

// A small deterministic generator, so a failure names the same case each run.
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}

// Characters whose JS order differs from SQLite's: U+E000–U+FFFF sort before
// a character past U+FFFF in UTF-8 (SQLite) but after it in UTF-16 (JS `<`).
const ALPHABET = ['a', 'b', 'B', '0', '-', 'é', '\u{E000}', '\u{FFFF}', '\u{1F600}', '\u{10000}'];

describe('compareText', () => {
  test("sorts as SQLite's BINARY collation does, past U+FFFF too", () => {
    const next = rng(7);
    const words = Array.from({ length: 300 }, () =>
      Array.from({ length: Math.floor(next() * 4) }, () => ALPHABET[Math.floor(next() * ALPHABET.length)]).join(''));
    const db = new Database(':memory:');
    db.exec('CREATE TABLE t (s TEXT)');
    const insert = db.prepare('INSERT INTO t (s) VALUES (?)');
    for (const w of words) insert.run(w);
    const sqlite = db.prepare('SELECT s FROM t ORDER BY s').pluck().all() as string[];
    assert.deepEqual([...words].sort(compareText), sqlite);
    // The case plain `<` gets wrong.
    assert.ok(compareText('\u{FFFF}', '\u{1F600}') < 0);
    assert.ok('\u{FFFF}' > '\u{1F600}');
    db.close();
  });
});
