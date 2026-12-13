import { getDb } from '../db/db.js';
import { DRIFT, meterAudit, type MeterAudit, type MeterWeek } from '../services/meter-audit.js';

// `tokentrail meter`: the meter audit. A table by default; --csv and
// --markdown make the evidence pack (for a support ticket, say); --json is
// for scripts.

export type MeterFormat = 'table' | 'csv' | 'markdown' | 'json';

const usd = (n: number): string =>
  `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function compact(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(0)}k`;
  return String(Math.round(n));
}

const day = (iso: string): string => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
const pct = (n: number | null): string => (n === null ? '—' : `${Math.round(n)}%`);
const mix = (parts: Array<{ share: number }>, name: (p: any) => string, top = 2): string =>
  parts.filter((p) => p.share >= 0.005).slice(0, top).map((p) => `${name(p)} ${Math.round(p.share * 100)}%`).join(' · ') || '—';

function weekLabel(w: MeterWeek): string {
  return `${day(w.resetsAt)}${w.closed ? '' : ' (so far)'}`;
}

export function renderTable(a: MeterAudit): string {
  const lines: string[] = [];
  if (a.weeks.length === 0) {
    return [
      'No weekly limit readings yet. The dashboard daemon records them every few minutes while',
      'Claude Code is logged in with a Claude subscription; the audit needs at least one week.',
    ].join('\n');
  }
  lines.push('Meter audit: what a point of the weekly limit bought (estimated, at API prices).');
  lines.push('');
  const head = ['Week to', 'Used', 'CC share', 'CC points', 'Est. cost', '$/point', 'Tokens/pt', '1h cache', 'Models'];
  const rows = a.weeks.map((w) => [
    weekLabel(w),
    pct(w.pct),
    pct(w.claudeCodeShare),
    w.points.toFixed(1) + (w.pointsBasis === 'whole_week' ? '*' : ''),
    usd(w.costUsd),
    w.usdPerPoint === null ? '—' : usd(w.usdPerPoint),
    w.tokensPerPoint === null ? '—' : compact(w.tokensPerPoint),
    w.cacheWrite1hShare === null ? '—' : `${Math.round(w.cacheWrite1hShare * 100)}%`,
    mix(w.models, (m) => m.model),
  ]);
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  const right = new Set([1, 2, 3, 4, 5, 6, 7]);
  const fmt = (r: string[]) =>
    '  ' + r.map((c, i) => (i === r.length - 1 ? c : right.has(i) ? c.padStart(widths[i]!) : c.padEnd(widths[i]!))).join('  ');
  lines.push(fmt(head));
  for (const r of rows) lines.push(fmt(r));

  if (a.weeks.some((w) => w.pointsBasis === 'whole_week')) {
    lines.push('');
    lines.push('  * Points of the whole week: Anthropic reported no product breakdown, so claude.ai use is');
    lines.push('    counted too and $/point reads low.');
  }

  const c = a.comparison;
  lines.push('');
  if (c) {
    const dir = c.change < 0 ? 'less' : 'more';
    lines.push(
      `The week to ${day(c.week.resetsAt)} bought ${usd(c.week.usdPerPoint!)} a point, ${Math.round(Math.abs(c.change) * 100)}% ${dir} than the median of the ${c.baselineWeeks} weeks before (${usd(c.baselineUsdPerPoint)}).`
    );
    if (c.drift) {
      lines.push(`That's past the ${Math.round(DRIFT.drop * 100)}% line. Check the model mix and cache columns before reading it as a`);
      lines.push("change in the meter: Anthropic doesn't publish how it weighs tokens.");
    }
  } else {
    lines.push(`A comparison needs ${DRIFT.minBaselineWeeks + 1} finished weeks with at least a few points used.`);
  }

  const latest = a.weeks[0]!;
  if (latest.entrypoints.length > 0) {
    lines.push('');
    lines.push(`Entry points, ${weekLabel(latest)}: ${mix(latest.entrypoints, (e) => e.entrypoint, 3)} of estimated cost`);
    lines.push('  (sdk-cli is `claude -p` and the Agent SDK; "not recorded" is use read before this version).');
  }

  const events = a.weeks.flatMap((w) => w.events.map((e) => ({ ...e, week: w })));
  if (events.length > 0) {
    lines.push('');
    lines.push('Known changes in these weeks:');
    for (const e of events) {
      const tag = e.source === 'reported' ? ' (reported)' : '';
      lines.push(`  ${day(e.date + 'T12:00:00Z')}  ${e.text}${tag}`);
    }
  }
  return lines.join('\n');
}

const CSV_HEAD = [
  'week_start', 'week_reset', 'closed', 'weekly_pct', 'claude_code_share_pct', 'points', 'points_basis',
  'estimated_cost_usd', 'usd_per_point', 'tokens_per_point', 'input_tokens', 'output_tokens', 'cache_read_tokens',
  'cache_write_tokens', 'cache_write_1h_tokens', 'model_mix', 'entrypoint_mix', 'known_changes',
];

