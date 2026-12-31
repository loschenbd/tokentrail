// Single source of truth for the Midori theme (ported from
// benjaminloschen.com). Light is the "paper" original; dark is a warm
// charcoal that keeps the sage/clay accents. Every color the UI uses is a
// custom property so a single [data-theme] flip re-skins the whole dashboard.
// Imported by the CSS generator (served at /static/tokens.css).

// Light "paper" palette — the canonical Midori look.
export const TOKENS = {
  color: {
    paper:        '#f3f1eb',            // warm cream page background (flat, no gradient)
    ink:          '#2a2825',            // primary text / structure
    inkMuted:     '#524d46',            // secondary text
    inkSubtle:    '#6b5f52',            // eyebrows, tertiary structure
    sageInk:      '#4a5749',            // small sage text and links (7.25:1 on card; accent is 5.09)
    warnInk:      '#87601c',            // warning text (5.36:1 on card; ochre #9a6f22 was 4.27)
    border:       'rgba(60,58,54,0.1)', // hairline rules
    accent:       '#5f6f5e',            // muted sage — used like punctuation
    accentHover:  '#4a5749',
    warm:         '#c9916b',            // muted terracotta / clay
    warmDeep:     '#8f4f38',            // negative deltas, alerts
    dot:          '#9ebfb4',            // mint dot-grid on cream
    cardBg:       '#faf9f6',
    cardBorder:   'rgba(60,58,54,0.08)',
    // Semantic composites (previously hardcoded across dashboard.css). Naming
    // them here is what makes them themeable in one place.
    hairline:      'rgba(60,58,54,0.09)',  // chart grid / fine rules
    hoverBg:       'rgba(95,111,94,0.07)', // list-row hover wash
    hoverBgSoft:   'rgba(95,111,94,0.08)',
    hoverBgMid:    'rgba(95,111,94,0.12)',
    hoverBgStrong: 'rgba(95,111,94,0.16)',
    fillTrack:     'rgba(60,58,54,0.05)',  // empty bar/track background
    fillMuted:     'rgba(60,58,54,0.08)',  // scrollbar / progress trough
    stripeFg:      '#78716a',              // diagonal-stripe foreground (unattributed)
    stripeHi:      'rgba(255,255,255,0.35)', // stripe highlight
    flashBg:       'rgba(250,204,21,0.35)', // row flash on jump-to
    swatchFallback:'#a8a29a',              // legend swatch when a color is missing
    chartAxis:     '#524d46',              // uPlot axis stroke
    chartGrid:     'rgba(60,58,54,0.09)',  // uPlot gridline stroke
    ruleAccent:    'rgba(95,111,94,0.4)',  // link underline / ghost-button border
    shadowCard:    '0 1px 0 rgba(60,58,54,0.04)',
    shadowPop:     '0 12px 40px -16px rgba(60,58,54,0.25), 0 1px 0 rgba(60,58,54,0.04)',
    // Glass: the surface for live things you watch (Running now), where paper
    // is for ledgers you work through. Translucent over the page, with a
    // sheen at the top and a long soft shadow.
    acrylic:       'rgba(252,251,247,0.80)',
    acrylicEdge:   'rgba(255,255,255,0.85)',
    acrylicShadow: '0 1px 2px rgba(60,58,54,0.06), 0 22px 48px -24px rgba(60,58,54,0.32)',
    sheen:         'linear-gradient(180deg, rgba(255,255,255,0.55), rgba(255,255,255,0) 42%)',
    // Pill washes: a status as a dot and a word on a faint tint.
    sageWash:      'rgba(95,111,94,0.11)',
    warnWash:      'rgba(184,138,58,0.15)',
    // Folder tabs: the tabs behind the open one, a step darker than paper.
    tabBack:       '#e9e6de',
    // Page atmosphere glow washes (body::before). Kept as full gradient
    // strings so the two themes can diverge completely.
    glow:          'radial-gradient(ellipse 100% 55% at 50% -15%, rgb(255 252 247 / 0.95), transparent 52%), radial-gradient(ellipse 55% 40% at 0% 100%, rgb(236 233 224 / 0.55), transparent 50%), radial-gradient(ellipse 45% 45% at 100% 60%, rgb(232 236 229 / 0.4), transparent 48%)',
    dotOpacity:    '0.46',
  },
  font: {
    // Self-hosted via /static/fonts.css: Spectral for headings, M PLUS 2 for
    // UI text, M PLUS 1 Code for numerals/labels, PT Mono for code and
    // commands. M PLUS 2 replaced M PLUS 1p (2026-12): one variable file for
    // weights 400-700, and a Latin ellipsis on the baseline instead of
    // mid-height. benjaminloschen.com still uses M PLUS 1p for its UI text.
    serif:  'Spectral, Georgia, "Iowan Old Style", ui-serif, serif',
    sans:   '"M PLUS 2", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif',
    mono:   '"M PLUS 1 Code", ui-monospace, "SF Mono", Menlo, monospace',
    code:   '"PT Mono", ui-monospace, "SF Mono", Menlo, monospace',
  },
  // Type scale. 12px is the floor: nothing on a page renders smaller.
  // `small` and `label` were 11px and 10px; they now sit on the floor too.
  size: {
    hero:    '32px',
    h1:      '24px',
    h2:      '20px',
    lead:    '16px',
    body:    '14px',
    meta:    '13px',
    caption: '12px',
    small:   '12px',
    label:   '12px',
  },
  space: {
    s: '8px',
    m: '16px',
    l: '24px',
    xl: '32px',
  },
} as const;

