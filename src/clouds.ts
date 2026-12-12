/**
 * Volumetric clouds (Nature plan Batch C + v0.16.0 photorealistic multi-scattering & cirrus overhaul:
 * Nubis 2017, Nubis³, Frostbite/UE5 Hillaire 3-octave multi-scattering, RDR2 atmosphere, Ghost of Tsushima):
 *
 *  - **C1 — Procedural 3D & 2D volumes baked once at startup (zero network downloads):**
 *      • `64³` RGBA8 `Data3DTexture` base shape volume: Perlin-Worley (`R`), medium inverted Worley (`G`),
 *        fine inverted Worley (`B`), and Nubis³ Alligator cellular ridge (`A`).
 *      • `32³` RGBA8 `Data3DTexture` fine detail erosion volume (3-octave Worley + Alligator wisps) sampled at
 *        two scales (`760 m` medium billows + `280 m` micro-cauliflower edge sculpting).
 *      • `256²` RGBA8 tileable Horizon weather map (`R` = cumulus coverage, `G` = anvil/upper layer,
 *        `B` = cloud type stratus→cumulus, `A` = storm/density variation).
 *      • `256²` RG8 domain-warped wind-streaked ice-crystal **cirrus** filament texture (`7.5 km` upper deck).
 *  - **C2 — Spherical-shell adaptive ray-marcher (56 steps + 6-tap light cone):**
 *      • Dynamic curved Earth shell (`R = 6371 km`, user-tunable altitude `800–2400 m` & preset-scaled depth),
 *        conservative scene-depth & below-horizon culling, coarse empty-space leaps, blue-noise ray jitter,
 *        and a 6-tap rising-stride sun light cone (5 local + 1 long-range `1.5 km` cloud-to-cloud shadow tap).
 *      • True **3-octave energy-conserving multi-scattering** (`Σ aⁿ · e^(−bⁿ τ) · P(cos θ, cⁿ g)`) with
 *        properly calibrated physical sun irradiance, electric silver-lining forward scatter, Nubis Beer-Powder
 *        dark-edge sculpting, and sky-matched cool slate-blue (noon) / twilight violet-indigo (sunset) undersides.
 *      • High-altitude `7.5 km` feathery **cirrus** ice-crystal layer catching bright white midday light and
 *        rose-gold / magenta sunset alpenglow behind the 3D cumulus deck.
 *  - **C3 — Quarter-resolution checkerboard march + half-res temporal reprojection:**
 *      • Marches 1 pixel per 2×2 block (`W/4 × H/4` rays/frame) rotating across 4 sub-pixel offsets, resolved
 *        into half-res (`W/2 × H/2`) ping-pong history with direction reprojection and 3×3 neighbourhood clamp.
 *  - **C4/C5 — Cloud shadow map & reflection integration:**
 *      • `256²` top-down cloud transmittance shadow map (`±450 m`) projected onto terrain, plaza, and grass,
 *        plus an 8-step `reflectionDome` (with matching 3-octave multi-scattering + cirrus) shown strictly
 *        during water mirror & IBL probe captures.
 *  - **C6/C7 — Fly-through support, Storm lightning, Cloud Presets & Show → cloud cost.**
 */
import * as THREE from 'three/webgpu';
import {
  abs, Break, clamp, dot, exp, float, floor, Fn, getViewPosition, If, length, Loop, max, min, mix,
  normalize, positionLocal, positionWorld, pow, screenUV, select, smoothstep, sqrt, texture, texture3DLevel, uniform,
  vec2, vec3, vec4,
} from 'three/tsl';
import { blueNoiseNode } from './bluenoise';
import { fx } from './shaderfx';
import { tileFbm } from './tex';

/** TSL node graphs here mix many node types; typed loosely, checked by building them (both backends). */
type N = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const R_EARTH = 6371000.0;
export const CLOUD_BASE = 1350.0;
export const CLOUD_TOP = 4000.0;
const CIRRUS_ALT = 7600.0;
const SHADOW_SPAN = 900.0; // ±450 m around plaza/lake

export interface CloudPresetConfig {
  cloudCoverage: number;
  cloudType: number;
  cloudDensity: number;
  cloudSilver: number;
  cloudCirrus: number;
  cloudAltitude: number;
}

export const CLOUD_PRESETS: Record<string, CloudPresetConfig> = {
  'Fair-weather cumulus':  { cloudCoverage: 0.54, cloudType: 0.76, cloudDensity: 1.15, cloudSilver: 1.35, cloudCirrus: 0.55, cloudAltitude: 1350 },
  'Dramatic sunset':       { cloudCoverage: 0.60, cloudType: 0.74, cloudDensity: 1.25, cloudSilver: 1.75, cloudCirrus: 0.78, cloudAltitude: 1200 },
  'Towering thunderheads': { cloudCoverage: 0.74, cloudType: 0.98, cloudDensity: 1.55, cloudSilver: 1.55, cloudCirrus: 0.55, cloudAltitude: 1100 },
  'Layered stratus':       { cloudCoverage: 0.78, cloudType: 0.16, cloudDensity: 0.95, cloudSilver: 0.95, cloudCirrus: 0.25, cloudAltitude: 1050 },
  'Wispy cirrus':          { cloudCoverage: 0.22, cloudType: 0.38, cloudDensity: 0.75, cloudSilver: 1.25, cloudCirrus: 0.95, cloudAltitude: 1750 },
};

// ---------------------------------------------------------------- CPU procedural 3D/2D volume bakers (deterministic)

function hash3(x: number, y: number, z: number, seed: number): number {
  let n = Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(z, 2147483647) + Math.imul(seed, 1274126177);
  n = (n ^ (n >>> 13)) >>> 0;
  n = Math.imul(n, 1274126177) >>> 0;
  return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
}

/** Tileable 3D value noise on integer period `p`. */
function tileValue3(x: number, y: number, z: number, p: number, seed: number): number {
  const gx = x * p, gy = y * p, gz = z * p;
  const x0 = Math.floor(gx), y0 = Math.floor(gy), z0 = Math.floor(gz);
  const fx = gx - x0, fy = gy - y0, fz = gz - z0;
  const ux = fx * fx * (3 - 2 * fx), uy = fy * fy * (3 - 2 * fy), uz = fz * fz * (3 - 2 * fz);
  const wx0 = ((x0 % p) + p) % p, wx1 = (wx0 + 1) % p;
  const wy0 = ((y0 % p) + p) % p, wy1 = (wy0 + 1) % p;
  const wz0 = ((z0 % p) + p) % p, wz1 = (wz0 + 1) % p;
  const c000 = hash3(wx0, wy0, wz0, seed), c100 = hash3(wx1, wy0, wz0, seed);
  const c010 = hash3(wx0, wy1, wz0, seed), c110 = hash3(wx1, wy1, wz0, seed);
  const c001 = hash3(wx0, wy0, wz1, seed), c101 = hash3(wx1, wy0, wz1, seed);
  const c011 = hash3(wx0, wy1, wz1, seed), c111 = hash3(wx1, wy1, wz1, seed);
  const c00 = c000 + (c100 - c000) * ux, c10 = c010 + (c110 - c010) * ux;
  const c01 = c001 + (c101 - c001) * ux, c11 = c011 + (c111 - c011) * ux;
  const c0 = c00 + (c10 - c00) * uy, c1 = c01 + (c11 - c01) * uy;
  return c0 + (c1 - c0) * uz;
}

/** Tileable 3D fBm Perlin-style value noise. */
function tileFbm3(x: number, y: number, z: number, baseP: number, octaves: number, seed: number): number {
  let sum = 0, amp = 0.5, norm = 0, p = baseP;
  for (let o = 0; o < octaves; o++) {
    sum += amp * tileValue3(x, y, z, p, seed + o * 17);
    norm += amp;
    amp *= 0.5;
    p *= 2;
  }
  return sum / norm;
}

