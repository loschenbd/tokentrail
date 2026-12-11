import { SERIES } from '../tokens.js';

// Series colours come from the validated chart palette in tokens.ts: five hues
// in a fixed order plus a grey for Other. These are the LIGHT steps; the
// server can't know the theme (it resolves in the client), so dashboard.js
// swaps each one for its validated dark step at paint time (seriesDarkFor
// below). Anything off the palette (a long-tail project hue, a feature shade)
// falls back to liftForDark's computed lift.
//
// A colour-bearing element only gets swapped if liftDomBands can see it.
// Anything painting one of these hues must either carry a class in that
// selector or be marked data-lift; see the note there.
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
  // Same finalizer as colorFor to preserve distribution quality.
  h = Math.imul(h ^ (h >>> 15), 0x9E3779B1);
  // XOR with a non-zero constant so a same-slug project and feature don't
  // necessarily land on the same colour. Independent keyspace, per spec.
  return Math.abs((h ^ 0xC0FFEE) >>> 0);
}

export function colorFor(featureKey: string): string {
  if (featureKey === OTHER_KEY) return OTHER_COLOR;
  if (featureKey === UNCATEGORIZED_KEY) return STRIPED_SENTINEL;
  return PALETTE[hash(featureKey) % PALETTE.length]!;
}

// Single-project picker (used when caller doesn't have the sibling set).
// Prefer resolveProjectColors when you have the full visible list — it
// guarantees no collisions across siblings.
export function colorForProject(projectKey: string): string {
  if (projectKey === OTHER_KEY) return OTHER_COLOR;
  const hue = hashProject(projectKey) % 360;
  return hslToHex(hue, PROJECT_SAT, PROJECT_LIGHT);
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
// subbar visibly matches the project's swatch/legend dot at a glance. The
// client's dark mode reads these to rebuild a shade from the dark step.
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
