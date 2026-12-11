/**
 * The panel: presets, live stats, and a row per control with an ⓘ that
 * opens what the technique is, where it's used and what it costs.
 */
import { GROUPS, PRESETS, type Control, type Settings } from './features';

const COST_COLOUR: Record<string, string> = { free: '#5fd38a', low: '#9ad35f', medium: '#e6c34a', high: '#ef8a3c', 'very high': '#ef4c4c' };

export interface Ui {
  setStats(html: string): void;
  refresh(): void;
}

export function buildUi(s: Settings, onChange: (key: string) => void, onPreset: (name: string) => void): Ui {
  const style = document.createElement('style');
  style.textContent = `
    #td-bar { position: fixed; left: 0; top: 0; right: 0; display: flex; gap: 8px; align-items: center; padding: 8px 10px;
      font: 12px/1.3 system-ui, sans-serif; color: #e8edf3; background: linear-gradient(#0009, #0000); pointer-events: none; z-index: 3; }
    #td-bar > * { pointer-events: auto; }
    #td-title { font-weight: 700; letter-spacing: .04em; margin-right: 6px; }
    #td-stats { font: 11px/1.35 ui-monospace, monospace; background: #0008; border-radius: 6px; padding: 4px 8px; white-space: nowrap; }
    .td-btn { background: #1d2733cc; color: #e8edf3; border: 1px solid #ffffff2a; border-radius: 6px; padding: 5px 9px; font: inherit; cursor: pointer; }
    .td-btn:hover { background: #2a394acc; }
    .td-btn.on { background: #2f6fbf; border-color: #7fb6ff; }
    #td-reset { display: block; width: 100%; margin: 12px 0 4px; padding: 10px; }
    #td-presets { display: flex; gap: 4px; flex-wrap: wrap; }
    #td-panel { position: fixed; right: 0; top: 0; bottom: 0; width: 360px; overflow-y: auto; z-index: 2; padding: 56px 10px 24px;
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
    @media (max-width: 760px), (pointer: coarse) and (max-height: 500px) {
      #td-panel { width: 100%; top: auto; height: 52vh; padding-top: 10px; border-radius: 12px 12px 0 0; }
      #td-stats { font-size: 10px; }
      #td-title { display: none; }
    }`;
  document.head.appendChild(style);

  const bar = document.createElement('div');
  bar.id = 'td-bar';
  bar.innerHTML = `<span id="td-title">RENDER LAB <small>v${__APP_VERSION__}</small></span><div id="td-presets"></div><span id="td-stats"></span><span style="flex:1"></span>`;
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
  toggle.textContent = '☰ Settings';
  bar.appendChild(toggle);

  const panel = document.createElement('div');
  panel.id = 'td-panel';
  const small = window.matchMedia('(max-width: 760px)').matches;
  if (small) panel.classList.add('hidden');
  toggle.onclick = () => panel.classList.toggle('hidden');
  panel.innerHTML = `<div id="td-help">Flip anything and watch the image and the numbers up top. Tap ⓘ for what a technique is, where games use it and what it costs.</div>`;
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
  const ui: Ui = {
    setStats(html) { stats.innerHTML = html; },
    refresh() { for (const f of refreshers) f(); },
  };
  ui.refresh();
  return ui;
}

function fmtHour(h: number): string {
  const hh = Math.floor(h) % 24, mm = Math.floor((h - Math.floor(h)) * 60);
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}
