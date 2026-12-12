import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseCross, parseTip, type ChartTip } from '../src/dashboard/ui/chart-tip.js';
import type { CalendarDay, CalendarVM, MonthTrailVM } from '../src/dashboard/data/spend.js';
import type { PrStripVM, StripPr, StripRow } from '../src/dashboard/data/spend-prs.js';
import type { CostPerPr } from '../src/dashboard/data/pr-receipts.js';
import type { BuiltProject } from '../src/dashboard/data/what-it-built.js';
import { renderCalendar, renderMonthTrail, renderPrStrip } from '../src/dashboard/render/spend.js';
import { barSpans, projectBars } from '../src/dashboard/render/spend-breakdown.js';
import { monthTrailSvg } from '../src/dashboard/ui/month-trail-svg.js';
import { DOT_PITCH_PX, DOT_PX, LANES, STRIP_WIDTHS, axisShown, labelAnchor, labelSpan, placeRow, textPx, trackX, type StripFit } from '../src/dashboard/ui/pr-strip-layout.js';

// Spend's charts answer a pointer, a finger and the keyboard: every mark
// carries its tip (data-tip), the month's trail its crosshair (data-cross),
// and a heavy month's PRs bunch into bars rather than pile up.

/** An attribute value as the browser hands it back. */
const unescape = (s: string) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
/** Every opening tag carrying a data-tip, with its tip. */
const marks = (html: string) =>
  [...html.matchAll(/<(\w+)([^>]*?) data-tip="([^"]*)"([^>]*)>/g)].map((m) => ({ tag: m[1]!, attrs: `${m[2]} ${m[4]}`, tip: parseTip(unescape(m[3]!))! }));
const overlaps = (a: { l: number; r: number }, b: { l: number; r: number }) => a.l < b.r && b.l < a.r;

// ── The calendar ──────────────────────────────────────────────────────────────

/** December 2026 (the 1st a Tuesday), today the 11th: spend and merges by day. */
function december(usd: (d: number) => number, merged: (d: number) => number = () => 0, today = 11): CalendarVM {
  const days: Array<CalendarDay | null> = [null];
  for (let d = 1; d <= 31; d++) {
    const date = `2026-12-${String(d).padStart(2, '0')}`;
    const v = d > today ? null : usd(d);
    days.push({ date, day: d, usd: v, level: v === null || v === 0 ? 0 : Math.min(5, Math.ceil(v / 60)), merged: d > today ? 0 : merged(d), today: d === today });
  }
  while (days.length % 7) days.push(null);
  const weeks = [];
  for (let i = 0; i < days.length; i += 7) {
    const w = days.slice(i, i + 7);
    weeks.push({ days: w, started: w.some((d) => d && d.usd !== null), usd: w.reduce((s, d) => s + (d?.usd ?? 0), 0), merged: w.reduce((s, d) => s + (d?.merged ?? 0), 0), soFar: null });
  }
  return { month: '2026-12', prev: '2026-11', next: null, current: true, step: 60, totalUsd: 0, merged: 0, weeks };
}

