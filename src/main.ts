import * as THREE from 'three/webgpu';
import { GpuTimer } from './timing';
import { Diagnostics } from './diagnostics';
import { BENCH_TARGETS, BenchmarkRunner, type BenchTarget } from './benchmark';
import './gpu-leaks';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { CSMShadowNode } from 'three/examples/jsm/csm/CSMShadowNode.js';
import { DEFAULTS, PRESETS, type Settings } from './features';
import { buildPbrLibraryAsync } from './pbr-textures';
import { buildWorld, heightAt, LAKE, NO_DEPTH, TRANSMISSIVE, PLAZA_HALF, PLAZA_TOP, WATER_Y } from './world';
import { evalWaterHeight } from './water';
import { buildForest, type Season } from './trees';
import { buildGrass } from './grass';
import { buildProbe } from './probe';
import { buildPost, CHAIN_KEYS, type Post } from './post';
import { CLOUD_PRESETS } from './clouds';
import type { AtmosphereMode, RayleighSpace, WeatherMode } from './atmosphere';
import type { FestoonMode } from './lights-e';
import type { ClothBrdfMode, MultiScatterMode, SpecAaMode, SssMode } from './materials-g';
import type { GiMode } from './gi';
import type { DrawStressMode, OitMode } from './perf-h';
import { buildComputeGpu, type PathTraceMode } from './compute-gpu';
import { buildFluid3D } from './fluid3d';
import { buildVirtualShadowMap } from './vsm-pages';
import { buildClothSystem } from './cloth';
import { buildCharacterSystem, type CharacterMode } from './character-ik';
import { buildCarShowcase, type CarPaintMode } from './car-showcase';
import { buildSoundscape } from './audio';
import { buildTour } from './tour';
import { buildUi } from './ui';
import { buildTouchControls } from './touch-controls';
import { buildMud } from './mud';
import { buildWorldOcclusion } from './topdown';
import { buildFxPanel } from './fxpanel';

const STORE = 'techdemo.settings.v1';

// ---- settings: saved ones, else a preset for the device
const params = new URLSearchParams(location.search);
if (params.get('reset') === '1') {
  try { localStorage.removeItem(STORE); } catch { /* ignore */ }
}
const s: Settings = { ...DEFAULTS };
const isIPad = /iPad/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isIOS = /iPhone|iPod/.test(navigator.userAgent) || isIPad;
const phone = !isIPad && matchMedia('(pointer: coarse)').matches && Math.min(screen.width, screen.height) < 900;
try {
  const saved = JSON.parse(localStorage.getItem(STORE) || 'null');
  if (saved) Object.assign(s, saved);
  else if (phone) Object.assign(s, PRESETS.Phone);
  else if (isIPad) Object.assign(s, PRESETS.Medium, { renderScale: 0.82, upscaler: 'FSR 1 (EASU + RCAS)', dynRes: true, computeSwarm: false });
} catch {
  if (phone) Object.assign(s, PRESETS.Phone);
  else if (isIPad) Object.assign(s, PRESETS.Medium, { renderScale: 0.82, upscaler: 'FSR 1 (EASU + RCAS)', dynRes: true, computeSwarm: false });
}
const urlPreset = params.get('preset');
if (urlPreset && PRESETS[urlPreset]) Object.assign(s, PRESETS[urlPreset]);

const showFatal = (msg: string) => {
  const fn = (window as unknown as { __tdShowFatal?: (m: string) => void }).__tdShowFatal;
  if (fn) fn(msg);
  else loading.textContent = msg;
};

// ---- renderer: WebGPU where the browser has it, else three's WebGL 2 backend of the same renderer.
// ?backend=webgl forces the fallback, to compare the two on one machine.
const forceWebGL = params.get('backend') === 'webgl';
Object.assign(document.body.style, { margin: '0', overflow: 'hidden', background: '#000' });
const loading = document.createElement('div');
loading.style.cssText = 'position:fixed;inset:0;display:grid;place-items:center;color:#9aa7b4;font:13px/1.4 system-ui,sans-serif;z-index:10;pointer-events:none;text-align:center';
loading.textContent = 'Starting the renderer…';
document.body.appendChild(loading);

// Probe WebGPU adapter limits upfront so Ultra (4 CSM cascades + 6 point-light shadow maps + multi-layer PBR
// terrain/plaza + cloud shadows + caustics + world AO) never hits WebGPU's conservative 16-texture default limit
// when the GPU supports higher per-stage bindings (typically 32–48+ on desktop GPUs).
const requiredLimits: Record<string, number> = {};
if (!forceWebGL && 'gpu' in navigator) {
  try {
    const adapter = await (navigator as Navigator & { gpu: { requestAdapter(o?: object): Promise<{ limits?: Record<string, number> } | null> } }).gpu.requestAdapter({ powerPreference: 'high-performance' });
    const lim = adapter?.limits;
    if (lim) {
      if ((lim.maxSampledTexturesPerShaderStage ?? 16) > 16) {
        requiredLimits.maxSampledTexturesPerShaderStage = Math.min(32, lim.maxSampledTexturesPerShaderStage);
      }
      if ((lim.maxSamplersPerShaderStage ?? 16) > 16) {
        requiredLimits.maxSamplersPerShaderStage = Math.min(32, lim.maxSamplersPerShaderStage);
      }
    }
  } catch { /* fall back to default limits */ }
}

let renderer = new THREE.WebGPURenderer({ antialias: false, powerPreference: 'high-performance', forceWebGL, trackTimestamp: !isIOS, requiredLimits });
try {
  await renderer.init();
} catch (e) {
  if (!forceWebGL) {
    console.warn('WebGPU init failed; retrying automatically with WebGL 2 backend:', e);
    try { renderer.dispose(); } catch { /* ignore */ }
    renderer = new THREE.WebGPURenderer({ antialias: false, powerPreference: 'high-performance', forceWebGL: true, trackTimestamp: false });
    try {
      await renderer.init();
    } catch (e2) {
      showFatal(`Could not start WebGPU or WebGL 2 renderer:\n${(e2 as Error).message ?? e2}`);
      throw e2;
    }
  } else {
    showFatal(`Could not start WebGL 2 renderer:\n${(e as Error).message ?? e}`);
    throw e;
  }
}
const isWebGPU = !!(renderer.backend as unknown as { isWebGPUBackend?: boolean }).isWebGPUBackend;
// Surface GPU device loss or WebGL context loss immediately instead of leaving a silent black screen
if (isWebGPU) {
  const dev = (renderer.backend as unknown as { device?: { lost?: Promise<{ reason?: string; message?: string }> } }).device;
  dev?.lost?.then((info: { reason?: string; message?: string }) => {
    if (info.reason !== 'destroyed') showFatal(`WebGPU device lost (${info.reason}): ${info.message || 'GPU memory/driver reset'}`);
  });
}
renderer.domElement.addEventListener('webglcontextlost', (ev) => {
  ev.preventDefault();
  showFatal('WebGL 2 context lost (browser reclaimed GPU memory). Try Safe Mode below.');
});
// Track actual per-stage texture/sampler capacity so strict 16-unit mobile GPUs safely cap point-light shadows
// instead of failing terrain/plaza pipeline creation under Ultra (`all lamps` + CSM).
const stageBindingLimit = (() => {
  if (isWebGPU) {
    const lim = (renderer.backend as unknown as { device?: { limits?: Record<string, number> } }).device?.limits;
    return Math.min(lim?.maxSampledTexturesPerShaderStage ?? 16, lim?.maxSamplersPerShaderStage ?? 16);
  }
  const gl = (renderer.backend as unknown as { gl?: WebGL2RenderingContext }).gl;
  return gl ? Number(gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS)) || 16 : 16;
})();
const backendName = isWebGPU ? 'WebGPU' : 'WebGL 2';
const backendWhy = isWebGPU
  ? 'Rendering with WebGPU. Add ?backend=webgl to the address to compare three\'s WebGL 2 fallback.'
  : forceWebGL ? 'WebGL 2 forced by ?backend=webgl (WebGPURenderer\'s fallback backend). Remove it to use WebGPU where the browser has it.'
    : 'navigator' in globalThis && 'gpu' in navigator ? 'This browser has WebGPU but gave no usable adapter, so WebGPURenderer fell back to its WebGL 2 backend.'
      : 'This browser has no WebGPU, so WebGPURenderer fell back to its WebGL 2 backend.';
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.shadowMap.enabled = true;
renderer.info.autoReset = false;
document.body.appendChild(renderer.domElement);
renderer.domElement.style.display = 'block';
renderer.domElement.style.touchAction = 'none';

const camera = new THREE.PerspectiveCamera(55, innerWidth / innerHeight, 0.25, 6000);
const HOME_CAM = new THREE.Vector3(9, 5.5, -19);
const HOME_TARGET = new THREE.Vector3(0, 1.6, 4);
camera.position.copy(HOME_CAM);
camera.layers.enable(NO_DEPTH);
camera.layers.enable(TRANSMISSIVE);
const controls = new OrbitControls(camera, renderer.domElement);
controls.target.copy(HOME_TARGET);
controls.enableDamping = true;
controls.maxPolarAngle = Math.PI - 0.04;
controls.minDistance = 0.4;
controls.maxDistance = 1200;
controls.screenSpacePanning = true;
controls.panSpeed = 1.25;
controls.zoomToCursor = true;
controls.autoRotateSpeed = 0.35;
// Mouse left-drag uses our cursor-raycast pivot orbit below (keeping touch, right-drag pan & zoom-to-cursor on OrbitControls).
controls.mouseButtons.LEFT = null as unknown as THREE.MOUSE;

