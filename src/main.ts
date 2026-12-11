import * as THREE from 'three';
import { fx, fxAdopt } from './shaderfx';
import { buildFxPanel } from './fxpanel';
import { GpuTimer } from './timing';
import { advanceBlueNoise } from './bluenoise';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { CSM } from 'three/examples/jsm/csm/CSM.js';
import * as CSMShaderModule from 'three/examples/jsm/csm/CSMShader.js';

// three's CSM addon ships its own copy of the lighting chunk, and its iridescence block predates the current
// PhysicalMaterial (iridescenceF0 became iridescenceF0Dielectric/Metallic), and it lacks the dfg setup: swap in the live blocks.
{
  const block = (src: string) => {
    const a = src.indexOf('#ifdef USE_IRIDESCENCE');
    return a < 0 ? null : [a, src.indexOf('#endif', a) + 6] as const;
  };
  const csm = (CSMShaderModule as unknown as { CSMShader: { lights_fragment_begin: string } }).CSMShader;
  const live = THREE.ShaderChunk.lights_fragment_begin;
  const c = block(csm.lights_fragment_begin), l = block(live);
  // The live chunk also sets up material.dfg (the split-sum lookup every reflection reads) right after; the old copy lacks it.
  let end = l ? l[1] : 0;
  const std = live.indexOf('#ifdef STANDARD', end);
  if (std >= 0) end = live.indexOf('\n#endif', live.indexOf('\t#endif', std)) + 7;
  if (c && l) csm.lights_fragment_begin = csm.lights_fragment_begin.slice(0, c[0]) + live.slice(l[0], end) + csm.lights_fragment_begin.slice(c[1]);
}
import { DEFAULTS, PRESETS, type Settings } from './features';
import { buildWorld, heightAt, NO_DEPTH, PLAZA_HALF, PLAZA_TOP } from './world';
import { buildForest } from './trees';
import { buildGrass } from './grass';
import { buildMud } from './mud';
import { buildProbe } from './probe';
import { buildWorldOcclusion } from './topdown';
import { buildPost, CHAIN_KEYS, renderDepth, renderVolShadow, type Post } from './post';
import { buildUi } from './ui';

const STORE = 'techdemo.settings.v1';

// ---- settings: saved ones, else a preset for the device
const s: Settings = { ...DEFAULTS };
const phone = matchMedia('(pointer: coarse)').matches && Math.min(screen.width, screen.height) < 900;
try {
  const saved = JSON.parse(localStorage.getItem(STORE) || 'null');
  if (saved) Object.assign(s, saved);
  else if (phone) Object.assign(s, PRESETS.Phone);
} catch {
  if (phone) Object.assign(s, PRESETS.Phone);
}
const urlPreset = new URLSearchParams(location.search).get('preset');
if (urlPreset && PRESETS[urlPreset]) Object.assign(s, PRESETS[urlPreset]);

// ---- renderer, camera, controls
const renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: 'high-performance' });
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.shadowMap.enabled = true;
renderer.shadowMap.autoUpdate = false;
renderer.info.autoReset = false;
document.body.appendChild(renderer.domElement);
Object.assign(document.body.style, { margin: '0', overflow: 'hidden', background: '#000' });
renderer.domElement.style.display = 'block';
renderer.domElement.style.touchAction = 'none';

const camera = new THREE.PerspectiveCamera(55, innerWidth / innerHeight, 0.25, 6000);
camera.position.set(9, 5.5, -19);
camera.layers.enable(NO_DEPTH);
const controls = new OrbitControls(camera, renderer.domElement);
controls.target.set(0, 1.6, 4);
controls.enableDamping = true;
controls.maxPolarAngle = 1.53;
controls.minDistance = 2.5;
controls.maxDistance = 260;
controls.autoRotateSpeed = 0.35;

// ---- the world
const world = buildWorld();
const scene = world.scene;
const forest = buildForest(renderer);
scene.add(forest.group);
const grass = buildGrass();
scene.add(grass.group);
world.textures.push(forest.impostorMat.map!);
const mud = buildMud(renderer, scene, camera, controls);
// Top-down world occlusion: one height map of the world from above, read by the ground, the plaza and the grass.
const wao = buildWorldOcclusion();
const fxPanel = buildFxPanel();
for (const [mesh, a, b] of world.dual) if (mesh.name === 'terrain') { a.name ||= 'terrain'; b.name ||= 'terrain (legacy)'; wao.addTo(a); wao.addTo(b); }
wao.addTo(world.plazaMat);
wao.addTo(grass.material);
wao.bake(renderer, scene, [grass.group, world.particles]);
// The reflection probe leaves out the small and see-through things (as RDR2's does).
const probe = buildProbe(world, [grass.group, world.particles, world.lodLights, world.flareAnchor]);

