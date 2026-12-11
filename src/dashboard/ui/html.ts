// The one way to build markup. `html` is a tagged template that escapes every
// interpolated value unless it is already SafeHtml: the result of another
// `html`, of `raw()` for markup that is trusted by construction, or an array
// of those. Strings from the ledger (project names, session titles, branch
// names) can therefore never open a tag or break out of an attribute.
//
//   html`<a href="${href}">${name}</a>`          // name and href escaped
//   html`<ul>${items.map((i) => html`<li>${i}</li>`)}</ul>`
//   html`${cond && html`<b>shown</b>`}`          // false/null/undefined: nothing
//
// It runs in the browser too: the client bundles import escapeHtml from here,
// so server and client escape the same way.

export class SafeHtml {
  readonly value: string;
  constructor(value: string) {
    this.value = value;
  }
  toString(): string {
    return this.value;
  }
}

export type HtmlValue = SafeHtml | string | number | boolean | null | undefined | readonly HtmlValue[];

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Booleans render as nothing so `${flag && html`…`}` reads naturally; a
// literal "true" or "false" in a page is always a bug.
function render(v: HtmlValue): string {
  if (v instanceof SafeHtml) return v.value;
  if (v == null || typeof v === 'boolean') return '';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
  if (Array.isArray(v)) return v.map(render).join('');
  return escapeHtml(String(v));
}

export function html(strings: TemplateStringsArray, ...values: HtmlValue[]): SafeHtml {
  let out = strings[0] ?? '';
  for (let i = 0; i < values.length; i++) out += render(values[i]) + (strings[i + 1] ?? '');
  return new SafeHtml(out);
}

// Markup that is safe by construction: a literal, an inline SVG icon, or the
// output of a renderer that already escaped its own inputs. Never pass it a
// string that came from the ledger, a request or the filesystem.
export function raw(trusted: string): SafeHtml {
  return new SafeHtml(trusted);
}

export function join(items: readonly HtmlValue[], separator: HtmlValue = ''): SafeHtml {
  const sep = render(separator);
  return new SafeHtml(items.map(render).filter((s) => s !== '').join(sep));
}

// Attributes from a map. true renders the bare name, false/null/undefined
// drop the attribute, everything else is escaped. Names are code, not data,
// and must be plain attribute names.
export type AttrValue = string | number | boolean | null | undefined;
export function attrs(map: Readonly<Record<string, AttrValue>>): SafeHtml {
  const parts: string[] = [];
  for (const [name, v] of Object.entries(map)) {
    if (!/^[a-z][a-z0-9-]*$/i.test(name)) throw new Error(`attrs: not an attribute name: ${name}`);
    if (v == null || v === false) continue;
    if (v === true) parts.push(name);
    else parts.push(`${name}="${escapeHtml(String(v))}"`);
  }
  return new SafeHtml(parts.length ? ' ' + parts.join(' ') : '');
}

// Inline <script type="application/json"> payloads must escape '<' so ledger
// data can never close the tag.
export function jsonForScriptTag(data: unknown): string {
  return JSON.stringify(data).replace(/</g, '\\u003c');
}
