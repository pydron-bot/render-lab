/**
 * The panel: presets, live stats, and a row per control with an ⓘ that
 * opens what the technique is, where it's used and what it costs.
 */
import { GROUPS, PRESETS, type Control, type Settings } from './features';

const COST_COLOUR: Record<string, string> = { free: '#5fd38a', low: '#9ad35f', medium: '#e6c34a', high: '#ef8a3c', 'very high': '#ef4c4c' };

export interface Ui {
  setStats(html: string): void;
  /** Which renderer backend is running (WebGPU, or WebGL 2 as WebGPURenderer's fallback). */
  setBackend(name: string, why: string): void;
  setActivePreset(name: string): void;
  refresh(): void;
}

/** Phones (either way up) and small windows. */
const SMALL = '(max-width: 760px), (pointer: coarse) and (max-height: 500px)';

export function buildUi(
  s: Settings,
  onChange: (key: string) => void,
  onPreset: (name: string) => void,
  onDiagnostics?: () => void,
  onBenchmark?: () => void,
  onTouchPadToggle?: () => boolean,
  touchPadInitial = false,
  onAudioToggle?: () => boolean,
): Ui {
  const style = document.createElement('style');
  style.textContent = `
    #td-bar { position: fixed; left: 0; top: 0; right: 0; display: flex; flex-wrap: wrap; gap: 6px 8px; align-items: center;
      /* Clear of the notch and rounded corners (the page covers the whole screen: viewport-fit=cover). */
      padding: max(8px, env(safe-area-inset-top)) max(10px, env(safe-area-inset-right)) 8px max(10px, env(safe-area-inset-left));
      font: 12px/1.3 system-ui, sans-serif; color: #e8edf3; background: linear-gradient(#0009, #0000); pointer-events: none; z-index: 3; }
    #td-bar > * { pointer-events: auto; }
    #td-title { font-weight: 700; letter-spacing: .04em; margin-right: 4px; }
    #td-ver { font: 600 10px/1 ui-monospace, monospace; color: #c8d6e5; background: #0007; border: 1px solid #ffffff1c; border-radius: 4px; padding: 3px 5px; flex: none; }
    #td-backend { font: 700 10px/1 ui-monospace, monospace; border-radius: 4px; padding: 3px 5px; color: #10161d; background: #7fb6ff; letter-spacing: 0; }
    #td-backend.gl { background: #e6c34a; }
    #td-stats { font: 11px/1.35 ui-monospace, monospace; background: #0008; border-radius: 6px; padding: 4px 8px; white-space: nowrap;
      min-width: 0; overflow: hidden; text-overflow: ellipsis; }
    #td-touch-toggle { margin-left: auto; flex: none; }
    #td-audio-toggle { flex: none; }
    #td-toggle { flex: none; }
    #td-stats { cursor: pointer; }
    #td-stats:not(.full) .td-tap { display: none; }
    #td-stats.full { white-space: normal; }
    .td-btn { background: #1d2733cc; color: #e8edf3; border: 1px solid #ffffff2a; border-radius: 6px; padding: 5px 9px; font: inherit; cursor: pointer; }
    .td-btn:hover { background: #2a394acc; }
    .td-btn.on { background: #2f6fbf; border-color: #7fb6ff; }
    #td-reset, #td-diag-open, #td-bench-open { display: block; width: 100%; margin: 12px 0 4px; padding: 10px; }
    #td-presets { display: flex; gap: 4px; flex-wrap: nowrap; }
    #td-presets .td-btn { flex: none; }
    #td-panel { position: fixed; right: 0; top: 0; bottom: 0; width: 360px; overflow-y: auto; z-index: 2;
      padding: 56px max(10px, env(safe-area-inset-right)) max(24px, env(safe-area-inset-bottom)) 10px;
      background: #0e141bdd; backdrop-filter: blur(6px); color: #dfe6ee; font: 13px/1.35 system-ui, sans-serif; box-sizing: border-box; }
    #td-panel.hidden { display: none; }
    .td-group { margin: 10px 0 4px; }
    .td-group > summary { cursor: pointer; font-weight: 700; color: #9fd0ff; padding: 6px 2px; list-style: none; }
    .td-group > summary::before { content: '▸ '; }
    .td-group[open] > summary::before { content: '▾ '; }
    .td-row { display: grid; grid-template-columns: 1fr auto 24px; gap: 6px; align-items: center; padding: 5px 4px; border-top: 1px solid #ffffff12; }
    .td-row label { cursor: pointer; }
    .td-row input[type=range] { width: 120px; }
    .td-row select { background: #1d2733; color: #e8edf3; border: 1px solid #ffffff2a; border-radius: 4px; padding: 2px 4px; font: inherit; max-width: 140px; }
    .td-info-btn { width: 22px; height: 22px; border-radius: 50%; border: 1px solid #ffffff40; background: transparent; color: #9fd0ff; cursor: pointer; font: 12px system-ui; padding: 0; }
    .td-info { grid-column: 1 / -1; display: none; background: #ffffff0d; border-radius: 6px; padding: 8px 10px; font-size: 12.5px; color: #c8d2dd; }
    .td-info.open { display: block; }
    .td-info b { color: #e8edf3; }
    .td-cost { display: inline-block; border-radius: 4px; padding: 0 6px; color: #10161d; font-weight: 700; font-size: 11px; margin-right: 4px; }
    .td-val { font: 11px ui-monospace, monospace; color: #9aa7b4; min-width: 34px; text-align: right; display: inline-block; }
    #td-help { font-size: 12px; color: #9aa7b4; padding: 2px 4px 8px; }
    /* Phones and small windows: row 1 is the presets and the settings button (never pushed off screen), row 2 the
       backend and a short line of stats (fps, ms, cpu, gpu; tap for the rest). */
    @media ${SMALL} {
      #td-bar { gap: 6px; }
      #td-title { display: none; }
      #td-ver { order: 3; font-size: 10px; padding: 3px 4px; }
      #td-presets { order: 1; gap: 3px; }
      #td-presets .td-btn { padding: 5px 7px; }
      #td-touch-toggle { order: 2; margin-left: auto; }
      #td-audio-toggle { order: 2; margin-left: 0; }
      #td-toggle { order: 2; margin-left: 0; }
      #td-backend { order: 3; }
      #td-stats { order: 4; font-size: 10px; flex: 0 1 auto; max-width: calc(100% - 120px); cursor: pointer; }
      #td-stats:not(.full) .td-more { display: none; }
      #td-stats.full { white-space: normal; }
      #td-toggle .td-label, #td-touch-toggle .td-label, #td-audio-toggle .td-label { display: none; }
    }
    /* Narrow portrait phones (360–440 px): keep all 5 presets + move-pad + settings cleanly on row 1. */
    @media (max-width: 440px) {
      #td-bar { gap: 4px; font-size: 11px; }
      #td-presets { gap: 2px; }
      #td-presets .td-btn { padding: 4px 5px; }
      #td-touch-toggle, #td-audio-toggle, #td-toggle { padding: 4px 5px; }
    }
    /* Portrait phones: the panel is a sheet over the bottom half. */
    @media (max-width: 760px) {
      #td-panel { width: 100%; top: auto; height: 52vh; padding-top: 10px; border-radius: 12px 12px 0 0;
        padding-left: max(10px, env(safe-area-inset-left)); }
    }
    /* Landscape phones: too short for a sheet, so a side panel under the bar. */
    @media (orientation: landscape) and (max-height: 500px) {
      #td-panel { width: min(360px, 52vw); height: auto; top: 0; border-radius: 0; padding-top: calc(max(8px, env(safe-area-inset-top)) + 48px); }
    }`;
  document.head.appendChild(style);

  const bar = document.createElement('div');
  bar.id = 'td-bar';
  bar.innerHTML = `<span id="td-title">RENDER LAB</span><span id="td-ver" title="Render Lab version">v${__APP_VERSION__}</span><span id="td-backend" title="Starting the renderer…">…</span><div id="td-presets"></div><span id="td-stats" title="Click for the GPU time per section"></span>`;
  document.body.appendChild(bar);
  const presets = bar.querySelector('#td-presets')!;
  const presetBtns: HTMLButtonElement[] = [];
  for (const name of Object.keys(PRESETS)) {
    const b = document.createElement('button');
    b.className = 'td-btn';
    b.textContent = name;
    b.onclick = () => {
      onPreset(name);
      presetBtns.forEach((x) => x.classList.toggle('on', x === b));
    };
    presets.appendChild(b);
    presetBtns.push(b);
  }
  const toggle = document.createElement('button');
  toggle.className = 'td-btn';
  toggle.id = 'td-toggle';
  toggle.innerHTML = '☰<span class="td-label"> Settings</span>';
  toggle.title = 'Settings';
  bar.appendChild(toggle);
  if (onTouchPadToggle) {
    const tBtn = document.createElement('button');
    tBtn.className = 'td-btn' + (touchPadInitial ? ' on' : '');
    tBtn.id = 'td-touch-toggle';
    tBtn.innerHTML = '🕹<span class="td-label"> Move pad</span>';
    tBtn.title = 'Show / hide on-screen touch movement joystick & up/down controls';
    tBtn.onclick = () => {
      const shown = onTouchPadToggle();
      tBtn.classList.toggle('on', shown);
    };
    bar.insertBefore(tBtn, toggle);
  }
  if (onAudioToggle) {
    const aBtn = document.createElement('button');
    aBtn.className = 'td-btn';
    aBtn.id = 'td-audio-toggle';
    aBtn.innerHTML = '🔇<span class="td-label"> Audio</span>';
    aBtn.title = 'Toggle procedural spatial soundscape (wind, stream rapids, lake waves, campfire & rain)';
    aBtn.onclick = () => {
      const on = onAudioToggle();
      aBtn.classList.toggle('on', on);
      aBtn.innerHTML = `${on ? '🔊' : '🔇'}<span class="td-label"> Audio</span>`;
    };
    bar.insertBefore(aBtn, toggle);
  }

  const panel = document.createElement('div');
  panel.id = 'td-panel';
  const small = window.matchMedia(SMALL).matches;
  if (small) panel.classList.add('hidden');
  toggle.onclick = () => panel.classList.toggle('hidden');
  panel.innerHTML = `<div id="td-help">Flip anything and watch the image and the numbers up top. Tap ⓘ for what a technique is, where games use it and what it costs.<br><span style="opacity:.85">Move: left-drag orbit at cursor · right-drag pan · double-click focus · WASD/Arrows fly · Q/E up/down · Shift boost · R reset · G gust · F push ragdoll (click character)<br>Touch: left joystick move · right ▲/▼ up/down · ↺ reset · 1-finger orbit · 2-finger pinch/pan</span></div>`;
  document.body.appendChild(panel);

  const refreshers: (() => void)[] = [];
  for (const g of GROUPS) {
    const det = document.createElement('details');
    det.className = 'td-group';
    det.open = !small || g.name === 'Scene';
    det.innerHTML = `<summary>${g.name}</summary>`;
    for (const c of g.controls) det.appendChild(row(c));
    panel.appendChild(det);
  }
  const reset = document.createElement('button');
  reset.className = 'td-btn';
  reset.id = 'td-reset';
  reset.textContent = 'Reset everything to defaults';
  reset.onclick = () => {
    onPreset('defaults');
    presetBtns.forEach((x) => x.classList.remove('on'));
  };
  panel.appendChild(reset);
  if (onDiagnostics) {
    const diag = document.createElement('button');
    diag.className = 'td-btn';
    diag.id = 'td-diag-open';
    diag.textContent = 'Diagnostics: what is the frame spending its time on?';
    diag.onclick = () => onDiagnostics();
    panel.appendChild(diag);
  }
  if (onBenchmark) {
    const bench = document.createElement('button');
    bench.className = 'td-btn';
    bench.id = 'td-bench-open';
    bench.textContent = 'Benchmark: run standard preset & scene suite';
    bench.onclick = () => onBenchmark();
    panel.appendChild(bench);
  }

  function row(c: Control): HTMLElement {
    const r = document.createElement('div');
    r.className = 'td-row';
    const id = `td-${c.key}`;
    const label = document.createElement('label');
    label.htmlFor = id;
    label.textContent = c.label;
    let input: HTMLElement;
    if (c.kind === 'toggle') {
      const i = document.createElement('input');
      i.type = 'checkbox';
      i.id = id;
      i.onchange = () => { s[c.key] = i.checked; onChange(c.key); };
      refreshers.push(() => { i.checked = !!s[c.key]; });
      input = i;
    } else if (c.kind === 'action') {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.id = id;
      btn.className = 'td-btn';
      btn.style.cssText = 'padding:3px 9px;font-size:11px;border-color:rgba(127,182,255,.45);';
      btn.textContent = c.actionLabel ?? 'Trigger';
      btn.onclick = () => onChange(c.key);
      input = btn;
    } else if (c.kind === 'select') {
      const sel = document.createElement('select');
      sel.id = id;
      for (const o of c.options!) {
        const op = document.createElement('option');
        op.value = op.textContent = o;
        sel.appendChild(op);
      }
      sel.onchange = () => { s[c.key] = sel.value; onChange(c.key); };
      refreshers.push(() => { sel.value = String(s[c.key]); });
      input = sel;
    } else {
      const wrap = document.createElement('span');
      const i = document.createElement('input');
      i.type = 'range';
      i.id = id;
      i.min = String(c.min); i.max = String(c.max); i.step = String(c.step);
      const val = document.createElement('span');
      val.className = 'td-val';
      const show = () => { val.textContent = c.key === 'hour' ? fmtHour(Number(s[c.key])) : Number(s[c.key]).toFixed(2); };
      i.oninput = () => { s[c.key] = Number(i.value); show(); onChange(c.key); };
      refreshers.push(() => { i.value = String(s[c.key]); show(); });
      wrap.append(i, val);
      input = wrap;
    }
    const ib = document.createElement('button');
    ib.className = 'td-info-btn';
    ib.textContent = 'i';
    ib.title = 'What is this?';
    const info = document.createElement('div');
    info.className = 'td-info';
    const cost = c.cost ? `<span class="td-cost" style="background:${COST_COLOUR[c.cost]}">cost: ${c.cost}</span>${c.costWhy ?? ''}` : '';
    info.innerHTML = `${c.what}${c.seen ? `<br><br><b>Seen in:</b> ${c.seen}` : ''}${cost ? `<br><br>${cost}` : ''}`;
    ib.onclick = () => info.classList.toggle('open');
    r.append(label, input, ib, info);
    return r;
  }

  const stats = bar.querySelector('#td-stats') as HTMLElement;
  stats.onclick = () => stats.classList.toggle('full');
  const backend = bar.querySelector('#td-backend') as HTMLElement;
  const ui: Ui = {
    setStats(html) { stats.innerHTML = html; },
    setBackend(name, why) {
      backend.textContent = name;
      backend.title = why;
      backend.classList.toggle('gl', name !== 'WebGPU');
    },
    setActivePreset(name) {
      presetBtns.forEach((x) => x.classList.toggle('on', x.textContent === name));
    },
    refresh() { for (const f of refreshers) f(); },
  };
  ui.refresh();
  return ui;
}

function fmtHour(h: number): string {
  const hh = Math.floor(h) % 24, mm = Math.floor((h - Math.floor(h)) * 60);
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}
