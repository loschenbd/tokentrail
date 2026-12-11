import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { DARK_COLORS, SERIES } from '../src/dashboard/tokens.js';
import { PALETTE, resolveProjectColors, shadeForFeature } from '../src/dashboard/lib/feature-colors.js';
import { darkFor, liftForDark } from '../src/dashboard/client/palette.js';
import { renderVelocityChart } from '../src/dashboard/render/velocity.js';

// The server paints series colours with their LIGHT hex; the client swaps in
// the dark one at paint time (client/palette.ts darkFor: the validated dark
// step for a palette colour, else liftForDark's computed lift). That split
// only works if two things hold, and both are easy to break silently:
//
//   1. the dark colours actually read on the dark ground.
//   2. every element painting a project hue is REACHABLE by liftDomBands.
//
// (2) is the one that rots: a new coloured element renders fine in light mode
// and nobody notices it stayed cream-tuned on dark.

const PALETTE_TS = new URL('../src/dashboard/client/palette.ts', import.meta.url);
const js = readFileSync(PALETTE_TS, 'utf8');

// WCAG relative luminance against the dark paper (--color-paper in .dark).
const DARK_PAPER = DARK_COLORS.paper;
function luminance(hex: string): number {
  const c = [1, 3, 5].map((i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
}
function contrast2(la: number, lb: number): number {
  const [x, y] = [la, lb].sort((m, n) => n - m) as [number, number];
  return (x + 0.05) / (y + 0.05);
}
function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m) as [number, number];
  return (x + 0.05) / (y + 0.05);
}

describe('dark-mode series colors', () => {
  // Series colours are marks (swatches, bars, bands), never text, so the bar
  // is WCAG's 3:1 for graphics, on the darker of the two grounds they sit on.
  // The validated steps trade some brightness for telling every pair apart
  // under colour-vision deficiency; tests/series-palette.test.ts holds those.
  test('every palette colour swaps to its validated dark step, at 3:1 or better', () => {
    PALETTE.forEach((hex, i) => {
      const dark = darkFor(hex);
      assert.equal(dark, SERIES.dark[i], `${hex} should swap to its validated dark step`);
      for (const ground of [DARK_PAPER, DARK_COLORS.cardBg]) {
        const ratio = contrast(dark, ground);
        assert.ok(ratio >= 3, `${hex} → ${dark} at only ${ratio.toFixed(2)}:1 on ${ground}`);
      }
    });
    assert.equal(darkFor(SERIES.otherLight), SERIES.otherDark);
  });

  // Burn-path sub-bars and the tooltip paint each feature as a shade of its
  // project's colour. In dark mode those shades must stay apart from each
  // other (they sit side by side in one bar) and stay readable on the card.
  test('feature shades of each series colour stay distinct and at 3:1 in dark mode', () => {
    // Enough keys to land on every shade step.
    const keys = Array.from({ length: 60 }, (_, i) => `feature-${i}`);
    for (const base of PALETTE) {
      const lightShades = [...new Set(keys.map((k) => shadeForFeature(base, k)))];
      assert.equal(lightShades.length, 5, `${base}: expected all five shade steps`);
      const darkShades = lightShades.map((hex) => darkFor(hex));
      assert.equal(new Set(darkShades).size, 5, `${base}: dark shades collapsed: ${darkShades.join(' ')}`);
      for (const ground of [DARK_PAPER, DARK_COLORS.cardBg]) {
        for (const d of darkShades) {
          const ratio = contrast(d, ground);
          assert.ok(ratio >= 3, `${base} shade → ${d} at only ${ratio.toFixed(2)}:1 on ${ground}`);
        }
      }
      // Closest pair of dark shades: at least the light theme's own gap.
      const lum = darkShades.map(luminance).sort((a, b) => a - b);
      const minGap = Math.min(...lum.slice(1).map((v, i) => contrast2(v, lum[i]!)));
      assert.ok(minGap >= 1.05, `${base}: two dark shades sit only ${minGap.toFixed(3)}:1 apart`);
    }
  });

  test('later projects, off the palette, clear 4.5:1 once lifted', () => {
    const keys = Array.from({ length: 30 }, (_, i) => `project-${i}`);
    const colors = resolveProjectColors(keys);
    for (const key of keys.slice(PALETTE.length)) {
      const lifted = darkFor(colors[key]!);
      assert.match(lifted, /^#[0-9a-f]{6}$/i, `${colors[key]} did not lift to a hex`);
      const ratio = contrast(lifted, DARK_PAPER);
      assert.ok(ratio >= 4.5, `${colors[key]} lifts to ${lifted} at only ${ratio.toFixed(2)}:1 on ${DARK_PAPER}`);
    }
  });

  test('raw palette would NOT clear it: the swap is load-bearing', () => {
    const dim = PALETTE.filter((hex) => contrast(hex, DARK_PAPER) < 3);
    assert.ok(
      dim.length > 0,
      'palette now passes unswapped; re-check whether the dark steps are still needed',
    );
  });

  test('liftForDark passes non-hex through untouched', () => {
    // Callers legitimately hand in CSS vars (the unattributed sparkline does).
    assert.equal(liftForDark('var(--color-stripe-fg)'), 'var(--color-stripe-fg)');
    assert.equal(liftForDark(''), '');
  });

  test('liftDomBands reaches every class that paints a project hue', () => {
    // querySelectorAll<T>('…'): the type argument is optional.
    const selector = /querySelectorAll(?:<[^>]*>)?\('([^']*\.swatch[^']*)'\)/.exec(js)?.[1];
    assert.ok(selector, 'could not find the liftDomBands background selector');
    // Each of these renders a project/feature hue as an inline background.
    for (const cls of ['.swatch', '.subbar-segment', '.pfeat-fill', '.hour-seg']) {
      assert.ok(
        selector!.includes(cls),
        `${cls} paints a project hue but liftDomBands does not select it`,
      );
    }
  });

  test('liftDomBands has an SVG pass for fill/stroke carriers', () => {
    assert.match(
      js,
      /querySelectorAll(?:<[^>]*>)?\('\[data-lift\]'\)/,
      'the data-lift pass is gone; SVG fills will not be re-tinted',
    );
  });

  test('velocity bars are marked data-lift so the SVG pass finds them', () => {
    const svg = renderVelocityChart({
      days: [
        { date: '2026-08-01', total: 4 },
        { date: '2026-08-02', total: 9 },
      ],
      peakDate: '2026-08-02',
      color: '#3a5572',
    });
    const rects = svg.match(/<rect\b[^>]*fill="#[0-9a-f]{6}"[^>]*>/gi) ?? [];
    assert.ok(rects.length >= 2, 'expected coloured velocity bars to assert on');
    for (const r of rects) {
      assert.match(r, /data-lift="fill"/, `velocity bar not liftable: ${r}`);
    }
  });
});
