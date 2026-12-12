import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { parseTip, type ChartTip } from '../src/dashboard/ui/chart-tip.js';
import {
  bunchRuns,
  featureChartLabel,
  featureChartSvg,
  featureDaysHtml,
  featureLegendHtml,
  isFeatureChart,
  type FeatureActivityPayload,
} from '../src/dashboard/ui/feature-activity-svg.js';

// A feature page's Cost & activity chart, on made-up features only.

/** An attribute value as the browser hands it back. */
const unescape = (s: string) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
/** Every tip on marks of one class, in drawing order. */
const tipsOf = (svg: string, cls: string): ChartTip[] =>
  [...svg.matchAll(new RegExp(`class="${cls}"[^>]*? data-tip="([^"]*)"`, 'g'))].map((m) => parseTip(unescape(m[1]!))!);
type B = { l: number; r: number; t: number; b: number; text?: string };
/** Each label of one class as a box, from its x, y, anchor and an honest width per character. */
const labelBoxes = (svg: string, cls: string, px = 12): B[] =>
  [...svg.matchAll(new RegExp(`<text class="${cls}" x="([-\\d.]+)" y="([-\\d.]+)"(?: text-anchor="(\\w+)")?>([^<]*)<`, 'g'))].map((m) => {
    const x = Number(m[1]);
    const y = Number(m[2]);
    const text = unescape(m[4]!);
    const w = text.length * px * 0.6;
    const l = m[3] === 'middle' ? x - w / 2 : m[3] === 'end' ? x - w : x;
    return { l, r: l + w, t: y - px, b: y + 3, text };
  });
const overlaps = (a: B, b: B) => a.l < b.r && b.l < a.r && a.t < b.b && b.t < a.b;
const noneOverlap = (boxes: B[]) => {
  for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
    assert.ok(!overlaps(boxes[i]!, boxes[j]!), `labels ${boxes[i]!.text} and ${boxes[j]!.text} overlap`);
  }
};
/** Diamond centres, in drawing order. */
const diamonds = (svg: string) => [...svg.matchAll(/class="fp-chart-di"[^>]*>(?:<rect [^>]*transform="rotate\(45 ([\d.]+) ([\d.]+)\)")/g)].map((m) => [Number(m[1]), Number(m[2])] as const);
const viewBox = (svg: string) => {
  const m = /viewBox="0 0 (\d+) (\d+)"/.exec(svg)!;
  return { w: Number(m[1]), h: Number(m[2]) };
};

const iso = (n: number) => new Date(Date.UTC(2026, 8, 1) + n * 86_400_000).toISOString().slice(0, 10);

function light(over: Partial<FeatureActivityPayload> = {}): FeatureActivityPayload {
  return {
    activeDays: 6,
    dailySeries: [0, 1, 2, 4, 5, 7].map((n, i) => ({ date: iso(n), total: [20.6, 1.82, 48.55, 1.32, 25.46, 12.4][i]! })),
    events: [
      { date: iso(1), type: 'commit', label: 'Cache tiles <by zoom>' },
      { date: iso(1), type: 'commit', label: 'Draw the saved list' },
      { date: iso(2), type: 'pr', label: '#412 Saved searches', repo: 'fernwood/atlas', number: 412, usd: 40.2 },
      { date: iso(2), type: 'release', label: 'v0.3.0' },
    ],
    featureKey: 'saved-searches',
    days: 30,
    ...over,
  };
}

/** A feature that's been busy for two months: 30 PRs, 80 commits, 6 releases. */
function heavy(): FeatureActivityPayload {
  const dailySeries = Array.from({ length: 60 }, (_, n) => n)
    .filter((n) => n % 3 !== 1)
    .map((n) => ({ date: iso(n), total: 5 + ((n * 37) % 90) }));
  const events: FeatureActivityPayload['events'] = [];
  for (let i = 0; i < 30; i++) {
    const n = i < 6 ? 10 : 12 + Math.floor(i * 1.6);
    events.push({ date: iso(n), type: 'pr', label: `#${200 + i} ${i % 4 ? `Trail map, part ${i}` : 'Ledger rows'}`, repo: 'acme/atlas', number: 200 + i, usd: 10 + i });
  }
  for (let i = 0; i < 80; i++) events.push({ date: iso(Math.floor(i * 0.74)), type: 'commit', label: `Step ${i} along the trail` });
  for (const [n, v] of [[9, 'v0.2.0'], [10, 'v0.2.1'], [10, 'v0.2.2'], [30, 'v0.3.0'], [31, 'v0.3.1'], [58, 'v0.4.0']] as const) {
    events.push({ date: iso(n), type: 'release', label: v });
  }
  return { activeDays: dailySeries.length, dailySeries, events, featureKey: 'trail-map', days: 90 };
}

