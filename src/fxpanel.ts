/** Show → shader features: every material the feature layer patches, its features, cache key and compiled GLSL. */
import { label, problems, registry } from './shaderfx';

export interface FxPanel {
  show(on: boolean): void;
}

export function buildFxPanel(): FxPanel {
  const el = document.createElement('div');
  el.id = 'td-fx';
  el.style.cssText = 'position:fixed;left:8px;bottom:8px;max-width:min(560px,60vw);max-height:55vh;overflow:auto;'
    + 'font:11px/1.45 ui-monospace,monospace;color:#dde;background:#0b0f16e8;border:1px solid #2a3442;border-radius:8px;'
    + 'padding:8px 10px;display:none;z-index:5;';
  document.body.appendChild(el);
  let timer = 0, shown = '';
  const esc = (t: string) => t.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!);

  function render(): void {
    const sets = [...registry];
    const rows = sets.map((set, i) => {
      const m = set.material;
      const ids = set.ids();
      const key = (m.customProgramCacheKey as () => string)();
      const compiled = set.last ? '' : ' <span style="color:#889">(not compiled yet)</span>';
      return `<div style="margin:3px 0"><b style="color:#9fd0ff">${esc(label(m))}</b>${compiled}<br>`
        + ids.map((id) => `<span style="background:#1d2a3a;border-radius:4px;padding:0 5px;margin-right:4px">${esc(id)}</span>`).join('')
        + `<br><span style="color:#889">key ${esc(key)}</span> <a href="#" data-i="${i}" style="color:#7fc8ff">log GLSL</a></div>`;
    });
    const bad = problems.length
      ? `<div style="color:#ff8080;margin-top:6px">${problems.map(esc).join('<br>')}</div>`
      : '<div style="color:#7d7;margin-top:6px">All injection points found.</div>';
    const html = `<b>Shader features</b> · ${sets.length} materials<br>`
      + '<span style="color:#889">Each material gets one hook that applies its features in order. "log GLSL" prints the shaders three compiled to the console.</span>'
      + rows.join('') + bad;
    if (html === shown) return;
    shown = html;
    el.innerHTML = html;
    el.querySelectorAll<HTMLAnchorElement>('a[data-i]').forEach((a) => {
      a.onclick = (e) => {
        e.preventDefault();
        const set = sets[Number(a.dataset.i)];
        console.log(`%c${label(set.material)} vertex`, 'font-weight:bold', '\n' + (set.last?.vertex ?? '(not compiled yet)'));
        console.log(`%c${label(set.material)} fragment`, 'font-weight:bold', '\n' + (set.last?.fragment ?? '(not compiled yet)'));
      };
    });
  }

  return {
    show(on) {
      el.style.display = on ? 'block' : 'none';
      clearInterval(timer);
      if (on) { render(); timer = window.setInterval(render, 1000); }
    },
  };
}
