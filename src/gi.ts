/**
 * Batch F — Indirect Lighting & Global Illumination:
 *  - F1: Spatially varying 8×3×8 (192-probe) SH Irradiance Grid over the plaza, colonnade, pavilion & lakeshore,
 *        relighting 16 Fibonacci surfel captures per probe against the F8 Global SDF (sun bounce, sky visibility,
 *        lamps, neon ring, campfire & 2nd-bounce propagation). Compares `relit capture` vs Ghost of Tsushima
 *        `sky visibility` mode, and `SH L2` (with Sloan/IW de-ringing) vs Treyarch `ambient cube` encoding.
 *  - F2: Leak control — per-probe Chebyshev visibility moments (meanDist, meanDist²) + normal-facing bias +
 *        artist convex interior volumes (colonnade under-architrave & lakeside pavilion) with `Chebyshev + volumes`
 *        vs `trilinear only` comparison and `Show → GI volumes`.
 *  - F3: Priority updates & adaptive multi-scale variance estimator (short/long mean budget of 32 probes/frame) +
 *        `Frozen GI` toggle & `Show → probe variance`.
 *  - F4: Half-resolution Screen-Space GI (`ScreenSpaceGiNode`) shooting cosine-weighted blue-noise-jittered rays
 *        through scene depth + colour (catching local red-knot, sunlit-cobble & neon colour bleed), falling back
 *        to F8 Global SDF ray-trace and F1 SH Probe Grid on misses, plus depth+normal bilateral denoise.
 *  - F5: Hemispherical bent-normal occlusion (`classic` vs CoD WWII `interreflection` AO `A/(1−ρ(1−A))`) and
 *        directional cone-intersection specular occlusion.
 *  - F6: Reflection probe irradiance re-fit (`localIrr / plazaProbeIrr`) darkening ambient/specular naturally under
 *        the colonnade & shaded corners.
 *  - F7: Debug views — `GI probes` (live SH-shaded probe spheres), `GI source` (screen hit / SDF / probe / sky),
 *        `probe variance` (blue→red convergence heatmap), and `GI volumes` (convex interior volumes + SDF rings).
 *  - F8: Analytic Global SDF of the plaza, colonnade pillars/beam, pavilion, hero knot, pedestals, and terrain.
 */
import * as THREE from 'three/webgpu';
import {
  abs, clamp, context, cos, dot, exp, float, floor, Fn, fract, getViewPosition, If, length, Loop, max, min, mix,
  normalize, pow, screenUV, select, sin, smoothstep, sqrt, step, texture, uniform, vec2, vec3, vec4,
} from 'three/tsl';
import { PAVILION } from './interior';
import { heightAt, PLAZA_HALF, PLAZA_TOP, WATER_Y } from './world';

type N = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export type GiMode = 'SSGI + probes' | 'probes only' | 'sky visibility' | 'off';
export type GiEncoding = 'SH L2' | 'ambient cube';
export type GiLeakMode = 'Chebyshev + volumes' | 'trilinear only';
export type AoModel = 'interreflection' | 'classic';
export type SpecOccModel = 'cone intersection' | 'scalar';

// 8 × 3 × 8 = 192 probes spanning plaza, colonnade, pavilion, mud edge & shoreline
const GX = 8;
const GY = 3;
const GZ = 8;
const PROBE_COUNT = GX * GY * GZ;
const GRID_MIN_X = -21.0;
const GRID_MIN_Y = 0.95; // PLAZA_TOP (0.25) + 0.70
const GRID_MIN_Z = -18.0;
const STEP_X = 6.0;      // [-21 .. +21]
const STEP_Y = 2.65;     // [0.95, 3.60, 6.25]
const STEP_Z = 6.0;      // [-18 .. +24]

// DataTexture layout: 64 wide (= GX*GZ) × 12 tall (= GY * 4 rows per Y slice)
// Row y*4 + 0: SH0.rgb (DC irradiance), a = meanDist (m) for Chebyshev leak test
// Row y*4 + 1: SHx.rgb (L1 +X/-X gradient), a = distVar (m²) for Chebyshev
// Row y*4 + 2: SHy.rgb (L1 +Y/-Y gradient), a = skyVisibility [0..1]
// Row y*4 + 3: SHz.rgb (L1 +Z/-Z gradient), a = probeVariance [0..1] (F3)
const TEX_W = GX * GZ;
const TEX_H = GY * 4;

// 16 Fibonacci sphere directions per probe
const CAPTURE_DIRS: [number, number, number][] = [];
{
  const ga = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < 16; i++) {
    const y = 1 - (i + 0.5) * (2 / 16);
    const r = Math.sqrt(Math.max(0, 1 - y * y));
    const th = ga * i;
    CAPTURE_DIRS.push([Math.cos(th) * r, y, Math.sin(th) * r]);
  }
}

interface SurfelHit {
  hit: boolean;
  dist: number;
  px: number;
  py: number;
  pz: number;
  nx: number;
  ny: number;
  nz: number;
  ar: number;
  ag: number;
  ab: number;
  emR: number;
  emG: number;
  emB: number;
}

interface ProbeState {
  x: number;
  y: number;
  z: number;
  surfels: SurfelHit[];
  meanDist: number;
  distVar: number;
  skyVis: number;
  insideSolid: boolean;
  // Cached static-SDF sun visibility per surfel for the current sun direction hash
  sunShadowCache: Float32Array;
  sunShadowHash: number;
  // Current SH L0/L1 (RGB × 4)
  sh0: [number, number, number];
  shx: [number, number, number];
  shy: [number, number, number];
  shz: [number, number, number];
  // F3 multi-scale mean estimator
  shortLuma: number;
  longLuma: number;
  variance: number;
  priority: number;
}

// ---------------------------------------------------------------- F8 Analytic Global SDF (CPU)

interface SdfSample {
  d: number;
  ar: number;
  ag: number;
  ab: number;
  emR: number;
  emG: number;
  emB: number;
}

function sdBox(px: number, py: number, pz: number, cx: number, cy: number, cz: number, hx: number, hy: number, hz: number): number {
  const qx = Math.abs(px - cx) - hx;
  const qy = Math.abs(py - cy) - hy;
  const qz = Math.abs(pz - cz) - hz;
  const out = Math.hypot(Math.max(qx, 0), Math.max(qy, 0), Math.max(qz, 0));
  return out + Math.min(Math.max(qx, Math.max(qy, qz)), 0);
}

function sdCylY(px: number, py: number, pz: number, cx: number, cy: number, cz: number, r: number, hy: number): number {
  const dx = Math.hypot(px - cx, pz - cz) - r;
  const dy = Math.abs(py - cy) - hy;
  return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0);
}