// ---- the world (pre-load GPU-compressed KTX2 BC7/ASTC textures when supported, falling back cleanly to WebP)
const { pbr: preloadedPbr, ktx2: ktx2Loader } = await buildPbrLibraryAsync(renderer);
const world = buildWorld(preloadedPbr, ktx2Loader);
const scene = world.scene;
const computeGpu = buildComputeGpu(renderer, scene, isWebGPU);
const fluid3d = buildFluid3D(isWebGPU);
const vsmPages = buildVirtualShadowMap();
const cloth = buildClothSystem(scene, isWebGPU);
const character = buildCharacterSystem(scene);
const carShowcase = buildCarShowcase(scene);
world.notInMirror.push(computeGpu.swarmMesh, carShowcase.galleryGroup, carShowcase.carGroup);
const forest = buildForest(renderer, world.wind, world.pbr);
scene.add(forest.group);
const grass = buildGrass(world.wind, world.pbr);
scene.add(grass.group);
// Skip instanced grass in the water's planar reflection (saves ~15–80 draws per frame in the mirror pass).
world.notInMirror.push(grass.group);
world.textures.push(...forest.textures);
const mud = buildMud(renderer, scene, camera, controls);
world.notInMirror.push(mud.mesh, mud.wheel);
world.crestWater.setMirrorLowLod(() => forest.enterMirrorLowLod());
// ---- Click-to-orbit around the exact 3D surface point under the cursor (zero snap on click, silky damped inertia).
// Registered after buildMud so mud's capture-phase pointerdown disables controls first when painting mud tracks.
const pickRay = new THREE.Raycaster();
const pickNdc = new THREE.Vector2();
const pickPos = new THREE.Vector3();
const orbitPivot = new THREE.Vector3().copy(HOME_TARGET);
const orbitOffCam = new THREE.Vector3();
const orbitOffTgt = new THREE.Vector3();
const orbitView = new THREE.Vector3();
const orbitRight = new THREE.Vector3();
const orbitQYaw = new THREE.Quaternion();
const orbitQPitch = new THREE.Quaternion();
const orbitUp = new THREE.Vector3(0, 1, 0);
// Fast mesh raycast list (plaza, stonework, exhibits, pavilion, rocks, boat — excludes thousands of instanced trees/grass).
const pickTargets: THREE.Object3D[] = [];
scene.traverse((o) => {
  if (!(o as THREE.Mesh).isMesh) return;
  const n = o.name || '';
  if (n.includes('tree') || n.includes('grass') || n.includes('impostor') || n.includes('terrain') || n.includes('water') || n.includes('sky') || n.includes('star') || n.includes('particle') || n.includes('flare') || n.includes('cloud') || n.includes('furnace')) return;
  pickTargets.push(o);
});
function pickOrbitPivot(clientX: number, clientY: number, out: THREE.Vector3): THREE.Vector3 {
  const r = renderer.domElement.getBoundingClientRect();
  pickNdc.set(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1);
  pickRay.setFromCamera(pickNdc, camera);
  const ray = pickRay.ray;
  let bestT = Infinity;
  // 1. Check solid plaza, stonework, pavilion, exhibits, boat & rocks
  const hits = pickRay.intersectObjects(pickTargets, false);
  for (const h of hits) {
    if (h.object.visible && h.distance > 0.35 && h.distance < bestT) { bestT = h.distance; break; }
  }
  // 2. Analytical raymarch against terrain height + lake water plane (hits any beach, hillside or water in <0.02 ms)
  const camUnderwater = camera.position.y < WATER_Y;
  const surfH = (x: number, z: number) => {
    let h = heightAt(x, z);
    if (Math.abs(x) < PLAZA_HALF && Math.abs(z) < PLAZA_HALF) h = Math.max(h, PLAZA_TOP);
    if (!camUnderwater) h = Math.max(h, WATER_Y);
    return h;
  };
  const maxT = Math.min(bestT, 320);
  let prevT = 0.4;
  pickPos.copy(ray.origin).addScaledVector(ray.direction, prevT);
  let prevAbove = pickPos.y - surfH(pickPos.x, pickPos.z);
  for (let i = 1; i <= 56; i++) {
    const u = i / 56;
    const t = 0.4 + u * u * (maxT - 0.4);
    pickPos.copy(ray.origin).addScaledVector(ray.direction, t);
    const above = pickPos.y - surfH(pickPos.x, pickPos.z);
    if (prevAbove >= 0 && above <= 0) {
      let lo = prevT, hi = t;
      for (let b = 0; b < 6; b++) {
        const mid = (lo + hi) * 0.5;
        pickPos.copy(ray.origin).addScaledVector(ray.direction, mid);
        if (pickPos.y - surfH(pickPos.x, pickPos.z) > 0) lo = mid;
        else hi = mid;
      }
      bestT = (lo + hi) * 0.5;
      break;
    }
    prevT = t;
    prevAbove = above;
  }
  if (!Number.isFinite(bestT)) {
    bestT = Math.min(45, Math.max(8, camera.position.distanceTo(controls.target)));
  }
  return out.copy(ray.origin).addScaledVector(ray.direction, bestT);
}
let orbitDragging = false;
let orbitPointerId = -1;
let orbitLastX = 0, orbitLastY = 0, orbitMoved = 0;
let orbitVelYaw = 0, orbitVelPitch = 0;
let focusGlideT = 0;
const focusStartTgt = new THREE.Vector3();
const focusEndTgt = new THREE.Vector3();