describe('the calendar as a chart', () => {
  const cal = december((d) => (d === 4 ? 0 : d === 6 ? 1251.4 : d * 3.5), (d) => (d === 2 ? 1 : d === 6 ? 4 : 0));
  const render = (o: Partial<Parameters<typeof renderCalendar>[1]> = {}) =>
    renderCalendar(cal, { window: { kind: 'days', days: 30 }, scope: 'all', thisYear: '2026', ...o }).value;

  test('the table is the chart, one tab stop', () => {
    assert.match(render(), /<table class="cal" role="table" data-chart>/);
  });

  test('each day so far says its date, its spend and its merges, and opens that day', () => {
    const out = render();
    const tips = marks(out);
    assert.equal(tips.length, 11, 'the 1st to today; days to come and other months say nothing');
    assert.ok(tips.every((m) => m.tag === 'td'));
    const byDay = (n: number) => tips[n - 1]!.tip;
    assert.deepEqual(byDay(2), {
      h: 'Wednesday 2 December',
      rows: [['$7', 'spent'], ['1', 'PR merged']],
      href: '/spend?from=2026-12-02&to=2026-12-02',
      go: 'Open the day',
    });
    assert.deepEqual(byDay(6).rows, [['$1,251', 'spent'], ['4', 'PRs merged']]);
    assert.deepEqual(byDay(4).rows, [['$0', 'spent']], 'a quiet day says so');
    assert.equal(byDay(11).h, 'Friday 11 December, today');
    assert.deepEqual(byDay(11).rows, [['$39', 'so far today']]);
    assert.ok(tips.every((m) => m.attrs.includes(`data-href="${m.tip.href!.replace(/&/g, '&amp;')}"`)), 'a pointer cursor where a click opens');
  });

  test("a day's link keeps the source and the breakdown's tab", () => {
    const [first] = marks(render({ scope: 'claude', by: 'models' }));
    assert.equal(first!.tip.href, '/spend?from=2026-12-01&to=2026-12-01&source=claude&by=models');
  });

  test('another year names its year', () => {
    const [first] = marks(render({ thisYear: '2027' }));
    assert.equal(first!.tip.h, 'Tuesday 1 December 2026');
  });

  test('a heavy month: five figures, merges every day, every day still says it all', () => {
    const heavy = december((d) => 9000 + d * 137.25, (d) => 10 + d);
    const out = renderCalendar(heavy, { window: { kind: 'month' }, scope: 'all', thisYear: '2026' }).value;
    const tips = marks(out);
    assert.equal(tips.length, 11);
    assert.deepEqual(tips[10]!.tip.rows, [['$10,510', 'so far today'], ['21', 'PRs merged']]);
    // In the cell, from $10k: whole thousands at every width (the full figure
    // overflows), the exact figure kept for a screen reader.
    assert.match(out, /<b class="cal-big"><span class="cal-full">\$10,510<\/span><span class="cal-short" aria-hidden="true">\$11k<\/span><\/b>/);
    assert.match(out, /<b><span class="cal-full">\$9,961<\/span><span class="cal-short" aria-hidden="true">\$10k<\/span><\/b>/, 'under $10k: the full figure where it fits');
  });
});

// ── The month's trail ─────────────────────────────────────────────────────────

const FORECAST = { usd: 905, lowUsd: 748, highUsd: 1104, historyDays: 56 };
const TRAIL: MonthTrailVM = {
  month: '2026-12',
  days: 31,
  line: [[0, 0], [1, 25], [2, 38], [3, 60], [4, 60], [5, 82], [6, 333], [7, 351], [8, 395], [9, 424], [10, 476], [11, 507]],
  totalUsd: 507,
  today: 11,
  forecast: FORECAST,
  budgetUsd: 600,
};

function crossOf(svg: string) {
  const m = /<svg [^>]*data-cross="([^"]*)"/.exec(svg);
  assert.ok(m, 'the svg carries a crosshair');
  return parseCross(unescape(m[1]!))!;
}

