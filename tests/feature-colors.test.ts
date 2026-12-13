import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  featureColor,
  projectColor,
  resolveProjectColors,
  shadeForFeature,
  PALETTE,
  OTHER_KEY,
  OTHER_COLOR,
  UNCATEGORIZED_KEY,
  STRIPED_SENTINEL,
  seriesDarkFor,
} from '../src/dashboard/lib/feature-colors.js';
import { SERIES } from '../src/dashboard/tokens.js';

test('PALETTE is the validated series palette, light steps, in order', () => {
  assert.deepEqual([...PALETTE], [...SERIES.light]);
});

// Colours come from the one canonical map (data/overview.ts
// canonicalProjectColors). There's no second picker that hashes a key to a
// hue of its own: that gave one project two colours on two pages.
describe('projectColor and featureColor: the canonical map, and nothing else', () => {
  const colors = resolveProjectColors(['atlas', 'lanterns', 'field-notes']);

  test('a project takes its colour from the map', () => {
    assert.equal(projectColor(colors, 'atlas'), SERIES.light[0]);
    assert.equal(projectColor(colors, 'field-notes'), SERIES.light[2]);
  });

  test('a key the map lacks takes Other’s grey, the same on every page', () => {
    assert.equal(projectColor(colors, 'not-in-the-rollups'), OTHER_COLOR);
    assert.equal(projectColor({}, 'atlas'), OTHER_COLOR);
  });

  test('a feature is its shade of its project’s colour, as the project page draws its bar', () => {
    assert.equal(featureColor(colors, 'atlas-search', 'atlas'), shadeForFeature(SERIES.light[0], 'atlas-search'));
    assert.equal(featureColor(colors, 'lanterns-ui', 'lanterns'), shadeForFeature(SERIES.light[1], 'lanterns-ui'));
  });

  test('main-line work is striped; Other, or a feature without a project, is grey', () => {
    assert.equal(featureColor(colors, UNCATEGORIZED_KEY, 'atlas'), STRIPED_SENTINEL);
    assert.equal(featureColor(colors, UNCATEGORIZED_KEY, null), STRIPED_SENTINEL);
    assert.equal(featureColor(colors, OTHER_KEY, 'atlas'), OTHER_COLOR);
    assert.equal(featureColor(colors, 'loose-ends', null), OTHER_COLOR);
  });
});

test('resolveProjectColors returns a unique color per key', () => {
  const keys = ['archi', 'tokentrail', 'web-app', 'benjaminloschen', 'studio-site',
                'imessage-history', 'mobile-app', 'pm-toolkit', 'projects', 'side-project',
                'notes-app', 'blogs'];
  const map = resolveProjectColors(keys);
  const picks = new Set(Object.values(map));
  assert.equal(picks.size, keys.length, `expected ${keys.length} unique colors, got ${picks.size}`);
});

test('resolveProjectColors preserves OTHER_COLOR for the sentinel', () => {
  const map = resolveProjectColors([OTHER_KEY, 'archi']);
  assert.equal(map[OTHER_KEY], OTHER_COLOR);
});

describe('resolveProjectColors and the series palette', () => {
  const ledger = ['atlas', 'lanterns', 'field-notes', 'scratch', 'recipes', 'sketchbook', 'garden', 'almanac'];

  test('the first five projects in canonical order take the series colours, in order', () => {
    const map = resolveProjectColors(ledger);
    assert.deepEqual(ledger.slice(0, 5).map((k) => map[k]), [...SERIES.light]);
  });

  test('later projects never reuse a series colour and keep clear of the series hues', () => {
    const map = resolveProjectColors(ledger);
    const hue = (hex: string): number => {
      const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255) as [number, number, number];
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
      if (d === 0) return 0;
      const h = mx === r ? ((g - b) / d + 6) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
      return h * 60;
    };
    for (const key of ledger.slice(5)) {
      const c = map[key]!;
      assert.ok(!SERIES.light.includes(c as never), `${key} reused series colour ${c}`);
      for (const s of SERIES.light) {
        const d = Math.abs(hue(c) - hue(s));
        assert.ok(Math.min(d, 360 - d) >= 20, `${key} ${c} sits ${Math.min(d, 360 - d).toFixed(0)} degrees from ${s}`);
      }
    }
  });

  test('a project keeps its colour when a smaller project is added after it', () => {
    const before = resolveProjectColors(ledger.slice(0, 6));
    const after = resolveProjectColors(ledger);
    for (const k of ledger.slice(0, 6)) assert.equal(after[k], before[k], k);
  });

  test('seriesDarkFor maps each light step to its own dark step, and nothing else', () => {
    SERIES.light.forEach((hex, i) => assert.equal(seriesDarkFor(hex), SERIES.dark[i]));
    assert.equal(seriesDarkFor(SERIES.light[0].toUpperCase()), SERIES.dark[0]);
    assert.equal(seriesDarkFor(OTHER_COLOR), SERIES.otherDark);
    assert.equal(seriesDarkFor('#123456'), undefined);
  });
});