renderer.domElement.addEventListener('pointerdown', (e) => {
  if (!controls.enabled || e.button !== 0 || e.pointerType === 'touch') return;
  pickOrbitPivot(e.clientX, e.clientY, orbitPivot);
  orbitDragging = true;
  orbitPointerId = e.pointerId;
  orbitLastX = e.clientX;
  orbitLastY = e.clientY;
  orbitMoved = 0;
  orbitVelYaw = 0;
  orbitVelPitch = 0;
  focusGlideT = 0;
  tour.cancelGlide();
  try { renderer.domElement.setPointerCapture(e.pointerId); } catch { /* ignore */ }
});
renderer.domElement.addEventListener('pointermove', (e) => {
  if (!orbitDragging || e.pointerId !== orbitPointerId) return;
  const dx = e.clientX - orbitLastX;
  const dy = e.clientY - orbitLastY;
  orbitLastX = e.clientX;
  orbitLastY = e.clientY;
  orbitMoved += Math.abs(dx) + Math.abs(dy);
  if (orbitMoved > 3 && s.autoRotate) {
    s.autoRotate = false;
    controls.autoRotate = false;
    ui.refresh();
    save();
  }
  const scaleAng = (2 * Math.PI) / Math.max(400, renderer.domElement.clientHeight);
  orbitVelYaw += -dx * scaleAng * 0.72;
  orbitVelPitch += -dy * scaleAng * 0.72;
});
const endOrbit = (e: PointerEvent) => {
  if (!orbitDragging || e.pointerId !== orbitPointerId) return;
  const wasClick = orbitMoved < 5;
  orbitDragging = false;
  orbitPointerId = -1;
  try { renderer.domElement.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
  // Direct click on the reactive IK character applies a localized physics impulse into ragdoll!
  if (wasClick && character.activeMode !== 'off') {
    const r = renderer.domElement.getBoundingClientRect();
    pickNdc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    pickRay.setFromCamera(pickNdc, camera);
    const hits = pickRay.intersectObjects(character.pickMeshes, true);
    if (hits.length > 0) {
      character.applyImpulse(pickRay.ray.direction, 8.8, hits[0].point);
      s.characterMode = 'ragdoll';
      ui.refresh();
      save();
    }
  }
};
renderer.domElement.addEventListener('pointerup', endOrbit);
renderer.domElement.addEventListener('pointercancel', endOrbit);
renderer.domElement.addEventListener('dblclick', (e) => {
  if (!controls.enabled) return;
  pickOrbitPivot(e.clientX, e.clientY, focusEndTgt);
  focusStartTgt.copy(controls.target);
  focusGlideT = 0.001;
});
// Top-down world occlusion: terrain (both static + quadtree + legacy), plaza and grass read the height map.
const wao = buildWorldOcclusion();
for (const [mesh, a, b] of world.dual) if (mesh.name === 'terrain') {
  a.name ||= 'terrain'; b.name ||= 'terrain (legacy)';
  wao.addTo(a as THREE.NodeMaterial); wao.addTo(b as THREE.NodeMaterial);
}
wao.addTo(world.quadtreeTerrain.material);
wao.addTo(world.plazaMat);
wao.addTo(grass.material);
world.clouds.addShadowsTo(grass.material);
let waoBaked = false;
const fxPanel = buildFxPanel(renderer, scene, camera);
// The reflection probe leaves out the small gallery exhibits, cables, and see-through things (as RDR2's does).
const probe = buildProbe(world, [grass.group, world.particles, world.lodLights, world.flareAnchor, mud.wheel, world.boat.hullMask, world.gi.probeVis, world.batchG.group, world.batchH.group, world.extraLights.group, world.polish.floraGroup, world.polish.orrery, computeGpu.swarmMesh]);
const soundscape = buildSoundscape();
const tour = buildTour(
  camera,
  controls,
  () => world.boat.group.position,
  () => {},
  () => {
    if (s.autoRotate) {
      s.autoRotate = false;
      controls.autoRotate = false;
      ui.refresh();
      save();
    }
  },
  () => character.worldPos,
);

let post: Post | null = null;
let scale = Number(s.renderScale);
let suppressPostRebuild = false;
let resizeRebuildTimer = 0;
let lastVpW = 0;
let lastVpH = 0;
Object.assign(renderer.domElement.style, { position: 'fixed', inset: '0', width: '100%', height: '100%', display: 'block' });

function pixelRatio(): number {
  // Cap DPR at 1.85 on 3× iOS phones (sharper iPhone 15 Pro visuals at locked 60 fps), 1.5 on iPadOS (memory/fill-rate
  // guard), and prevent desktop HiDPI displays (dpr 1.25–2.0) from accidentally supersampling to 5–8 MP.
  // When TAAU is active, keep the canvas at native resolution while scenePass/prePass render at sub-native `scale`.
  const iosCap = !isIPad && devicePixelRatio >= 2.5 ? 1.85 : 1.5;
  const baseDpr = Math.min(devicePixelRatio, isIOS ? iosCap : 2);
  if (s.upscaler === 'TAAU (temporal)' && s.aa !== 'MSAA 4×' && s.view === 'final') {
    return Math.min(baseDpr, isIOS ? iosCap : 1.5);
  }
  const raw = baseDpr * scale;
  const maxRatio = isIOS ? iosCap : Math.max(baseDpr, 1.5);
  return Math.min(raw, maxRatio);
}

function resize(fromWindow = false): void {
  const vw = Math.max(1, Math.round(innerWidth));
  const vh = Math.max(1, Math.round(innerHeight));
  lastVpW = vw;
  lastVpH = vh;
  renderer.setPixelRatio(pixelRatio());
  renderer.setSize(vw, vh, false);
  camera.aspect = vw / vh;
  camera.updateProjectionMatrix();
  // CSMShadowNode gets its camera on the first frame drawn with it; before that there is nothing to update.
  if (csm && (csm as unknown as { camera: THREE.Camera | null }).camera) csm.updateFrustums();
  if (!post) {
    rebuildPost();
    return;
  }
  // Reset temporal histories immediately so aspect/size changes never reproject stale frames.
  const nodes = post.nodes;
  (nodes.ssr as { history?: { reset(): void } } | null)?.history?.reset();
  (nodes.vol as { history?: { reset(): void } } | null)?.history?.reset();
  (nodes.clouds as { reset?: () => void } | null)?.reset?.();
  (nodes.taau as { reset?: () => void } | null)?.reset?.();
  // On browser window resizes (not dynRes steps), debounce-rebuild the post chain so WebGPU TRAANode's internal
  // history/depth copies and prePass/scenePass targets never get stuck out of sync after a resize.
  if (fromWindow) {
    clearTimeout(resizeRebuildTimer);
    resizeRebuildTimer = window.setTimeout(() => { if (post) rebuildPost(); }, 150);
  }
}

const prePassAnchorPlaza = new THREE.Vector3(0, PLAZA_TOP, 0);
const prePassAnchorMud = new THREE.Vector3(-19.5, 0.2, 0);
const prePassCullConfig = {
  skip: [
    world.polish.floraGroup,
    world.extraLights.group,
    ...world.batchG.prePassSkip,
    world.gi.probeVis,
    computeGpu.swarmMesh,
  ],
  distCull: [
    { obj: world.batchG.group, anchor: prePassAnchorPlaza, maxDist: 48 },
    { obj: world.polish.orrery, anchor: prePassAnchorPlaza, maxDist: 48 },
    { obj: world.batchH.group, anchor: prePassAnchorPlaza, maxDist: 55 },
    { obj: mud.wheel, anchor: prePassAnchorMud, maxDist: 45 },
    { obj: world.boat.group, anchor: world.boat.group.position, maxDist: 65 },
  ],
  grassCull: (camPos: THREE.Vector3, maxDist: number) => grass.prePassCull(camPos, maxDist),
};

function rebuildPost(): void {
  post?.dispose();
  post = buildPost(renderer, scene, camera, s, [grass.group, world.gi.probeVis, world.batchG.group, world.batchH.group, world.extraLights.group, world.polish.floraGroup, world.polish.orrery, computeGpu.swarmMesh], wao.fallback, world.clouds, {
    terrainShadow: world.terrainShadow,
    extraLights: world.extraLights,
    gi: world.gi,
    batchH: world.batchH,
    computeGpu,
    fluid3d,
    vsmPages,
    prePassCull: prePassCullConfig,
  });
}

// ---- shadows
type ShadowOwner = THREE.Object3D & { shadow?: THREE.LightShadow };
/** Every shadow in the scene (sun, lamps, CSM cascades) with the object that owns it. */
function forEachShadow(fn: (sh: THREE.LightShadow, owner: ShadowOwner) => void): void {
  scene.traverse((o) => {
    const sh = (o as ShadowOwner).shadow;
    if (sh) fn(sh, o);
  });
}
/** VSM wants a larger bias (its map is half-float) and a blur radius. A baked map (autoUpdate off) must be redrawn
 *  once for the new type; the node renderer rebuilds the maps themselves when the type changes. */
function tuneShadow(sh: THREE.LightShadow, owner: ShadowOwner): void {
  const vsm = s.shadows === 'VSM';
  owner.userData.baseBias ??= sh.bias;
  sh.bias = vsm ? Math.min(owner.userData.baseBias, -0.0025) : owner.userData.baseBias;
  sh.radius = vsm ? 6 : 3;
  sh.needsUpdate = true;
}

// ---- cascaded shadows: three's CSMShadowNode on a light of its own, which stands in for the sun while on
let csm: CSMShadowNode | null = null;
let csmSun: THREE.DirectionalLight | null = null;
let csmTuned = false;
/** Dispose all cached RenderObjects so WebGPU BindGroups never retain a destroyed ShadowDepthTexture after shadow-type or CSM changes. */
function flushAllRenderObjects(): void {
  const all = (renderer as unknown as { _objects?: { _renderObjects?: Set<{ dispose(): void }> } })._objects?._renderObjects;
  if (!all) return;
  for (const ro of [...all]) ro.dispose();
}

function setCsm(on: boolean): void {
  if (on && !csm) {
    flushAllRenderObjects();
    csmSun = new THREE.DirectionalLight(0xffffff, 3);
    csmSun.castShadow = true;
    csmSun.shadow.mapSize.setScalar(phone ? 1024 : 2048);
    csmSun.shadow.bias = -0.0003;
    csmSun.shadow.normalBias = 0.04;
    csm = new CSMShadowNode(csmSun, { cascades: 4, maxFar: 700, mode: 'practical', lightMargin: 200 });
    csm.fade = true;
    csmSun.shadow.shadowNode = csm;
    scene.add(csmSun, csmSun.target);
    csmTuned = false; // the cascades' own lights appear on the first frame drawn with it
    world.sun.visible = false;
  } else if (!on && csm) {
    flushAllRenderObjects();
    const oldCsm = csm;
    const oldSun = csmSun!;
    const oldNodes = [...((oldCsm as unknown as { _shadowNodes: { dispose(): void }[] })._shadowNodes ?? [])];
    scene.remove(oldSun, oldSun.target);
    csm = null;
    csmSun = null;
    world.sun.visible = true;
    // Defer GPU ShadowDepthTexture disposal until the in-flight WebGPU Queue.Submit finishes cleanly.
    setTimeout(() => {
      for (const n of oldNodes) n.dispose();
      oldCsm.dispose();
      oldSun.dispose();
    }, 200);
  }
}

const TONE: Record<string, THREE.ToneMapping> = {
  none: THREE.NoToneMapping, Reinhard: THREE.ReinhardToneMapping, ACES: THREE.ACESFilmicToneMapping, AgX: THREE.AgXToneMapping, Neutral: THREE.NeutralToneMapping,
};
const maxAniso = renderer.getMaxAnisotropy();

let wasCloudFly = false;
/** Push one setting into the scene. */
function apply(key: string): void {
  const v = s[key];
  const sc = world.showcase;
  switch (key) {
    case 'pbr':
      for (const [mesh, a, b] of world.dual) mesh.material = v ? a : b;
      break;
    case 'ibl':
      world.hemi.visible = !v;
      if (v) envDirty = true;
      else scene.environment = null;
      break;
    case 'probe':
      envDirty = true;
      break;
    case 'shadows': {
      const useVsmPages = v === 'virtual (paged)';
      renderer.shadowMap.enabled = v !== 'off' && !useVsmPages;
      const nextType = v === 'hard' ? THREE.BasicShadowMap : v === 'VSM' ? THREE.VSMShadowMap : THREE.PCFShadowMap;
      if (!useVsmPages && renderer.shadowMap.type !== nextType) {
        flushAllRenderObjects();
        renderer.shadowMap.type = nextType;
        if (!suppressPostRebuild && post) rebuildPost();
      }
      if (useVsmPages) vsmPages.invalidateAll();
      forEachShadow(tuneShadow);
      break;
    }
    case 'csm':
      setCsm(!!v);
      // Re-apply point-light shadow cap if on a strict 16-texture GPU when CSM toggles.
      if (stageBindingLimit < 22) apply('lampShadows');
      break;
    case 'lamps':
      for (const l of world.lamps) l.visible = !!v;
      break;
    case 'lampShadows': {
      // Older saved settings stored a boolean.
      if (typeof v === 'boolean') s.lampShadows = v ? 'one lamp, live' : 'off';
      const mode = String(s.lampShadows);
      // On GPUs with only 16 textures/samplers per stage, 4 CSM cascades + 6 point shadows + multi-layer PBR
      // would exceed 16 bindings and drop the terrain/plaza pipeline; cap shadow-casting lamps safely there.
      const maxLampShadows = stageBindingLimit >= 22 ? world.lamps.length : (s.csm ? 1 : 2);
      world.lamps.forEach((l, i) => {
        const want = mode.startsWith('all') ? i < maxLampShadows : (mode.startsWith('one') && i === 0);
        l.castShadow = want;
        l.shadow.autoUpdate = !mode.endsWith('baked');
        l.shadow.needsUpdate = true;
      });
      break;
    }
    case 'bloom':
      // Older saved settings stored a boolean.
      if (typeof v === 'boolean') s.bloom = v ? 'energy-conserving' : 'off';
      break;
    case 'shadowLod':
      lampTier.fill(-1);
      break;
    case 'lodLights':
      world.lodLights.visible = !!v;
      break;
    case 'sky':
    case 'atmosphere': {
      const mode = String(s.atmosphere ?? (s.sky ? 'physical (Hillaire)' : 'flat'));
      world.atmosphere.skyMesh.visible = mode === 'physical (Hillaire)';
      world.sky.visible = mode === 'Preetham';
      world.flatSky.visible = mode === 'flat';
      lastEnvSun.set(9, 9, 9);
      break;
    }
    case 'rayleighSpace':
      lastEnvSun.set(9, 9, 9);
      break;
    case 'clouds':
      // Migrate older saved boolean settings (`true` → `'volumetric'`, `false` → `'off'`).
      if (typeof v === 'boolean') s.clouds = v ? 'volumetric' : 'off';
      world.sky.cloudCoverage.value = s.clouds === 'flat' ? Number(s.cloudCoverage ?? 0.48) * 0.8 : 0;
      lastEnvSun.set(9, 9, 9);
      break;
    case 'cloudPreset': {
      const preset = CLOUD_PRESETS[String(v)];
      if (preset) {
        Object.assign(s, preset);
        if (s.clouds === 'flat') world.sky.cloudCoverage.value = preset.cloudCoverage * 0.8;
        if (typeof ui !== 'undefined') ui.refresh();
        lastEnvSun.set(9, 9, 9);
      }
      (post?.nodes.clouds as { reset?: () => void } | null)?.reset?.();
      break;
    }
    case 'cloudCoverage':
      if (s.clouds === 'flat') world.sky.cloudCoverage.value = Number(v) * 0.8;
      (post?.nodes.clouds as { reset?: () => void } | null)?.reset?.();
      break;
    case 'cloudType':
    case 'cloudDensity':
    case 'cloudSilver':
    case 'cloudCirrus':
    case 'cloudAltitude':
    case 'cloudPhase':
    case 'cloudNoise':
      (post?.nodes.clouds as { reset?: () => void } | null)?.reset?.();
      break;
    case 'cloudFly':
      if (v && !wasCloudFly) {
        wasCloudFly = true;
        if (s.clouds !== 'volumetric') {
          s.clouds = 'volumetric';
          world.sky.cloudCoverage.value = 0;
          if (post) rebuildPost();
        }
        const flyY = Number(s.cloudAltitude ?? 1350) + 620;
        camera.position.set(0, flyY, -320);
        controls.target.set(220, flyY - 40, 480);
        controls.update();
        (post?.nodes.clouds as { reset?: () => void } | null)?.reset?.();
      } else if (!v && wasCloudFly) {
        wasCloudFly = false;
        camera.position.copy(HOME_CAM);
        controls.target.copy(HOME_TARGET);
        controls.update();
        (post?.nodes.clouds as { reset?: () => void } | null)?.reset?.();
      }
      break;
    case 'normalMaps':
      for (const [m, t] of world.normalMapped) { m.normalMap = v ? t : null; m.needsUpdate = true; }
      world.surface.uNormalStrength.value = v ? 1 : 0;
      break;
    case 'tilingMode':
      world.surface.uTilingMode.value = v === 'hex-tiling' ? 2 : v === 'tile hiding' ? 1 : 0;
      break;
    case 'terrainVt':
      world.terrainVT.uEnabled.value = v ? 1 : 0;
      break;
    case 'terrainLod': {
      const useQt = v === 'quadtree LOD' && !!s.pbr;
      world.terrain.visible = !useQt;
      world.quadtreeTerrain.mesh.visible = useQt;
      break;
    }
    case 'pomShadows':
      world.surface.uPomShadows.value = v ? 1 : 0;
      break;
    case 'decals':
      world.surface.uDecals.value = v ? 1 : 0;
      break;
    case 'detailNormals':
      world.surface.uDetailNormals.value = v ? 1 : 0;
      break;
    case 'interiorGlass':
      world.pavilion.uniforms.uInterior.value = v ? 1 : 0;
      break;
    case 'clearcoat':
      sc.knotMat.clearcoat = v ? 1 : 0;
      sc.knotMat.needsUpdate = true;
      break;
    case 'transmission':
      for (const m of [sc.glass, sc.bubble]) {
        m.transmission = v ? 1 : 0;
        m.transparent = !v;
        m.opacity = v ? 1 : m === sc.glass ? 0.25 : 0.15;
        m.needsUpdate = true;
      }
      break;
    case 'sheen':
      sc.cushion.sheen = v ? 1 : 0;
      sc.bubble.iridescence = v ? 1 : 0;
      sc.cushion.needsUpdate = sc.bubble.needsUpdate = true;
      break;
    case 'aniso':
      for (const t of world.textures) {
        if ((t as THREE.Texture & { isRenderTargetTexture?: boolean }).isRenderTargetTexture) continue;
        t.anisotropy = v === 'max' ? maxAniso : v === '4×' ? Math.min(4, maxAniso) : 1;
        t.needsUpdate = true;
      }
      break;
    case 'mipmaps':
      for (const t of world.textures) {
        if ((t as THREE.Texture & { isRenderTargetTexture?: boolean }).isRenderTargetTexture) continue;
        t.minFilter = v ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
        t.needsUpdate = true;
      }
      break;
    case 'water': {
      // Older saved settings stored 'planar reflection' for the default quality water; migrate to 'waves (Crest)'.
      if (v === 'planar reflection') s.water = 'waves (Crest)';
      const mode = String(s.water);
      world.crestWater.mesh.visible = mode === 'waves (Crest)';
      world.water.visible = mode === 'flat planar';
      world.cheapWater.visible = mode === 'cheap';
      break;
    }
    case 'waterCaustics':
      world.crestWater.setCaustics(!!v);
      break;
    case 'boat':
      world.boat.setMode(v === 'WASD steer' || v === 'off' ? v : 'auto sail');
      break;
    case 'stream':
      world.stream.setEnabled(!!v);
      break;
    case 'wetCaustics':
      world.plazaUniforms.uWetCaustics.value = v ? 1 : 0;
      break;
    case 'particles':
      world.particles.visible = !!v;
      break;
    case 'dof':
      if (typeof v === 'boolean') s.dof = v ? 'cinematic bokeh' : 'off';
      break;
    case 'toneMap':
      renderer.toneMapping = TONE[v as string] ?? THREE.AgXToneMapping;
      break;
    case 'exposure':
      renderer.toneMappingExposure = Number(v);
      break;
    case 'renderScale':
      scale = Number(v);
      resize();
      break;
    case 'autoRotate':
      controls.autoRotate = !!v;
      break;
    case 'worldAo':
      wao.uniforms.uWaoOn.value = v ? 1 : 0;
      break;
    case 'giMode':
      world.gi.uniforms.uGiMode.value = v === 'off' ? 0 : v === 'sky visibility' ? 1 : v === 'probes only' ? 2 : 3;
      break;
    case 'giEncoding':
      world.gi.uniforms.uGiEncoding.value = v === 'ambient cube' ? 1 : 0;
      break;
    case 'giLeak':
      world.gi.uniforms.uGiLeak.value = v === 'trilinear only' ? 0 : 1;
      break;
    case 'aoModel':
      world.gi.uniforms.uAoModel.value = v === 'classic' ? 0 : 1;
      break;
    case 'specOcc':
      world.gi.uniforms.uSpecOcc.value = v === 'scalar' ? 0 : 1;
      break;
    case 'drawStress':
      world.batchH.setDrawStress(String(v) as DrawStressMode);
      break;
    case 'oitMode':
      world.batchH.setOitMode(String(v) as OitMode);
      break;
    case 'vrsRecon':
      world.batchH.uniforms.uVrsRecon.value = v === 'duplicate' ? 0 : v === 'deblock' ? 1 : 2;
      break;
    case 'view':
      wao.uniforms.uWaoDebug.value = v === 'world occlusion' ? 1 : 0;
      world.crestWater.setDebugCascades(v === 'water cascades');
      world.clusters.setDebug(v === 'clusters' ? 'clusters' : v === 'LOD error' ? 'error' : 'off');
      world.terrainVT.uDebug.value = v === 'terrain VT pages' ? 1 : 0;
      world.quadtreeTerrain.uLodDebug.value = v === 'terrain LOD' ? 1 : 0;
      fxPanel.show(v === 'shader features');
      break;
    case 'pom':
      world.plazaUniforms.uPom.value = v ? 1 : 0;
      break;
    case 'rain':
      world.plazaUniforms.uWet.value = Number(v);
      world.pavilion.uniforms.uWet.value = Number(v);
      break;
    case 'mud':
      mud.setEnabled(!!v);
      break;
    case 'characterPush': {
      if (s.characterMode === 'off') s.characterMode = 'reactive IK';
      const pushDir = character.worldPos.clone().sub(camera.position);
      pushDir.y = Math.max(0.18, pushDir.y * 0.25 + 0.28);
      character.applyImpulse(pushDir, 9.2);
      s.characterMode = 'ragdoll';
      ui.refresh();
      break;
    }
    // Wind is read every frame (grass.update); the post chain's settings rebuild it (CHAIN_KEYS) or are read in
    // post.update.
  }
  if (!suppressPostRebuild && CHAIN_KEYS.includes(key)) rebuildPost();
}

function applyAll(): void {
  suppressPostRebuild = true;
  try {
    for (const k of Object.keys(s)) if (k !== 'renderScale') apply(k);
  } finally {
    suppressPostRebuild = false;
  }
  rebuildPost();
}

function applySettingsSnapshot(next: Settings): void {
  Object.assign(s, next);
  // Keep GPU compute swarm off on iOS/iPadOS WebGPU during preset switches & benchmarks to respect WebKit VRAM limits.
  if (isIOS && isWebGPU) s.computeSwarm = false;
  scale = Number(s.renderScale);
  // Update pixelRatio & drawing buffer BEFORE rebuilding the post chain so every new RenderTarget starts at the exact target size.
  renderer.setPixelRatio(pixelRatio());
  renderer.setSize(innerWidth, innerHeight);
  applyAll();
  resize();
  ui.refresh();
}

function resetCamera(): void {
  if (s.cloudFly) { s.cloudFly = false; wasCloudFly = false; ui.refresh(); save(); }
  orbitVelYaw = 0;
  orbitVelPitch = 0;
  focusGlideT = 0;
  tour.cancelGlide();
  camera.position.copy(HOME_CAM);
  controls.target.copy(HOME_TARGET);
  controls.update();
  (post?.nodes.clouds as { reset?: () => void } | null)?.reset?.();
}

const isTouchDevice = phone || matchMedia('(pointer: coarse)').matches || navigator.maxTouchPoints > 0;
const touchPad = buildTouchControls(resetCamera, isTouchDevice);

const ui = buildUi(s, (key) => {
  apply(key);
  save();
}, (name) => {
  // 'defaults' = as on first load: every setting back to DEFAULTS (plus the Phone preset on phones).
  if (name === 'defaults') Object.assign(s, DEFAULTS, phone ? PRESETS.Phone : isIPad ? { ...PRESETS.Medium, renderScale: 0.85, computeSwarm: false } : {});
  else Object.assign(s, PRESETS[name]);
  if (isIOS && isWebGPU) s.computeSwarm = false;
  scale = Number(s.renderScale);
  renderer.setPixelRatio(pixelRatio());
  renderer.setSize(innerWidth, innerHeight);
  applyAll();
  resize();
  ui.refresh();
  save();
}, () => openDiagnostics(), () => runBenchmark(), () => touchPad.toggle(), touchPad.isVisible(), () => soundscape.toggle());
ui.setBackend(backendName, backendWhy);
if (urlPreset && PRESETS[urlPreset]) ui.setActivePreset(urlPreset);
else if (phone && !localStorage.getItem(STORE)) ui.setActivePreset('Phone');
else if (isIPad && !localStorage.getItem(STORE)) ui.setActivePreset('Medium');

/** Settings → Diagnostics, or ?diag in the URL: the per-pass timing card and the sweep (diagnostics.ts). */
let diag: Diagnostics | null = null;
let bench: BenchmarkRunner | null = null;
function parseBenchTarget(raw: string | null): BenchTarget {
  if (raw) {
    const match = BENCH_TARGETS.find((t) => t.toLowerCase() === raw.trim().toLowerCase());
    if (match) return match;
  }
  return phone ? 'Phone' : isIPad ? 'Medium' : 'All';
}
const defaultBenchTarget = parseBenchTarget(params.get('bench') || params.get('benchmark'));

function openDiagnostics(): Diagnostics {
  if (!diag) {
    diag = new Diagnostics(renderer, gpu, s, (key) => { apply(key); ui.refresh(); });
    diag.benchTarget = defaultBenchTarget;
    bench = new BenchmarkRunner({
      s, camera, controls, diag,
      applyPreset: applySettingsSnapshot,
      getDrawStats: () => ({ draws: renderer.info.render.drawCalls, tris: renderer.info.render.triangles }),
      onProgress: (status) => { if (diag) { diag.benchStatus = status; diag.redraw(); } },
      onDone: (report) => { if (diag) { diag.benchReport = report; diag.benchStatus = 'done'; diag.redraw(); } },
    });
    diag.onBenchClick = (target) => {
      if (bench?.running) bench.cancel();
      else void runBenchmark(target);
    };
    diag.isBenchRunning = () => !!bench?.running;
  }
  diag.show();
  return diag;
}

function runBenchmark(target?: BenchTarget) {
  const d = openDiagnostics();
  if (target) {
    d.benchTarget = target;
    d.redraw();
  }
  if (bench!.running) return Promise.resolve(null);
  return bench!.run(d.benchTarget);
}

let saveTimer = 0;
function save(): void {
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => { try { localStorage.setItem(STORE, JSON.stringify(s)); } catch { /* storage blocked: settings just won't persist */ } }, 300);
}

