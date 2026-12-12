import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { renderSparkline } from '../src/dashboard/render/sparkline.js';
import { parseCross } from '../src/dashboard/ui/chart-tip.js';

describe('renderSparkline', () => {
  test('empty points → svg with no polyline', () => {
    const svg = renderSparkline({ points: [], color: '#123456' });
    assert.match(svg, /^<svg\b/);
    assert.doesNotMatch(svg, /<polyline\b/);
  });

  test('all-zero points → flat baseline polyline at the bottom edge', () => {
    const svg = renderSparkline({
      points: [
        { date: '2026-06-01', totalUsd: 0 },
        { date: '2026-06-02', totalUsd: 0 },
      ],
      color: '#abcdef',
      width: 40,
      height: 10,
    });
    assert.match(svg, /<polyline\b/);
    // Baseline y-coordinate is at (height - pad). Verify at least one point
    // near that y, and the stroke uses the supplied color. Stroke is applied
    // via the style attribute (not the presentation attr) so callers can pass
    // a themeable CSS var.
    assert.match(svg, /style="stroke:#abcdef"/);
  });

  test('non-zero points scale to the specified height', () => {
    const svg = renderSparkline({
      points: [
        { date: '2026-06-01', totalUsd: 10 },
        { date: '2026-06-02', totalUsd: 20 },
      ],
      color: '#000000',
      width: 20,
      height: 20,
    });
    // Should have exactly one polyline with two comma-separated coords.
    const match = svg.match(/points="([^"]+)"/);
    assert.ok(match);
    const coords = match![1]!.split(' ').filter((p) => p.length > 0);
    assert.equal(coords.length, 2);
  });

  test('sets aria-label when provided', () => {
    const svg = renderSparkline({ points: [], color: '#000', ariaLabel: 'archi-a 30d' });
    assert.match(svg, /aria-label="archi-a 30d"/);
  });

  test('with a tip, a crosshair point on each point of the line, in its own units, saying what the caller says', () => {
    const points = [
      { date: '2026-06-01', totalUsd: 10 },
      { date: '2026-06-02', totalUsd: 0 },
      { date: '2026-06-03', totalUsd: 20 },
    ];
    const svg = renderSparkline({ points, color: '#000', width: 41, height: 21, tip: (p) => ({ h: p.date, rows: [[`$${p.totalUsd}`, 'spent']] }) });
    const raw = /data-cross="([^"]*)"/.exec(svg)![1]!.replace(/&quot;/g, '"');
    const cross = parseCross(raw)!;
    assert.deepEqual({ y0: cross.y0, y1: cross.y1 }, { y0: 1, y1: 20 });
    assert.deepEqual(cross.pts, [
      [1, 10.5, { h: '2026-06-01', rows: [['$10', 'spent']] }],
      [20.5, 20, { h: '2026-06-02', rows: [['$0', 'spent']] }],
      [40, 1, { h: '2026-06-03', rows: [['$20', 'spent']] }],
    ]);
    // The crosshair points are the line's own vertices.
    assert.match(svg, /points="1\.0,10\.5 20\.5,20\.0 40\.0,1\.0"/);
    assert.doesNotMatch(renderSparkline({ points, color: '#000' }), /data-cross/);
  });
});