// Dark "ink" palette — synced to benjaminloschen.com's canonical `.dark`
// block (app/globals.css) so the two stay pixel-identical. The base colors,
// borders, page-glow, dot, and card shadow are the site's exact values; the
// tokentrail-only semantic composites (hover washes, chart grid, stripes) are
// derived from those same site colors (accent = #9aab97 = rgb(154,171,151)).
// A warm charcoal, never pure black, with the sage/clay accents lifted so
// they read on the dark ground.
export const DARK_COLORS: Record<keyof typeof TOKENS.color, string> = {
  paper:         '#1a1917',            // site --background
  ink:           '#ebe8e2',            // site --foreground
  inkMuted:      '#9c958a',            // site --muted
  inkSubtle:     '#938b7f',            // derived: tertiary text, dimmer than muted. Was #857e73 (4.01:1 on card, under AA); now 4.78
  sageInk:       '#b4c0b0',            // site --accent-hover
  warnInk:       '#d8b06a',
  border:        'rgba(235,232,226,0.1)',  // site --border
  accent:        '#9aab97',            // site --accent (lifted sage)
  accentHover:   '#b4c0b0',            // site --accent-hover
  warm:          '#d4a07a',            // site --accent-warm
  warmDeep:      '#b87d5c',            // site --accent-warm-deep
  dot:           'rgb(154 189 179 / 0.38)', // site --page-dot (dimmed mint)
  cardBg:        '#22211e',            // site --card
  cardBorder:    'rgba(235,232,226,0.08)',  // site --card-border
  hairline:      'rgba(235,232,226,0.09)',  // site border family, one step under --border
  hoverBg:       'rgba(154,171,151,0.10)',  // accent wash
  hoverBgSoft:   'rgba(154,171,151,0.10)',
  hoverBgMid:    'rgba(154,171,151,0.16)',
  hoverBgStrong: 'rgba(154,171,151,0.24)',
  fillTrack:     'rgba(235,232,226,0.06)',
  fillMuted:     'rgba(235,232,226,0.11)',
  stripeFg:      '#6b6459',
  stripeHi:      'rgba(255,255,255,0.10)',
  flashBg:       'rgba(250,204,21,0.20)',
  swatchFallback:'#6b6459',
  chartAxis:     '#9c958a',            // site --muted
  chartGrid:     'rgba(235,232,226,0.09)',
  ruleAccent:    'rgba(154,171,151,0.45)',
  shadowCard:    '0 1px 0 rgba(0,0,0,0.35)',                                   // site --shadow-card
  shadowPop:     '0 12px 40px -16px rgba(0,0,0,0.55), 0 1px 0 rgba(0,0,0,0.35)', // site --shadow-card-hover
  acrylic:       'rgba(45,43,38,0.72)',
  acrylicEdge:   'rgba(255,255,255,0.07)',
  acrylicShadow: '0 22px 48px -24px rgba(0,0,0,0.7)',
  sheen:         'linear-gradient(180deg, rgba(255,255,255,0.05), rgba(255,255,255,0) 42%)',
  sageWash:      'rgba(154,171,151,0.13)',
  warnWash:      'rgba(216,176,106,0.13)',
  tabBack:       '#2a2926',
  // Site --page-glow (dark): faint warm halos on charcoal.
  glow:          'radial-gradient(ellipse 100% 55% at 50% -15%, rgb(45 44 40 / 0.9), transparent 52%), radial-gradient(ellipse 55% 40% at 0% 100%, rgb(55 52 46 / 0.45), transparent 50%), radial-gradient(ellipse 45% 45% at 100% 60%, rgb(48 52 46 / 0.35), transparent 48%)',
  dotOpacity:    '0.46',               // site keeps the .page-grid-overlay layer opacity in both themes
};

