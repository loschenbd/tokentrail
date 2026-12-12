// The welcome page: an animated ASCII trail map, then the setup checklist.
// Both start on each page the router swaps in that has them (page.ts).
import { onPage } from './page.js';

type Step = { type: string; r: number; c: number; ch?: string; text?: string; pr?: string };

function trailMap(): (() => void) | void {
  const found = document.querySelector<HTMLElement>('[data-trail-map]');
  if (!found) return;
  const root: HTMLElement = found;

  // ═══════════════════════════════════════════════════════════════════
  //  GEOGRAPHY: 78 × 22  (lifted from user-supplied HTML — do not edit)
  // ═══════════════════════════════════════════════════════════════════
  const BG = [
    "♣♣♣ ♣♣♣  ♣♣♣   ♣♣  ▲  ▲ ▲                        ▲  ▲ ▲  ▲▲   ▲▲▲  ▲ ▲▲",
    "♣♣♣♣♣♣♣ ♣♣♣♣  ♣♣♣  ▲▲  ▲▲         · · ·           ▲▲ ▲▲▲  ▲▲   ▲▲▲▲ ▲▲▲",
    " ♣♣♣♣♣♣ ♣♣♣♣  ♣♣   ▲▲▲  ▲         · · · ·          ▲▲▲ ▲▲   ▲    ▲▲▲▲ ▲▲",
    "  ♣♣♣♣♣  ♣♣♣  ♣♣    ▲▲            · · · ·                              ▲  ",
    "   ♣♣♣♣  ♣♣♣  ♣      ▲            · · · ·                                 ",
    "    ♣♣♣   ♣♣          ▲           · · · · ·         ≈ ≈ ≈ ≈               ",
    "     ♣♣   ♣            ·          · · · · ·        ≈ ≈ ≈ ≈ ≈ ≈            ",
    "      ♣               · ·        · · · · · ·      ≈ ≈ ≈   ≈ ≈ ≈ ≈",
    "                      · · ·     · · · · · · ·   ≈ ≈ ≈       ≈ ≈ ≈ ≈",
    "   ♣ ♣                · · · ·  · · · · · ·     ≈ ≈ ≈ ≈         ≈ ≈ ≈",
    "  ♣♣ ♣♣               · · · · · · · · ·       ≈ ≈ ≈ ≈ ≈          ≈ ≈ ≈",
    "   ♣♣ ♣                · · · · · · · ·       ≈ ≈ ≈ ≈ ≈ ≈            ≈",
    "    ♣♣                  · · · · · · ·       ≈ ≈ ≈ ≈ ≈ ≈ ≈",
    "     ♣                   · · · · · ·       ≈ ≈ ≈ ≈ ≈",
    "                          · · · · ·       ≈ ≈ ≈ ≈ ≈                       ",
    "  ∿ ∿ ∿ ∿                  · · · ·       ≈ ≈ ≈                  ~ ~ ~ ~   ",
    " ∿ ∿ ∿ ∿ ∿ ∿               · · ·                              ~ ~ ~ ~ ~ ~ ",
    "  ∿ ∿ ∿ ∿ ∿ ∿               · ·                              ~ ~ ~ ~ ~ ~  ",
    "   ∿ ∿ ∿ ∿ ∿                 ·             ▲ ▲             ~ ~ ~ ~ ~ ~    ",
    "    ∿ ∿ ∿ ∿                              ▲ ▲ ▲ ▲         ~ ~ ~ ~ ~ ~      ",
    "     ∿ ∿ ∿                             ▲ ▲ ▲ ▲ ▲ ▲     ~ ~ ~ ~ ~         ",
    "      ∿ ∿                            ▲ ▲ ▲ ▲ ▲ ▲ ▲ ▲ ~ ~ ~ ~             ",
  ];

  // ── TRAIL (lifted from user-supplied HTML — do not edit) ─────────────
  const TRAIL: Step[] = [
    {type:'label', r:11, c:0, text:'project*'},
    {type:'path',  r:11, c:8, ch:'─'},
    {type:'path',  r:11, c:9, ch:'─'},
    {type:'coin',  r:11, c:10},
    {type:'cost',  r:10, c:8,  text:'$12'},
    {type:'path',  r:11, c:11, ch:'─'},
    {type:'path',  r:11, c:12, ch:'─'},
    {type:'path',  r:11, c:13, ch:'─'},
    {type:'branch',r:11, c:14, ch:'┬'},
    {type:'path',  r:10, c:14, ch:'│'},
    {type:'path',  r:9,  c:14, ch:'│'},
    {type:'path',  r:8,  c:14, ch:'╱'},
    {type:'path',  r:7,  c:15, ch:'─'},
    {type:'coin',  r:7,  c:16},
    {type:'path',  r:6,  c:18, ch:'─'},
    {type:'coin',  r:6,  c:19},
    {type:'cost',  r:5,  c:17, text:'$47'},
    {type:'path',  r:5,  c:22, ch:'╱'},
    {type:'merge', r:4,  c:23, pr:'#1'},
    {type:'path',  r:11, c:14, ch:'─'},
    {type:'path',  r:11, c:15, ch:'─'},
    {type:'coin',  r:11, c:16},
    {type:'cost',  r:12, c:14, text:'$35'},
    {type:'path',  r:11, c:19, ch:'─'},
    {type:'path',  r:11, c:20, ch:'─'},
    {type:'branch',r:11, c:21, ch:'┼'},
    {type:'path',  r:12, c:21, ch:'│'},
    {type:'path',  r:13, c:21, ch:'╲'},
    {type:'path',  r:14, c:22, ch:'─'},
    {type:'coin',  r:14, c:23},
    {type:'path',  r:14, c:26, ch:'─'},
    {type:'coin',  r:14, c:27},
    {type:'cost',  r:13, c:25, text:'$32'},
    {type:'path',  r:15, c:28, ch:'╲'},
    {type:'path',  r:16, c:29, ch:'─'},
    {type:'coin',  r:16, c:30},
    {type:'cost',  r:15, c:29, text:'$18'},
    {type:'path',  r:16, c:33, ch:'─'},
    {type:'merge', r:17, c:34, pr:'#2,3'},
    {type:'path',  r:11, c:22, ch:'─'},
    {type:'path',  r:11, c:23, ch:'─'},
    {type:'coin',  r:11, c:24},
    {type:'path',  r:11, c:27, ch:'─'},
    {type:'path',  r:11, c:28, ch:'─'},
    {type:'coin',  r:11, c:29},
    {type:'path',  r:11, c:32, ch:'─'},
    {type:'path',  r:11, c:33, ch:'─'},
    {type:'branch',r:11, c:34, ch:'┬'},
    {type:'path',  r:10, c:34, ch:'│'},
    {type:'path',  r:9,  c:34, ch:'╱'},
    {type:'path',  r:8,  c:35, ch:'─'},
    {type:'coin',  r:8,  c:36},
    {type:'cost',  r:7,  c:35, text:'$24'},
    {type:'path',  r:7,  c:39, ch:'╱'},
    {type:'merge', r:6,  c:40, pr:'#4'},
    {type:'path',  r:11, c:35, ch:'─'},
    {type:'path',  r:11, c:36, ch:'─'},
    {type:'coin',  r:11, c:37},
    {type:'cost',  r:12, c:36, text:'$14'},
    {type:'path',  r:11, c:40, ch:'─'},
    {type:'path',  r:11, c:41, ch:'─'},
    {type:'coin',  r:11, c:42},
    {type:'path',  r:11, c:45, ch:'─'},
    {type:'path',  r:11, c:46, ch:'─'},
    {type:'branch',r:11, c:47, ch:'┼'},
    {type:'path',  r:12, c:47, ch:'│'},
    {type:'path',  r:13, c:47, ch:'╲'},
    {type:'path',  r:14, c:48, ch:'─'},
    {type:'coin',  r:14, c:49},
    {type:'path',  r:14, c:52, ch:'─'},
    {type:'coin',  r:14, c:53},
    {type:'cost',  r:13, c:51, text:'$83'},
    {type:'anom',  r:13, c:55, text:'!'},
    {type:'path',  r:15, c:54, ch:'╲'},
    {type:'path',  r:16, c:55, ch:'─'},
    {type:'coin',  r:16, c:56},
    {type:'cost',  r:15, c:55, text:'$61'},
    {type:'path',  r:16, c:59, ch:'─'},
    {type:'merge', r:17, c:60, pr:'#6,7'},
    {type:'path',  r:11, c:48, ch:'─'},
    {type:'path',  r:11, c:49, ch:'─'},
    {type:'coin',  r:11, c:50},
    {type:'path',  r:11, c:53, ch:'─'},
    {type:'path',  r:11, c:54, ch:'─'},
    {type:'coin',  r:11, c:55},
    {type:'path',  r:11, c:58, ch:'─'},
    {type:'path',  r:11, c:59, ch:'─'},
    {type:'branch',r:11, c:60, ch:'┬'},
    {type:'path',  r:10, c:60, ch:'│'},
    {type:'path',  r:9,  c:60, ch:'╱'},
    {type:'path',  r:8,  c:61, ch:'─'},
    {type:'coin',  r:8,  c:62},
    {type:'path',  r:7,  c:65, ch:'╱'},
    {type:'path',  r:6,  c:66, ch:'─'},
    {type:'coin',  r:6,  c:67},
    {type:'cost',  r:5,  c:66, text:'$29'},
    {type:'path',  r:5,  c:70, ch:'─'},
    {type:'coin',  r:5,  c:71},
    {type:'cost',  r:4,  c:70, text:'$74'},
    {type:'anom',  r:4,  c:68, text:'!'},
    {type:'path',  r:4,  c:74, ch:'╱'},
    {type:'merge', r:3,  c:75, pr:'#9,11'},
    {type:'path',  r:11, c:61, ch:'─'},
    {type:'path',  r:11, c:62, ch:'─'},
    {type:'coin',  r:11, c:63},
    {type:'path',  r:11, c:66, ch:'─'},
    {type:'path',  r:11, c:67, ch:'─'},
    {type:'coin',  r:11, c:68},
    {type:'path',  r:11, c:71, ch:'─'},
    {type:'path',  r:11, c:72, ch:'─'},
    {type:'path',  r:11, c:73, ch:'─'},
    {type:'path',  r:11, c:74, ch:'─'},
    {type:'path',  r:11, c:75, ch:'─'},
    {type:'path',  r:11, c:76, ch:'─'},
    {type:'path',  r:11, c:77, ch:'─'},
    {type:'trophy', r:9,  c:78, text:'⚑'},
    {type:'trophy', r:10, c:78, text:'|'},
    {type:'trophy', r:11, c:78, text:'|'},
    {type:'cost',  r:12, c:68, text:'total:$429'},
    {type:'label',  r:13, c:73, text:'v1.0✓'},
  ];

  // ─── BUILD FRAME ──────────────────────────────────────────────────────
  function baseGrid(): string[][] {
    return BG.map(l => l.padEnd(80, ' ').split(''));
  }
  function buildFrame(visible: number, flash: boolean): { html: string; mergedCount: number; anomCount: number } {
    const grid = baseGrid();
    let mergedCount = 0, anomCount = 0;
    for (let i = 0; i < visible && i < TRAIL.length; i++) {
      const s = TRAIL[i];
      const f = flash ? 'F' : 'N';
      if (s.type === 'coin') {
        if (s.c > 0)    grid[s.r][s.c-1] = `\x01CL${f}\x01`;
        grid[s.r][s.c]  = `\x01CM${f}\x01`;
        if (s.c+1 < 80) grid[s.r][s.c+1] = `\x01CR${f}\x01`;
      } else if (s.type === 'path') {
        grid[s.r][s.c] = `\x01PA${s.ch}\x01`;
      } else if (s.type === 'branch') {
        grid[s.r][s.c] = `\x01BR${s.ch}\x01`;
      } else if (s.type === 'label') {
        const text = s.text ?? '';
        for (let ci = 0; ci < text.length && s.c+ci < 80; ci++)
          grid[s.r][s.c+ci] = `\x01LA${text[ci]}\x01`;
      } else if (s.type === 'cost') {
        const text = s.text ?? '';
        for (let ci = 0; ci < text.length && s.c+ci < 80; ci++)
          grid[s.r][s.c+ci] = `\x01CO${text[ci]}\x01`;
      } else if (s.type === 'anom') {
        grid[s.r][s.c] = `\x01AN${s.text}\x01`;
        anomCount++;
      } else if (s.type === 'trophy') {
        const glyph = flash ? 'TF' : 'TN';
        const text = s.text ?? '';
        for (let ci = 0; ci < text.length && s.c+ci < 80; ci++)
          grid[s.r][s.c+ci] = `\x01${glyph}${text[ci]}\x01`;
      } else if (s.type === 'merge') {
        grid[s.r][s.c] = `\x01ME${f}X\x01`;
        const pr = s.pr || '';
        for (let ci = 0; ci < pr.length && s.c+2+ci < 80; ci++)
          grid[s.r][s.c+2+ci] = `\x01LA${pr[ci]}\x01`;
        mergedCount++;
      }
    }
    const lines = grid.map(row => {
      let line = row.join('')
        .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
      line = line.replace(/▲/g, '<span class="mtn">▲</span>');
      line = line.replace(/♣/g, '<span class="tree">♣</span>');
      line = line.replace(/≈/g, '<span class="water">≈</span>');
      line = line.replace(/·/g, '<span class="plain">·</span>');
      line = line.replace(/∿/g, '<span class="marsh">∿</span>');
      line = line.replace(/~/g, '<span class="sand">~</span>');
      line = line.replace(/\x01CL(.)\x01/g, (_, f) =>
        `<span class="${f==='F'?'spark-rim':'tok-rim'}">(</span>`);
      line = line.replace(/\x01CM(.)\x01/g, (_, f) =>
        `<span class="${f==='F'?'spark-face':'tok-face'}">⊙</span>`);
      line = line.replace(/\x01CR(.)\x01/g, (_, f) =>
        `<span class="${f==='F'?'spark-rim':'tok-rim'}">)</span>`);
      line = line.replace(/\x01PA(.)\x01/g, (_, ch) => `<span class="path">${ch}</span>`);
      line = line.replace(/\x01BR(.)\x01/g, (_, ch) => `<span class="branch">${ch}</span>`);
      line = line.replace(/\x01LA(.)\x01/g, (_, ch) => `<span class="tm-label">${ch}</span>`);
      line = line.replace(/\x01CO(.)\x01/g, (_, ch) => `<span class="cost-tag">${ch}</span>`);
      line = line.replace(/\x01AN(.)\x01/g, (_, ch) => `<span class="anom">${ch}</span>`);
      line = line.replace(/\x01TF(.)\x01/g, (_, ch) => `<span class="trophy-flash">${ch}</span>`);
      line = line.replace(/\x01TN(.)\x01/g, (_, ch) => `<span class="trophy">${ch}</span>`);
      line = line.replace(/\x01ME(.)(.)\x01/g, (_, f, ch) => {
        if (ch === ' ') return ' ';
        if (ch === 'X') return `<span class="merged" style="font-size:1.4em;line-height:1;vertical-align:middle">X</span>`;
        return `<span class="merged">${ch}</span>`;
      });
      return line;
    });
    return { html: lines.join('\n'), mergedCount, anomCount };
  }

  // ─── DOM hooks (scoped to root) ──────────────────────────────────────
  // The renderer always emits these; textContent takes strings, so counts go
  // through String() below.
  const el = root.querySelector('#ascii')!;
  const prsEl = root.querySelector('#prs')!;
  const anomEl = root.querySelector('#anom-count')!;
  const anomSubEl = root.querySelector('#anom-sub')!;
  const costTodayEl = root.querySelector('#cost-today')!;
  const costSubEl = root.querySelector('#cost-sub')!;
  const sessCountEl = root.querySelector('#sess-count')!;

  // ─── Clipboard CTA ────────────────────────────────────────────────────
  root.querySelectorAll('[data-copy]').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.preventDefault();
      const text = btn.getAttribute('data-copy') || '';
      try { await navigator.clipboard.writeText(text); } catch (_) { /* no-op */ }
      const original = btn.innerHTML;
      btn.classList.add('copied', 'btn-copied');
      btn.innerHTML = '<span class="copied-label">Copied!</span>';
      setTimeout(() => {
        btn.classList.remove('copied', 'btn-copied');
        btn.innerHTML = original;
      }, 1200);
    });
  });

  // ─── ANIMATION ────────────────────────────────────────────────────────
  // The loop is bounded and visibility-aware: it pauses while the tab is
  // hidden and settles on the final frame after MAX_CYCLES reveals, so a
  // tab left open doesn't rebuild 80×22 spans every 100ms forever.
  let step = 0, phase = 'reveal', cycles = 0;
  let mapTimer: ReturnType<typeof setTimeout> | null = null;
  let statsTimer: ReturnType<typeof setInterval> | null = null;
  let settled = false;
  const STEP_MS = 100, HOLD_MS = 2400, FLASH_MS = 220, RESET_MS = 1100;
  const MAX_CYCLES = 3;

  function renderFinalFrame() {
    const { html, mergedCount, anomCount } = buildFrame(TRAIL.length, false);
    el.innerHTML = html;
    prsEl.textContent = String(mergedCount);
    anomEl.textContent = String(anomCount);
    anomSubEl.textContent = '1 hot_session · 1 spike_day';
  }

  function settle() {
    settled = true;
    if (mapTimer) { clearTimeout(mapTimer); mapTimer = null; }
    if (statsTimer) { clearInterval(statsTimer); statsTimer = null; }
    renderFinalFrame();
    costTodayEl.textContent = '$74.30';
    costSubEl.textContent = 'of $429 total · all time';
    // Stops the infinite CSS pulses (.anom, .trophy-flash) too.
    root.classList.add('settled');
  }

  function tick(): void {
    let delay: number;
    if (phase === 'reveal') {
      const { html, mergedCount, anomCount } = buildFrame(step, false);
      el.innerHTML = html;
      prsEl.textContent = String(mergedCount);
      anomEl.textContent = anomCount ? String(anomCount) : '—';
      anomSubEl.textContent = anomCount === 2 ? '1 hot_session · 1 spike_day' : anomCount === 1 ? '1 active' : 'none detected';
      step++;
      if (step > TRAIL.length) { phase = 'hold'; delay = HOLD_MS; }
      else delay = STEP_MS;
    } else if (phase === 'hold') {
      cycles++;
      if (cycles >= MAX_CYCLES) { settle(); return; }
      const { html, mergedCount, anomCount } = buildFrame(TRAIL.length, true);
      el.innerHTML = html; prsEl.textContent = String(mergedCount);
      anomEl.textContent = String(anomCount);
      phase = 'flash'; delay = FLASH_MS;
    } else if (phase === 'flash') {
      const { html, mergedCount } = buildFrame(TRAIL.length, false);
      el.innerHTML = html; prsEl.textContent = String(mergedCount);
      phase = 'flash2'; delay = FLASH_MS;
    } else if (phase === 'flash2') {
      const { html, mergedCount } = buildFrame(TRAIL.length, true);
      el.innerHTML = html; prsEl.textContent = String(mergedCount);
      phase = 'reset'; delay = FLASH_MS;
    } else {
      const { html } = buildFrame(0, false);
      el.innerHTML = html; prsEl.textContent = '0';
      anomEl.textContent = '—'; anomSubEl.textContent = 'active';
      step = 0; phase = 'reveal'; delay = RESET_MS;
    }
    mapTimer = setTimeout(tick, delay);
  }

  // ─── STATS animation ──────────────────────────────────────────────────
  let costToday = 0, sessToday = 4;
  costTodayEl.textContent = '—';
  sessCountEl.textContent = String(sessToday);
  function tickStats(): void {
    costToday = Math.min(74.30, costToday + (Math.random() * 0.25 + 0.08));
    if (Math.random() < 0.012) sessToday++;
    costTodayEl.textContent = '$' + costToday.toFixed(2);
    costSubEl.textContent = 'of $429 total · all time';
    sessCountEl.textContent = String(sessToday);
  }

  function pause() {
    if (mapTimer) { clearTimeout(mapTimer); mapTimer = null; }
    if (statsTimer) { clearInterval(statsTimer); statsTimer = null; }
  }
  function resume() {
    if (!mapTimer) mapTimer = setTimeout(tick, STEP_MS);
    if (!statsTimer) statsTimer = setInterval(tickStats, 700);
  }

  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const stop = new AbortController();
  if (reduced) {
    settle();
  } else {
    tick();
    statsTimer = setInterval(tickStats, 700);
    document.addEventListener('visibilitychange', () => {
      if (settled) return;
      if (document.hidden) pause();
      else resume();
    }, { signal: stop.signal });
  }
  // The page is going: so does the animation.
  return () => {
    settled = true;
    pause();
    stop.abort();
  };
}

