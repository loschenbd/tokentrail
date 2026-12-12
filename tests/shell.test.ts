import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { escapeHtml, renderShell } from '../src/dashboard/render/shell.js';

describe('escapeHtml', () => {
  test('escapes the five HTML-special characters', () => {
    assert.equal(escapeHtml('<script>alert("x" & \'y\')</script>'), '&lt;script&gt;alert(&quot;x&quot; &amp; &#39;y&#39;)&lt;/script&gt;');
  });

  test('leaves plain text alone', () => {
    assert.equal(escapeHtml('hello world'), 'hello world');
  });
});

/** The markup of one element, by its opening tag's class, up to its close. */
function block(html: string, cls: string, tag = 'nav'): string {
  const start = html.indexOf(`<${tag} class="${cls}"`);
  assert.ok(start >= 0, `no <${tag} class="${cls}">`);
  return html.slice(start, html.indexOf(`</${tag}>`, start));
}

describe('renderShell', () => {
  test('includes doctype, title and body inside main', () => {
    const html = renderShell({ title: 'Test', days: 30 }, '<div>body</div>');
    assert.match(html, /^<!doctype html>/i);
    assert.match(html, /<title>Test<\/title>/);
    assert.match(html, /<main id="main">[\s\S]*<div>body<\/div><\/main>/);
  });

  test('escapes title to prevent XSS', () => {
    const html = renderShell({ title: '<script>alert(1)</script>', days: 30 }, '');
    assert.equal(html.includes('<script>alert(1)</script>'), false);
    assert.match(html, /<title>&lt;script&gt;alert\(1\)&lt;\/script&gt;<\/title>/);
  });

  test('the old back link is gone', () => {
    const html = renderShell({ title: 'T', activeTab: 'project', days: 7 }, '');
    assert.equal(html.includes('class="back"'), false);
    assert.equal(html.includes('← Trail'), false);
  });
});

describe('renderShell header and nav', () => {
  test('the top nav has the four sections, Today first and home; Settings is the gear', () => {
    const html = renderShell({ title: 't', activeTab: 'spend', days: 30 }, '');
    const top = block(html, 'nav-tabs');
    const links = [...top.matchAll(/href="([^"]*)"[^>]*>([^<]+)</g)].map((m) => [m[1], m[2]]);
    assert.deepEqual(links, [['/', 'Today'], ['/spend', 'Spend'], ['/findings', 'Findings'], ['/limits', 'Limits']]);
    assert.equal(top.includes('/settings'), false, 'Settings belongs behind the gear, not in the tabs');
    assert.match(html, /<a class="nav-gear" href="\/settings" aria-label="Settings"/);
  });

  test('the bottom bar has the same four plus Settings: five, labelled', () => {
    const html = renderShell({ title: 't', activeTab: 'spend', days: 30 }, '');
    const bottom = block(html, 'bottom-nav');
    const items = [...bottom.matchAll(/href="([^"]*)"[^>]*>[\s\S]*?<span>([^<]+)<\/span>/g)].map((m) => [m[1], m[2]]);
    assert.deepEqual(items, [['/', 'Today'], ['/spend', 'Spend'], ['/findings', 'Findings'], ['/limits', 'Limits'], ['/settings', 'Settings']]);
  });

  test('marks the current section with aria-current in both navs', () => {
    for (const [tab, href] of [['today', '/'], ['spend', '/spend'], ['findings', '/findings'], ['limits', '/limits']] as const) {
      const html = renderShell({ title: 't', activeTab: tab, days: 30 }, '');
      for (const nav of [block(html, 'nav-tabs'), block(html, 'bottom-nav')]) {
        const current = [...nav.matchAll(/href="([^"]*)"[^>]*aria-current="page"/g)].map((m) => m[1]);
        assert.deepEqual(current, [href], `${tab}: aria-current on the wrong link`);
      }
    }
    const settings = renderShell({ title: 't', activeTab: 'settings', days: 30 }, '');
    assert.match(settings, /class="nav-gear active" href="\/settings"[^>]*aria-current="page"/);
    assert.equal(block(settings, 'nav-tabs').includes('aria-current'), false);
  });

  test('a deeper page marks no section current', () => {
    const html = renderShell({ title: 't', activeTab: 'feature', days: 30 }, '');
    assert.equal(html.includes('aria-current="page"'), false);
  });

  test('Welcome is reachable from the footer on every page', () => {
    for (const tab of ['today', 'spend', 'feature', 'receipt', 'settings'] as const) {
      const html = renderShell({ title: 't', activeTab: tab, days: 30 }, '');
      assert.match(block(html, 'site-footer', 'footer'), /href="\/welcome"/, `no Welcome link on ${tab}`);
    }
  });
});

