import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { DARK_COLORS, SERIES, tokensCss } from '../src/dashboard/tokens.js';
import {
  PALETTE,
  darkFor,
  liftForDark,
  paint,
  resolveProjectColors,
  shadeForFeature,
  themed,
} from '../src/dashboard/lib/feature-colors.js';
import { renderVelocityChart } from '../src/dashboard/render/velocity.js';

// Every project and feature colour is worked out on the server, light and
// dark together (lib/feature-colors.ts). Pages paint it in a form the browser
// resolves per theme on its own: a palette colour as its --series-N variable,
// any other hue as light-dark(light, darkFor(light)). That only works if
// three things hold:
//
//   1. the dark colours actually read on the dark ground.
//   2. every page paints its hues in that form (tests/navigation.test.ts
//      walks every page for a bare hex).
//   3. light-dark() picks the theme the tokens picked: the root's
//      color-scheme has to follow the Settings toggle as well as the OS.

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
});

describe('painting a hue that follows the theme', () => {
  test('a palette colour paints as its series variable, whose dark step tokens.css holds', () => {
    PALETTE.forEach((hex, i) => {
      assert.equal(themed(hex), `var(--series-${i + 1})`);
      assert.equal(themed(hex.toUpperCase()), `var(--series-${i + 1})`);
    });
    assert.equal(themed(SERIES.otherLight), 'var(--series-other)');
    const css = tokensCss();
    SERIES.dark.forEach((hex, i) => assert.ok(css.includes(`--series-${i + 1}: ${hex};`), `--series-${i + 1} has no dark step ${hex}`));
  });

  test('any other hue paints as light-dark of its light colour and its dark step', () => {
    const shade = shadeForFeature(PALETTE[0]!, 'feature-1');
    const later = resolveProjectColors(Array.from({ length: 8 }, (_, i) => `project-${i}`))['project-7']!;
    for (const hex of [shade, later].filter((h) => !PALETTE.includes(h))) {
      assert.equal(themed(hex), `light-dark(${hex.toLowerCase()}, ${darkFor(hex)})`);
    }
    assert.equal(themed('var(--color-stripe-fg)'), 'var(--color-stripe-fg)');
  });

  test('paint puts the plain light colour first, for a browser without light-dark()', () => {
    assert.equal(paint('background', PALETTE[1]!), 'background:var(--series-2)');
    const hex = '#3a5572';
    assert.equal(paint('fill', hex), `fill:${hex};fill:light-dark(${hex}, ${darkFor(hex)})`);
  });

  // light-dark() resolves against the root's color-scheme. The page's
  // <meta name="color-scheme" content="light dark"> follows the OS alone, so
  // each token block sets its own: a forced theme must win over the OS here
  // exactly as it does for the tokens.
  test('each token block sets the color-scheme of its own theme', () => {
    const css = tokensCss();
    const blocks: Array<[string, string]> = [
      [':root {', 'light'],
      [':root:not([data-theme="light"]) {', 'dark'],
      [':root[data-theme="dark"] {', 'dark'],
    ];
    for (const [head, scheme] of blocks) {
      const at = css.indexOf(head);
      assert.ok(at >= 0, `no ${head} block`);
      const body = css.slice(at, css.indexOf('}', at));
      assert.match(body, new RegExp(`color-scheme: ${scheme};`), `${head} sets no color-scheme: ${scheme}`);
    }
  });

  test('velocity bars paint the project hue as a fill that follows the theme', () => {
    const color = '#3a5572';
    const svg = renderVelocityChart({
      days: [
        { date: '2026-08-01', total: 4 },
        { date: '2026-08-02', total: 9 },
      ],
      peakDate: '2026-08-02',
      color,
    });
    const bars = svg.match(/<rect class="vel-bar"[^>]*>/g) ?? [];
    assert.equal(bars.length, 2, 'expected two coloured velocity bars to assert on');
    for (const r of bars) {
      assert.doesNotMatch(r, /\sfill="/, `velocity bar keeps a fill attribute: ${r}`);
      assert.match(r, /style="fill:#[0-9a-f]{6};fill:light-dark\(#[0-9a-f]{6}, #[0-9a-f]{6}\)"/, `velocity bar fill does not follow the theme: ${r}`);
    }
    assert.ok(bars[0]!.includes(`fill:${color};`), 'the ordinary day takes the project colour');
    assert.ok(!bars[1]!.includes(`fill:${color};`), 'the peak day takes its darker step');
  });
});
