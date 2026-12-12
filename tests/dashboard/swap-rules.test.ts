// Which clicks and forms the dashboard's router swaps in, and which it leaves
// to the browser (ui/swap-rules.ts). The browser test (swap-nav.browser.test.ts)
// checks the same rules end to end; these pin each one down.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PageCache,
  formUrl,
  isPagePath,
  isPlainClick,
  pageKey,
  scrollPlan,
  swapUrl,
  type ClickLike,
  type LinkLike,
} from '../../src/dashboard/ui/swap-rules.js';

const HERE = 'http://127.0.0.1:4920/spend?days=30';
const link = (href: string, more: Partial<LinkLike> = {}): LinkLike => ({ href, target: '', download: false, noSwap: false, ...more });
const click = (more: Partial<ClickLike> = {}): ClickLike => ({
  button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, defaultPrevented: false, ...more,
});

describe('isPagePath', () => {
  test('pages are pages', () => {
    for (const p of ['/', '/spend', '/findings', '/limits', '/settings', '/feature/a-b', '/pr/o/r/12', '/receipt/project/x']) {
      assert.equal(isPagePath(p), true, p);
    }
  });
  test('the API, static files, fragments and the service worker are not', () => {
    for (const p of ['/api/today', '/static/dashboard.js', '/fragment/running', '/sw.js', '/manifest.webmanifest', '/export.csv', '/x/logo.png']) {
      assert.equal(isPagePath(p), false, p);
    }
  });
});

describe('isPlainClick', () => {
  test('the first button, no keys, not claimed', () => assert.equal(isPlainClick(click()), true));
  test('Cmd, Ctrl, Shift and Alt are the browser’s (new tab, new window, download)', () => {
    for (const k of ['metaKey', 'ctrlKey', 'shiftKey', 'altKey'] as const) assert.equal(isPlainClick(click({ [k]: true })), false, k);
  });
  test('the middle button and a click another handler took are left alone', () => {
    assert.equal(isPlainClick(click({ button: 1 })), false);
    assert.equal(isPlainClick(click({ defaultPrevented: true })), false);
  });
});

describe('swapUrl', () => {
  test('another page of this dashboard swaps in, relative or not', () => {
    assert.equal(swapUrl(link('/findings'), HERE)?.href, 'http://127.0.0.1:4920/findings');
    assert.equal(swapUrl(link('?by=features#breakdown'), HERE)?.href, 'http://127.0.0.1:4920/spend?by=features#breakdown');
    assert.equal(swapUrl(link('http://127.0.0.1:4920/limits'), HERE)?.pathname, '/limits');
  });
  test('the same page with other filters swaps in', () => {
    assert.equal(swapUrl(link('/spend?days=7'), HERE)?.search, '?days=7');
  });
  test('another part of the page shown is the browser’s to scroll to', () => {
    assert.equal(swapUrl(link('#main'), HERE), null);
    assert.equal(swapUrl(link('/spend?days=30#calendar'), HERE), null);
  });
  test('a target, a download or data-no-swap loads the browser’s way', () => {
    assert.equal(swapUrl(link('/findings', { target: '_blank' }), HERE), null);
    assert.equal(swapUrl(link('/findings', { target: 'other' }), HERE), null);
    assert.equal(swapUrl(link('/findings', { target: '_self' }), HERE)?.pathname, '/findings');
    assert.equal(swapUrl(link('/findings', { download: true }), HERE), null);
    assert.equal(swapUrl(link('/findings', { noSwap: true }), HERE), null);
  });
  test('other origins, schemes and the API are not swapped', () => {
    assert.equal(swapUrl(link('https://github.com/x/y/pull/1'), HERE), null);
    assert.equal(swapUrl(link('http://127.0.0.1:4921/spend'), HERE), null);
    assert.equal(swapUrl(link('mailto:a@example.com'), HERE), null);
    assert.equal(swapUrl(link('javascript:void(0)'), HERE), null);
    assert.equal(swapUrl(link('/api/today'), HERE), null);
    assert.equal(swapUrl(link('/static/dashboard.css'), HERE), null);
  });
});

