import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { DARK_COLORS, OUTCOME, SERIES, TOKENS } from '../src/dashboard/tokens.js';

// The chart palette's promises, recomputed from the hexes so a "small tweak"
// to one colour can't quietly break them. A series keeps its slot while the
// order on screen follows the data, so ANY two series can end up touching:
// every check runs over all pairs, Other's grey included.
//
// Colour science: sRGB -> linear -> OKLab (Ottosson), colour-vision deficiency
// simulated with the Machado, Oliveira & Fernandes (2009) matrices at
// severity 1.0, distances as Euclidean OKLab x100, contrast as WCAG 2.

const CARD = { light: TOKENS.color.cardBg, dark: DARK_COLORS.cardBg } as const;

const MACHADO = {
  protan: [[0.152286, 1.052583, -0.204868], [0.114503, 0.786281, 0.099216], [-0.003882, -0.048116, 1.051998]],
  deutan: [[0.367322, 0.860646, -0.227968], [0.280085, 0.672501, 0.047413], [-0.011820, 0.042940, 0.968881]],
} as const;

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
function simulate(rgb: Vec, kind: keyof typeof MACHADO): Vec {
  const clamp = (v: number) => Math.max(0, Math.min(1, v));
  return MACHADO[kind].map((row) => clamp(row[0] * rgb[0] + row[1] * rgb[1] + row[2] * rgb[2])) as Vec;
}
function deltaE(a: string, b: string, kind?: keyof typeof MACHADO): number {
  const pa = oklab(kind ? simulate(linear(a), kind) : linear(a));
  const pb = oklab(kind ? simulate(linear(b), kind) : linear(b));
  return 100 * Math.hypot(pa[0] - pb[0], pa[1] - pb[1], pa[2] - pb[2]);
}
function contrast(a: string, b: string): number {
  const lum = (hex: string) => { const [r, g, bl] = linear(hex); return 0.2126 * r + 0.7152 * g + 0.0722 * bl; };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}
const chroma = (hex: string) => { const [, a, b] = oklab(linear(hex)); return Math.hypot(a, b); };

function pairs(xs: readonly string[]): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (let i = 0; i < xs.length; i++) for (let j = i + 1; j < xs.length; j++) out.push([xs[i]!, xs[j]!]);
  return out;
}

for (const mode of ['light', 'dark'] as const) {
  const series = mode === 'light' ? SERIES.light : SERIES.dark;
  const other = mode === 'light' ? SERIES.otherLight : SERIES.otherDark;
  const all = [...series, other];

  describe(`series palette, ${mode}`, () => {
    test('five hues plus Other, all distinct', () => {
      assert.equal(series.length, 5);
      assert.equal(new Set(all.map((h) => h.toLowerCase())).size, 6);
    });

    test('every pair stays apart under normal vision (OKLab dE >= 15)', () => {
      for (const [a, b] of pairs(all)) {
        const d = deltaE(a, b);
        assert.ok(d >= 15, `${a} and ${b} are only dE ${d.toFixed(1)} apart`);
      }
    });

    test('every pair stays apart under protan and deutan simulation (dE >= 8)', () => {
      for (const [a, b] of pairs(all)) {
        for (const kind of ['protan', 'deutan'] as const) {
          const d = deltaE(a, b, kind);
          assert.ok(d >= 8, `${a} and ${b} collapse to dE ${d.toFixed(1)} under ${kind}`);
        }
      }
    });

    test('each hue reads as a colour (chroma >= 0.10) and clears 3:1 on the card', () => {
      for (const hex of series) {
        assert.ok(chroma(hex) >= 0.1, `${hex} chroma ${chroma(hex).toFixed(3)} reads as grey`);
        const c = contrast(hex, CARD[mode]);
        assert.ok(c >= 3, `${hex} is ${c.toFixed(2)}:1 on ${CARD[mode]}`);
      }
    });
  });
}

describe('series palette, across modes', () => {
  test('each slot keeps its hue from light to dark (within 15 degrees)', () => {
    const hue = (hex: string) => { const [, a, b] = oklab(linear(hex)); return (Math.atan2(b, a) * 180) / Math.PI; };
    SERIES.light.forEach((l, i) => {
      const d = Math.abs(hue(l) - hue(SERIES.dark[i]!));
      assert.ok(Math.min(d, 360 - d) <= 15, `slot ${i + 1}: ${l} and ${SERIES.dark[i]} differ by ${d.toFixed(0)} degrees`);
    });
  });
});

// What it built: shipped, in flight and exploring (main & unplaced is the
// stripe texture, not a hue). An outcome with no spend drops out of the bar,
// so any two can touch: all pairs again. Dark mode's lightness band leaves
// CVD separation at 7.7, inside the 6-8 floor that's allowed only with
// secondary encoding; the bar has it (gaps, and a named, swatched label per
// segment), so dark holds at 7.5 and light at the full 8.
describe('outcome palette', () => {
  const MODES = { light: { cvd: 8 }, dark: { cvd: 7.5 } } as const;
  for (const mode of ['light', 'dark'] as const) {
    const o = OUTCOME[mode];
    const all = [o.shipped, o.inFlight, o.exploring];

    test(`${mode}: every pair apart under normal vision (dE >= 15) and protan/deutan (>= ${MODES[mode].cvd})`, () => {
      for (const [a, b] of pairs(all)) {
        const n = deltaE(a, b);
        assert.ok(n >= 15, `${a} and ${b} are only dE ${n.toFixed(1)} apart`);
        for (const kind of ['protan', 'deutan'] as const) {
          const d = deltaE(a, b, kind);
          assert.ok(d >= MODES[mode].cvd, `${a} and ${b} collapse to dE ${d.toFixed(1)} under ${kind}`);
        }
      }
    });

    test(`${mode}: each reads as a colour, and shipped and exploring clear 3:1 on the card`, () => {
      for (const hex of all) assert.ok(chroma(hex) >= 0.1, `${hex} chroma ${chroma(hex).toFixed(3)} reads as grey`);
      for (const hex of [o.shipped, o.exploring]) {
        const c = contrast(hex, CARD[mode]);
        assert.ok(c >= 3, `${hex} is ${c.toFixed(2)}:1 on ${CARD[mode]}`);
      }
    });
  }

  test('each outcome keeps its hue from light to dark, and shipped and in flight share one', () => {
    const hue = (hex: string) => { const [, a, b] = oklab(linear(hex)); return (Math.atan2(b, a) * 180) / Math.PI; };
    const apart = (x: string, y: string) => { const d = Math.abs(hue(x) - hue(y)); return Math.min(d, 360 - d); };
    for (const k of ['shipped', 'inFlight', 'exploring'] as const) {
      assert.ok(apart(OUTCOME.light[k], OUTCOME.dark[k]) <= 15, `${k} shifts hue between modes`);
    }
    for (const mode of ['light', 'dark'] as const) {
      assert.ok(apart(OUTCOME[mode].shipped, OUTCOME[mode].inFlight) <= 10, `${mode}: in flight is not a step of shipped's sage`);
    }
  });
});