// Chart series: five hues in a fixed order, plus a grey for "Other". The
// hues are the Midori indigo, ochre, mint, purple and wine, each stepped to
// chart strength; light and dark are separate steps of the same hue, not a
// computed lift. Validated over EVERY pair, not just neighbours, because a
// series keeps its slot while the order on screen follows the data: under
// simulated protan and deutan vision every pair is at least OKLab dE 9.3
// apart, under normal vision at least 17.4, and each hue is at least 3:1
// against its card. Other is under 3:1 by design (it is always labelled).
// tests/series-palette.test.ts reruns those checks, so edit with care.
export const SERIES = {
  light: ['#4f8ee1', '#ae720f', '#309e7a', '#6e3ca5', '#982230'],
  dark:  ['#66a0ec', '#d28c20', '#2ba981', '#8256b9', '#b05456'],
  otherLight: '#b0aba3',
  otherDark:  '#524e47',
} as const;

// What the money built: shipped, in flight and exploring. Shipped and in
// flight are two steps of one sage (work on its way to done), exploring is
// the brand clay; main & unplaced is the stripe texture unattributed spend
// already wears, so it never needs a fourth hue. An outcome with no spend
// drops out of the bar, so every pair is checked. Light: every pair at
// least OKLab dE 22.9 apart under normal vision and 10.6 under simulated
// protan and deutan. Dark: 18.6 and 7.7. The dark lightness band leaves no
// room for more at these hues, and under 8 a palette needs secondary
// encoding: the bar has gaps and a named, swatched label for each segment.
// In flight sits under 3:1 on the card in both modes, for the same reason
// labelled. tests/series-palette.test.ts reruns the checks.
export const OUTCOME = {
  light: { shipped: '#23602c', inFlight: '#89c88e', exploring: '#b36e46' },
  dark:  { shipped: '#69ae78', inFlight: '#2b703e', exploring: '#c57133' },
} as const;

// The Spend calendar: five shades of the accent's sage, least spent to most,
// spaced evenly in OKLab lightness. Each step is at least dE 12 (light) or
// 11 (dark) from the next, and the first still shows on the card (dE 7).
// Each step names the ink its text wears, whichever of the mode's two inks
// reads better; every one reaches 4.8:1, with room under the 4.5:1 floor.
// tests/calendar-ramp.test.ts reruns the checks.
export const CALENDAR = {
  light: {
    steps: ['#d9e6d8', '#aabea9', '#819a80', '#5d735c', '#3e4c3d'],
    ink:   ['#2a2825', '#2a2825', '#2a2825', '#faf9f6', '#faf9f6'],
  },
  dark: {
    steps: ['#2e352e', '#4b564a', '#798c78', '#98af96', '#bad2b9'],
    ink:   ['#ebe8e2', '#ebe8e2', '#1a1917', '#1a1917', '#1a1917'],
  },
} as const;

