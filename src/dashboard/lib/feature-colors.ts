import { SERIES } from '../tokens.js';

// Every project and feature colour is worked out here, light and dark
// together, and nowhere else.
//
// Series colours come from the validated chart palette in tokens.ts: five hues
// in a fixed order plus a grey for Other. The values below are the LIGHT steps,
// the ones the data and the JSON APIs carry. A page never paints one raw:
// renderers go through themed() or paint(), which hand the browser a colour
// that follows the theme by itself, so no script repaints anything when the
// theme changes. A palette colour becomes its variable (--series-N, whose dark
// step tokens.css sets); any other hex (a long-tail project hue, a feature's
// shade) becomes light-dark(light, dark) with the dark step from darkFor().
// light-dark() follows the root's color-scheme, which tokens.css sets for an
// explicit theme as well as for the OS one.
export const PALETTE: readonly string[] = SERIES.light;

export const OTHER_KEY = '__other__' as const;
export const OTHER_NAME = 'Other' as const;
export const OTHER_COLOR: string = SERIES.otherLight;

export const UNCATEGORIZED_KEY = 'uncategorized-mainline' as const;
export const UNCATEGORIZED_BASE_COLOR = '#78716a' as const;
export const STRIPED_SENTINEL = '__striped__' as const;

// The validated dark step for a light series colour (or Other's grey), or
// undefined for a colour that isn't on the palette.
const DARK_BY_LIGHT: ReadonlyMap<string, string> = new Map([
  ...SERIES.light.map((hex, i): [string, string] => [hex, SERIES.dark[i]!]),
  [SERIES.otherLight, SERIES.otherDark],
]);
export function seriesDarkFor(hex: string): string | undefined {
  return DARK_BY_LIGHT.get(hex.toLowerCase());
}

// Picks a feature's shade step (shadeForFeature).
function hash(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) {
    h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  }
  // Mix to improve distribution
  h = Math.imul(h ^ (h >>> 15), 0x9E3779B1);
  return Math.abs(h >>> 0);
}

function hashProject(s: string): number {
  let h = 5381;
  for (let i = 0; i < s.length; i++) {
    h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  }
  // Same finalizer as hash() to preserve distribution quality.
  h = Math.imul(h ^ (h >>> 15), 0x9E3779B1);
  // XOR with a non-zero constant so a same-slug project and feature don't
  // necessarily land on the same colour. Independent keyspace, per spec.
  return Math.abs((h ^ 0xC0FFEE) >>> 0);
}

// A project's colour from the canonical map (data/overview.ts
// canonicalProjectColors, which every view builds the same way). A key the map
// lacks has no spend in the rollups at all; it takes Other's grey, the same on
// every page, rather than a hue of its own that no other page would agree with.
export function projectColor(colors: Readonly<Record<string, string>>, projectKey: string): string {
  return colors[projectKey] ?? OTHER_COLOR;
}

// A feature's colour: its shade of its project's colour, as the project page
// draws its bar. Unattributed main-line work is striped; a feature with no
// project takes Other's grey.
export function featureColor(colors: Readonly<Record<string, string>>, featureKey: string, projectKey: string | null): string {
  if (featureKey === UNCATEGORIZED_KEY) return STRIPED_SENTINEL;
  if (featureKey === OTHER_KEY || projectKey === null) return OTHER_COLOR;
  return shadeForFeature(projectColor(colors, projectKey), featureKey);
}

// Muted "color dot" chroma for hashed project hues — matches the Midori
// palette above (s ≈ 20–50, l ≈ 34–47) instead of full-saturation rainbow.
const PROJECT_SAT = 28;
const PROJECT_LIGHT = 40;

