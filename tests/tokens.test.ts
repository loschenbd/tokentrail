import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { tokensCss } from '../src/dashboard/tokens.js';

describe('tokensCss', () => {
  const css = tokensCss();

  test('emits a light :root with the base palette', () => {
    assert.match(css, /:root\s*\{/);
    assert.match(css, /--color-paper:\s*#f3f1eb;/);
    assert.match(css, /--color-ink:\s*#2a2825;/);
  });

  test('camelCase token keys become kebab-case custom properties', () => {
    // hoverBgStrong -> --color-hover-bg-strong; chartAxis -> --color-chart-axis.
    assert.match(css, /--color-hover-bg-strong:/);
    assert.match(css, /--color-chart-axis:/);
    assert.match(css, /--color-shadow-card:/);
  });

  test('provides both the system-default dark block and the explicit override', () => {
    // Auto dark unless the user forced light.
    assert.match(css, /@media \(prefers-color-scheme: dark\)/);
    assert.match(css, /:root:not\(\[data-theme="light"\]\)/);
    // Manual dark always wins.
    assert.match(css, /:root\[data-theme="dark"\]/);
  });

  test('outcome colours and the tab back come out for both themes', () => {
    const [light, ...dark] = css.split('@media (prefers-color-scheme: dark)');
    assert.match(light!, /--outcome-shipped:\s*#23602c;/);
    assert.match(light!, /--outcome-in-flight:\s*#89c88e;/);
    assert.match(light!, /--outcome-exploring:\s*#b36e46;/);
    assert.match(light!, /--color-tab-back:\s*#e9e6de;/);
    const d = dark.join('');
    assert.match(d, /--outcome-shipped:\s*#69ae78;/);
    assert.match(d, /--outcome-in-flight:\s*#2b703e;/);
    assert.match(d, /--outcome-exploring:\s*#c57133;/);
    assert.match(d, /--color-tab-back:\s*#2a2926;/);
  });

  test('dark overrides match benjaminloschen.com canonical .dark values', () => {
    // These are the site's exact .dark hexes (app/globals.css) — the port must
    // stay pixel-identical, so assert the specific values, not just presence.
    assert.match(css, /--color-paper:\s*#1a1917;/);   // site --background
    assert.match(css, /--color-ink:\s*#ebe8e2;/);     // site --foreground
    assert.match(css, /--color-accent:\s*#9aab97;/);  // site --accent
    assert.match(css, /--color-warm-deep:\s*#b87d5c;/); // site --accent-warm-deep
    assert.match(css, /--color-card-bg:\s*#22211e;/); // site --card
  });
});
