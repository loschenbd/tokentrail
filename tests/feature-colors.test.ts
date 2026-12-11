import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  colorFor,
  colorForProject,
  resolveProjectColors,
  PALETTE,
  OTHER_KEY,
  OTHER_COLOR,
  UNCATEGORIZED_KEY,
  STRIPED_SENTINEL,
  seriesDarkFor,
} from '../src/dashboard/lib/feature-colors.js';
import { SERIES } from '../src/dashboard/tokens.js';

describe('colorFor', () => {
  test('returns Other color for __other__ sentinel', () => {
    assert.equal(colorFor(OTHER_KEY), OTHER_COLOR);
  });

  test('returns striped sentinel for uncategorized-mainline', () => {
    assert.equal(colorFor(UNCATEGORIZED_KEY), STRIPED_SENTINEL);
  });

  test('returns a palette color for a real feature key', () => {
    const c = colorFor('menubar');
    assert.ok(PALETTE.includes(c), `expected ${c} in palette`);
  });

  test('is deterministic for the same key', () => {
    assert.equal(colorFor('menubar'), colorFor('menubar'));
    assert.equal(colorFor('ingest'), colorFor('ingest'));
  });

  test('returns different colors for likely-different keys (no universal collision)', () => {
    const seen = new Set<string>();
    for (const key of ['menubar', 'ingest', 'rollup', 'enrich', 'dashboard', 'infer-mainline']) {
      seen.add(colorFor(key));
    }
    // 6 keys against a 5-color palette — at least 3 distinct colors is a reasonable floor.
    assert.ok(seen.size >= 3, `only ${seen.size} distinct colors among 6 keys`);
  });

  test('PALETTE is the validated series palette, light steps, in order', () => {
    assert.deepEqual([...PALETTE], [...SERIES.light]);
  });

  test('returns a palette color even for an empty string (defensive)', () => {
    const c = colorFor('');
    assert.ok(PALETTE.includes(c));
  });
});

test('colorForProject is deterministic', () => {
  const a = colorForProject('archi');
  const b = colorForProject('archi');
  assert.equal(a, b);
});

test('colorForProject returns a valid hex color', () => {
  const c = colorForProject('tokentrail');
  assert.match(c, /^#[0-9a-f]{6}$/i);
});

test('colorForProject returns OTHER_COLOR for the __other__ sentinel', () => {
  assert.equal(colorForProject(OTHER_KEY), OTHER_COLOR);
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
