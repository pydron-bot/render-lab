/**
 * Multi-resolution lake water (Nature plan A2, after Crest SIGGRAPH 2017 & 2019 and Doom Eternal):
 *
 *  - **4 wave cascades** (256² RGBA16F, extents 16 / 32 / 64 / 128 m), camera-focused over the lake and snapped to
 *    whole texels. 28 fetch-limited Gerstner waves sorted by wavelength (7 per cascade, shallow-water dispersion,
 *    crest-pinching horizontal sign, damped to zero at the sandy shore), combined coarse-to-fine in 4 tiny passes
 *    with a wavelength-normalised scatter mask in alpha (`|D_xz| / λ`).
 *  - **CDClipmap geometry** (1 draw call, ~26k tris): 4 concentric LOD rings snapped to the coarsest grid so
 *    vertices never swim, geomorphing smoothly in each ring's outer 25% band across both vertex spacing and
 *    cascade displacement textures.
 *  - **Baked lake-depth texture** (256² RGBA8 from `heightAt` once at startup): drives Beer-Lambert absorption,
 *    shore refraction fade, wave damping, sandy shallows and animated shore foam.
 *  - **Geometric refracted caustics** (Doom Eternal): a 96×96 mesh displaced along `refract(-sunDir, N)` by water
 *    depth, drawn additively (`oldArea / newArea`) into a 512² HalfFloat texture and projected onto the lake bed
 *    via `shaderfx`.
 *  - **Shading:** central-difference wave normals + Jacobian determinant crest foam, cascade-scaled dual-layer
 *    detail normals, zero-copy premultiplied-alpha Beer-Lambert water absorption, sun-facing subsurface scatter glow,
 *    planar reflection (`reflector` at half res with `holdShadows` & mirror-target pruning), Schlick Fresnel, GGX
 *    sun specular, and **Show → water cascades** debug view.
 *
 * Also exports `evalWaterHeight()` using the exact same 28-wave Gerstner table for A3 boat buoyancy.
 */
import * as THREE from 'three/webgpu';
import {
  abs, attribute, cameraPosition, clamp, cos, cross, dFdx, dFdy, dot, exp, float, floor, Fn, fract, frontFacing, If,
  length, max, min, mix, normalize, positionGeometry, positionLocal, positionWorld, pow, reflector, round, screenUV,
  select, sin, smoothstep, texture, uniform, uv, varyingProperty, vec2, vec3, vec4,
} from 'three/tsl';
import { fx, fxNoise } from './shaderfx';
import { tileFbm } from './tex';
import { rainRippleSlope } from './ripples';
import type { WakeField } from './boat';
import { heightAt, holdShadows, LAKE, NO_DEPTH, WATER_Y } from './world';

/** TSL node graphs here mix many node types; typed loosely, checked by building them (both backends). */
type N = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const CASCADES = 4;
const SIM_RES = 256;
/** World-space extents (m) of cascades 0..3 (generous footprints so circular band fades never clip inside the lake). */
const EXTENTS = [24, 48, 96, 220] as const;
/** Lake-depth domain covering the entire basin & beach (m), centred at (LAKE.x, LAKE.z). */
const LAKE_SPAN = 180;
const DEPTH_RES = 256;
const CAUSTICS_RES = 512;

interface WaveDef {
  dx: number; dz: number;
  amp: number;
  k: number;     // 2π / λ
  omega: number; // shallow-water dispersion √(g k tanh(k h))
  q: number;     // steepness multiplier (crest pinching)
  phase: number;
  lambda: number;
}

/** Deterministic pseudo-random in [0, 1) for wave spectrum generation. */
function prng(i: number): number {
  const s = Math.sin(i * 127.1 + 311.7) * 43758.5453123;
  return s - Math.floor(s);
}

/**
 * Generate 7 fetch-limited Gerstner waves per cascade (28 total), sorted by wavelength so each wave spans at least
 * ~10–25 texels in its cascade. Total Σ(Q·k·A) stays safely below 0.72 so crests pinch without folding over.
 */
function buildWaveTable(): WaveDef[][] {
  // Band wavelength ranges (m) and per-wave amplitude budgets tuned for realistic wind chop on a sheltered lake
  // (max crest-to-trough ~0.22–0.32 m at wind = 1, crisp capillary slopes without ocean-storm swells).
  const bands: [number, number, number, number][] = [
    [0.65, 1.45, 0.0040, 0.48], // cascade 0 (24 m, 9.4 cm texels)
    [1.50, 3.20, 0.0082, 0.45], // cascade 1 (48 m, 18.8 cm texels)
    [3.30, 6.60, 0.0145, 0.40], // cascade 2 (96 m, 37.5 cm texels)
    [6.80, 14.0, 0.0210, 0.34], // cascade 3 (220 m, 86 cm texels)
  ];
  const windAngle = 0.55; // prevailing breeze across the lake
  const avgDepth = 3.0;
  const g = 9.81;
  const out: WaveDef[][] = [];
  let idx = 1;
  for (let c = 0; c < CASCADES; c++) {
    const [minL, maxL, baseAmp, q] = bands[c];
    const list: WaveDef[] = [];
    for (let j = 0; j < 7; j++) {
      const f = (j + 0.5) / 7;
      const lambda = minL + (maxL - minL) * Math.pow(f, 1.15);
      const spread = (prng(idx * 3 + 1) - 0.5) * 1.35;
      const ang = windAngle + spread;
      const k = (Math.PI * 2) / lambda;
      const omega = Math.sqrt(g * k * Math.tanh(k * avgDepth));
      // Phillips-like amplitude weighting: aligned with wind & longer within band = slightly taller.
      const align = 0.55 + 0.45 * Math.pow(Math.max(0, Math.cos(spread)), 1.5);
      const amp = baseAmp * (0.65 + 0.7 * f) * align * (0.85 + 0.3 * prng(idx * 3 + 2));
      const phase = prng(idx * 3 + 3) * Math.PI * 2;
      list.push({ dx: Math.cos(ang), dz: Math.sin(ang), amp, k, omega, q, phase, lambda });
      idx++;
    }
    out.push(list);
  }
  return out;
}

const WAVES = buildWaveTable();

/**
 * Exact CPU evaluation of the 28-wave Gerstner height at world (x, z), for A3 boat buoyancy (with 2-step fixed-point
 * horizontal inversion so height is queried at the displaced point).
 */
export function evalWaterHeight(x: number, z: number, time: number, wind: number): number {
  const wScale = 0.25 + 0.75 * Math.max(0, wind);
  const groundH = heightAt(x, z);
  const depth = Math.max(0, WATER_Y - groundH);
  const dt = Math.max(0, Math.min(1, depth / 1.2));
  const damp = dt * dt * (3 - 2 * dt);
  if (damp <= 1e-3) return WATER_Y;
  let qx = x, qz = z;
  let dy = 0;
  for (let iter = 0; iter < 2; iter++) {
    let dx = 0, dz = 0;
    dy = 0;
    for (let c = 0; c < CASCADES; c++) {
      const band = WAVES[c];
      for (let j = 0; j < band.length; j++) {
        const w = band[j];
        const a = w.amp * wScale * damp;
        const th = (w.dx * qx + w.dz * qz) * w.k - w.omega * time + w.phase;
        const s = Math.sin(th), co = Math.cos(th);
        dx -= w.dx * w.q * a * s;
        dz -= w.dz * w.q * a * s;
        dy += a * co;
      }
    }
    qx = x - dx;
    qz = z - dz;
  }
  return WATER_Y + dy;
}