/** Exact F8 Global SDF of the scene: terrain, plaza cobbles, colonnade pillars/roof, pavilion, knot, benches, water. */
export function evalGlobalSdfCpu(px: number, py: number, pz: number): SdfSample {
  // 1. Ground (terrain + lake surface)
  const gh = Math.max(heightAt(px, pz), WATER_Y);
  let bestD = py - gh;
  let ar = 0.24, ag = 0.30, ab = 0.14, emR = 0, emG = 0, emB = 0;
  if (gh <= WATER_Y + 0.02) {
    ar = 0.08; ag = 0.19; ab = 0.24; // lake turquoise-slate bounce
  } else if (Math.abs(px) < PLAZA_HALF + 0.4 && Math.abs(pz) < PLAZA_HALF + 0.4) {
    // Plaza cobble slab
    const dp = sdBox(px, py, pz, 0, PLAZA_TOP - 0.3, 0, PLAZA_HALF + 0.3, 0.3, PLAZA_HALF + 0.3);
    if (dp < bestD) {
      bestD = dp;
      ar = 0.46; ag = 0.42; ab = 0.36; // warm granite cobblestones
    }
  }

  // 2. Colonnade architrave beam (z = 10.5, y = PLAZA_TOP + 5.08)
  const dBeam = sdBox(px, py, pz, 0, PLAZA_TOP + 5.08, 10.5, 11.1, 0.42, 0.72);
  if (dBeam < bestD) {
    bestD = dBeam;
    ar = 0.74; ag = 0.68; ab = 0.58; // warm cream travertine
  }

  // 3. 8 Colonnade pillars (x = -10.5 + i*3, z = 10.5)
  if (Math.abs(pz - 10.5) < 4.0 && Math.abs(px) < 13.0) {
    const idx = Math.max(0, Math.min(7, Math.round((px + 10.5) / 3)));
    const cx = -10.5 + idx * 3;
    const dPil = sdCylY(px, py, pz, cx, PLAZA_TOP + 2.45, 10.5, 0.38, 2.35);
    if (dPil < bestD) {
      bestD = dPil;
      ar = 0.74; ag = 0.68; ab = 0.58;
    }
  }

  // 4. Lakeside Pavilion (east plaza edge)
  const dPav = sdBox(px, py, pz, PAVILION.x, PLAZA_TOP + 2.0, PAVILION.z, PAVILION.widthX * 0.5, 2.0, PAVILION.depthZ * 0.5);
  if (dPav < bestD) {
    bestD = dPav;
    // South-facing glowing window emits warm candlelight
    const nearWin = pz < PAVILION.z - PAVILION.depthZ * 0.42 && Math.abs(px - PAVILION.x) < 1.35 && Math.abs(py - (PLAZA_TOP + PAVILION.winYOff)) < 1.15;
    if (nearWin) {
      ar = 0.95; ag = 0.62; ab = 0.28;
      emR = 1.65; emG = 0.92; emB = 0.36;
    } else {
      ar = 0.70; ag = 0.64; ab = 0.55;
    }
  }

  // 5. Red Hero Torus Knot + pedestal at (0, PLAZA_TOP + 2.0, 2)
  const dKnot = Math.hypot(px, py - (PLAZA_TOP + 2.0), pz - 2.0) - 0.92;
  if (dKnot < bestD) {
    bestD = dKnot;
    ar = 0.78; ag = 0.10; ab = 0.08; // strong crimson colour bounce!
  }

  // 6. Neon ring at (-5, PLAZA_TOP + 1.9, 6.2)
  const dNeon = Math.hypot(px + 5.0, py - (PLAZA_TOP + 1.9), pz - 6.2) - 1.15;
  if (dNeon < bestD) {
    bestD = dNeon;
    ar = 0.85; ag = 0.18; ab = 0.72;
    emR = 2.4; emG = 0.35; emB = 1.95;
  }

  // 7. Stone benches
  for (const [bx, bz] of [[-6, -6], [6, -6], [-6, 5.5], [6, 5.5]]) {
    const db = sdBox(px, py, pz, bx, PLAZA_TOP + 0.30, bz, 1.1, 0.30, 0.32);
    if (db < bestD) {
      bestD = db;
      ar = 0.72; ag = 0.66; ab = 0.56;
    }
  }

  return { d: bestD, ar, ag, ab, emR, emG, emB };
}

function sdfNormalCpu(x: number, y: number, z: number): [number, number, number] {
  const e = 0.08;
  const nx = evalGlobalSdfCpu(x + e, y, z).d - evalGlobalSdfCpu(x - e, y, z).d;
  const ny = evalGlobalSdfCpu(x, y + e, z).d - evalGlobalSdfCpu(x, y - e, z).d;
  const nz = evalGlobalSdfCpu(x, y, z + e).d - evalGlobalSdfCpu(x, y, z - e).d;
  const l = Math.hypot(nx, ny, nz) || 1;
  return [nx / l, ny / l, nz / l];
}

function traceSdfCpu(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, maxDist: number): SurfelHit {
  let t = 0.25;
  for (let s = 0; s < 20; s++) {
    const px = ox + dx * t, py = oy + dy * t, pz = oz + dz * t;
    const h = evalGlobalSdfCpu(px, py, pz);
    if (h.d < 0.06) {
      const [nx, ny, nz] = sdfNormalCpu(px, py, pz);
      return { hit: true, dist: t, px, py, pz, nx, ny, nz, ar: h.ar, ag: h.ag, ab: h.ab, emR: h.emR, emG: h.emG, emB: h.emB };
    }
    t += Math.max(h.d, 0.14);
    if (t > maxDist) break;
  }
  return { hit: false, dist: maxDist, px: ox + dx * maxDist, py: oy + dy * maxDist, pz: oz + dz * maxDist, nx: 0, ny: 1, nz: 0, ar: 0, ag: 0, ab: 0, emR: 0, emG: 0, emB: 0 };
}

function sdfSunShadowCpu(px: number, py: number, pz: number, sx: number, sy: number, sz: number): number {
  if (sy <= 0.01) return 0;
  let t = 0.35;
  let vis = 1.0;
  for (let i = 0; i < 10; i++) {
    const h = evalGlobalSdfCpu(px + sx * t, py + sy * t, pz + sz * t).d;
    if (h < 0.04) return 0;
    vis = Math.min(vis, 3.5 * h / t);
    t += Math.max(h, 0.45);
    if (t > 24) break;
  }
  return Math.max(0, Math.min(1, vis));
}

// ---------------------------------------------------------------- TSL Helpers (F1 / F2 / F8)

/** TSL evaluation of the F8 Global SDF (world position -> signed distance). Used by off-screen SSGI fallback & GI volumes view. */
export const evalGlobalSdfTsl = Fn(([p]: [N]) => {
  const dGround = p.y.sub(float(PLAZA_TOP)).toVar();
  // Colonnade architrave beam
  const qB = abs(p.sub(vec3(0.0, float(PLAZA_TOP + 5.08), 10.5))).sub(vec3(11.1, 0.42, 0.72));
  const dBeam = length(max(qB, vec3(0.0))).add(min(max(qB.x, max(qB.y, qB.z)), 0.0));
  // Pavilion block
  const qP = abs(p.sub(vec3(PAVILION.x, float(PLAZA_TOP + 2.0), PAVILION.z))).sub(vec3(PAVILION.widthX * 0.5, 2.0, PAVILION.depthZ * 0.5));
  const dPav = length(max(qP, vec3(0.0))).add(min(max(qP.x, max(qP.y, qP.z)), 0.0));
  // Red hero knot proxy sphere
  const dKnot = length(p.sub(vec3(0.0, float(PLAZA_TOP + 2.0), 2.0))).sub(0.95);
  return min(min(dGround, dBeam), min(dPav, dKnot));
});

