/** Show → shader features: every material the feature layer extends, its features and the node slots they fill. */
import type * as THREE from 'three/webgpu';
import { label, problems, registry } from './shaderfx';

export interface FxPanel {
  show(on: boolean): void;
}

export function buildFxPanel(renderer: THREE.WebGPURenderer, scene: THREE.Scene, camera: THREE.Camera): FxPanel {
  const el = document.createElement('div');
  el.id = 'td-fx';
  el.style.cssText = 'position:fixed;left:8px;bottom:8px;max-width:min(560px,60vw);max-height:55vh;overflow:auto;'
    + 'font:11px/1.45 ui-monospace,monospace;color:#dde;background:#0b0f16e8;border:1px solid #2a3442;border-radius:8px;'
    + 'padding:8px 10px;display:none;z-index:5;';
  document.body.appendChild(el);
  let timer = 0, shown = '';
  const esc = (t: string) => t.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!);
  const lang = (renderer.backend as unknown as { isWebGPUBackend?: boolean }).isWebGPUBackend ? 'WGSL' : 'GLSL';

  /** A mesh drawn with this material (the shader is per object as well as per material). */
  function meshOf(m: THREE.Material): THREE.Object3D | null {
    let found: THREE.Object3D | null = null;
    scene.traverse((o) => { if (!found && (o as THREE.Mesh).material === m) found = o; });
    return found;
  }

  function render(): void {
    const sets = [...registry];
    const rows = sets.map((set, i) => {
      const feats = set.slots().map(([id, slots]) => `<span style="background:#1d2a3a;border-radius:4px;padding:0 5px;margin-right:4px">${esc(id)}</span>`
        + `<span style="color:#889;margin-right:8px">${slots.map((s) => s + 'Node').join(' ')}</span>`).join('');
      return `<div style="margin:3px 0"><b style="color:#9fd0ff">${esc(label(set.material))}</b><br>${feats}`
        + ` <a href="#" data-i="${i}" style="color:#7fc8ff">log ${lang}</a></div>`;
    });
    const bad = problems.length
      ? `<div style="color:#ff8080;margin-top:6px">${problems.map(esc).join('<br>')}</div>`
      : '<div style="color:#7d7;margin-top:6px">No problems.</div>';
    const html = `<b>Shader features</b> · ${sets.length} materials<br>`
      + `<span style="color:#889">Each feature fills node-material slots, chained in order on top of three's own nodes. "log ${lang}" prints the shaders three built for the first mesh with that material to the console.</span>`
      + rows.join('') + bad;
    if (html === shown) return;
    shown = html;
    el.innerHTML = html;
    el.querySelectorAll<HTMLAnchorElement>('a[data-i]').forEach((a) => {
      a.onclick = async (e) => {
        e.preventDefault();
        const set = sets[Number(a.dataset.i)];
        const name = label(set.material);
        const mesh = meshOf(set.material);
        if (!mesh) { console.log(`${name}: no mesh in the scene uses it right now`); return; }
        try {
          const code = await renderer.debug.getShaderAsync(scene, camera, mesh);
          console.log(`%c${name} vertex`, 'font-weight:bold', '\n' + code.vertexShader);
          console.log(`%c${name} fragment`, 'font-weight:bold', '\n' + code.fragmentShader);
        } catch (err) {
          console.log(`${name}: could not build its shader`, err);
        }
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