describe("the month's trail as a chart", () => {
  test('a crosshair point for each day so far, then the forecast to the month’s end', () => {
    const svg = monthTrailSvg(TRAIL, { label: 'x', monthName: 'December' });
    const c = crossOf(svg);
    assert.equal(c.pts.length, 31, 'the 1st to the 11th, then the 12th to the 31st');
    const xs = c.pts.map((p) => p[0]);
    assert.ok(xs.every((x, i) => i === 0 || x > xs[i - 1]!), 'left to right');
    const tip = (i: number): ChartTip => c.pts[i]![2];
    assert.deepEqual(tip(5), { h: '6 December', rows: [['$333', 'by the end of the day'], ['$251', 'that day']] });
    assert.deepEqual(tip(3).rows, [['$60', 'by the end of the day'], ['$0', 'that day']]);
    assert.deepEqual(tip(10), { h: '11 December, today', rows: [['$507', 'so far'], ['$31', 'today']] });
    assert.equal(tip(11).h, '12 December, forecast');
    assert.equal(tip(11).rows?.[0]?.[1], 'by then');
    assert.deepEqual(tip(30), { h: '31 December, the month’s end', rows: [['≈ $910', 'forecast'], ['$750–1,100', 'likely']] });
  });

  test('the points sit on what is drawn: today on the dot, the last on the forecast line’s end', () => {
    const svg = monthTrailSvg(TRAIL, { label: 'x', monthName: 'December' });
    const c = crossOf(svg);
    const dot = /class="dt-dot" cx="([\d.]+)" cy="([\d.]+)"/.exec(svg)!;
    assert.deepEqual(c.pts[10]!.slice(0, 2), [Number(dot[1]), Number(dot[2])]);
    const proj = /class="dt-proj" x1="[\d.]+" y1="[\d.]+" x2="([\d.]+)" y2="([\d.]+)"/.exec(svg)!;
    assert.deepEqual(c.pts[30]!.slice(0, 2), [Number(proj[1]), Number(proj[2])]);
    assert.ok(c.y0 < c.y1);
  });

  test('a past month: a point for each of its days, and no forecast', () => {
    const past: MonthTrailVM = { ...TRAIL, month: '2026-11', days: 30, today: null, forecast: null, line: [[0, 0], ...Array.from({ length: 30 }, (_, i) => [i + 1, (i + 1) * 5] as [number, number])], totalUsd: 150 };
    const c = crossOf(monthTrailSvg(past, { label: 'x', monthName: 'November' }));
    assert.equal(c.pts.length, 30);
    assert.deepEqual(c.pts[29]![2], { h: '30 November', rows: [['$150', 'by the end of the day'], ['$5', 'that day']] });
  });

  test('no browser title tooltips, no hover columns', () => {
    const svg = monthTrailSvg(TRAIL, { label: 'x', monthName: 'December' });
    assert.doesNotMatch(svg, /<title>|mt-hit/);
  });

  test('the card wraps it as one chart', () => {
    const card = renderMonthTrail(TRAIL, { thisYear: '2026', budgetNote: null }).value;
    assert.match(card, /<div class="month-trail" data-chart role="group" aria-label="December’s trail"><svg /);
  });
});

// ── What each PR cost ─────────────────────────────────────────────────────────

function cost(over: Partial<CostPerPr> = {}): CostPerPr {
  return { medianUsd: 34, prsCounted: 5, prsSettling: 3, prsReverted: 1, prsReverts: 0, survivalDays: 14, method: 'session-joined', methodText: '', priceBasis: 'list', priceBasisText: '', coverage: { countedUsd: 0, scopeUsd: 0, share: null }, ...over } as CostPerPr;
}

const PROJECTS = ['atlas', 'lanterns', 'field-notes', 'quarry', 'beacon', 'tally'];
function pr(n: number, usd: number | null, row: StripRow = 'counted', k = 0): StripPr {
  const name = PROJECTS[k % PROJECTS.length]!;
  return {
    repo: `fernwood/${name}`,
    number: n,
    title: n % 3 ? `Make the trail map <faster>, part ${n}` : null,
    mergedOn: '2026-11-20',
    usd,
    row,
    standing:
      row === 'counted' ? { outcome: 'survived', mergedOn: '2026-11-20', daysIn: 21, revertedBy: null }
      : row === 'settling' ? { outcome: 'settling', mergedOn: '2026-12-08', daysIn: 3, revertedBy: null }
      : { outcome: 'reverted', mergedOn: '2026-11-25', daysIn: 16, revertedBy: 'abc' },
    project: { key: `fernwood/${name}`, name, slot: k % PROJECTS.length < 5 ? (k % PROJECTS.length) + 1 : null },
  };
}