let post: Post | null = null;
let scale = Number(s.renderScale);

function pixelRatio(): number {
  return Math.min(devicePixelRatio, 2) * scale;
}

function resize(): void {
  renderer.setPixelRatio(pixelRatio());
  renderer.setSize(innerWidth, innerHeight);
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  csm?.updateFrustums();
  rebuildPost();
}

function rebuildPost(): void {
  post?.dispose();
  post = buildPost(renderer, scene, camera, s, world.ssrSelects);
}

// ---- cascaded shadows: made when switched on, every lit material set up for it
let csm: CSM | null = null;
const csmMaterials = new Set<THREE.Material>();
function litMaterials(): THREE.Material[] {
  const out = new Set<THREE.Material>();
  scene.traverse((o) => {
    const m = (o as THREE.Mesh).material;
    if (!m || (o as THREE.Points).isPoints) return;
    for (const x of Array.isArray(m) ? m : [m]) {
      if ((x as THREE.MeshStandardMaterial).isMeshStandardMaterial || (x as THREE.MeshLambertMaterial).isMeshLambertMaterial || (x as THREE.MeshPhongMaterial).isMeshPhongMaterial) out.add(x);
    }
  });
  for (const [, a, b] of world.dual) { out.add(a); out.add(b); }
  return [...out];
}
/** Every shadow-casting light (sun, CSM cascades, lamps) rebuilds its map for the current shadow type: a depth map
 *  left over from PCF but read as VSM moments shades the whole scene in blotches. VSM also wants a larger bias
 *  (its map is half-float) and a blur radius. */
function resetShadowMaps(): void {
  const vsm = s.shadows === 'VSM';
  scene.traverse((o) => {
    const l = o as THREE.DirectionalLight;
    if (!l.isLight || !l.shadow) return;
    const sh = l.shadow as THREE.LightShadow & { mapPass: THREE.WebGLRenderTarget | null };
    sh.map?.dispose();
    sh.map = null as unknown as THREE.WebGLRenderTarget;
    sh.mapPass?.dispose();
    sh.mapPass = null;
    sh.needsUpdate = true; // baked (autoUpdate off) maps must be re-drawn once too
    l.userData.baseBias ??= sh.bias;
    sh.bias = vsm ? Math.min(l.userData.baseBias, -0.0025) : l.userData.baseBias;
    sh.radius = vsm ? 6 : 3;
  });
  renderer.shadowMap.needsUpdate = true;
}

function setCsm(on: boolean): void {
  if (on && !csm) {
    csm = new CSM({ maxFar: 700, cascades: 4, mode: 'practical', parent: scene, shadowMapSize: phone ? 1024 : 2048, lightDirection: world.sunDir.clone().negate(), camera, lightIntensity: 3 });
    csm.fade = true;
    for (const l of csm.lights) { l.shadow.bias = -0.0003; l.shadow.normalBias = 0.04; }
    resetShadowMaps();
    for (const m of litMaterials()) {
      // CSM installs its own onBeforeCompile; the feature layer adopts it as the 'csm' feature.
      csm.setupMaterial(m);
      fxAdopt(m, 'csm');
      csmMaterials.add(m);
    }
    world.sun.visible = false;
  } else if (!on && csm) {
    csm.remove();
    csm.dispose();
    csm = null;
    for (const m of csmMaterials) {
      const d = (m.defines ??= {}) as Record<string, unknown>;
      delete d.USE_CSM;
      delete d.CSM_CASCADES;
      delete d.CSM_FADE;
      fx(m).remove('csm');
    }
    csmMaterials.clear();
    world.sun.visible = true;
  }
}

function allMaterialsNeedUpdate(): void {
  scene.traverse((o) => {
    const m = (o as THREE.Mesh).material;
    if (m) for (const x of Array.isArray(m) ? m : [m]) x.needsUpdate = true;
  });
  for (const [, a, b] of world.dual) { a.needsUpdate = true; b.needsUpdate = true; }
}