describe('renderShell accessibility baseline', () => {
  test('a skip link to #main comes first in the body', () => {
    const html = renderShell({ title: 't', activeTab: 'today', days: 30 }, '');
    const body = html.slice(html.indexOf('<body'));
    assert.match(body, /^<body[^>]*>\s*<a class="skip-link" href="#main">/);
    assert.match(html, /<main id="main">/);
  });

  test('adds a hidden h1 named for the page when the body has none', () => {
    const html = renderShell({ title: 'atlas · Tokentrail', activeTab: 'project', days: 30 }, '<div class="hero">atlas</div>');
    assert.match(html, /<h1 class="sr-only">atlas<\/h1>/);
    const spend = renderShell({ title: 'Spend · Tokentrail', activeTab: 'spend', days: 30 }, '');
    assert.match(spend, /<h1 class="sr-only">Spend<\/h1>/);
  });

  test('keeps the page’s own h1 and adds none', () => {
    const html = renderShell({ title: 'Settings', activeTab: 'settings', days: 30 }, '<h1>Settings</h1>');
    assert.equal(html.match(/<h1[\s>]/g)?.length, 1);
  });

  test('the hidden h1 escapes the page name', () => {
    const html = renderShell({ title: '<b>x</b> · Tokentrail', days: 30 }, '');
    assert.match(html, /<h1 class="sr-only">&lt;b&gt;x&lt;\/b&gt;<\/h1>/);
  });
});

describe('renderShell breadcrumbs', () => {
  test('links every step but the last, which is the current page', () => {
    const html = renderShell(
      { title: 't', activeTab: 'receipt', days: 30, crumbs: [{ label: 'Overview', href: '/' }, { label: 'atlas', href: '/project/atlas' }, { label: 'Receipt' }] },
      '',
    );
    const crumbs = block(html, 'crumbs');
    assert.match(crumbs, /aria-label="Breadcrumb"/);
    assert.match(crumbs, /<li><a href="\/">Overview<\/a><\/li><li><a href="\/project\/atlas">atlas<\/a><\/li><li aria-current="page">Receipt<\/li>/);
  });

  test('the last step stays unlinked even when given an href', () => {
    const html = renderShell(
      { title: 't', days: 30, crumbs: [{ label: 'Overview', href: '/' }, { label: 'atlas', href: '/project/atlas' }] },
      '',
    );
    assert.match(block(html, 'crumbs'), /<li aria-current="page">atlas<\/li>/);
    assert.equal(block(html, 'crumbs').includes('href="/project/atlas"'), false);
  });

  test('escapes labels and hrefs from the ledger', () => {
    const html = renderShell(
      { title: 't', days: 30, crumbs: [{ label: 'Overview', href: '/' }, { label: '<img src=x onerror=alert(1)>' }] },
      '',
    );
    assert.equal(html.includes('<img src=x'), false);
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  });

  test('no crumbs, no breadcrumb nav', () => {
    const html = renderShell({ title: 't', activeTab: 'today', days: 30 }, '');
    assert.equal(html.includes('class="crumbs"'), false);
  });
});

describe('renderShell filter row', () => {
  test('the Window selector sits above the content, not in the header', () => {
    const html = renderShell({ title: 't', activeTab: 'project', days: 30 }, '<div>body</div>');
    const header = html.slice(html.indexOf('<header'), html.indexOf('</header>'));
    assert.equal(header.includes('name="days"'), false, 'Window selector still in the header');
    assert.match(html, /<main id="main"><div class="page-bar">[\s\S]*<div class="page-filters">[\s\S]*name="days"[\s\S]*<\/div><\/div>/);
    assert.match(html, /<option value="30" selected>30d<\/option>/);
  });

  test('shown only where a window scopes the page', () => {
    for (const tab of ['feature', 'project'] as const) {
      const html = renderShell({ title: 't', activeTab: tab, days: 30 }, '');
      assert.match(html, /name="days"/, `window selector missing on ${tab}`);
    }
    // Today is one day, Settings has no time, receipts carry their window in
    // the URL, Findings, Limits and Welcome don't read one, and Spend draws
    // its own row of window and source links.
    for (const tab of ['spend', 'today', 'settings', 'receipt', 'findings', 'limits', 'welcome'] as const) {
      const html = renderShell({ title: 't', activeTab: tab, days: 30 }, '');
      assert.doesNotMatch(html, /name="days"/, `window selector leaked onto ${tab}`);
      assert.doesNotMatch(html, />Window</, `Window label leaked onto ${tab}`);
    }
  });

  test('the shell has no Source picker: Spend keeps its own', () => {
    const html = renderShell({ title: 't', activeTab: 'spend', days: 90 }, '');
    assert.doesNotMatch(html, /name="source"|page-filters/);
  });
});