/** Pre-baked jittered cell centres for fast tileable 3D Worley & Alligator evaluation. */
function makeCellGrid(p: number, seed: number): Float32Array {
  const pts = new Float32Array(p * p * p * 3);
  let k = 0;
  for (let z = 0; z < p; z++) {
    for (let y = 0; y < p; y++) {
      for (let x = 0; x < p; x++) {
        pts[k++] = x + 0.12 + 0.76 * hash3(x, y, z, seed);
        pts[k++] = y + 0.12 + 0.76 * hash3(x, y, z, seed + 31);
        pts[k++] = z + 0.12 + 0.76 * hash3(x, y, z, seed + 73);
      }
    }
  }
  return pts;
}

/** Tileable 3D Worley F1 and F2-F1 (Alligator billow ridge) on period `p`. */
function sampleWorley3(x: number, y: number, z: number, p: number, pts: Float32Array): [number, number] {
  const gx = x * p, gy = y * p, gz = z * p;
  const ix = Math.floor(gx), iy = Math.floor(gy), iz = Math.floor(gz);
  let d1 = 9, d2 = 9;
  for (let dz = -1; dz <= 1; dz++) {
    const cz = ((iz + dz) % p + p) % p;
    const oz = (iz + dz) - cz;
    for (let dy = -1; dy <= 1; dy++) {
      const cy = ((iy + dy) % p + p) % p;
      const oy = (iy + dy) - cy;
      for (let dx = -1; dx <= 1; dx++) {
        const cx = ((ix + dx) % p + p) % p;
        const ox = (ix + dx) - cx;
        const base = ((cz * p + cy) * p + cx) * 3;
        const px = pts[base] + ox - gx;
        const py = pts[base + 1] + oy - gy;
        const pz = pts[base + 2] + oz - gz;
        const d = px * px + py * py + pz * pz;
        if (d < d1) { d2 = d1; d1 = d; }
        else if (d < d2) { d2 = d; }
      }
    }
  }
  const f1 = Math.min(1, Math.sqrt(d1));
  const f2 = Math.min(1.5, Math.sqrt(d2));
  return [1 - f1, Math.min(1, Math.max(0, (f2 - f1) * 1.55))];
}

function clamp01(v: number): number { return v < 0 ? 0 : v > 1 ? 1 : v; }
function remapCpu(v: number, lo: number, hi: number, nlo: number, nhi: number): number {
  return nlo + clamp01((v - lo) / (hi - lo)) * (nhi - nlo);
}

/** Bake 64³ RGBA8 base shape volume (Perlin-Worley, med Worley, fine Worley, Nubis³ Alligator). */
function bakeShapeVolume(): THREE.Data3DTexture {
  const S = 64;
  const data = new Uint8Array(S * S * S * 4);
  const g4 = makeCellGrid(4, 11);
  const g8 = makeCellGrid(8, 29);
  const g12 = makeCellGrid(12, 53);
  const g16 = makeCellGrid(16, 97);

  let idx = 0;
  for (let z = 0; z < S; z++) {
    const fz = (z + 0.5) / S;
    for (let y = 0; y < S; y++) {
      const fy = (y + 0.5) / S;
      for (let x = 0; x < S; x++) {
        const fx = (x + 0.5) / S;
        const perlin = tileFbm3(fx, fy, fz, 4, 3, 7);
        const [w4, a4] = sampleWorley3(fx, fy, fz, 4, g4);
        const [w8, a8] = sampleWorley3(fx, fy, fz, 8, g8);
        const [w12, a12] = sampleWorley3(fx, fy, fz, 12, g12);
        const [w16] = sampleWorley3(fx, fy, fz, 16, g16);

        const worleyFbm = w4 * 0.625 + w8 * 0.25 + w16 * 0.125;
        // Cohesive Horizon Perlin-Worley: broad connected cloud domes dilated by Worley lobes (never fragmented pebbles!).
        const pw = clamp01(remapCpu(perlin, (1 - worleyFbm) * 0.78, 1, 0, 1) * 0.72 + worleyFbm * 0.34);
        const medW = clamp01(w8 * 0.65 + w12 * 0.35);
        const fineW = clamp01(w12 * 0.55 + w16 * 0.45);
        // Nubis³ Alligator: inverted cellular ridge billow (F2 - F1) layered across 3 octaves for cauliflower erosion.
        const alli = clamp01(a4 * 0.50 + a8 * 0.33 + a12 * 0.17);

        data[idx++] = Math.round(pw * 255);
        data[idx++] = Math.round(medW * 255);
        data[idx++] = Math.round(fineW * 255);
        data[idx++] = Math.round(alli * 255);
      }
    }
  }
  const tex = new THREE.Data3DTexture(data, S, S, S);
  tex.format = THREE.RGBAFormat;
  tex.type = THREE.UnsignedByteType;
  tex.wrapS = tex.wrapT = tex.wrapR = THREE.RepeatWrapping;
  tex.minFilter = tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  tex.name = 'clouds: 64³ shape volume';
  return tex;
}

/** Bake 32³ RGBA8 fine erosion detail volume (Worley 3-octave in RGB + Nubis³ Alligator in A). */
function bakeDetailVolume(): THREE.Data3DTexture {
  const S = 32;
  const data = new Uint8Array(S * S * S * 4);
  const g4 = makeCellGrid(4, 131);
  const g8 = makeCellGrid(8, 173);
  const g16 = makeCellGrid(16, 211);

  let idx = 0;
  for (let z = 0; z < S; z++) {
    const fz = (z + 0.5) / S;
    for (let y = 0; y < S; y++) {
      const fy = (y + 0.5) / S;
      for (let x = 0; x < S; x++) {
        const fx = (x + 0.5) / S;
        const [w4, a4] = sampleWorley3(fx, fy, fz, 4, g4);
        const [w8, a8] = sampleWorley3(fx, fy, fz, 8, g8);
        const [w16, a16] = sampleWorley3(fx, fy, fz, 16, g16);
        const alli = clamp01(a4 * 0.48 + a8 * 0.34 + a16 * 0.18);
        data[idx++] = Math.round(w4 * 255);
        data[idx++] = Math.round(w8 * 255);
        data[idx++] = Math.round(w16 * 255);
        data[idx++] = Math.round(alli * 255);
      }
    }
  }
  const tex = new THREE.Data3DTexture(data, S, S, S);
  tex.format = THREE.RGBAFormat;
  tex.type = THREE.UnsignedByteType;
  tex.wrapS = tex.wrapT = tex.wrapR = THREE.RepeatWrapping;
  tex.minFilter = tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  tex.name = 'clouds: 32³ detail volume';
  return tex;
}