const TONE: Record<string, THREE.ToneMapping> = {
  none: THREE.NoToneMapping, Reinhard: THREE.ReinhardToneMapping, ACES: THREE.ACESFilmicToneMapping, AgX: THREE.AgXToneMapping, Neutral: THREE.NeutralToneMapping,
};
const maxAniso = renderer.capabilities.getMaxAnisotropy();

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
    case 'worldAo':
      wao.uniforms.uWaoOn.value = v ? 1 : 0;
      break;
    case 'view':
      wao.uniforms.uWaoDebug.value = v === 'world occlusion' ? 1 : 0;
      fxPanel.show(v === 'shader features');
      break;
    case 'shadows': {
      const off = v === 'off';
      renderer.shadowMap.enabled = !off;
      renderer.shadowMap.type = v === 'hard' ? THREE.BasicShadowMap : v === 'VSM' ? THREE.VSMShadowMap : THREE.PCFShadowMap;
      resetShadowMaps();
      allMaterialsNeedUpdate();
      break;
    }
    case 'csm':
      setCsm(!!v);
      break;
    case 'lamps':
      for (const l of world.lamps) l.visible = !!v;
      allMaterialsNeedUpdate();
      break;
    case 'lampShadows': {
      // Older saved settings stored a boolean.
      if (typeof v === 'boolean') s.lampShadows = v ? 'one lamp, live' : 'off';
      const mode = String(s.lampShadows);
      world.lamps.forEach((l, i) => {
        l.castShadow = mode.startsWith('all') || (mode.startsWith('one') && i === 0);
        l.shadow.autoUpdate = !mode.endsWith('baked');
        l.shadow.needsUpdate = true;
      });
      allMaterialsNeedUpdate();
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
      world.sky.visible = !!v;
      world.flatSky.visible = !v;
      break;
    case 'clouds':
      world.sky.material.uniforms.cloudCoverage.value = v ? 0.38 : 0;
      lastEnvSun.set(9, 9, 9);
      break;
    case 'normalMaps':
      for (const [m, t] of world.normalMapped) { m.normalMap = v ? t : null; m.needsUpdate = true; }
      break;
    case 'pom':
      world.plazaUniforms.uPom.value = v ? 1 : 0;
      break;
    case 'rain':
      world.plazaUniforms.uWet.value = Number(v);
      break;
    case 'clearcoat':
      sc.knotMat.clearcoat = v ? 1 : 0;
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
      break;
    case 'aniso':
      for (const t of world.textures) { t.anisotropy = v === 'max' ? maxAniso : v === '4×' ? Math.min(4, maxAniso) : 1; t.needsUpdate = true; }
      break;
    case 'mipmaps':
      for (const t of world.textures) {
        if ((t as THREE.Texture & { isRenderTargetTexture?: boolean }).isRenderTargetTexture) continue;
        t.minFilter = v ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
        t.needsUpdate = true;
      }
      break;
    case 'water':
      world.water.visible = v === 'planar reflection';
      world.cheapWater.visible = !world.water.visible;
      break;
    case 'particles':
      world.particles.visible = !!v;
      break;
    case 'mud':
      mud.setEnabled(!!v);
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
  }
  if (CHAIN_KEYS.includes(key)) rebuildPost();
}

function applyAll(): void {
  for (const k of Object.keys(s)) if (k !== 'renderScale') apply(k);
}

const ui = buildUi(s, (key) => {
  apply(key);
  save();
}, (name) => {
  // 'defaults' = as on first load: every setting back to DEFAULTS (plus the Phone preset on phones).
  if (name === 'defaults') Object.assign(s, DEFAULTS, phone ? PRESETS.Phone : {});
  else Object.assign(s, PRESETS[name]);
  scale = Number(s.renderScale);
  applyAll();
  resize();
  ui.refresh();
  save();
});

let saveTimer = 0;
function save(): void {
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => { try { localStorage.setItem(STORE, JSON.stringify(s)); } catch { /* storage blocked: settings just won't persist */ } }, 300);
}

addEventListener('resize', () => resize());

// ---- the loop
let lastNow = performance.now();
const lastEnvSun = new THREE.Vector3(9, 9, 9);
let envDirty = true;
const prevViewProj = new THREE.Matrix4();
const viewProj = new THREE.Matrix4();
const lastCamMatrix = new THREE.Matrix4();
const sunNdc = new THREE.Vector3();
let still = 0;
let frameNo = 0;
/** Lamp shadow-map size tier currently allocated per lamp (-1 = not yet chosen). */
const lampTier: number[] = [];
const LAMP_TIERS = [1024, 512, 256];

