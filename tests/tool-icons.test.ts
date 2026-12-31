import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CODEX_STOPS, TOOL_KEYS, TOOL_MARKS, toolIcon } from '../src/dashboard/lib/tools.js';
import { TOOLS, tokensCss } from '../src/dashboard/tokens.js';

const swift = readFileSync(new URL('../scripts/menubar-native/Sources/Tokentrail.swift', import.meta.url), 'utf8');

test("the menu bar draws the dashboard's marks, in its colours", () => {
  for (const k of TOOL_KEYS) {
    assert.ok(swift.includes(`"${k}": "${TOOL_MARKS[k].d}"`), `${k}'s mark differs in Tokentrail.swift`);
    const line = swift.split('\n').find((l) => l.includes(`case "${k}": return`)) ?? '';
    for (const hex of [TOOLS.light[k], TOOLS.dark[k]]) assert.ok(line.includes(`"${hex}"`), `${k}'s ${hex} is missing from: ${line}`);
    assert.ok(tokensCss().includes(`--tool-${k}: ${TOOLS.dark[k]};`));
  }
  for (const [at, hex] of CODEX_STOPS) assert.ok(swift.includes(`offset=\\"${at}\\" stop-color=\\"${hex}\\"`), `Codex's ${hex} stop`);
});

test("no arc runs its flags together, which macOS's SVG reader misreads", () => {
  for (const k of TOOL_KEYS) {
    for (const [, args] of TOOL_MARKS[k].d.matchAll(/[aA]([^a-zA-Z]*)/g)) {
      const n = args!.trim().split(/[\s,]+/);
      assert.equal(n.length % 7, 0, `${k}: a${args}`);
      for (let i = 0; i < n.length; i += 7) assert.ok(/^[01]$/.test(n[i + 3]!) && /^[01]$/.test(n[i + 4]!), `${k}: a${args}`);
    }
  }
});

test("a tool's colour stands out from the card, and Codex's gradient is its own in each drawing", () => {
  const lum = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a: string, b: string) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p) as [number, number]; return (x + 0.05) / (y + 0.05); };
  // Claude's orange is 2.97:1 on paper: its own colour, kept, and always beside its mark or name.
  for (const k of TOOL_KEYS) {
    assert.ok(ratio(TOOLS.light[k], '#faf9f6') >= 2.9, `${k} on paper: ${ratio(TOOLS.light[k], '#faf9f6').toFixed(2)}`);
    assert.ok(ratio(TOOLS.dark[k], '#22211e') >= 3, `${k} on night: ${ratio(TOOLS.dark[k], '#22211e').toFixed(2)}`);
  }
  assert.match(toolIcon('codex', 18, 'table'), /id="cx-table".*url\(#cx-table\)/);
  assert.match(toolIcon('codex', 15, 'trail', { x: 1, y: 2 }), /x="1\.0" y="2\.0".*url\(#cx-trail\)/);
});