function csvCell(v: string | number | boolean | null): string {
  if (v === null) return '';
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function renderCsv(a: MeterAudit): string {
  const rows = a.weeks.map((w) => [
    w.start, w.resetsAt, w.closed, w.pct, w.claudeCodeShare, +w.points.toFixed(2), w.pointsBasis,
    +w.costUsd.toFixed(4), w.usdPerPoint === null ? null : +w.usdPerPoint.toFixed(4),
    w.tokensPerPoint === null ? null : Math.round(w.tokensPerPoint),
    w.tokens.input, w.tokens.output, w.tokens.cacheRead, w.tokens.cacheWrite, w.tokens.cacheWrite1h,
    w.models.map((m) => `${m.model} ${(m.share * 100).toFixed(1)}%`).join('; '),
    w.entrypoints.map((e) => `${e.entrypoint} ${(e.share * 100).toFixed(1)}%`).join('; '),
    w.events.map((e) => `${e.date} ${e.text}`).join('; '),
  ]);
  return ['# Tokentrail meter audit. Costs are estimated at API list prices. ' +
    'cache_write_tokens counts every cache write; cache_write_1h_tokens is the part of it at the 1-hour rate, not more on top.',
  CSV_HEAD.join(','),
    ...rows.map((r) => r.map(csvCell).join(','))].join('\n');
}

export function renderMarkdown(a: MeterAudit, generatedAt = new Date()): string {
  const out: string[] = [];
  out.push('# Claude weekly limit: meter audit');
  out.push('');
  out.push(`Generated ${generatedAt.toISOString().slice(0, 10)} by Tokentrail from local Claude Code transcripts and the`);
  out.push("subscription's own usage readings. Costs are **estimated** at Anthropic's API list prices on the day of each");
  out.push('call; they are not a bill.');
  out.push('');
  out.push('## Method');
  out.push('');
  out.push('- **Used**: the highest weekly-limit reading in the window, from the usage endpoint Claude Code uses.');
  out.push("- **Claude Code points**: Used × Claude Code's share of the week, as Anthropic's product breakdown reports it.");
  out.push('  Weeks marked "whole week" had no breakdown, so their points include claude.ai use.');
  out.push('- **Est. cost**: every Claude Code API call in the window from this machine\'s transcripts, at list prices.');
  out.push("- **$/point** and **tokens/point** divide those by Claude Code's points. Other machines' use isn't included.");
  out.push('');
  out.push('## Weeks');
  out.push('');
  out.push('| Week to | Used | Claude Code share | Points | Est. cost | $/point | Tokens/point | 1h cache writes | Models |');
  out.push('|---|---:|---:|---:|---:|---:|---:|---:|---|');
  for (const w of a.weeks) {
    out.push(`| ${weekLabel(w)} | ${pct(w.pct)} | ${pct(w.claudeCodeShare)} | ${w.points.toFixed(1)}${w.pointsBasis === 'whole_week' ? ' (whole week)' : ''} | ${usd(w.costUsd)} | ${w.usdPerPoint === null ? '—' : usd(w.usdPerPoint)} | ${w.tokensPerPoint === null ? '—' : compact(w.tokensPerPoint)} | ${w.cacheWrite1hShare === null ? '—' : `${Math.round(w.cacheWrite1hShare * 100)}%`} | ${mix(w.models, (m) => m.model, 3)} |`);
  }
  const c = a.comparison;
  if (c) {
    out.push('');
    out.push('## Finding');
    out.push('');
    out.push(`The week to ${day(c.week.resetsAt)} bought ${usd(c.week.usdPerPoint!)} of Claude Code use per point of the weekly limit,`);
    out.push(`${Math.round(Math.abs(c.change) * 100)}% ${c.change < 0 ? 'less' : 'more'} than the median of the ${c.baselineWeeks} weeks before (${usd(c.baselineUsdPerPoint)}).`);
    out.push("This is a correlation from local data: Anthropic doesn't publish how it weighs tokens against the limit,");
    out.push('and changes in model mix or caching can account for part of it.');
  }
  const events = a.weeks.flatMap((w) => w.events);
  if (events.length > 0) {
    out.push('');
    out.push('## Known changes in this period');
    out.push('');
    for (const e of events) out.push(`- ${e.date}: ${e.text}${e.source === 'reported' ? ' (secondhand report)' : ''}`);
  }
  return out.join('\n');
}

export function runMeter(opts: { weeks?: number; format?: MeterFormat } = {}): void {
  const audit = meterAudit(getDb(), { weeks: Math.max(1, opts.weeks ?? 12) });
  switch (opts.format ?? 'table') {
    case 'csv': console.log(renderCsv(audit)); break;
    case 'markdown': console.log(renderMarkdown(audit)); break;
    case 'json': console.log(JSON.stringify({ schema: 'tokentrail.meter.v1', estimated: true, ...audit }, null, 2)); break;
    default: console.log(renderTable(audit));
  }
}