// Given the ledger's project keys in canonical order, return {key: hex}.
// The first five projects take the five series colours, in order; they are
// the ones on screen nearly all the time, and the palette is validated for
// any two of them touching. Every later project gets a muted hashed hue kept
// at least MIN_SEP degrees from the series hues and from each other (rotated
// forward on a collision). Earlier keys win, so ORDER IS PRIORITY. Callers
// must pass a canonical, view-independent order (see canonicalProjectColors:
// all-time spend), never a windowed ranking: if per-view rank drove the
// assignment, the same project could land on different colours per view,
// and bars, swatches and menu-bar dots would disagree.
//
// The long tail is not validated against the series. It goes away when the
// stacked trend chart does (project small multiples need no project colour).
export function resolveProjectColors(projectKeys: readonly string[]): Record<string, string> {
  const MIN_SEP = 22;
  const out: Record<string, string> = {};
  const used: number[] = SERIES.light.map((hex) => hexToHsl(hex)[0]);
  let slot = 0;
  for (const key of projectKeys) {
    if (key === OTHER_KEY) {
      out[key] = OTHER_COLOR;
      continue;
    }
    if (slot < SERIES.light.length) {
      out[key] = SERIES.light[slot++]!;
      continue;
    }
    let h = hashProject(key) % 360;
    let guard = 360;
    while (guard-- > 0 && used.some((u) => {
      const d = Math.abs(u - h);
      return Math.min(d, 360 - d) < MIN_SEP;
    })) {
      h = (h + 17) % 360;
    }
    used.push(h);
    out[key] = hslToHex(h, PROJECT_SAT, PROJECT_LIGHT);
  }
  return out;
}

// Lightness steps (HSL %) a feature shade takes from its project's colour.
// Tight spread: segments must still read as the project's color, so the
// subbar visibly matches the project's swatch/legend dot at a glance.
// darkShadeOfSeries reads these to rebuild a shade from the dark step.
export const SHADE_SHIFTS: readonly number[] = [-10, -5, 0, 5, 10];

export function shadeForFeature(baseHex: string, featureKey: string): string {
  const [h, s, l] = hexToHsl(baseHex);
  const shift = SHADE_SHIFTS[hash(featureKey) % SHADE_SHIFTS.length]!;
  const nl = Math.max(22, Math.min(78, l + shift));
  return hslToHex(h, s, nl);
}

export function hexToHsl(hex: string): [number, number, number] {
  const h = hex.replace('#', '');
  const r = parseInt(h.slice(0, 2), 16) / 255;
  const g = parseInt(h.slice(2, 4), 16) / 255;
  const b = parseInt(h.slice(4, 6), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  let s = 0;
  let hh = 0;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) hh = (g - b) / d + (g < b ? 6 : 0);
    else if (max === g) hh = (b - r) / d + 2;
    else hh = (r - g) / d + 4;
    hh *= 60;
  }
  return [hh, s * 100, l * 100];
}

export function hslToHex(h: number, s: number, l: number): string {
  const S = s / 100;
  const L = l / 100;
  const c = (1 - Math.abs(2 * L - 1)) * S;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = L - c / 2;
  let r = 0, g = 0, b = 0;
  if (h < 60) { r = c; g = x; }
  else if (h < 120) { r = x; g = c; }
  else if (h < 180) { g = c; b = x; }
  else if (h < 240) { g = x; b = c; }
  else if (h < 300) { r = x; b = c; }
  else { r = c; b = x; }
  const to = (v: number) => Math.round((v + m) * 255).toString(16).padStart(2, '0');
  return `#${to(r)}${to(g)}${to(b)}`;
}

// ── Dark mode ───────────────────────────────────────────────────────────────

const HEX6 = /^#[0-9a-f]{6}$/i;

// Raise HSL lightness (and a touch of saturation) so a cream-tuned hue reads
// on the dark ground; the ~+0.23 lift benjaminloschen.com uses for its Midori
// palette. Non-#rrggbb inputs (stripes, rgba, var(...)) pass through untouched.
// Its own HSL arithmetic, not hexToHsl/hslToHex: those round differently in
// the last bit, and this keeps every dark colour the bytes it has always been.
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
  if (!HEX6.test(hex || '')) return undefined;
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

// A light series colour as CSS that follows the theme: a palette colour as its
// variable, any other #rrggbb as light-dark(light, dark). Anything else (a
// var(...), the striped sentinel) passes through for the caller to handle.
export function themed(hex: string): string {
  const h = (hex || '').toLowerCase();
  const i = SERIES.light.findIndex((s) => s.toLowerCase() === h);
  if (i >= 0) return `var(--series-${i + 1})`;
  if (h === SERIES.otherLight.toLowerCase()) return 'var(--series-other)';
  if (!HEX6.test(h)) return hex;
  return `light-dark(${h}, ${darkFor(h)})`;
}

// `prop:<colour>` for an inline style, through themed(). A light-dark() value
// comes after the plain light hex, so a browser without light-dark() keeps the
// light colour instead of none.
export function paint(prop: string, hex: string): string {
  const t = themed(hex);
  return t.startsWith('light-dark(') ? `${prop}:${hex.toLowerCase()};${prop}:${t}` : `${prop}:${t}`;
}