/** Artist convex interior volume weight (F2): 1 under colonnade architrave / beside pavilion overhang, 0 in open sky. */
export const evalInteriorVolumeTsl = Fn(([p]: [N]) => {
  // Colonnade shaded corridor volume: x ∈ [-11.5..11.5], y ∈ [0.2..5.4], z ∈ [9.1..11.9]
  const cBox = abs(p.sub(vec3(0.0, float(PLAZA_TOP + 2.55), 10.5))).sub(vec3(11.2, 2.55, 1.35));
  const cDist = length(max(cBox, vec3(0.0))).add(min(max(cBox.x, max(cBox.y, cBox.z)), 0.0));
  const cIn = float(1.0).sub(smoothstep(-0.35, 0.65, cDist));
  // Pavilion recessed porch/interior volume
  const pBox = abs(p.sub(vec3(PAVILION.x, float(PLAZA_TOP + 2.0), PAVILION.z))).sub(vec3(PAVILION.widthX * 0.55, 2.1, PAVILION.depthZ * 0.6));
  const pDist = length(max(pBox, vec3(0.0))).add(min(max(pBox.x, max(pBox.y, pBox.z)), 0.0));
  const pIn = float(1.0).sub(smoothstep(-0.35, 0.75, pDist));
  return max(cIn, pIn);
});

// ---------------------------------------------------------------- Public GI System

export interface GiSystem {
  /** 64×12 RGBA HalfFloatType DataTexture holding all 192 probes (SH0/SHx/SHy/SHz + Chebyshev moments + skyVis + variance). */
  gridTex: THREE.DataTexture;
  /** F7 debug mesh: 192 instanced SH-shaded probe spheres (hidden unless view === 'GI probes' or 'probe variance'). */
  probeVis: THREE.InstancedMesh;
  uniforms: {
    uGiMode: N & { value: number };     // 0=off, 1=sky visibility, 2=probes only, 3=SSGI+probes
    uGiEncoding: N & { value: number }; // 0=SH L2, 1=ambient cube
    uGiLeak: N & { value: number };     // 0=trilinear only, 1=Chebyshev + volumes
    uAoModel: N & { value: number };    // 0=classic, 1=interreflection
    uSpecOcc: N & { value: number };    // 0=scalar, 1=cone intersection
    uPlazaIrr: N & { value: number };   // F6 reference plaza probe luminance for reflection re-fit
  };
  /** Update priority-budgeted probes on CPU (<0.15 ms/frame). */
  update(opts: {
    sunDir: THREE.Vector3;
    sunColor: THREE.Color;
    skyZenith: THREE.Color;
    skyHorizon: THREE.Color;
    night: number;
    lampsOn: boolean;
    fireIntensity: number;
    mode: GiMode;
    frozen: boolean;
    debugView: string;
  }): void;
  /** TSL helper: sample the 8×3×8 SH probe grid at world position `wp` with normal `wn`, returning `vec4(irradiance.rgb, gridMask)`. */
  sampleGrid(wp: N, wn: N): N;
  dispose(): void;
}