/** Bake a 256² RGBA8 lake-depth & shoreline texture once on CPU from `heightAt` (universally filterable). */
function bakeLakeDepth(): THREE.DataTexture {
  const data = new Uint8Array(DEPTH_RES * DEPTH_RES * 4);
  const half = LAKE_SPAN * 0.5;
  for (let iy = 0; iy < DEPTH_RES; iy++) {
    const v = (iy + 0.5) / DEPTH_RES;
    const wz = LAKE.z - half + v * LAKE_SPAN;
    for (let ix = 0; ix < DEPTH_RES; ix++) {
      const u = (ix + 0.5) / DEPTH_RES;
      const wx = LAKE.x - half + u * LAKE_SPAN;
      const h = heightAt(wx, wz);
      let depth = Math.max(0, WATER_Y - h);
      // Wrap shallow depth & shoreline foam cleanly around the B8 lakeside granite outcrop at (15, 22).
      const rockR = Math.hypot((wx - 15.0) / 3.05, (wz - 22.0) / 2.60);
      if (rockR < 1.55) {
        const t = Math.max(0, Math.min(1, (rockR - 0.94) / 0.61));
        depth *= t * t * (3 - 2 * t);
      }
      const r = Math.min(255, Math.max(0, Math.round((depth / 5.0) * 255)));
      const g = Math.min(255, Math.max(0, Math.round(((WATER_Y - h + 1.0) / 2.0) * 255)));
      // Sandy shallow mask (strongest near beach, fading out in deep mud).
      const sand = depth > 0 ? Math.max(0, Math.min(1, 1 - depth / 2.4)) : 1;
      const b = Math.round(sand * 255);
      const idx = (iy * DEPTH_RES + ix) * 4;
      data[idx] = r;
      data[idx + 1] = g;
      data[idx + 2] = b;
      data[idx + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, DEPTH_RES, DEPTH_RES, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.minFilter = tex.magFilter = THREE.LinearFilter;
  tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  tex.name = 'lake depth (baked)';
  return tex;
}

/**
 * Bake a 256² tileable cellular seafoam & bubble texture once on CPU (~8 ms):
 *  - `.r`: coarse organic Voronoi filament lace (`F2 - F1` cell webs with domain warp),
 *  - `.g`: fine dense micro-bubble froth (`26×26` cellular bubbles + stipple),
 *  - `.b`: smooth low-frequency tileable fBm breakup cloud for undulating swash lobes.
 */
function bakeFoamTex(): THREE.DataTexture {
  const S = 256;
  const data = new Uint8Array(S * S * 4);

  // Tileable 2D Worley helper returning [F1, F2 - F1] over an N×N wrapped cell grid.
  const worley = (u: number, v: number, n: number, seed: number): [number, number] => {
    const gx = u * n, gy = v * n;
    const ix = Math.floor(gx), iy = Math.floor(gy);
    let f1 = 1e9, f2 = 1e9;
    for (let dy = -1; dy <= 1; dy++) {
      const cy = ((iy + dy) % n + n) % n;
      for (let dx = -1; dx <= 1; dx++) {
        const cx = ((ix + dx) % n + n) % n;
        const h = cx * 127.1 + cy * 311.7 + seed * 74.7;
        const ox = prng(h) * 0.82 + 0.09;
        const oy = prng(h + 19.3) * 0.82 + 0.09;
        const rx = (ix + dx + ox) - gx;
        const ry = (iy + dy + oy) - gy;
        const d2 = rx * rx + ry * ry;
        if (d2 < f1) { f2 = f1; f1 = d2; }
        else if (d2 < f2) { f2 = d2; }
      }
    }
    const d1 = Math.sqrt(f1), d2 = Math.sqrt(f2);
    return [d1, d2 - d1];
  };

  const TWO_PI = Math.PI * 2;
  for (let iy = 0; iy < S; iy++) {
    const v0 = (iy + 0.5) / S;
    for (let ix = 0; ix < S; ix++) {
      const u0 = (ix + 0.5) / S;
      // Gentle periodic domain warp so Voronoi filaments curve organically like stretched water lace.
      const wu = u0 + (Math.sin(v0 * TWO_PI * 2 + 0.4) * 0.022 + Math.cos((u0 + v0) * TWO_PI * 3) * 0.014);
      const wv = v0 + (Math.cos(u0 * TWO_PI * 2 - 0.7) * 0.022 + Math.sin((u0 - v0) * TWO_PI * 3) * 0.014);
      const u = ((wu % 1) + 1) % 1;
      const v = ((wv % 1) + 1) % 1;

      // Coarse + medium cellular lace filaments (bright thin ridges around open dark water pockets).
      const [, e1] = worley(u, v, 9, 1);
      const [, e2] = worley(u, v, 17, 7);
      const web1 = Math.pow(Math.max(0, 1 - e1 / 0.19), 1.65);
      const web2 = Math.pow(Math.max(0, 1 - e2 / 0.21), 1.55);
      const lace = Math.min(1, Math.max(web1, web2 * 0.68) + web1 * web2 * 0.35);

      // Fine bubbly froth (dense micro-bubbles + crisp lace edges).
      const [m1, me] = worley(u, v, 28, 19);
      const microWeb = Math.pow(Math.max(0, 1 - me / 0.24), 1.35);
      const microBub = Math.pow(Math.max(0, 1 - m1 / 0.32), 2.2) * 0.55;
      const micro = Math.min(1, microWeb * 0.85 + microBub);

      // Smooth low-frequency organic breakup cloud for natural swash tongues.
      const cloud = tileFbm(u0, v0, 5, 4, 71);

      const idx = (iy * S + ix) * 4;
      data[idx] = Math.round(lace * 255);
      data[idx + 1] = Math.round(micro * 255);
      data[idx + 2] = Math.round(cloud * 255);
      data[idx + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, S, S, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = 8;
  tex.needsUpdate = true;
  tex.name = 'water: cellular seafoam';
  return tex;
}

/**
 * Unified CDClipmap geometry: 5 concentric power-of-two LOD rings merged into ONE BufferGeometry (1 draw call, ~32k
 * tris). Each ring's inner cut is an exact integer multiple of its cell spacing, and each vertex stores `aRing` (0..4)
 * so the vertex shader geomorphs its outer 25% band smoothly to the next coarser ring's 2× grid — zero T-junctions,
 * zero seams, zero pops.
 */
function buildClipmapGeometry(): THREE.BufferGeometry {
  const N = 64; // cells across each ring (must be divisible by 4)
  const positions: number[] = [];
  const rings: number[] = [];
  const indices: number[] = [];
  let vertOffset = 0;

  // Power-of-two ring half-extents: rings 0..3 match cascades 0..3 (8, 16, 32, 64 m); ring 4 extends to 128 m
  // (256×256 m total) so the entire lake stays covered from any camera-clamped centre without exposing edges.
  const halfExtents = [8, 16, 32, 64, 128];
  const innerCut = [0, 8, 16, 32, 64];

  for (let r = 0; r < halfExtents.length; r++) {
    const H = halfExtents[r];
    const cut = innerCut[r];
    const step = (H * 2) / N;
    const grid = new Int32Array((N + 1) * (N + 1)).fill(-1);

    const vertAt = (ix: number, iz: number): number => {
      const k = iz * (N + 1) + ix;
      if (grid[k] >= 0) return grid[k];
      const x = -H + ix * step;
      const z = -H + iz * step;
      positions.push(x, 0, z);
      rings.push(r);
      grid[k] = vertOffset++;
      return grid[k];
    };

    for (let iz = 0; iz < N; iz++) {
      const cz = -H + (iz + 0.5) * step;
      for (let ix = 0; ix < N; ix++) {
        const cx = -H + (ix + 0.5) * step;
        // Skip interior cells covered by the finer ring inside this one.
        if (cut > 0 && Math.abs(cx) < cut && Math.abs(cz) < cut) continue;
        const a = vertAt(ix, iz);
        const b = vertAt(ix + 1, iz);
        const c = vertAt(ix, iz + 1);
        const d = vertAt(ix + 1, iz + 1);
        indices.push(a, c, b, b, c, d);
      }
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('aRing', new THREE.Float32BufferAttribute(rings, 1));
  geo.setIndex(indices);
  // Generous static bounding sphere so the single mesh is never falsely frustum-culled as it moves with the camera.
  geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0, 0), 200);
  return geo;
}

export interface CrestWater {
  mesh: THREE.Mesh;
  material: THREE.NodeMaterial;
  /** Baked 256² lake-depth texture. */
  depthTexture: THREE.DataTexture;
  /** Geometric refracted caustics texture (512² HalfFloat). */
  causticsTexture: THREE.Texture;
  /** Toggle caustics projection and simulation. */
  setCaustics(on: boolean): void;
  /** Toggle Show → water cascades debug overlay. */
  setDebugCascades(on: boolean): void;
  /** Project animated caustics onto a terrain / lakebed node material via `shaderfx`. */
  addCausticsTo(material: THREE.NodeMaterial): void;
  /** Step the 4 wave cascades and optional geometric caustics (call once per frame in `pre`). */
  update(renderer: THREE.WebGPURenderer, camera: THREE.Camera, time: number, wind: number, rain: number, sunDir: THREE.Vector3, sunColor: THREE.Color, night: number): void;
  /** Register an optional low-LOD swap callback run strictly during the planar mirror draw. */
  setMirrorLowLod(fn: (() => () => void) | null): void;
  /** Free unused reflector mirror targets. */
  pruneMirrors(): void;
  dispose(): void;
}

export function buildCrestWater(
  scene: THREE.Scene,
  waterNormalsTex: THREE.Texture,
  notInMirror: THREE.Object3D[],
  wake?: WakeField,
  inMirrorOnly: THREE.Object3D[] = [],
): CrestWater {
  const depthTex = bakeLakeDepth();
  const depthNode = texture(depthTex);
  const foamTex = bakeFoamTex();
  const foamTexNode = texture(foamTex);

  // World (x, z) → lake-depth UV in [0, 1]².
  const lakeUv = (wx: N, wz: N) => vec2(
    wx.sub(LAKE.x - LAKE_SPAN * 0.5).div(LAKE_SPAN),
    wz.sub(LAKE.z - LAKE_SPAN * 0.5).div(LAKE_SPAN),
  );
  const sampleLakeDepth = (wx: N, wz: N) => {
    const p = lakeUv(wx, wz).toVar();
    const inside = p.x.greaterThanEqual(0).and(p.y.greaterThanEqual(0)).and(p.x.lessThanEqual(1)).and(p.y.lessThanEqual(1));
    return select(inside, depthNode.sample(clamp(p, 0, 1)).level(float(0)).r.mul(5.0), float(0));
  };

  // ---- 4 combined displacement cascades (256² RGBA16F): xyz = displacement (m), w = scatter mask (|D_xz| / λ)
  const cascadeRTs: THREE.RenderTarget[] = [];
  const cascadeTexNodes: N[] = [];
  const uCenters = [
    uniform(new THREE.Vector2(LAKE.x, LAKE.z)),
    uniform(new THREE.Vector2(LAKE.x, LAKE.z)),
    uniform(new THREE.Vector2(LAKE.x, LAKE.z)),
    uniform(new THREE.Vector2(LAKE.x, LAKE.z)),
  ];
  const uTime = uniform(0);
  const uWind = uniform(1);
  const uRain = uniform(0.35);
  const uSunDir = uniform(new THREE.Vector3(0.5, 0.5, 0.5));
  const uSunCol = uniform(new THREE.Color(1, 0.9, 0.8));
  const uSkyCol = uniform(new THREE.Color(0.45, 0.6, 0.85));
  const uNight = uniform(0);
  const uDebugCascades = uniform(0);
  const uCausticsOn = uniform(1);
  const uCausticsCenter = uniform(new THREE.Vector2(LAKE.x, LAKE.z));
  const uCausticsIntensity = uniform(1);
  const uMeshCenter = uniform(new THREE.Vector2(LAKE.x, LAKE.z));
  const uFocus = uniform(new THREE.Vector2(LAKE.x, LAKE.z));
  const uCamUnderwater = uniform(0);

  for (let i = 0; i < CASCADES; i++) {
    const rt = new THREE.RenderTarget(SIM_RES, SIM_RES, { type: THREE.HalfFloatType, depthBuffer: false });
    rt.texture.minFilter = rt.texture.magFilter = THREE.LinearFilter;
    rt.texture.wrapS = rt.texture.wrapT = THREE.ClampToEdgeWrapping;
    rt.texture.generateMipmaps = false;
    rt.texture.name = `water: cascade ${i}`;
    cascadeRTs.push(rt);
    cascadeTexNodes.push(texture(rt.texture));
  }

  // Build one fullscreen wave+combine shader per cascade (evaluated coarse 3 → fine 0, zero feedback hazards).
  const simMats: THREE.NodeMaterial[] = [];
  for (let c = 0; c < CASCADES; c++) {
    const ext = EXTENTS[c];
    const band = WAVES[c];
    const mat = new THREE.NodeMaterial();
    mat.fragmentNode = Fn(() => {
      const puv = uv().toVar();
      const wx = uCenters[c].x.add(puv.x.sub(0.5).mul(ext)).toVar();
      const wz = uCenters[c].y.add(puv.y.sub(0.5).mul(ext)).toVar();
      const depth = sampleLakeDepth(wx, wz).toVar();
      const damp = smoothstep(0.0, 1.2, depth).toVar();
      const wScale = float(0.25).add(max(uWind, 0).mul(0.75)).mul(damp).toVar();

      const disp = vec3(0).toVar();
      const scat = float(0).toVar();
      If(wScale.greaterThan(1e-4), () => {
        for (let j = 0; j < band.length; j++) {
          const w = band[j];
          const a = float(w.amp).mul(wScale).toVar();
          const th = wx.mul(w.dx).add(wz.mul(w.dz)).mul(w.k).sub(uTime.mul(w.omega)).add(w.phase).toVar();
          const s = sin(th), co = cos(th);
          // Crest-pinching Gerstner sign: horizontal displacement pulls particles toward peaks.
          const hx = float(-w.dx * w.q).mul(a).mul(s);
          const hz = float(-w.dz * w.q).mul(a).mul(s);
          disp.x.addAssign(hx);
          disp.y.addAssign(a.mul(co));
          disp.z.addAssign(hz);
          // Wavelength-normalised scatter mask (Crest 2019): horizontal pinch divided by wavelength.
          scat.addAssign(a.mul(w.q / w.lambda).mul(max(co, 0)));
        }
      });

      // Smooth circular (radial) falloff on this cascade's OWN high-frequency band BEFORE adding the coarser cascades.
      // That guarantees cascade[c] === cascade[c+1] identically across its outer perimeter — zero rectangular seams!
      if (c < CASCADES - 1) {
        const rNorm = length(puv.sub(0.5)).mul(2.0);
        const bandFade = float(1).sub(smoothstep(0.52, 0.94, rNorm));
        disp.mulAssign(bandFade);
        scat.mulAssign(bandFade);

        // Combine coarse-to-fine: sample the next coarser already-combined cascade bilinearly over our footprint.
        const cExt = EXTENTS[c + 1];
        const cuv = vec2(
          wx.sub(uCenters[c + 1].x).div(cExt).add(0.5),
          wz.sub(uCenters[c + 1].y).div(cExt).add(0.5),
        ).toVar();
        const inC = cuv.x.greaterThanEqual(0).and(cuv.y.greaterThanEqual(0)).and(cuv.x.lessThanEqual(1)).and(cuv.y.lessThanEqual(1));
        const coarse = select(inC, cascadeTexNodes[c + 1].sample(clamp(cuv, 0, 1)).level(float(0)), vec4(0));
        disp.addAssign(coarse.xyz);
        scat.assign(max(scat, coarse.w));
      }
      return vec4(disp, clamp(scat.mul(2.5), 0, 1));
    })();
    simMats.push(mat);
  }
  const simQuad = new THREE.QuadMesh(simMats[0]);

  // ---- Geometric refracted caustics (Doom Eternal): 128×128 grid pushed gently along refract(-sunDir, N)
  const CAUSTICS_SPAN = 48; // focused over the near shore & shallow sand where caustics are actually visible
  const causticsRT = new THREE.RenderTarget(CAUSTICS_RES, CAUSTICS_RES, { type: THREE.HalfFloatType, depthBuffer: false });
  causticsRT.texture.minFilter = causticsRT.texture.magFilter = THREE.LinearFilter;
  causticsRT.texture.wrapS = causticsRT.texture.wrapT = THREE.ClampToEdgeWrapping;
  causticsRT.texture.generateMipmaps = false;
  causticsRT.texture.name = 'water: caustics';
  const causticsTexNode = texture(causticsRT.texture);

  const causticsGeo = new THREE.PlaneGeometry(CAUSTICS_SPAN, CAUSTICS_SPAN, 128, 128);
  causticsGeo.rotateX(-Math.PI / 2);
  const causticsMat = new THREE.NodeMaterial();
  Object.assign(causticsMat, {
    blending: THREE.AdditiveBlending,
    depthTest: false,
    depthWrite: false,
    transparent: true,
    side: THREE.DoubleSide,
  });
  /** Sample the A3 boat wake simulation (r = height, b = foam) at world (wx, wz) with smooth edge fade. */
  const sampleWake = (wx: N, wz: N): N => {
    if (!wake) return vec2(0, 0);
    const p = vec2(
      wx.sub(wake.centerUniform.x).div(wake.span).add(0.5),
      wz.sub(wake.centerUniform.y).div(wake.span).add(0.5),
    ).toVar();
    const edge = max(abs(p.x.sub(0.5)), abs(p.y.sub(0.5)));
    const fade = float(1).sub(smoothstep(0.42, 0.5, edge)).mul(wake.activeUniform);
    const s = wake.textureNode.sample(clamp(p, 0, 1)).level(float(0));
    return vec2(s.r.mul(0.85), s.b).mul(fade);
  };

  // Evaluate wave normal from cascade 1 (32 m) + boat wake so caustics capture fine chop without coarse mesh folds.
  const vOldPos = varyingProperty('vec3', 'vCaustOld');
  const vNewPos = varyingProperty('vec3', 'vCaustNew');
  const vCaustDepth = varyingProperty('float', 'vCaustDepth');
  causticsMat.vertexNode = Fn(() => {
    const lx = positionGeometry.x, lz = positionGeometry.z;
    const wx = uCausticsCenter.x.add(lx).toVar();
    const wz = uCausticsCenter.y.add(lz).toVar();
    const d = sampleLakeDepth(wx, wz).toVar();
    vOldPos.assign(vec3(wx, 0, wz));
    vCaustDepth.assign(d);

    // Sample cascade 1 (32 m) with central differences for crisp fine-wave lensing.
    const cExt = EXTENTS[1];
    const dt = 1 / SIM_RES;
    const cuv = clamp(vec2(wx.sub(uCenters[1].x).div(cExt).add(0.5), wz.sub(uCenters[1].y).div(cExt).add(0.5)), 0, 1).toVar();
    const hL = cascadeTexNodes[1].sample(clamp(cuv.sub(vec2(dt, 0)), 0, 1)).level(float(0)).y.add(sampleWake(wx.sub(cExt * dt), wz).x);
    const hR = cascadeTexNodes[1].sample(clamp(cuv.add(vec2(dt, 0)), 0, 1)).level(float(0)).y.add(sampleWake(wx.add(cExt * dt), wz).x);
    const hD = cascadeTexNodes[1].sample(clamp(cuv.sub(vec2(0, dt)), 0, 1)).level(float(0)).y.add(sampleWake(wx, wz.sub(cExt * dt)).x);
    const hU = cascadeTexNodes[1].sample(clamp(cuv.add(vec2(0, dt)), 0, 1)).level(float(0)).y.add(sampleWake(wx, wz.add(cExt * dt)).x);
    const stepM = (2 * cExt) / SIM_RES;
    const wn = normalize(vec3(hL.sub(hR).div(stepM), float(1), hD.sub(hU).div(stepM))).toVar();

    // Clamp effective sun elevation for caustic lensing so grazing sunset rays don't fold coarse triangles sideways.
    const sunProj = normalize(vec3(uSunDir.x, max(uSunDir.y, 0.55), uSunDir.z));
    const I = sunProj.negate().toVar();
    const eta = float(0.75);
    const cosI = clamp(dot(wn, I.negate()), 0.25, 1.0);
    const refr = normalize(I.mul(eta).add(wn.mul(eta.mul(cosI).sub(max(float(0), float(1).sub(eta.mul(eta).mul(float(1).sub(cosI.mul(cosI))))).sqrt())))).toVar();
    // Bound horizontal displacement so triangles focus cleanly into fine caustics without inverting into ribbons/beads.
    const rawShift = refr.xz.div(max(refr.y.negate(), 0.55)).mul(min(d, 2.2)).mul(0.45);
    const shiftLen = length(rawShift);
    const shift = rawShift.mul(min(shiftLen, float(0.32)).div(max(shiftLen, 1e-4)));
    const nx = wx.add(shift.x), nz = wz.add(shift.y);
    vNewPos.assign(vec3(nx, 0, nz));

    // Map displaced world position into NDC of the top-down caustics target (top-down UV: +z → -y NDC).
    const ndcX = nx.sub(uCausticsCenter.x).div(CAUSTICS_SPAN * 0.5);
    const ndcY = uCausticsCenter.y.sub(nz).div(CAUSTICS_SPAN * 0.5);
    return vec4(ndcX, ndcY, 0, 1);
  })();
  causticsMat.fragmentNode = Fn(() => {
    const oldArea = length(cross(dFdx(vOldPos), dFdy(vOldPos)));
    const newArea = length(cross(dFdx(vNewPos), dFdy(vNewPos)));
    const focus = clamp(oldArea.div(max(newArea, 1e-3)).sub(0.85).mul(0.55), 0, 0.9);
    const mask = smoothstep(0.06, 0.35, vCaustDepth).mul(smoothstep(3.0, 0.7, vCaustDepth));
    const bright = focus.mul(mask);
    return vec4(uSunCol.mul(bright), 1);
  })();
  const causticsMesh = new THREE.Mesh(causticsGeo, causticsMat);
  causticsMesh.frustumCulled = false;
  const causticsScene = new THREE.Scene();
  causticsScene.add(causticsMesh);
  const causticsCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

  // ---- Water surface mesh (unified CDClipmap, 1 draw call) & TSL material
  const clipGeo = buildClipmapGeometry();
  const material = new THREE.NodeMaterial();
  material.transparent = true;
  material.depthWrite = true;
  material.fog = false;
  // DoubleSide so diving beneath the lake renders Snell's window + total internal reflection on the wave underside.
  material.side = THREE.DoubleSide;
  // Hardware premultiplied-alpha blending (`src.rgb + dst.rgb * (1 - src.a)`) lets the live underwater lakebed,
  // caustics, and submerged rocks show directly through shallow water with zero `viewportTexture` copy — eliminating
  // mid-pass WebGPU framebuffer copies, pass splits, above-water refraction halos, and stale-frame ghosting.
  material.blending = THREE.CustomBlending;
  material.blendEquation = THREE.AddEquation;
  material.blendSrc = THREE.OneFactor;
  material.blendDst = THREE.OneMinusSrcAlphaFactor;
  material.blendSrcAlpha = THREE.OneFactor;
  material.blendDstAlpha = THREE.OneMinusSrcAlphaFactor;

  const waterNormals = texture(waterNormalsTex);
  // Lower 0.35× mirror resolution (2× fewer shaded pixels — indistinguishable through rippling Gerstner waves)
  // + adaptive half-rate cadence (skips alternating mirror renders when camera/sun motion is gentle).
  const mirrorSampler = reflector({ resolutionScale: 0.35 });
  const mirrorBase = mirrorSampler.reflector as unknown as {
    renderTargets: Map<unknown, THREE.RenderTarget>;
    getVirtualCamera(cam: THREE.Camera): THREE.Camera;
    getRenderTarget(cam: unknown): THREE.RenderTarget;
    updateBefore(frame: THREE.NodeFrame): unknown;
    textureNode: { value: THREE.Texture };
    __rlUse?: Map<unknown, number>;
    __rlFrame?: number;
  };
  let mirrorForceNext = true;
  let mirrorTick = 0;
  const lastMirrorCamPos = new THREE.Vector3(1e9, 1e9, 1e9);
  const lastMirrorCamQuat = new THREE.Quaternion();
  const lastMirrorSun = new THREE.Vector3(1e9, 1e9, 1e9);
  const mirrorBufSize = new THREE.Vector2();
  let lastMirrorW = 0, lastMirrorH = 0;
  if (!mirrorBase.__rlUse) {
    mirrorBase.__rlUse = new Map();
    const origGet = mirrorBase.getRenderTarget.bind(mirrorBase);
    mirrorBase.getRenderTarget = (cam: unknown) => {
      mirrorBase.__rlUse!.set(cam, mirrorBase.__rlFrame ?? 0);
      return origGet(cam);
    };
    const origUpdateBefore = mirrorBase.updateBefore.bind(mirrorBase);
    mirrorBase.updateBefore = (frame: THREE.NodeFrame) => {
      const cam = frame.camera;
      const r = frame.renderer as THREE.WebGPURenderer | null;
      if (cam && r) {
        r.getDrawingBufferSize(mirrorBufSize);
        const resized = mirrorBufSize.x !== lastMirrorW || mirrorBufSize.y !== lastMirrorH;
        const posMovedSq = cam.position.distanceToSquared(lastMirrorCamPos);
        const rotDot = Math.abs(cam.quaternion.dot(lastMirrorCamQuat));
        const fastMove = posMovedSq > 0.04 || rotDot < 0.99985;
        mirrorTick++;
        const vCam = mirrorBase.getVirtualCamera(cam);
        const existingRt = mirrorBase.renderTargets.get(vCam);
        const canSkip = !mirrorForceNext && !resized && !fastMove && (mirrorTick & 1) === 1
          && existingRt && existingRt.width > 1 && existingRt.height > 1;
        if (canSkip) {
          mirrorBase.__rlUse!.set(vCam, mirrorBase.__rlFrame ?? 0);
          mirrorBase.textureNode.value = existingRt.texture;
          return undefined;
        }
        lastMirrorW = mirrorBufSize.x;
        lastMirrorH = mirrorBufSize.y;
        lastMirrorCamPos.copy(cam.position);
        lastMirrorCamQuat.copy(cam.quaternion);
        mirrorForceNext = false;
      }
      return origUpdateBefore(frame);
    };
  }

  /** Sample cascade `idx` (0..3) at world (wx, wz) with explicit LOD 0 (WGSL-uniform). */
  const sampleCascade = (idx: number, wx: N, wz: N) => {
    const ext = EXTENTS[idx];
    const p = vec2(wx.sub(uCenters[idx].x).div(ext).add(0.5), wz.sub(uCenters[idx].y).div(ext).add(0.5));
    return cascadeTexNodes[idx].sample(clamp(p, 0.002, 0.998)).level(float(0));
  };

  /**
   * Sample the finest cascade whose inscribed circle contains `(wx, wz)`.
   * Because each cascade fades its own high-frequency band smoothly to 0 over `rNorm ∈ [0.52, 0.94]`,
   * handing off to `c + 1` at `r = 0.48 * EXTENTS[c]` (`rNorm = 0.96`) is C1-continuous with zero box seam!
   */
  const sampleRadialCascade = (wx: N, wz: N) => {
    const d0 = length(vec2(wx.sub(uCenters[0].x), wz.sub(uCenters[0].y)));
    const d1 = length(vec2(wx.sub(uCenters[1].x), wz.sub(uCenters[1].y)));
    const d2 = length(vec2(wx.sub(uCenters[2].x), wz.sub(uCenters[2].y)));
    const out = vec4(0).toVar();
    If(d0.lessThan(EXTENTS[0] * 0.48), () => {
      out.assign(sampleCascade(0, wx, wz));
    }).ElseIf(d1.lessThan(EXTENTS[1] * 0.48), () => {
      out.assign(sampleCascade(1, wx, wz));
    }).ElseIf(d2.lessThan(EXTENTS[2] * 0.48), () => {
      out.assign(sampleCascade(2, wx, wz));
    }).Else(() => {
      out.assign(sampleCascade(3, wx, wz));
    });
    return out;
  };

  const aRing = attribute<'float'>('aRing', 'float');
  const vWorldXZ = varyingProperty('vec2', 'vWaterXZ');
  const vRing = varyingProperty('float', 'vWaterRing');
  const vMorph = varyingProperty('float', 'vWaterMorph');
  const vScatter = varyingProperty('float', 'vWaterScat');
  const vWaveY = varyingProperty('float', 'vWaterY');

  // Vertex shader: snap outer 25% of each ring toward the next coarser ring's 2× grid & displace by Gerstner cascades.
  material.positionNode = Fn(() => {
    const p = positionLocal.toVar();
    const r = aRing.toVar();
    // Ring half-extents: 0 (8 m, 0.25 m), 1 (16 m, 0.5 m), 2 (32 m, 1 m), 3 (64 m, 2 m), 4 (128 m, 4 m).
    const halfE = select(
      r.lessThan(0.5), float(8),
      select(r.lessThan(1.5), float(16),
        select(r.lessThan(2.5), float(32),
          select(r.lessThan(3.5), float(64), float(128)))),
    ).toVar();
    const cell = halfE.mul(2 / 64).toVar();
    const distCheb = max(abs(p.x), abs(p.z)).div(halfE);
    // Rings 0..3 geomorph smoothly onto their outer neighbour's 2× grid; ring 4 is the outermost skirt.
    const morph = select(r.lessThan(3.5), smoothstep(0.75, 1.0, distCheb), float(0)).toVar();
    // Geomorph horizontal position toward next coarser ring's 2× cell spacing at the boundary.
    const coarseCell = cell.mul(2);
    const snappedXZ = round(p.xz.div(coarseCell)).mul(coarseCell);
    const xz = mix(p.xz, snappedXZ, morph).toVar();

    const wx = uMeshCenter.x.add(xz.x).toVar();
    const wz = uMeshCenter.y.add(xz.y).toVar();
    const cData = sampleRadialCascade(wx, wz).toVar();
    const wakeY = sampleWake(wx, wz).x;
    // Calm lake swell gently inside the stream-mouth inlet so lake crests never clip the merging stream sheet.
    const mouthCalm = smoothstep(8.0, 2.2, length(vec2(wx.sub(26.8), wz.sub(31.2))));
    const calmScale = float(1).sub(mouthCalm.mul(0.75)).toVar();
    const dispY = cData.y.mul(calmScale).add(wakeY);

    vWorldXZ.assign(vec2(wx, wz));
    vRing.assign(r);
    vMorph.assign(morph);
    vScatter.assign(cData.w.mul(calmScale));
    vWaveY.assign(dispY);

    return vec3(xz.x.add(cData.x.mul(calmScale)), dispY, xz.y.add(cData.z.mul(calmScale)));
  })();

  // Fragment shader: wave normals + Jacobian foam, cascade detail normals, zero-copy Beer-Lambert absorption,
  // subsurface scatter & planar mirror reflections composited via hardware premultiplied alpha.
  material.outputNode = Fn(() => {
    const wx = vWorldXZ.x, wz = vWorldXZ.y;
    const r = vRing, morph = vMorph;
    const depth = sampleLakeDepth(wx, wz).toVar();
    const mouthCalm = smoothstep(8.5, 2.4, length(vec2(wx.sub(26.8), wz.sub(31.2)))).toVar();
    // Ease lake opacity in more gently inside the stream mouth so crestWater never draws a hard curved edge across the creek.
    const shoreFade = smoothstep(0.0, mix(float(0.12), float(0.45), mouthCalm), depth).toVar();

    // Continuous radial finite-difference step `eps` & radial cascade lookup (zero per-ring square discontinuities!).
    const focusDist = length(vec2(wx.sub(uFocus.x), wz.sub(uFocus.y))).toVar();
    const eps = clamp(focusDist.mul(0.015), float(0.12), float(0.85)).toVar();

    const dL = sampleRadialCascade(wx.sub(eps), wz).xyz.toVar();
    const dR = sampleRadialCascade(wx.add(eps), wz).xyz.toVar();
    const dD = sampleRadialCascade(wx, wz.sub(eps)).xyz.toVar();
    const dU = sampleRadialCascade(wx, wz.add(eps)).xyz.toVar();
    const wkL = sampleWake(wx.sub(eps), wz).x;
    const wkR = sampleWake(wx.add(eps), wz).x;
    const wkD = sampleWake(wx, wz.sub(eps)).x;
    const wkU = sampleWake(wx, wz.add(eps)).x;
    const wkCenter = sampleWake(wx, wz).toVar();
    const span = eps.mul(2).toVar();

    const dPdx = vec3(span.add(dR.x.sub(dL.x)), dR.y.add(wkR).sub(dL.y.add(wkL)), dR.z.sub(dL.z)).div(span).toVar();
    const dPdz = vec3(dU.x.sub(dD.x), dU.y.add(wkU).sub(dD.y.add(wkD)), span.add(dU.z.sub(dD.z))).div(span).toVar();
    const waveN = normalize(cross(dPdz, dPdx)).toVar();

    // 2D Jacobian determinant J = det(I + ∇D_xz): < 1 means crest compression, < 0.7 triggers crest whitecaps.
    const J = dPdx.x.mul(dPdz.z).sub(dPdx.z.mul(dPdz.x)).toVar();

    // Continuous, ring-independent multi-scale detail normals (rotated non-axis-aligned UVs prevent far-shore
    // tiling stripes and eliminate every square clipmap-ring normal jump).
    const toEye = cameraPosition.sub(positionWorld);
    const viewDist = length(toEye).toVar();
    const V = toEye.div(max(viewDist, 1e-4)).toVar();
    const windMul = float(0.55).add(max(uWind, 0).mul(0.65));
    const rotUv = (x: N, z: N, cA: number, sA: number, scaleM: number) =>
      vec2(x.mul(cA).sub(z.mul(sA)), x.mul(sA).add(z.mul(cA))).div(scaleM);
    const spFine = uTime.mul(0.055).mul(windMul);
    const nF1 = waterNormals.sample(rotUv(wx, wz, 0.94, 0.34, 2.4).add(vec2(spFine, spFine.mul(0.55)))).bias(float(-0.8)).xyz.mul(2).sub(1);
    const nF2 = waterNormals.sample(rotUv(wx, wz, 0.50, -0.866, 3.9).sub(vec2(spFine.mul(0.65), spFine.mul(-0.72)))).bias(float(-0.8)).xyz.mul(2).sub(1);
    const fineDet = vec2(nF1.x.add(nF2.x), nF1.y.add(nF2.y)).mul(0.5);

    const spMed = uTime.mul(0.032).mul(windMul);
    const nM1 = waterNormals.sample(rotUv(wx, wz, 0.82, -0.57, 7.5).add(vec2(spMed.mul(0.8), spMed.mul(0.45)))).bias(float(-0.5)).xyz.mul(2).sub(1);
    const nM2 = waterNormals.sample(rotUv(wx, wz, 0.31, 0.95, 13.0).sub(vec2(spMed.mul(0.5), spMed.mul(-0.62)))).bias(float(-0.5)).xyz.mul(2).sub(1);
    const medDet = vec2(nM1.x.add(nM2.x), nM1.y.add(nM2.y)).mul(0.5);

    const spBroad = uTime.mul(0.018).mul(windMul);
    const nB1 = waterNormals.sample(rotUv(wx, wz, 0.64, 0.77, 23.0).add(vec2(spBroad, spBroad.mul(0.5)))).xyz.mul(2).sub(1);
    const nB2 = waterNormals.sample(rotUv(wx, wz, -0.42, 0.91, 37.0).sub(vec2(spBroad.mul(0.6), spBroad.mul(-0.4)))).xyz.mul(2).sub(1);
    const broadDet = vec2(nB1.x.add(nB2.x), nB1.y.add(nB2.y)).mul(0.5);

    const fineFade = float(1).sub(smoothstep(18.0, 62.0, viewDist));
    const det = fineDet.mul(0.52).mul(fineFade).add(medDet.mul(0.58)).add(broadDet.mul(0.48))
      .mul(float(0.30).add(max(uWind, 0).mul(0.15))).mul(smoothstep(0.0, 0.28, depth));
    // Analytic rain-impact ripples on the lake surface (A4), faded cleanly with distance.
    const rainRip = rainRippleSlope(vec2(wx, wz), uTime, uRain, viewDist, 36.0).mul(smoothstep(0.0, 0.2, depth));
    const Nn = normalize(vec3(waveN.x.mul(1.25).add(det.x).add(rainRip.x), max(waveN.y, 0.35), waveN.z.mul(1.25).add(det.y).add(rainRip.y))).toVar();
    const NdotV = max(dot(Nn, V), 0.001).toVar();

    // ---- Zero-copy Beer-Lambert absorption (clear golden shallows → rich deep navy-teal)
    // Hardware premultiplied alpha composites `bedTrans` of the live scenePass lakebed directly behind the water.
    const opticalDepth = depth.div(max(NdotV, 0.35)).toVar();
    const absorb = exp(opticalDepth.negate().mul(vec3(0.95, 0.38, 0.20))).toVar();
    const bedTrans = exp(opticalDepth.negate().mul(0.56)).toVar();
    const shallowTint = mix(vec3(0.025, 0.105, 0.122), vec3(0.004, 0.015, 0.024), uNight);
    const deepTint = mix(vec3(0.005, 0.028, 0.055), vec3(0.002, 0.006, 0.014), uNight);
    const waterBody = mix(deepTint, shallowTint, exp(opticalDepth.negate().mul(0.45)));
    const bodyAdd = waterBody.mul(vec3(1).sub(absorb)).toVar();

    // ---- Wavelength-normalised subsurface scatter glow on backlit wave crests (Crest 2019 / Sea of Thieves)
    const backLit = pow(max(dot(V, uSunDir.negate().add(Nn.mul(0.35)).normalize()), 0), 3.5);
    const sunUp = smoothstep(-0.05, 0.25, uSunDir.y).mul(float(1).sub(uNight));
    const scatterAmt = clamp(vScatter.add(max(vWaveY, 0).mul(2.8)), 0, 1).mul(backLit.mul(0.75).add(0.25)).mul(sunUp);
    const scatterCol = vec3(0.03, 0.26, 0.25).mul(uSunCol).mul(scatterAmt).mul(1.0);
    const underAdd = bodyAdd.add(scatterCol).toVar();

    // ---- Planar mirror reflection (shimmering across the whole lake) + Schlick Fresnel + crisp sun sparkle
    const mirrorDistort = Nn.xz.mul(float(0.042).add(float(0.32).div(viewDist.add(3))));
    mirrorSampler.uvNode = clamp(screenUV.flipX().add(mirrorDistort), 0.002, 0.998);
    const mirrorCol = mirrorSampler.rgb.toVar();

    // Dual-lobe GGX-like sun sparkle: tight dazzling wavelet glints + warm sunset shimmer.
    const H = normalize(uSunDir.add(V));
    const NdotH = max(dot(Nn, H), 0);
    const sunSpec = uSunCol.mul(pow(NdotH, 320.0).mul(6.0).add(pow(NdotH, 48.0).mul(0.32))).mul(smoothstep(-0.03, 0.08, uSunDir.y));

    const fresnel = clamp(float(0.04).add(float(0.96).mul(pow(float(1).sub(NdotV), 4.2))), 0, 1).toVar();
    // Fade reflection & specular cleanly at the beach edge so terrain-water contact never catches a bright rim.
    const reflFade = smoothstep(0.04, 0.35, depth).toVar();
    const reflW = clamp(fresnel.mul(reflFade), 0, 1).toVar();
    const waterAdd = underAdd.mul(float(1).sub(reflW)).add(mirrorCol.mul(reflW)).add(sunSpec.mul(reflFade)).toVar();

    // ---- Crisp cellular shoreline surf, wave-crest whitecaps & boat wake froth
    // Advect cellular lace & micro-bubble froth subtly along the wind + wave displacement so foam rides the water.
    const fDrift = vec2(uTime.mul(0.022), uTime.mul(0.014)).mul(windMul);
    const fUvA = rotUv(wx, wz, 0.92, 0.39, 3.8).add(Nn.xz.mul(0.06)).add(fDrift);
    const fUvB = rotUv(wx, wz, 0.45, -0.89, 1.55).sub(Nn.xz.mul(0.04)).sub(fDrift.mul(1.3));
    const fA = foamTexNode.sample(fUvA).toVar(); // .r coarse lace, .g micro bubbles, .b breakup cloud
    const fB = foamTexNode.sample(fUvB).toVar();
    const cellLace = max(fA.r, fB.r.mul(0.72)).toVar();
    const cellMicro = fA.g.mul(0.55).add(fB.g.mul(0.65)).toVar();
    const breakup = fA.b.mul(0.65).add(fB.b.mul(0.35)).toVar();

    // Two staggered lapping swash wavelets rolling shoreward with a crisp frothy leading lip + lacy receding net.
    const shoreDistFade = float(1).sub(smoothstep(24.0, 56.0, viewDist));
    const wDepth = depth.add(breakup.sub(0.5).mul(0.16)).add(vWaveY.mul(0.55)).toVar();
    const shorePatch = smoothstep(0.18, 0.72, breakup.mul(0.85).add(cellLace.mul(0.25)));
    const swashEnvelope = smoothstep(0.60, 0.03, depth).mul(shoreFade).mul(shoreDistFade).mul(shorePatch)
      .mul(float(1).sub(mouthCalm.mul(0.85))).toVar();
    const swashWave = (phaseOff: number) => {
      // Sawtooth-shaped lapping wave rolling toward depth = 0: sharp frothy leading edge, fading lacy trail behind.
      const ph = fract(wDepth.mul(1.85).add(uTime.mul(0.24)).add(phaseOff)).toVar();
      const leadLip = smoothstep(0.0, 0.10, ph).mul(smoothstep(0.28, 0.08, ph));
      const trailNet = smoothstep(0.10, 0.24, ph).mul(smoothstep(0.82, 0.22, ph));
      const lipFroth = leadLip.mul(smoothstep(0.14, 0.60, cellMicro.mul(0.75).add(cellLace.mul(0.45)).add(0.20)));
      const netFroth = trailNet.mul(smoothstep(0.36, 0.76, cellLace.mul(0.85).add(cellMicro.mul(0.35)))).mul(0.72);
      return max(lipFroth, netFroth);
    };
    const swash = max(swashWave(0.0), swashWave(0.5).mul(0.78)).mul(swashEnvelope).toVar();
    // Persistent clinging shoreline & cliff-edge froth right at the wet sand / rock contact (depth < 0.20 m).
    const edgeFroth = smoothstep(0.20, 0.015, depth).mul(shoreFade).mul(shoreDistFade)
      .mul(float(1).sub(mouthCalm.mul(0.75)))
      .mul(smoothstep(0.26, 0.72, cellLace.mul(0.65).add(cellMicro.mul(0.65)).add(breakup.mul(0.22))))
      .mul(0.82);
    const shoreFoam = max(swash.mul(0.92), edgeFroth).toVar();

    // Wave-crest whitecaps on pinched crests (Jacobian J < 0.78) + delicate wind-driven froth streaks.
    const windAmt = clamp(uWind, 0, 1.5);
    const crestEnergy = smoothstep(0.82, 0.28, J).add(smoothstep(0.055, 0.14, vWaveY).mul(0.45)).toVar();
    const crestFoam = crestEnergy
      .mul(smoothstep(0.28, 0.72, cellLace.mul(0.78).add(cellMicro.mul(0.50))))
      .mul(windAmt)
      .mul(0.82);

    // Bubbly cellular boat wake froth.
    const wakeFoam = wkCenter.y.mul(smoothstep(0.14, 0.68, cellLace.mul(0.60).add(cellMicro.mul(0.55)).add(wkCenter.y.mul(0.52))));

    const foam = clamp(max(shoreFoam, max(crestFoam, wakeFoam)), 0, 1).toVar();
    // Sunlit frothy whitecap shading: warm dusk sun diffuse + sky fill + micro-bubble sparkle (not flat grey).
    const foamNdotL = clamp(dot(Nn, uSunDir).mul(0.5).add(0.5), 0.25, 1.0);
    const foamLit = uSunCol.mul(foamNdotL.mul(0.68)).add(uSkyCol.mul(0.52)).add(vec3(0.14));
    const foamCol = mix(vec3(0.92, 0.96, 0.98).mul(foamLit), vec3(0.09, 0.13, 0.18), uNight)
      .add(uSunCol.mul(pow(NdotH, 90.0).mul(cellMicro).mul(0.45)).mul(smoothstep(-0.03, 0.08, uSunDir.y)));
    const finalAdd = waterAdd.mul(float(1).sub(foam)).add(foamCol.mul(foam)).mul(shoreFade).toVar();
    const bedVis = bedTrans.mul(float(1).sub(reflW)).mul(float(1).sub(foam));
    const outAlpha = clamp(float(1).sub(bedVis), 0, 1).mul(shoreFade).toVar();

    // ---- Underside of water surface (viewed from submerged camera): Snell's window + Total Internal Reflection!
    // Water IOR ≈ 1.333 → critical angle θ_c ≈ 48.6° (cos θ_c ≈ 0.661). Steep wave facets organically fracture
    // Snell's window into blazing sky/sunlight pockets surrounded by glossy deep sapphire-teal TIR liquid mirrors.
    If(frontFacing.not(), () => {
      // Keep the underwater liquid ceiling continuous right to the shoreline so dry trees/sky never peek through.
      const underShore = smoothstep(0.0, 0.12, depth).toVar();
      const NnUnder = normalize(vec3(Nn.x.mul(-2.2), Nn.y.negate(), Nn.z.mul(-2.2))).toVar();
      const cosU = max(dot(NnUnder, V), 0.001).toVar();
      // Fixed WGSL smoothstep (edge0 < edge1): 0 inside Snell's window, 1 outside in Total Internal Reflection.
      const tir = float(1.0).sub(smoothstep(0.56, 0.72, cosU)).toVar();
      const sunUpU = smoothstep(-0.04, 0.16, uSunDir.y).mul(float(1).sub(uNight)).toVar();
      // View elevation looking up from underwater (smoothly blends grazing ceiling into pelagic horizon fog).
      const lookUpY = clamp(V.y.negate(), 0.0, 1.0).toVar();
      const horizonFade = smoothstep(0.02, 0.24, lookUpY).toVar();

      // Inside Snell's window: bright refracted sky-blue dome + blazing sunburst + liquid-mercury critical rim.
      const winDir = normalize(V.negate().add(Nn.mul(0.38))).toVar();
      const winSunDot = max(dot(winDir, uSunDir), 0.0).toVar();
      const winSun = pow(winSunDot, 42.0).mul(5.8)
        .add(pow(winSunDot, 6.0).mul(0.88));
      // Razor-sharp bright silver-cyan caustic glint right along the 48.6° critical-angle wave boundary.
      const critRim = exp(abs(cosU.sub(0.64)).mul(-16.0)).mul(0.75).mul(float(0.35).add(sunUpU.mul(0.65)));
      const windowGlow = uSunCol.mul(winSun).mul(sunUpU)
        .add(vec3(0.18, 0.68, 0.94).mul(float(0.28).add(sunUpU.mul(0.42))).mul(float(1).sub(uNight)))
        .add(vec3(0.65, 0.94, 1.0).mul(critRim))
        .add(foamCol.mul(foam.mul(0.35)));

      // Total Internal Reflection: 100% opaque glossy liquid-mercury sapphire-teal ceiling reflecting underwater depths
      // & wave troughs — smoothly transitions into pelagic blue near grazing angles (no harsh flat seam!).
      const waveTrough = smoothstep(-0.04, 0.08, vWaveY).toVar();
      const rippleLift = pow(clamp(float(1).sub(cosU), 0, 1), 1.2).toVar();
      const tirSpec = pow(max(dot(NnUnder, H), 0), 44.0).mul(1.9).mul(sunUpU);
      const pelagicHoriz = vec3(0.012, 0.20, 0.32).mul(float(0.26).add(sunUpU.mul(0.84)));
      const tirMirror = mix(vec3(0.005, 0.065, 0.145), vec3(0.022, 0.28, 0.42), clamp(rippleLift.mul(0.65).add(waveTrough.mul(0.55)), 0, 1))
        .mul(float(0.28).add(sunUpU.mul(0.82)))
        .add(vec3(0.45, 0.88, 0.98).mul(critRim.mul(0.95)))
        .add(uSunCol.mul(tirSpec));
      const tirBase = mix(pelagicHoriz, tirMirror, horizonFade);

      const underCol = mix(windowGlow, tirBase, tir).mul(underShore);
      // Higher opacity even inside Snell's window (0.58) so bright aqua sky refracts cleanly without sharp unrefracted
      // dry trees poking through, and 1.0 opaque across the entire Total Internal Reflection ceiling.
      const underAlpha = mix(float(0.58).add(foam.mul(0.32)), float(1.0), tir).mul(underShore);
      finalAdd.assign(underCol);
      outAlpha.assign(underAlpha);
    });

    // ---- Show → water cascades debug overlay (Crest-style colour bands + morph seam + grid lines)
    If(uDebugCascades.greaterThan(0.5), () => {
      const c0 = vec3(0.95, 0.32, 0.22); // 16 m
      const c1 = vec3(0.25, 0.85, 0.35); // 32 m
      const c2 = vec3(0.18, 0.78, 0.92); // 64 m
      const c3 = vec3(0.28, 0.42, 0.96); // 128 m
      const bandCol = select(r.lessThan(0.5), mix(c0, c1, morph), select(r.lessThan(1.5), mix(c1, c2, morph), select(r.lessThan(2.5), mix(c2, c3, morph), c3))).toVar();
      // Subtle grid lines showing the cascade's texel scale (every 8 texels).
      const dbgExt = select(r.lessThan(0.5), float(EXTENTS[0]), select(r.lessThan(1.5), float(EXTENTS[1]), select(r.lessThan(2.5), float(EXTENTS[2]), float(EXTENTS[3]))));
      const gStep = dbgExt.div(32);
      const gx = abs(wx.div(gStep).sub(floor(wx.div(gStep).add(0.5))));
      const gz = abs(wz.div(gStep).sub(floor(wz.div(gStep).add(0.5))));
      const grid = smoothstep(0.06, 0.0, min(gx, gz)).mul(0.35);
      // Highlight wave crests brighter.
      finalAdd.assign(mix(finalAdd.mul(0.35), bandCol, 0.72).add(vec3(grid)).add(vec3(max(vWaveY, 0).mul(3.0))).mul(shoreFade));
      outAlpha.assign(shoreFade);
    });

    return vec4(finalAdd, outAlpha);
  })();

  const mesh = new THREE.Mesh(clipGeo, material);
  mesh.position.set(LAKE.x, WATER_Y, LAKE.z);
  mesh.layers.set(NO_DEPTH);
  mesh.renderOrder = 2; // draws after A3 boat hullMask (renderOrder = 1) so water never enters the hull
  mesh.frustumCulled = false;
  mesh.name = 'crest water';
  // ReflectorNode uses target's local +Z as the mirror plane normal; clipGeo lies in XZ, so rotate target to face +Y.
  // Offset +0.18 m so the oblique clip plane never lets the mirror camera see underneath front-face-only shore terrain.
  mirrorSampler.target.rotation.x = -Math.PI / 2;
  mirrorSampler.target.position.y = 0.18;
  mesh.add(mirrorSampler.target);

  // Hold live shadows, hide non-mirror objects (grass, transmissive meshes, sprites, flare), and reveal
  // mirror-only objects (e.g. volumetric cloud reflection dome) strictly during the planar mirror draw.
  const shown: boolean[] = [];
  const mirrorPrev: boolean[] = [];
  let restoreMirrorShadows: (() => void) | null = null;
  let mirrorLowLodFn: (() => () => void) | null = null;
  let restoreMirrorLowLod: (() => void) | null = null;
  mesh.onBeforeRender = () => {
    notInMirror.forEach((m, i) => { shown[i] = m.visible; m.visible = false; });
    inMirrorOnly.forEach((m, i) => { mirrorPrev[i] = m.visible; m.visible = true; });
    restoreMirrorLowLod = mirrorLowLodFn ? mirrorLowLodFn() : null;
    restoreMirrorShadows = holdShadows(scene);
  };
  mesh.onAfterRender = () => {
    restoreMirrorShadows?.();
    restoreMirrorShadows = null;
    restoreMirrorLowLod?.();
    restoreMirrorLowLod = null;
    inMirrorOnly.forEach((m, i) => { m.visible = mirrorPrev[i]; });
    notInMirror.forEach((m, i) => { m.visible = shown[i]; });
  };

  let causticsEnabled = true;
  const prevClear = new THREE.Color();
  const focus = new THREE.Vector2();

  return {
    mesh,
    material,
    depthTexture: depthTex,
    causticsTexture: causticsRT.texture,
    setMirrorLowLod(fn) {
      mirrorLowLodFn = fn;
    },
    setCaustics(on) {
      causticsEnabled = on;
      uCausticsOn.value = on ? 1 : 0;
    },
    setDebugCascades(on) {
      uDebugCascades.value = on ? 1 : 0;
    },
    addCausticsTo(targetMat) {
      // Project refracted caustics onto the submerged lake bed (terrain) using shaderfx.
      fx(targetMat).add({
        id: 'water-caustics',
        slots: {
          emissive: (prev) => Fn(() => {
            const out = prev.toVar();
            If(uCausticsOn.greaterThan(0.5).and(uCausticsIntensity.greaterThan(0.01)), () => {
              const subDepth = float(WATER_Y).sub(positionWorld.y).toVar();
              If(subDepth.greaterThan(0.01).and(subDepth.lessThan(4.8)), () => {
                const cuv = vec2(
                  positionWorld.x.sub(uCausticsCenter.x).div(CAUSTICS_SPAN).add(0.5),
                  positionWorld.z.sub(uCausticsCenter.y).div(CAUSTICS_SPAN).add(0.5),
                ).toVar();
                const inBox = cuv.x.greaterThanEqual(0).and(cuv.y.greaterThanEqual(0)).and(cuv.x.lessThanEqual(1)).and(cuv.y.lessThanEqual(1));
                If(inBox, () => {
                  const caust = causticsTexNode.sample(clamp(cuv, 0, 1)).level(float(0)).rgb;
                  // Dual-scale animated caustic ridge web with subtle chromatic dispersion (warm sunlit gold + cyan fringe).
                  const wpC = positionWorld.xz;
                  const driftA = vec2(uTime.mul(0.30), uTime.mul(-0.18));
                  const driftB = vec2(uTime.mul(-0.22), uTime.mul(0.27));
                  const ridgeAt = (p: N) => {
                    const w1 = fxNoise(p.mul(1.35).add(driftA));
                    const w2 = fxNoise(p.mul(2.15).add(driftB));
                    const rA = pow(float(1).sub(clamp(abs(w1.sub(w2)).mul(2.4), 0, 1)), 4.5);
                    const w3 = fxNoise(p.mul(2.85).sub(driftA.mul(1.3)));
                    const rB = pow(float(1).sub(clamp(abs(w2.sub(w3)).mul(2.2), 0, 1)), 4.0);
                    return rA.mul(0.75).add(rB.mul(0.45));
                  };
                  const disp = float(0.022).mul(uCamUnderwater).add(0.008);
                  const webR = ridgeAt(wpC.add(vec2(disp, float(0))));
                  const webG = ridgeAt(wpC);
                  const webB = ridgeAt(wpC.sub(vec2(disp, disp)));
                  const webRgb = vec3(webR, webG, webB).mul(uSunCol);
                  // Reach deep across the entire submerged lakebed when camera is underwater (fixed WGSL smoothstep order).
                  const maxD = mix(float(2.2), float(4.8), uCamUnderwater);
                  const fade = smoothstep(0.08, 0.42, subDepth).mul(float(1.0).sub(smoothstep(maxD.mul(0.62), maxD, subDepth)));
                  const cGain = mix(float(0.36), float(1.15), uCamUnderwater);
                  const wGain = mix(float(0.14), float(0.72), uCamUnderwater);
                  out.addAssign(caust.mul(cGain).add(webRgb.mul(wGain)).mul(fade).mul(uCausticsIntensity));
                });
              });
            });
            return out;
          })(),
        },
      });
    },
    update(renderer, camera, time, wind, rain, sunDir, sunColor, night) {
      uTime.value = time;
      uWind.value = wind;
      uRain.value = rain;
      uSunDir.value.copy(sunDir);
      if (sunDir.distanceToSquared(lastMirrorSun) > 1e-5) {
        lastMirrorSun.copy(sunDir);
        mirrorForceNext = true;
      }
      uSunCol.value.copy(sunColor);
      uNight.value = night;
      uSkyCol.value.setRGB(0.45, 0.62, 0.85).multiplyScalar(1 - 0.85 * night);
      const sunUp = Math.max(0, Math.min(1, (sunDir.y + 0.02) / 0.18)) * (1 - night);
      uCausticsIntensity.value = causticsEnabled && mesh.visible ? sunUp : 0;
      const subCam = WATER_Y + 0.08 - camera.position.y;
      uCamUnderwater.value = subCam > 0 ? Math.min(1, subCam / 0.35) : 0;

      if (!mesh.visible) return;

      // Focus cascades on the camera XZ clamped inside the lake's shoreline so cascade 0 always covers the nearest water.
      const cp = camera.position;
      const dx = cp.x - LAKE.x, dz = (cp.z - LAKE.z) * 0.8;
      const d = Math.hypot(dx, dz);
      const maxR = LAKE.r - 12;
      if (d > maxR && d > 1e-4) {
        focus.set(LAKE.x + (dx / d) * maxR, LAKE.z + ((dz / d) * maxR) / 0.8);
      } else {
        focus.set(cp.x, cp.z);
      }

      // Snap clipmap mesh to the outermost ring's 4 m grid so all 5 rings lock to integer world vertices (zero swimming).
      const snap = 4.0;
      const mx = Math.round(focus.x / snap) * snap;
      const mz = Math.round(focus.y / snap) * snap;
      mesh.position.set(mx, WATER_Y, mz);
      uMeshCenter.value.set(mx, mz);
      uFocus.value.copy(focus);

      // Snap each cascade centre to its own texel size.
      for (let c = 0; c < CASCADES; c++) {
        const texel = EXTENTS[c] / SIM_RES;
        uCenters[c].value.set(
          Math.round(focus.x / texel) * texel,
          Math.round(focus.y / texel) * texel,
        );
      }
      // Centre caustics on cascade 1's snapped centre (covers 48×48 m of near shore & shallows).
      uCausticsCenter.value.copy(uCenters[1].value);

      // Render cascades coarse (3) → fine (0) into their RGBA16F targets (4 tiny 256² fullscreen draws).
      const prevTarget = renderer.getRenderTarget();
      const prevAuto = renderer.autoClear;
      const prevAlpha = renderer.getClearAlpha();
      renderer.getClearColor(prevClear);
      try {
        renderer.autoClear = true;
        for (let c = CASCADES - 1; c >= 0; c--) {
          simQuad.material = simMats[c];
          renderer.setRenderTarget(cascadeRTs[c]);
          simQuad.render(renderer);
        }
        // Render geometric refracted caustics (1 draw into 512² HalfFloat) when enabled and sun is up.
        if (causticsEnabled && sunUp > 0.01) {
          renderer.setRenderTarget(causticsRT);
          renderer.setClearColor(0x000000, 0);
          renderer.clear(true, false, false);
          renderer.autoClear = false;
          renderer.render(causticsScene, causticsCam);
        }
      } finally {
        renderer.setClearColor(prevClear, prevAlpha);
        renderer.autoClear = prevAuto;
        renderer.setRenderTarget(prevTarget);
      }
    },
    pruneMirrors() {
      if (!mirrorBase.__rlUse) return;
      const frame = (mirrorBase.__rlFrame = (mirrorBase.__rlFrame ?? 0) + 1);
      for (const [cam, rt] of mirrorBase.renderTargets) {
        const used = mirrorBase.__rlUse.get(cam) ?? 0;
        if (frame - used > 30) {
          rt.depthTexture?.dispose();
          rt.dispose();
          mirrorBase.renderTargets.delete(cam);
          mirrorBase.__rlUse.delete(cam);
        }
      }
    },
    dispose() {
      clipGeo.dispose();
      material.dispose();
      depthTex.dispose();
      foamTex.dispose();
      for (const rt of cascadeRTs) rt.dispose();
      for (const m of simMats) m.dispose();
      causticsGeo.dispose();
      causticsMat.dispose();
      causticsRT.dispose();
    },
  };
}
