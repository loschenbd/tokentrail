import { parseTip, type ChartTip } from '../../src/dashboard/ui/chart-tip.js';

// Reading chart tips back out of rendered HTML, as the browser would: each
// mark's data-tip parsed with the shared parseTip, and whether the mark sits
// inside a [data-chart] (outside one, the client never shows it).

/** An attribute value as the browser hands it back. */
export const unescape = (s: string) =>
  s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
const hasClass = (tag: string, cls: string) => new RegExp(`\\sclass="(?:[^"]* )?${cls}(?: [^"]*)?"`).test(tag);

export type Mark = { tag: string; tip: ChartTip | null; rawTip: string | null; inChart: boolean };

/** Every element with class `cls`, in document order: its tip (null when it has none) and whether a [data-chart] holds it. */
export function marks(html: string, cls: string): Mark[] {
  const out: Mark[] = [];
  const stack: Array<{ name: string; chart: boolean }> = [];
  for (const m of html.matchAll(/<(\/?)([a-zA-Z][\w-]*)\b[^>]*?(\/?)>/g)) {
    const [tag, close, name, selfClose] = [m[0], m[1], m[2]!.toLowerCase(), m[3]];
    if (close) {
      const at = stack.map((s) => s.name).lastIndexOf(name);
      if (at >= 0) stack.length = at;
      continue;
    }
    if (hasClass(tag, cls)) {
      const t = /\sdata-tip="([^"]*)"/.exec(tag);
      out.push({ tag, tip: t ? parseTip(unescape(t[1]!)) : null, rawTip: t ? unescape(t[1]!) : null, inChart: stack.some((s) => s.chart) });
    }
    if (!selfClose && !VOID.has(name)) stack.push({ name, chart: /\sdata-chart(?:[\s=>])/.test(tag) });
  }
  return out;
}

/** The tips of every element with class `cls` that has one. */
export const tipsOf = (html: string, cls: string): ChartTip[] =>
  marks(html, cls).flatMap((m) => (m.tip ? [m.tip] : []));
