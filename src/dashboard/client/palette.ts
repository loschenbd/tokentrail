// Series colours on a dark page. The server emits each project or feature
// colour as its LIGHT hex (it can't know the theme), and this module swaps it
// for the dark one at paint time, for BOTH the uPlot canvas (dashboard.ts's
// renderTrend) and the DOM swatches (liftDomBands), so a band and its legend
// swatch always match.
//
// A colour on the validated series palette gets its own validated dark step
// (tokens.ts SERIES). Anything else (a long-tail project hue, a feature's
// shade of its project) gets liftForDark's computed lift.

import { SHADE_SHIFTS, hexToHsl, hslToHex, seriesDarkFor } from '../lib/feature-colors.js';
import { SERIES } from '../tokens.js';
import { isDark } from './theme.js';

// Raise HSL lightness (and a touch of saturation) so a cream-tuned hue reads
// on the dark ground; the ~+0.23 lift benjaminloschen.com uses for its Midori
// palette. Non-#rrggbb inputs (stripes, rgba, var(...)) pass through untouched.
export function liftForDark(hex: string): string {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex || '');
  if (!m) return hex;
  const r = parseInt(m[1]!, 16) / 255, g = parseInt(m[2]!, 16) / 255, b = parseInt(m[3]!, 16) / 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
  let h = 0, s = 0;
  const l = (mx + mn) / 2;
  if (mx !== mn) {
    const d = mx - mn;
    s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
    if (mx === r) h = (g - b) / d + (g < b ? 6 : 0);
    else if (mx === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h /= 6;
  }
  const L = Math.min(0.74, l + 0.24);
  const S = Math.min(0.5, s * 1.05);
  const c = (1 - Math.abs(2 * L - 1)) * S;
  const x = c * (1 - Math.abs(((h * 6) % 2) - 1));
  const mm = L - c / 2;
  let rr = 0, gg = 0, bb = 0;
  const hh = h * 6;
  if (hh < 1) { rr = c; gg = x; } else if (hh < 2) { rr = x; gg = c; }
  else if (hh < 3) { gg = c; bb = x; } else if (hh < 4) { gg = x; bb = c; }
  else if (hh < 5) { rr = x; bb = c; } else { rr = c; bb = x; }
  const to = (v: number) => Math.round((v + mm) * 255).toString(16).padStart(2, '0');
  return `#${to(rr)}${to(gg)}${to(bb)}`;
}

// A feature's shade of a series colour (shadeForFeature: same hue and
// saturation, lightness moved by one SHADE_SHIFTS step), rebuilt from that
// colour's validated dark step. The generic lift can't do this: it caps
// lightness, and the bright series colours all hit the cap, so every shade
// of a project collapsed into one. Dark shades fan UPWARD from the step
// (0, +5, +10, then the darker light shades at +15, +20), so each stays
// distinct and none drops under the step's own 3:1 on the dark card.
export function darkShadeOfSeries(hex: string): string | undefined {
  const m = /^#[0-9a-f]{6}$/i.exec(hex || '');
  if (!m) return undefined;
  const [h, s, l] = hexToHsl(hex);
  for (let i = 0; i < SERIES.light.length; i++) {
    const [bh, bs, bl] = hexToHsl(SERIES.light[i]!);
    const hueGap = Math.abs(((h - bh + 540) % 360) - 180);
    if (hueGap > 2 || Math.abs(s - bs) > 2) continue;
    const step = SHADE_SHIFTS.find((st) => Math.abs(l - bl - st) < 1.5);
    if (step === undefined) continue;
    const [dh, ds, dl] = hexToHsl(SERIES.dark[i]!);
    const up = step >= 0 ? step : 10 - step;
    return hslToHex(dh, ds, Math.min(88, dl + up));
  }
  return undefined;
}

// The dark-mode colour for a light series colour: its validated dark step
// when it's on the palette, the matching dark shade for a feature shade of
// one, else the computed lift.
export function darkFor(hex: string): string {
  return seriesDarkFor(hex) ?? darkShadeOfSeries(hex) ?? liftForDark(hex);
}

// Browsers report inline background-color back as "rgb(r, g, b)"; darkFor
// wants #rrggbb. Hex passes straight through.
export function rgbToHex(c: string): string {
  if (!c) return c;
  if (c[0] === '#') return c;
  const m = /^rgba?\((\d+),\s*(\d+),\s*(\d+)/i.exec(c);
  if (!m) return c;
  const to = (n: string) => Number(n).toString(16).padStart(2, '0');
  return `#${to(m[1]!)}${to(m[2]!)}${to(m[3]!)}`;
}

// Recolour every server- or JS-rendered band swatch and sub-bar segment for
// the current theme. Idempotent: the untouched base colour is stashed in
// data-base on first pass, so toggling back to light restores it exactly.
// The chart tooltip is skipped: renderTrend already colours those at source.
export function liftDomBands(): void {
  const dark = isDark();
  // background-color carriers. .pfeat-fill (project feature bars) and
  // .hour-seg (today's hour strip) paint a project hue exactly like a swatch.
  document.querySelectorAll<HTMLElement>('.swatch, .subbar-segment, .pfeat-fill, .hour-seg').forEach((el) => {
    if (el.closest('.chart-tooltip')) return;
    let base = el.getAttribute('data-base');
    if (base == null) {
      base = el.style.backgroundColor || '';
      el.setAttribute('data-base', base);
    }
    if (!base) return;                                // striped/empty segment
    el.style.backgroundColor = dark ? darkFor(rgbToHex(base)) : base;
  });
  // SVG carriers. A <rect fill="…"> has no backgroundColor, so the loop above
  // can't reach it; data-lift names which property to rewrite. Mark any new
  // colour-bearing SVG node with data-lift rather than adding another class
  // to the selector above.
  document.querySelectorAll<SVGElement | HTMLElement>('[data-lift]').forEach((el) => {
    const prop = el.getAttribute('data-lift');        // 'fill' | 'stroke'
    let base = el.getAttribute('data-base');
    if (base == null) {
      base = (prop === 'stroke' ? el.style.stroke : el.getAttribute('fill')) || '';
      el.setAttribute('data-base', base);
    }
    if (!base) return;
    // Non-hex values (a sparkline's var(--color-…)) pass through untouched.
    const next = dark ? darkFor(rgbToHex(base)) : base;
    if (prop === 'stroke') el.style.stroke = next;
    else el.setAttribute('fill', next);
  });
  // Sub-bar hover tips read data-swatch: keep it in step with the segment.
  document.querySelectorAll<HTMLElement>('.subbar-segment[data-swatch]').forEach((el) => {
    let base = el.getAttribute('data-swatch-base');
    if (base == null) { base = el.getAttribute('data-swatch') || ''; el.setAttribute('data-swatch-base', base); }
    if (!base) return;
    el.setAttribute('data-swatch', dark ? darkFor(rgbToHex(base)) : base);
  });
}