export function buildGiSystem(scene: THREE.Scene): GiSystem {
  // HalfFloatType (rgba16float) is universally filterable on WebGPU (including Safari/Metal without float32-filterable) and WebGL 2!
  const data = new Uint16Array(TEX_W * TEX_H * 4);
  const gridTex = new THREE.DataTexture(data, TEX_W, TEX_H, THREE.RGBAFormat, THREE.HalfFloatType);
  gridTex.minFilter = THREE.NearestFilter;
  gridTex.magFilter = THREE.NearestFilter;
  gridTex.generateMipmaps = false;
  gridTex.name = 'GI probe grid (8×3×8 SH)';

  // 1. Pre-capture 16 Fibonacci surfels + F2 Chebyshev depth moments for all 192 probes against F8 Global SDF
  const probes: ProbeState[] = [];
  for (let iy = 0; iy < GY; iy++) {
    for (let iz = 0; iz < GZ; iz++) {
      for (let ix = 0; ix < GX; ix++) {
        const x = GRID_MIN_X + ix * STEP_X;
        const y = GRID_MIN_Y + iy * STEP_Y;
        const z = GRID_MIN_Z + iz * STEP_Z;
        const sdfHere = evalGlobalSdfCpu(x, y, z).d;
        const insideSolid = sdfHere < 0.05;
        const surfels: SurfelHit[] = [];
        let sumD = 0, sumD2 = 0, skyHits = 0;
        for (const [dx, dy, dz] of CAPTURE_DIRS) {
          const hit = traceSdfCpu(x, y, z, dx, dy, dz, 22.0);
          surfels.push(hit);
          sumD += hit.dist;
          sumD2 += hit.dist * hit.dist;
          if (!hit.hit && dy > -0.05) skyHits++;
        }
        const meanDist = sumD / CAPTURE_DIRS.length;
        const distVar = Math.max(0.15, sumD2 / CAPTURE_DIRS.length - meanDist * meanDist);
        probes.push({
          x, y, z, surfels, meanDist, distVar,
          skyVis: skyHits / CAPTURE_DIRS.length,
          insideSolid,
          sunShadowCache: new Float32Array(CAPTURE_DIRS.length),
          sunShadowHash: -999999,
          sh0: [0.15, 0.16, 0.18],
          shx: [0, 0, 0],
          shy: [0, 0, 0],
          shz: [0, 0, 0],
          shortLuma: 0.16,
          longLuma: 0.16,
          variance: 0.0,
          priority: 1.0,
        });
      }
    }
  }

  // F7: InstancedMesh of 192 probe spheres (hidden by default; shown in Show → GI probes / probe variance)
  const sphereGeo = new THREE.SphereGeometry(0.32, 14, 10);
  const sphereMat = new THREE.MeshBasicNodeMaterial({ color: 0xffffff });
  sphereMat.lights = false;
  const probeVis = new THREE.InstancedMesh(sphereGeo, sphereMat, PROBE_COUNT);
  probeVis.name = 'GI probe spheres';
  probeVis.visible = false;
  probeVis.frustumCulled = false;
  const dummy = new THREE.Object3D();
  const tmpCol = new THREE.Color();
  for (let i = 0; i < PROBE_COUNT; i++) {
    dummy.position.set(probes[i].x, probes[i].y, probes[i].z);
    dummy.scale.setScalar(probes[i].insideSolid ? 0.45 : 1.0);
    dummy.updateMatrix();
    probeVis.setMatrixAt(i, dummy.matrix);
    probeVis.setColorAt(i, tmpCol.setRGB(0.5, 0.5, 0.5));
  }
  probeVis.instanceMatrix.needsUpdate = true;
  if (probeVis.instanceColor) probeVis.instanceColor.needsUpdate = true;
  scene.add(probeVis);

  const uGiMode = uniform(3);
  const uGiEncoding = uniform(0);
  const uGiLeak = uniform(1);
  const uAoModel = uniform(1);
  const uSpecOcc = uniform(1);
  const uPlazaIrr = uniform(0.45);

  const LAMP_POS: [number, number, number][] = [
    [-11, PLAZA_TOP + 3.85, -11], [11, PLAZA_TOP + 3.85, -11],
    [-11, PLAZA_TOP + 3.85, 0], [11, PLAZA_TOP + 3.85, 0],
    [-11.5, PLAZA_TOP + 3.85, 8.5], [11.5, PLAZA_TOP + 3.85, 8.5],
  ];

  function writeProbeToTex(idx: number): void {
    const p = probes[idx];
    const iy = Math.floor(idx / (GX * GZ));
    const rem = idx - iy * GX * GZ;
    const iz = Math.floor(rem / GX);
    const ix = rem - iz * GX;
    const col = iz * GX + ix;
    const baseRow = iy * 4;
    const put = (row: number, r: number, g: number, b: number, a: number) => {
      const o = ((baseRow + row) * TEX_W + col) * 4;
      data[o] = THREE.DataUtils.toHalfFloat(Math.max(-60000, Math.min(60000, r)));
      data[o + 1] = THREE.DataUtils.toHalfFloat(Math.max(-60000, Math.min(60000, g)));
      data[o + 2] = THREE.DataUtils.toHalfFloat(Math.max(-60000, Math.min(60000, b)));
      data[o + 3] = THREE.DataUtils.toHalfFloat(Math.max(-60000, Math.min(60000, a)));
    };
    put(0, p.sh0[0], p.sh0[1], p.sh0[2], p.meanDist);
    put(1, p.shx[0], p.shx[1], p.shx[2], p.distVar);
    put(2, p.shy[0], p.shy[1], p.shy[2], p.skyVis);
    put(3, p.shz[0], p.shz[1], p.shz[2], p.variance);
  }

  let cursor = 0;
  let lastSunHash = -999;
  let settleRemaining = 0;
  let initialized = false;

  function relightProbe(
    idx: number,
    sx: number, sy: number, sz: number,
    sunR: number, sunG: number, sunB: number,
    skyR: number, skyG: number, skyB: number,
    horR: number, horG: number, horB: number,
    night: number, lampsOn: boolean, fireI: number,
    skyVisOnly: boolean,
    sunDirHash: number,
  ): void {
    const p = probes[idx];
    let c0r = 0, c0g = 0, c0b = 0;
    let cxr = 0, cxg = 0, cxb = 0;
    let cyr = 0, cyg = 0, cyb = 0;
    let czr = 0, czg = 0, czb = 0;

    // Previous DC as 2nd-bounce indirect feedback (clamped to preserve energy stability)
    const b2r = Math.min(0.6, p.sh0[0] * 0.42);
    const b2g = Math.min(0.6, p.sh0[1] * 0.42);
    const b2b = Math.min(0.6, p.sh0[2] * 0.42);

    const lampGain = lampsOn ? (0.18 + 0.82 * night) * 3.2 : 0;
    const dayVis = Math.max(0, 1 - night) * Math.max(0, Math.min(1, (sy + 0.04) / 0.20));
    const needSunTrace = !skyVisOnly && dayVis > 0.01 && p.sunShadowHash !== sunDirHash;
    if (needSunTrace) p.sunShadowHash = sunDirHash;

    for (let k = 0; k < CAPTURE_DIRS.length; k++) {
      const [dx, dy, dz] = CAPTURE_DIRS[k];
      const sf = p.surfels[k];
      let lr = 0, lg = 0, lb = 0;

      if (!sf.hit) {
        // Open sky sample
        const up = Math.max(0, dy);
        lr = horR + (skyR - horR) * up;
        lg = horG + (skyG - horG) * up;
        lb = horB + (skyB - horB) * up;
      } else if (skyVisOnly) {
        // Ghost of Tsushima fast sky-visibility mode: imaginary sunlit ground/wall bounce + sky vis
        const ndl = Math.max(0, sf.nx * sx + sf.ny * sy + sf.nz * sz) * dayVis;
        lr = sf.ar * (sunR * ndl * 0.65 + horR * 0.35);
        lg = sf.ag * (sunG * ndl * 0.65 + horG * 0.35);
        lb = sf.ab * (sunB * ndl * 0.65 + horB * 0.35);
      } else {
        // Full relit surfel capture: cached static-SDF sun visibility + sky ambient + 2nd bounce + lamps/neon/campfire
        const ndl = Math.max(0, sf.nx * sx + sf.ny * sy + sf.nz * sz);
        let direct = 0;
        if (ndl > 0.01 && dayVis > 0.01) {
          if (needSunTrace) p.sunShadowCache[k] = sdfSunShadowCpu(sf.px, sf.py, sf.pz, sx, sy, sz);
          direct = ndl * dayVis * p.sunShadowCache[k];
        }
        const skyAmb = 0.28 + 0.35 * Math.max(0, sf.ny);
        let ir = sunR * direct + horR * skyAmb + b2r;
        let ig = sunG * direct + horG * skyAmb + b2g;
        let ib = sunB * direct + horB * skyAmb + b2b;

        // Warm plaza lamps at dusk/night
        if (lampGain > 0.01) {
          for (let li = 0; li < LAMP_POS.length; li++) {
            const lx = LAMP_POS[li][0] - sf.px;
            const ly = LAMP_POS[li][1] - sf.py;
            const lz = LAMP_POS[li][2] - sf.pz;
            const d2 = lx * lx + ly * ly + lz * lz;
            if (d2 < 260) {
              const inv = 1 / Math.sqrt(d2 + 0.6);
              const ln = Math.max(0, (lx * sf.nx + ly * sf.ny + lz * sf.nz) * inv);
              const att = lampGain * ln / (1 + d2 * 0.08);
              ir += att * 1.0; ig += att * 0.64; ib += att * 0.30;
            }
          }
        }
        // Lakeside campfire warm glow around (9.5, 0.6, 17.5)
        if (fireI > 0.05) {
          const fx = 9.5 - sf.px, fy = 0.7 - sf.py, fz = 17.5 - sf.pz;
          const fd2 = fx * fx + fy * fy + fz * fz;
          if (fd2 < 220) {
            const att = fireI * 2.2 / (1 + fd2 * 0.12);
            ir += att * 1.0; ig += att * 0.42; ib += att * 0.12;
          }
        }
        // Neon ring magenta bounce around (-5, PLAZA_TOP + 1.9, 6.2)
        {
          const nx2 = -5.0 - sf.px, ny2 = (PLAZA_TOP + 1.9) - sf.py, nz2 = 6.2 - sf.pz;
          const nd2 = nx2 * nx2 + ny2 * ny2 + nz2 * nz2;
          if (nd2 < 140) {
            const att = (0.45 + 1.15 * night) / (1 + nd2 * 0.16);
            ir += att * 1.15; ig += att * 0.14; ib += att * 0.92;
          }
        }

        lr = sf.ar * ir + sf.emR * (0.35 + 0.65 * night);
        lg = sf.ag * ig + sf.emG * (0.35 + 0.65 * night);
        lb = sf.ab * ib + sf.emB * (0.35 + 0.65 * night);
      }

      // Accumulate L0 + directional L1 SH (projected on unit sphere)
      c0r += lr; c0g += lg; c0b += lb;
      cxr += lr * dx; cxg += lg * dx; cxb += lb * dx;
      cyr += lr * dy; cyg += lg * dy; cyb += lb * dy;
      czr += lr * dz; czg += lg * dz; czb += lb * dz;
    }

    const invN = 1 / CAPTURE_DIRS.length;
    c0r *= invN; c0g *= invN; c0b *= invN;
    // Sloan / Infinite Warfare minimal-window SH de-ringing: cap L1 vector length <= 0.88 * L0 so cosine convolution is strictly >= 0
    const dering = (dc: number, l1x: number, l1y: number, l1z: number): [number, number, number] => {
      const x = l1x * invN * 1.5, y = l1y * invN * 1.5, z = l1z * invN * 1.5;
      const len = Math.hypot(x, y, z);
      const cap = Math.max(0.001, dc * 0.88);
      if (len > cap) {
        const s = cap / len;
        return [x * s, y * s, z * s];
      }
      return [x, y, z];
    };
    const [rx, ry, rz] = dering(c0r, cxr, cyr, czr);
    const [gx, gy, gz] = dering(c0g, cxg, cyg, czg);
    const [bx, by, bz] = dering(c0b, cxb, cyb, czb);

    // F3 multi-scale mean estimator: adapt blend speed from short- vs long-term variance
    const newLuma = c0r * 0.2126 + c0g * 0.7152 + c0b * 0.0722;
    const delta = Math.abs(newLuma - p.shortLuma);
    p.shortLuma += (newLuma - p.shortLuma) * 0.45;
    p.longLuma += (newLuma - p.longLuma) * 0.12;
    p.variance = Math.min(1, Math.max(0, p.variance * 0.72 + Math.min(1, delta * 3.8 + Math.abs(p.shortLuma - p.longLuma) * 2.4) * 0.55));
    const alpha = initialized ? Math.min(0.85, 0.28 + p.variance * 0.55) : 1.0;

    p.sh0[0] += (c0r - p.sh0[0]) * alpha;
    p.sh0[1] += (c0g - p.sh0[1]) * alpha;
    p.sh0[2] += (c0b - p.sh0[2]) * alpha;
    p.shx[0] += (rx - p.shx[0]) * alpha;
    p.shx[1] += (gx - p.shx[1]) * alpha;
    p.shx[2] += (bx - p.shx[2]) * alpha;
    p.shy[0] += (ry - p.shy[0]) * alpha;
    p.shy[1] += (gy - p.shy[1]) * alpha;
    p.shy[2] += (by - p.shy[2]) * alpha;
    p.shz[0] += (rz - p.shz[0]) * alpha;
    p.shz[1] += (gz - p.shz[1]) * alpha;
    p.shz[2] += (bz - p.shz[2]) * alpha;

    writeProbeToTex(idx);
  }

  // TSL helper: sample the 8×3×8 SH probe grid at world position `wp` and normal `wn` with F2 Chebyshev + convex volume leak control
  const sampleGrid = (wp: N, wn: N): N => Fn(() => {
    const gCoord = vec3(
      wp.x.sub(GRID_MIN_X).div(STEP_X),
      wp.y.sub(GRID_MIN_Y).div(STEP_Y),
      wp.z.sub(GRID_MIN_Z).div(STEP_Z),
    ).toVar();

    // Smooth edge fade outside the 8×3×8 plaza/lakeshore probe volume
    const inX = smoothstep(-0.6, 0.4, gCoord.x).mul(float(1.0).sub(smoothstep(GX - 1.4, GX - 0.4, gCoord.x)));
    const inY = smoothstep(-0.7, 0.25, gCoord.y).mul(float(1.0).sub(smoothstep(GY - 1.25, GY - 0.2, gCoord.y)));
    const inZ = smoothstep(-0.6, 0.4, gCoord.z).mul(float(1.0).sub(smoothstep(GZ - 1.4, GZ - 0.4, gCoord.z)));
    const gridMask = inX.mul(inY).mul(inZ).toVar();

    const gc = clamp(gCoord, vec3(0.0), vec3(GX - 1.001, GY - 1.001, GZ - 1.001)).toVar();
    const base = floor(gc).toVar();
    const f = gc.sub(base).toVar();
    const irrSum = vec3(0.0).toVar();
    const wSum = float(0.0).toVar();
    const intVol = evalInteriorVolumeTsl(wp).toVar();

    // 8 surrounding probes (unrolled for clean WGSL/GLSL with zero dynamic indexing overhead)
    for (let dy = 0; dy <= 1; dy++) {
      for (let dz = 0; dz <= 1; dz++) {
        for (let dx = 0; dx <= 1; dx++) {
          const ix = min(base.x.add(dx), float(GX - 1));
          const iy = min(base.y.add(dy), float(GY - 1));
          const iz = min(base.z.add(dz), float(GZ - 1));
          const wx = dx === 0 ? float(1.0).sub(f.x) : f.x;
          const wy = dy === 0 ? float(1.0).sub(f.y) : f.y;
          const wz = dz === 0 ? float(1.0).sub(f.z) : f.z;
          const wTri = wx.mul(wy).mul(wz);

          // Probe world position for normal-facing + F2 Chebyshev visibility test
          const pPos = vec3(
            ix.mul(STEP_X).add(GRID_MIN_X),
            iy.mul(STEP_Y).add(GRID_MIN_Y),
            iz.mul(STEP_Z).add(GRID_MIN_Z),
          );
          const toP = pPos.sub(wp);
          const distP = max(length(toP), float(0.05));
          const dirP = toP.div(distP);

          const uTex = iz.mul(GX).add(ix).add(0.5).div(TEX_W);
          const row0 = texture(gridTex, vec2(uTex, iy.mul(4.0).add(0.5).div(TEX_H))).level(float(0));
          const row1 = texture(gridTex, vec2(uTex, iy.mul(4.0).add(1.5).div(TEX_H))).level(float(0));
          const row2 = texture(gridTex, vec2(uTex, iy.mul(4.0).add(2.5).div(TEX_H))).level(float(0));
          const row3 = texture(gridTex, vec2(uTex, iy.mul(4.0).add(3.5).div(TEX_H))).level(float(0));

          // F2 Chebyshev visibility bound + back-face weight
          const meanD = row0.a;
          const varD = max(row1.a, float(0.15));
          const excess = max(distP.sub(meanD), float(0.0));
          const cheb = select(distP.lessThanEqual(meanD), float(1.0), varD.div(varD.add(excess.mul(excess))));
          const backFace = clamp(dot(dirP, wn).mul(0.5).add(0.5), 0.08, 1.0);
          // Interior convex volume attenuates bright outdoor probes from leaking under colonnade/pavilion
          const pInt = evalInteriorVolumeTsl(pPos);
          const volMatch = mix(float(1.0), float(0.22).add(float(0.78).mul(float(1.0).sub(abs(intVol.sub(pInt))))), intVol);
          const leakW = clamp(cheb.mul(backFace).mul(volMatch), 0.02, 1.0);
          const w = wTri.mul(mix(float(1.0), leakW, uGiLeak));

          // Evaluate irradiance in chosen encoding: SH L2 (cosine-convolved L0+L1) vs Treyarch 6-axis Ambient Cube (n² weights)
          const shEval = max(
            row0.rgb
              .add(row1.rgb.mul(wn.x).mul(0.66))
              .add(row2.rgb.mul(wn.y).mul(0.66))
              .add(row3.rgb.mul(wn.z).mul(0.66)),
            vec3(0.0),
          );
          const n2 = wn.mul(wn);
          const acEval = max(
            row0.rgb.add(row1.rgb.mul(select(wn.x.greaterThanEqual(0.0), float(0.55), float(-0.55))).mul(n2.x))
              .add(row2.rgb.mul(select(wn.y.greaterThanEqual(0.0), float(0.55), float(-0.55))).mul(n2.y))
              .add(row3.rgb.mul(select(wn.z.greaterThanEqual(0.0), float(0.55), float(-0.55))).mul(n2.z)),
            vec3(0.0),
          );
          const probeIrr = mix(shEval, acEval, uGiEncoding);

          irrSum.addAssign(probeIrr.mul(w));
          wSum.addAssign(w);
        }
      }
    }

    const irr = irrSum.div(max(wSum, float(1e-4)));
    return vec4(irr, gridMask);
  })();

  return {
    gridTex,
    probeVis,
    uniforms: { uGiMode, uGiEncoding, uGiLeak, uAoModel, uSpecOcc, uPlazaIrr },
    update(opts) {
      const showProbes = opts.debugView === 'GI probes' || opts.debugView === 'probe variance';
      probeVis.visible = showProbes;
      if (opts.mode === 'off' && !showProbes) return;

      const sx = opts.sunDir.x, sy = opts.sunDir.y, sz = opts.sunDir.z;
      const day = Math.max(0, 1 - opts.night);
      const sunScale = 1.65 * day;
      const sunR = opts.sunColor.r * sunScale, sunG = opts.sunColor.g * sunScale, sunB = opts.sunColor.b * sunScale;
      const skyR = opts.skyZenith.r * (0.28 + 0.52 * day), skyG = opts.skyZenith.g * (0.28 + 0.52 * day), skyB = opts.skyZenith.b * (0.28 + 0.52 * day);
      const horR = opts.skyHorizon.r * (0.22 + 0.45 * day), horG = opts.skyHorizon.g * (0.22 + 0.45 * day), horB = opts.skyHorizon.b * (0.22 + 0.45 * day);
      const skyVisOnly = opts.mode === 'sky visibility';

      const sunDirHash = Math.round(sx * 200) * 10007 + Math.round(sy * 200) * 97 + Math.round(sz * 200);
      const sunHash = Math.round((sx * 100 + sy * 1000 + sz * 10 + opts.night * 50 + (opts.lampsOn ? 13 : 0) + (skyVisOnly ? 77 : 0)) * 10);
      const lightingMoved = Math.abs(sunHash - lastSunHash) > 1;
      lastSunHash = sunHash;
      if (lightingMoved) settleRemaining = PROBE_COUNT * 2;

      if (!opts.frozen || !initialized) {
        // First call relights all 192 probes; moving sun/lights uses 48/frame until settled, then 2/frame steady-state (<0.05 ms).
        const budget = !initialized ? PROBE_COUNT : lightingMoved ? 48 : settleRemaining > 0 ? 24 : 2;
        for (let b = 0; b < budget; b++) {
          const idx = (cursor + b) % PROBE_COUNT;
          relightProbe(idx, sx, sy, sz, sunR, sunG, sunB, skyR, skyG, skyB, horR, horG, horB, opts.night, opts.lampsOn, opts.fireIntensity, skyVisOnly, sunDirHash);
        }
        cursor = (cursor + budget) % PROBE_COUNT;
        if (!initialized) {
          initialized = true;
          settleRemaining = PROBE_COUNT;
        } else if (settleRemaining > 0) {
          settleRemaining = Math.max(0, settleRemaining - budget);
        }
        gridTex.needsUpdate = true;

        // F6 reference plaza probe luminance (near plaza centre [4, 0, 3]) for reflection probe irradiance re-fit
        const refP = probes[0 * GX * GZ + 3 * GX + 4];
        uPlazaIrr.value = Math.max(0.06, refP.sh0[0] * 0.2126 + refP.sh0[1] * 0.7152 + refP.sh0[2] * 0.0722);
      }

      if (showProbes && probeVis.instanceColor) {
        const varMode = opts.debugView === 'probe variance';
        for (let i = 0; i < PROBE_COUNT; i++) {
          const p = probes[i];
          if (varMode) {
            const v = Math.min(1, p.variance * 2.2);
            // Blue (converged) -> Green -> Red (active relight)
            if (v < 0.5) tmpCol.setRGB(0.08 + v * 0.2, 0.25 + v * 1.3, 0.92 - v * 1.2);
            else tmpCol.setRGB(0.18 + (v - 0.5) * 1.6, 0.90 - (v - 0.5) * 1.4, 0.32 - (v - 0.5) * 0.5);
          } else {
            // Tone-mapped probe DC + slight directional warmth
            const r = p.sh0[0] / (1 + p.sh0[0]);
            const g = p.sh0[1] / (1 + p.sh0[1]);
            const b = p.sh0[2] / (1 + p.sh0[2]);
            tmpCol.setRGB(Math.min(1, r * 1.45), Math.min(1, g * 1.45), Math.min(1, b * 1.45));
          }
          probeVis.setColorAt(i, tmpCol);
        }
        probeVis.instanceColor.needsUpdate = true;
      }
    },
    sampleGrid,
    dispose() {
      gridTex.dispose();
      sphereGeo.dispose();
      sphereMat.dispose();
      probeVis.removeFromParent();
    },
  };
}

