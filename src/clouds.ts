/**
 * Volumetric clouds (Nature plan Batch C: Nubis 2017, Nubis³, RDR2 atmosphere, Ghost of Tsushima):
 *
 *  - **C1 — Procedural 3D & 2D volumes baked once at startup (zero network downloads):**
 *      • `64³` RGBA8 `Data3DTexture` base shape volume: Perlin-Worley (`R`), medium inverted Worley (`G`),
 *        fine inverted Worley (`B`), and Nubis³ Alligator cellular ridge (`A`).
 *      • `32³` RGBA8 `Data3DTexture` fine detail erosion volume (3-octave Worley + Alligator wisps).
 *      • `256²` RGBA8 tileable Horizon weather map (`R` = cumulus coverage, `G` = high cirrus/anvil layer,
 *        `B` = cloud type stratus/stratocumulus/cumulus, `A` = storm/density variation).
 *  - **C2 — Spherical-shell adaptive ray-marcher:**
 *      • Curved Earth shell (`R = 6371 km`, cloud layer `1400–3800 m`), conservative scene-depth & below-horizon
 *        culling, cheap coarse empty-space steps switching to full detail-eroded steps inside clouds, blue-noise
 *        ray start jitter, and 5-tap rising-stride sun light cone.
 *      • Three selectable phase/scattering formulations: **Horizon (Nubis 2017)** silver-lining dual HG + Beer-Powder
 *        in-scatter probability, **RDR2** dual-lobe HG with back-scatter clamp, and **Ghost of Tsushima** depth-
 *        dependent HG (`g: −0.15 → 0.85` with `×2.16` back lobe).
 *      • Selectable **Alligator (Nubis³)** vs **Perlin-Worley** detail erosion + subtle storm lightning flashes (C7).
 *  - **C3 — Quarter-resolution checkerboard march + half-res temporal reprojection:**
 *      • Marches 1 pixel per 2×2 block (`W/4 × H/4` rays per frame) rotating across the 4 sub-pixel offsets,
 *        resolved into a half-res (`W/2 × H/2`) ping-pong history target using direction reprojection and 3×3
 *        neighbourhood variance clamping.
 *  - **C4/C5 — Cloud shadow map & reflection integration:**
 *      • `256²` top-down cloud transmittance shadow map (`±450 m`) projected onto terrain, plaza, and grass via
 *        `shaderfx`, plus a lightweight 8-step `reflectionDome` shown only during water mirror & IBL probe captures
 *        so the pond and chrome spheres reflect the same live drifting clouds.
 *  - **C6 — Fly-through support & Show → cloud cost:**
 *      • Camera seamlessly enters the cloud deck (`y = 1400..3800 m`) with near-plane fade and finer local steps;
 *        `Show → cloud cost` visualises per-pixel ray-march step heat map.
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
export const CLOUD_BASE = 1400.0;
export const CLOUD_TOP = 3800.0;
const SHADOW_SPAN = 900.0; // ±450 m around plaza/lake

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
  return [1 - f1, Math.min(1, Math.max(0, (f2 - f1) * 1.45))];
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
        // Classic Horizon Perlin-Worley: Perlin base dilated by Worley lobes so cores stay full and billowy.
        const pw = clamp01(remapCpu(perlin, 1 - worleyFbm, 1, 0, 1) * 0.72 + worleyFbm * 0.34);
        const medW = clamp01(w8 * 0.65 + w12 * 0.35);
        const fineW = clamp01(w12 * 0.55 + w16 * 0.45);
        // Nubis³ Alligator: inverted cellular ridge billow (F2 - F1) layered across 3 octaves.
        const alli = clamp01(a4 * 0.52 + a8 * 0.32 + a12 * 0.16);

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
        const alli = clamp01(a4 * 0.50 + a8 * 0.33 + a16 * 0.17);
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

/** Bake 256² tileable Horizon 2017 weather map: R = low/mid cumulus, G = high anvil/cirrus, B = type, A = density. */
function bakeWeatherMap(): THREE.DataTexture {
  const S = 256;
  const data = new Uint8Array(S * S * 4);
  let idx = 0;
  for (let y = 0; y < S; y++) {
    const fy = y / S;
    for (let x = 0; x < S; x++) {
      const fx = x / S;
      const n1 = tileFbm(fx, fy, 4, 4, 19);
      const n2 = tileFbm(fx + 0.37, fy + 0.61, 6, 4, 47);
      const nType = tileFbm(fx + 0.19, fy + 0.83, 3, 3, 83);
      const nDens = tileFbm(fx + 0.71, fy + 0.23, 5, 3, 127);
      // Distinct cloud banks separated by clear sky lanes so light shafts & shadows read dramatically.
      const covA = clamp01(remapCpu(n1, 0.28, 0.76, 0, 1));
      const covB = clamp01(remapCpu(n2, 0.38, 0.82, 0, 1));
      const type = clamp01(remapCpu(nType, 0.25, 0.78, 0, 1));
      const dens = clamp01(0.45 + 0.55 * nDens);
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

// ---------------------------------------------------------------- shared TSL helpers

const tslRemap = (v: N, lo: N, hi: N, nlo: N, nhi: N): N =>
  nlo.add(clamp(v.sub(lo).div(max(hi.sub(lo), 1e-4)), 0, 1).mul(nhi.sub(nlo)));

/** Henyey-Greenstein phase function (normalised to 1/(4π)). */
const hgPhase = (cosTheta: N, g: N): N => {
  const g2 = g.mul(g);
  return float(1).sub(g2).div(pow(max(float(1).add(g2).sub(g.mul(2).mul(cosTheta)), 1e-4), 1.5).mul(12.56637));
};

/** Ray intersection distances (tNear, tFar) against a sphere of radius `R` centred at `(0, -R_EARTH, 0)`. */
const raySphere = (ro: N, rd: N, radius: number): N => {
  const oc = vec3(ro.x, ro.y.add(R_EARTH), ro.z);
  const b = dot(oc, rd);
  const c = dot(oc, oc).sub(radius * radius);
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
  /** 0 = Horizon (Nubis), 1 = RDR2, 2 = Ghost. */
  phaseMode: N;
  /** 0 = Alligator (Nubis³), 1 = Perlin-Worley. */
  noiseMode: N;
  rain: N;
  night: N;
  sunDir: N;
  sunCol: N;
  skyTop: N;
  skyHoriz: N;
  /** World-space flash burst position/intensity for storm lightning (C7). */
  lightning: N;
  shadowsOn: N;
  shadowCenter: N;
  enabled: N;
}

export interface CloudSystem {
  uniforms: CloudUniforms;
  shapeTex: THREE.Data3DTexture;
  detailTex: THREE.Data3DTexture;
  weatherTex: THREE.DataTexture;
  shadowTexture: THREE.Texture;
  /** Lightweight 8-step volumetric cloud dome shown ONLY during water mirror & IBL probe captures. */
  reflectionDome: THREE.Mesh;
  /** Sample cloud density at world position `p` (explicit LOD 0, WGSL-uniform). */
  sampleDensity(p: N, withDetail: boolean): N;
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
    opts: { volumetric: boolean; coverage: number; type: number; phase: string; noise: string; shadows: boolean },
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
  const weatherNode = texture(weatherTex);

  const u: CloudUniforms = {
    time: uniform(0),
    wind: uniform(1),
    coverage: uniform(0.48),
    type: uniform(0.62),
    phaseMode: uniform(0),
    noiseMode: uniform(0),
    rain: uniform(0.35),
    night: uniform(0),
    sunDir: uniform(new THREE.Vector3(0.5, 0.3, 0.8)),
    sunCol: uniform(new THREE.Color(1, 0.85, 0.65)),
    skyTop: uniform(new THREE.Color(0.24, 0.42, 0.72)),
    skyHoriz: uniform(new THREE.Color(0.85, 0.62, 0.42)),
    lightning: uniform(new THREE.Vector4(0, 2200, 1200, 0)),
    shadowsOn: uniform(1),
    shadowCenter: uniform(new THREE.Vector2(0, 0)),
    enabled: uniform(1),
  };

  /**
   * Horizon 2017 + Nubis³ density evaluator at world position `p`:
   * Uses `remap` erosion (never raw multiplication) so cores stay dense and billowy while edges curl crisply.
   * All texture lookups use explicit `.level(0)` / `texture3DLevel(..., 0)` so WGSL accepts them inside loops.
   */
  const sampleDensity = (p: N, withDetail: boolean): N => Fn(() => {
    const radial = length(vec3(p.x, p.y.add(R_EARTH), p.z)).sub(R_EARTH);
    const h = clamp(radial.sub(CLOUD_BASE).div(CLOUD_TOP - CLOUD_BASE), 0, 1).toVar();

    // Wind-driven drift & altitude skew (clouds lean downwind with height).
    const drift = u.time.mul(u.wind.mul(18.0).add(6.0));
    const windDir = vec2(0.82, 0.57);
    const skew = windDir.mul(h.mul(520.0));
    const wPos = p.xz.add(skew).sub(windDir.mul(drift));
    const wUv = wPos.div(11500.0).add(0.5);
    const weather = weatherNode.sample(wUv).level(float(0)).toVar();

    // Coverage from weather map blended by user coverage slider + subtle high-altitude anvil inflation.
    const covBase = max(weather.r, weather.g.mul(0.55));
    const covCtrl = clamp(u.coverage.mul(1.38).sub(0.18).add(covBase.sub(0.45).mul(0.95)), 0, 1).toVar();
    const cType = clamp(mix(weather.b, u.type, 0.72), 0, 1).toVar();

    // Horizon height gradient by cloud type:
    //   stratus (0): flat thin deck [0.05..0.35], stratocumulus (0.5): [0.05..0.65], cumulus (1): tall towers [0.04..0.95].
    const topH = mix(float(0.34), float(0.96), cType);
    const hGrad = smoothstep(0.02, 0.14, h).mul(smoothstep(topH, topH.mul(0.58), h)).toVar();
    // Anvil expansion near layer top for towering cumulus.
    const anvil = smoothstep(0.62, 0.90, h).mul(smoothstep(0.55, 1.0, cType)).mul(0.24);
    const cov = clamp(covCtrl.add(anvil), 0, 1).toVar();

    const out = float(0).toVar();
    const rough = cov.mul(hGrad);
    If(rough.greaterThan(0.015), () => {
      // Base 3D shape sample (~4.5 km world tile).
      const baseUvw = vec3(
        p.x.add(skew.x).sub(windDir.x.mul(drift)).div(4600.0),
        h.mul(0.85),
        p.z.add(skew.y).sub(windDir.y.mul(drift)).div(4600.0),
      );
      const shape = texture3DLevel(shapeTex, baseUvw, float(0)).toVar();
      // Select base billow channel: Nubis³ Alligator blend vs classic Perlin-Worley.
      const baseFbm = select(
        u.noiseMode.lessThan(0.5),
        shape.r.mul(0.68).add(shape.a.mul(0.32)),
        shape.r.mul(0.75).add(shape.g.mul(0.17)).add(shape.b.mul(0.08)),
      );
      const baseCloud = tslRemap(baseFbm, float(1).sub(cov), float(1), float(0), float(1)).mul(hGrad).toVar();

      if (withDetail) {
        If(baseCloud.greaterThan(0.004), () => {
          // High-frequency detail erosion (~900 m world tile, stronger near wispy cloud tops).
          const detUvw = vec3(
            p.x.sub(windDir.x.mul(drift.mul(1.25))).div(920.0),
            p.y.sub(CLOUD_BASE).div(920.0).add(u.time.mul(0.008)),
            p.z.sub(windDir.y.mul(drift.mul(1.25))).div(920.0),
          );
          const det = texture3DLevel(detailTex, detUvw, float(0)).toVar();
          const detFbm = select(
            u.noiseMode.lessThan(0.5),
            det.a.mul(0.60).add(det.g.mul(0.25)).add(det.b.mul(0.15)),
            det.r.mul(0.625).add(det.g.mul(0.25)).add(det.b.mul(0.125)),
          );
          // Curly wispy edges at cloud base, puffy billowy cauliflower tops.
          const detMod = mix(detFbm, float(1).sub(detFbm), clamp(h.mul(3.2), 0, 1));
          const eroded = tslRemap(baseCloud, detMod.mul(0.32), float(1), float(0), float(1));
          out.assign(eroded.mul(weather.a).mul(float(0.068).add(u.rain.mul(0.024))));
        });
      } else {
        out.assign(baseCloud.mul(weather.a).mul(float(0.055).add(u.rain.mul(0.020))));
      }
    });
    return out;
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
    // Project along sun ray up to the mid-cloud layer (~2200 m) to find the cloud casting shadow onto (wx, 0, wz).
    const sunY = max(u.sunDir.y, 0.16);
    const projDist = float(CLOUD_BASE + 750.0).div(sunY);
    const cx = wx.add(u.sunDir.x.mul(projDist));
    const cz = wz.add(u.sunDir.z.mul(projDist));
    const d0 = sampleDensity(vec3(cx, float(CLOUD_BASE + 480.0), cz), false);
    const d1 = sampleDensity(vec3(cx.add(u.sunDir.x.mul(240.0)), float(CLOUD_BASE + 1050.0), cz.add(u.sunDir.z.mul(240.0))), false);
    const optical = d0.add(d1).mul(260.0);
    // Soft cloud shadow floor (never pitch-black; ambient sky still illuminates shadowed meadows).
    const trans = mix(float(0.38), float(1.0), exp(optical.negate()));
    const sunFade = smoothstep(-0.02, 0.12, u.sunDir.y).mul(float(1).sub(u.night));
    const finalShadow = mix(float(1.0), trans, sunFade);
    return vec4(finalShadow, finalShadow, finalShadow, 1);
  })();

  // ---- C5: Lightweight 8-step reflection dome for water mirror & IBL probe captures (hidden from main camera)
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
      const t0 = raySphere(ro, rd, R_EARTH + CLOUD_BASE).y;
      const t1 = raySphere(ro, rd, R_EARTH + CLOUD_TOP).y;
      const dist = min(t1.sub(t0), float(18000.0)).toVar();
      const stepL = dist.div(8.0).toVar();
      const cosT = dot(rd, u.sunDir);
      const phase = mix(hgPhase(cosT, float(0.62)), hgPhase(cosT, float(-0.25)), 0.25).mul(2.8).add(0.45);
      const trans = float(1).toVar();
      const scat = vec3(0).toVar();
      Loop(8, ({ i }: { i: N }) => {
        const t = t0.add(float(i).add(0.5).mul(stepL));
        const p = ro.add(rd.mul(t));
        const d = sampleDensity(p, false).toVar();
        If(d.greaterThan(0.0005), () => {
          const sunD = sampleDensity(p.add(u.sunDir.mul(420.0)), false);
          const sunT = max(exp(sunD.mul(-520.0)), exp(sunD.mul(-140.0)).mul(0.65));
          const hFrac = clamp(p.y.sub(CLOUD_BASE).div(CLOUD_TOP - CLOUD_BASE), 0, 1);
          const amb = mix(u.skyHoriz.mul(0.45), u.skyTop.mul(0.75).add(u.skyHoriz.mul(0.35)), hFrac);
          const lum = u.sunCol.mul(sunT.mul(phase).mul(2.4)).add(amb.mul(0.85));
          const segT = exp(d.mul(stepL).negate());
          scat.addAssign(trans.mul(lum).mul(float(1).sub(segT)));
          trans.mulAssign(segT);
        });
      });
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
  const lastShadowSun = new THREE.Vector3(0, -1, 0);
  const skyTopCol = new THREE.Color();
  const skyHorizCol = new THREE.Color();
  let lightningTimer = 0;

  return {
    uniforms: u,
    shapeTex,
    detailTex,
    weatherTex,
    shadowTexture: shadowRT.texture,
    reflectionDome,
    sampleDensity,
    update(renderer, camera, time, wind, rain, sunDir, sunColor, night, opts) {
      u.time.value = time;
      u.wind.value = wind;
      u.rain.value = rain;
      u.night.value = night;
      u.sunDir.value.copy(sunDir);
      u.sunCol.value.copy(sunColor);
      u.enabled.value = opts.volumetric ? 1 : 0;
      u.coverage.value = opts.coverage;
      u.type.value = opts.type;
      u.phaseMode.value = opts.phase === 'RDR2' ? 1 : opts.phase === 'Ghost' ? 2 : 0;
      u.noiseMode.value = opts.noise === 'Perlin-Worley' ? 1 : 0;
      u.shadowsOn.value = opts.volumetric && opts.shadows ? 1 : 0;

      // Sky ambient palette synced to sun elevation (warm golden sunset, crisp azure noon, silver-blue night).
      const el = sunDir.y;
      const dusk = Math.max(0, 1 - Math.abs(el - 0.08) / 0.24) * (1 - night);
      skyTopCol.setRGB(0.24, 0.44, 0.78).multiplyScalar(1 - 0.88 * night);
      skyTopCol.r += dusk * 0.14;
      skyTopCol.g += dusk * 0.05;
      skyHorizCol.setRGB(0.62, 0.74, 0.90).lerp(new THREE.Color(1.05, 0.56, 0.30), dusk).multiplyScalar(1 - 0.90 * night);
      if (night > 0.4) {
        skyTopCol.lerp(new THREE.Color(0.03, 0.05, 0.11), night);
        skyHorizCol.lerp(new THREE.Color(0.05, 0.07, 0.14), night);
      }
      u.skyTop.value.copy(skyTopCol);
      u.skyHoriz.value.copy(skyHorizCol);

      // C7: Subtle occasional distant storm lightning flashes when rain & cloud cover are both stormy.
      if (opts.volumetric && rain > 0.72 && opts.coverage > 0.62) {
        lightningTimer -= 1 / 60;
        if (lightningTimer <= 0) {
          const seed = Math.sin(time * 17.3) * 43758.5453;
          const ang = (seed - Math.floor(seed)) * Math.PI * 2;
          const dist = 2600 + ((Math.sin(time * 31.7) * 0.5 + 0.5) * 3200);
          u.lightning.value.set(Math.cos(ang) * dist, 2300, Math.sin(ang) * dist, 1.0);
          lightningTimer = 3.5 + (Math.sin(time * 5.3) * 0.5 + 0.5) * 6.0;
        } else {
          u.lightning.value.w *= 0.84;
        }
      } else {
        u.lightning.value.w = 0;
      }

      // Refresh the 256² cloud shadow map at ~15 Hz (or immediately on coverage/type/sun changes) — zero scene draws.
      const needShadow = opts.volumetric && opts.shadows && (
        time - lastShadowUpdate > 0.066 ||
        Math.abs(opts.coverage - lastShadowCov) > 0.005 ||
        Math.abs(opts.type - lastShadowType) > 0.005 ||
        sunDir.distanceTo(lastShadowSun) > 0.008
      );
      if (needShadow) {
        lastShadowUpdate = time;
        lastShadowCov = opts.coverage;
        lastShadowType = opts.type;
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
        cloudQuad.render(renderer as unknown as THREE.Renderer);
        THREE.RendererUtils.restoreRendererState(renderer as unknown as THREE.Renderer, cloudState);
      }
    },
    addShadowsTo(material) {
      // Modulate sunlit ground brightness by the drifting 256² cloud transmittance map via shaderfx.
      const cShadow = Fn(() => {
        const out = float(1).toVar();
        If(u.shadowsOn.greaterThan(0.5), () => {
          const suv = vec2(
            positionWorld.x.sub(u.shadowCenter.x).div(SHADOW_SPAN).add(0.5),
            positionWorld.z.sub(u.shadowCenter.y).div(SHADOW_SPAN).add(0.5),
          ).toVar();
          const inside = suv.x.greaterThanEqual(0).and(suv.y.greaterThanEqual(0)).and(suv.x.lessThanEqual(1)).and(suv.y.lessThanEqual(1));
          const s = select(inside, shadowTexNode.sample(clamp(suv, 0, 1)).level(float(0)).r, float(1));
          // Soft fade near the 450 m shadow box perimeter so distant hills never show a seam.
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

  constructor(
    private readonly clouds: CloudSystem,
    private readonly depthTex: N,
    private readonly pu: CloudPostUniforms,
    debugCost = false,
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
    this.updateBeforeType = THREE.NodeUpdateType.FRAME;
  }

  reset(): void { this.uValid.value = 0; }

  updateBefore(frame: THREE.NodeFrame): undefined {
    const renderer = frame.renderer as THREE.Renderer;
    cloudState = THREE.RendererUtils.resetRendererState(renderer, cloudState);
    renderer.getDrawingBufferSize(this.size);
    const hw = Math.max(2, Math.round(this.size.x * 0.5));
    const hh = Math.max(2, Math.round(this.size.y * 0.5));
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
    return undefined;
  }

  setup(): N {
    const u = this.clouds.uniforms;

    // ---- Pass 1: quarter-res checkerboard ray-march
    this.marchMat.fragmentNode = Fn(() => {
      // Rotate sub-pixel offset across the 2×2 block in half-res space: (0,0) → (1,1) → (1,0) → (0,1).
      const qCoord = floor(screenUV.mul(vec2(this.uHalfRes.x.mul(0.5), this.uHalfRes.y.mul(0.5))));
      const hCoord = qCoord.mul(2).add(this.uSubOffset).add(0.5);
      const suv = clamp(hCoord.div(this.uHalfRes), 0.001, 0.999);

      // Conservative scene-depth check: skip pixels occluded by terrain/trees (unless flying inside the cloud deck).
      // Sample DepthTexture without `.level(0)` (DepthTexture has no mips; `.level(0)` triggers vec4→float in GLSL).
      const d0 = this.depthTex.sample(suv).r.toVar();
      const vpFar = getViewPosition(suv, float(0.9999), this.pu.projInv);
      const wpFar = this.pu.camWorld.mul(vec4(vpFar, 1)).xyz;
      const rd = normalize(wpFar.sub(this.pu.camPos)).toVar();
      const ro = this.pu.camPos.toVar();

      const camInside = ro.y.greaterThan(CLOUD_BASE - 120.0);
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

      // Sample blue-noise jitter once in uniform control flow before entering any conditional march branch.
      const jitter = blueNoiseNode().toVar();

      // Below-horizon culling when camera is on the ground (rd.y < 0.005 cannot hit the 1400 m shell).
      const canHit = (isSky.or(camInside)).and(rd.y.greaterThan(0.005).or(camInside));
      If(canHit, () => {
        const hitInner = raySphere(ro, rd, R_EARTH + CLOUD_BASE).toVar();
        const hitOuter = raySphere(ro, rd, R_EARTH + CLOUD_TOP).toVar();

        const tStart = float(0).toVar();
        const tEnd = float(0).toVar();
        If(ro.y.lessThan(CLOUD_BASE), () => {
          tStart.assign(max(hitInner.y, 0));
          tEnd.assign(max(hitOuter.y, tStart));
        }).ElseIf(ro.y.greaterThan(CLOUD_TOP), () => {
          tStart.assign(max(hitOuter.x, 0));
          tEnd.assign(select(hitInner.x.greaterThan(0), hitInner.x, hitOuter.y));
        }).Else(() => {
          // C6 fly-through: camera inside the cloud layer!
          tStart.assign(float(12.0));
          tEnd.assign(select(hitInner.x.greaterThan(0), hitInner.x, hitOuter.y));
        });

        tEnd.assign(min(tEnd, min(tStart.add(24000.0), maxSceneDist)));
        const marchLen = tEnd.sub(tStart).toVar();

        If(marchLen.greaterThan(25.0), () => {
          const STEPS = 44;
          const baseStep = clamp(marchLen.div(STEPS), float(24.0), float(400.0)).toVar();
          const t = tStart.add(baseStep.mul(jitter)).toVar();

          // Phase terms computed once per ray.
          const cosT = dot(rd, u.sunDir).toVar();
          const hgFwd = hgPhase(cosT, float(0.62)).toVar();
          const hgSilver = hgPhase(cosT, float(0.88)).toVar();
          const hgBack = hgPhase(cosT, float(-0.30)).toVar();
          // Horizon (Nubis 2017) silver-lining dual HG.
          const phaseHorizon = max(hgFwd, hgSilver.mul(0.55)).mul(2.8).add(hgBack.mul(0.85)).toVar();
          // RDR2 dual-lobe HG with back-scatter clamp.
          const phaseRdr2 = mix(hgFwd, max(hgBack, float(0.06)), float(0.28)).mul(3.4).toVar();
          const sunUp = smoothstep(-0.04, 0.14, u.sunDir.y).mul(float(1).sub(u.night)).toVar();

          const inCloud = float(0).toVar();
          const emptyRun = float(0).toVar();

          Loop(STEPS, () => {
            If(t.greaterThan(tEnd).or(trans.lessThan(0.025)), () => { Break(); });
            const p = ro.add(rd.mul(t)).toVar();
            const dens = float(0).toVar();
            If(inCloud.greaterThan(0.5), () => {
              dens.assign(this.clouds.sampleDensity(p, true));
              stepCost.addAssign(1.0);
            }).Else(() => {
              dens.assign(this.clouds.sampleDensity(p, false));
              stepCost.addAssign(0.45);
            });

            If(dens.greaterThan(0.0006), () => {
              // On first entry from coarse stride, step back half a stride and refine with full detail.
              const refinedDens = dens.toVar();
              If(inCloud.lessThan(0.5), () => {
                inCloud.assign(1);
                t.subAssign(baseStep.mul(0.55));
                refinedDens.assign(this.clouds.sampleDensity(ro.add(rd.mul(t)), true));
                stepCost.addAssign(0.8);
              });
              emptyRun.assign(0);

              If(refinedDens.greaterThan(0.0004), () => {
                const stepNow = baseStep.mul(select(camInside, float(0.65), float(1.0))).toVar();
                // 5-tap rising-stride sun light cone toward the sun (Nubis 2017).
                const pNow = ro.add(rd.mul(t));
                const sunOD = float(0).toVar();
                const lStep = float(75.0).toVar();
                Loop(5, ({ i: li }: { i: N }) => {
                  const lp = pNow.add(u.sunDir.mul(lStep.mul(float(li).add(0.65))));
                  sunOD.addAssign(this.clouds.sampleDensity(lp, false).mul(lStep));
                  lStep.mulAssign(1.55);
                });
                stepCost.addAssign(0.5);

                // Multi-scattering approximation: Horizon 2-octave max(e^-d, 0.7 e^-0.25d) + powder dark-edge term.
                const beer = exp(sunOD.negate().mul(1.25));
                const msOctave = exp(sunOD.negate().mul(0.28)).mul(0.68);
                const sunTrans = max(beer, msOctave).toVar();
                const powder = float(1).sub(exp(sunOD.negate().mul(2.4))).mul(0.70).add(0.30);

                const hFrac = clamp(pNow.y.sub(CLOUD_BASE).div(CLOUD_TOP - CLOUD_BASE), 0, 1);
                // Select scattering phase: 0 = Horizon (Nubis), 1 = RDR2, 2 = Ghost (depth-dependent g).
                const phase = float(1).toVar();
                If(u.phaseMode.lessThan(0.5), () => {
                  phase.assign(phaseHorizon.mul(mix(float(1), powder, float(0.78).mul(float(1).sub(hFrac.mul(0.45))))));
                }).ElseIf(u.phaseMode.lessThan(1.5), () => {
                  phase.assign(phaseRdr2);
                }).Else(() => {
                  const ghostG = mix(float(-0.15), float(0.85), clamp(sunTrans.mul(trans), 0, 1));
                  phase.assign(max(hgPhase(cosT, ghostG).mul(3.4), hgBack.mul(2.16)));
                });

                // Direct sun (or dim moonlight at night) + height-graded sky ambient + storm lightning flash (C7).
                const direct = u.sunCol.mul(sunTrans.mul(phase).mul(mix(float(0.35), float(2.85), sunUp)));
                const ambBase = mix(u.skyHoriz.mul(0.36), u.skyTop.mul(0.82).add(u.skyHoriz.mul(0.34)), hFrac);
                const amb = ambBase.mul(float(0.48).add(exp(sunOD.negate().mul(0.50)).mul(0.58)));
                // Lightning local glow inside dense storm clouds.
                const lDist = length(pNow.sub(u.lightning.xyz));
                const lFlash = vec3(0.75, 0.85, 1.35).mul(u.lightning.w).mul(exp(lDist.div(1400.0).negate())).mul(4.5);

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
              // Empty-space coarse leap (1.75× stride outside clouds).
              t.addAssign(baseStep.mul(select(inCloud.greaterThan(0.5), float(1.0), float(1.75))));
            });
          });

          // Aerial perspective applied once at transmittance-weighted cloud depth so distant clouds melt into the dusk horizon.
          const avgDist = weightedDist.div(max(weightSum, 1e-4));
          const aerial = float(1).sub(exp(avgDist.negate().mul(0.000048))).mul(0.82);
          const horizonTint = mix(u.skyHoriz, u.skyTop, clamp(rd.y.mul(2.5), 0, 1));
          const opacity = float(1).sub(trans);
          scat.assign(mix(scat, horizonTint.mul(opacity), clamp(aerial, 0, 0.85)));
          // Smooth near-plane fade when flying directly through cloud wisps (C6).
          const nearFade = select(camInside, smoothstep(14.0, 65.0, avgDist), float(1));
          scat.mulAssign(nearFade);
          trans.assign(mix(float(1), trans, nearFade));
        });
      });

      // When Show → cloud cost is active, pack normalised step heat map into rgb!
      const finalOut = vec4(scat, trans).toVar();
      If(this.uDebugCost.greaterThan(0.5), () => {
        const costNorm = clamp(stepCost.div(42.0), 0, 1).toVar();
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
      const sub = pix.sub(floor(pix.mul(0.5)).mul(2)); // (0|1, 0|1) within 2×2 block
      const isFresh = abs(sub.x.sub(this.uSubOffset.x)).add(abs(sub.y.sub(this.uSubOffset.y))).lessThan(0.25);

      const qUv = floor(pix.mul(0.5)).add(0.5).mul(this.uQuarterTexel);
      const cur = this.marchTex.sample(qUv).toVar();

      // Reproject far-plane cloud point with previous frame's view-projection matrix.
      const vp = getViewPosition(puv, float(0.9999), this.pu.projInv);
      const wp = this.pu.camWorld.mul(vec4(vp, 1)).xyz;
      const pc = this.prevViewProj.mul(vec4(wp, 1)).toVar();
      const ndc = pc.xy.div(max(pc.w, 1e-4));
      const prevUv = vec2(ndc.x.mul(0.5).add(0.5), float(0.5).sub(ndc.y.mul(0.5))).toVar();
      const inside = this.uValid.greaterThan(0.5).and(pc.w.greaterThan(0))
        .and(prevUv.x.greaterThanEqual(0.002)).and(prevUv.y.greaterThanEqual(0.002))
        .and(prevUv.x.lessThanEqual(0.998)).and(prevUv.y.lessThanEqual(0.998));

      // 3×3 neighbourhood clamp in quarter-res space keeps history crisp on fast camera turns with zero ghost trails.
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
      // Fresh pixel blends 28% new trace + 72% history (4-frame convergence); non-fresh keeps clamped history (or fresh fill on disocclusion).
      const out = cur.toVar();
      If(this.uDebugCost.lessThan(0.5).and(inside), () => {
        If(isFresh, () => {
          out.assign(mix(hist, cur, float(0.28)));
        }).Else(() => {
          out.assign(hist);
        });
      });
      return out;
    })();
    this.resolveMat.needsUpdate = true;

    return this.outTex;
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
