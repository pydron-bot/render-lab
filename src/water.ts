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
 *    detail normals, `viewportSharedTexture` refraction + Beer-Lambert colour, sun-facing subsurface scatter glow,
 *    planar reflection (`reflector` at half res with `holdShadows` & mirror-target pruning), Schlick Fresnel, GGX
 *    sun specular, and **Show → water cascades** debug view.
 *
 * Also exports `evalWaterHeight()` using the exact same 28-wave Gerstner table for A3 boat buoyancy.
 */
import * as THREE from 'three/webgpu';
import {
  abs, attribute, cameraPosition, clamp, cos, cross, dFdx, dFdy, dot, exp, float, floor, Fn, If, length, max, min,
  mix, normalize, positionGeometry, positionLocal, positionWorld, pow, reflector, round, screenUV, select,
  sin, smoothstep, texture, uniform, uv, varyingProperty, vec2, vec3, vec4, viewportSharedTexture,
} from 'three/tsl';
import { fx, fxNoise } from './shaderfx';
import { rainRippleSlope } from './ripples';
import type { WakeField } from './boat';
import { heightAt, holdShadows, LAKE, NO_DEPTH, WATER_Y } from './world';

/** TSL node graphs here mix many node types; typed loosely, checked by building them (both backends). */
type N = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const CASCADES = 4;
const SIM_RES = 256;
/** World-space extents (m) of cascades 0..3 (cascade 3 spans 192 m to cover the entire lake from any camera). */
const EXTENTS = [16, 32, 64, 192] as const;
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
    [0.50, 1.15, 0.0045, 0.52], // cascade 0 (16 m, 6.25 cm texels)
    [1.25, 2.75, 0.0090, 0.48], // cascade 1 (32 m, 12.5 cm texels)
    [2.90, 5.80, 0.0155, 0.42], // cascade 2 (64 m, 25 cm texels)
    [6.20, 13.0, 0.0220, 0.35], // cascade 3 (192 m, 75 cm texels)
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
      const depth = Math.max(0, WATER_Y - h);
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
  /** Free unused reflector mirror targets. */
  pruneMirrors(): void;
  dispose(): void;
}

