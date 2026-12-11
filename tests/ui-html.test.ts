import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { attrs, escapeHtml, html, join, jsonForScriptTag, raw, SafeHtml } from '../src/dashboard/ui/html.js';
import * as shell from '../src/dashboard/render/shell.js';

const EVIL = `"><script>alert('x')</script>&`;

describe('html template', () => {
  test('escapes interpolated strings in text and attribute position', () => {
    const out = html`<a href="${EVIL}">${EVIL}</a>`.toString();
    assert.equal(out.includes('<script>'), false);
    assert.equal(out.includes('"><'), false, 'an interpolation closed the attribute');
    assert.equal(
      out,
      '<a href="&quot;&gt;&lt;script&gt;alert(&#39;x&#39;)&lt;/script&gt;&amp;">&quot;&gt;&lt;script&gt;alert(&#39;x&#39;)&lt;/script&gt;&amp;</a>',
    );
  });

  test('leaves the template literal parts alone', () => {
    assert.equal(html`<b class="x">ok</b>`.toString(), '<b class="x">ok</b>');
  });

  test('nests without double-escaping', () => {
    const inner = html`<i>${'a&b'}</i>`;
    assert.equal(html`<p>${inner}</p>`.toString(), '<p><i>a&amp;b</i></p>');
  });

  test('joins arrays, escaping string members and keeping SafeHtml members', () => {
    const out = html`<ul>${['<x>', html`<li>y</li>`, ['<z>']]}</ul>`.toString();
    assert.equal(out, '<ul>&lt;x&gt;<li>y</li>&lt;z&gt;</ul>');
  });

  test('renders null, undefined and booleans as nothing; numbers as digits', () => {
    const flag = false as boolean;
    assert.equal(html`[${null}${undefined}${true}${flag && html`<b>no</b>`}]`.toString(), '[]');
    assert.equal(html`${0}|${12.5}|${-3}`.toString(), '0|12.5|-3');
    assert.equal(html`${Number.NaN}${Number.POSITIVE_INFINITY}`.toString(), '');
  });

  test('raw passes trusted markup through unchanged', () => {
    assert.equal(html`${raw('<svg aria-hidden="true"></svg>')}`.toString(), '<svg aria-hidden="true"></svg>');
    assert.ok(raw('x') instanceof SafeHtml);
  });

  test('a string that merely looks like SafeHtml output is still escaped', () => {
    const lookalike = html`<b>x</b>`.toString();
    assert.equal(html`${lookalike}`.toString(), '&lt;b&gt;x&lt;/b&gt;');
  });
});

describe('join', () => {
  test('escapes members and the separator, and drops empty members', () => {
    assert.equal(join(['a<', null, html`<b>c</b>`, false], ' & ').toString(), 'a&lt; &amp; <b>c</b>');
  });
});

describe('attrs', () => {
  test('escapes values, renders true bare and drops false/null/undefined', () => {
    const out = attrs({ href: EVIL, hidden: true, 'aria-current': false, title: null, 'data-n': 3 }).toString();
    assert.equal(out, ' href="&quot;&gt;&lt;script&gt;alert(&#39;x&#39;)&lt;/script&gt;&amp;" hidden data-n="3"');
  });

  test('renders nothing for an empty map', () => {
    assert.equal(attrs({}).toString(), '');
  });

  test('refuses an attribute name that could inject markup', () => {
    assert.throws(() => attrs({ 'x onload': 'alert(1)' }), /not an attribute name/);
    assert.throws(() => attrs({ 'x"><script': '1' }), /not an attribute name/);
  });
});

describe('escapeHtml and jsonForScriptTag', () => {
  test('escapeHtml covers the five HTML-special characters', () => {
    assert.equal(escapeHtml(`<>&"'`), '&lt;&gt;&amp;&quot;&#39;');
  });

  test('jsonForScriptTag escapes < so a payload cannot close its script tag', () => {
    const out = jsonForScriptTag({ t: '</script><script>alert(1)' });
    assert.equal(out.includes('</script>'), false);
    assert.deepEqual(JSON.parse(out), { t: '</script><script>alert(1)' });
  });

  test('render/shell re-exports the same functions, so existing renderers share one escaper', () => {
    assert.equal(shell.escapeHtml, escapeHtml);
    assert.equal(shell.jsonForScriptTag, jsonForScriptTag);
  });
});