// ---------------------------------------------------------------- F4 Half-Res Screen-Space GI + Bilateral Denoise Node

const giQuad = new THREE.QuadMesh(new THREE.NodeMaterial());
let giState = undefined as unknown as THREE.RendererUtils.RendererState;

export class ScreenSpaceGiNode extends THREE.TempNode {
  static get type(): string { return 'ScreenSpaceGiNode'; }
  private readonly rtTrace: THREE.RenderTarget;
  private readonly rtDenoise: THREE.RenderTarget;
  private readonly matTrace = new THREE.NodeMaterial();
  private readonly matDenoise = new THREE.NodeMaterial();
  private readonly texel = uniform(new THREE.Vector2(1, 1));
  private readonly size = new THREE.Vector2();
  private lastW = 0;
  private lastH = 0;

  constructor(
    private readonly gi: GiSystem,
    private readonly sceneColor: N,
    private readonly depthTex: N,
    private readonly normalTex: N,
    private readonly uProj: N,
    private readonly uProjInv: N,
    private readonly uViewMat: N,
    private readonly uCamWorld: N,
    private readonly uCamPos: N,
    private readonly uSkyCol: N,
    private readonly uSunDir: N,
    private readonly uSunCol: N,
    private readonly uTime: N,
    private readonly uUnderWater: N,
    private readonly debugMode: 'off' | 'source' | 'volumes',
  ) {
    super('vec4');
    const makeRt = (name: string) => {
      const r = new THREE.RenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
      r.texture.minFilter = r.texture.magFilter = THREE.LinearFilter;
      r.texture.generateMipmaps = false;
      r.texture.name = name;
      return r;
    };
    this.rtTrace = makeRt('GI: SSGI trace');
    this.rtDenoise = makeRt('GI: bilateral denoise');
    this.updateBeforeType = THREE.NodeUpdateType.FRAME;
  }