function setupChecklist(): void {
  const found = document.querySelector<HTMLElement>('[data-tt-setup]');
  if (!found) return;
  const root: HTMLElement = found;

  const ACTION_URLS: Record<string, string> = {
    menubarApp: '/api/setup/menubar-app',
    daemon: '/api/setup/daemon',
    skills: '/api/setup/skills',
  };

  const SHOW_COMMANDS: Record<string, string> = {
    hook: 'tokentrail install-hook --repo /path/to/your/repo',
  };

  function setRowState(key: string, state: string): void {
    const row = root.querySelector(`[data-row="${key}"]`);
    if (!row) return;
    row.setAttribute('data-state', state);
  }

  function clearError(key: string): void {
    const slot = root.querySelector(`[data-error="${key}"]`);
    if (slot) slot.textContent = '';
  }

  function setError(key: string, msg: string): void {
    const slot = root.querySelector(`[data-error="${key}"]`);
    if (slot) slot.textContent = msg;
  }

  function applyStatus(status: Record<string, boolean> | undefined): void {
    if (!status) return;
    for (const key of Object.keys(status)) {
      setRowState(key, status[key] ? 'ok' : 'pending');
      // Hide the action button on rows that are now OK.
      const row = root.querySelector(`[data-row="${key}"]`);
      if (row && status[key]) {
        const btn = row.querySelector('.tt-action, .tt-show');
        if (btn) btn.remove();
      }
    }
  }

  root.addEventListener('click', async (e) => {
    const target = e.target;
    if (!(target instanceof HTMLElement)) return;

    if (target instanceof HTMLButtonElement && target.matches('.tt-action')) {
      const key = target.getAttribute('data-action') ?? '';
      const url = ACTION_URLS[key];
      if (!url) return;
      clearError(key);
      target.disabled = true;
      const originalText = target.textContent;
      target.textContent = 'Running…';
      try {
        const res = await fetch(url, { method: 'POST' });
        const body: { ok: boolean; error?: string; status?: Record<string, boolean> } = await res.json();
        if (!body.ok) {
          setError(key, body.error || 'failed');
          target.disabled = false;
          target.textContent = originalText;
          return;
        }
        applyStatus(body.status);
      } catch (err) {
        setError(key, err instanceof Error && err.message ? err.message : String(err));
        target.disabled = false;
        target.textContent = originalText;
      }
    } else if (target.matches('.tt-show')) {
      const key = target.getAttribute('data-show') ?? '';
      const cmd = SHOW_COMMANDS[key];
      if (!cmd) return;
      const row = target.closest('.tt-row');
      if (!row) return;
      const existing = row.querySelector('.tt-cmd');
      if (existing) { existing.remove(); return; }
      const codeEl = document.createElement('code');
      codeEl.className = 'tt-cmd';
      codeEl.textContent = cmd;
      row.appendChild(codeEl);
    }
  });
}

onPage(() => {
  const stopMap = trailMap();
  setupChecklist();
  return stopMap;
});
