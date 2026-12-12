/**
 * Interactive Guided Camera Showcase Tour & Draggable Before/After Split-Screen Wipe:
 *  - Compact frosted-glass bottom pill strip with 19 curated camera destinations covering every rendering
 *    exhibit and scenic vista across the valley, with ‹ / › Prev/Next stepping, smooth distance-scaled
 *    cubic camera glides, auto-scroll active pill, and a fading exhibit caption card.
 *  - Optional Auto-Tour cycling cleanly between all 19 exhibits.
 *  - Interactive Before/After Split-Screen Wipe slider (`raw scene pass` vs `full WebGPU pipeline`) with
 *    a draggable vertical handle supporting both mouse and touch!
 */
import * as THREE from 'three/webgpu';
import type { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';

export interface TourStop {
  id: string;
  label: string;
  title: string;
  pos: [number, number, number];
  target: [number, number, number];
  /** Optional dynamic pose provider (e.g. tracking the moving sailboat). */
  dynamic?: () => { pos: [number, number, number]; target: [number, number, number] };
}

export interface TourController {
  /** Current normalized split-screen divider X ∈ [0..1] (active only when splitEnabled is true). */
  readonly splitX: number;
  readonly splitEnabled: boolean;
  /** Advance smooth camera glide & auto-tour timer (call once per frame). */
  update(dt: number): void;
  /** Jump / glide to a named stop ID (e.g. 'plaza', 'clouds', 'underwater', 'character'). */
  goTo(id: string): void;
  /** Toggle Before/After Split-Screen Wipe. */
  setSplit(enabled: boolean): void;
  /** Cancel any in-progress camera glide (call when user interacts with camera). */
  cancelGlide(): void;
  dispose(): void;
}

export function buildTour(
  camera: THREE.PerspectiveCamera,
  controls: OrbitControls,
  getBoatPos: () => THREE.Vector3,
  onSplitChange: (enabled: boolean) => void,
  onStopAutoRotate: () => void,
  getCharPos?: () => THREE.Vector3,
): TourController {
  const stops: TourStop[] = [
    { id: 'plaza',      label: 'Plaza',           title: 'Main plaza overview — cobbles, colonnade, lake & alpine range',             pos: [9, 5.5, -19],          target: [0, 1.6, 4] },
    { id: 'puddles',    label: 'Wet Cobbles',     title: 'POM cobblestones, Lagarde rain ripples, oil sheen & Refined SSR',           pos: [8.6, 1.45, -1.8],      target: [-1.5, 0.85, 9.2] },
    { id: 'showcase',   label: 'Glass & Knot',    title: 'Clearcoat torus knot, refractive crystal sphere, soap bubble & neon',       pos: [2.4, 2.5, -4.6],       target: [1.2, 2.0, 1.8] },
    { id: 'character',  label: 'Character',       title: 'Character Corner — 21-tap Burley SSS bust, eyes & micro-weave cloth',       pos: [1.5, 2.3, -9.2],       target: [-0.2, 1.65, -6.3] },
    { id: 'ragdoll',    label: 'IK & Ragdoll',    title: 'Reactive 2-bone IK explorer & Verlet ragdoll — click him or press F to push', pos: [-0.8, 2.3, 1.2],     target: [-0.8, 1.35, 5.6],
      dynamic: () => {
        const p = getCharPos ? getCharPos() : new THREE.Vector3(-0.8, 1.4, 5.6);
        return { pos: [p.x + 1.8, Math.max(1.8, p.y + 0.9), p.z - 4.2], target: [p.x, p.y - 0.1, p.z] };
      },
    },
    { id: 'fur',        label: 'Fur & Layers',    title: '2,200 Marschner fur strands, hair cards & Substrate layered bronze',        pos: [7.5, 2.25, -8.6],      target: [6.4, 1.45, -5.8] },
    { id: 'textures',   label: 'Tex Gallery',     title: 'Simple-model PBR gallery — marble, brushed alloy, carbon, patina & leather', pos: [0.5, 2.25, -14.9],    target: [-0.3, 1.02, -10.1] },
    { id: 'car',        label: 'Meta Car',        title: 'Metamaterial chameleon coupe, 3D flakes, carbon aero & retroreflection',     pos: [12.2, 2.0, -13.0],     target: [16.8, 0.82, -8.6] },
    { id: 'orrery',     label: 'Orrery',          title: 'Kinetic Brass Orrery — per-object motion vectors & bokeh DoF target',       pos: [7.0, 2.3, -10.5],      target: [9.4, 1.85, -7.8] },
    { id: 'furnace',    label: 'PBR Chart',       title: 'Multiscattering PBR chart, White Furnace row & Compute Path Tracer',        pos: [-7.0, 2.3, -5.8],      target: [-7.0, 1.0, -1.4] },
    { id: 'oit',        label: 'OIT Glass',       title: 'Overlapping Order-Independent Transparency stained-glass gallery',          pos: [-10.4, 2.2, 0.6],      target: [-13.8, 1.5, 4.2] },
    { id: 'mud',        label: 'Mud & Wheel',     title: 'Deformable mud height-map with rolling cart wheel & pooling ruts',          pos: [-14.2, 3.6, -4.2],     target: [-20.0, 0.35, 2.0] },
    { id: 'campfire',   label: 'Campfire',        title: 'Lakeside stone campfire, flickering embers & volumetric smoke plume',       pos: [-9.8, 2.4, 17.6],      target: [-15.2, 1.5, 13.8] },
    { id: 'gi',         label: 'GI Bounce',       title: 'Colonnade indirect GI bounce light, festoon bulbs & interior probe re-fit', pos: [10.5, 3.2, 7.2],       target: [-4.0, 2.6, 10.5] },
    { id: 'pavilion',   label: 'Pavilion',        title: 'Ray-box candlelit interior mapping & animated rain droplets on glass',      pos: [14.6, 2.2, -1.6],      target: [14.65, 2.1, 2.4] },
    { id: 'outcrop',    label: 'Cliff LOD',       title: 'Lakeside granite outcrop with Nanite-style 24-cluster geometric LOD',       pos: [8.8, 3.0, 14.5],       target: [15.0, 1.4, 22.0] },
    { id: 'rapids',     label: 'Rapids',          title: 'Eastern mountain stream with Yuksel wave-particle rapids & delta',          pos: [36, 4.8, 12],          target: [33, 0.5, 25] },
    { id: 'meadow',     label: 'Forest & Flora',  title: 'Alpine meadow wildflowers, wind-parted grass & seasonal forest',            pos: [-25.0, 2.8, -14.0],    target: [-38.0, 2.4, -2.0] },
    { id: 'sailboat',   label: 'Sailboat',        title: 'Buoyant sailboat, billowing canvas sails & live Crest wave wake',           pos: [0, 4, 40],             target: [0, 1.2, 60],
      dynamic: () => {
        const b = getBoatPos();
        return { pos: [b.x - 8.5, b.y + 3.0, b.z - 9.5], target: [b.x, b.y + 1.6, b.z] };
      },
    },
    { id: 'underwater', label: 'Underwater',      title: 'Submerged lakebed caustics, 16-step sun shafts & Snell\'s window',          pos: [4, -2.55, 50],         target: [0, -0.3, 66] },
    { id: 'clouds',     label: 'Clouds',          title: 'Volumetric cumulus, 3-octave multi-scattering, 7.5 km cirrus & Hillaire',   pos: [12, 6.5, -20],         target: [0, 32, 120] },
    { id: 'alpine',     label: 'Valley Overlook', title: 'High alpine panorama — lake basin, snow-capped peaks & quadtree terrain',   pos: [-46.0, 28.0, -48.0],   target: [4.0, 4.0, 42.0] },
  ];

  const style = document.createElement('style');
  style.textContent = `
    #td-tour {
      position: fixed; left: 50%; bottom: max(12px, env(safe-area-inset-bottom)); transform: translateX(-50%);
      display: flex; align-items: center; gap: 4px; padding: 5px 7px; border-radius: 999px;
      background: rgba(14, 20, 27, 0.78); backdrop-filter: blur(8px); -webkit-backdrop-filter: blur(8px);
      border: 1px solid rgba(255,255,255,0.16); z-index: 3; max-width: calc(100vw - 24px);
      overflow-x: auto; scrollbar-width: none; font: 11px/1.2 system-ui, sans-serif; color: #e8edf3;
    }
    #td-tour::-webkit-scrollbar { display: none; }
    .td-tour-btn {
      flex: none; background: rgba(255,255,255,0.06); color: #dce6f2; border: 1px solid transparent;
      border-radius: 999px; padding: 4px 9px; font: inherit; cursor: pointer; white-space: nowrap;
      transition: background .15s, border-color .15s;
    }
    .td-tour-btn:hover { background: rgba(127,182,255,0.22); }
    .td-tour-btn.on { background: #2f6fbf; border-color: #7fb6ff; color: #fff; }
    .td-tour-sep { width: 1px; height: 16px; background: rgba(255,255,255,0.18); flex: none; margin: 0 2px; }
    #td-tour-stops { display: flex; align-items: center; gap: 4px; overflow-x: auto; scrollbar-width: none; max-width: min(680px, calc(100vw - 240px)); }
    #td-tour-stops::-webkit-scrollbar { display: none; }
    #td-tour-caption {
      position: fixed; left: 50%; bottom: calc(max(12px, env(safe-area-inset-bottom)) + 42px); transform: translateX(-50%);
      padding: 5px 12px; border-radius: 999px; background: rgba(12, 18, 26, 0.78); backdrop-filter: blur(8px); -webkit-backdrop-filter: blur(8px);
      border: 1px solid rgba(127, 182, 255, 0.28); color: #e8f1fb; font: 11.5px/1.3 system-ui, sans-serif;
      z-index: 3; pointer-events: none; max-width: calc(100vw - 28px); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      opacity: 0; transition: opacity .35s ease;
    }
    #td-tour-caption.show { opacity: 1; }
    #td-tour-caption b { color: #8dc4ff; font-weight: 600; }
    @media (max-width: 760px) {
      #td-tour { bottom: max(8px, env(safe-area-inset-bottom)); padding: 4px 6px; font-size: 10.5px; max-width: calc(100vw - 16px); }
      #td-tour-stops { max-width: calc(100vw - 175px); }
      .td-tour-btn { padding: 4px 7px; }
      #td-tour-caption { bottom: calc(max(8px, env(safe-area-inset-bottom)) + 38px); font-size: 10.5px; padding: 4px 10px; }
    }
    #td-wipe-line {
      position: fixed; top: 0; bottom: 0; width: 2px; background: rgba(127, 212, 255, 0.92);
      box-shadow: 0 0 10px rgba(72, 185, 255, 0.75); z-index: 4; pointer-events: none; display: none;
    }
    #td-wipe-handle {
      position: fixed; top: 50%; transform: translate(-50%, -50%); width: 34px; height: 34px; border-radius: 50%;
      background: rgba(14, 22, 32, 0.88); border: 2px solid #7fd4ff; color: #e8f6ff; font: 700 13px/30px system-ui;
      text-align: center; cursor: ew-resize; z-index: 5; user-select: none; touch-action: none; display: none;
      box-shadow: 0 2px 12px rgba(0,0,0,0.55);
    }
    #td-wipe-labels {
      position: fixed; top: 54px; left: 0; right: 0; pointer-events: none; z-index: 4; display: none;
      font: 700 11px/1 ui-monospace, monospace; letter-spacing: .04em;
    }
    #td-wipe-labels span {
      position: absolute; padding: 4px 8px; border-radius: 5px; background: rgba(10,16,24,0.75);
      border: 1px solid rgba(255,255,255,0.18); color: #dce9f5;
    }
  `;
  document.head.appendChild(style);

  const bar = document.createElement('div');
  bar.id = 'td-tour';
  const stopsStrip = document.createElement('div');
  stopsStrip.id = 'td-tour-stops';
  bar.appendChild(stopsStrip);
  document.body.appendChild(bar);

  const caption = document.createElement('div');
  caption.id = 'td-tour-caption';
  document.body.appendChild(caption);

  const wipeLine = document.createElement('div');
  wipeLine.id = 'td-wipe-line';
  const wipeHandle = document.createElement('div');
  wipeHandle.id = 'td-wipe-handle';
  wipeHandle.textContent = '⇄';
  wipeHandle.title = 'Drag to compare raw scene vs full WebGPU pipeline';
  const wipeLabels = document.createElement('div');
  wipeLabels.id = 'td-wipe-labels';
  wipeLabels.innerHTML = '<span style="left:14px">RAW SCENE</span><span style="right:14px">FULL PIPELINE</span>';
  document.body.append(wipeLine, wipeHandle, wipeLabels);

  let splitX = 0.5;
  let splitEnabled = false;
  let draggingWipe = false;
  let activeId = 'plaza';
  let autoTour = false;
  let autoTimer = 0;

  // Smooth cubic camera glide state
  let glideT = 0; // 0 = idle, (0..1] = active
  let glideSpeed = 0.85;
  let captionTimer = 0;
  const startPos = new THREE.Vector3(), endPos = new THREE.Vector3();
  const startTgt = new THREE.Vector3(), endTgt = new THREE.Vector3();

  const stopBtns = new Map<string, HTMLButtonElement>();

  function showCaption(st: TourStop, idx: number): void {
    caption.innerHTML = `<b>${idx + 1}/${stops.length} · ${st.label}</b> — ${st.title}`;
    caption.classList.add('show');
    captionTimer = 5.5;
  }

  function updateWipeDom(): void {
    const pct = `${(splitX * 100).toFixed(2)}%`;
    wipeLine.style.left = pct;
    wipeHandle.style.left = pct;
    const disp = splitEnabled ? 'block' : 'none';
    wipeLine.style.display = disp;
    wipeHandle.style.display = disp;
    wipeLabels.style.display = disp;
  }

  function setSplit(enabled: boolean): void {
    splitEnabled = enabled;
    wipeBtn.classList.toggle('on', splitEnabled);
    updateWipeDom();
    onSplitChange(splitEnabled);
  }

  function goTo(id: string): void {
    const idx = stops.findIndex((x) => x.id === id);
    if (idx < 0) return;
    const st = stops[idx];
    activeId = id;
    onStopAutoRotate();
    const pose = st.dynamic ? st.dynamic() : { pos: st.pos, target: st.target };
    startPos.copy(camera.position);
    startTgt.copy(controls.target);
    endPos.set(...pose.pos);
    endTgt.set(...pose.target);
    // Scale glide duration smoothly with travel distance (1.15 s short hops → 2.2 s across-valley sweeps).
    const dist = startPos.distanceTo(endPos);
    const dur = Math.max(1.15, Math.min(2.2, 1.05 + dist * 0.018));
    glideSpeed = 1 / dur;
    glideT = 0.001;
    stopBtns.forEach((b, k) => b.classList.toggle('on', k === id));
    stopBtns.get(id)?.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
    showCaption(st, idx);
  }

  function stepStop(delta: number): void {
    const cur = stops.findIndex((x) => x.id === activeId);
    const next = (cur + delta + stops.length) % stops.length;
    goTo(stops[next].id);
  }

  for (const st of stops) {
    const b = document.createElement('button');
    b.className = 'td-tour-btn' + (st.id === activeId ? ' on' : '');
    b.textContent = st.label;
    b.title = st.title;
    b.onclick = () => { autoTour = false; autoBtn.classList.remove('on'); goTo(st.id); };
    stopsStrip.appendChild(b);
    stopBtns.set(st.id, b);
  }

  const sep = document.createElement('span');
  sep.className = 'td-tour-sep';
  bar.appendChild(sep);

  const prevBtn = document.createElement('button');
  prevBtn.className = 'td-tour-btn';
  prevBtn.textContent = '‹';
  prevBtn.title = 'Previous tour stop';
  prevBtn.onclick = () => { autoTour = false; autoBtn.classList.remove('on'); stepStop(-1); };
  bar.appendChild(prevBtn);

  const nextBtn = document.createElement('button');
  nextBtn.className = 'td-tour-btn';
  nextBtn.textContent = '›';
  nextBtn.title = 'Next tour stop';
  nextBtn.onclick = () => { autoTour = false; autoBtn.classList.remove('on'); stepStop(1); };
  bar.appendChild(nextBtn);

  const autoBtn = document.createElement('button');
  autoBtn.className = 'td-tour-btn';
  autoBtn.textContent = '▶ Tour';
  autoBtn.title = `Automatically glide through all ${stops.length} showcase exhibits`;
  autoBtn.onclick = () => {
    autoTour = !autoTour;
    autoBtn.classList.toggle('on', autoTour);
    if (autoTour) {
      autoTimer = 0;
      stepStop(1);
    }
  };
  bar.appendChild(autoBtn);

  const wipeBtn = document.createElement('button');
  wipeBtn.className = 'td-tour-btn';
  wipeBtn.textContent = '⇄ Wipe';
  wipeBtn.title = 'Toggle draggable Before/After Split-Screen Wipe (raw scene vs full pipeline)';
  wipeBtn.onclick = () => setSplit(!splitEnabled);
  bar.appendChild(wipeBtn);

  // Draggable wipe handle pointer events
  const onWipeMove = (e: PointerEvent) => {
    if (!draggingWipe) return;
    splitX = Math.max(0.05, Math.min(0.95, e.clientX / Math.max(1, window.innerWidth)));
    updateWipeDom();
  };
  const onWipeUp = () => { draggingWipe = false; };
  wipeHandle.addEventListener('pointerdown', (e) => {
    e.stopPropagation();
    draggingWipe = true;
    try { wipeHandle.setPointerCapture(e.pointerId); } catch { /* ignore */ }
  });
  window.addEventListener('pointermove', onWipeMove);
  window.addEventListener('pointerup', onWipeUp);
  window.addEventListener('pointercancel', onWipeUp);

  return {
    get splitX() { return splitX; },
    get splitEnabled() { return splitEnabled; },
    goTo,
    setSplit,
    cancelGlide() {
      glideT = 0;
      if (autoTour) { autoTour = false; autoBtn.classList.remove('on'); }
    },
    update(dt) {
      if (glideT > 0) {
        glideT = Math.min(1, glideT + dt * glideSpeed);
        const e = glideT < 0.5 ? 4 * glideT * glideT * glideT : 1 - Math.pow(-2 * glideT + 2, 3) / 2;
        camera.position.lerpVectors(startPos, endPos, e);
        controls.target.lerpVectors(startTgt, endTgt, e);
        if (glideT >= 1) glideT = 0;
      }
      if (captionTimer > 0 && !autoTour) {
        captionTimer -= dt;
        if (captionTimer <= 0) caption.classList.remove('show');
      }
      if (autoTour) {
        autoTimer += dt;
        if (autoTimer >= 7.5) {
          autoTimer = 0;
          stepStop(1);
        }
      }
    },
    dispose() {
      window.removeEventListener('pointermove', onWipeMove);
      window.removeEventListener('pointerup', onWipeUp);
      window.removeEventListener('pointercancel', onWipeUp);
      bar.remove();
      caption.remove();
      wipeLine.remove();
      wipeHandle.remove();
      wipeLabels.remove();
      style.remove();
    },
  };
}