// Each AI tool in its own company's colour, the same in the table, the trail
// and the menu bar. Claude's is its mark's; Codex's are two stops of its
// mark's gradient; Cursor's are the two on cursor.com/brand; Copilot's are
// from brand.github.com. A tool is never told by colour alone: its mark or
// its name is always beside it. That matters most for Codex and Copilot,
// whose blue and purple are close under colour-blind vision.
export const TOOLS = {
  light: { claude: '#D97757', codex: '#3941FF', cursor: '#14120B', copilot: '#8534F3' },
  dark:  { claude: '#D97757', codex: '#7A9DFF', cursor: '#F7F7F4', copilot: '#B870FF' },
} as const;

// The three widths every layout reflows at, so pages change shape together.
// phone: the tab bar moves to the foot and blocks stack. squeeze: the header
// tightens and two columns become one. wide: Spend's paired cards stack.
// CSS can't read these (a media query takes no custom property), so
// dashboard.css and trail-map.css write them out: `max-width: 700px` for at
// most, `min-width: 701px` for above. tests/breakpoints.test.ts holds every
// width query, and the client's width checks, to this list.
export const BREAKPOINTS = { phone: 700, squeeze: 940, wide: 1180 } as const;

// Map a token camelCase key to its CSS custom-property name.
// paper -> --color-paper, hoverBgStrong -> --color-hover-bg-strong.
function cssVarName(key: string): string {
  return '--color-' + key.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
}

function colorVars(source: Record<string, string>, mode: 'light' | 'dark'): string {
  const series = mode === 'light' ? SERIES.light : SERIES.dark;
  return [
    ...Object.entries(source).map(([k, v]) => `    ${cssVarName(k)}: ${v};`),
    ...series.map((hex, i) => `    --series-${i + 1}: ${hex};`),
    `    --series-other: ${mode === 'light' ? SERIES.otherLight : SERIES.otherDark};`,
    ...Object.entries(OUTCOME[mode]).map(([k, v]) => `    ${cssVarName(k).replace('--color-', '--outcome-')}: ${v};`),
    ...Object.entries(TOOLS[mode]).map(([k, v]) => `    --tool-${k}: ${v};`),
    ...CALENDAR[mode].steps.map((hex, i) => `    --cal-${i + 1}: ${hex};\n    --cal-ink-${i + 1}: ${CALENDAR[mode].ink[i]};`),
  ].join('\n');
}

// Emits light tokens on :root, plus dark overrides that (a) auto-apply under
// prefers-color-scheme: dark UNLESS the user has forced light, and (b) always
// apply when data-theme="dark" is set explicitly. This is the standard
// system-default-with-manual-override pattern.
//
// Each block also sets the root's color-scheme, so light-dark() (the inline
// project and feature hues, lib/feature-colors.ts paint) and the browser's
// own controls pick the same theme as these tokens. The page's
// <meta name="color-scheme"> follows the OS alone, so without this a forced
// theme would get the other theme's hues.
export function tokensCss(): string {
  const nonColor = `    --font-serif: ${TOKENS.font.serif};
    --font-sans: ${TOKENS.font.sans};
    --font-mono: ${TOKENS.font.mono};
    --font-code: ${TOKENS.font.code};
    --size-hero: ${TOKENS.size.hero};
    --size-h1: ${TOKENS.size.h1};
    --size-h2: ${TOKENS.size.h2};
    --size-lead: ${TOKENS.size.lead};
    --size-body: ${TOKENS.size.body};
    --size-meta: ${TOKENS.size.meta};
    --size-caption: ${TOKENS.size.caption};
    --size-small: ${TOKENS.size.small};
    --size-label: ${TOKENS.size.label};
    --space-s: ${TOKENS.space.s};
    --space-m: ${TOKENS.space.m};
    --space-l: ${TOKENS.space.l};
    --space-xl: ${TOKENS.space.xl};`;

  const light = colorVars(TOKENS.color as Record<string, string>, 'light');
  const dark = colorVars(DARK_COLORS as Record<string, string>, 'dark');

  return `:root {
    color-scheme: light;
${light}
${nonColor}
  }
  @media (prefers-color-scheme: dark) {
    :root:not([data-theme="light"]) {
    color-scheme: dark;
${dark}
    }
  }
  :root[data-theme="dark"] {
    color-scheme: dark;
${dark}
  }`;
}