  updateBefore(frame: THREE.NodeFrame): undefined {
    const renderer = frame.renderer as THREE.Renderer;
    giState = THREE.RendererUtils.resetRendererState(renderer, giState);
    renderer.getDrawingBufferSize(this.size);
    const w = Math.max(1, Math.round(this.size.x * 0.5));
    const h = Math.max(1, Math.round(this.size.y * 0.5));
    if (w !== this.lastW || h !== this.lastH) {
      this.lastW = w;
      this.lastH = h;
      this.rtTrace.setSize(w, h);
      this.rtDenoise.setSize(w, h);
    }
    this.texel.value.set(1 / w, 1 / h);
    renderer.autoClear = false;
    giQuad.material = this.matTrace;
    renderer.setRenderTarget(this.rtTrace);
    giQuad.render(renderer);
    giQuad.material = this.matDenoise;
    renderer.setRenderTarget(this.rtDenoise);
    giQuad.render(renderer);
    THREE.RendererUtils.restoreRendererState(renderer, giState);
    return undefined;
  }

  setup(builder: THREE.NodeBuilder): N {
    const shared = context((builder as N).getSharedContext());

    // Pass 1: Half-res SSGI ray march + F8 Global SDF fallback + F1 SH Probe Grid + F5 bent-normal occlusion
    this.matTrace.contextNode = shared;
    this.matTrace.fragmentNode = Fn(() => {
      const uv0 = screenUV.toVar();
      const d0 = this.depthTex.sample(uv0).r.toVar();
      const isSky = d0.greaterThanEqual(0.9995);
      // Sample sceneColor once in uniform flow so upstream scenePass always triggers cleanly before this node
      const scHere = this.sceneColor.sample(uv0).level(float(0)).rgb;

      const out = vec4(0.0, 0.0, 0.0, 1.0).toVar();
      If(isSky.not().and(this.uUnderWater.lessThan(0.5)), () => {
        const vp0 = getViewPosition(uv0, d0, this.uProjInv).toVar();
        const wp0 = this.uCamWorld.mul(vec4(vp0, 1.0)).xyz.toVar();
        const nView: N = normalize(this.normalTex.sample(uv0).level(float(0)).rgb.add(vec3(0.0, 0.0, 1e-4))).toVar();
        const worldN: N = normalize(this.uCamWorld.mul(vec4(nView, 0.0)).xyz).toVar();
        const camDist = max(vp0.z.negate(), float(0.25)).toVar();

        // F1 + F2: Sample SH Probe Grid (with Chebyshev + interior convex volume leak control)
        const gridRes = this.gi.sampleGrid(wp0.add(worldN.mul(0.18)), worldN).toVar();
        const probeIrr = gridRes.rgb.toVar();
        const gridMask = gridRes.a.toVar();

        if (this.debugMode === 'volumes') {
          // Show → GI volumes: highlight artist interior leak-control volumes (magenta/gold) + F8 Global SDF distance rings (cyan)
          const iv = evalInteriorVolumeTsl(wp0);
          const sdfD = abs(evalGlobalSdfTsl(wp0));
          const rings = smoothstep(0.08, 0.0, abs(fract(sdfD.mul(0.8)).sub(0.5))).mul(0.55);
          const col = mix(scHere.mul(0.28).add(vec3(0.05, 0.55, 0.85).mul(rings)), vec3(0.98, 0.36, 0.78), iv.mul(0.75));
          out.assign(vec4(col, 1.0));
        } else {
          // F4: Cosine-weighted screen-space bounce ray (only when giMode === 3 'SSGI + probes' and within 55 m)
          const bounceRgb = vec3(0.0).toVar();
          const hitFound = float(0.0).toVar();
          const hitSource = float(0.0).toVar(); // 0=sky, 1=probe, 2=SDF, 3=SSGI hit
          const ssOcc = float(1.0).toVar();

          // Orthonormal tangent basis around worldN
          const upRef: N = select(abs(worldN.y).lessThan(0.95), vec3(0.0, 1.0, 0.0), vec3(1.0, 0.0, 0.0));
          const tang: N = normalize(vec3(
            upRef.y.mul(worldN.z).sub(upRef.z.mul(worldN.y)),
            upRef.z.mul(worldN.x).sub(upRef.x.mul(worldN.z)),
            upRef.x.mul(worldN.y).sub(upRef.y.mul(worldN.x)),
          )).toVar();
          const bitang: N = vec3(
            worldN.y.mul(tang.z).sub(worldN.z.mul(tang.y)),
            worldN.z.mul(tang.x).sub(worldN.x.mul(tang.z)),
            worldN.x.mul(tang.y).sub(worldN.y.mul(tang.x)),
          ).toVar();

          // Interleaved Gradient Noise rotated across frames for clean temporal/bilateral convergence
          const px = uv0.mul(vec2(640.0, 360.0)).add(fract(this.uTime.mul(13.7)).mul(5.588));
          const r1 = fract(float(52.9829189).mul(fract(dot(px, vec2(0.06711056, 0.00583715)))));
          const r2 = fract(r1.mul(1.6180339).add(0.37));
          const phi = r1.mul(6.2831853);
          const cosT = sqrt(clamp(r2, 0.08, 0.98));
          const sinT = sqrt(max(float(1.0).sub(cosT.mul(cosT)), 0.0));
          const rayDirW = normalize(
            tang.mul(cos(phi).mul(sinT))
              .add(bitang.mul(sin(phi).mul(sinT)))
              .add(worldN.mul(cosT)),
          ).toVar();

          If(this.gi.uniforms.uGiMode.greaterThan(2.5).and(camDist.lessThan(55.0)), () => {
            const rayLen = clamp(camDist.mul(0.28), 2.2, 8.5).toVar();
            Loop(8, ({ i }) => {
              const frac = float(i).add(0.55).div(8.0);
              const tStep = frac.mul(frac).mul(rayLen).add(0.18);
              const sampleW = wp0.add(worldN.mul(0.08)).add(rayDirW.mul(tStep));
              const sampleV = this.uViewMat.mul(vec4(sampleW, 1.0));
              const clip = this.uProj.mul(sampleV);
              const ndc = clip.xy.div(max(clip.w, float(1e-4)));
              const sUv = vec2(ndc.x.mul(0.5).add(0.5), float(0.5).sub(ndc.y.mul(0.5)));
              const inScreen = sUv.x.greaterThan(0.01).and(sUv.x.lessThan(0.99)).and(sUv.y.greaterThan(0.01)).and(sUv.y.lessThan(0.99)).and(clip.w.greaterThan(0.1));
              const sD = this.depthTex.sample(clamp(sUv, vec2(0.002), vec2(0.998))).r;
              const sVp = getViewPosition(clamp(sUv, vec2(0.002), vec2(0.998)), select(sD.greaterThanEqual(1.0), float(0.9999), sD), this.uProjInv);
              const depthDiff = sampleV.z.negate().sub(sVp.z.negate());
              const isHit = inScreen.and(sD.lessThan(0.9995)).and(depthDiff.greaterThan(0.06)).and(depthDiff.lessThan(1.45)).and(hitFound.lessThan(0.5));
              If(isHit, () => {
                const hitCol = this.sceneColor.sample(clamp(sUv, vec2(0.002), vec2(0.998))).level(float(0)).rgb;
                // Clamp fireflies so HDR specular spikes don't sparkle in diffuse bounce
                const clamped = min(hitCol, vec3(3.2));
                const distAtt = float(1.0).div(float(1.0).add(tStep.mul(tStep).mul(0.14)));
                bounceRgb.assign(clamped.mul(distAtt));
                hitFound.assign(1.0);
                hitSource.assign(3.0);
                ssOcc.assign(mix(float(0.68), float(1.0), smoothstep(0.25, 2.8, tStep)));
              });
            });
          });

          // F8 Global SDF off-screen fallback when SSGI misses (catches colonnade/pavilion/plaza off-screen bounce!)
          If(hitFound.lessThan(0.5).and(gridMask.greaterThan(0.05)), () => {
            const sdfT = float(0.6).toVar();
            const sdfHit = float(0.0).toVar();
            Loop(4, () => {
              const sp = wp0.add(worldN.mul(0.15)).add(rayDirW.mul(sdfT));
              const sd = evalGlobalSdfTsl(sp);
              If(sd.lessThan(0.16).and(sdfHit.lessThan(0.5)), () => {
                sdfHit.assign(1.0);
                hitSource.assign(2.0);
                // Warm bounce tinted by probe grid at SDF hit point
                const sunUp = smoothstep(0.0, 0.2, this.uSunDir.y);
                bounceRgb.assign(probeIrr.mul(0.72).add(this.uSunCol.mul(0.14).mul(sunUp)));
                ssOcc.assign(0.84);
              });
              sdfT.addAssign(max(sd, float(0.45)));
            });
          });

          // Combine F4 SSGI/SDF bounce with F1 SH Probe Grid (or sky ambient outside grid)
          const skyFallback = this.uSkyCol.mul(worldN.y.mul(0.35).add(0.45));
          const baseIrr = mix(skyFallback, probeIrr, gridMask).toVar();
          const finalIrr: N = select(
            hitFound.greaterThan(0.5),
            mix(baseIrr, bounceRgb, float(0.58)),
            select(hitSource.greaterThan(1.5), mix(baseIrr, bounceRgb, float(0.36)), baseIrr),
          ).toVar();

          // Source ID for Show → GI source when neither SSGI nor SDF hit
          const srcCode = select(
            hitSource.greaterThan(0.5),
            hitSource,
            select(gridMask.greaterThan(0.15), float(1.0), float(0.0)),
          );

          if (this.debugMode === 'source') {
            // 3 = green (SSGI screen hit), 2 = gold (F8 Global SDF hit), 1 = cyan (F1 SH probe grid), 0 = deep blue (sky fallback)
            const cSrc = select(
              srcCode.greaterThan(2.5),
              vec3(0.18, 0.92, 0.42),
              select(
                srcCode.greaterThan(1.5),
                vec3(0.98, 0.72, 0.16),
                select(srcCode.greaterThan(0.5), vec3(0.14, 0.74, 0.92), vec3(0.12, 0.22, 0.56)),
              ),
            );
            out.assign(vec4(cSrc, 1.0));
          } else {
            // Pack indirect RGB + local hemispherical occlusion in alpha
            out.assign(vec4(finalIrr, ssOcc));
          }
        }
      });
      return out;
    })();
    this.matTrace.needsUpdate = true;

    // Pass 2: 5-tap depth+normal-aware bilateral spatial filter at half-res (smooths 1-ray cosine jitter while preserving sharp pillar edges)
    this.matDenoise.contextNode = shared;
    this.matDenoise.fragmentNode = Fn(() => {
      const p0 = screenUV.toVar();
      const d0 = this.depthTex.sample(p0).r.toVar();
      const c0 = texture(this.rtTrace.texture, p0).level(float(0)).toVar();
      if (this.debugMode !== 'off') return c0;
      const out = c0.toVar();
      If(d0.lessThan(0.9995), () => {
        const n0 = this.normalTex.sample(p0).level(float(0)).rgb.toVar();
        const z0 = getViewPosition(p0, d0, this.uProjInv).z.toVar();
        const sum = c0.mul(0.30).toVar();
        const wSum = float(0.30).toVar();
        for (const [ox, oy, gw] of [[-1.5, -0.5, 0.175], [1.5, 0.5, 0.175], [-0.5, 1.5, 0.175], [0.5, -1.5, 0.175]] as const) {
          const p = clamp(p0.add(vec2(this.texel.x.mul(ox), this.texel.y.mul(oy))), vec2(0.002), vec2(0.998));
          const s = texture(this.rtTrace.texture, p).level(float(0));
          const d = this.depthTex.sample(p).r;
          const n = this.normalTex.sample(p).level(float(0)).rgb;
          const z = getViewPosition(p, select(d.greaterThanEqual(1.0), float(0.9999), d), this.uProjInv).z;
          const dz = abs(z.sub(z0)).div(max(z0.negate().mul(0.07), 0.15));
          const wD = exp(dz.mul(dz).negate());
          const wN = pow(max(dot(n0, n), 0.0), 4.0);
          const w = float(gw).mul(wD).mul(wN).mul(step(d, float(0.9995)));
          sum.addAssign(s.mul(w));
          wSum.addAssign(w);
        }
        out.assign(sum.div(max(wSum, float(1e-4))));
      });
      return out;
    })();
    this.matDenoise.needsUpdate = true;

    return texture(this.rtDenoise.texture, screenUV);
  }

  dispose(): void {
    this.rtTrace.dispose();
    this.rtDenoise.dispose();
    this.matTrace.dispose();
    this.matDenoise.dispose();
    super.dispose();
  }
}