/** A month of `n` PRs, costs spread over two and a half decades and bunched near the middle, dearest first as the strip has them. */
function heavyPrs(n: number): StripPr[] {
  let seed = 7;
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const out: StripPr[] = [];
  for (let i = 0; i < n; i++) {
    const z = (rand() + rand() + rand() - 1.5) * 1.6;
    const usd = Math.round(10 ** (1.5 + z) * 100) / 100;
    const row: StripRow = i % 9 === 0 ? 'settling' : i % 23 === 0 ? 'left-out' : 'counted';
    out.push(pr(1000 + i, usd, row, i));
  }
  return out.sort((a, b) => b.usd! - a.usd!);
}

function strip(prs: StripPr[], over: Partial<PrStripVM> = {}): PrStripVM {
  return { from: '2026-11-12', to: '2026-12-11', anyPrs: true, prs, cost: cost(), ...over };
}

/** The strip as each fit draws it: its rows' marks and labels, and its axis. */
function fits(out: string) {
  const at = (f: StripFit) => out.indexOf(`data-fit="${f}"`);
  const blocks: Record<StripFit, string> = { wide: out.slice(at('wide'), at('narrow')), narrow: out.slice(at('narrow'), out.indexOf('Each figure is')) };
  const parse = (block: string) => {
    const vars = (style: string) =>
      Object.fromEntries([...style.matchAll(/--(\w+):(-?[\d.]+)/g)].map((m) => [m[1]!, Number(m[2])])) as { p?: number; dy?: number; w?: number; h?: number };
    const rows = block.split('data-row="').slice(1).map((r) => ({
      row: r.slice(0, r.indexOf('"')),
      dots: [...r.matchAll(/<i class="prs-dot" data-tip="([^"]*)"[^>]*? style="([^"]*)"/g)].map((m) => ({ tip: parseTip(unescape(m[1]!))!, ...vars(m[2]!) })),
      bars: [...r.matchAll(/<i class="prs-bar" data-tip="([^"]*)"[^>]*? style="([^"]*)"/g)].map((m) => ({ tip: parseTip(unescape(m[1]!))!, ...vars(m[2]!) })),
      labels: [...r.matchAll(/<span class="prs-lbl" data-anchor="(\w+)" data-band="(\w+)" style="--p:([\d.]+)">([^<]*)</g)].map((m) => ({ anchor: m[1] as 'mid' | 'start' | 'end', band: m[2]!, p: Number(m[3]), text: unescape(m[4]!) })),
    }));
    const axis = block.slice(block.indexOf('prs-axis'));
    const ticks = [...axis.matchAll(/<span style="--p:([\d.]+)">([^<]*)</g)].map((m) => ({ p: Number(m[1]), text: unescape(m[2]!) }));
    return { block, rows, ticks };
  };
  return { wide: parse(blocks.wide), narrow: parse(blocks.narrow) };
}

/** How many PRs a mark stands for: one for a dot, the count its heading gives for a bar of several. */
const standsFor = (t: ChartTip) => Number(/^(\d+) PRs/.exec(t.h ?? '')?.[1] ?? 1);

/** The closest two dots come, centre to centre in px, on a track W wide: lanes are nearer than a dot is wide, so across lanes too. */
function closestDots(dots: ReadonlyArray<{ p?: number; dy?: number }>, W: number): number {
  let least = Infinity;
  dots.forEach((a, i) => dots.slice(i + 1).forEach((b) => {
    least = Math.min(least, Math.hypot(trackX(a.p!, W) - trackX(b.p!, W), a.dy! - b.dy!));
  }));
  return least;
}

