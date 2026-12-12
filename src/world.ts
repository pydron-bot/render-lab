/**
 * The scene: hills round a lake at dusk, a cobbled plaza on the shore with a
 * colonnade, a row of material samples, lamps, a ring highway far off, and
 * the sky, sun and moon that drive it all.
 */
import * as THREE from 'three/webgpu';
import { Break, Fn, If, Loop, cameraPosition, cameraViewMatrix, clamp, cos, dFdx, dFdy, dot, exp, float, fract, instancedBufferAttribute, length, max, mix, modelViewProjection, normalView, normalize, positionLocal, positionView, positionWorld, pow, screenDPR, sin, smoothstep, step, texture, uniform, uv as uvNode, vec2, vec3, vec4 } from 'three/tsl';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { skyLit } from './skylight';
import { fx, fxNoise } from './shaderfx';
import { rainRippleSlope } from './ripples';
import { SkyMesh } from 'three/examples/jsm/objects/SkyMesh.js';
import { WaterMesh } from './water-mesh';
import { buildCrestWater, type CrestWater } from './water';
import { buildBoat, type Boat } from './boat';
import { buildStream, type Stream } from './stream';
import { buildWind, type WindField } from './wind';
import { buildHeroClusters, type HeroClusters } from './clusters';
import { buildCloudSystem, type CloudSystem } from './clouds';
import type { KTX2Loader } from 'three/examples/jsm/loaders/KTX2Loader.js';
import { buildPbrLibrary, type PbrLibrary } from './pbr-textures';
import { buildQuadtreeTerrain, buildTerrainMaps, type QuadtreeTerrain, type TerrainMaps } from './terrain-lod';
import { buildTerrainVT, type TerrainVT } from './terrain-vt';
import { buildAtmosphere, type AtmosphereSystem } from './atmosphere';
import { buildCampfire, buildTerrainShadowMap, type Campfire, type TerrainShadowMap } from './froxels';
import { buildExtraLights, type ExtraLights } from './lights-e';
import { addBatchGStonework, buildBatchG, type BatchGSystem } from './materials-g';
import { buildGiSystem, type GiSystem } from './gi';
import { buildBatchH, type BatchHSystem } from './perf-h';
import { buildWorldPolish, type WorldPolish } from './world-polish';
import {
  attachPlazaDetails, attachRockSurface, attachTerrainSurface, attachTravertineSurface,
  createSurfaceUniforms, type SurfaceUniforms,
} from './surface';
import { addPavilionStonework, buildPavilionInterior, type PavilionInterior } from './interior';
import { LensflareElement, LensflareMesh } from 'three/examples/jsm/objects/LensflareMesh.js';
import { makeDetail, makeGlow, makeRing, makeWaterNormals, tileFbm } from './tex';

/** Layer 1: drawn, but left out of the depth pre-pass (sky, sprites, water). */
export const NO_DEPTH = 1;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ShadowNodeLike = { lights?: { shadow?: THREE.LightShadow }[] };
let lightCache: { scene: THREE.Scene; at: number; lights: (THREE.Light & { shadow?: THREE.LightShadow })[] } | null = null;
/** The scene's shadow-casting lights, looked up at most once a second. */
function shadowLights(scene: THREE.Scene): (THREE.Light & { shadow?: THREE.LightShadow })[] {
  const now = performance.now();
  if (!lightCache || lightCache.scene !== scene || now - lightCache.at > 1000) {
    const lights: (THREE.Light & { shadow?: THREE.LightShadow })[] = [];
    scene.traverse((o) => { const l = o as THREE.Light & { shadow?: THREE.LightShadow }; if (l.isLight && l.castShadow && l.shadow) lights.push(l); });
    lightCache = { scene, at: now, lights };
  }
  return lightCache.lights;
}
/** Every shadow in the scene (CSM cascades included) with its update flags cleared; returns the undo. */
export function holdShadows(scene: THREE.Scene): () => void {
  const held: [THREE.LightShadow, boolean, boolean][] = [];
  const hold = (sh: THREE.LightShadow | undefined) => { if (sh) { held.push([sh, sh.autoUpdate, sh.needsUpdate]); sh.autoUpdate = sh.needsUpdate = false; } };
  for (const l of shadowLights(scene)) {
    hold(l.shadow);
    (l.shadow as THREE.LightShadow & { shadowNode?: ShadowNodeLike })?.shadowNode?.lights?.forEach((c) => hold(c.shadow));
  }
  return () => { for (const [sh, a, n] of held) { sh.autoUpdate = a; sh.needsUpdate = n; } };
}
/**
 * Transmissive meshes (the glass sphere, the bubble): drawn by the main view only, not into the probe's cube faces
 * (whose cameras see layers 0 and 1) or the water's mirror image (hidden while the water draws, below). The node
 * renderer keeps one screen copy per target for them, and drawing them into those targets as well left stale copies
 * bound ("destroyed texture used in a submit"), which blacked out the water. Shadow cameras follow the main camera's
 * layers, so the glass keeps its shadow.
 */
export const TRANSMISSIVE = 2;

export const LAKE = { x: 0, z: 78, r: 58 };
export const PLAZA_HALF = 12;
export const PLAZA_TOP = 0.25;
/** The lake's surface, m (the land round the plaza sits a little above it). */
export const WATER_Y = -0.8;
/** The deformable mud patch (see mud.ts): centre, half-size, surface height. */
export const MUD = { x: -20, z: 2, half: 6, y: 0.08 };
/** Stream centreline control points [x, z, waterY, halfWidth] winding from eastern hillside down into the lake (A5). */
export const STREAM_PTS: readonly [number, number, number, number][] = [
  [58, 7, 3.25, 1.05],
  [51, 13, 2.42, 1.25],
  [45, 13, 1.72, 1.40],
  [39, 18, 1.08, 1.55],
  [33, 23, 0.08, 1.75],
  [29.5, 27.5, -0.68, 2.15],
  [26.8, 31.2, WATER_Y, 2.95],
  [23.2, 36.2, WATER_Y, 4.30],
];
const HIGHWAY_R = 205;

/** Smoothly sample the stream centreline Catmull-Rom spline at `t ∈ [0, 1]` (shared by terrain carving & stream meshes). */
export function sampleStreamSpline(t: number): { x: number; z: number; y: number; w: number; tx: number; tz: number; slope: number } {
  const n = STREAM_PTS.length - 1;
  const f = Math.max(0, Math.min(n - 1e-5, t * n));
  const i = Math.floor(f);
  const u = f - i;
  const p = (idx: number) => STREAM_PTS[Math.max(0, Math.min(n, idx))];
  const p0 = p(i - 1), p1 = p(i), p2 = p(i + 1), p3 = p(i + 2);
  const cr = (k: number) => {
    const a = p0[k], b = p1[k], c = p2[k], d = p3[k];
    return 0.5 * ((2 * b) + (-a + c) * u + (2 * a - 5 * b + 4 * c - d) * u * u + (-a + 3 * b - 3 * c + d) * u * u * u);
  };
  const dcr = (k: number) => {
    const a = p0[k], b = p1[k], c = p2[k], d = p3[k];
    return 0.5 * ((-a + c) + 2 * (2 * a - 5 * b + 4 * c - d) * u + 3 * (-a + 3 * b - 3 * c + d) * u * u);
  };
  const x = cr(0), z = cr(1), y = cr(2), w = cr(3);
  const dx = dcr(0), dz = dcr(1), dy = dcr(2);
  const len = Math.max(1e-4, Math.hypot(dx, dz));
  return { x, z, y, w, tx: dx / len, tz: dz / len, slope: Math.max(0, -dy / len) };
}

// Pre-sampled Catmull-Rom polyline so `streamInfoAt` matches the curved stream ribbon 1:1 (no straight-chord drift).
const STREAM_POLY_N = 40;
const STREAM_POLY = Array.from({ length: STREAM_POLY_N + 1 }, (_, i) => {
  const t = i / STREAM_POLY_N;
  const s = sampleStreamSpline(t);
  return { x: s.x, z: s.z, y: s.y, w: s.w, t };
});