export function buildCrestWater(
  scene: THREE.Scene,
  waterNormalsTex: THREE.Texture,
  notInMirror: THREE.Object3D[],
  wake?: WakeField,
): CrestWater {
  const depthTex = bakeLakeDepth();
  const depthNode = texture(depthTex);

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

      // Combine coarse-to-fine: sample the next coarser already-combined cascade bilinearly over our footprint.
      if (c < CASCADES - 1) {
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

  const waterNormals = texture(waterNormalsTex);
  const mirrorSampler = reflector({ resolutionScale: 0.5 });
  const mirrorBase = mirrorSampler.reflector as unknown as {
    renderTargets: Map<unknown, THREE.RenderTarget>;
    getRenderTarget(cam: unknown): THREE.RenderTarget;
    __rlUse?: Map<unknown, number>;
    __rlFrame?: number;
  };
  if (!mirrorBase.__rlUse) {
    mirrorBase.__rlUse = new Map();
    const origGet = mirrorBase.getRenderTarget.bind(mirrorBase);
    mirrorBase.getRenderTarget = (cam: unknown) => {
      mirrorBase.__rlUse!.set(cam, mirrorBase.__rlFrame ?? 0);
      return origGet(cam);
    };
  }

  /** Sample cascade `idx` (0..3) at world (wx, wz) with explicit LOD 0 (WGSL-uniform) and smooth outer edge fade. */
  const sampleCascade = (idx: number, wx: N, wz: N) => {
    const ext = EXTENTS[idx];
    const p = vec2(wx.sub(uCenters[idx].x).div(ext).add(0.5), wz.sub(uCenters[idx].y).div(ext).add(0.5)).toVar();
    const edgeDist = max(abs(p.x.sub(0.5)), abs(p.y.sub(0.5)));
    const fade = float(1).sub(smoothstep(0.44, 0.5, edgeDist));
    return cascadeTexNodes[idx].sample(clamp(p, 0, 1)).level(float(0)).mul(fade);
  };

  /** Sample cascade displacement blended smoothly across ring `ring` → `ring + 1` by `morph`. */
  const sampleBlendedCascade = (ring: N, morph: N, wx: N, wz: N) => {
    const out = vec4(0).toVar();
    If(ring.lessThan(0.5), () => {
      out.assign(mix(sampleCascade(0, wx, wz), sampleCascade(1, wx, wz), morph));
    }).ElseIf(ring.lessThan(1.5), () => {
      out.assign(mix(sampleCascade(1, wx, wz), sampleCascade(2, wx, wz), morph));
    }).ElseIf(ring.lessThan(2.5), () => {
      out.assign(mix(sampleCascade(2, wx, wz), sampleCascade(3, wx, wz), morph));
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
    const cData = sampleBlendedCascade(r, morph, wx, wz).toVar();
    const wakeY = sampleWake(wx, wz).x;

    vWorldXZ.assign(vec2(wx, wz));
    vRing.assign(r);
    vMorph.assign(morph);
    vScatter.assign(cData.w);
    vWaveY.assign(cData.y.add(wakeY));

    return vec3(xz.x.add(cData.x), cData.y.add(wakeY), xz.y.add(cData.z));
  })();

  // Fragment shader: wave normals + Jacobian foam, cascade detail normals, Beer-Lambert refraction, scatter & reflections.
  material.colorNode = Fn(() => {
    const wx = vWorldXZ.x, wz = vWorldXZ.y;
    const r = vRing, morph = vMorph;
    const depth = sampleLakeDepth(wx, wz).toVar();
    const shoreFade = smoothstep(0.0, 0.08, depth).toVar();

    // Central differences over the active cascade for wave normal AND 2D Jacobian determinant (crest pinching).
    const cIdx = select(r.lessThan(0.5), float(0), select(r.lessThan(1.5), float(1), select(r.lessThan(2.5), float(2), float(3))));
    const cExt = select(cIdx.lessThan(0.5), float(EXTENTS[0]), select(cIdx.lessThan(1.5), float(EXTENTS[1]), select(cIdx.lessThan(2.5), float(EXTENTS[2]), float(EXTENTS[3])))).toVar();
    const eps = cExt.div(SIM_RES).mul(1.25).toVar();

    const dL = sampleBlendedCascade(r, morph, wx.sub(eps), wz).xyz.toVar();
    const dR = sampleBlendedCascade(r, morph, wx.add(eps), wz).xyz.toVar();
    const dD = sampleBlendedCascade(r, morph, wx, wz.sub(eps)).xyz.toVar();
    const dU = sampleBlendedCascade(r, morph, wx, wz.add(eps)).xyz.toVar();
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

    // Cascade-scaled detail normals (Crest 2019) + broad rolling swell normals so grazing distant water NEVER flattens
    // into dead mirror glass even on low-anisotropy GPUs.
    const windMul = float(0.55).add(max(uWind, 0).mul(0.65));
    const detailAt = (scaleM: N) => {
      const sp = uTime.mul(0.08).mul(windMul).div(scaleM.sqrt());
      const uvA = vec2(wx, wz).div(scaleM).add(vec2(sp.mul(0.85), sp.mul(0.52)));
      const uvB = vec2(wx, wz).div(scaleM.mul(1.62)).sub(vec2(sp.mul(0.48), sp.mul(-0.71)));
      const nA = waterNormals.sample(uvA).bias(float(-1.2)).xyz.mul(2).sub(1);
      const nB = waterNormals.sample(uvB).bias(float(-1.2)).xyz.mul(2).sub(1);
      return vec2(nA.x.add(nB.x), nA.y.add(nB.y)).mul(0.5);
    };
    const s0 = min(cExt.mul(0.11), float(3.8)).toVar();
    const fineDet = mix(detailAt(s0), detailAt(s0.mul(1.8)), morph);
    // Broad 16 m lake-swell ripples stay crisp all the way to the far shore at grazing angles.
    const swellSp = uTime.mul(0.025).mul(windMul);
    const swA = waterNormals.sample(vec2(wx, wz).div(16.0).add(vec2(swellSp, swellSp.mul(0.6)))).xyz.mul(2).sub(1);
    const swB = waterNormals.sample(vec2(wx, wz).div(27.0).sub(vec2(swellSp.mul(0.7), swellSp.mul(-0.5)))).xyz.mul(2).sub(1);
    const broadDet = vec2(swA.x.add(swB.x), swA.y.add(swB.y)).mul(0.5);
    const det = fineDet.mul(0.72).add(broadDet.mul(0.68)).mul(float(0.32).add(max(uWind, 0).mul(0.16))).mul(smoothstep(0.0, 0.28, depth));
    const toEye = cameraPosition.sub(positionWorld);
    const viewDist = length(toEye).toVar();
    const V = toEye.div(max(viewDist, 1e-4)).toVar();
    // Analytic rain-impact ripples on the lake surface (A4), faded cleanly with distance.
    const rainRip = rainRippleSlope(vec2(wx, wz), uTime, uRain, viewDist, 36.0).mul(smoothstep(0.0, 0.2, depth));
    const Nn = normalize(vec3(waveN.x.mul(1.25).add(det.x).add(rainRip.x), max(waveN.y, 0.35), waveN.z.mul(1.25).add(det.y).add(rainRip.y))).toVar();
    const NdotV = max(dot(Nn, V), 0.001).toVar();

    // ---- Refraction + Beer-Lambert absorption (clear golden shallows → rich deep navy-teal)
    const refrStrength = smoothstep(0.0, 0.6, depth).mul(clamp(float(6).div(viewDist.add(3)), 0.12, 1.0)).mul(0.03);
    const refrUv = clamp(screenUV.add(Nn.xz.mul(refrStrength)), 0.002, 0.998);
    const sceneBehind = viewportSharedTexture(refrUv).rgb.toVar();
    const opticalDepth = depth.div(max(NdotV, 0.35)).toVar();
    const absorb = exp(opticalDepth.negate().mul(vec3(0.95, 0.38, 0.20))).toVar();
    const shallowTint = mix(vec3(0.022, 0.095, 0.11), vec3(0.004, 0.014, 0.022), uNight);
    const deepTint = mix(vec3(0.005, 0.028, 0.055), vec3(0.002, 0.006, 0.014), uNight);
    const waterBody = mix(deepTint, shallowTint, exp(opticalDepth.negate().mul(0.45)));
    const refrCol = mix(waterBody, sceneBehind, absorb).toVar();

    // ---- Wavelength-normalised subsurface scatter glow on backlit wave crests (Crest 2019 / Sea of Thieves)
    const backLit = pow(max(dot(V, uSunDir.negate().add(Nn.mul(0.35)).normalize()), 0), 3.5);
    const sunUp = smoothstep(-0.05, 0.25, uSunDir.y).mul(float(1).sub(uNight));
    const scatterAmt = clamp(vScatter.add(max(vWaveY, 0).mul(2.8)), 0, 1).mul(backLit.mul(0.75).add(0.25)).mul(sunUp);
    const scatterCol = vec3(0.03, 0.26, 0.25).mul(uSunCol).mul(scatterAmt).mul(1.0);
    const underWater = refrCol.add(scatterCol).toVar();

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
    const reflFade = smoothstep(0.04, 0.35, depth);
    const waterRgb = mix(underWater, mirrorCol, clamp(fresnel.mul(reflFade), 0, 1)).add(sunSpec.mul(reflFade)).toVar();

    // ---- Organic lacy foam: noise-broken shoreline edge + Jacobian crest whitecaps + boat wake foam
    const foamN1 = fxNoise(vec2(wx, wz).mul(1.8).add(vec2(uTime.mul(0.16), uTime.mul(-0.11))));
    const foamN2 = fxNoise(vec2(wx, wz).mul(5.2).sub(vec2(uTime.mul(0.28), uTime.mul(0.19))));
    const lacy = foamN1.mul(0.55).add(foamN2.mul(0.45)).toVar();
    const foamTex = waterNormals.sample(vec2(wx, wz).mul(0.75).add(vec2(uTime.mul(0.03), uTime.mul(-0.02)))).r;
    // Delicate lapping foam strictly at the breaking water's edge, faded with distance so far shores never alias into a dashed ring.
    const shoreWave = sin(depth.mul(24.0).sub(uTime.mul(2.2)).add(lacy.mul(6.0))).mul(0.5).add(0.5);
    const shoreDistFade = float(1).sub(smoothstep(24.0, 58.0, viewDist));
    const shoreBand = smoothstep(0.24, 0.01, depth).mul(shoreFade).mul(shoreDistFade)
      .mul(smoothstep(0.62, 0.92, lacy.mul(0.85).add(shoreWave.mul(0.35))))
      .mul(0.55);
    const crestFoam = smoothstep(0.70, 0.25, J).mul(smoothstep(0.42, 0.80, lacy.mul(0.65).add(foamTex.mul(0.45)))).mul(clamp(uWind, 0, 1.5));
    const wakeFoam = wkCenter.y.mul(smoothstep(0.28, 0.78, lacy.mul(0.7).add(wkCenter.y.mul(0.45))));
    const foam = clamp(shoreBand.add(crestFoam.mul(0.55)).add(wakeFoam.mul(0.80)), 0, 1).toVar();
    const foamCol = mix(vec3(0.84, 0.89, 0.92).mul(uSunCol.mul(0.52).add(uSkyCol.mul(0.55))), vec3(0.08, 0.11, 0.16), uNight);
    const finalCol = mix(waterRgb, foamCol, foam).toVar();

    // ---- Show → water cascades debug overlay (Crest-style colour bands + morph seam + grid lines)
    If(uDebugCascades.greaterThan(0.5), () => {
      const c0 = vec3(0.95, 0.32, 0.22); // 16 m
      const c1 = vec3(0.25, 0.85, 0.35); // 32 m
      const c2 = vec3(0.18, 0.78, 0.92); // 64 m
      const c3 = vec3(0.28, 0.42, 0.96); // 128 m
      const bandCol = select(r.lessThan(0.5), mix(c0, c1, morph), select(r.lessThan(1.5), mix(c1, c2, morph), select(r.lessThan(2.5), mix(c2, c3, morph), c3))).toVar();
      // Subtle grid lines showing the cascade's texel scale (every 8 texels).
      const gStep = cExt.div(32);
      const gx = abs(wx.div(gStep).sub(floor(wx.div(gStep).add(0.5))));
      const gz = abs(wz.div(gStep).sub(floor(wz.div(gStep).add(0.5))));
      const grid = smoothstep(0.06, 0.0, min(gx, gz)).mul(0.35);
      // Highlight wave crests brighter.
      finalCol.assign(mix(finalCol.mul(0.35), bandCol, 0.72).add(vec3(grid)).add(vec3(max(vWaveY, 0).mul(3.0))));
    });

    return finalCol;
  })();

  material.opacityNode = Fn(() => {
    const depth = sampleLakeDepth(vWorldXZ.x, vWorldXZ.y);
    return smoothstep(0.0, 0.14, depth);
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

  // Hold live shadows and hide non-mirror objects (grass, transmissive meshes, sprites, flare) during mirror draw.
  const shown: boolean[] = [];
  let restoreMirrorShadows: (() => void) | null = null;
  mesh.onBeforeRender = () => {
    notInMirror.forEach((m, i) => { shown[i] = m.visible; m.visible = false; });
    restoreMirrorShadows = holdShadows(scene);
  };
  mesh.onAfterRender = () => {
    restoreMirrorShadows?.();
    restoreMirrorShadows = null;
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
                  // Combine geometric refracted caustics with subtle animated caustic web on sunlit shallows only.
                  const w1 = fxNoise(positionWorld.xz.mul(1.7).add(vec2(uTime.mul(0.32), uTime.mul(-0.20))));
                  const w2 = fxNoise(positionWorld.xz.mul(2.5).sub(vec2(uTime.mul(0.24), uTime.mul(0.29))));
                  const web = pow(float(1).sub(clamp(abs(w1.sub(w2)).mul(2.2), 0, 1)), 5.0);
                  const fade = smoothstep(0.06, 0.35, subDepth).mul(smoothstep(2.1, 0.45, subDepth));
                  out.addAssign(caust.mul(0.35).add(uSunCol.mul(web).mul(0.11)).mul(fade).mul(uCausticsIntensity));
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
      uSunCol.value.copy(sunColor);
      uNight.value = night;
      uSkyCol.value.setRGB(0.45, 0.62, 0.85).multiplyScalar(1 - 0.85 * night);
      const sunUp = Math.max(0, Math.min(1, (sunDir.y + 0.02) / 0.18)) * (1 - night);
      uCausticsIntensity.value = causticsEnabled && mesh.visible ? sunUp : 0;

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
      for (const rt of cascadeRTs) rt.dispose();
      for (const m of simMats) m.dispose();
      causticsGeo.dispose();
      causticsMat.dispose();
      causticsRT.dispose();
    },
  };
}