addEventListener('resize', () => resize(true));
addEventListener('orientationchange', () => { setTimeout(() => resize(true), 120); });
window.visualViewport?.addEventListener('resize', () => resize(true));
// Unrestricted free-fly camera movement (WASD / Arrows move along view direction, E/Space up, Q/C down, Shift 3× boost,
// R resets to plaza) plus 'G' radial wind gust. Yields WASD/Arrows to the boat when Boat → WASD steer is active.
const moveKeys = new Set<string>();
const flyFwd = new THREE.Vector3();
const flyRight = new THREE.Vector3();
const flyDelta = new THREE.Vector3();
const WORLD_UP = new THREE.Vector3(0, 1, 0);
const FLY_KEYS = new Set(['w', 'a', 's', 'd', 'q', 'e', 'c', ' ', 'shift', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright']);
addEventListener('keydown', (e) => {
  const tag = (e.target as HTMLElement | null)?.tagName;
  if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
  const k = e.key.toLowerCase();
  if (k === 'g') {
    world.wind.triggerGust(controls.target.x, controls.target.z);
    const gx = -15.2 - controls.target.x, gz = 13.8 - controls.target.z;
    fluid3d.triggerGust(gx || 1, gz || 0.5, 7.5);
    cloth.triggerGust(0 - controls.target.x, 10.5 - controls.target.z, 22.0);
    character.triggerGust(controls.target.x, controls.target.z, 16.0);
    return;
  }
  if (k === 'f' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    if (e.shiftKey) {
      s.characterMode = 'reactive IK';
      character.standUp();
      ui.refresh();
      save();
    } else {
      if (s.characterMode === 'off') s.characterMode = 'reactive IK';
      const pushDir = character.worldPos.clone().sub(camera.position);
      pushDir.y = Math.max(0.18, pushDir.y * 0.25 + 0.28);
      character.applyImpulse(pushDir, 9.2);
      s.characterMode = 'ragdoll';
      ui.refresh();
      save();
    }
    return;
  }
  if (k === 'r' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    resetCamera();
    return;
  }
  if (FLY_KEYS.has(k)) {
    moveKeys.add(k);
    if (k === ' ' || k.startsWith('arrow')) e.preventDefault();
  }
});
addEventListener('keyup', (e) => { moveKeys.delete(e.key.toLowerCase()); });
addEventListener('blur', () => { moveKeys.clear(); });

// ---- the loop
let lastNow = performance.now();
const lastEnvSun = new THREE.Vector3(9, 9, 9);
let envDirty = true;
let frameNo = 0;
/** Lamp shadow-map size tier currently allocated per lamp (-1 = not yet chosen). */
const lampTier: number[] = [];
const LAMP_TIERS = [1024, 512, 256];
const csmKey = new THREE.Vector3();

/** Per-frame shadow scheduling: distance-based lamp shadow cadence (fixed 512² to avoid WebGPU texture churn), daytime skip, staggered far cascades. */
function scheduleShadows(): void {
  frameNo++;
  const liveLampShadows = !String(s.lampShadows).endsWith('baked');
  world.lamps.forEach((l, i) => {
    if (!l.castShadow) return;
    // Skip live 6-face point-light shadow cubemap updates while lamps are off during the day.
    const lit = l.visible && l.intensity > 0.01;
    if (!liveLampShadows) {
      l.shadow.autoUpdate = false;
      return;
    }
    if (!lit) {
      l.shadow.autoUpdate = false;
      return;
    }
    // Never mutate shadow.mapSize dynamically at runtime (WebGPU r186 destroys the bound PointShadowDepthTexture
    // out from under cached renderContexts); instead use shadowLod to stagger update cadence by distance!
    const d = camera.position.distanceTo(l.position);
    const stride = s.shadowLod ? (d < 18 ? 1 : d < 40 ? 4 : 12) : 1;
    l.shadow.autoUpdate = stride === 1;
    if (stride > 1 && (frameNo + i) % stride === 0) l.shadow.needsUpdate = true;
  });
  if (csm && csm.lights.length) {
    if (!csmTuned) {
      // CSMShadowNode scales each cascade's bias by its index; v0.5.0 used the same bias for all four.
      for (const l of csm.lights) {
        l.shadow!.bias = -0.0003;
        l.shadow!.normalBias = 0.04;
        l.userData.baseBias = -0.0003;
        tuneShadow(l.shadow!, l);
      }
      csmTuned = true;
    }
    csm.lights.forEach((l, i) => {
      const far = i >= 2 && !!s.cascadeStagger;
      l.shadow!.autoUpdate = !far;
      if (far && frameNo % 4 === (i === 2 ? 0 : 2)) l.shadow!.needsUpdate = true;
    });
  }
}
let fpsAcc = 0, fpsFrames = 0, fps = 0, ms = 0, cpuMs = 0;
const gpu = new GpuTimer(renderer);
const autoBench = params.has('bench') || params.has('benchmark');
if (params.has('diag') || autoBench) openDiagnostics();
let dynTimer = 0;
let time = 0;
let autoBenchStarted = false;
const bufSize = new THREE.Vector2();

function frame(): void {
  if (Math.round(innerWidth) !== lastVpW || Math.round(innerHeight) !== lastVpH) {
    resize(true);
  }
  const now = performance.now();
  const cpuStart = now;
  const realDt = (now - lastNow) / 1000; // for the stats: the clamped dt below would hide slow frames
  const dt = Math.min(realDt, 0.1);
  lastNow = now;
  time += dt;
  if (s.timeFlow) {
    s.hour = (Number(s.hour) + dt / 60) % 24;
    if (Math.floor(time * 2) !== Math.floor((time - dt) * 2)) ui.refresh();
  }
  if (bench?.running) {
    bench.tick(now);
  } else {
    if (s.cloudFly && moveKeys.size === 0 && !touchPad.active) {
      // C6: gentle scenic cruise through the sunlit volumetric cloud deck (tracks active cloud altitude).
      const ang = time * 0.045;
      const flyBase = Number(s.cloudAltitude ?? 1350) + 620;
      camera.position.set(Math.cos(ang) * 420, flyBase + Math.sin(time * 0.12) * 85, Math.sin(ang) * 420);
      controls.target.set(Math.cos(ang + 0.55) * 640, flyBase - 20 + Math.cos(time * 0.09) * 70, Math.sin(ang + 0.55) * 640);
    }
    const useKeyFly = moveKeys.size > 0 && s.boat !== 'WASD steer';
    if (useKeyFly || touchPad.active) {
      const fwdKey = useKeyFly ? ((moveKeys.has('w') || moveKeys.has('arrowup') ? 1 : 0) - (moveKeys.has('s') || moveKeys.has('arrowdown') ? 1 : 0)) : 0;
      const strafeKey = useKeyFly ? ((moveKeys.has('d') || moveKeys.has('arrowright') ? 1 : 0) - (moveKeys.has('a') || moveKeys.has('arrowleft') ? 1 : 0)) : 0;
      const vertKey = useKeyFly ? ((moveKeys.has('e') || moveKeys.has(' ') ? 1 : 0) - (moveKeys.has('q') || moveKeys.has('c') ? 1 : 0)) : 0;
      const fwdIn = Math.max(-1, Math.min(1, fwdKey + touchPad.moveY));
      const strafeIn = Math.max(-1, Math.min(1, strafeKey + touchPad.moveX));
      const vertIn = Math.max(-1, Math.min(1, vertKey + touchPad.moveZ));
      if (Math.abs(fwdIn) > 1e-4 || Math.abs(strafeIn) > 1e-4 || Math.abs(vertIn) > 1e-4) {
        if (s.autoRotate) {
          s.autoRotate = false;
          controls.autoRotate = false;
          ui.refresh();
          save();
        }
        focusGlideT = 0;
        camera.getWorldDirection(flyFwd).normalize();
        flyRight.crossVectors(flyFwd, WORLD_UP);
        if (flyRight.lengthSq() < 1e-6) flyRight.set(1, 0, 0);
        else flyRight.normalize();
        flyDelta.set(0, 0, 0)
          .addScaledVector(flyFwd, fwdIn)
          .addScaledVector(flyRight, strafeIn)
          .addScaledVector(WORLD_UP, vertIn);
        const mag = Math.min(1, Math.hypot(fwdIn, strafeIn, vertIn));
        if (flyDelta.lengthSq() > 1e-8) {
          // Scale speed gently with altitude so close-up inspection stays precise while valley flight feels brisk.
          const groundH = heightAt(camera.position.x, camera.position.z);
          const altBoost = 1 + Math.min(3.5, Math.max(0, camera.position.y - groundH) / 35);
          const speed = 15 * altBoost * (useKeyFly && moveKeys.has('shift') ? 3 : 1) * mag;
          flyDelta.normalize().multiplyScalar(speed * dt);
          camera.position.add(flyDelta);
          controls.target.add(flyDelta);
          // Clamp softly within the 1.4 km world extent (up to 3.6 km so you can fly right through the cloud deck).
          const LIM = 640;
          camera.position.x = Math.max(-LIM, Math.min(LIM, camera.position.x));
          camera.position.z = Math.max(-LIM, Math.min(LIM, camera.position.z));
          camera.position.y = Math.min(3600, camera.position.y);
        }
      }
    }
    // Apply cursor-pivot orbit rotation (rigidly orbits both camera & controls.target around orbitPivot with smooth inertia)
    if (Math.abs(orbitVelYaw) > 1e-5 || Math.abs(orbitVelPitch) > 1e-5) {
      const k = orbitDragging ? 0.55 : Math.min(1, dt * 12);
      const stepYaw = orbitVelYaw * k;
      const stepPitch = orbitVelPitch * k;
      orbitVelYaw -= stepYaw;
      orbitVelPitch -= stepPitch;
      if (!orbitDragging) {
        const decay = Math.exp(-9 * dt);
        orbitVelYaw *= decay;
        orbitVelPitch *= decay;
      }
      orbitOffCam.copy(camera.position).sub(orbitPivot);
      orbitOffTgt.copy(controls.target).sub(orbitPivot);
      if (Math.abs(stepYaw) > 1e-6) {
        orbitQYaw.setFromAxisAngle(orbitUp, stepYaw);
        orbitOffCam.applyQuaternion(orbitQYaw);
        orbitOffTgt.applyQuaternion(orbitQYaw);
      }
      if (Math.abs(stepPitch) > 1e-6) {
        orbitView.copy(orbitOffTgt).sub(orbitOffCam).normalize();
        const curPitch = Math.asin(Math.max(-0.999, Math.min(0.999, orbitView.y)));
        const maxP = 1.46; // ±83.6° so camera never flips over zenith/nadir
        const clampedStep = Math.max(-maxP - curPitch, Math.min(maxP - curPitch, stepPitch));
        if (Math.abs(clampedStep) > 1e-6) {
          orbitRight.crossVectors(orbitView, orbitUp);
          if (orbitRight.lengthSq() > 1e-6) {
            orbitRight.normalize();
            orbitQPitch.setFromAxisAngle(orbitRight, clampedStep);
            orbitOffCam.applyQuaternion(orbitQPitch);
            orbitOffTgt.applyQuaternion(orbitQPitch);
          }
        }
      }
      camera.position.copy(orbitPivot).add(orbitOffCam);
      controls.target.copy(orbitPivot).add(orbitOffTgt);
    }
    // Smooth double-click focus glide & v1.0.0 guided showcase tour glide
    if (moveKeys.size > 0 || touchPad.active) tour.cancelGlide();
    tour.update(dt);
    if (focusGlideT > 0) {
      focusGlideT = Math.min(1, focusGlideT + dt * 3.0);
      const ease = 1 - Math.pow(1 - focusGlideT, 3);
      controls.target.lerpVectors(focusStartTgt, focusEndTgt, ease);
      if (focusGlideT >= 1) focusGlideT = 0;
    }
    controls.update();
    // Stay gently above terrain/plaza surface without restricting exploration height or polar look angles.
    let floor = heightAt(camera.position.x, camera.position.z) + 0.35;
    if (Math.abs(camera.position.x) < PLAZA_HALF && Math.abs(camera.position.z) < PLAZA_HALF) floor = Math.max(floor, PLAZA_TOP + 0.35);
    if (camera.position.y < floor) camera.position.y = floor;
    camera.updateMatrixWorld();
  }

  const hour = Number(s.hour);
  const season = (String(s.season) as Season) || 'Summer';
  world.update(dt, time, camera, hour, { flowClouds: true });
  // Detect live camera submersion early so atmosphere/auto-exposure/post share the exact same value.
  const camGround = heightAt(camera.position.x, camera.position.z);
  const inLakeBasin = camGround < WATER_Y + 0.05 && Math.hypot(camera.position.x - LAKE.x, (camera.position.z - LAKE.z) * 0.8) < LAKE.r + 8;
  const surfY = s.water === 'waves (Crest)' ? evalWaterHeight(camera.position.x, camera.position.z, time, Number(s.wind)) : WATER_Y;
  const subDepth = inLakeBasin ? surfY - camera.position.y : -1;
  const tSub = Math.max(0, Math.min(1, (subDepth + 0.08) / 0.22));
  const underwater = tSub * tSub * (3 - 2 * tSub);

  // Batch E1 + E8 + E10: Hillaire atmosphere LUTs, weather state machine (snow/rain/rainbow), and EV auto-exposure.
  const atmoMode = (String(s.atmosphere ?? 'physical (Hillaire)') as AtmosphereMode);
  world.atmosphere.update({
    dt, time, sunDir: world.sunDir, night: world.night,
    mode: atmoMode,
    rayleighSpace: (String(s.rayleighSpace ?? 'LMS') as RayleighSpace),
    weatherMode: (String(s.weather ?? 'Manual') as WeatherMode),
    manualRain: Number(s.rain),
    manualWind: Number(s.wind),
    manualCloudCov: Number(s.cloudCoverage ?? 0.48),
    manualCloudType: Number(s.cloudType ?? 0.62),
    manualSnow: Number(s.snowCover ?? 0),
    underwater,
    autoExposureOn: !!s.autoExposure,
    manualExposure: Number(s.exposure),
  });
  const effRain = world.atmosphere.weather.rain;
  const effWind = world.atmosphere.weather.wind;
  const effSnow = world.atmosphere.weather.snow;
  world.surface.uSnow.value = effSnow;
  world.plazaUniforms.uWet.value = effRain;
  world.pavilion.uniforms.uWet.value = effRain;
  renderer.toneMappingExposure = world.atmosphere.autoExposure;
  // Sync sky dome visibility cleanly (Hillaire vs Preetham vs flat)
  world.sky.visible = atmoMode === 'Preetham';
  world.flatSky.visible = atmoMode === 'flat';
  // E3 campfire + E6/E7 area & clustered festoon lights + Batch G materials & characters
  world.campfire.update(time, world.night, !!s.campfireSmoke);
  world.extraLights.update(camera, world.night, world.sunDir.y, {
    festoon: (String(s.festoonLights ?? 'clustered') as FestoonMode),
    areaLights: !!s.areaLights,
    sphereNewton: s.sphereSpec !== 'representative point',
  });
  const specAaMode = (String(s.specAa ?? 'both') as SpecAaMode);
  world.surface.uSpecAa.value = specAaMode === 'off' ? 0 : specAaMode === 'Toksvig' ? 1 : specAaMode === 'Kaplanyan curvature' ? 2 : 3;
  world.surface.uThinFilm.value = s.thinFilm ? 1 : 0;
  world.batchG.update({
    multiScatter: (String(s.multiScatter ?? 'HDRP') as MultiScatterMode),
    whiteFurnace: !!s.whiteFurnace,
    layerCoverage: Number(s.layerCoverage ?? 0.68),
    layerThickness: Number(s.layerThickness ?? 0.55),
    layerCollapse: !!s.layerCollapse,
    thinFilm: !!s.thinFilm,
    clothBrdf: (String(s.clothBrdf ?? 'Charlie') as ClothBrdfMode),
    sssMode: (String(s.sssMode ?? 'screen-space (Burley)') as SssMode),
    sssMfp: Number(s.sssMfp ?? 0.65),
    specAa: specAaMode,
    view: String(s.view),
    time,
    sunDir: world.sunDir,
    sunCol: world.sun.color,
    night: world.night,
    windStrength: effWind,
  });

  // Batch F: Priority-relit 8×3×8 SH probe grid (F1–F3, F7, F8)
  world.gi.update({
    sunDir: world.sunDir,
    sunColor: world.sun.color,
    skyZenith: world.atmosphere.zenithColor,
    skyHorizon: world.atmosphere.horizonColor,
    night: world.night,
    lampsOn: !!s.lamps,
    fireIntensity: world.campfire.fireIntensity,
    mode: (String(s.giMode ?? 'SSGI + probes') as GiMode),
    frozen: !!s.giFrozen,
    debugView: String(s.view),
  });

  // Batch H: Decoupled particle light atlas & draw-stress animation (H1–H6)
  world.batchH.update({
    time,
    sunDir: world.sunDir,
    sunColor: world.sun.color,
    skyColor: world.atmosphere.zenithColor,
    night: world.night,
    lampsOn: !!s.lamps,
    fireIntensity: world.campfire.fireIntensity,
    showAtlas: s.view === 'particle light atlas',
  });

  world.boat.step(dt, time, effWind);
  world.polish.update({
    time,
    wind: s.windAnim ? effWind : 0,
    snow: effSnow,
    season,
    sunDir: world.sunDir,
    sunColor: world.sun.color,
    night: world.night,
    boatActive: s.boat !== 'off',
  });
  soundscape.update({
    cameraPos: camera.position,
    wind: effWind,
    rain: effRain,
    fireIntensity: world.campfire.fireIntensity,
    campfireOn: !!s.campfireSmoke,
    streamOn: !!s.stream,
    underwater,
    time,
  });
  world.wind.update(dt, time, s.windAnim ? effWind : 0, camera, world.boat.motor);
  world.stream.update(time, effWind, world.sunDir, world.sun.color, world.night);
  mud.update(dt, effRain);
  world.flare.visible = world.flare.visible && !!s.flare && (s.view === 'final' || s.view === 'shader features');
  forest.update(camera, {
    instancing: !!s.instancing, lod: !!s.lod, smoothLod: !!s.smoothLod, impostors: !!s.impostors,
    lodColours: !!s.lodColours, culling: !!s.culling, windAnim: !!s.windAnim, season,
    sunDir: world.sunDir, sunColor: world.sun.color, night: world.night, deviceFactor: phone ? 0.65 : 1.0,
    taaActive: s.aa === 'TAA' || s.upscaler === 'TAAU (temporal)',
  });
  grass.update(camera, {
    density: Number(s.grass), distanceLod: !!s.grassLod, culling: !!s.culling,
    wind: !!s.windAnim, windStrength: effWind, time, season,
    sunDir: world.sunDir, sunColor: world.sun.color, night: world.night,
  });
  world.clusters.update(camera, renderer.getDrawingBufferSize(bufSize).y || innerHeight, !!s.lod);
  const useQtTerrain = (s.terrainLod === 'quadtree LOD' || s.view === 'terrain LOD') && !!s.pbr;
  world.terrain.visible = !useQtTerrain;
  world.quadtreeTerrain.update(camera, {
    enabled: useQtTerrain,
    culling: !!s.culling,
    lodDebug: s.view === 'terrain LOD',
  });

  if (csmSun) {
    // The CSM light points along the key light (the moon's direction at night) and takes its colour.
    if (world.night > 0.5) csmKey.copy(world.sun.position).sub(world.sun.target.position).normalize();
    else csmKey.copy(world.sunDir);
    csmSun.position.copy(csmKey);
    csmSun.target.position.set(0, 0, 0);
    csmSun.updateMatrixWorld();
    csmSun.target.updateMatrixWorld();
    csmSun.color.copy(world.sun.color);
    csmSun.intensity = world.sun.intensity;
  }

  if (!waoBaked) {
    waoBaked = true;
    wao.bake(renderer, scene, [grass.group, world.particles, mud.wheel], world.groundMeshes);
  }

  const cpuLogicEnd = performance.now();
  camera.updateProjectionMatrix();
  // 'pre': the boat wake, water cascades & caustics, the air's shadow map (drawn in post.update) and a live probe's cube face.
  renderer.info.reset();
  gpu.begin('pre');
  world.terrainShadow.update(renderer, world.sunDir, !!s.terrainShadows);
  world.terrainVT.update(renderer, camera, !!s.terrainVt || s.view === 'terrain VT pages', s.view === 'terrain VT pages');
  // v0.20.0 WebGPU Compute upgrades: progressive path-tracer reference, 4096-particle GPU swarm+culler & 192-probe GPU SDF pass
  computeGpu.update(renderer, camera, {
    dt, time, sunDir: world.sunDir, sunColor: world.sun.color,
    skyZenith: world.atmosphere.zenithColor, skyHorizon: world.atmosphere.horizonColor,
    night: world.night, wind: effWind, whiteFurnace: !!s.whiteFurnace,
    ptMode: (String(s.pathTraceRef ?? 'off') as PathTraceMode),
    ptView: s.view === 'path trace reference',
    bvhHeatView: s.view === 'BVH traversal',
    computeSwarm: !!s.computeSwarm,
  });
  fluid3d.update(renderer, {
    dt, time, wind: effWind, fireIntensity: world.campfire.fireIntensity,
    enabled: (!!s.campfireSmoke && !!s.fluidSmoke) || s.view === 'fluid velocity',
  });
  vsmPages.update(renderer, scene, camera, world.sunDir, {
    enabled: s.shadows === 'virtual (paged)' || s.view === 'VSM shadow pages',
    night: world.night,
    hide: [grass.group, world.particles, world.gi.probeVis, computeGpu.swarmMesh],
  });
  cloth.update(renderer, camera, { dt, time, wind: effWind, enabled: !!s.clothSim });
  character.update(camera, {
    dt, time, wind: effWind,
    mode: String(s.characterMode ?? 'reactive IK') as CharacterMode,
    boatPos: world.boat.group.position,
  });
  carShowcase.update({
    time, sunDir: world.sunDir, sunColor: world.sun.color, night: world.night,
    paintMode: String(s.carPaint ?? 'metamaterial flop') as CarPaintMode,
    showGallery: !!s.textureGallery,
    showCar: !!s.carExhibit,
  });
  world.boat.updateWake(renderer);
  world.crestWater.update(renderer, camera, time, effWind, effRain, world.sunDir, world.sun.color, world.night);
  world.clouds.update(renderer, camera, time, effWind, effRain, world.sunDir, world.sun.color, world.night, {
    volumetric: s.clouds === 'volumetric' || s.view === 'cloud cost',
    coverage: world.atmosphere.weather.cloudCoverage,
    type: world.atmosphere.weather.cloudType,
    density: Number(s.cloudDensity ?? 1.25),
    silver: Number(s.cloudSilver ?? 1.25),
    cirrus: Number(s.cloudCirrus ?? 0.45),
    altitude: Number(s.cloudAltitude ?? 1350),
    phase: String(s.cloudPhase ?? 'Horizon (Nubis)'),
    noise: String(s.cloudNoise ?? 'Alligator (Nubis³)'),
    shadows: !!s.cloudShadows,
  });
  const focusDist = s.dofFocusBoat && s.boat !== 'off'
    ? camera.position.distanceTo(world.boat.group.position)
    : camera.position.distanceTo(controls.target);
  post!.update({
    dt, time, sunDir: world.sunDir, sunColor: world.sun.color, night: world.night, rain: effRain,
    focus: focusDist, underwater, underwaterDepth: Math.max(0, subDepth),
    horizonColor: atmoMode === 'physical (Hillaire)' ? world.atmosphere.horizonColor : undefined,
    zenithColor: world.atmosphere.zenithColor,
    snow: effSnow, wind: effWind, fogMul: world.atmosphere.weather.fogMul,
    fireIntensity: world.campfire.fireIntensity,
    smokeOn: !!s.campfireSmoke,
    smokeMoment: s.smokeShadows !== 'Beer',
    terrainShadowsOn: !!s.terrainShadows,
    froxelPhase: String(s.froxelPhase ?? 'Cornette-Shanks'),
    nightLook: String(s.nightLook ?? 'Purkinje'),
    sssMfp: Number(s.sssMfp ?? 0.65),
    bustWorldPos: world.batchG.bustWorldPos,
    splitWipe: tour.splitEnabled,
    splitX: tour.splitX,
  });

  // A live probe draws one cube face a frame (counted in the stats, as it is part of the frame's cost).
  if (s.ibl && String(s.probe).startsWith('scene, live') && !envDirty) probe.step(renderer, camera.position);
  gpu.end();
  scheduleShadows();
  // Shadow maps are drawn inside the scene pass, so 'main' includes them.
  gpu.begin('main');
  try {
    post!.render();
  } catch (e) {
    bench?.cancel();
    renderer.setAnimationLoop(null);
    showFatal(`Render frame error (${backendName}):\n${(e as Error).stack ?? (e as Error).message ?? e}`);
    return;
  }
  gpu.end();
  // Reflections & top-down SSR fallback colour: recaptured when the sun has moved about a degree, or a setting changed.
  // Done after the frame so the shadow maps it drew are there for a probe to see.
  if (envDirty || world.sunDir.distanceTo(lastEnvSun) > 0.017) {
    envDirty = false;
    lastEnvSun.copy(world.sunDir);
    gpu.begin('env');
    if (s.ibl) {
      const mode = String(s.probe);
      if (mode.startsWith('scene, baked')) probe.bake(renderer, probe.home);
      else if (mode.startsWith('scene, live')) probe.bake(renderer, camera.position);
      else world.captureEnv(renderer);
    }
    wao.refreshFallback(renderer, scene, [grass.group, world.particles, mud.wheel]);
    gpu.end();
  }

  // Stats.
  fpsAcc += realDt;
  fpsFrames++;
  ms = ms * 0.9 + realDt * 1000 * 0.1;
  if (fpsAcc > 0.5) {
    fps = fpsFrames / fpsAcc;
    fpsAcc = 0;
    fpsFrames = 0;
    const size = renderer.getDrawingBufferSize(bufSize);
    const info = renderer.info.render;
    // ms: time between frames (what the fps is). cpu: JavaScript time spent in this frame, API calls included.
    // gpu: the GPU's own time for the frame's work, from timestamp queries (n/a where the browser has none).
    const gpuText = gpu.supported ? `<span title="${gpu.breakdown()}">gpu ${gpu.total.toFixed(1)}</span>`
      : `<span title="No GPU timestamp queries here (${isWebGPU ? 'WebGPU\'s timestamp-query feature' : 'EXT_disjoint_timer_query_webgl2'}).">gpu n/a</span>`;
    // On phones the part in .td-more shows only once the stats are tapped; .td-tap (the GPU time per section)
    // shows on a tap anywhere.
    ui.setStats(`${fps.toFixed(0)} fps · ${ms.toFixed(1)} ms · cpu ${cpuMs.toFixed(1)} · ${gpuText}<span class="td-more"> · ${info.drawCalls} draws · ${(info.triangles / 1e6).toFixed(2)}M tris · ${size.x}×${size.y}${s.dynRes ? ` (×${scale.toFixed(2)})` : ''} · grass ${(grass.total() / 1000).toFixed(0)}k</span>${gpu.supported ? `<span class="td-tap"> · gpu: ${gpu.breakdown()}</span>` : ''}`);
  }
  // Dynamic resolution: every 1.5 s, step the scale toward ~60 fps.
  dynTimer += dt;
  if (s.dynRes && dynTimer > 1.5) {
    dynTimer = 0;
    const target = Number(s.renderScale);
    let next = scale;
    if (ms > 19 && scale > 0.4) next = Math.max(0.4, scale - 0.1);
    else if (ms < 13 && scale < target) next = Math.min(target, scale + 0.05);
    if (Math.abs(next - scale) > 1e-3) {
      scale = next;
      resize();
    }
  } else if (!s.dynRes && Math.abs(scale - Number(s.renderScale)) > 1e-3) {
    scale = Number(s.renderScale);
    resize();
  }
  bench?.afterRender();
  gpu.poll();
  const cpuNow = performance.now() - cpuStart;
  cpuMs = cpuMs * 0.9 + cpuNow * 0.1;
  diag?.frame(realDt * 1000, cpuNow, cpuLogicEnd - cpuStart);
  if (frameNo === 2) loading.remove();
  if (autoBench && !autoBenchStarted && frameNo >= 5) {
    autoBenchStarted = true;
    void runBenchmark();
  }
}

renderer.setPixelRatio(pixelRatio());
renderer.setSize(innerWidth, innerHeight);
applyAll();
resize();
world.captureEnv(renderer);
// The first frame would otherwise build every pipeline at once and stall for seconds: compile them up front.
loading.textContent = 'Compiling shaders…';
world.update(0, 0, camera, Number(s.hour), { flowClouds: true });
// Not the lens flare: its onBeforeRender copies the framebuffer, which mid-compile ends a render pass that WebGPU then
// tries to end again (a validation error). It is drawn, and compiled, on the first frame.
world.flare.visible = false;
try {
  await renderer.compileAsync(scene, camera);
} catch (e) {
  console.warn('compileAsync failed; pipelines will compile on first use', e);
}
renderer.setAnimationLoop(frame);

// A handle for poking from the console.
Object.assign(window, { td: { s, world, camera, controls, renderer, apply, probe, gpu, wao, mud, forest, grass, tour, soundscape, computeGpu, character, carShowcase, backend: backendName, bench: runBenchmark, get post() { return post; }, get csm() { return csm; }, get diag() { return diag; } } });