/** Closest distance and interpolated stream channel metrics at world (x, z), for terrain carving and foliage culling. */
export function streamInfoAt(x: number, z: number): { dist: number; t: number; waterY: number; halfW: number } {
  let bestD2 = 1e9;
  let bestT = 0;
  let bestY = WATER_Y;
  let bestW = 2;
  for (let i = 0; i < STREAM_POLY_N; i++) {
    const a = STREAM_POLY[i], b = STREAM_POLY[i + 1];
    const abx = b.x - a.x, abz = b.z - a.z;
    const len2 = abx * abx + abz * abz;
    const u = Math.max(0, Math.min(1, ((x - a.x) * abx + (z - a.z) * abz) / len2));
    const px = a.x + abx * u, pz = a.z + abz * u;
    const d2 = (x - px) * (x - px) + (z - pz) * (z - pz);
    if (d2 < bestD2) {
      bestD2 = d2;
      bestT = a.t + (b.t - a.t) * u;
      bestY = a.y + (b.y - a.y) * u;
      bestW = a.w + (b.w - a.w) * u;
    }
  }
  return { dist: Math.sqrt(bestD2), t: bestT, waterY: bestY, halfW: bestW };
}

// ---------------------------------------------------------------- terrain height

function smooth(a: number, b: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

/** Ground height at (x, z), m: flat round the plaza, a lake basin, rolling hills, mountains far off. */
export function heightAt(x: number, z: number): number {
  const r = Math.hypot(x, z);
  const n = tileFbm(x / 1600 + 0.5, z / 1600 + 0.5, 6, 5, 3);
  let h = (n - 0.42) * 26 * smooth(18, 90, r);
  h += smooth(150, 420, r) * (40 + 70 * tileFbm(x / 2400 + 0.5, z / 2400 + 0.5, 5, 4, 9));
  h = Math.max(h, 0.15 * smooth(30, 60, r));
  // Flat round the plaza.
  h *= smooth(16, 34, Math.max(Math.abs(x), Math.abs(z)));
  h += 0.08;
  // Flat (and a touch lower, so the mud sits on top) under the mud patch.
  const dm = Math.max(Math.abs(x - MUD.x), Math.abs(z - MUD.z));
  h += (MUD.y - 0.05 - h) * smooth(MUD.half + 3, MUD.half - 0.5, dm);
  // The lake's basin, a beach round it.
  const dl = Math.hypot(x - LAKE.x, (z - LAKE.z) * 0.8);
  const basin = 1 - smooth(LAKE.r - 14, LAKE.r + 6, dl);
  h = h * (1 - basin) + -4.4 * basin * smooth(0, LAKE.r - 6, LAKE.r + 2 - dl + 6);
  // Carve a natural hillside gully for the A5 mountain stream: match stream.bed's exact trough elevation (-0.42 m
  // below s.y) so bakeDepthTex reaches depth = 0 at the exact line where the bed crosses WATER_Y (zero Z-clip seam),
  // then flare and deepen smoothly into the submerged lake basin past the mouth.
  if (x > 12 && x < 68 && z > -2 && z < 48) {
    const st = streamInfoAt(x, z);
    const mouthFlare = smooth(0.68, 0.94, st.t);
    const bankOuter = st.halfW + 3.8 + mouthFlare * 2.4;
    if (st.dist < bankOuter) {
      const bed = Math.min(st.waterY - 0.42, WATER_Y - 0.85 * mouthFlare);
      const channel = 1 - smooth(st.halfW * 0.65, bankOuter, st.dist);
      const endFade = smooth(0, 0.04, st.t) * (1 - smooth(0.80, 0.98, st.t));
      const w = channel * endFade;
      h = h * (1 - w) + Math.min(h, bed) * w;
    }
  }
  // The highway's shelf.
  const dh = Math.abs(r - HIGHWAY_R);
  if (dh < 14) {
    const ring = smooth(14, 6, dh);
    h = h * (1 - ring) + (Math.max(h, 2) * 0.6 + 4) * ring;
  }
  return h;
}

/** Sun direction for an hour (0..24): sets toward +z (over the lake), noon high to the +x side. */
export function sunFor(hour: number, out = new THREE.Vector3()): THREE.Vector3 {
  const t = ((hour - 12) / 12) * Math.PI;
  // Peaks at 46°: a high summer sun hides every shadow under its caster, so the demo keeps it lower (games often do).
  const el = THREE.MathUtils.degToRad(42 * Math.cos(t) + 4);
  return out.set(Math.cos(t) * Math.cos(el), Math.sin(el), Math.sin(t) * Math.cos(el)).normalize();
}

// ---------------------------------------------------------------- the world

export interface World {
  scene: THREE.Scene;
  sun: THREE.DirectionalLight;
  hemi: THREE.HemisphereLight;
  sky: SkyMesh;
  flatSky: THREE.Mesh;
  stars: THREE.Sprite;
  sunDir: THREE.Vector3;
  /** 0 day … 1 full night. */
  night: number;
  crestWater: CrestWater;
  boat: Boat;
  stream: Stream;
  wind: WindField;
  clusters: HeroClusters;
  clouds: CloudSystem;
  pbr: PbrLibrary;
  surface: SurfaceUniforms;
  terrain: THREE.Mesh;
  terrainMaps: TerrainMaps;
  terrainVT: TerrainVT;
  quadtreeTerrain: QuadtreeTerrain;
  atmosphere: AtmosphereSystem;
  campfire: Campfire;
  terrainShadow: TerrainShadowMap;
  extraLights: ExtraLights;
  batchG: BatchGSystem;
  gi: GiSystem;
  batchH: BatchHSystem;
  polish: WorldPolish;
  pavilion: PavilionInterior;
  water: WaterMesh;
  cheapWater: THREE.Mesh;
  /** Materials that cascaded shadows can take over (no custom vertex work of their own). */
  csmMaterials: THREE.Material[];
  /** Plain-vs-PBR swaps: [mesh, pbr, legacy]. */
  dual: [THREE.Mesh, THREE.Material, THREE.Material][];
  plazaUniforms: { uPom: { value: number }; uWet: { value: number }; uWetCaustics: { value: number } };
  plazaMat: THREE.MeshPhysicalNodeMaterial;
  normalMapped: [THREE.MeshStandardNodeMaterial, THREE.Texture][];
  textures: THREE.Texture[];
  showcase: { knot: THREE.Mesh; knotMat: THREE.MeshPhysicalNodeMaterial; glass: THREE.MeshPhysicalNodeMaterial; cushion: THREE.MeshPhysicalNodeMaterial; bubble: THREE.MeshPhysicalNodeMaterial; bubbleMesh: THREE.Mesh };
  lamps: THREE.PointLight[];
  lampHeads: THREE.MeshStandardNodeMaterial;
  lodLights: THREE.Sprite;
  particles: THREE.Sprite;
  particleUniforms: { uTime: { value: number }; uNight: { value: number } };
  flare: LensflareMesh;
  flareAnchor: THREE.Object3D;
  /** Objects hidden while the water's planar reflection renders. */
  notInMirror: THREE.Object3D[];
  /** Static ground surfaces (terrain + plaza), used when baking top-down world occlusion. */
  groundMeshes: THREE.Object3D[];
  /** Reflective things for SSR. */
  update(dt: number, time: number, camera: THREE.Camera, hour: number, opts: { flowClouds: boolean }): void;
  /** Re-capture the sky for image-based lighting. */
  captureEnv(renderer: THREE.WebGPURenderer): void;
}

/**
 * Many screen-sized points: WebGPU draws only 1-pixel points, so each point is an instance of a sprite quad
 * (a `Sprite` with `count`, its centre from an instanced attribute), sized by the material like a point.
 */
function pointSprites(positions: Float32Array, material: THREE.PointsNodeMaterial, move?: (centre: THREE.Node<'vec3'>) => THREE.Node<'vec3'>): THREE.Sprite {
  const centre = instancedBufferAttribute<'vec3'>(new THREE.InstancedBufferAttribute(positions, 3), 'vec3');
  material.positionNode = move ? move(centre) : centre;
  const sprites = new THREE.Sprite(material);
  sprites.count = positions.length / 3;
  sprites.frustumCulled = false;
  return sprites;
}

export function buildWorld(preloadedPbr?: PbrLibrary, ktx2?: KTX2Loader | null): World {
  const scene = new THREE.Scene();
  const csmMaterials: THREE.Material[] = [];
  const dual: World['dual'] = [];
  const normalMapped: World['normalMapped'] = [];
  const textures: THREE.Texture[] = [];

  // ---- sky, sun, moon, stars
  // three's node version of the Preetham sky (same model, same cloud layer). Its clouds drift on the renderer's
  // clock rather than the demo's, so pausing time no longer freezes them.
  const sky = new SkyMesh();
  sky.scale.setScalar(4500);
  sky.layers.set(NO_DEPTH);
  sky.turbidity.value = 4;
  sky.rayleigh.value = 1.6;
  sky.mieCoefficient.value = 0.006;
  sky.mieDirectionalG.value = 0.82;
  sky.cloudCoverage.value = 0.38;
  sky.cloudDensity.value = 0.45;
  scene.add(sky);

  // The flat gradient sky (Physical sky off): horizon to zenith, drawn at the far plane.
  const flatTop = uniform(new THREE.Color()), flatHorizon = uniform(new THREE.Color());
  const flatMat = new THREE.NodeMaterial();
  flatMat.side = THREE.BackSide;
  flatMat.depthWrite = false;
  flatMat.fog = false;
  flatMat.vertexNode = Fn(() => {
    const p = (modelViewProjection as THREE.Node<'vec4'>).toVar();
    p.z.assign(p.w); // at the far plane
    return p;
  })();
  flatMat.colorNode = mix(flatHorizon, flatTop, pow(clamp(normalize(positionLocal).y, 0, 1), 0.6));
  const flatSky = new THREE.Mesh(new THREE.SphereGeometry(4400, 32, 16), flatMat);
  flatSky.layers.set(NO_DEPTH);
  flatSky.visible = false;
  scene.add(flatSky);

  const sp = new Float32Array(1800 * 3);
  for (let i = 0; i < 1800; i++) {
    const u = Math.random() * Math.PI * 2, v = Math.acos(Math.random() * 0.95);
    sp.set([Math.sin(v) * Math.cos(u) * 4000, Math.cos(v) * 4000, Math.sin(v) * Math.sin(u) * 4000], i * 3);
  }
  const stars = pointSprites(sp, new THREE.PointsNodeMaterial({ color: 0xffffff, size: 1.6, sizeAttenuation: false, transparent: true, depthWrite: false, fog: false }));
  stars.layers.set(NO_DEPTH);
  scene.add(stars);

  const sun = new THREE.DirectionalLight(0xffffff, 3);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  const sc = sun.shadow.camera;
  sc.left = -45; sc.right = 45; sc.top = 45; sc.bottom = -45; sc.near = 1; sc.far = 400;
  sun.shadow.bias = -0.0004;
  sun.shadow.normalBias = 0.03;
  sun.shadow.radius = 3;
  sun.shadow.blurSamples = 12;
  scene.add(sun, sun.target);
  const hemi = new THREE.HemisphereLight(0xbdd6ff, 0x4a4030, 0.6);
  scene.add(hemi);

  // ---- PBR texture library (Batch D + v1.1.6 KTX2 BC7/ASTC compressed GPU textures with WebP fallback)
  const pbr = preloadedPbr ?? buildPbrLibrary();
  const surface = createSurfaceUniforms();
  textures.push(...pbr.allTextures);

  // ---- terrain
  const detail = makeDetail();
  textures.push(detail.map, detail.normal);
  const tGeo = new THREE.PlaneGeometry(1400, 1400, 280, 280);
  tGeo.rotateX(-Math.PI / 2);
  const tp = tGeo.attributes.position as THREE.BufferAttribute;
  const cols: number[] = [];
  const biomes: number[] = []; // vec4(alpineW, sandW, rockW, mudW) for D2 multi-layer height-blended terrain
  const grass = new THREE.Color(0x4f6b2c), dry = new THREE.Color(0x8a8450), sand = new THREE.Color(0xa89a74), rock = new THREE.Color(0x6e6a64), mud = new THREE.Color(0x3d3a2c);
  const c = new THREE.Color();
  for (let i = 0; i < tp.count; i++) {
    const x = tp.getX(i), z = tp.getZ(i);
    const h = heightAt(x, z);
    tp.setY(i, h);
    const slope = Math.abs(heightAt(x + 2, z) - h) + Math.abs(heightAt(x, z + 2) - h);
    const n = tileFbm(x / 300 + 0.5, z / 300 + 0.5, 4, 3, 30);
    const alpineW = Math.min(1, Math.max(0, n - 0.36) * 1.7 + smooth(18, 52, h) * 0.55);
    let sandW = h < -0.10 ? smooth(-0.10, -0.78, h) : 0;
    let mudW = h < -1.15 ? smooth(-1.15, -2.4, h) : 0;
    c.copy(grass).lerp(dry, Math.max(0, n - 0.4) * 1.6);
    if (h < -0.25) c.lerp(sand, smooth(-0.25, -0.75, h));
    if (h < -1.2) c.lerp(mud, smooth(-1.2, -2.4, h));
    // Pebbly sandy creek bed and wet banks along the A5 stream channel.
    if (x > 10 && x < 66 && z > -2 && z < 50) {
      const st = streamInfoAt(x, z);
      if (st.dist < st.halfW + 1.8) {
        const bank = 1 - smooth(st.halfW * 0.7, st.halfW + 1.8, st.dist);
        sandW = Math.max(sandW, bank * 0.85);
        mudW = Math.max(mudW, bank * (1 - smooth(0, st.halfW, st.dist)) * 0.45);
        c.lerp(sand, bank * 0.75);
        c.lerp(mud, bank * (1 - smooth(0, st.halfW, st.dist)) * 0.45);
      }
    }
    const rockW = Math.min(1, Math.max(smooth(1.05, 2.35, slope), smooth(54, 92, h)));
    c.lerp(rock, smooth(1.2, 2.6, slope));
    c.lerp(rock, smooth(60, 95, h));
    cols.push(c.r, c.g, c.b);
    biomes.push(alpineW, sandW, rockW, mudW);
  }
  tGeo.setAttribute('color', new THREE.Float32BufferAttribute(cols, 3));
  tGeo.setAttribute('aBiome', new THREE.Float32BufferAttribute(biomes, 4));
  tGeo.computeVertexNormals();
  // Detail UVs: the plane's uv × 280 (a tile every 5 m), kept for terrainLegacy.
  const uv = tGeo.attributes.uv as THREE.BufferAttribute;
  for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * 280, uv.getY(i) * 280);
  const terrainMaps = buildTerrainMaps();
  const terrainVT = buildTerrainVT(pbr, terrainMaps);
  const quadtreeTerrain = buildQuadtreeTerrain(terrainMaps);
  const atmosphere = buildAtmosphere(scene, NO_DEPTH);
  const campfire = buildCampfire(scene);
  const terrainShadow = buildTerrainShadowMap(terrainMaps);
  const extraLights = buildExtraLights(scene);

  const terrainMat = new THREE.MeshStandardNodeMaterial({ roughness: 0.90 });
  attachTerrainSurface(terrainMat, pbr, surface, { vt: terrainVT });
  const terrain = new THREE.Mesh(tGeo, terrainMat);
  terrain.receiveShadow = true;
  terrain.name = 'terrain';
  scene.add(terrain);
  csmMaterials.push(terrainMat);

  attachTerrainSurface(quadtreeTerrain.material, pbr, surface, {
    biomeNode: quadtreeTerrain.vBiome,
    geomNormalNode: quadtreeTerrain.vWorldNormal,
    vt: terrainVT,
  });
  quadtreeTerrain.mesh.visible = false;
  scene.add(quadtreeTerrain.mesh);
  csmMaterials.push(quadtreeTerrain.material);

  const terrainLegacy = skyLit(new THREE.MeshLambertNodeMaterial({ vertexColors: true, map: detail.map }));
  dual.push([terrain, terrainMat, terrainLegacy]);

  // ---- water
  const wn = makeWaterNormals();
  textures.push(wn);
  // Objects hidden while any water planar reflection renders (filled below as those meshes are built).
  const notInMirror: THREE.Object3D[] = [];
  // Unified wind field (B3) shared by grass, trees & particles + hero cluster-LOD granite cliff outcrop (B8)
  // + volumetric cloud system (C1–C7: 3D/2D volumes, 256² cloud shadow map, mirror/probe reflection dome).
  const wind = buildWind();
  const clusters = buildHeroClusters(scene, csmMaterials);
  attachRockSurface(clusters.material, pbr, surface);
  const clouds = buildCloudSystem(scene);
  clouds.addShadowsTo(terrainMat);
  clouds.addShadowsTo(quadtreeTerrain.material);
  clouds.addShadowsTo(terrainLegacy);
  // Rowing boat (A3): 4-point buoyancy, hull water mask, 256² ping-pong wave-equation wake.
  const boat = buildBoat(scene, csmMaterials);
  notInMirror.push(boat.hullMask);
  // Multi-resolution Crest lake water (A2) + boat wake (A3) + rain ripples (A4) + geometric caustics.
  const crestWater = buildCrestWater(scene, wn, notInMirror, boat.wake, [clouds.reflectionDome]);
  scene.add(crestWater.mesh);
  crestWater.addCausticsTo(terrainMat);
  crestWater.addCausticsTo(quadtreeTerrain.material);
  crestWater.addCausticsTo(terrainLegacy);
  // Mountain stream & rapids feeding the lake (A5): flow-advected wave particles + boulders + SSR on sloped water.
  const stream = buildStream(scene, wn, detail, notInMirror, csmMaterials);
  attachRockSurface(stream.rocks.material as THREE.MeshStandardNodeMaterial, pbr, surface);
  // Legacy flat planar water (kept selectable as Water → flat planar).
  const water = new WaterMesh(new THREE.PlaneGeometry(420, 360), {
    waterNormals: wn, sunDirection: new THREE.Vector3(), sunColor: 0xffffff, waterColor: 0x0c2b33, distortionScale: 2.2, resolutionScale: 0.35,
  });
  water.material.fog = false;
  water.rotation.x = -Math.PI / 2;
  water.position.set(LAKE.x, WATER_Y, LAKE.z + 40);
  water.layers.set(NO_DEPTH);
  water.visible = false;
  scene.add(water);
  const cheapWater = new THREE.Mesh(
    new THREE.PlaneGeometry(420, 360),
    new THREE.MeshStandardNodeMaterial({ color: 0x0c2b33, roughness: 0.04, metalness: 0.0, normalMap: wn, normalScale: new THREE.Vector2(0.35, 0.35) }),
  );
  cheapWater.rotation.x = -Math.PI / 2;
  cheapWater.position.copy(water.position);
  cheapWater.layers.set(NO_DEPTH);
  (cheapWater.material as THREE.MeshStandardNodeMaterial).normalMap!.repeat.set(30, 30);
  cheapWater.visible = false;
  scene.add(cheapWater);

  // ---- the plaza: one flat quad, Nano Banana cobbles by POM + POM self-shadowing (D3), decals (D4),
  //      close-up micro-normals/AO (D5), Substrate-style vertical water layer + rain ripples + TLOU2 caustics (A4)
  const cob = pbr.cobble;
  const uPom = uniform(1), uWet = uniform(0.35), uWetCaustics = uniform(1);
  const uPlazaTime = uniform(0);
  const uPlazaSunDir = uniform(new THREE.Vector3(0.5, 0.5, 0.5));
  const uPlazaSunCol = uniform(new THREE.Color(1, 0.9, 0.8));
  const plazaUniforms = { uPom, uWet, uWetCaustics };
  const plazaMat = new THREE.MeshPhysicalNodeMaterial({ map: cob.albedo, normalMap: cob.normal, normalScale: new THREE.Vector2(1.0, 1.0), roughness: 0.72 });
  normalMapped.push([plazaMat, cob.normal]);
  plazaMat.name = 'plaza';
  // Parallax occlusion: step down through the height field along the view ray (tangent space: u = +x, v = -z, up = +y).
  const hpr = cob.hra;
  const pomUv = Fn(() => {
    const uv0 = uvNode().toVar();
    const gx = dFdx(uv0).toVar(), gy = dFdy(uv0).toVar();
    const height = (at: THREE.Node<'vec2'>) => float(1).sub(texture(hpr, at).grad(gx, gy).r);
    const result = uv0.toVar();
    const toCam = cameraPosition.sub(positionWorld).toVar();
    const dist = length(toCam).toVar();
    // Fade and skip POM past 35 m where cobbles are sub-pixel.
    If(uPom.greaterThan(0.5).and(dist.lessThan(35.0)), () => {
      const fade = float(1).sub(smoothstep(25.0, 35.0, dist));
      const V = toCam.div(max(dist, 1e-4));
      const vt = vec3(V.x, V.z.negate(), V.y).toVar();
      const layer = float(1).div(mix(32.0, 8.0, clamp(vt.z, 0, 1))).toVar();
      const d = vt.xy.div(max(vt.z, 0.08)).mul(float(0.022).mul(fade)).mul(layer).toVar();
      const at = uv0.toVar(), cur = float(0).toVar(), depth = height(at).toVar();
      Loop(32, () => {
        If(cur.greaterThanEqual(depth), () => { Break(); });
        at.subAssign(d);
        depth.assign(height(at));
        cur.addAssign(layer);
      });
      const prev = at.add(d).toVar();
      const after = depth.sub(cur), before = height(prev).sub(cur).add(layer);
      result.assign(mix(at, prev, after.div(after.sub(before).add(1e-5))));
    });
    return result;
  })().toVar('pomUv');
  // Every texture three samples for this material's colour and normal (map, normalMap) at the parallax-shifted UV;
  // not the height map's own lookups inside the march (that would be a loop).
  const atPom = <T extends string>(n: THREE.Node<T>) => (n as unknown as THREE.Node<'vec4'>).context({ getUV: (tex: THREE.TextureNode) => (tex.value === hpr ? tex.uvNode : pomUv), forceUVContext: true }) as unknown as THREE.Node<T>;
  const wet = clamp(uWet.mul(1.3), 0, 1);
  // Where water pools: low-frequency noise over the plaza (world space, so it never repeats) plus the mortar's low spots.
  const puddleAt = (mortar: THREE.Node<'float'>) => Fn(() => {
    const m = mortar.toVar();
    const out = float(0).toVar();
    If(uWet.greaterThan(0.001), () => {
      const pools = fxNoise(positionWorld.xz.mul(0.33)).mul(0.6).add(fxNoise(positionWorld.xz.mul(1.3).add(17)).mul(0.4));
      out.assign(smoothstep(0, 0.1, uWet.mul(1.15).sub(float(1).sub(pools).mul(0.95)).sub(m.mul(0.18))));
    });
    return out;
  })();
  // Sample height outside the wet branch so implicit-derivative textureSample stays in uniform WGSL control flow.
  const stoneH = texture(hpr, pomUv).r.toVar('stoneH');
  const puddle = puddleAt(stoneH).toVar('puddle');
  // Substrate-style water film: coverage = wet film + puddle pool; thickness = wetness × (1 − cobble height) in pools.
  const filmCoverage = clamp(wet.mul(0.55).add(puddle.mul(0.85)), 0, 1).toVar('filmCoverage');
  const filmThickness = puddle.mul(float(0.05).add(float(1).sub(stoneH).mul(0.45))).mul(wet).toVar('filmThickness');
  // Analytic rain-impact ripples (Lagarde): perturb ONLY the top water-layer specular normal inside puddles.
  const plazaViewDist = length(cameraPosition.sub(positionWorld)).toVar();
  const puddleRip = rainRippleSlope(positionWorld.xz, uPlazaTime, uWet, plazaViewDist, 26.0).mul(puddle).toVar('puddleRip');
  const rippleWorldN = normalize(vec3(puddleRip.x, float(1), puddleRip.y));
  const rippleViewN = normalize(cameraViewMatrix.mul(vec4(rippleWorldN, 0)).xyz).toVar('rippleViewN');

  fx(plazaMat).add({
    id: 'plaza-pom',
    slots: {
      color: (prev) => atPom(prev),
      normal: (prev) => atPom(prev),
    },
  });
  attachPlazaDetails(plazaMat, pbr, surface, pomUv, stoneH, uPom);
  fx(plazaMat).add({
    id: 'plaza-wet',
    slots: {
      // Porous-stone darkening (separate Lagarde term) + Substrate Beer-Lambert water-layer absorption over pooled cobbles.
      color: (prev) => {
        const porous = prev.rgb.mul(mix(1, 0.52, wet));
        const beer = exp(filmThickness.negate().mul(vec3(1.4, 0.65, 0.42)));
        const submerged = porous.mul(beer).add(vec3(0.002, 0.004, 0.006).mul(puddle));
        return vec4(mix(porous, submerged, puddle.mul(0.85)), prev.a);
      },
      // Underlying stone roughness tracks smoother as the wet film thickens; puddles hit mirror-like 0.025.
      roughness: (prev) => mix(mix(prev, 0.22, wet.mul(0.75)), 0.025, puddle),
      // Dual normals: diffuse/base keeps cobble normal (flattening only in deep pooled mortar); ripples stay on clearcoat.
      normal: (prev) => normalize(mix(prev, normalView, puddle.mul(0.55))),
      // Substrate top water slab (clearcoat GGX lobe) with rain-ripple normal isolated to the water film.
      clearcoat: () => filmCoverage,
      clearcoatRoughness: () => mix(mix(0.24, 0.08, wet), 0.02, puddle),
      clearcoatNormal: () => normalize(mix(normalView, rippleViewN, puddle)),
      // TLOU2 in-BRDF droplet caustic term: refractive brightening fringes + micro-shadowing around wet cobbles & drops.
      emissive: (prev) => Fn(() => {
        const out = prev.toVar();
        If(uWetCaustics.greaterThan(0.5).and(uWet.greaterThan(0.05)).and(uPlazaSunDir.y.greaterThan(0.02)), () => {
          const sunUp = smoothstep(0.02, 0.2, uPlazaSunDir.y);
          // Bead micro-slope from stone height + puddle ripples; compare against sun direction (TLOU2 SIGGRAPH 2020).
          const beadN = normalize(vec3(puddleRip.x.add(stoneH.sub(0.5).mul(0.45)), float(1), puddleRip.y.add(float(0.5).sub(stoneH).mul(0.45))));
          const ndotl = clamp(dot(vec3(0, 1, 0), uPlazaSunDir), 0, 1);
          const nspecL_raw = dot(beadN, uPlazaSunDir);
          const nspecL = clamp(nspecL_raw, 0, 1);
          const bright = float(0.8).add(ndotl.mul(0.2)).add(pow(float(1).sub(nspecL), 8.0).mul(7.0));
          const shadow = clamp(float(1.05).sub(pow(max(float(1).sub(nspecL_raw), 0), 5.0)), 0, 1).add(0.05);
          const caustic = max(bright.mul(shadow).sub(1.0), 0).mul(0.14);
          // Strongest on wet cobble bevels & raindrop rings (filmCoverage × (1 - deep flat puddle)).
          const beadMask = wet.mul(float(1).sub(puddle.mul(0.55)).add(length(puddleRip).mul(2.5)));
          out.addAssign(uPlazaSunCol.mul(caustic).mul(beadMask).mul(sunUp));
        });
        // G2: Keep plaza rain puddles as clean reflective water, confining a subtle grazing-angle thin-film oil sheen
        // to one small localized 1.8 m patch near the south-east plaza kerb beside the car bay (not across the whole plaza).
        If(surface.uThinFilm.greaterThan(0.5).and(wet.greaterThan(0.05)), () => {
          const puddle = puddleAt(float(0.5));
          const spotDist = length(positionWorld.xz.sub(vec2(8.8, -8.2)));
          const spotMask = smoothstep(2.1, 0.7, spotDist);
          const oilPatch = smoothstep(0.42, 0.72, fxNoise(positionWorld.xz.mul(1.1).add(vec2(3.1, -2.4)))).mul(spotMask);
          const Vp = normalize(cameraPosition.sub(positionWorld));
          const opd = fxNoise(positionWorld.xz.mul(2.1).add(vec2(uPlazaTime.mul(0.025), 0.0))).mul(1.45).add(max(Vp.y, 0.1).mul(0.95));
          const ph = opd.mul(6.2831853);
          const oilRgb = vec3(cos(ph.div(0.65)).mul(0.5).add(0.5), cos(ph.div(0.51)).mul(0.5).add(0.5), cos(ph.div(0.475)).mul(0.5).add(0.5));
          const fres = pow(float(1.0).sub(clamp(Vp.y, 0.05, 1.0)), 4.0);
          out.addAssign(oilRgb.mul(puddle).mul(oilPatch).mul(fres).mul(wet).mul(0.14));
        });
        return out;
      })(),
    },
  });
  const pGeo = new THREE.PlaneGeometry(PLAZA_HALF * 2, PLAZA_HALF * 2);
  pGeo.rotateX(-Math.PI / 2);
  const puv = pGeo.attributes.uv as THREE.BufferAttribute;
  for (let i = 0; i < puv.count; i++) puv.setXY(i, puv.getX(i) * 11, puv.getY(i) * 11);
  clouds.addShadowsTo(plazaMat);
  const plaza = new THREE.Mesh(pGeo, plazaMat);
  plaza.position.y = PLAZA_TOP;
  plaza.receiveShadow = true;
  plaza.name = 'plaza';
  scene.add(plaza);
  csmMaterials.push(plazaMat);
  // Substrate SSR mask: coverage × water Fresnel (strictly 0 when dry so Refined SSR skips dry stone).
  const plazaNdotV = max(dot(vec3(0, 1, 0), normalize(cameraPosition.sub(positionWorld))), 0.001);
  const waterFresnel = float(0.04).add(float(0.96).mul(pow(float(1).sub(plazaNdotV), 4.0)));
  const plazaCov = clamp(mix(wet.mul(0.18), float(1.0), puddleAt(float(0.5))), 0, 1);
  plazaMat.userData.reflectivity = mix(wet.mul(0.06), float(0.82), puddleAt(float(0.5))).mul(mix(float(0.65), float(1.0), waterFresnel)).mul(smoothstep(0.0, 0.02, plazaCov));

  // ---- static stonework merged into one draw call (kerb, colonnade, benches, plinth, pedestals & D8 pavilion)
  const stone = new THREE.MeshStandardNodeMaterial({ color: 0xffffff, roughness: 0.68 });
  stone.name = 'travertine stonework';
  attachTravertineSurface(stone, pbr, surface);
  clouds.addShadowsTo(stone);
  const stoneLegacy = skyLit(new THREE.MeshPhongNodeMaterial({ color: 0xaaa293, shininess: 8 }));
  csmMaterials.push(stone);
  const stoneParts: THREE.BufferGeometry[] = [];
  const addStone = (geo: THREE.BufferGeometry, x: number, y: number, z: number, shared = false) => {
    const g = shared ? geo.clone() : geo;
    g.translate(x, y, z);
    stoneParts.push(g);
  };
  // The plaza's kerb (its top just under the cobbles).
  addStone(new THREE.BoxGeometry(PLAZA_HALF * 2 + 0.6, 0.6, PLAZA_HALF * 2 + 0.6), 0, PLAZA_TOP - 0.31, 0);

  // ---- the colonnade on the lake side: pillars to throw shadows and break the sun into rays
  const pillar = new THREE.CylinderGeometry(0.32, 0.38, 4.2, 14);
  const base = new THREE.BoxGeometry(0.95, 0.35, 0.95);
  for (let i = 0; i < 8; i++) {
    const x = -10.5 + i * 3;
    addStone(base, x, PLAZA_TOP + 0.175, 10.5, true);
    addStone(pillar, x, PLAZA_TOP + 0.35 + 2.1, 10.5, true);
    addStone(base, x, PLAZA_TOP + 4.55 + 0.175, 10.5, true);
  }
  pillar.dispose();
  base.dispose();
  addStone(new THREE.BoxGeometry(22.2, 0.7, 1.2), 0, PLAZA_TOP + 5.08, 10.5);
  // Benches (things for AO to darken under).
  for (const [x, z] of [[-6, -6], [6, -6], [-6, 5.5], [6, 5.5]]) {
    addStone(new THREE.BoxGeometry(2.2, 0.12, 0.6), x, PLAZA_TOP + 0.48, z);
    addStone(new THREE.BoxGeometry(0.3, 0.42, 0.5), x - 0.85, PLAZA_TOP + 0.21, z);
    addStone(new THREE.BoxGeometry(0.3, 0.42, 0.5), x + 0.85, PLAZA_TOP + 0.21, z);
  }

  // ---- material samples: a PBR chart (2 InstancedMeshes = 2 draws instead of 12), car paint, glass, velvet, a bubble, neon
  addStone(new THREE.BoxGeometry(5.4, 0.5, 1.8), -7, PLAZA_TOP + 0.25, -1);
  const pbrChartGroup = new THREE.Group();
  pbrChartGroup.name = 'PBR material chart';
  scene.add(pbrChartGroup);
  const chartRoughArr = new Float32Array(6);
  for (let i = 0; i < 6; i++) chartRoughArr[i] = 0.05 + i * 0.18;
  const chartMtx = new THREE.Matrix4();
  for (let row = 0; row < 2; row++) {
    const sphereGeo = new THREE.SphereGeometry(0.34, 40, 24);
    const roughAttr = new THREE.InstancedBufferAttribute(chartRoughArr, 1);
    sphereGeo.setAttribute('aChartRough', roughAttr);
    const aChartRough = instancedBufferAttribute<'float'>(roughAttr, 'float');
    const m = row === 0
      ? new THREE.MeshStandardNodeMaterial({ color: 0xffc46b, metalness: 1, roughness: 0.5 })
      : new THREE.MeshStandardNodeMaterial({ color: 0xb02a22, metalness: 0, roughness: 0.5 });
    m.roughnessNode = aChartRough;
    const legacy = skyLit(new THREE.MeshPhongNodeMaterial({ color: m.color, shininess: row === 0 ? 55 : 24, specular: row === 0 ? 0xffc46b : 0x333333 }));
    if (row === 0) m.userData.reflectivity = legacy.userData.reflectivity = float(0.85);
    const im = new THREE.InstancedMesh(sphereGeo, m, 6);
    for (let i = 0; i < 6; i++) {
      chartMtx.makeTranslation(-9.2 + i * 0.88, PLAZA_TOP + 0.84, -1.45 + row * 0.9);
      im.setMatrixAt(i, chartMtx);
    }
    im.instanceMatrix.needsUpdate = true;
    im.castShadow = im.receiveShadow = true;
    im.name = row === 0 ? 'PBR chart (metal)' : 'PBR chart (dielectric)';
    pbrChartGroup.add(im);
    csmMaterials.push(m);
    dual.push([im, m, legacy]);
  }
  const pedestal = (x: number, z: number, h: number) => addStone(new THREE.CylinderGeometry(0.7, 0.8, h, 24), x, PLAZA_TOP + h / 2, z);
  pedestal(0, 2, 0.8);
  const knotMat = new THREE.MeshPhysicalNodeMaterial({ color: 0x9a0c0c, metalness: 0.55, roughness: 0.45, clearcoat: 1, clearcoatRoughness: 0.04 });
  const knot = new THREE.Mesh(new THREE.TorusKnotGeometry(0.62, 0.2, 220, 28), knotMat);
  knot.position.set(0, PLAZA_TOP + 2.0, 2);
  knot.castShadow = knot.receiveShadow = true;
  scene.add(knot);
  csmMaterials.push(knotMat);
  const knotLegacy = skyLit(new THREE.MeshPhongNodeMaterial({ color: 0x9a0c0c, shininess: 60 }));
  dual.push([knot, knotMat, knotLegacy]);
  knotMat.userData.reflectivity = knotLegacy.userData.reflectivity = float(0.35);

  pedestal(4, -1.5, 0.6);
  // Classical travertine pavilion beside the east plaza kerb + Batch G gallery plinths (merged into the single stonework draw call).
  addPavilionStonework(addStone, PLAZA_TOP);
  addBatchGStonework(addStone, PLAZA_TOP);
  const stoneGeo = mergeGeometries(stoneParts)!;
  for (const g of stoneParts) g.dispose();
  const stoneMesh = new THREE.Mesh(stoneGeo, stone);
  stoneMesh.castShadow = stoneMesh.receiveShadow = true;
  stoneMesh.name = 'stonework';
  scene.add(stoneMesh);
  dual.push([stoneMesh, stone, stoneLegacy]);
  // D8 recessed window pane with ray–box interior mapping & animated rain on glass (1 draw call).
  const pavilion = buildPavilionInterior(scene, pbr.interiorTavern, PLAZA_TOP);
  csmMaterials.push(pavilion.material);
  // Batch G: Multiscatter furnace/diffuse chart, Substrate layered sample, Character bust + eyes + cloth, Fur ball + hair cards.
  const batchG = buildBatchG(scene, csmMaterials, wind, knotMat, ktx2);
  // Batch F: Spatially varying 8×3×8 SH probe grid + analytic Global SDF (F1–F8).
  const gi = buildGiSystem(scene);
  notInMirror.push(gi.probeVis, batchG.group, pbrChartGroup);
  // Batch H: Draw-call stress demo, OIT stained-glass gallery & decoupled particle light atlas (H1–H6).
  const batchH = buildBatchH(scene);
  notInMirror.push(batchH.group);
  // v0.21.0 World Polish: snow-capped alpine peaks, lakeside reeds/wildflowers & billowing sailboat rig.
  const polish = buildWorldPolish(scene, boat.group, csmMaterials);
  notInMirror.push(polish.floraGroup, polish.orrery);
  const glass = new THREE.MeshPhysicalNodeMaterial({ color: 0xffffff, metalness: 0, roughness: 0.02, transmission: 1, thickness: 1.2, ior: 1.5, attenuationColor: new THREE.Color(0xbfe8ff), attenuationDistance: 3 });
  const glassMesh = new THREE.Mesh(new THREE.SphereGeometry(0.85, 64, 32), glass);
  glassMesh.position.set(4, PLAZA_TOP + 0.6 + 0.85, -1.5);
  glassMesh.castShadow = true;
  glassMesh.layers.set(TRANSMISSIVE);
  scene.add(glassMesh);

  const cushion = new THREE.MeshPhysicalNodeMaterial({ color: 0x2a1650, roughness: 0.85, sheen: 1, sheenRoughness: 0.35, sheenColor: new THREE.Color(0xd9a6ff) });
  const cushionMesh = new THREE.Mesh(new THREE.SphereGeometry(0.5, 40, 20), cushion);
  cushionMesh.scale.set(1.5, 0.45, 0.9);
  cushionMesh.position.set(-6, PLAZA_TOP + 0.75, -6);
  cushionMesh.castShadow = cushionMesh.receiveShadow = true;
  scene.add(cushionMesh);
  csmMaterials.push(cushion);

  const bubble = new THREE.MeshPhysicalNodeMaterial({ color: 0xffffff, metalness: 0, roughness: 0, transmission: 1, thickness: 0.01, ior: 1.33, iridescence: 1, iridescenceIOR: 1.3, iridescenceThicknessRange: [180, 620] });
  const bubbleMesh = new THREE.Mesh(new THREE.SphereGeometry(0.55, 48, 24), bubble);
  bubbleMesh.position.set(5.5, PLAZA_TOP + 2.6, 4);
  bubbleMesh.layers.set(TRANSMISSIVE);
  scene.add(bubbleMesh);
  // The water's mirror camera is a clone of the view camera, layers and all, and draws while the water does: hide
  // the transmissive meshes for that span (see TRANSMISSIVE); the lens flare (added below), a lens effect of the
  // view camera whose framebuffer copy would land outside the smaller mirror target; and the point sprites (stars,
  // distant lights, particles, added below), whose size is in screen pixels and so doubles in the half-size mirror.
  // Unlike v0.5.0's mirror (layer 0 only, on black), it does show the sky.
  notInMirror.push(glassMesh, bubbleMesh, stars);
  const shown: boolean[] = [];
  let restoreMirrorShadows: (() => void) | null = null;
  // The mirror renders through its own virtual camera, so hold live shadows (already up to date from the main view)
  // so three doesn't redraw every shadow map a second time for the reflection.
  water.onBeforeRender = () => {
    notInMirror.forEach((m, i) => { shown[i] = m.visible; m.visible = false; });
    restoreMirrorShadows = holdShadows(scene);
  };
  water.onAfterRender = () => {
    restoreMirrorShadows?.();
    restoreMirrorShadows = null;
    notInMirror.forEach((m, i) => { m.visible = shown[i]; });
  };

  const neon = new THREE.Mesh(new THREE.TorusGeometry(1.1, 0.06, 12, 80), new THREE.MeshStandardNodeMaterial({ color: 0x000000, emissive: 0xff2bd6, emissiveIntensity: 24 }));
  neon.position.set(-5, PLAZA_TOP + 1.9, 6.2);
  scene.add(neon);

  // ---- lamps round the plaza (real lights) and their heads (poles & heads merged into 2 draw calls)
  const lampHeads = new THREE.MeshStandardNodeMaterial({ color: 0x222222, emissive: 0xffc27a, emissiveIntensity: 0 });
  const poleMat = new THREE.MeshStandardNodeMaterial({ color: 0x1c1d20, metalness: 0.8, roughness: 0.4 });
  csmMaterials.push(poleMat);
  const lamps: THREE.PointLight[] = [];
  const lampSpots = [[-11, -11], [11, -11], [-11, 0], [11, 0], [-11.5, 8.5], [11.5, 8.5]];
  const poleParts: THREE.BufferGeometry[] = [];
  const headParts: THREE.BufferGeometry[] = [];
  for (const [x, z] of lampSpots) {
    const pg = new THREE.CylinderGeometry(0.06, 0.09, 4, 8);
    pg.translate(x, PLAZA_TOP + 2, z);
    poleParts.push(pg);
    const hg = new THREE.SphereGeometry(0.22, 16, 10);
    hg.translate(x, PLAZA_TOP + 4.1, z);
    headParts.push(hg);
    const l = new THREE.PointLight(0xffb469, 0, 22, 2);
    l.position.set(x, PLAZA_TOP + 3.85, z);
    l.shadow.mapSize.set(512, 512);
    l.shadow.bias = -0.002;
    scene.add(l);
    lamps.push(l);
  }
  const polesMesh = new THREE.Mesh(mergeGeometries(poleParts)!, poleMat);
  polesMesh.castShadow = true;
  polesMesh.name = 'lamp poles';
  scene.add(polesMesh);
  for (const g of poleParts) g.dispose();
  const headsMesh = new THREE.Mesh(mergeGeometries(headParts)!, lampHeads);
  headsMesh.name = 'lamp heads';
  scene.add(headsMesh);
  for (const g of headParts) g.dispose();

  // ---- the ring highway, far off, and its lamps as sprites ("LOD lights")
  const roadPts: number[] = [];
  const roadIdx: number[] = [];
  const SEG = 360;
  for (let i = 0; i <= SEG; i++) {
    const a = (i / SEG) * Math.PI * 2;
    for (const off of [-4, 4]) {
      const x = Math.cos(a) * (HIGHWAY_R + off), z = Math.sin(a) * (HIGHWAY_R + off);
      roadPts.push(x, heightAt(Math.cos(a) * HIGHWAY_R, Math.sin(a) * HIGHWAY_R) + 0.25, z);
    }
    if (i < SEG) roadIdx.push(i * 2, i * 2 + 2, i * 2 + 1, i * 2 + 1, i * 2 + 2, i * 2 + 3);
  }
  const roadGeo = new THREE.BufferGeometry();
  roadGeo.setAttribute('position', new THREE.Float32BufferAttribute(roadPts, 3));
  roadGeo.setIndex(roadIdx);
  roadGeo.computeVertexNormals();
  const roadMat = new THREE.MeshStandardNodeMaterial({ color: 0x2a2a2c, roughness: 0.85, side: THREE.DoubleSide });
  const road = new THREE.Mesh(roadGeo, roadMat);
  road.receiveShadow = true;
  scene.add(road);
  csmMaterials.push(roadMat);
  const glowTex = makeGlow(64);
  textures.push(glowTex);
  const llp: number[] = [];
  for (let i = 0; i < 400; i++) {
    const a = (i / 400) * Math.PI * 2;
    for (const off of [-5.5, 5.5]) {
      if ((i + (off > 0 ? 1 : 0)) % 2) continue;
      llp.push(Math.cos(a) * (HIGHWAY_R + off), heightAt(Math.cos(a) * HIGHWAY_R, Math.sin(a) * HIGHWAY_R) + 6.5, Math.sin(a) * (HIGHWAY_R + off));
    }
  }
  const lodLights = pointSprites(new Float32Array(llp), new THREE.PointsNodeMaterial({ map: glowTex, color: new THREE.Color(1.0, 0.7, 0.4).multiplyScalar(6), size: 4.5, sizeAttenuation: true, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending }));
  lodLights.layers.set(NO_DEPTH);
  scene.add(lodLights);

  // ---- particles: pollen by day, fireflies by night, all moved in the shader
  const N = 2400;
  const pp = new Float32Array(N * 3), seed = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    const a = Math.random() * Math.PI * 2, r = 6 + Math.random() * 40;
    const x = Math.cos(a) * r, z = Math.sin(a) * r * 0.9 - 6;
    pp[i * 3] = x; pp[i * 3 + 1] = Math.max(heightAt(x, z), 0.2) + 0.3 + Math.random() * 3.5; pp[i * 3 + 2] = z;
    seed[i] = Math.random();
  }
  const uTime = uniform(0), uNight = uniform(0);
  const particleUniforms = { uTime, uNight };
  const seedN = instancedBufferAttribute<'float'>(new THREE.InstancedBufferAttribute(seed, 1), 'float');
  const pMat = new THREE.PointsNodeMaterial({ transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, sizeAttenuation: false });
  // Each one drifts on its own slow loop + blows along the unified wind field (B3).
  const t = uTime.mul(mix(0.25, 0.6, uNight));
  const particles = pointSprites(pp, pMat, (c) => {
    const wv = wind.windAt(c.xz);
    return c.add(vec3(
      sin(t.add(seedN.mul(40))).mul(1.6).add(wv.x.mul(0.85)),
      sin(t.mul(1.3).add(seedN.mul(17))).mul(0.7),
      cos(t.mul(0.8).add(seedN.mul(29))).mul(1.6).add(wv.y.mul(0.85)),
    ));
  });
  // Sized in drawing-buffer pixels as before (400 / distance): the material multiplies its size by the pixel ratio.
  pMat.sizeNode = mix(0.05, 0.16, uNight).mul(400).div(positionView.z.negate()).div(screenDPR);
  const blink = sin(uTime.mul(2.6).add(seedN.mul(60))).mul(0.5).add(0.5);
  const alpha = mix(0.22, smoothstep(0.35, 1.0, blink), uNight).mul(step(fract(seedN.mul(7.31)), mix(0.6, 0.35, uNight)));
  const a = texture(glowTex, uvNode()).a.mul(alpha);
  pMat.colorNode = mix(vec3(1.0, 0.95, 0.85).mul(1.2), vec3(0.75, 1.0, 0.3).mul(7.0), uNight).mul(a);
  pMat.opacityNode = a;
  particles.layers.set(NO_DEPTH);
  particles.frustumCulled = false;
  scene.add(particles);

  // ---- lens flare on the sun
  const flare = new LensflareMesh();
  const ring = makeRing();
  textures.push(ring);
  flare.addElement(new LensflareElement(makeGlow(256, 0.08), 520, 0, new THREE.Color(1, 0.9, 0.75)));
  flare.addElement(new LensflareElement(ring, 70, 0.55, new THREE.Color(0.6, 0.8, 1)));
  flare.addElement(new LensflareElement(glowTex, 50, 0.7, new THREE.Color(0.8, 0.6, 1)));
  flare.addElement(new LensflareElement(ring, 130, 0.9, new THREE.Color(1, 0.8, 0.5)));
  flare.addElement(new LensflareElement(glowTex, 80, 1.0, new THREE.Color(0.5, 1, 0.7)));
  const flareAnchor = new THREE.Object3D();
  const flareNdc = new THREE.Vector3();
  const flareVp = new THREE.Vector4();
  const origFlareBeforeRender = flare.onBeforeRender.bind(flare);
  flare.onBeforeRender = (r, sc, cam, geo, mat, grp) => {
    // Guard Three r186 LensflareMesh bug: it multiplies getViewport() by pixelRatio even when rendering into
    // a sub-resolution RenderTarget (e.g. TAAU 0.9x), causing CopyTextureToTexture to exceed the RT width/height!
    const rt = r.getRenderTarget();
    if (rt) {
      r.getViewport(flareVp);
      flareVp.multiplyScalar(r.getPixelRatio()).floor();
      flareNdc.setFromMatrixPosition(flare.matrixWorld).project(cam);
      const px = flareVp.x + (flareNdc.x * 0.5 + 0.5) * flareVp.z - 8;
      const pyBottom = flareVp.y + (flareNdc.y * 0.5 + 0.5) * flareVp.w - 8;
      const pyTop = flareVp.y + (0.5 - flareNdc.y * 0.5) * flareVp.w - 8;
      if (
        flareNdc.z < -1 || flareNdc.z > 1 ||
        px < 2 || px + 18 > rt.width ||
        pyBottom < 2 || pyBottom + 18 > rt.height ||
        pyTop < 2 || pyTop + 18 > rt.height
      ) return;
    }
    origFlareBeforeRender(r, sc, cam, geo, mat, grp);
  };
  flareAnchor.add(flare);
  flare.layers.set(NO_DEPTH);
  notInMirror.push(flare, lodLights, particles);
  scene.add(flareAnchor);

  // ---- env capture: the sky (and its clouds) rendered into a cube map and prefiltered
  const envScene = new THREE.Scene();
  const envSky = new SkyMesh();
  envSky.material = sky.material; // the same material, so the same uniforms
  envSky.scale.setScalar(4500);
  envScene.add(envSky);
  let pmrem: THREE.PMREMGenerator | null = null;
  let envRT: THREE.RenderTarget | null = null;

  const sunDir = new THREE.Vector3();
  const tmp = new THREE.Vector3();
  const dayLight = new THREE.Color(), sunCol = new THREE.Color(), horizonDay = new THREE.Color(0.7, 0.8, 0.95);

  const w: World = {
    scene, sun, hemi, sky, flatSky, stars, sunDir, night: 0, crestWater, boat, stream, wind, clusters, clouds, pbr, surface, terrain, terrainMaps, terrainVT, quadtreeTerrain, atmosphere, campfire, terrainShadow, extraLights, batchG, gi, batchH, polish, pavilion, water, cheapWater, csmMaterials, dual, plazaUniforms, plazaMat,
    normalMapped, textures,
    showcase: { knot, knotMat, glass, cushion, bubble, bubbleMesh },
    lamps, lampHeads, lodLights, particles, particleUniforms, flare, flareAnchor, notInMirror,
    groundMeshes: [terrain, quadtreeTerrain.mesh, plaza],
    captureEnv(renderer) {
      pmrem ??= new THREE.PMREMGenerator(renderer);
      envRT?.dispose();
      // Capture the sky WITHOUT the sun disc and with a weaker sun halo: the sun's own light comes from the
      // shadow-casting directional light. Left in, its energy lands in the (unshadowed) sky fill and washes shadows out.
      const disc = sky.showSunDisc.value, mie = sky.mieCoefficient.value;
      sky.showSunDisc.value = 0;
      sky.mieCoefficient.value = mie * 0.25;
      envRT = pmrem.fromScene(envScene, 0, 0.1, 5000);
      sky.showSunDisc.value = disc;
      sky.mieCoefficient.value = mie;
      scene.environment = envRT.texture;
    },
    update(dt, time, camera, hour) {
      sunFor(hour, sunDir);
      const el = sunDir.y;
      // Night: the sun under the horizon; the moon (a dim blue key light from the other side) takes over.
      w.night = smooth(0.02, -0.14, el);
      sky.sunPosition.value.copy(sunDir).multiplyScalar(1000);
      sky.showSunDisc.value = el > -0.03 ? 1 : 0;
      const moonDir = tmp.set(-sunDir.x, Math.max(0.35, -sunDir.y), -sunDir.z).normalize();
      const keyDir = w.night > 0.5 ? moonDir : sunDir;
      // Sun colour: white high, orange low, red at the horizon.
      sunCol.setRGB(1, 0.55 + 0.45 * smooth(0.0, 0.5, el), 0.25 + 0.75 * smooth(0.02, 0.6, el));
      const sunI = 3.0 * smooth(-0.04, 0.12, el);
      scene.environmentIntensity = 0.85;
      if (w.night > 0.5) {
        sun.color.setRGB(0.55, 0.65, 1.0);
        sun.intensity = 0.22 * smooth(0.5, 1, w.night);
      } else {
        sun.color.copy(sunCol);
        sun.intensity = sunI;
      }
      const ctr = (camera as THREE.PerspectiveCamera).position;
      // The shadow camera follows the view's focus (snapped to shadow-map texels so shadows don't crawl).
      const focus = tmp.set(ctr.x * 0.3, 0, ctr.z * 0.3 + 2);
      const texel = 90 / 2048;
      focus.x = Math.round(focus.x / texel) * texel;
      focus.z = Math.round(focus.z / texel) * texel;
      sun.target.position.copy(focus);
      sun.position.copy(focus).addScaledVector(keyDir, 200);
      // Fill light when IBL is off: sky blue over warm ground, dark at night.
      dayLight.setRGB(0.7, 0.8, 1.0).multiplyScalar(1 - 0.92 * w.night);
      hemi.color.copy(dayLight);
      hemi.groundColor.setRGB(0.3, 0.26, 0.2).multiplyScalar(1 - 0.92 * w.night);
      // Flat sky colours.
      flatTop.value.setRGB(0.12, 0.3, 0.75).multiplyScalar(0.03 + 0.97 * (1 - w.night));
      flatHorizon.value.setRGB(0.75, 0.62, 0.5).lerp(horizonDay, smooth(0.05, 0.4, el)).multiplyScalar(0.03 + 0.97 * (1 - w.night));
      (stars.material as THREE.PointsNodeMaterial).opacity = smooth(0.3, 0.9, w.night);
      stars.visible = w.night > 0.3;
      stars.position.copy(ctr);
      // Water, plaza wet layer, Batch D surface micro-shadows & pavilion interior follow the sun and clock.
      uPlazaTime.value = time;
      uPlazaSunDir.value.copy(sunDir);
      uPlazaSunCol.value.copy(sun.color);
      surface.uSunDir.value.copy(sunDir);
      pavilion.uniforms.uTime.value = time;
      pavilion.uniforms.uNight.value = w.night;
      water.sunDirection.value.copy(sunDir);
      water.sunColor.value.copy(sunCol).multiplyScalar(w.night > 0.5 ? 0.15 : 1);
      water.time.value = time * 0.6;
      water.pruneMirrors();
      crestWater.pruneMirrors();
      const wn2 = (cheapWater.material as THREE.MeshStandardNodeMaterial).normalMap!;
      wn2.offset.set(time * 0.01, time * 0.006);
      // Lamps on at dusk.
      const lampOn = smooth(0.02, 0.4, w.night + smooth(0.12, -0.02, el) * 0.5);
      for (const l of lamps) l.intensity = 28 * lampOn;
      lampHeads.emissiveIntensity = 40 * lampOn; // bright, as a real bulb is next to a lit wall (no-threshold bloom relies on it)
      (lodLights.material as THREE.PointsNodeMaterial).opacity = lampOn;
      particleUniforms.uTime.value = time;
      particleUniforms.uNight.value = w.night;
      // The knot turns; the bubble bobs.
      knot.rotation.y += dt * 0.3;
      bubbleMesh.position.y = PLAZA_TOP + 2.6 + Math.sin(time * 0.8) * 0.25;
      // The flare's anchor: far along the sun's direction (hidden when submerged or within 10% of the viewport edge
      // so Three's LensflareMesh 16x16 CopyTextureToTexture never touches outside the WebGPU texture bounds!).
      flareAnchor.position.copy(ctr).addScaledVector(sunDir, 3000);
      camera.updateMatrixWorld();
      flareNdc.copy(flareAnchor.position).project(camera);
      const flareInBounds = flareNdc.z >= -1 && flareNdc.z <= 1 && Math.abs(flareNdc.x) < 0.90 && Math.abs(flareNdc.y) < 0.90;
      flare.visible = el > -0.02 && w.night < 0.5 && ctr.y > WATER_Y - 0.05 && flareInBounds;
    },
  };
  return w;
}
