import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { TOKENS, tokensCss } from '../src/dashboard/tokens.js';

// The type scale has a 12px floor: nothing on the dashboard is set smaller.
// It erodes one "just this label" at a time, so this reads every font-size
// in the stylesheets rather than trusting the tokens alone.

const SHEETS = ['dashboard.css', 'trail-map.css'].map((name) => ({
  name,
  css: readFileSync(new URL(`../src/dashboard/static/${name}`, import.meta.url), 'utf8'),
}));

// Selectors allowed a relative size below 1em, each with its reason.
const RELATIVE_OK: Record<string, string> = {
  // Inside the welcome page's ASCII map: a fixed character grid drawn as a
  // picture, scaled with the viewport like the map around it.
  '.trail-map .cost-tag': 'part of the ASCII picture',
};

/** Every `font-size:` declaration with the selector of the rule it sits in. */
function fontSizes(css: string): Array<{ selector: string; value: string }> {
  const out: Array<{ selector: string; value: string }> = [];
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
  for (const rule of stripped.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = rule[1]!.trim();
    for (const decl of rule[2]!.matchAll(/font-size:\s*([^;]+)/g)) out.push({ selector, value: decl[1]!.trim() });
  }
  return out;
}

describe('type floor', () => {
  test('the root keeps the browser default, so 1rem is 16px', () => {
    for (const { name, css } of SHEETS) {
      assert.doesNotMatch(css, /(^|[\s,}])html[^{]*\{[^}]*font-size/, `${name} sets a root font-size; recheck the rem sizes`);
    }
  });

  test('every size token is 12px or more, and the stylesheet gets all of them', () => {
    const css = tokensCss();
    for (const [name, value] of Object.entries(TOKENS.size)) {
      assert.ok(parseFloat(value) >= 12, `--size-${name} is ${value}`);
      assert.ok(css.includes(`--size-${name}: ${value}`), `tokens.css is missing --size-${name}`);
    }
  });

  for (const { name, css } of SHEETS) {
    test(`${name}: no font-size under 12px`, () => {
      const sizes = fontSizes(css);
      assert.ok(sizes.length > 10, `found only ${sizes.length} font-size declarations; the parser is broken`);
      for (const { selector, value } of sizes) {
        const px = /^([\d.]+)px$/.exec(value);
        if (px) assert.ok(Number(px[1]) >= 12, `${selector} { font-size: ${value} }`);
        // rem is the root's 16px (html sets no font-size); em is the parent's.
        const rem = /^([\d.]+)rem$/.exec(value);
        if (rem) assert.ok(Number(rem[1]) * 16 >= 12, `${selector} { font-size: ${value} }`);
        const rel = /^([\d.]+)em$/.exec(value);
        if (rel && Number(rel[1]) < 1) {
          assert.ok(selector in RELATIVE_OK, `${selector} { font-size: ${value} } shrinks below its parent; floor it with max(var(--size-caption), ${value})`);
        }
      }
    });
  }

  test('focus stays visible: a global ring, and nothing removes outlines', () => {
    const dash = SHEETS.find((s) => s.name === 'dashboard.css')!.css;
    assert.match(dash, /(^|\n):focus-visible\s*\{[^}]*outline:\s*2px solid/, 'the global :focus-visible ring is gone');
    for (const { name, css } of SHEETS) {
      assert.doesNotMatch(css, /outline:\s*(none|0)\b/, `${name} removes an outline`);
    }
  });

  test('the larger floor doesn’t break dates in narrow columns', () => {
    // At 12px the Overview and Today "Worth a look" cards ran out of room and
    // split dates as "2026-12-" / "11". On Findings each part of a row's
    // meta line ("7 Dec", "snoozed to 1 Jan") holds; the line wraps between.
    const dash = SHEETS.find((s) => s.name === 'dashboard.css')!.css;
    const rule = dash.match(/\.find-full \.m > span\s*\{([^}]*)\}/)?.[1] ?? '';
    assert.match(rule, /white-space:\s*nowrap/, 'a finding\'s date can wrap again');
  });

  test('motion respects prefers-reduced-motion', () => {
    const dash = SHEETS.find((s) => s.name === 'dashboard.css')!.css;
    assert.match(dash, /@media \(prefers-reduced-motion: reduce\)\s*\{[^}]*animation-duration/);
  });

  // Each sheet holds still on its own: a page may load one without the
  // other's global rule, and a new animation shouldn't need someone to
  // remember the media query.
  for (const { name, css } of SHEETS) {
    test(`${name}: every animation and transition stops under prefers-reduced-motion`, () => {
      const reduce = reducedMotionBlocks(css);
      assert.ok(reduce.length > 0, `${name} has no prefers-reduced-motion: reduce block`);
      const still = reduce.join('\n');
      // A universal rule that settles everything covers the whole sheet.
      if (/\*[^{]*\{[^}]*animation-duration:\s*0\.01ms[^}]*transition-duration:\s*0\.01ms/.test(still)) return;
      const stopped = new Map<string, string>();
      for (const r of rulesIn(still)) for (const sel of r.selectors) stopped.set(sel, (stopped.get(sel) ?? '') + r.body);
      const outside = reduce.reduce((rest, block) => rest.replace(block, ''), css.replace(/\/\*[\s\S]*?\*\//g, ''));
      const moving = rulesIn(outside).flatMap((r) => (['animation', 'transition'] as const)
        .filter((p) => new RegExp(`(^|;|\\s)${p}:\\s*(?!none\\b)[^\\s;]`).test(r.body))
        .flatMap((p) => r.selectors.map((sel) => ({ sel, p }))));
      assert.ok(moving.length > 0, `${name}: expected something that moves`);
      for (const { sel, p } of moving) {
        assert.match(stopped.get(sel) ?? '', new RegExp(`${p}:\\s*none`), `${name}: ${sel} keeps its ${p} under reduced motion`);
      }
    });
  }
});

/** The bodies of every `@media (prefers-reduced-motion: reduce)` block, comments out. */
function reducedMotionBlocks(css: string): string[] {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const out: string[] = [];
  for (const m of stripped.matchAll(/@media \(prefers-reduced-motion: reduce\)\s*\{/g)) {
    let depth = 1;
    let i = m.index! + m[0].length;
    const start = i;
    while (i < stripped.length && depth > 0) {
      if (stripped[i] === '{') depth++;
      else if (stripped[i] === '}') depth--;
      i++;
    }
    out.push(stripped.slice(start, i - 1));
  }
  return out;
}

/** Plain rules (no nesting), each selector of a list on its own. */
function rulesIn(css: string): Array<{ selectors: string[]; body: string }> {
  return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
    selectors: m[1]!.split(',').map((s) => s.trim()).filter(Boolean),
    body: m[2]!,
  }));
}