describe('isFeatureChart', () => {
  test('a chart for five active days or more; a list of days for fewer', () => {
    assert.equal(isFeatureChart(light()), true);
    assert.equal(isFeatureChart(light({ activeDays: 4 })), false);
    assert.equal(isFeatureChart({ activeDays: 5, dailySeries: [{ date: iso(0), total: 3 }], events: [] }), false);
  });
});

describe('featureChartSvg', () => {
  test('a column per day with spend or activity; its tip says the day, its spend and what happened', () => {
    const svg = featureChartSvg(light(), 420);
    const days = tipsOf(svg, 'fp-chart-day');
    // Six days with spend; nothing happened on the others, so they're gaps.
    assert.equal(days.length, 6);
    assert.deepEqual(days[0], { h: 'Tue, Sep 1', rows: [['$21', 'spent']] });
    assert.deepEqual(days[1], { h: 'Wed, Sep 2', rows: [['$1.82', 'spent'], ['2', 'commits']] });
    assert.deepEqual(days[2], { h: 'Thu, Sep 3', rows: [['$49', 'spent'], ['1', 'PR merged']], note: 'Released v0.3.0' });
    assert.equal((svg.match(/class="fp-chart-bar"/g) ?? []).length, 6);
  });

  test('a day with activity but no spend still has its column, and no bar', () => {
    const svg = featureChartSvg(light({ events: [{ date: iso(3), type: 'commit', label: 'Late fix' }] }), 420);
    const days = tipsOf(svg, 'fp-chart-day');
    assert.equal(days.length, 7);
    assert.deepEqual(days[3], { h: 'Fri, Sep 4', rows: [['$0', 'spent'], ['1', 'commit']] });
    assert.equal((svg.match(/class="fp-chart-bar"/g) ?? []).length, 6);
  });

  test('the days run to the last event, so a PR merged after the last day of spend is on the chart', () => {
    const p = light({ events: [{ date: iso(9), type: 'pr', label: '#412 Saved searches', repo: 'fernwood/atlas', number: 412 }] });
    for (const width of [340, 420, 720]) {
      const svg = featureChartSvg(p, width);
      const [[cx]] = diamonds(svg) as [[number, number]];
      assert.ok(cx > 30 && cx < width - 10, `diamond at ${cx} of ${width}`);
    }
  });

  test('a PR merged alone: a diamond whose tip opens its PR page', () => {
    const svg = featureChartSvg(light(), 420);
    const [tip] = tipsOf(svg, 'fp-chart-di');
    assert.deepEqual(tip, {
      h: '#412 Saved searches',
      rows: [['Sep 3', 'merged'], ['~$40', 'to make']],
      href: '/pr/fernwood/atlas/412?feature=saved-searches&days=30',
      go: 'Open the PR',
    });
    assert.deepEqual(labelBoxes(svg, 'fp-chart-pr-lbl').map((b) => b.text), ['#412']);
  });

  test('PRs that would touch share a diamond, and its tip lists them', () => {
    const events = [412, 413, 414].map((number, i) => ({ date: iso(2), type: 'pr', label: `#${number}${i ? '' : ' Saved searches'}`, repo: 'fernwood/atlas', number }));
    const svg = featureChartSvg(light({ events }), 420);
    assert.equal(diamonds(svg).length, 1);
    const [tip] = tipsOf(svg, 'fp-chart-di');
    assert.equal(tip!.h, '3 PRs merged on Sep 3');
    assert.deepEqual(tip!.rows, [['#412', 'Saved searches'], ['#413', ''], ['#414', '']]);
    assert.equal(tip!.href, undefined, 'a bunch has no one page to open');
    assert.deepEqual(labelBoxes(svg, 'fp-chart-pr-lbl').map((b) => b.text), ['3 PRs']);
  });

  test('commits: a tick each, a bunch where they would touch, its tip listing them', () => {
    const svg = featureChartSvg(light(), 420);
    const [tip] = tipsOf(svg, 'fp-chart-tick');
    assert.equal(tip!.h, '2 commits on Sep 2');
    assert.deepEqual(tip!.rows, [['Sep 2', 'Cache tiles <by zoom>'], ['Sep 2', 'Draw the saved list']]);
    const one = tipsOf(featureChartSvg(light({ events: [{ date: iso(4), type: 'commit', label: 'Late fix' }] }), 420), 'fp-chart-tick');
    assert.deepEqual(one, [{ h: 'Late fix', rows: [['Sep 5', 'committed']] }]);
  });

  test('releases: a flag each, named where it fits; same-day releases share one', () => {
    const events = [
      { date: iso(2), type: 'release', label: 'v0.3.0' },
      { date: iso(2), type: 'release', label: 'v0.3.1' },
      { date: iso(7), type: 'release', label: 'v0.4.0' },
    ];
    const svg = featureChartSvg(light({ events }), 420);
    const tips = tipsOf(svg, 'fp-chart-flag');
    assert.equal(tips.length, 2);
    assert.deepEqual(tips[0], { h: '2 releases on Sep 3', rows: [['v0.3.1', 'Sep 3'], ['v0.3.0', 'Sep 3']] });
    assert.deepEqual(tips[1], { h: 'v0.4.0', rows: [['Sep 8', 'released']] });
    assert.deepEqual(labelBoxes(svg, 'fp-chart-rel-lbl').map((b) => b.text).sort(), ['v0.3.1 +1', 'v0.4.0']);
    assert.equal((svg.match(/class="fp-chart-rel"/g) ?? []).length, 2, 'a line down the plot per flag');
  });

  test('no browser title tooltips; the svg is drawing, and the group around it is the chart', () => {
    const svg = featureChartSvg(heavy(), 420);
    assert.equal((svg.match(/<title>/g) ?? []).length, 0);
    assert.match(svg, /^<svg class="fp-chart" viewBox="0 0 420 \d+" width="420" height="\d+" aria-hidden="true">/);
    assert.equal(featureChartLabel(light()), 'Daily cost and activity: $110 over 6 active days; 1 PR merged, 2 commits, 1 release.');
  });

  test('a heavy feature: marks never touch, labels never overlap, and every PR, commit and release is in a tip', () => {
    const p = heavy();
    for (const width of [300, 420, 720]) {
      const svg = featureChartSvg(p, width);
      const { w } = viewBox(svg);
      assert.equal(w, width);

      const ds = diamonds(svg);
      assert.ok(ds.length >= 3 && ds.length < 30, `${ds.length} diamonds at ${width}`);
      for (let i = 1; i < ds.length; i++) assert.ok(ds[i]![0] - ds[i - 1]![0] >= 18 - 1e-6, `diamonds ${i - 1} and ${i} touch at ${width}`);
      const ticks = [...svg.matchAll(/class="fp-chart-tick"[^>]*? x="([\d.]+)"[^>]*? width="([\d.]+)"/g)].map((m) => [Number(m[1]), Number(m[2])] as const);
      for (let i = 1; i < ticks.length; i++) assert.ok(ticks[i]![0] - (ticks[i - 1]![0] + ticks[i - 1]![1]) >= 2, `ticks ${i - 1} and ${i} touch at ${width}`);

      const prLabels = labelBoxes(svg, 'fp-chart-pr-lbl');
      const relLabels = labelBoxes(svg, 'fp-chart-rel-lbl');
      const axis = labelBoxes(svg, 'fp-chart-axis-label');
      assert.ok(prLabels.length >= 1 && prLabels.length <= (width < 420 ? 3 : 5), `${prLabels.length} PR labels at ${width}`);
      assert.ok(relLabels.length >= 1 && relLabels.length <= (width < 420 ? 3 : 5), `${relLabels.length} release labels at ${width}`);
      noneOverlap([...prLabels, ...relLabels, ...axis]);
      // No label sits on a diamond it doesn't name, and every label is inside the chart.
      const diamondBoxes = ds.map(([x, y]) => ({ l: x - 8.5, r: x + 8.5, t: y - 8.5, b: y + 8.5, text: `◆${x}` }));
      for (const lab of prLabels) for (const d of diamondBoxes) assert.ok(!overlaps(lab, d), `${lab.text} covers ${d.text} at ${width}`);
      for (const lab of [...prLabels, ...relLabels, ...axis]) assert.ok(lab.l >= 0 && lab.r <= width, `${lab.text} spills out at ${width}`);

      const prTips = tipsOf(svg, 'fp-chart-di');
      const named = prTips.flatMap((t) => (t.rows ?? []).map((r) => r[0]).concat(t.h?.match(/^#\d+/) ?? []));
      assert.deepEqual(new Set(named.filter((n) => n.startsWith('#'))), new Set(p.events.filter((e) => e.type === 'pr').map((e) => `#${e.number}`)), `every PR at ${width}`);
      const listed = (tips: ChartTip[], noun: string) => tips.reduce((n, t) => n + (t.h?.match(new RegExp(`^(\\d+) ${noun}`)) ? Number(t.h.match(/^\d+/)![0]) : 1), 0);
      assert.equal(listed(tipsOf(svg, 'fp-chart-tick'), 'commits'), 80, `every commit at ${width}`);
      assert.equal(listed(tipsOf(svg, 'fp-chart-flag'), 'releases'), 6, `every release at ${width}`);
      const counted = tipsOf(svg, 'fp-chart-day').reduce((n, t) => n + Number(t.rows?.find((r) => /commit/.test(r[1]))?.[0] ?? 0), 0);
      assert.equal(counted, 80, `the days count every commit at ${width}`);
    }
  });

  test('a bunch tip lists its first rows and says how many more', () => {
    const p = heavy();
    const svg = featureChartSvg(p, 300);
    const big = tipsOf(svg, 'fp-chart-tick').find((t) => (t.rows?.length ?? 0) >= 8 && t.note);
    if (big) assert.match(big.note!, /^\+\d+ more$/);
    for (const t of [...tipsOf(svg, 'fp-chart-tick'), ...tipsOf(svg, 'fp-chart-di')]) assert.ok((t.rows?.length ?? 0) <= 10);
  });

  test('every class it draws has a rule in the stylesheet', async () => {
    const { readFileSync } = await import('node:fs');
    const css = readFileSync(new URL('../src/dashboard/static/dashboard.css', import.meta.url), 'utf8');
    const out = featureChartSvg(heavy(), 420) + featureLegendHtml(heavy()) + featureDaysHtml(light());
    const classes = new Set([...out.matchAll(/class="([^"]+)"/g)].flatMap((m) => m[1]!.split(/\s+/)));
    // muted is global; fp-day is a row the rules under it style.
    const missing = [...classes].filter((c) => c !== 'muted' && c !== 'fp-day' && !new RegExp(`\\.${c.replace(/[-]/g, '\\-')}(?![\\w-])`).test(css));
    assert.deepEqual(missing, []);
  });
});

describe('the legend', () => {
  test('names each kind of mark drawn, with its count', () => {
    assert.equal(
      featureLegendHtml(heavy()),
      '<div class="fp-strip-legend"><span><i class="fp-lg-pr"></i> 30 merged PRs</span><span><i class="fp-lg-commit"></i> 80 commits</span><span><i class="fp-lg-rel"></i> 6 releases</span></div>'
    );
    assert.equal(featureLegendHtml(light({ events: [] })), '');
    assert.match(featureLegendHtml(light()), /1 merged PR<.*2 commits<.*1 release</);
  });
});

describe('featureDaysHtml (fewer than five active days)', () => {
  test('a row per day, newest first, with its cost and what happened', () => {
    const out = featureDaysHtml({
      activeDays: 2,
      dailySeries: [{ date: iso(0), total: 0.4 }, { date: iso(2), total: 48.55 }],
      events: [
        { date: iso(2), type: 'commit', label: 'a' },
        { date: iso(2), type: 'pr', label: '#1 b' },
        { date: iso(2), type: 'release', label: 'v0.10.0' },
        { date: iso(2), type: 'release', label: 'v0.9.0' },
      ],
    });
    const rows = [...out.matchAll(/<span class="fp-day-date">([^<]+)<\/span>.*?<span class="fp-day-amt">([^<]+)<\/span><\/div><div class="fp-day-events">([^<]+)</g)].map((m) => [m[1], m[2], m[3]]);
    assert.deepEqual(rows, [['Sep 3', '$49', '1 commit · 1 PR · v0.9.0–v0.10.0'], ['Sep 1', '$0.40', 'no commits or PRs']]);
  });

  test('nothing yet: a sentence', () => {
    assert.match(featureDaysHtml({ dailySeries: [], events: [] }), /No activity in this window yet\./);
  });
});

describe('bunchRuns', () => {
  test('marks closer than the gap to the first of a run share it, and no two runs end up closer than the gap', () => {
    const xs = [0, 5, 15, 16, 30, 31, 32, 33, 60, 61, 100];
    const runs = bunchRuns(xs, (x) => x, 18);
    assert.deepEqual(runs.flat(), xs, 'every mark, in order');
    const mids = runs.map((r) => r.reduce((a, b) => a + b, 0) / r.length);
    for (let i = 1; i < mids.length; i++) assert.ok(mids[i]! - mids[i - 1]! >= 18, `runs ${i - 1} and ${i}: ${mids.join(', ')}`);
    assert.deepEqual(bunchRuns([], (x: number) => x, 18), []);
    assert.deepEqual(bunchRuns([3, 40, 80], (x) => x, 18), [[3], [40], [80]]);
  });
});