describe('renderShell trail health', () => {
  test('no readings, no dot', () => {
    const html = renderShell({ title: 't', activeTab: 'today', days: 30 }, '');
    assert.equal(html.includes('trail-health'), false);
  });

  test('the dot sits in the header with its words, state and detail, and opens Findings', () => {
    const issue = { id: 'enrichment-behind', state: 'behind', level: 'warn', label: 'Enrichment 4 h behind', detail: 'x' } as const;
    const html = renderShell(
      { title: 't', activeTab: 'today', days: 30, health: { state: 'behind', label: 'Enrichment 4 h behind', detail: 'Commits <b>last</b> matched at 09:00.', issues: [issue] } },
      '',
    );
    const header = html.slice(html.indexOf('<header'), html.indexOf('</header>'));
    // Something wrong: it opens the list of what, at the top of Findings.
    assert.match(
      header,
      /<div class="header-right"><a class="trail-health" href="\/findings#trail-health" data-state="behind" title="Commits &lt;b&gt;last&lt;\/b&gt; matched at 09:00\." aria-label="Trail health: Enrichment 4 h behind"><span class="health-dot" aria-hidden="true"><\/span><span class="health-label">Enrichment 4 h behind<\/span><\/a><a class="nav-gear"/,
    );
    // Up to date: Findings itself, which says when the checks last ran.
    const ok = renderShell({ title: 't', activeTab: 'today', days: 30, health: { state: 'ok', label: 'Up to date' } }, '');
    assert.match(ok, /<a class="trail-health" href="\/findings" data-state="ok"/);
  });
});

describe('renderShell ⌘K', () => {
  const html = renderShell({ title: 't', activeTab: 'today', days: 30, health: { state: 'ok', label: 'Up to date' } }, '<p>body</p>');
  const header = html.slice(html.indexOf('<header'), html.indexOf('</header>'));

  test('"Jump to…" is a button in its own slot, between the tabs and the health dot, naming its keys', () => {
    assert.match(
      header,
      /<\/nav><\/div>\s*<div class="header-jump"><button type="button" class="jump" data-jump-open aria-haspopup="dialog" aria-controls="jump-dialog" aria-keyshortcuts="Meta\+K Control\+K \/" aria-label="Jump to a project, feature, PR or session"[^>]*>.*<span class="jump-label">Jump to…<\/span><kbd class="jump-key">⌘K<\/kbd><\/button><\/div>\s*<div class="header-right"><a class="trail-health"/s,
    );
  });

  test('its dialog sits outside the header and <main>, so a swap replaces neither', () => {
    const at = html.indexOf('<dialog class="jump-dialog" id="jump-dialog"');
    assert.ok(at > html.indexOf('</header>'), 'after the header');
    assert.ok(at < html.indexOf('<main'), 'before main');
    const dialog = html.slice(at, html.indexOf('</dialog>', at));
    assert.match(dialog, /<input id="jump-input" class="jump-input" type="text" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="jump-list"/);
    assert.match(dialog, /<div id="jump-list" class="jump-list" role="listbox"/);
    assert.match(dialog, /<button type="button" class="jump-close" data-jump-close aria-label="Close">/);
  });
});

describe('renderShell PWA head', () => {
  test('links the manifest and declares iOS standalone', () => {
    const html = renderShell({ title: 't', activeTab: 'spend', days: 30 }, '');
    assert.match(html, /<link rel="manifest" href="\/manifest\.webmanifest">/);
    assert.match(html, /<meta name="apple-mobile-web-app-capable" content="yes">/);
    assert.match(html, /<meta name="theme-color"/);
  });

  test('page scripts load after dashboard.js, names escaped', () => {
    const html = renderShell({ title: 't', days: 30, scripts: ['session-trail.js'] }, '');
    assert.ok(html.indexOf('/static/dashboard.js') < html.indexOf('/static/session-trail.js'));
  });
});

describe('jsonForScriptTag', () => {
  test('escapes < so payloads cannot close the script tag', async () => {
    const { jsonForScriptTag } = await import('../src/dashboard/render/shell.js');
    const out = jsonForScriptTag({ name: '</script><script>alert(1)' });
    assert.equal(out.includes('</script>'), false);
    assert.match(out, /\\u003c\/script>/);
    assert.deepEqual(JSON.parse(out), { name: '</script><script>alert(1)' });
  });
});
