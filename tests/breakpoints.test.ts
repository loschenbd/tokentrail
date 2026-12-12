import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

import { BREAKPOINTS, tokensCss } from '../src/dashboard/tokens.js';

// Pages change shape together only if every layout reflows at the same three
// widths (review §2.1 #10: there were nine, a page each). A component that
// "just needs 640" is how the list grew, so this reads every width query.

const dir = (rel: string) => new URL(`../src/dashboard/${rel}/`, import.meta.url);
const read = (rel: string, f: string) => readFileSync(new URL(f, dir(rel)), 'utf8');
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '');

// Our stylesheets (uPlot's minified one is vendored) and the generated tokens.
const SHEETS: Array<{ name: string; css: string }> = [
  ...readdirSync(dir('static'))
    .filter((f) => f.endsWith('.css') && !f.endsWith('.min.css'))
    .map((f) => ({ name: f, css: read('static', f) })),
  { name: 'tokens.css', css: tokensCss() },
];

const AT_MOST = new Set<number>(Object.values(BREAKPOINTS));
const ABOVE = new Set<number>(Object.values(BREAKPOINTS).map((w) => w + 1));

/** Each width feature in an @media prelude: (max|min)-width with its value. */
function widthQueries(css: string): Array<{ query: string; feature: string; value: string }> {
  const out: Array<{ query: string; feature: string; value: string }> = [];
  for (const m of strip(css).matchAll(/@media([^{]*)\{/g)) {
    const query = m[1]!.trim();
    for (const f of query.matchAll(/\(\s*((?:max|min)-width)\s*:\s*([^)]+)\)/g)) out.push({ query, feature: f[1]!, value: f[2]!.trim() });
    // Range syntax (width <= 700px) would slip past the check above.
    assert.doesNotMatch(query, /\bwidth\s*[<>]/, `range syntax in "@media ${query}": write max-width or min-width`);
  }
  return out;
}

function onScale(feature: string, value: string): boolean {
  const px = /^(\d+)px$/.exec(value);
  if (!px) return false;
  return (feature === 'max-width' ? AT_MOST : ABOVE).has(Number(px[1]));
}

describe('breakpoints', () => {
  test('the scale: phone, squeeze, wide, in order', () => {
    assert.deepEqual(Object.keys(BREAKPOINTS), ['phone', 'squeeze', 'wide']);
    assert.ok(BREAKPOINTS.phone < BREAKPOINTS.squeeze && BREAKPOINTS.squeeze < BREAKPOINTS.wide);
  });

  test('the stylesheets we read include dashboard.css and trail-map.css', () => {
    const names = SHEETS.map((s) => s.name);
    for (const n of ['dashboard.css', 'trail-map.css']) assert.ok(names.includes(n), `${n} not read`);
  });

  for (const { name, css } of SHEETS) {
    test(`${name}: every width query is on the scale`, () => {
      for (const { query, feature, value } of widthQueries(css)) {
        assert.ok(onScale(feature, value),
          `"@media ${query}": ${feature} ${value} is off the scale (at most ${[...AT_MOST].join('/')}px, above ${[...ABOVE].join('/')}px)`);
      }
    });
  }

  test('dashboard.css uses each step, so the scale and the sheet agree', () => {
    const used = new Set(widthQueries(SHEETS.find((s) => s.name === 'dashboard.css')!.css)
      .filter((q) => q.feature === 'max-width').map((q) => Number.parseInt(q.value, 10)));
    for (const w of AT_MOST) assert.ok(used.has(w), `no max-width: ${w}px in dashboard.css`);
  });

  test('renderers write no width query of their own off the scale', () => {
    for (const f of readdirSync(dir('render')).filter((x) => x.endsWith('.ts'))) {
      for (const { query, feature, value } of widthQueries(read('render', f))) {
        assert.ok(onScale(feature, value), `render/${f}: "@media ${query}" is off the scale`);
      }
    }
  });

  test('the client checks widths through BREAKPOINTS, not a number of its own', () => {
    for (const f of readdirSync(dir('client')).filter((x) => x.endsWith('.ts'))) {
      const src = strip(read('client', f)).replace(/^\s*\/\/.*$/gm, '');
      assert.doesNotMatch(src, /inner(?:Width|Height)\s*[<>]=?\s*\d/, `client/${f} compares the window's width with a number`);
      assert.doesNotMatch(src, /matchMedia\([^)]*width\s*:\s*\d/, `client/${f} has a width query of its own`);
    }
  });
});
