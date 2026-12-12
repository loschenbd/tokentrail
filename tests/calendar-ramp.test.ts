import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { CALENDAR, DARK_COLORS, TOKENS, tokensCss } from '../src/dashboard/tokens.js';

// The Spend calendar's five shades, recomputed from the hexes so a "small
// tweak" can't quietly break them. A shade stands for an amount, so it has to
// read as more or less than its neighbour (lightness steps one way only, and
// neighbours stay apart), the palest must still show on the card, and the
// figures printed on each shade must be legible: each step's named ink at
// 4.5:1 or better, and the better of the mode's two inks, so the choice of
// ink is never the weaker one.
//
// Colour science as tests/series-palette.test.ts: sRGB -> linear -> OKLab
// (Ottosson), distances as Euclidean OKLab x100, contrast as WCAG 2.

type Vec = [number, number, number];
const linear = (hex: string): Vec =>
  [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as Vec;
function oklab([r, g, b]: Vec): Vec {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}
const lightness = (hex: string) => oklab(linear(hex))[0];
function deltaE(a: string, b: string): number {
  const pa = oklab(linear(a));
  const pb = oklab(linear(b));
  return 100 * Math.hypot(pa[0] - pb[0], pa[1] - pb[1], pa[2] - pb[2]);
}
function contrast(a: string, b: string): number {
  const lum = (hex: string) => { const [r, g, bl] = linear(hex); return 0.2126 * r + 0.7152 * g + 0.0722 * bl; };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

const SURFACE = {
  light: { card: TOKENS.color.cardBg, inks: [TOKENS.color.ink, TOKENS.color.cardBg] },
  dark: { card: DARK_COLORS.cardBg, inks: [DARK_COLORS.ink, DARK_COLORS.paper] },
} as const;

for (const mode of ['light', 'dark'] as const) {
  const { steps, ink } = CALENDAR[mode];
  const { card, inks } = SURFACE[mode];

  describe(`calendar ramp, ${mode}`, () => {
    test('five steps, each with an ink', () => {
      assert.equal(steps.length, 5);
      assert.equal(ink.length, 5);
    });

    test('lightness runs one way, away from the card: more spent reads as more', () => {
      const ls = steps.map(lightness);
      const away = mode === 'light' ? -1 : 1;
      for (let i = 1; i < ls.length; i++) assert.ok((ls[i]! - ls[i - 1]!) * away > 0, `step ${i + 1} does not move away from the card`);
    });

    test('neighbours stay apart (OKLab dE >= 10), and the palest still shows on the card (dE >= 6)', () => {
      for (let i = 1; i < steps.length; i++) {
        const d = deltaE(steps[i - 1]!, steps[i]!);
        assert.ok(d >= 10, `steps ${i} and ${i + 1} are only dE ${d.toFixed(1)} apart`);
      }
      const first = deltaE(steps[0]!, card);
      assert.ok(first >= 6, `step 1 is only dE ${first.toFixed(1)} from the card`);
    });

    test('the figures on each step read at 4.5:1, in the better of the two inks', () => {
      steps.forEach((s, i) => {
        const named = ink[i]!;
        assert.ok((inks as readonly string[]).includes(named), `step ${i + 1} wears ${named}, not one of the mode's inks`);
        const c = contrast(s, named);
        assert.ok(c >= 4.5, `step ${i + 1} (${s}) with ${named} is ${c.toFixed(2)}:1`);
        const best = Math.max(...inks.map((k) => contrast(s, k)));
        assert.equal(c, best, `step ${i + 1} wears the weaker ink`);
      });
    });
  });
}

describe('calendar ramp tokens', () => {
  test('each step and its ink are custom properties, light and dark', () => {
    const css = tokensCss();
    for (let i = 0; i < 5; i++) {
      assert.match(css, new RegExp(`--cal-${i + 1}: ${CALENDAR.light.steps[i]};\\s*--cal-ink-${i + 1}: ${CALENDAR.light.ink[i]};`));
      assert.match(css, new RegExp(`--cal-${i + 1}: ${CALENDAR.dark.steps[i]};\\s*--cal-ink-${i + 1}: ${CALENDAR.dark.ink[i]};`));
    }
  });
});
