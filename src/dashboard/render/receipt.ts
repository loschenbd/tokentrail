import type { CostParts } from '../../lib/cost.js';
import { TRANSCRIPT_GONE_REASON, type TranscriptLine } from '../../services/transcripts.js';
import type {
  PrReceiptVM,
  ReceiptCall,
  ReceiptFilter,
  ScopeReceiptVM,
  ScopeSession,
  SessionReceiptVM,
} from '../data/receipt.js';
import { tildify } from '../data/feature-provenance.js';
import { isGithubSlug } from '../data/shipped-state.js';
import { inferred, notRecorded } from './honest.js';
import { escapeHtml } from './shell.js';
import { PER_PR_METHOD_TEXT, PRICE_BASIS_TEXT, type PrStanding } from '../../lib/attribution.js';

// Receipts: the calls behind a cost. Same voice as the rest of the
// dashboard; every figure is estimated, and says so in the header.

export function usd(n: number): string {
  if (n === 0) return '$0';
  // Never round a cost down to a zero it isn't.
  if (n < 0.0001) return '<$0.0001';
  if (n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function tokens(n: number): string {
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k`;
  return String(n);
}

function when(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}

function day(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
}

/** Query string for a receipt filter, leading "?" included (or ""). */
export function receiptQuery(f: ReceiptFilter, extra: Record<string, string | number> = {}): string {
  const q = new URLSearchParams();
  if (f.featureKey) q.set('feature', f.featureKey);
  if (f.projectKey) q.set('project', f.projectKey);
  if (f.pr) q.set('pr', `${f.pr.repo}#${f.pr.number}`);
  if (f.days) q.set('days', String(f.days));
  for (const [k, v] of Object.entries(extra)) q.set(k, String(v));
  const s = q.toString();
  return s ? `?${s}` : '';
}

/** A cost that opens its receipt. Inside another link (a row that is itself
 *  a link) pass `nested`: it renders a span that dashboard.js routes, since
 *  links can't nest. */
export function receiptLink(href: string, html: string, opts: { nested?: boolean; cls?: string } = {}): string {
  const cls = `receipt-link${opts.cls ? ` ${opts.cls}` : ''}`;
  const h = escapeHtml(href);
  return opts.nested
    ? `<span class="${cls}" role="link" tabindex="0" data-receipt="${h}" title="Open the receipt">${html}</span>`
    : `<a class="${cls}" href="${h}" data-receipt="${h}" title="Open the receipt">${html}</a>`;
}

export function sessionReceiptHref(sessionId: string, f: ReceiptFilter = {}): string {
  return `/session/${encodeURIComponent(sessionId)}${receiptQuery(f)}`;
}

export function prReceiptHref(repo: string, number: number, f: { featureKey?: string; days?: number } = {}): string {
  const q = new URLSearchParams({ repo, n: String(number) });
  if (f.featureKey) q.set('feature', f.featureKey);
  if (f.days) q.set('days', String(f.days));
  return `/receipt/pr?${q.toString()}`;
}

// Claude Code titles a session with its first prompt, which can run long.
export function shortTitle(title: string, max = 140): string {
  const t = title.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

const COPILOT_TRANSCRIPT_REASON = "Tokentrail reads Claude Code transcripts only. Copilot's stay in its own session store. The call's tokens and cost are in the ledger.";

/** The marker for a call whose transcript can't be opened here, and why. */
function noTranscript(copilot: boolean): string {
  return copilot ? notRecorded(COPILOT_TRANSCRIPT_REASON, 'No transcript') : notRecorded(TRANSCRIPT_GONE_REASON, 'Transcript gone');
}

function titleOf(title: string | null, max = 140, copilot = false): string {
  if (title) return escapeHtml(shortTitle(title, max));
  return copilot
    ? notRecorded('Copilot sessions come in without a title.', 'Copilot session')
    : notRecorded('Claude Code wrote no title for this session.', '(no title)');
}

function head(kind: string, titleHtml: string, total: number, lines: string[]): string {
  return `
  <div class="card rc-head">
    <div class="label">Receipt · ${escapeHtml(kind)}</div>
    <h1 class="rc-title">${titleHtml}</h1>
    <div class="rc-total">${usd(total)}<span class="fp-est">estimated</span></div>
    ${lines.filter(Boolean).map((l) => `<div class="rc-line">${l}</div>`).join('')}
  </div>`;
}

// --- Session ---------------------------------------------------------------------

export function renderSessionReceipt(vm: SessionReceiptVM, opts: { afterHead?: string } = {}): string {
  const span = `${when(vm.firstSeen)} → ${when(vm.lastSeen)}`;
  const lines = [
    `${plural(vm.sessionCalls, 'call')} · ${escapeHtml(span)}${vm.folder ? ` · <span class="rc-mono">${escapeHtml(vm.folder)}</span>` : ''}`,
    vm.filter
      ? `Showing the ${plural(vm.shownCalls, 'call')} ${escapeHtml(vm.filter.text)}: <b>${usd(vm.shownUsd)}</b> of this session's ${usd(vm.sessionUsd)}. <a href="${sessionReceiptHref(vm.sessionId)}">All its calls</a>`
      : '',
    vm.transcriptsGone > 0
      ? vm.copilot
        ? `${noTranscript(true)} for these calls: Tokentrail reads Claude Code transcripts only. Their tokens and cost are here.`
        : `${noTranscript(false)} for ${vm.transcriptsGone === vm.shownCalls ? 'every one of these calls' : plural(vm.transcriptsGone, 'of these calls', 'of these calls')}. Their tokens and cost are still here.`
      : '',
  ];
  const total = vm.filter ? vm.shownUsd : vm.sessionUsd;
  return `<div class="rc-page">
    ${head('session', titleOf(vm.title, 140, vm.copilot), total, lines)}
    ${opts.afterHead ?? ''}
    ${renderAttribution(vm)}
    ${renderSlices(vm)}
    ${renderCalls(vm)}
  </div>`;
}

function renderAttribution(vm: SessionReceiptVM): string {
  if (vm.attribution.length === 0) return '';
  const rows = vm.attribution
    .map((g) => {
      const name = g.inferred ? inferred(escapeHtml(g.featureName), g.how) : escapeHtml(g.featureName);
      const inputs = g.inputs.length
        ? `<dl class="rc-inputs">${g.inputs.map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd>`).join('')}</dl>`
        : '';
      return `<div class="rc-attr">
        <div class="rc-attr-top">
          <a class="rc-attr-name" href="/feature/${encodeURIComponent(g.featureKey)}">${name}</a>
          <span class="rc-amt">${usd(g.usd)} <span class="muted">· ${plural(g.calls, 'call')}</span></span>
        </div>
        <div class="rc-how">${escapeHtml(g.how)}</div>
        ${inputs}
      </div>`;
    })
    .join('');
  return `<div class="card"><div class="label">How it was attributed</div>${rows}</div>`;
}

function renderSlices(vm: SessionReceiptVM): string {
  if (vm.shipped.length === 0) return '';
  const back = vm.filter?.query ?? {};
  const rows = vm.shipped
    .map((s) => {
      let label = escapeHtml(s.label);
      if (s.kind === 'pr') {
        const [repo, n] = splitPrKey(s.key);
        if (repo && n) label = `<a href="${escapeHtml(prReceiptHref(repo, n, { featureKey: back.featureKey, days: back.days }))}">${label}</a>`;
      }
      return `<div class="rc-row"><span class="rc-row-name">${label}</span><span class="rc-amt">${usd(s.usd)} <span class="muted">· ${plural(s.calls, 'call')}</span></span></div>`;
    })
    .join('');
  return `<div class="card"><div class="label">What it led to</div>
    ${rows}
    <div class="rc-note muted">Session-joined: each call counts toward the first commit or merge after it, at ${escapeHtml(PRICE_BASIS_TEXT[vm.copilot ? 'vendor-recorded' : 'list-price'])}. Calls after the last one are exploration, or work not committed yet.</div>
  </div>`;
}

// Whether a cost per PR counts this PR, and why not when it doesn't.
function standingLine(s: PrStanding | null, days: number): string {
  if (!s) return `A cost per PR counts a PR once it has been merged ${days} days with no revert seen.`;
  if (s.outcome === 'survived') return `Merged ${s.daysIn} days ago with no revert seen: a cost per PR counts it.`;
  if (s.outcome === 'settling') {
    const ago = s.daysIn === null ? 'Merge date unknown' : s.daysIn === 0 ? 'Merged today' : `Merged ${s.daysIn} day${s.daysIn === 1 ? '' : 's'} ago`;
    return `${ago}: a cost per PR counts it after ${days} days.`;
  }
  if (s.outcome === 'reverted') return `Reverted after merge${s.revertedBy ? ` (${s.revertedBy.slice(0, 8)})` : ''}: a cost per PR leaves it out.`;
  return 'This PR reverts another: a cost per PR leaves it out.';
}

function coveragePct(part: number, whole: number): string {
  const pct = (part / whole) * 100;
  return pct > 0 && pct < 1 ? '<1%' : `${Math.round(pct)}%`;
}

function splitPrKey(key: string): [string | null, number | null] {
  const at = key.lastIndexOf('#');
  if (at <= 0) return [null, null];
  const n = Number(key.slice(at + 1));
  return [key.slice(0, at), Number.isInteger(n) ? n : null];
}

function renderCalls(vm: SessionReceiptVM): string {
  if (vm.shownCalls === 0) return `<div class="card"><div class="label">Calls</div><div class="muted">No calls match.</div></div>`;
  const from = (vm.page - 1) * 200 + 1;
  const to = from + vm.calls.length - 1;
  const filter = vm.filter?.query ?? {};
  const pageLink = (p: number, text: string) => `<a href="/session/${encodeURIComponent(vm.sessionId)}${receiptQuery(filter, p > 1 ? { page: p } : {})}">${text}</a>`;
  const pager = vm.pageCount > 1
    ? `<div class="rc-pager">${vm.page > 1 ? pageLink(vm.page - 1, '‹ Earlier') : '<span></span>'}<span class="muted">Calls ${from.toLocaleString('en-US')}–${to.toLocaleString('en-US')} of ${vm.shownCalls.toLocaleString('en-US')}</span>${vm.page < vm.pageCount ? pageLink(vm.page + 1, 'Later ›') : '<span></span>'}</div>`
    : '';
  return `<div class="card rc-calls-card">
    <div class="label">Calls <span class="muted">· oldest first · open one for its rate and transcript</span></div>
    ${pager}
    <div class="rc-call rc-call-headrow" aria-hidden="true">
      <div class="rc-call-sum"><span class="rc-c-time">Time</span><span class="rc-c-model">Model</span><span class="rc-c-num">Input</span><span class="rc-c-num">Output</span><span class="rc-c-num">Cache write</span><span class="rc-c-num">Cache read</span><span class="rc-c-usd">Cost</span></div>
    </div>
    ${vm.calls.map((c) => renderCall(vm.sessionId, c, vm.filter?.query ?? {}, vm.copilot)).join('')}
    ${pager}
  </div>`;
}

function callSummary(c: ReceiptCall): string {
  return `<span class="rc-c-time">${escapeHtml(when(c.at))}</span>
      <span class="rc-c-model">${escapeHtml(c.model)}${c.agent ? `<span class="rc-c-agent">${escapeHtml(c.agent)}</span>` : ''}</span>
      <span class="rc-c-num" data-k="in">${tokens(c.tokens.input)}</span>
      <span class="rc-c-num" data-k="out">${tokens(c.tokens.output)}</span>
      <span class="rc-c-num" data-k="write">${tokens(c.tokens.cacheWrite)}</span>
      <span class="rc-c-num" data-k="read">${tokens(c.tokens.cacheRead)}</span>
      <span class="rc-c-usd">${usd(c.usd)}</span>`;
}

function partsText(p: CostParts, c: ReceiptCall): string {
  const bits = [
    `input ${usd(p.input)}`,
    `output ${usd(p.output)}`,
    c.tokens.cacheWrite1h > 0
      ? `cache write ${usd(p.cacheWrite5m + p.cacheWrite1h)} (${tokens(c.tokens.cacheWrite1h)} at the 1-hour rate)`
      : `cache write ${usd(p.cacheWrite5m)}`,
    `cache read ${usd(p.cacheRead)}`,
  ];
  if (p.webSearch > 0) bits.push(`web search ${usd(p.webSearch)}`);
  return bits.join(' · ');
}

function rateText(c: ReceiptCall): string {
  const r = c.rate;
  if (r.match === 'free') return 'Not a Claude model: priced at $0.';
  const from = r.from ? `rate from ${r.from}` : 'rate since the model launched';
  const src = r.source ? `, ${r.source === 'bundled' ? 'bundled with Tokentrail' : r.source === 'manual' ? 'set by you' : "from Anthropic's pricing page"}` : '';
  return `${escapeHtml(r.pricedAs)} · ${from}${src}${r.notes.length ? ` · ${escapeHtml(r.notes.join(' · '))}` : ''}`;
}

function renderCall(sessionId: string, c: ReceiptCall, back: ReceiptFilter, copilot = false): string {
  const feature = c.feature.inferred
    ? `<a href="/feature/${encodeURIComponent(c.feature.key)}">${escapeHtml(c.feature.name)}</a> <span class="muted">(inferred)</span>`
    : `<a href="/feature/${encodeURIComponent(c.feature.key)}">${escapeHtml(c.feature.name)}</a>`;
  let shipped = escapeHtml(c.shipped.label);
  if (c.shipped.kind === 'pr') {
    const [repo, n] = splitPrKey(c.shipped.key);
    if (repo && n) shipped = `<a href="${escapeHtml(prReceiptHref(repo, n, { featureKey: back.featureKey, days: back.days }))}">${shipped}</a>`;
  }
  const transcript = c.transcript
    ? `<a href="/session/${encodeURIComponent(sessionId)}/call/${encodeURIComponent(c.id)}">Open its lines</a>`
    : noTranscript(copilot);
  return `<details class="rc-call">
    <summary class="rc-call-sum">${callSummary(c)}</summary>
    <dl class="rc-dl">
      <dt>Priced as</dt><dd>${rateText(c)}</dd>
      <dt>Cost by kind</dt><dd>${partsText(c.parts, c)}</dd>
      <dt>Feature</dt><dd>${feature}</dd>
      <dt>Led to</dt><dd>${shipped}</dd>
      <dt>Transcript</dt><dd>${transcript}</dd>
    </dl>
  </details>`;
}

// --- One call and its transcript lines ---------------------------------------------

export type CallDetail = {
  sessionId: string;
  sessionTitle: string | null;
  sessionCopilot?: boolean;
  call: ReceiptCall;
  file: string | null;
  lines: TranscriptLine[];
};

export function renderCallDetail(d: CallDetail): string {
  const c = d.call;
  const lines = [
    `${escapeHtml(when(c.at))} · ${escapeHtml(c.model)}${c.agent ? ` · ${escapeHtml(c.agent)}` : ''} · from <a href="${sessionReceiptHref(d.sessionId)}">${titleOf(d.sessionTitle, 70, d.sessionCopilot)}</a>`,
    `Input ${tokens(c.tokens.input)} · output ${tokens(c.tokens.output)} · cache write ${tokens(c.tokens.cacheWrite)} · cache read ${tokens(c.tokens.cacheRead)}`,
    `Priced as ${rateText(c)}`,
    partsText(c.parts, c),
  ];
  let body: string;
  if (!d.file) {
    body = `<div class="card"><div class="label">Transcript</div>
      <p>${noTranscript(!!d.sessionCopilot)}. ${escapeHtml(d.sessionCopilot ? COPILOT_TRANSCRIPT_REASON : TRANSCRIPT_GONE_REASON)}</p></div>`;
  } else if (d.lines.length === 0) {
    body = `<div class="card"><div class="label">Transcript</div>
      <p class="muted">The transcript is there, but no line in it carries this call's message id (<span class="rc-mono">${escapeHtml(c.id)}</span>). Claude Code may have rewritten the file.</p>
      <div class="rc-mono rc-path">${escapeHtml(tildify(d.file))}</div></div>`;
  } else {
    const nums = d.lines.map((l) => l.line);
    const range = nums.length === 1 ? `Line ${nums[0]}` : `Lines ${nums.join(', ')}`;
    const last = d.lines[d.lines.length - 1]!.record;
    const usage = (last.message as Record<string, unknown> | undefined)?.usage;
    const blocks = d.lines.flatMap((l) => contentBlocks(l.record));
    body = `<div class="card"><div class="label">Transcript</div>
      <div class="rc-line">${escapeHtml(range)} of <span class="rc-mono rc-path">${escapeHtml(tildify(d.file))}</span></div>
      <div class="rc-sub-label">Usage, as recorded</div>
      <pre class="rc-pre">${escapeHtml(JSON.stringify(usage ?? null, null, 2))}</pre>
      <div class="rc-sub-label">What the call returned</div>
      ${blocks.length ? blocks.join('') : '<div class="muted">No content blocks.</div>'}
    </div>`;
  }
  return `<div class="rc-page">${head('call', escapeHtml(c.model), c.usd, lines)}${body}</div>`;
}

function contentBlocks(rec: Record<string, unknown>): string[] {
  const msg = rec.message as Record<string, unknown> | undefined;
  const content = Array.isArray(msg?.content) ? (msg!.content as Array<Record<string, unknown>>) : [];
  return content.map((b) => {
    if (b.type === 'text' && typeof b.text === 'string') return block('Text', clip(b.text, 1200));
    if (b.type === 'thinking') return block('Thinking', typeof b.thinking === 'string' && b.thinking ? clip(b.thinking, 600) : '(not stored)');
    if (b.type === 'tool_use') return block(`Tool call · ${String(b.name ?? '?')}`, clip(JSON.stringify(b.input ?? {}, null, 2), 800));
    return block(String(b.type ?? 'block'), clip(JSON.stringify(b), 400));
  });
}

function block(kind: string, text: string): string {
  return `<div class="rc-block"><div class="rc-block-k">${escapeHtml(kind)}</div><pre class="rc-pre">${escapeHtml(text)}</pre></div>`;
}

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}… (${(s.length - max).toLocaleString('en-US')} more characters)` : s;
}

// --- Feature and project ---------------------------------------------------------

function sessionRows(rows: ScopeSession[], filter: ReceiptFilter): string {
  if (rows.length === 0) return '<div class="muted">No sessions.</div>';
  return rows
    .map(
      (s) => `<a class="rc-row rc-row-link" href="${escapeHtml(sessionReceiptHref(s.sessionId, filter))}">
        <span class="rc-row-name">${titleOf(s.title, 90, s.copilot)}<span class="rc-row-meta">${escapeHtml(day(s.first))}${day(s.first) !== day(s.last) ? `–${escapeHtml(day(s.last))}` : ''} · ${plural(s.calls, 'call')}</span></span>
        <span class="rc-amt">${usd(s.usd)}</span>
      </a>`
    )
    .join('');
}

function modelTable(vm: { models: ScopeReceiptVM['models'] }): string {
  if (vm.models.length === 0) return '';
  const rows = vm.models
    .map(
      (m) => `<tr><td class="rc-mono">${escapeHtml(m.model)}</td><td class="num">${m.calls.toLocaleString('en-US')}</td><td class="num">${tokens(m.input)}</td><td class="num">${tokens(m.output)}</td><td class="num">${tokens(m.cacheWrite)}</td><td class="num">${tokens(m.cacheRead)}</td><td class="num">${usd(m.usd)}</td></tr>`
    )
    .join('');
  return `<div class="card"><div class="label">By model</div>
    <div class="rc-scroll"><table class="rc-table">
      <thead><tr><th>Model</th><th class="num">Calls</th><th class="num">Input</th><th class="num">Output</th><th class="num">Cache write</th><th class="num">Cache read</th><th class="num">Cost</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div></div>`;
}

export function renderScopeReceipt(vm: ScopeReceiptVM, opts: { widenedFrom?: number } = {}): string {
  const page = vm.kind === 'feature' ? `/feature/${encodeURIComponent(vm.key)}?days=${vm.days}` : `/project/${encodeURIComponent(vm.key)}?days=${vm.days}`;
  const lines = [
    `${plural(vm.calls, 'call')} in ${plural(vm.sessions.length, 'session')} · ${vm.days === 1 ? 'today' : `last ${vm.days} days`}`,
    opts.widenedFrom ? `No spend on this feature in the last ${opts.widenedFrom} days, so this covers the last ${vm.days}.` : '',
    vm.repo ? `Counted here: work on any feature that ran in <span class="rc-mono">${escapeHtml(vm.repo)}</span> that day.` : '',
  ];
  const filter: ReceiptFilter = vm.kind === 'feature' ? { featureKey: vm.key, days: vm.days } : { projectKey: vm.key, days: vm.days };
  const ways = vm.attribution
    .map((w) => {
      const label = w.inferred ? inferred(escapeHtml(w.label), w.how, { inLink: !!w.href }) : escapeHtml(w.label);
      return `<div class="rc-row">
        <span class="rc-row-name">${w.href ? `<a href="${escapeHtml(w.href)}">${label}</a>` : label}${vm.kind === 'feature' ? `<span class="rc-row-meta">${escapeHtml(w.how)}</span>` : ''}</span>
        <span class="rc-amt">${usd(w.usd)} <span class="muted">· ${plural(w.calls, 'call')}</span></span>
      </div>`;
    })
    .join('');
  return `<div class="rc-page">
    ${head(vm.kind, `<a href="${escapeHtml(page)}">${escapeHtml(vm.name)}</a>`, vm.totalUsd, lines)}
    <div class="card"><div class="label">${vm.kind === 'feature' ? 'How its calls were attributed' : 'Its features'}</div>${ways}</div>
    <div class="card"><div class="label">Sessions behind it <span class="muted">· open one for its calls</span></div>${sessionRows(vm.sessions, filter)}</div>
    ${modelTable(vm)}
  </div>`;
}

// --- PR ------------------------------------------------------------------------------

export function renderPrReceipt(vm: PrReceiptVM): string {
  const gh = vm.url && isGithubSlug(vm.repo) ? vm.url : null;
  const title = `#${vm.number}${vm.title ? ` ${escapeHtml(vm.title)}` : ''}`;
  const lines = [
    `<span class="rc-mono">${escapeHtml(vm.repo)}</span>${vm.mergedAt ? ` · merged ${escapeHtml(day(vm.mergedAt))}` : ''}${gh ? ` · <a href="${escapeHtml(gh)}" target="_blank" rel="noopener">On GitHub</a>` : ''}`,
    vm.feature
      ? `The spend on <a href="/feature/${encodeURIComponent(vm.feature.key)}${vm.days ? `?days=${vm.days}` : ''}">${escapeHtml(vm.feature.name)}</a>${vm.days ? ` in the last ${vm.days} days` : ''} that led up to this PR's commits and merge.`
      : "The spend that led up to this PR's commits and merge, across the sessions that worked on it.",
    `${plural(vm.calls, 'call')} in ${plural(vm.sessions.length, 'session')}`,
    escapeHtml(standingLine(vm.standing, vm.survivalDays)),
    escapeHtml(
      `Session-joined: ${PER_PR_METHOD_TEXT}.${vm.priceBasis ? ` Priced at ${PRICE_BASIS_TEXT[vm.priceBasis]}.` : ''}` +
        (vm.scopeUsd > 0
          ? ` These sessions spent $${vm.scopeUsd.toFixed(2)}${vm.feature ? ' on this feature' : ''}${vm.days ? ` in the last ${vm.days} days` : ''}; this PR's figure is ${coveragePct(vm.totalUsd, vm.scopeUsd)} of it.`
          : '')
    ),
  ];
  const filter: ReceiptFilter = { pr: { repo: vm.repo, number: vm.number }, ...(vm.feature ? { featureKey: vm.feature.key } : {}), ...(vm.days ? { days: vm.days } : {}) };
  const commits = vm.commits.length
    ? vm.commits
        .map((c) => {
          const sha = c.sha.slice(0, 8);
          const link = isGithubSlug(vm.repo) ? `<a class="sha" href="https://github.com/${escapeHtml(vm.repo)}/commit/${escapeHtml(c.sha)}" target="_blank" rel="noopener">${sha}</a>` : `<span class="sha">${sha}</span>`;
          return `<div class="commit-row">${link} <span class="subject">${escapeHtml(c.subject ?? '')}</span> <span class="muted">${escapeHtml(when(c.at))}</span></div>`;
        })
        .join('')
    : '<div class="muted">No commits of this PR were found in these sessions; the merge alone cuts the spend.</div>';
  return `<div class="rc-page">
    ${head('PR', title, vm.totalUsd, lines)}
    <div class="card"><div class="label">Sessions behind it <span class="muted">· open one for its calls</span></div>${sessionRows(vm.sessions, filter)}</div>
    <div class="card"><div class="label">Its commits</div>${commits}</div>
  </div>`;
}