describe('placing a row of PRs', () => {
  test('no dot touches another, in its lane or the next, at the narrowest the layout is drawn', () => {
    for (const fit of ['wide', 'narrow'] as const) {
      const W = STRIP_WIDTHS[fit];
      // Three at one cost: the middle lane and the two outer ones. Then one
      // just past them, which at the narrow width fits only a lane between.
      const ps = [0.1, 0.1, 0.1, 0.16, 0.3, 0.31, 0.9, 0.95, 1];
      const r = placeRow(ps, W);
      assert.equal(r.kind, 'dots', fit);
      if (r.kind !== 'dots') continue;
      assert.deepEqual(r.dots.map((d) => d.i).sort((a, b) => a - b), ps.map((_, i) => i), 'every PR placed once');
      assert.ok(new Set(r.dots.map((d) => d.dy)).size >= 3, `${fit}: a pile-up steps out onto the lanes`);
      assert.ok(closestDots(r.dots, W) >= DOT_PITCH_PX - 1e-9, `${fit}: dots ${closestDots(r.dots, W).toFixed(1)}px apart`);
    }
  });

  test('more PRs at one cost than the lanes hold: the row counts them in bars instead', () => {
    const r = placeRow([0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.1], STRIP_WIDTHS.narrow);
    assert.equal(r.kind, 'bars');
    if (r.kind !== 'bars') return;
    assert.deepEqual(r.bins.map((b) => b.members.length).sort(), [1, 6]);
    for (let i = 1; i < r.bins.length; i++) assert.ok(r.bins[i]!.p >= r.bins[i - 1]!.p + r.bins[i - 1]!.w - 1e-9, 'bars never overlap');
    assert.ok(r.bins.every((b) => b.w * (STRIP_WIDTHS.narrow - DOT_PX) >= 10), 'each bar is wide enough to point at');
  });

  test('a label goes where it fits inside the track, or nowhere', () => {
    const W = STRIP_WIDTHS.narrow;
    assert.equal(labelAnchor(0.5, 60, W), 'mid');
    assert.equal(labelAnchor(0, 60, W), 'start');
    assert.equal(labelAnchor(1, 60, W), 'end');
    assert.equal(labelAnchor(0.5, W + 1, W), null);
    for (const p of [0, 0.2, 0.5, 0.8, 1]) {
      const a = labelAnchor(p, 120, W)!;
      const s = labelSpan(p, 120, a, W);
      assert.ok(s.l >= 0 && s.r <= W, `${p}: ${JSON.stringify(s)}`);
    }
  });

  test('axis labels that would touch are left out, never the ends', () => {
    const ps = [0, 0.1, 0.15, 0.2, 0.5, 0.95, 1];
    const ws = ps.map(() => textPx('$1,000'));
    const shown = axisShown(ps, ws, STRIP_WIDTHS.narrow);
    assert.equal(shown[0], true);
    assert.equal(shown[ps.length - 1], true);
    const spans = ps.map((p, i) => ({ l: trackX(p, STRIP_WIDTHS.narrow) - ws[i]! / 2, r: trackX(p, STRIP_WIDTHS.narrow) + ws[i]! / 2 })).filter((_, i) => shown[i]);
    for (let i = 1; i < spans.length; i++) assert.ok(!overlaps(spans[i - 1]!, spans[i]!));
    assert.ok(shown.filter(Boolean).length >= 3);
  });
});