/** Per-frame shadow scheduling: lamp shadow resolution by distance, staggered far cascades. */
function scheduleShadows(): void {
  frameNo++;
  world.lamps.forEach((l, i) => {
    if (!l.castShadow) return;
    const d = camera.position.distanceTo(l.position);
    const tier = s.shadowLod ? (d < 18 ? 0 : d < 40 ? 1 : 2) : 0;
    if (lampTier[i] === tier) return;
    lampTier[i] = tier;
    l.shadow.mapSize.set(LAMP_TIERS[tier], LAMP_TIERS[tier]);
    l.shadow.map?.dispose();
    l.shadow.map = null as unknown as THREE.WebGLRenderTarget;
    l.shadow.needsUpdate = true; // a baked map is re-baked once at its new size
  });
  if (csm) {
    csm.lights.forEach((l, i) => {
      const far = i >= 2 && !!s.cascadeStagger;
      l.shadow.autoUpdate = !far;
      if (far && frameNo % 4 === (i === 2 ? 0 : 2)) l.shadow.needsUpdate = true;
    });
  }
}
let fpsAcc = 0, fpsFrames = 0, fps = 0, ms = 0, cpuMs = 0;
const gpu = new GpuTimer(renderer);
let dynTimer = 0;
let time = 0;

function smooth(a: number, b: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

function frame(): void {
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
  controls.update();
  // Stay above the ground (and the plaza).
  let floor = heightAt(camera.position.x, camera.position.z) + 0.6;
  if (Math.abs(camera.position.x) < PLAZA_HALF && Math.abs(camera.position.z) < PLAZA_HALF) floor = Math.max(floor, PLAZA_TOP + 0.5);
  if (camera.position.y < floor) camera.position.y = floor;
  camera.updateMatrixWorld();

  const hour = Number(s.hour);
  world.update(dt, time, camera, hour, { flowClouds: true });
  mud.update(dt, Number(s.rain));
  world.flare.visible = world.flare.visible && !!s.flare && (s.view === 'final' || s.view === 'shader features');
  forest.update(camera, { instancing: !!s.instancing, lod: !!s.lod, impostors: !!s.impostors, lodColours: !!s.lodColours, culling: !!s.culling });
  grass.update(camera, { density: Number(s.grass), distanceLod: !!s.grassLod, culling: !!s.culling, wind: !!s.windAnim, windStrength: Number(s.wind), time });

  if (csm) {
    const key = world.night > 0.5 ? world.sun.position.clone().sub(world.sun.target.position).normalize() : world.sunDir;
    csm.lightDirection.copy(key).negate();
    for (const l of csm.lights) { l.color.copy(world.sun.color); l.intensity = world.sun.intensity; }
    csm.update();
  }

  const p = post!;
  // Per-frame uniforms of our own passes.
  camera.updateProjectionMatrix();
  viewProj.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  const night = world.night;
  const el = world.sunDir.y;
  if (p.fog) {
    const u = p.fog.uniforms;
    u.uInvProj.value.copy(camera.projectionMatrixInverse);
    u.uCamWorld.value.copy(camera.matrixWorld);
    u.uCamPos.value.copy(camera.position);
    u.uSunDir.value.copy(world.sunDir);
    const day = 1 - night;
    u.uFogCol.value.setRGB(0.42, 0.5, 0.62).lerp(new THREE.Color(0.55, 0.42, 0.33), smooth(0.35, 0.03, el)).multiplyScalar(0.025 + 0.9 * day);
    u.uSunCol.value.copy(world.sun.color).multiplyScalar(day * smooth(-0.05, 0.1, el) * 0.8);
    u.uDensity.value = 0.0015 + 0.003 * Number(s.rain);
    if (p.vol) {
      // The air's shadow map: centred ~45 m ahead of the camera, where shafts are seen.
      const ahead = new THREE.Vector3();
      camera.getWorldDirection(ahead);
      ahead.y = 0;
      ahead.normalize().multiplyScalar(45).add(camera.position);
      ahead.y = 0;
      const sunUp = world.sunDir.y > -0.02 && night < 0.5;
      if (sunUp) renderVolShadow(renderer, scene, p.vol, ahead, world.sunDir);
      u.uVolMat.value.copy(p.vol.matrix);
      u.uVolStrength.value = sunUp ? 1 : 0;
    }
  }
  if (p.bloom) {
    // Threshold bloom: by day only the truly hot things bloom (sun glare on wet stone would smear everywhere); at night lamps and neon do.
    p.bloom.threshold = THREE.MathUtils.lerp(2.4, 0.75, night);
    p.bloom.strength = THREE.MathUtils.lerp(0.45, 0.7, night);
  }
  if (p.godrays) {
    const u = p.godrays.uniforms;
    sunNdc.copy(camera.position).addScaledVector(world.sunDir, 4000).project(camera);
    const inFront = world.sunDir.dot(camera.getWorldDirection(new THREE.Vector3())) > 0;
    u.uSunUv.value.set(sunNdc.x * 0.5 + 0.5, sunNdc.y * 0.5 + 0.5);
    const onScreen = smooth(1.6, 1.0, Math.max(Math.abs(sunNdc.x), Math.abs(sunNdc.y)));
    u.uStrength.value = inFront ? 0.55 * onScreen * smooth(-0.03, 0.06, el) * (1 - night) : 0;
    u.uSunCol.value.copy(world.sun.color).multiplyScalar(0.9);
    u.uAspect.value = camera.aspect;
  }
  if (p.motion) {
    const u = p.motion.uniforms;
    u.uInvProj.value.copy(camera.projectionMatrixInverse);
    u.uCamWorld.value.copy(camera.matrixWorld);
    u.uPrevViewProj.value.copy(prevViewProj);
    u.uScale.value = Math.min(1.5, 0.75 / 60 / Math.max(dt, 1 / 240));
  }
  if (p.grade) {
    p.grade.uniforms.uTime.value = time;
    p.grade.uniforms.uAspect.value = camera.aspect;
  }
  if (p.bokeh) {
    (p.bokeh.uniforms as Record<string, THREE.IUniform>).focus.value = camera.position.distanceTo(controls.target);
  }
  if (p.taa) {
    const moved = !lastCamMatrix.equals(camera.matrixWorld);
    still = moved ? 0 : still + 1;
    p.taa.accumulate = still > 2;
    lastCamMatrix.copy(camera.matrixWorld);
  }

  renderer.info.reset();
  // A live probe draws one cube face a frame (counted in the stats, as it is part of the frame's cost).
  gpu.begin('pre');
  if (s.ibl && String(s.probe).startsWith('scene, live') && !envDirty) probe.step(renderer, camera.position);
  if (p.needsDepth) renderDepth(renderer, scene, camera, p);
  advanceBlueNoise();
  // Half-resolution volumetric light, accumulated with last frame's (needs this frame's depth).
  p.volLight?.render(renderer, camera, prevViewProj);
  gpu.end();
  scheduleShadows();
  renderer.shadowMap.needsUpdate = true;
  // Shadow maps are drawn inside the composer's scene render, so 'main' includes them.
  gpu.begin('main');
  p.composer.render(dt);
  gpu.end();
  prevViewProj.copy(viewProj);
  // Reflections: recaptured when the sun has moved about a degree, or a setting changed. Done after the frame so the
  // shadow maps it drew are there for a probe to see.
  if (s.ibl && (envDirty || world.sunDir.distanceTo(lastEnvSun) > 0.017)) {
    envDirty = false;
    lastEnvSun.copy(world.sunDir);
    const mode = String(s.probe);
    gpu.begin('env');
    if (mode.startsWith('scene, baked')) probe.bake(renderer, probe.home);
    else if (mode.startsWith('scene, live')) probe.bake(renderer, camera.position);
    else world.captureEnv(renderer);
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
    const size = renderer.getDrawingBufferSize(new THREE.Vector2());
    const info = renderer.info.render;
    // ms: time between frames (what the fps is). cpu: JavaScript time spent in this frame, WebGL calls included.
    // gpu: the GPU's own time for the frame's work, from timer queries (n/a without EXT_disjoint_timer_query_webgl2).
    const gpuText = gpu.supported ? `<span title="${gpu.breakdown()}">gpu ${gpu.total.toFixed(1)}</span>` : '<span title="This browser has no GPU timer queries (EXT_disjoint_timer_query_webgl2).">gpu n/a</span>';
    ui.setStats(`${fps.toFixed(0)} fps · ${ms.toFixed(1)} ms · cpu ${cpuMs.toFixed(1)} · ${gpuText} · ${info.calls} draws · ${(info.triangles / 1e6).toFixed(2)}M tris · ${size.x}×${size.y}${s.dynRes ? ` (×${scale.toFixed(2)})` : ''} · grass ${(grass.total() / 1000).toFixed(0)}k`);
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
  gpu.poll();
  cpuMs = cpuMs * 0.9 + (performance.now() - cpuStart) * 0.1;
  requestAnimationFrame(frame);
}

renderer.setPixelRatio(pixelRatio());
renderer.setSize(innerWidth, innerHeight);
applyAll();
resize();
world.captureEnv(renderer);
requestAnimationFrame(frame);

// A handle for poking from the console.
Object.assign(window, { td: { s, world, camera, controls, renderer, apply, wao, probe, gpu, get post() { return post; } } });