/** Bake 256² tileable Horizon weather map: R = cohesive cumulus continents, G = high anvil, B = type, A = density. */
function bakeWeatherMap(): THREE.DataTexture {
  const S = 256;
  const data = new Uint8Array(S * S * 4);
  let idx = 0;
  for (let y = 0; y < S; y++) {
    const fy = y / S;
    for (let x = 0; x < S; x++) {
      const fx = x / S;
      // Low-frequency cohesive cloud continents (period 2 & 3) so cumulus builds into huge dramatic mountain-like banks!
      const n1 = tileFbm(fx, fy, 2, 4, 19);
      const n2 = tileFbm(fx + 0.37, fy + 0.61, 4, 4, 47);
      const nType = tileFbm(fx + 0.19, fy + 0.83, 2, 3, 83);
      const nDens = tileFbm(fx + 0.71, fy + 0.23, 3, 3, 127);
      const covA = clamp01(remapCpu(n1, 0.28, 0.72, 0, 1));
      const covB = clamp01(remapCpu(n2, 0.34, 0.78, 0, 1));
      const type = clamp01(remapCpu(nType, 0.22, 0.78, 0, 1));
      const dens = clamp01(0.65 + 0.35 * nDens);
      data[idx++] = Math.round(covA * 255);
      data[idx++] = Math.round(covB * 255);
      data[idx++] = Math.round(type * 255);
      data[idx++] = Math.round(dens * 255);
    }
  }
  const tex = new THREE.DataTexture(data, S, S, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.minFilter = tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  tex.name = 'clouds: 256² weather map';
  return tex;
}

/** Bake 256² tileable wind-streaked feathery ice-crystal cirrus texture (R = sweeping streaks, G = fine mare's tails). */
function bakeCirrusMap(): THREE.DataTexture {
  const S = 256;
  const data = new Uint8Array(S * S * 4);
  let idx = 0;
  for (let y = 0; y < S; y++) {
    const fy = y / S;
    for (let x = 0; x < S; x++) {
      const fx = x / S;
      // Domain-warped high-altitude jet-stream streaks (crisp visible feathered filaments).
      const wx = tileFbm(fx, fy, 2, 3, 241) * 0.26;
      const wy = tileFbm(fx + 0.41, fy + 0.73, 2, 3, 277) * 0.16;
      const sx = fx + wx;
      const sy = fy + wy;
      const ridge1 = 1 - Math.abs(tileFbm(sx * 1.0, sy * 3.0, 2, 4, 313) * 2 - 1);
      const ridge2 = 1 - Math.abs(tileFbm(sx * 2.0 + 0.27, sy * 6.0 + 0.19, 3, 4, 359) * 2 - 1);
      const mask = clamp01(remapCpu(tileFbm(fx + 0.13, fy + 0.59, 2, 3, 401), 0.24, 0.74, 0, 1));
      const broad = clamp01(Math.pow(ridge1, 1.35) * (0.25 + 0.75 * mask));
      const fine = clamp01(Math.pow(ridge2, 1.65) * (0.35 + 0.65 * broad));
      data[idx++] = Math.round(broad * 255);
      data[idx++] = Math.round(fine * 255);
      data[idx++] = Math.round(mask * 255);
      data[idx++] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, S, S, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.minFilter = tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  tex.name = 'clouds: 256² cirrus map';
  return tex;
}

// ---------------------------------------------------------------- shared TSL helpers

const tslRemap = (v: N, lo: N, hi: N, nlo: N, nhi: N): N =>
  nlo.add(clamp(v.sub(lo).div(max(hi.sub(lo), 1e-4)), 0, 1).mul(nhi.sub(nlo)));

/** Henyey-Greenstein phase function (normalised to 1/(4π)). */
const hgPhase = (cosTheta: N, g: N): N => {
  const g2 = g.mul(g);
  return float(1).sub(g2).div(pow(max(float(1).add(g2).sub(g.mul(2).mul(cosTheta)), 1e-4), 1.5).mul(12.56637));
};

/** Ray intersection distances (tNear, tFar) against a sphere of radius `R` centred at `(0, -R_EARTH, 0)`. */
const raySphere = (ro: N, rd: N, radius: N): N => {
  const oc = vec3(ro.x, ro.y.add(R_EARTH), ro.z);
  const b = dot(oc, rd);
  const c = dot(oc, oc).sub(radius.mul(radius));
  const disc = b.mul(b).sub(c);
  const ok = disc.greaterThanEqual(0);
  const s = sqrt(max(disc, 0));
  return select(ok, vec2(b.negate().sub(s), b.negate().add(s)), vec2(-1, -1));
};

// ---------------------------------------------------------------- shared uniforms & system

export interface CloudUniforms {
  time: N;
  wind: N;
  coverage: N;
  type: N;
  density: N;
  silver: N;
  cirrus: N;
  baseAlt: N;
  topAlt: N;
  /** 0 = Horizon (Nubis), 1 = RDR2, 2 = Ghost. */
  phaseMode: N;
  /** 0 = Alligator (Nubis³), 1 = Perlin-Worley. */
  noiseMode: N;
  rain: N;
  night: N;
  sunDir: N;
  sunCol: N;
  skyTop: N;
  skyShadow: N;
  skyHoriz: N;
  cirrusCol: N;
  /** World-space flash burst position/intensity for storm lightning (C7). */
  lightning: N;
  shadowsOn: N;
  shadowCenter: N;
  enabled: N;
}

export interface CloudUpdateOpts {
  volumetric: boolean;
  coverage: number;
  type: number;
  density?: number;
  silver?: number;
  cirrus?: number;
  altitude?: number;
  phase: string;
  noise: string;
  shadows: boolean;
}

export interface CloudSystem {
  uniforms: CloudUniforms;
  shapeTex: THREE.Data3DTexture;
  detailTex: THREE.Data3DTexture;
  weatherTex: THREE.DataTexture;
  cirrusTex: THREE.DataTexture;
  shadowTexture: THREE.Texture;
  /** Lightweight 8-step volumetric cloud dome shown ONLY during water mirror & IBL probe captures. */
  reflectionDome: THREE.Mesh;
  /** Sample cloud density at world position `p` (explicit LOD 0, WGSL-uniform). */
  sampleDensity(p: N, withDetail: boolean): N;
  /** Evaluate high-altitude 7.5 km feathery ice-crystal cirrus layer along `(ro, rd)`. */
  sampleCirrus(ro: N, rd: N): N;
  /** Update uniforms, storm lightning, and refresh the 256² top-down cloud shadow map when needed. */
  update(
    renderer: THREE.WebGPURenderer,
    camera: THREE.Camera,
    time: number,
    wind: number,
    rain: number,
    sunDir: THREE.Vector3,
    sunColor: THREE.Color,
    night: number,
    opts: CloudUpdateOpts,
  ): void;
  /** Attach drifting cloud shadows to terrain, plaza, or grass via shaderfx. */
  addShadowsTo(material: THREE.NodeMaterial): void;
  dispose(): void;
}

const cloudQuad = new THREE.QuadMesh(new THREE.NodeMaterial());
let cloudState = undefined as unknown as THREE.RendererUtils.RendererState;

/** Build the shared cloud volumes, shadow map, reflection dome, and TSL density sampler. */
export function buildCloudSystem(scene: THREE.Scene): CloudSystem {
  const shapeTex = bakeShapeVolume();
  const detailTex = bakeDetailVolume();
  const weatherTex = bakeWeatherMap();
  const cirrusTex = bakeCirrusMap();
  const weatherNode = texture(weatherTex);
  const cirrusNode = texture(cirrusTex);

  const u: CloudUniforms = {
    time: uniform(0),
    wind: uniform(1),
    coverage: uniform(0.48),
    type: uniform(0.72),
    density: uniform(1.25),
    silver: uniform(1.25),
    cirrus: uniform(0.45),
    baseAlt: uniform(CLOUD_BASE),
    topAlt: uniform(CLOUD_TOP),
    phaseMode: uniform(0),
    noiseMode: uniform(0),
    rain: uniform(0.35),
    night: uniform(0),
    sunDir: uniform(new THREE.Vector3(0.5, 0.3, 0.8)),
    sunCol: uniform(new THREE.Color(1, 0.85, 0.65)),
    skyTop: uniform(new THREE.Color(0.28, 0.50, 0.88)),
    skyShadow: uniform(new THREE.Color(0.26, 0.36, 0.54)),
    skyHoriz: uniform(new THREE.Color(0.85, 0.62, 0.42)),
    cirrusCol: uniform(new THREE.Color(1.0, 0.96, 0.92)),
    lightning: uniform(new THREE.Vector4(0, 2200, 1200, 0)),
    shadowsOn: uniform(1),
    shadowCenter: uniform(new THREE.Vector2(0, 0)),
    enabled: uniform(1),
  };

  /**
   * Horizon 2017 + Nubis³ density evaluator at world position `p`:
   * Uses flat condensation base (LCL), tall rounded cauliflower towers, and 2-stage Worley/Alligator detail
   * erosion (`760 m` medium billows + `280 m` micro-cauliflower edges) so sunlit edges look crisp & photographic.
   */
  const sampleDensity = (p: N, withDetail: boolean): N => Fn(() => {
    const radial = length(vec3(p.x, p.y.add(R_EARTH), p.z)).sub(R_EARTH);
    const thickness = max(u.topAlt.sub(u.baseAlt), float(600.0));
    const h = clamp(radial.sub(u.baseAlt).div(thickness), 0, 1).toVar();

    // Wind-driven drift & altitude shear (tall towers lean gracefully downwind).
    const drift = u.time.mul(u.wind.mul(16.0).add(5.0));
    const windDir = vec2(0.82, 0.57);
    const skew = windDir.mul(h.mul(540.0));
    const wPos = p.xz.add(skew).sub(windDir.mul(drift));
    const wUv = wPos.div(14500.0).add(0.5);
    const weather = weatherNode.sample(wUv).level(float(0)).toVar();

    // Cohesive cloud banks separated by clear sky lanes + anvil spread near tower tops.
    const covBase = max(weather.r, weather.g.mul(0.62));
    const covCtrl = clamp(u.coverage.mul(1.36).sub(0.14).add(covBase.sub(0.42).mul(0.95)), 0, 1).toVar();
    const cType = clamp(mix(weather.b, u.type, 0.80), 0, 1).toVar();

    // Crisp flat condensation base (LCL: 0.01→0.09) + rounded towering dome by cloud type (stratus → cumulonimbus).
    const topH = mix(float(0.32), float(0.98), cType);
    const baseFlat = smoothstep(0.01, 0.09, h);
    const domeTop = float(1.0).sub(smoothstep(topH.mul(0.58), topH, h));
    const hGrad = baseFlat.mul(domeTop).toVar();
    const anvil = smoothstep(0.64, 0.90, h).mul(smoothstep(0.58, 1.0, cType)).mul(0.28);
    const cov = clamp(covCtrl.add(anvil), 0, 1).toVar();

    const out = float(0).toVar();
    const rough = cov.mul(hGrad);
    If(rough.greaterThan(0.010), () => {
      // Broad cohesive macro 3D shape (~6.4 km tile so cumulus towers form massive mountain-like cloud banks, not pebbles!).
      const baseUvw = vec3(
        p.x.add(skew.x).sub(windDir.x.mul(drift)).div(6400.0),
        h.mul(0.85),
        p.z.add(skew.y).sub(windDir.y.mul(drift)).div(6400.0),
      );
      const shape = texture3DLevel(shapeTex, baseUvw, float(0)).toVar();
      // Keep macro shape cohesive (Perlin-Worley dominant); let fine Worley/Alligator carve crisp cauliflower billows!
      const baseFbm = select(
        u.noiseMode.lessThan(0.5),
        shape.r.mul(0.84).add(shape.a.mul(0.16)),
        shape.r.mul(0.78).add(shape.g.mul(0.15)).add(shape.b.mul(0.07)),
      );
      const baseCloud = tslRemap(baseFbm, float(1).sub(cov).mul(0.88), float(1), float(0), float(1)).mul(hGrad).toVar();

      // Physical cloud extinction (~0.045–0.075 m⁻¹): solid opaque cores WITHOUT saturating the 6-tap sun cone to 0!
      const densScale = weather.a.mul(u.density).mul(float(0.046).add(u.rain.mul(0.014)));

      if (withDetail) {
        If(baseCloud.greaterThan(0.004), () => {
          // Stage 1 detail erosion (~920 m bold cauliflower billows).
          const detUvw1 = vec3(
            p.x.sub(windDir.x.mul(drift.mul(1.22))).div(920.0),
            p.y.sub(u.baseAlt).div(920.0).add(u.time.mul(0.007)),
            p.z.sub(windDir.y.mul(drift.mul(1.22))).div(920.0),
          );
          const det1 = texture3DLevel(detailTex, detUvw1, float(0)).toVar();
          const detFbm1 = select(
            u.noiseMode.lessThan(0.5),
            det1.a.mul(0.58).add(det1.g.mul(0.26)).add(det1.b.mul(0.16)),
            det1.r.mul(0.60).add(det1.g.mul(0.26)).add(det1.b.mul(0.14)),
          );
          const detMod1 = mix(detFbm1, float(1).sub(detFbm1), clamp(h.mul(3.2), 0, 1));
          const eroded1 = tslRemap(baseCloud, detMod1.mul(0.38), float(1), float(0), float(1)).toVar();

          // Stage 2 micro-cauliflower edge sculpting (~320 m crisp tufts right along sunlit cloud rims!).
          If(eroded1.greaterThan(0.003).and(eroded1.lessThan(0.58)), () => {
            const detUvw2 = vec3(
              p.x.sub(windDir.x.mul(drift.mul(1.45))).div(320.0),
              p.y.sub(u.baseAlt).div(320.0),
              p.z.sub(windDir.y.mul(drift.mul(1.45))).div(320.0),
            );
            const det2 = texture3DLevel(detailTex, detUvw2, float(0));
            const micro = select(u.noiseMode.lessThan(0.5), det2.a, det2.b);
            const microMod = mix(micro, float(1).sub(micro), clamp(h.mul(2.4), 0, 1));
            eroded1.assign(tslRemap(eroded1, microMod.mul(0.24), float(1), float(0), float(1)));
          });

          out.assign(eroded1.mul(densScale));
        });
      } else {
        out.assign(baseCloud.mul(densScale).mul(0.84));
      }
    });
    return out;
  })();

  /** High-altitude 7.5 km feathery ice-crystal cirrus layer: returns `vec4(radianceRgb, alpha)`. */
  const sampleCirrus = (ro: N, rd: N): N => Fn(() => {
    const res = vec4(0, 0, 0, 0).toVar();
    If(u.cirrus.greaterThan(0.01).and(rd.y.greaterThan(0.015)), () => {
      const tCir = raySphere(ro, rd, float(R_EARTH + CIRRUS_ALT)).y;
      const pCir = ro.add(rd.mul(tCir));
      const drift = u.time.mul(u.wind.mul(12.0).add(4.0));
      const cUv1 = pCir.xz.sub(vec2(0.82, 0.57).mul(drift)).div(20000.0).add(0.5);
      const cUv2 = pCir.xz.sub(vec2(0.74, 0.67).mul(drift.mul(1.3))).div(9200.0).add(vec2(0.31, 0.67));
      const s1 = cirrusNode.sample(cUv1).level(float(0));
      const s2 = cirrusNode.sample(cUv2).level(float(0));
      const rawWisp = s1.r.mul(0.60).add(s1.g.mul(0.45)).add(s2.g.mul(0.42));
      const wisp = smoothstep(float(0.44).sub(u.cirrus.mul(0.26)), float(0.92).sub(u.cirrus.mul(0.18)), rawWisp);
      const horizFade = smoothstep(0.015, 0.16, rd.y);
      const alpha = clamp(wisp.mul(u.cirrus).mul(0.82), 0, 0.80).mul(horizFade);
      const cosT = max(dot(rd, u.sunDir), 0);
      const halo = pow(cosT, 5.0).mul(0.65).add(pow(cosT, 22.0).mul(1.15)).mul(u.silver.mul(0.65));
      const sunUp = smoothstep(-0.08, 0.14, u.sunDir.y).mul(float(1).sub(u.night));
      const lit = u.cirrusCol.mul(float(1.45).add(halo.mul(sunUp))).mul(float(1).sub(u.night.mul(0.86)));
      res.assign(vec4(lit.mul(alpha), alpha));
    });
    return res;
  })();

  // ---- C5: 256² top-down cloud shadow transmittance map (±450 m around plaza/lake)
  const shadowRT = new THREE.RenderTarget(256, 256, {
    type: THREE.UnsignedByteType,
    depthBuffer: false,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
  });
  shadowRT.texture.generateMipmaps = false;
  shadowRT.texture.name = 'clouds: shadow map';
  const shadowTexNode = texture(shadowRT.texture);

  const shadowMat = new THREE.NodeMaterial();
  shadowMat.fragmentNode = Fn(() => {
    const puv = screenUV.toVar();
    const wx = puv.x.sub(0.5).mul(SHADOW_SPAN).add(u.shadowCenter.x);
    const wz = puv.y.sub(0.5).mul(SHADOW_SPAN).add(u.shadowCenter.y);
    const midAlt = mix(u.baseAlt, u.topAlt, 0.34);
    const sunY = max(u.sunDir.y, 0.16);
    const projDist = midAlt.div(sunY);
    const cx = wx.add(u.sunDir.x.mul(projDist));
    const cz = wz.add(u.sunDir.z.mul(projDist));
    const d0 = sampleDensity(vec3(cx, mix(u.baseAlt, u.topAlt, 0.22), cz), false);
    const d1 = sampleDensity(vec3(cx.add(u.sunDir.x.mul(260.0)), mix(u.baseAlt, u.topAlt, 0.52), cz.add(u.sunDir.z.mul(260.0))), false);
    const optical = d0.add(d1).mul(220.0);
    const trans = mix(float(0.36), float(1.0), exp(optical.negate()));
    const sunFade = smoothstep(-0.02, 0.12, u.sunDir.y).mul(float(1).sub(u.night));
    const finalShadow = mix(float(1.0), trans, sunFade);
    return vec4(finalShadow, finalShadow, finalShadow, 1);
  })();

  // ---- C5: Lightweight 10-step reflection dome for water mirror & IBL probe captures (hidden from main camera)
  const reflMat = new THREE.NodeMaterial();
  reflMat.side = THREE.BackSide;
  reflMat.transparent = true;
  reflMat.depthWrite = false;
  reflMat.fog = false;
  reflMat.name = 'clouds: reflection dome';
  reflMat.outputNode = Fn(() => {
    const rd = normalize(positionLocal).toVar();
    const out = vec4(0, 0, 0, 0).toVar();
    If(rd.y.greaterThan(0.015).and(u.enabled.greaterThan(0.5)), () => {
      const ro = vec3(0, 20, 0);
      const t0 = raySphere(ro, rd, u.baseAlt.add(R_EARTH)).y;
      const t1 = raySphere(ro, rd, u.topAlt.add(R_EARTH)).y;
      const dist = min(t1.sub(t0), float(18000.0)).toVar();
      const stepL = dist.div(10.0).toVar();
      const cosT = dot(rd, u.sunDir);
      const p0 = hgPhase(cosT, float(0.76)).mul(12.56637);
      const p1 = hgPhase(cosT, float(0.38)).mul(12.56637);
      const sunUp = smoothstep(-0.04, 0.14, u.sunDir.y).mul(float(1).sub(u.night));
      const trans = float(1).toVar();
      const scat = vec3(0).toVar();
      const thick = max(u.topAlt.sub(u.baseAlt), float(600.0));
      Loop(10, ({ i }: { i: N }) => {
        const t = t0.add(float(i).add(0.5).mul(stepL));
        const p = ro.add(rd.mul(t));
        const d = sampleDensity(p, false).toVar();
        If(d.greaterThan(0.0005), () => {
          const sunD = sampleDensity(p.add(u.sunDir.mul(440.0)), false).mul(460.0);
          const ms = exp(sunD.negate().mul(1.2)).mul(p0.mul(0.85))
            .add(exp(sunD.negate().mul(0.36)).mul(p1.mul(0.62)))
            .add(exp(sunD.negate().mul(0.12)).mul(0.34));
          const hFrac = clamp(p.y.sub(u.baseAlt).div(thick), 0, 1);
          const amb = mix(u.skyShadow, u.skyTop.mul(0.82).add(u.skyHoriz.mul(0.28)), smoothstep(0.0, 0.78, hFrac));
          const lum = u.sunCol.mul(ms).mul(mix(float(0.15), float(1.45), sunUp)).add(amb.mul(0.72));
          const segT = exp(d.mul(stepL).negate());
          scat.addAssign(trans.mul(lum).mul(float(1).sub(segT)));
          trans.mulAssign(segT);
        });
      });
      // Include high-altitude cirrus streaks in lake & probe reflections!
      const cir = sampleCirrus(ro, rd);
      scat.addAssign(cir.rgb.mul(trans));
      trans.mulAssign(float(1).sub(cir.a));

      const horizFade = smoothstep(0.015, 0.14, rd.y);
      const alpha = float(1).sub(trans).mul(horizFade);
      out.assign(vec4(scat.mul(horizFade), alpha));
    });
    return out;
  })();
  const reflectionDome = new THREE.Mesh(new THREE.SphereGeometry(4200, 24, 12), reflMat);
  reflectionDome.layers.set(1); // NO_DEPTH layer
  reflectionDome.visible = false; // toggled on strictly during mirror & probe captures
  reflectionDome.frustumCulled = false;
  reflectionDome.name = 'clouds: reflection dome';
  scene.add(reflectionDome);

  let lastShadowUpdate = -10;
  let lastShadowCov = -1;
  let lastShadowType = -1;
  let lastShadowAlt = -1;
  const lastShadowSun = new THREE.Vector3(0, -1, 0);
  const skyTopCol = new THREE.Color();
  const skyShadowCol = new THREE.Color();
  const skyHorizCol = new THREE.Color();
  const cirrusCol = new THREE.Color();
  const sunLitCol = new THREE.Color();
  let lightningTimer = 0;

  return {
    uniforms: u,
    shapeTex,
    detailTex,
    weatherTex,
    cirrusTex,
    shadowTexture: shadowRT.texture,
    reflectionDome,
    sampleDensity,
    sampleCirrus,
    update(renderer, camera, time, wind, rain, sunDir, sunColor, night, opts) {
      const baseAlt = opts.altitude ?? CLOUD_BASE;
      // Tall thunderheads grow deeper vertically; flat stratus stays sleek.
      const layerDepth = 1550 + opts.type * 1950;
      u.time.value = time;
      u.wind.value = wind;
      u.rain.value = rain;
      u.night.value = night;
      u.sunDir.value.copy(sunDir);
      u.enabled.value = opts.volumetric ? 1 : 0;
      u.coverage.value = opts.coverage;
      u.type.value = opts.type;
      u.density.value = opts.density ?? 1.25;
      u.silver.value = opts.silver ?? 1.25;
      u.cirrus.value = opts.cirrus ?? 0.45;
      u.baseAlt.value = baseAlt;
      u.topAlt.value = baseAlt + layerDepth;
      u.phaseMode.value = opts.phase === 'RDR2' ? 1 : opts.phase === 'Ghost' ? 2 : 0;
      u.noiseMode.value = opts.noise === 'Perlin-Worley' ? 1 : 0;
      u.shadowsOn.value = opts.volumetric && opts.shadows ? 1 : 0;

      // Photorealistic atmospheric lighting palette (matched to real alpine cumulus & golden-hour sunset photography):
      // - Midday: blazing creamy-white sunlit tops + crisp cool slate-blue shadowed undersides.
      // - Golden hour / sunset: fiery molten amber-gold rims + deep twilight lavender-indigo undersides + rose-gold cirrus.
      // - Night: subtle silver-blue moonlit edges over deep midnight indigo.
      const el = sunDir.y;
      const golden = Math.max(0, 1 - Math.abs(el - 0.06) / 0.24) * (1 - night);
      const day = Math.max(0, Math.min(1, (el - 0.04) / 0.30)) * (1 - night);

      // Sun direct tint: crisp pure warm-white at midday, molten amber-gold at golden hour
      sunLitCol.copy(sunColor);
      if (day > 0.01) sunLitCol.lerp(new THREE.Color(1.06, 1.03, 0.98), day * 0.62);
      if (golden > 0.01) sunLitCol.lerp(new THREE.Color(1.45, 0.72, 0.30), golden * 0.72);
      if (night > 0.3) sunLitCol.lerp(new THREE.Color(0.26, 0.34, 0.56), night);
      u.sunCol.value.copy(sunLitCol);

      // Zenith skylight (illuminates top-facing shadowed cloud domes)
      skyTopCol.setRGB(0.28, 0.52, 0.92).lerp(new THREE.Color(0.32, 0.30, 0.56), golden * 0.78);
      if (night > 0.3) skyTopCol.lerp(new THREE.Color(0.035, 0.055, 0.12), night);
      u.skyTop.value.copy(skyTopCol);

      // Underside shadow ambient: cool slate-blue at noon, rich plum/violet-indigo at sunset (never muddy brown!)
      skyShadowCol.setRGB(0.25, 0.35, 0.52).lerp(new THREE.Color(0.22, 0.17, 0.30), golden * 0.85);
      // Stormy rain clouds deepen underside contrast further
      skyShadowCol.multiplyScalar(1 - rain * 0.24);
      if (night > 0.3) skyShadowCol.lerp(new THREE.Color(0.018, 0.026, 0.055), night);
      u.skyShadow.value.copy(skyShadowCol);

      // Horizon aerial-perspective tint
      skyHorizCol.setRGB(0.56, 0.74, 0.96).lerp(new THREE.Color(1.08, 0.58, 0.32), golden * 0.88);
      if (night > 0.3) skyHorizCol.lerp(new THREE.Color(0.04, 0.06, 0.12), night);
      u.skyHoriz.value.copy(skyHorizCol);

      // High-altitude 7.5 km cirrus tint: pure snowy white at midday, luminous rose-peach/coral alpenglow at sunset!
      cirrusCol.setRGB(1.02, 1.02, 1.05).lerp(new THREE.Color(1.38, 0.72, 0.58), golden * 0.88);
      if (night > 0.3) cirrusCol.lerp(new THREE.Color(0.14, 0.19, 0.32), night);
      u.cirrusCol.value.copy(cirrusCol);

      // C7: Subtle occasional distant storm lightning flashes when rain & cloud cover are both stormy.
      if (opts.volumetric && rain > 0.68 && opts.coverage > 0.62) {
        lightningTimer -= 1 / 60;
        if (lightningTimer <= 0) {
          const seed = Math.sin(time * 17.3) * 43758.5453;
          const ang = (seed - Math.floor(seed)) * Math.PI * 2;
          const dist = 2400 + ((Math.sin(time * 31.7) * 0.5 + 0.5) * 3200);
          u.lightning.value.set(Math.cos(ang) * dist, baseAlt + layerDepth * 0.45, Math.sin(ang) * dist, 1.0);
          lightningTimer = 3.2 + (Math.sin(time * 5.3) * 0.5 + 0.5) * 5.5;
        } else {
          u.lightning.value.w *= 0.84;
        }
      } else {
        u.lightning.value.w = 0;
      }

      // Refresh the 256² cloud shadow map at ~15 Hz (or immediately on parameter/sun changes) — zero scene draws.
      const needShadow = opts.volumetric && opts.shadows && (
        time - lastShadowUpdate > 0.066 ||
        Math.abs(opts.coverage - lastShadowCov) > 0.005 ||
        Math.abs(opts.type - lastShadowType) > 0.005 ||
        Math.abs(baseAlt - lastShadowAlt) > 10 ||
        sunDir.distanceTo(lastShadowSun) > 0.008
      );
      if (needShadow) {
        lastShadowUpdate = time;
        lastShadowCov = opts.coverage;
        lastShadowType = opts.type;
        lastShadowAlt = baseAlt;
        lastShadowSun.copy(sunDir);
        const texel = SHADOW_SPAN / 256;
        u.shadowCenter.value.set(
          Math.round(camera.position.x / texel) * texel,
          Math.round(camera.position.z / texel) * texel,
        );
        cloudState = THREE.RendererUtils.resetRendererState(renderer as unknown as THREE.Renderer, cloudState);
        renderer.autoClear = false;
        cloudQuad.material = shadowMat;
        renderer.setRenderTarget(shadowRT);
        cloudQuad.render(renderer);
        THREE.RendererUtils.restoreRendererState(renderer, cloudState);
      }
    },
    addShadowsTo(material) {
      const cShadow = Fn(() => {
        const out = float(1).toVar();
        If(u.shadowsOn.greaterThan(0.5), () => {
          const suv = vec2(
            positionWorld.x.sub(u.shadowCenter.x).div(SHADOW_SPAN).add(0.5),
            positionWorld.z.sub(u.shadowCenter.y).div(SHADOW_SPAN).add(0.5),
          ).toVar();
          const inside = suv.x.greaterThanEqual(0).and(suv.y.greaterThanEqual(0)).and(suv.x.lessThanEqual(1)).and(suv.y.lessThanEqual(1));
          const s = select(inside, shadowTexNode.sample(clamp(suv, 0, 1)).level(float(0)).r, float(1));
          const edge = smoothstep(0.0, 0.08, min(min(suv.x, float(1).sub(suv.x)), min(suv.y, float(1).sub(suv.y))));
          out.assign(mix(float(1), s, edge));
        });
        return out;
      })().toVar('cloudShadow');
      fx(material).add({
        id: 'cloud-shadow',
        slots: {
          color: (prev) => prev.mul(cShadow),
        },
      });
    },
    dispose() {
      shapeTex.dispose();
      detailTex.dispose();
      weatherTex.dispose();
      cirrusTex.dispose();
      shadowRT.dispose();
      shadowMat.dispose();
      reflectionDome.geometry.dispose();
      reflMat.dispose();
    },
  };
}

// ---------------------------------------------------------------- C2 + C3: Quarter-res checkerboard march + temporal reprojection node

export interface CloudPostUniforms {
  projInv: N;
  camWorld: N;
  camPos: N;
}

/**
 * Quarter-resolution (`W/4 × H/4`) checkerboard volumetric cloud march resolved into a half-resolution
 * (`W/2 × H/2`) ping-pong temporal reprojection target.
 * Outputs `vec4(inScatterRgb, transmittance)` — or a step-cost heat map when `debugCost` is enabled.
 */
export class VolumetricCloudsNode extends THREE.TempNode {
  static get type(): string { return 'VolumetricCloudsNode'; }

  readonly prevViewProj = uniform(new THREE.Matrix4());
  private readonly marchRT: THREE.RenderTarget;
  private readonly histRTs: [THREE.RenderTarget, THREE.RenderTarget];
  private readonly marchMat = new THREE.NodeMaterial();
  private readonly resolveMat = new THREE.NodeMaterial();
  private readonly marchTex: N;
  private readonly histTex: N;
  private readonly outTex: N;
  private readonly uSubOffset = uniform(new THREE.Vector2(0, 0));
  private readonly uValid = uniform(0);
  private readonly uHalfRes = uniform(new THREE.Vector2(1, 1));
  private readonly uQuarterTexel = uniform(new THREE.Vector2(1, 1));
  private readonly uDebugCost = uniform(0);
  private readonly size = new THREE.Vector2();
  private cur = 0;
  private frameIdx = 0;
  private lastW = 0;
  private lastH = 0;

  private built = false;

  constructor(
    private readonly clouds: CloudSystem,
    private readonly depthTex: N,
    private readonly pu: CloudPostUniforms,
    debugCost = false,
    private readonly depthZero = false,
  ) {
    super('vec4');
    const makeRt = (name: string) => {
      const rt = new THREE.RenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
      rt.texture.minFilter = rt.texture.magFilter = THREE.LinearFilter;
      rt.texture.generateMipmaps = false;
      rt.texture.name = name;
      return rt;
    };
    this.marchRT = makeRt('clouds: quarter march');
    this.histRTs = [makeRt('clouds: history A'), makeRt('clouds: history B')];
    this.marchTex = texture(this.marchRT.texture, screenUV);
    this.histTex = texture(this.histRTs[0].texture, screenUV);
    this.outTex = texture(this.histRTs[0].texture, screenUV);
    this.uDebugCost.value = debugCost ? 1 : 0;
    this.updateBeforeType = depthZero ? THREE.NodeUpdateType.NONE : THREE.NodeUpdateType.FRAME;
    if (depthZero) this.buildMaterials();
  }

  reset(): void { this.uValid.value = 0; }

  /** Execute quarter-res march + half-res temporal resolve at nesting depth 0 (called from post.render()). */
  render(renderer: THREE.Renderer): void {
    if (!this.built) this.buildMaterials();
    cloudState = THREE.RendererUtils.resetRendererState(renderer, cloudState);
    renderer.getDrawingBufferSize(this.size);
    // Sharper 0.75× resolve with 2×2 checkerboard march (0.375×) = 2.25× crisper cauliflower edges!
    const hw = Math.max(2, Math.round(this.size.x * 0.75));
    const hh = Math.max(2, Math.round(this.size.y * 0.75));
    const qw = Math.max(1, Math.ceil(hw * 0.5));
    const qh = Math.max(1, Math.ceil(hh * 0.5));
    if (hw !== this.lastW || hh !== this.lastH) {
      this.lastW = hw;
      this.lastH = hh;
      this.marchRT.setSize(qw, qh);
      this.histRTs[0].setSize(hw, hh);
      this.histRTs[1].setSize(hw, hh);
      this.uHalfRes.value.set(hw, hh);
      this.uQuarterTexel.value.set(1 / qw, 1 / qh);
      this.uValid.value = 0;
    }

    const fi = this.frameIdx & 3;
    this.uSubOffset.value.set(fi === 1 || fi === 2 ? 1 : 0, fi === 1 || fi === 3 ? 1 : 0);
    this.frameIdx++;

    renderer.autoClear = false;
    // Pass 1: quarter-resolution checkerboard volumetric march (1/16th of full-screen pixels).
    cloudQuad.material = this.marchMat;
    renderer.setRenderTarget(this.marchRT);
    cloudQuad.render(renderer);

    // Pass 2: half-resolution temporal reprojection & checkerboard fill.
    const prev = this.cur, next = 1 - this.cur;
    this.histTex.value = this.histRTs[prev].texture;
    cloudQuad.material = this.resolveMat;
    renderer.setRenderTarget(this.histRTs[next]);
    cloudQuad.render(renderer);
    this.cur = next;
    this.outTex.value = this.histRTs[next].texture;
    this.uValid.value = 1;

    THREE.RendererUtils.restoreRendererState(renderer, cloudState);
  }

  updateBefore(frame: THREE.NodeFrame): undefined {
    if (!this.depthZero) this.render(frame.renderer as THREE.Renderer);
    return undefined;
  }

  setup(): N {
    if (!this.built) this.buildMaterials();
    return this.outTex;
  }

  private buildMaterials(): void {
    this.built = true;
    const u = this.clouds.uniforms;

    // ---- Pass 1: quarter-res checkerboard ray-march (56 adaptive steps + 6-tap light cone + 3-octave MS + cirrus)
    this.marchMat.fragmentNode = Fn(() => {
      // Rotate sub-pixel offset across the 2×2 block in half-res space: (0,0) → (1,1) → (1,0) → (0,1).
      const qCoord = floor(screenUV.mul(vec2(this.uHalfRes.x.mul(0.5), this.uHalfRes.y.mul(0.5))));
      const hCoord = qCoord.mul(2).add(this.uSubOffset).add(0.5);
      const suv = clamp(hCoord.div(this.uHalfRes), 0.001, 0.999);

      // Conservative scene-depth check: skip pixels occluded by terrain/trees (unless flying inside the cloud deck).
      const d0 = this.depthTex.sample(suv).r.toVar();
      const vpFar = getViewPosition(suv, float(0.9999), this.pu.projInv);
      const wpFar = this.pu.camWorld.mul(vec4(vpFar, 1)).xyz;
      const rd = normalize(wpFar.sub(this.pu.camPos)).toVar();
      const ro = this.pu.camPos.toVar();

      const camInside = ro.y.greaterThan(u.baseAlt.sub(120.0));
      const isSky = d0.greaterThanEqual(0.9995);
      const maxSceneDist = float(1.0e6).toVar();
      If(isSky.not(), () => {
        const vpObj = getViewPosition(suv, d0, this.pu.projInv);
        maxSceneDist.assign(length(vpObj));
      });

      const scat = vec3(0).toVar();
      const trans = float(1).toVar();
      const stepCost = float(0).toVar();
      const weightedDist = float(0).toVar();
      const weightSum = float(0).toVar();

      const jitter = blueNoiseNode().toVar();

      const canHit = (isSky.or(camInside)).and(rd.y.greaterThan(0.004).or(camInside));
      If(canHit, () => {
        const hitInner = raySphere(ro, rd, u.baseAlt.add(R_EARTH)).toVar();
        const hitOuter = raySphere(ro, rd, u.topAlt.add(R_EARTH)).toVar();

        const tStart = float(0).toVar();
        const tEnd = float(0).toVar();
        If(ro.y.lessThan(u.baseAlt), () => {
          tStart.assign(max(hitInner.y, 0));
          tEnd.assign(max(hitOuter.y, tStart));
        }).ElseIf(ro.y.greaterThan(u.topAlt), () => {
          tStart.assign(max(hitOuter.x, 0));
          tEnd.assign(select(hitInner.x.greaterThan(0), hitInner.x, hitOuter.y));
        }).Else(() => {
          tStart.assign(float(12.0));
          tEnd.assign(select(hitInner.x.greaterThan(0), hitInner.x, hitOuter.y));
        });

        tEnd.assign(min(tEnd, min(tStart.add(26000.0), maxSceneDist)));
        const marchLen = tEnd.sub(tStart).toVar();

        If(marchLen.greaterThan(25.0), () => {
          const STEPS = 56;
          const baseStep = clamp(marchLen.div(STEPS), float(20.0), float(340.0)).toVar();
          const t = tStart.add(baseStep.mul(jitter)).toVar();

          // 3-octave multi-scattering phase terms (normalized × 4π so irradiance is in intuitive physical units!)
          const cosT = dot(rd, u.sunDir).toVar();
          const hg0 = hgPhase(cosT, float(0.80)).mul(12.56637).toVar();       // sharp forward peak (silver lining)
          const hgSilver = hgPhase(cosT, float(0.91)).mul(12.56637).toVar();  // razor-bright electric rim
          const hg1 = hgPhase(cosT, float(0.42)).mul(12.56637).toVar();       // 2nd-bounce creamy wrap
          const hg2 = hgPhase(cosT, float(0.10)).mul(12.56637).toVar();       // deep isotropic internal bounce
          const hgBack = hgPhase(cosT, float(-0.28)).mul(12.56637).toVar();   // crisp backlit-opposite highlight

          const p0Horizon = max(hg0, hgSilver.mul(0.45).mul(u.silver)).mul(0.55).add(hgBack.mul(0.32)).toVar();
          const p0Rdr2 = mix(hg0, max(hgBack, float(0.55)), float(0.35)).toVar();
          const sunUp = smoothstep(-0.05, 0.14, u.sunDir.y).mul(float(1).sub(u.night)).toVar();
          const thick = max(u.topAlt.sub(u.baseAlt), float(600.0)).toVar();

          const inCloud = float(0).toVar();
          const emptyRun = float(0).toVar();

          Loop(STEPS, () => {
            If(t.greaterThan(tEnd).or(trans.lessThan(0.015)), () => { Break(); });
            const p = ro.add(rd.mul(t)).toVar();
            const dens = float(0).toVar();
            If(inCloud.greaterThan(0.5), () => {
              dens.assign(this.clouds.sampleDensity(p, true));
              stepCost.addAssign(1.0);
            }).Else(() => {
              dens.assign(this.clouds.sampleDensity(p, false));
              stepCost.addAssign(0.42);
            });

            If(dens.greaterThan(0.0006), () => {
              const refinedDens = dens.toVar();
              If(inCloud.lessThan(0.5), () => {
                inCloud.assign(1);
                t.subAssign(baseStep.mul(0.55));
                refinedDens.assign(this.clouds.sampleDensity(ro.add(rd.mul(t)), true));
                stepCost.addAssign(0.8);
              });
              emptyRun.assign(0);

              If(refinedDens.greaterThan(0.0004), () => {
                const stepNow = baseStep.mul(select(camInside, float(0.62), float(0.92))).toVar();
                const pNow = ro.add(rd.mul(t));

                // 6-tap sun light cone calibrated to optical depth [0..6]: 5 rising-stride local taps + 1 macro 1.5 km tap!
                // Scaled by 0.28 effective scattering extinction so sunlit cauliflower tops stay blazing pure white!
                const sunOD = float(0).toVar();
                const lStep = float(42.0).toVar();
                Loop(5, ({ i: li }: { i: N }) => {
                  const lp = pNow.add(u.sunDir.mul(lStep.mul(float(li).add(0.55))));
                  sunOD.addAssign(this.clouds.sampleDensity(lp, false).mul(lStep));
                  lStep.mulAssign(1.52);
                });
                sunOD.addAssign(this.clouds.sampleDensity(pNow.add(u.sunDir.mul(1500.0)), false).mul(160.0));
                sunOD.mulAssign(0.42);
                stepCost.addAssign(0.55);

                const hFrac = clamp(pNow.y.sub(u.baseAlt).div(thick), 0, 1).toVar();

                // True 3-octave energy-conserving multi-scattering (Hillaire / Wrenninge / Nubis³):
                const oct0 = exp(sunOD.negate().mul(1.22));
                const oct1 = exp(sunOD.negate().mul(0.42)).mul(0.56);
                const oct2 = exp(sunOD.negate().mul(0.16)).mul(0.28);
                const powder = float(1.0).sub(exp(sunOD.negate().mul(2.2))).mul(0.58).add(0.42);

                const msSum = float(0).toVar();
                If(u.phaseMode.lessThan(0.5), () => {
                  // Horizon (Nubis³) 3-octave multi-scatter + powder rim + electric silver lining
                  const p0 = p0Horizon.mul(mix(float(1), powder, float(0.55).mul(float(1).sub(hFrac.mul(0.5)))));
                  const silverRim = oct0.mul(hgSilver).mul(0.32).mul(u.silver);
                  msSum.assign(oct0.mul(p0).add(oct1.mul(hg1)).add(oct2.mul(hg2)).add(silverRim));
                }).ElseIf(u.phaseMode.lessThan(1.5), () => {
                  msSum.assign(oct0.mul(p0Rdr2).add(oct1.mul(hg1)).add(oct2.mul(hg2)));
                }).Else(() => {
                  const ghostG = mix(float(-0.15), float(0.85), clamp(oct0.mul(trans), 0, 1));
                  const pGhost = max(hgPhase(cosT, ghostG).mul(12.56637), hgBack.mul(1.45));
                  msSum.assign(oct0.mul(pGhost).add(oct1.mul(hg1)).add(oct2.mul(hg2)));
                });

                // Calibrated HDR sun irradiance so midday cumulus tops gleam pure creamy white (~2.2 HDR under AgX!)
                const direct = u.sunCol.mul(msSum).mul(mix(float(0.22), float(2.35), sunUp));

                // Photorealistic sky-ambient undersides: crisp cool slate-blue at noon, twilight violet-indigo at sunset!
                const vertAo = mix(float(0.38), float(1.0), smoothstep(0.0, 0.72, hFrac));
                const selfAo = mix(float(0.52), float(1.0), exp(sunOD.negate().mul(0.26)));
                const ambCol = mix(u.skyShadow, u.skyTop.mul(0.85).add(vec3(0.32, 0.36, 0.42)), smoothstep(0.08, 0.85, hFrac));
                const groundBounce = u.skyHoriz.mul(0.14).mul(float(1.0).sub(smoothstep(0.0, 0.20, hFrac))).mul(sunUp);
                const amb = ambCol.mul(vertAo).mul(selfAo).mul(1.15).add(groundBounce);

                // Local lightning flash inside dense storm thunderheads (C7)
                const lDist = length(pNow.sub(u.lightning.xyz));
                const lFlash = vec3(0.75, 0.85, 1.35).mul(u.lightning.w).mul(exp(lDist.div(1400.0).negate())).mul(4.8);

                const lum = direct.add(amb).add(lFlash);
                const segExt = refinedDens.mul(stepNow);
                const segTrans = exp(segExt.negate());
                const contrib = trans.mul(float(1).sub(segTrans));
                scat.addAssign(lum.mul(contrib));
                weightedDist.addAssign(t.mul(contrib));
                weightSum.addAssign(contrib);
                trans.mulAssign(segTrans);
                t.addAssign(stepNow);
              }).Else(() => {
                t.addAssign(baseStep);
              });
            }).Else(() => {
              emptyRun.addAssign(1);
              If(emptyRun.greaterThan(6), () => { inCloud.assign(0); });
              t.addAssign(baseStep.mul(select(inCloud.greaterThan(0.5), float(1.0), float(1.70))));
            });
          });

          // Gentle aerial perspective at transmittance-weighted cloud depth so distant clouds blend softly at horizon
          // while overhead & mid-sky clouds stay vivid and crisp!
          const avgDist = weightedDist.div(max(weightSum, 1e-4));
          const aerial = float(1).sub(exp(avgDist.negate().mul(0.000032))).mul(0.76);
          const horizonTint = mix(u.skyHoriz, u.skyTop, clamp(rd.y.mul(2.8), 0, 1));
          const opacity = float(1).sub(trans);
          scat.assign(mix(scat, horizonTint.mul(opacity), clamp(aerial, 0, 0.80)));

          // Smooth near-plane fade when flying directly through cloud wisps (C6).
          const nearFade = select(camInside, smoothstep(14.0, 65.0, avgDist), float(1));
          scat.mulAssign(nearFade);
          trans.assign(mix(float(1), trans, nearFade));
        });

        // Composite high-altitude 7.5 km feathery ice-crystal cirrus layer behind the 3D volumetric deck!
        If(isSky.and(trans.greaterThan(0.02)), () => {
          const cir = this.clouds.sampleCirrus(ro, rd);
          scat.addAssign(cir.rgb.mul(trans));
          trans.mulAssign(float(1).sub(cir.a));
        });
      });

      const finalOut = vec4(scat, trans).toVar();
      If(this.uDebugCost.greaterThan(0.5), () => {
        const costNorm = clamp(stepCost.div(52.0), 0, 1).toVar();
        const heat = vec3(0).toVar();
        If(costNorm.lessThan(0.5), () => {
          heat.assign(mix(vec3(0.05, 0.14, 0.42), vec3(0.14, 0.80, 0.36), costNorm.mul(2)));
        }).Else(() => {
          heat.assign(mix(vec3(0.14, 0.80, 0.36), vec3(0.98, 0.20, 0.08), costNorm.sub(0.5).mul(2)));
        });
        finalOut.assign(vec4(heat, float(0)));
      });
      return finalOut;
    })();
    this.marchMat.needsUpdate = true;

    // ---- Pass 2: half-res temporal checkerboard resolve (direction-based reprojection + 3×3 variance clamp)
    this.resolveMat.fragmentNode = Fn(() => {
      const puv = screenUV;
      const pix = floor(puv.mul(this.uHalfRes));
      const sub = pix.sub(floor(pix.mul(0.5)).mul(2));
      const isFresh = abs(sub.x.sub(this.uSubOffset.x)).add(abs(sub.y.sub(this.uSubOffset.y))).lessThan(0.25);

      const qUv = floor(pix.mul(0.5)).add(0.5).mul(this.uQuarterTexel);
      const cur = this.marchTex.sample(qUv).toVar();

      const vp = getViewPosition(puv, float(0.9999), this.pu.projInv);
      const wp = this.pu.camWorld.mul(vec4(vp, 1)).xyz;
      const pc = this.prevViewProj.mul(vec4(wp, 1)).toVar();
      const ndc = pc.xy.div(max(pc.w, 1e-4));
      const prevUv = vec2(ndc.x.mul(0.5).add(0.5), float(0.5).sub(ndc.y.mul(0.5))).toVar();
      const inside = this.uValid.greaterThan(0.5).and(pc.w.greaterThan(0))
        .and(prevUv.x.greaterThanEqual(0.002)).and(prevUv.y.greaterThanEqual(0.002))
        .and(prevUv.x.lessThanEqual(0.998)).and(prevUv.y.lessThanEqual(0.998));

      const mn = cur.toVar(), mx = cur.toVar();
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nb = this.marchTex.sample(clamp(qUv.add(vec2(dx, dy).mul(this.uQuarterTexel)), 0.001, 0.999));
          mn.assign(min(mn, nb));
          mx.assign(max(mx, nb));
        }
      }
      const histRaw = this.histTex.sample(clamp(prevUv, 0.001, 0.999));
      const hist = clamp(histRaw, mn, mx).toVar();
      const out = cur.toVar();
      If(this.uDebugCost.lessThan(0.5).and(inside), () => {
        If(isFresh, () => {
          out.assign(mix(hist, cur, float(0.24)));
        }).Else(() => {
          out.assign(hist);
        });
      });
      return out;
    })();
    this.resolveMat.needsUpdate = true;
  }

  dispose(): void {
    this.marchRT.dispose();
    this.histRTs[0].dispose();
    this.histRTs[1].dispose();
    this.marchMat.dispose();
    this.resolveMat.dispose();
    super.dispose();
  }
}