describe('the PR strip as a chart', () => {
  const light = [pr(209, 152, 'counted', 0), pr(31, 12, 'counted', 1), pr(207, 40, 'counted', 0), pr(212, 71, 'settling', 0), pr(206, 61, 'left-out', 0), pr(32, null, 'counted', 2)];

  test('a real chart, drawn for wide and narrow tracks, its table kept', () => {
    const out = renderPrStrip(strip(light, { cost: cost({ medianUsd: 40, prsCounted: 3 }) }), { scope: 'all' })!.value;
    assert.doesNotMatch(out, /aria-hidden="true"><div class="prs-row"|class="prs-strip" aria-hidden/);
    assert.equal(out.match(/<div class="prs-strip" data-chart role="group" aria-label="What each PR cost: 5 PRs from \$12 to \$152, on a log scale">/g)?.length, 2);
    assert.match(out, /<div class="prs-fit" data-fit="wide">[\s\S]*<div class="prs-fit" data-fit="narrow">/);
    assert.match(out, /<details class="trail-table"><summary>Show as a table<\/summary>/);
    assert.doesNotMatch(out, / title="/, 'no browser title tooltips');
    assert.doesNotMatch(out, /<a class="prs-dot"/, 'a dot is a mark, not a link: its tip opens the PR');
  });

  test('each dot says its PR, its cost and its standing, and opens its page', () => {
    const out = renderPrStrip(strip(light, { cost: cost({ medianUsd: 40, prsCounted: 3 }) }), { scope: 'all' })!.value;
    for (const fit of Object.values(fits(out))) {
      const dots = fit.rows.flatMap((r) => r.dots);
      assert.equal(dots.length, 5, 'every PR with a figure; the unknown one has no dot');
      const top = dots.find((d) => d.tip.h?.startsWith('atlas #209'))!;
      assert.deepEqual(top.tip, {
        h: 'atlas #209 · Make the trail map <faster>, part 209',
        rows: [['$152', 'to make, estimated'], ['20 Nov', 'merged']],
        note: 'Counted in the cost per PR',
        href: '/pr/fernwood/atlas/209',
        go: 'Open the PR',
      });
      const settling = fit.rows.find((r) => r.row === 'settling')!.dots[0]!;
      assert.equal(settling.tip.note, 'Settling, merged 3 days ago; counts after 14 days');
      assert.equal(fit.rows.flatMap((r) => r.bars).length, 0, 'a light month is all dots');
    }
  });

  test('labels: the dearest PR and the median, inside the track and never on each other', () => {
    const out = renderPrStrip(strip(light, { cost: cost({ medianUsd: 40, prsCounted: 3 }) }), { scope: 'all' })!.value;
    for (const [fit, f] of Object.entries(fits(out)) as Array<[StripFit, ReturnType<typeof fits>['wide']]>) {
      const counted = f.rows.find((r) => r.row === 'counted')!;
      assert.deepEqual(counted.labels.map((l) => l.text).sort(), ['atlas #209 · $152', 'median'], fit);
      const W = STRIP_WIDTHS[fit];
      const spans = counted.labels.map((l) => ({ ...labelSpan(l.p, textPx(l.text), l.anchor, W), band: l.band }));
      for (const s of spans) assert.ok(s.l >= 0 && s.r <= W, `${fit}: ${JSON.stringify(s)}`);
      assert.ok(spans[0]!.band !== spans[1]!.band || !overlaps(spans[0]!, spans[1]!), `${fit}: labels overlap`);
    }
  });

  test('a heavy month: no dot on another, every PR in one mark, bars where they crowd', () => {
    const prs = heavyPrs(240);
    const counted = prs.filter((p) => p.row === 'counted').length;
    const out = renderPrStrip(strip(prs, { cost: cost({ medianUsd: 31, prsCounted: counted }) }), { scope: 'all' })!.value;
    for (const [fit, f] of Object.entries(fits(out)) as Array<[StripFit, ReturnType<typeof fits>['wide']]>) {
      const W = STRIP_WIDTHS[fit];
      let total = 0;
      for (const r of f.rows) {
        // Dots: none closer than a dot and its ring to another, in any lane.
        // Positions are written to four places: within a tenth of a pixel.
        assert.ok(closestDots(r.dots, W) >= DOT_PITCH_PX - 0.1, `${fit} ${r.row}: dots ${closestDots(r.dots, W).toFixed(1)}px apart`);
        // Bars: side by side, never over each other, as tall as their count.
        const bars = [...r.bars].sort((a, b) => a.p! - b.p!);
        for (let i = 1; i < bars.length; i++) assert.ok(bars[i]!.p! >= bars[i - 1]!.p! + bars[i - 1]!.w! - 3e-4, `${fit} ${r.row}: bars overlap`);
        for (const b of bars) assert.ok(b.h! >= 2 && b.h! <= 56, `${fit}: bar height ${b.h}`);
        total += r.dots.length + r.bars.reduce((s, b) => s + standsFor(b.tip), 0);
        for (const b of r.bars.filter((x) => standsFor(x.tip) > 1)) {
          assert.match(b.tip.h!, /^\d+ PRs, (\$[\d,.]+–\$[\d,.]+|all \$[\d,.]+)$/);
          assert.ok(b.tip.rows!.length <= 8 && b.tip.rows!.every(([v, l]) => /^\$/.test(v) && /#\d+/.test(l)), JSON.stringify(b.tip));
          // One line a PR: the project as its legend swatch, a label short
          // enough not to wrap, cut only between words.
          for (const [, l, sw] of b.tip.rows!) {
            assert.match(sw ?? '', /^var\(--series-(\d|other)\)$/, `${fit}: swatch ${sw}`);
            assert.ok(l.length <= 30, `${fit}: "${l}" wraps`);
            const p = prs.find((x) => l.startsWith(`#${x.number} `) || l === `#${x.number}`)!;
            const full = `#${p.number}${p.title ? ` ${p.title}` : ''}`;
            const kept = l.replace(/…$/, '');
            assert.ok(full.startsWith(kept) && (kept === full || /[\s,]/.test(full[kept.length]!)), `${fit}: "${l}" ends in half a word of "${full}"`);
          }
          assert.equal(b.tip.href, undefined, 'a bar of several has no one page to open');
        }
        // Labels sit inside the track and apart.
        const spans = r.labels.map((l) => ({ ...labelSpan(l.p, textPx(l.text), l.anchor, W), band: l.band }));
        for (const s of spans) assert.ok(s.l >= 0 && s.r <= W);
        for (let i = 0; i < spans.length; i++) for (let j = i + 1; j < spans.length; j++) {
          assert.ok(spans[i]!.band !== spans[j]!.band || !overlaps(spans[i]!, spans[j]!), `${fit} ${r.row}: labels overlap`);
        }
      }
      assert.equal(total, 240, `${fit}: every PR stands in exactly one mark`);
      assert.ok(f.rows.find((r) => r.row === 'counted')!.bars.length > 0, `${fit}: the counted row crowds into bars`);
      // The axis's labels never touch.
      const ticks = f.ticks.map((t) => ({ l: trackX(t.p, W) - textPx(t.text) / 2, r: trackX(t.p, W) + textPx(t.text) / 2 }));
      for (let i = 1; i < ticks.length; i++) assert.ok(!overlaps(ticks[i - 1]!, ticks[i]!), `${fit}: axis labels touch`);
      assert.match(f.block, /a bar counts the PRs at about that cost/);
    }
  });

  test("a bar's tip lists its dearest eight, then says how many more", () => {
    for (const n of [8, 9]) {
      // n PRs at one cost crowd into one bar; a cheap one keeps the scale open.
      const prs = [...Array.from({ length: n }, (_, i) => pr(100 + i, 40 + i / 100, 'counted', i)), pr(99, 2)];
      const out = renderPrStrip(strip(prs, { cost: cost({ medianUsd: 40, prsCounted: n + 1 }) }), { scope: 'all' })!.value;
      const bar = fits(out).narrow.rows.find((r) => r.row === 'counted')!.bars.find((b) => standsFor(b.tip) === n)!;
      assert.ok(bar, `${n}: one bar holds them`);
      assert.equal(bar.tip.h, `${n} PRs, all $40`);
      assert.equal(bar.tip.rows!.length, 8, `${n}: the dearest eight`);
      assert.equal(bar.tip.note, n > 8 ? `+${n - 8} more in the table below` : undefined, `${n}: ${JSON.stringify(bar.tip)}`);
    }
  });

  test('the legend names only the projects drawn as dots', () => {
    const prs = heavyPrs(240);
    const out = renderPrStrip(strip(prs), { scope: 'all' })!.value;
    for (const f of Object.values(fits(out))) {
      const dotted = new Set(f.rows.flatMap((r) => r.dots.map((d) => d.tip.h!.split(' #')[0]!)));
      const legend = [...f.block.matchAll(/<li><span class="sw"[^>]*><\/span>([^<]+)<\/li>/g)].map((m) => m[1]!);
      assert.deepEqual(new Set(legend), dotted);
    }
  });

  test('every class it draws has a rule', () => {
    const css = readFileSync(new URL('../src/dashboard/static/dashboard.css', import.meta.url), 'utf8');
    const drawn = [renderPrStrip(strip(heavyPrs(240)), { scope: 'all' })!.value, renderPrStrip(strip(light), { scope: 'all' })!.value].join('');
    const classes = new Set([...drawn.matchAll(/class="([^"]+)"/g)].flatMap((m) => m[1]!.split(/\s+/)));
    const missing = [...classes].filter((c) => !new RegExp(`\\.${c.replace(/[-]/g, '\\-')}(?![\\w-])`).test(css));
    assert.deepEqual(missing, []);
    for (const c of ['prs-dot', 'prs-bar', 'prs-lbl', 'prs-fit', 'has-top', 'has-bot']) assert.ok(classes.has(c), `${c} not drawn, so not checked`);
  });
});

// ── Where it went: projects ───────────────────────────────────────────────────

describe('the small multiples as charts', () => {
  const p: BuiltProject = { key: 'repo:fernwood/atlas', name: 'atlas', usd: 75, sessions: 1, features: 1, byOutcome: { shipped: 0, 'in-flight': 75, exploring: 0, main: 0 }, byDay: { '2026-11-20': 25, '2026-12-01': 50 } };
  const days = (from: string, to: string) => {
    const out: string[] = [];
    for (let d = new Date(`${from}T12:00:00Z`); d.toISOString().slice(0, 10) <= to; d.setUTCDate(d.getUTCDate() + 1)) out.push(d.toISOString().slice(0, 10));
    return out;
  };

  test('each row is a chart; each bar says its day, the project and its spend', () => {
    const svg = projectBars(p, barSpans({ days: days('2026-11-12', '2026-12-11'), today: '2026-12-11' }), 50, 'var(--series-1)').value;
    // The chart is a box around the svg, as for the month's trail: a focused
    // svg is ringed by the browser even after a tap, a box only for the keyboard.
    assert.match(svg, /^<div class="mp-chart" data-chart role="group" aria-label="atlas, each day"><svg class="mp-svg" [^>]*role="img" aria-label="atlas by day: /);
    assert.doesNotMatch(svg, /<svg[^>]* data-chart/);
    const tips = marks(svg).map((m) => m.tip);
    assert.deepEqual(tips, [
      { h: '20 Nov', rows: [['$25', 'atlas', 'var(--series-1)']] },
      { h: '1 Dec', rows: [['$50', 'atlas', 'var(--series-1)']] },
    ]);
    assert.doesNotMatch(svg, /<title>/);
  });

  test('weekly bars name their week; days to come say nothing', () => {
    const year = projectBars(p, barSpans({ days: days('2025-12-12', '2026-12-11'), today: '2026-12-11' }), 50, 'var(--series-other)').value;
    assert.deepEqual(marks(year).map((m) => m.tip.h), ['14 Nov – 20 Nov', '28 Nov – 4 Dec']);
    assert.equal(marks(year)[0]!.tip.rows![0]![2], 'var(--series-other)');
    const month = projectBars(p, barSpans({ days: days('2026-12-01', '2026-12-31'), today: '2026-12-11' }), 50, 'var(--series-1)').value;
    assert.equal(marks(month).length, 1, 'the 1st; the dashes to come carry no tip');
  });
});