describe('formUrl', () => {
  const form = (more: Partial<{ action: string; method: string; target: string; noSwap: boolean }> = {}) => ({
    action: '/findings', method: 'get', target: '', noSwap: false, ...more,
  });
  test('a GET form goes to its action with its fields as the query', () => {
    assert.equal(formUrl(form(), [['showDismissed', '1']], HERE)?.href, 'http://127.0.0.1:4920/findings?showDismissed=1');
    assert.equal(formUrl(form(), [], HERE)?.href, 'http://127.0.0.1:4920/findings');
  });
  test('the fields replace the action’s own query, as a browser submits it', () => {
    assert.equal(formUrl(form({ action: '/spend?days=7' }), [['from', '2026-01-01'], ['to', '2026-01-31']], HERE)?.search, '?from=2026-01-01&to=2026-01-31');
  });
  test('no action means this page', () => {
    assert.equal(formUrl(form({ action: '' }), [['days', '90']], HERE)?.href, 'http://127.0.0.1:4920/spend?days=90');
  });
  test('a POST, a target, a file or data-no-swap is the browser’s', () => {
    assert.equal(formUrl(form({ method: 'post' }), [], HERE), null);
    assert.equal(formUrl(form({ target: '_blank' }), [], HERE), null);
    assert.equal(formUrl(form({ noSwap: true }), [], HERE), null);
    assert.equal(formUrl(form(), [['f', { name: 'a.txt' }]], HERE), null);
    assert.equal(formUrl(form({ action: 'https://example.com/x' }), [], HERE), null);
  });
});

describe('PageCache', () => {
  test('keeps a page for its time to live, then forgets it', () => {
    let t = 0;
    const c = new PageCache<string>(100, 6, () => t);
    c.set('/spend', 'a');
    t = 100;
    assert.equal(c.get('/spend'), 'a');
    t = 101;
    assert.equal(c.get('/spend'), undefined);
    assert.equal(c.size, 0);
  });
  test('drops the oldest past its size', () => {
    const c = new PageCache<number>(1000, 2, () => 0);
    c.set('a', 1);
    c.set('b', 2);
    c.set('c', 3);
    assert.equal(c.get('a'), undefined);
    assert.deepEqual([c.get('b'), c.get('c')], [2, 3]);
  });
  test('setting a key again makes it the newest', () => {
    const c = new PageCache<number>(1000, 2, () => 0);
    c.set('a', 1);
    c.set('b', 2);
    c.set('a', 3);
    c.set('c', 4);
    assert.equal(c.get('b'), undefined);
    assert.equal(c.get('a'), 3);
  });
  test('keys a page by path and query, not by its fragment', () => {
    assert.equal(pageKey(new URL('http://h/spend?days=7#breakdown')), '/spend?days=7');
  });
});

describe('scrollPlan', () => {
  const u = (s: string) => new URL(s, 'http://h');
  test('a new page starts at its top, or at the part its address names', () => {
    assert.deepEqual(scrollPlan('push', u('/'), u('/spend'), undefined), { to: 'top' });
    assert.deepEqual(scrollPlan('push', u('/'), u('/spend#breakdown'), undefined), { to: 'hash', id: 'breakdown' });
  });
  test('a filter on the same page keeps the reader where they are', () => {
    assert.deepEqual(scrollPlan('push', u('/spend'), u('/spend?days=7'), undefined), { to: 'stay' });
    assert.deepEqual(scrollPlan('replace', u('/spend'), u('/spend'), undefined), { to: 'stay' });
  });
  test('back and forward return to where the page was left', () => {
    assert.deepEqual(scrollPlan('pop', u('/limits'), u('/findings'), 240), { to: 'saved', y: 240 });
    assert.deepEqual(scrollPlan('pop', u('/limits'), u('/findings'), undefined), { to: 'top' });
  });
});
