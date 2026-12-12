/**
 * Batch E2 + E3 + E4 + E5:
 *  - E2: Frustum-aligned 3D **Froxel Volumetric Fog** (`64×36×32` grid packed into an `8×4` tile atlas `512×144`
 *        RGBA16F — identical on WebGPU & WebGL 2) with terrain-aware lake basin mist, sun + plaza lamp + campfire
 *        in-scattering, Cornette-Shanks / dual-lobe HG phase, configurable linear↔log slices, and `Show → froxel slices`.
 *  - E3 + E4: Lakeside stone **Campfire** + flickering fire light + tight-AABB **Volumetric Smoke Plume** marched in
 *        world space with wind-bent eroded 3D billows, blackbody ember base glow, and **Moment vs Beer** self-shadowing.
 *  - E5: `256²` top-down **Long-Range Terrain Shadow Map** marched through the terrain heightfield toward the sun
 *        (updated only when the sun moves > 0.5°) for soft mountain shadows beyond CSM range.
 */
import * as THREE from 'three/webgpu';
import {
  abs, clamp, context, dot, exp, float, floor, Fn, fract, getViewPosition, If, length, log, Loop, max, min, mix,
  normalize, positionGeometry, pow, screenUV, select, sin, smoothstep, step, texture, uniform, varying, vec2, vec3, vec4,
} from 'three/tsl';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { fxNoise } from './shaderfx';
import { heightAt, LAKE, NO_DEPTH } from './world';
import { TERRAIN_HALF, TERRAIN_SIZE, type TerrainMaps } from './terrain-lod';
import { FLUID_MAX_OFF, FLUID_MIN_OFF, FLUID_SIZE, sampleFluid3D } from './fluid3d';
import type { CloudSystem } from './clouds';

type N = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export const CAMPFIRE_POS = new THREE.Vector3(-15.2, 0.25, 13.8);

const FROXEL_X = 64;
const FROXEL_Y = 36;
const FROXEL_Z = 32;
const ATLAS_COLS = 8;
const ATLAS_ROWS = 4; // 8 × 4 = 32 slices
const ATLAS_W = FROXEL_X * ATLAS_COLS; // 512
const ATLAS_H = FROXEL_Y * ATLAS_ROWS; // 144
const FROXEL_NEAR = 0.5;
const FROXEL_FAR = 180.0;

const froxelQuad = new THREE.QuadMesh(new THREE.NodeMaterial());
let froxelState = undefined as unknown as THREE.RendererUtils.RendererState;

/** Map normalized depth slice s ∈ [0, 1] to world view distance z ∈ [NEAR, FAR] (linear ↔ log blend). */
const sliceToZ = (s: N, logBlend: N): N => {
  const zLin = mix(float(FROXEL_NEAR), float(FROXEL_FAR), s);
  const zLog = float(FROXEL_NEAR).mul(pow(float(FROXEL_FAR / FROXEL_NEAR), s));
  return mix(zLin, zLog, logBlend);
};

/** Inverse map from view distance z → slice index s ∈ [0, 1] (fast analytic approx matching sliceToZ). */
const zToSlice = (z: N, logBlend: N): N => {
  const sLin = clamp(z.sub(FROXEL_NEAR).div(FROXEL_FAR - FROXEL_NEAR), 0.0, 1.0);
  const sLog = clamp(log(max(z, float(FROXEL_NEAR)).div(FROXEL_NEAR)).div(Math.log(FROXEL_FAR / FROXEL_NEAR)), 0.0, 1.0);
  return mix(sLin, sLog, logBlend);
};

/** Sample slice index `sliceIdx` (0..31 integer float) at screen UV `uv01` inside the 8×4 packed atlas. */
const sampleAtlasSlice = (tex: THREE.Texture, uv01: N, sliceIdx: N): N => {
  const col = sliceIdx.mod(ATLAS_COLS);
  const row = floor(sliceIdx.div(ATLAS_COLS));
  const clamped = clamp(uv01, vec2(0.5 / FROXEL_X, 0.5 / FROXEL_Y), vec2(1 - 0.5 / FROXEL_X, 1 - 0.5 / FROXEL_Y));
  const atlasUv = vec2(col.add(clamped.x).div(ATLAS_COLS), row.add(clamped.y).div(ATLAS_ROWS));
  return texture(tex, atlasUv).level(float(0));
};

export interface FroxelUniforms {
  uProjInv: N & { value: THREE.Matrix4 };
  uCamWorld: N & { value: THREE.Matrix4 };
  uCamPos: N & { value: THREE.Vector3 };
  uSunDir: N & { value: THREE.Vector3 };
  uSunCol: N & { value: THREE.Color };
  uFogCol: N & { value: THREE.Color };
  uTime: N & { value: number };
  uRain: N & { value: number };
  uNight: N & { value: number };
  uSnow: N & { value: number };
  /** 0 = linear slices, 1 = log slices (default 0.78). */
  uLogBlend: N & { value: number };
  /** 0 = dual-lobe HG, 1 = Cornette-Shanks phase. */
  uPhaseMode: N & { value: number };
  uFireIntensity: N & { value: number };
  /** Optional sun-shaft depth matrix & strength for unified froxel light shafts (eliminating redundant VolumetricLightNode on Ultra). */
  uVolMat?: N & { value: THREE.Matrix4 };
  uVolStrength?: N & { value: number };
}

/**
 * E2: Two-pass 3D Froxel Volumetric Fog node (`inject` + `integrate` in `512×144` RGBA16F packed tile atlases).
 */
export class FroxelFogNode extends THREE.TempNode {
  static get type(): string { return 'FroxelFogNode'; }
  private readonly injectRT: THREE.RenderTarget;
  private readonly accumRT: THREE.RenderTarget;
  private readonly injectMat = new THREE.NodeMaterial();
  private readonly accumMat = new THREE.NodeMaterial();

  constructor(
    private readonly u: FroxelUniforms,
    private readonly depthTex: N,
    private readonly clouds: CloudSystem | null,
    private readonly terrainShadowTex: THREE.Texture | null,
    private readonly sliceDebug: boolean,
    private readonly volShadowDepth: N | null = null,
  ) {
    super('vec4');
    const makeRt = (name: string) => {
      const rt = new THREE.RenderTarget(ATLAS_W, ATLAS_H, { type: THREE.HalfFloatType, depthBuffer: false });
      rt.texture.minFilter = rt.texture.magFilter = THREE.LinearFilter;
      rt.texture.generateMipmaps = false;
      rt.texture.name = name;
      return rt;
    };
    this.injectRT = makeRt('froxel: scatter+density');
    this.accumRT = makeRt('froxel: integrated');
    this.injectMat.depthTest = this.injectMat.depthWrite = false;
    this.accumMat.depthTest = this.accumMat.depthWrite = false;
    this.buildMaterials();
  }

  /** Render inject + front-to-back integrate passes at nesting depth 0 (called from post.update(), avoiding nested WebGPU command encoders on Safari/iPadOS). */
  render(renderer: THREE.WebGPURenderer): void {
    froxelState = THREE.RendererUtils.resetRendererState(renderer, froxelState);
    renderer.autoClear = false;
    froxelQuad.material = this.injectMat;
    renderer.setRenderTarget(this.injectRT);
    froxelQuad.render(renderer);
    froxelQuad.material = this.accumMat;
    renderer.setRenderTarget(this.accumRT);
    froxelQuad.render(renderer);
    THREE.RendererUtils.restoreRendererState(renderer, froxelState);
  }

  private buildMaterials(): void {
    // Pass 1: Evaluate media density + sun/sky/lamp/campfire in-scattering at every froxel (64×36×32)
    this.injectMat.fragmentNode = Fn(() => {
      const px = floor(screenUV.mul(vec2(ATLAS_W, ATLAS_H))).toVar();
      const col = floor(px.x.div(FROXEL_X));
      const row = floor(px.y.div(FROXEL_Y));
      const slice = row.mul(ATLAS_COLS).add(col).toVar();
      const cellUv = vec2(px.x.mod(FROXEL_X).add(0.5).div(FROXEL_X), px.y.mod(FROXEL_Y).add(0.5).div(FROXEL_Y)).toVar();

      // Reconstruct world-space froxel centre using Three's backend-aware getViewPosition (WebGPU [0..1] & WebGL 2 [-1..1] safe!)
      const rayView: N = normalize(getViewPosition(cellUv, float(0.5), this.u.uProjInv));
      const sMid = slice.add(0.5).div(FROXEL_Z);
      const zDist = sliceToZ(sMid, this.u.uLogBlend).toVar();
      const viewPos = rayView.mul(zDist.div(max(rayView.z.negate(), 0.08)));
      const wp = this.u.uCamWorld.mul(vec4(viewPos, 1.0)).xyz.toVar();
      const dir = normalize(wp.sub(this.u.uCamPos)).toVar();

      // Terrain-aware fog map: keep foreground plaza (0-18 m) crystal crisp; let cool golden mist pool over the lake & valley
      const nearRamp = smoothstep(7.0, 26.0, zDist);
      const hAbove = max(wp.y.add(1.0), 0.0);
      const baseDens = float(0.00055).add(this.u.uRain.mul(0.0014)).add(this.u.uSnow.mul(0.0012))
        .mul(exp(hAbove.negate().mul(0.055))).mul(nearRamp);
      // Lake basin mist pool centred over LAKE (x=0, z=48)
      const lakeD = length(vec2(wp.x.sub(LAKE.x), wp.z.sub(LAKE.z).mul(0.85)));
      const lakeMist = float(1.0).sub(smoothstep(LAKE.r * 0.35, LAKE.r * 1.25, lakeD))
        .mul(exp(max(wp.y.add(0.4), 0.0).negate().mul(0.26)))
        .mul(float(0.0016).add(this.u.uRain.mul(0.0020)));
      // Subtle animated 3D mist wisps
      const wisp = fxNoise(wp.xz.mul(0.032).add(vec2(this.u.uTime.mul(0.03), this.u.uTime.mul(-0.02))));
      const density = baseDens.add(lakeMist.mul(mix(0.55, 1.35, wisp))).toVar();

      // Sun phase function: dual-lobe HG vs Cornette-Shanks
      const cosT = dot(dir, this.u.uSunDir).toVar();
      const g = float(0.62);
      const g2 = g.mul(g);
      const hgFwd = float(1.0).sub(g2).div(pow(max(float(1.0).add(g2).sub(g.mul(2.0).mul(cosT)), 0.04), 1.5)).mul(0.08);
      const hgBack = float(0.84).div(pow(max(float(1.16).add(cosT.mul(0.8)), 0.08), 1.5)).mul(0.04);
      const dualHg = mix(hgBack, hgFwd, 0.72);
      const cs = float(3.0).mul(float(1.0).sub(g2)).div(float(2.0).mul(float(2.0).add(g2)))
        .mul(float(1.0).add(cosT.mul(cosT))).div(pow(max(float(1.0).add(g2).sub(g.mul(2.0).mul(cosT)), 0.04), 1.5)).mul(0.09);
      const phase = mix(dualHg, cs, this.u.uPhaseMode).toVar();

      // Sun visibility from cloud shadow map + terrain horizon shadow map
      const sunVis = float(1.0).toVar();
      if (this.clouds) {
        const cUv = wp.xz.div(900.0).add(0.5);
        const inC = cUv.x.greaterThan(0).and(cUv.x.lessThan(1)).and(cUv.y.greaterThan(0)).and(cUv.y.lessThan(1));
        const cSh = texture(this.clouds.shadowTexture, clamp(cUv, 0.005, 0.995)).level(float(0)).r;
        sunVis.mulAssign(select(inC, mix(float(0.35), float(1.0), cSh), float(1.0)));
      }
      if (this.terrainShadowTex) {
        const tUv = wp.xz.add(TERRAIN_HALF).div(TERRAIN_SIZE);
        const inT = tUv.x.greaterThan(0).and(tUv.x.lessThan(1)).and(tUv.y.greaterThan(0)).and(tUv.y.lessThan(1));
        const tSh = texture(this.terrainShadowTex, clamp(tUv, 0.005, 0.995)).level(float(0)).r;
        sunVis.mulAssign(select(inT, tSh, float(1.0)));
      }
      // Unified Froxel Sun Shafts: when volumetric light is enabled alongside Froxel Fog, sample the sun-view
      // depth map directly per froxel (1 depth tap in the tiny 512×144 atlas, uniform control flow for WebGL 2!).
      let shaftBoost: N = float(1.0);
      if (this.volShadowDepth && this.u.uVolMat && this.u.uVolStrength) {
        const sv = this.u.uVolMat.mul(vec4(wp, 1.0)).toVar();
        const sn = sv.xyz.div(sv.w).toVar();
        const inV = sn.x.greaterThanEqual(0).and(sn.y.greaterThanEqual(0)).and(sn.x.lessThanEqual(1)).and(sn.y.lessThanEqual(1)).and(sn.z.lessThanEqual(1));
        const vSh = select(inV, step(sn.z, this.volShadowDepth.sample(clamp(sn.xy, 0.0, 1.0)).r.add(0.0018)), float(1.0));
        sunVis.mulAssign(mix(float(1.0), vSh, this.u.uVolStrength));
        // Subtle sunlit ground-layer beam boost so shadowed colonnade & tree shafts read crisply without double-fogging.
        const nearBand = smoothstep(5.0, 16.0, zDist).mul(float(1.0).sub(smoothstep(55.0, 115.0, zDist)));
        const lowAir = exp(max(wp.y, 0.0).mul(-0.18));
        shaftBoost = float(1.0).add(vSh.mul(this.u.uVolStrength).mul(nearBand).mul(lowAir).mul(1.35));
        density.addAssign(nearBand.mul(lowAir).mul(this.u.uVolStrength).mul(0.0018));
      }

      const sunUp = smoothstep(-0.04, 0.14, this.u.uSunDir.y).mul(float(1.0).sub(this.u.uNight));
      const inscatter = (this.u.uFogCol as N).mul(0.55)
        .add((this.u.uSunCol as N).mul(phase.mul(1.65).mul(shaftBoost)).mul(sunUp).mul(sunVis)).toVar();

      // Warm plaza lamps + lakeside campfire equiangular-style scattering in the mist
      const lampOn = smoothstep(0.02, 0.45, this.u.uNight.add(float(1.0).sub(smoothstep(-0.02, 0.14, this.u.uSunDir.y)).mul(0.5)));
      const plazaD = length(wp.sub(vec3(0.0, 3.2, 0.0)));
      inscatter.addAssign(vec3(1.0, 0.68, 0.34).mul(float(1.8).div(plazaD.mul(plazaD).add(16.0))).mul(lampOn));
      const fireD = length(wp.sub(vec3(CAMPFIRE_POS.x, CAMPFIRE_POS.y + 0.9, CAMPFIRE_POS.z)));
      inscatter.addAssign(vec3(1.0, 0.46, 0.14).mul(this.u.uFireIntensity.mul(2.4).div(fireD.mul(fireD).add(4.0))));

      return vec4(inscatter.mul(density), density);
    })();
    this.injectMat.needsUpdate = true;

    // Pass 2: Front-to-back transmittance & scattering accumulation across slices 0..31
    this.accumMat.fragmentNode = Fn(() => {
      const px = floor(screenUV.mul(vec2(ATLAS_W, ATLAS_H))).toVar();
      const col = floor(px.x.div(FROXEL_X));
      const row = floor(px.y.div(FROXEL_Y));
      const targetSlice = row.mul(ATLAS_COLS).add(col).toVar();
      const cellUv = vec2(px.x.mod(FROXEL_X).add(0.5).div(FROXEL_X), px.y.mod(FROXEL_Y).add(0.5).div(FROXEL_Y)).toVar();

      const accScat = vec3(0.0).toVar();
      const accTrans = float(1.0).toVar();
      Loop(FROXEL_Z, ({ i }) => {
        const fi = float(i);
        If(fi.lessThanEqual(targetSlice), () => {
          const z0 = sliceToZ(fi.div(FROXEL_Z), this.u.uLogBlend);
          const z1 = sliceToZ(fi.add(1.0).div(FROXEL_Z), this.u.uLogBlend);
          const dz = max(z1.sub(z0), 0.05);
          const smp = sampleAtlasSlice(this.injectRT.texture, cellUv, fi).toVar();
          const dens = max(smp.a, 1e-5);
          const stepT = exp(dens.negate().mul(dz));
          const integ = smp.rgb.mul(float(1.0).sub(stepT)).div(dens);
          accScat.addAssign(accTrans.mul(integ));
          accTrans.mulAssign(stepT);
        });
      });
      return vec4(accScat, accTrans);
    })();
    this.accumMat.needsUpdate = true;
  }

  setup(): N {
    // Runtime composite sampler: interpolate between adjacent slices in `accumRT`
    return Fn(() => {
      const d = this.depthTex.sample(screenUV).r.toVar();
      const isSky = d.greaterThanEqual(0.9995);
      const vp = getViewPosition(screenUV, select(isSky, float(0.9999), d), this.u.uProjInv);
      const viewZ = select(isSky, float(FROXEL_FAR), max(vp.z.negate(), float(FROXEL_NEAR))).toVar();
      const s = zToSlice(viewZ, this.u.uLogBlend).mul(FROXEL_Z - 1).toVar();
      const s0 = clamp(floor(s), 0.0, FROXEL_Z - 1).toVar();
      const s1 = clamp(s0.add(1.0), 0.0, FROXEL_Z - 1).toVar();
      const f = fract(s);
      const v0 = sampleAtlasSlice(this.accumRT.texture, screenUV, s0);
      const v1 = sampleAtlasSlice(this.accumRT.texture, screenUV, s1);
      const res: N = mix(v0, v1, f).toVar();

      if (this.sliceDebug) {
        // Visualize froxel logarithmic depth slice bands + density heat
        const band = fract(s0.mul(0.23)).toVar();
        const sliceCol = mix(vec3(0.04, 0.22, 0.78), vec3(0.92, 0.28, 0.05), s0.div(FROXEL_Z));
        const line = float(1.0).sub(smoothstep(0.0, 0.08, abs(f.sub(0.5)).mul(2.0).sub(0.86)));
        const densGlow = float(1.0).sub(res.a);
        return vec4(mix(sliceCol.mul(mix(0.35, 0.85, band)), vec3(1.0), line.mul(0.55)).add(vec3(0.05, 0.65, 0.55).mul(densGlow)), 1.0);
      }
      // Keep sky pixels crisp and vivid so deep alpine blue sky & sunlit clouds never get veiled in pale fog
      return select(isSky, vec4(res.rgb.mul(0.14), mix(float(1.0), res.a, 0.14)), res);
    })();
  }

  dispose(): void {
    this.injectRT.dispose();
    this.accumRT.dispose();
    this.injectMat.dispose();
    this.accumMat.dispose();
    super.dispose();
  }
}

// =========================================================================
// E3 + E4: Lakeside Campfire Mesh + Flickering Point Light + Volumetric Smoke Plume
// =========================================================================

export interface Campfire {
  group: THREE.Group;
  light: THREE.PointLight;
  emberMat: THREE.MeshStandardNodeMaterial;
  fireIntensity: number;
  update(time: number, night: number, enabled: boolean): void;
  dispose(): void;
}

export function buildCampfire(scene: THREE.Scene): Campfire {
  CAMPFIRE_POS.y = heightAt(CAMPFIRE_POS.x, CAMPFIRE_POS.z);
  const group = new THREE.Group();
  group.position.copy(CAMPFIRE_POS);
  group.name = 'campfire';

  // Ring of 10 fieldstones merged into 1 static draw call
  const stoneParts: THREE.BufferGeometry[] = [];
  for (let i = 0; i < 10; i++) {
    const a = (i / 10) * Math.PI * 2;
    const g = new THREE.DodecahedronGeometry(0.22 + (i % 3) * 0.03, 0);
    g.scale(1.15, 0.68, 0.95);
    g.rotateY(a + i * 0.7);
    g.translate(Math.cos(a) * 0.62, 0.09, Math.sin(a) * 0.62);
    stoneParts.push(g.index ? g.toNonIndexed() : g);
  }
  const ringGeo = mergeGeometries(stoneParts)!;
  for (const p of stoneParts) p.dispose();
  const ringMat = new THREE.MeshStandardNodeMaterial({ color: 0x5c5750, roughness: 0.92 });
  const ringMesh = new THREE.Mesh(ringGeo, ringMat);
  ringMesh.castShadow = true;
  ringMesh.receiveShadow = true;
  ringMesh.name = 'campfire stones';
  group.add(ringMesh);

  // Crossed charred logs + glowing ember bed merged into 1 draw call
  const logParts: THREE.BufferGeometry[] = [];
  for (let i = 0; i < 4; i++) {
    const a = (i / 4) * Math.PI + 0.25;
    const cyl = new THREE.CylinderGeometry(0.055, 0.075, 0.92, 6);
    cyl.rotateZ(Math.PI * 0.5 - 0.28);
    cyl.rotateY(a);
    cyl.translate(0, 0.16, 0);
    logParts.push(cyl.index ? cyl.toNonIndexed() : cyl);
  }
  const emberBed = new THREE.ConeGeometry(0.36, 0.22, 8);
  emberBed.translate(0, 0.09, 0);
  logParts.push(emberBed.index ? emberBed.toNonIndexed() : emberBed);
  const logsGeo = mergeGeometries(logParts)!;
  for (const p of logParts) p.dispose();

  const emberMat = new THREE.MeshStandardNodeMaterial({
    color: 0x261812,
    emissive: new THREE.Color(0xff4a0a),
    emissiveIntensity: 8.0,
    roughness: 0.85,
  });
  const logsMesh = new THREE.Mesh(logsGeo, emberMat);
  logsMesh.name = 'campfire embers';
  group.add(logsMesh);

  // Flickering warm campfire light (castShadow = false so 0 extra cube shadow passes / 0 extra samplers!)
  const light = new THREE.PointLight(0xff7828, 22, 24, 1.8);
  light.position.set(0, 0.65, 0);
  light.castShadow = false;
  group.add(light);

  scene.add(group);

  const cf: Campfire = {
    group,
    light,
    emberMat,
    fireIntensity: 1.0,
    update(time, night, enabled) {
      group.visible = enabled;
      if (!enabled) {
        cf.fireIntensity = 0;
        light.intensity = 0;
        return;
      }
      const flick = 0.82 + 0.18 * Math.sin(time * 9.3) * Math.cos(time * 14.7) + 0.08 * Math.sin(time * 23.1);
      cf.fireIntensity = flick;
      light.intensity = (16 + night * 18) * flick;
      emberMat.emissiveIntensity = (6.5 + night * 5.0) * flick;
    },
    dispose() {
      ringGeo.dispose();
      ringMat.dispose();
      logsGeo.dispose();
      emberMat.dispose();
    },
  };
  return cf;
}

/**
 * E3 + E4: Tight-AABB 3D volumetric campfire smoke plume + flickering flame core with Moment vs Beer self-shadowing.
 * Returns `vec4(radiance.rgb, transmittance)` evaluated ONLY for pixels intersecting the plume's 3D bounding box.
 */
export function campfireSmokeMarch(params: {
  camPos: N;
  dir: N;
  sceneDist: N;
  sunDir: N;
  sunCol: N;
  skyCol: N;
  time: N;
  wind: N;
  enabled: N;
  momentShadow: N;
  fireIntensity: N;
  screenUv: N;
  fluidAtlas?: THREE.Texture | null;
  fluidEnabled?: N;
  fluidDebug?: boolean;
}): N {
  const {
    camPos, dir, sceneDist, sunDir, sunCol, skyCol, time, wind, enabled, momentShadow, fireIntensity, screenUv,
    fluidAtlas, fluidEnabled, fluidDebug,
  } = params;
  return Fn(() => {
    const outCol = vec3(0.0).toVar();
    const outTrans = float(1.0).toVar();

    If(enabled.greaterThan(0.5), () => {
      // Plume AABB around CAMPFIRE_POS, widened slightly downwind (matches Fluid3D 24×28×24 volume)
      const bMin = vec3(CAMPFIRE_POS.x + FLUID_MIN_OFF.x, CAMPFIRE_POS.y + FLUID_MIN_OFF.y, CAMPFIRE_POS.z + FLUID_MIN_OFF.z);
      const bMax = vec3(CAMPFIRE_POS.x + FLUID_MAX_OFF.x, CAMPFIRE_POS.y + FLUID_MAX_OFF.y, CAMPFIRE_POS.z + FLUID_MAX_OFF.z);
      const invBox = vec3(1.0 / FLUID_SIZE.x, 1.0 / FLUID_SIZE.y, 1.0 / FLUID_SIZE.z);
      const invD = vec3(1.0).div(select(abs(dir).lessThan(1e-5), vec3(1e-5), dir));
      const t0 = bMin.sub(camPos).mul(invD);
      const t1 = bMax.sub(camPos).mul(invD);
      const tNearV = min(t0, t1);
      const tFarV = max(t0, t1);
      const tEnter = max(max(tNearV.x, max(tNearV.y, tNearV.z)), float(0.05)).toVar();
      const tExit = min(min(tFarV.x, min(tFarV.y, tFarV.z)), sceneDist).toVar();

      If(tExit.greaterThan(tEnter), () => {
        const span = tExit.sub(tEnter).toVar();
        const steps = fluidAtlas ? 16 : 14;
        const stepLen = span.div(steps).toVar();
        // IGN jitter hides step slicing cleanly
        const px = screenUv.mul(vec2(1280.0, 720.0)).add(fract(time.mul(13.7)).mul(5.588238));
        const jitter = fract(float(52.9829189).mul(fract(dot(px, vec2(0.06711056, 0.00583715)))));

        const baseOrigin = vec3(CAMPFIRE_POS.x, CAMPFIRE_POS.y + 0.15, CAMPFIRE_POS.z);
        const windDrift = vec2(wind.mul(0.28).add(0.08), wind.mul(0.14)).toVar();

        Loop(steps, ({ i }) => {
          If(outTrans.greaterThan(0.04), () => {
            const t = tEnter.add(float(i).add(jitter).mul(stepLen));
            const wp = camPos.add(dir.mul(t)).toVar();
            const rel = wp.sub(baseOrigin).toVar();
            const h = rel.y.toVar();
            If(h.greaterThan(0.0).and(h.lessThan(13.6)), () => {
              const dens = float(0.0).toVar();
              const flameMask = float(0.0).toVar();
              const velVis = vec3(0.0).toVar();
              const centerXZ = windDrift.mul(h.mul(h).mul(0.055).add(h.mul(0.16))).toVar();

              const runAnalytic = () => {
                const hNorm = clamp(h.div(12.5), 0.0, 1.0);
                const rHoriz = length(rel.xz.sub(centerXZ)).toVar();
                const plumeRad = float(0.42).add(hNorm.mul(2.35)).toVar();
                const p1 = wp.xz.sub(centerXZ).mul(0.55).add(vec2(h.mul(0.28).sub(time.mul(0.65)), time.mul(0.22)));
                const p2 = wp.xz.sub(centerXZ).mul(1.25).add(vec2(time.mul(-0.4), h.mul(0.62).sub(time.mul(1.35))));
                const billow = fxNoise(p1).mul(0.65).add(fxNoise(p2).mul(0.35)).toVar();
                const radial = float(1.0).sub(smoothstep(plumeRad.mul(0.18), plumeRad, rHoriz.add(billow.sub(0.5).mul(plumeRad.mul(0.55)))));
                const vertFade = smoothstep(0.0, 0.65, h).mul(float(1.0).sub(smoothstep(7.0, 12.8, h)));
                dens.assign(radial.mul(vertFade).mul(smoothstep(0.24, 0.72, billow)).mul(0.85));
                flameMask.assign(
                  float(1.0).sub(smoothstep(0.08, 0.44, rHoriz.add(billow.sub(0.5).mul(0.22))))
                    .mul(float(1.0).sub(smoothstep(0.15, 1.18, h)))
                    .mul(smoothstep(0.32, 0.68, billow)),
                );
              };

              if (fluidAtlas && fluidEnabled) {
                If(fluidEnabled.greaterThan(0.5), () => {
                  // v1.3.0: Sample live 3D Stam Eulerian fluid volume (smoke density, blackbody heat, velocity field)
                  const uvw = wp.sub(bMin).mul(invBox).toVar();
                  const fs = sampleFluid3D(fluidAtlas, uvw).toVar();
                  // Sub-voxel curl billow erosion keeps smoke wisps sculpted & textured even at close inspection
                  const m1 = fxNoise(wp.xz.mul(0.75).add(vec2(h.mul(0.35).sub(time.mul(0.95)), time.mul(0.32))));
                  const m2 = fxNoise(wp.xz.mul(1.85).add(vec2(time.mul(-0.55), h.mul(0.8).sub(time.mul(1.6)))));
                  const micro = m1.mul(0.62).add(m2.mul(0.38));
                  dens.assign(clamp(fs.r.mul(smoothstep(0.16, 0.78, micro)).mul(1.15), 0.0, 1.15));
                  const lowFlame = float(1.0).sub(smoothstep(0.45, 1.55, h));
                  flameMask.assign(clamp(fs.g.mul(lowFlame).mul(smoothstep(0.22, 0.72, micro)).mul(1.25), 0.0, 1.0));
                  velVis.assign(vec3(
                    abs(fs.b.sub(0.5)).mul(2.4),
                    clamp(fs.a.sub(0.22).mul(1.8), 0.0, 1.0),
                    clamp(fs.r.mul(1.4), 0.0, 1.0),
                  ));
                }).Else(() => {
                  runAnalytic();
                });
              } else {
                runAnalytic();
              }

              const flameCol = mix(vec3(1.0, 0.22, 0.02), vec3(1.0, 0.85, 0.36), clamp(float(1.0).sub(h.div(1.25)), 0.0, 1.0))
                .mul(fireIntensity.mul(14.0));

              If(dens.greaterThan(0.004).or(flameMask.greaterThan(0.01)), () => {
                if (fluidDebug) {
                  // Show → fluid velocity: R = horizontal shear/wind, G = buoyant updraft, B = advected smoke density
                  const stepT = exp(dens.negate().mul(stepLen).mul(1.5));
                  outCol.addAssign(outTrans.mul(velVis.mul(2.2).mul(float(1.0).sub(stepT))));
                  outTrans.mulAssign(stepT);
                } else {
                  // E4: Moment shadow map approximation vs raw Beer shadow
                  const sunStep = wp.add(sunDir.mul(0.95));
                  const sOcc = float(0.0).toVar();
                  if (fluidAtlas && fluidEnabled) {
                    If(fluidEnabled.greaterThan(0.5), () => {
                      const sUvw = sunStep.sub(bMin).mul(invBox);
                      sOcc.assign(sampleFluid3D(fluidAtlas, sUvw).r.mul(1.2));
                    }).Else(() => {
                      const sRel = sunStep.sub(baseOrigin);
                      const sRad = float(0.42).add(clamp(sRel.y.div(12.5), 0.0, 1.0).mul(2.35));
                      sOcc.assign(float(1.0).sub(smoothstep(sRad.mul(0.15), sRad, length(sRel.xz.sub(centerXZ)))));
                    });
                  } else {
                    const sRel = sunStep.sub(baseOrigin);
                    const sRad = float(0.42).add(clamp(sRel.y.div(12.5), 0.0, 1.0).mul(2.35));
                    sOcc.assign(float(1.0).sub(smoothstep(sRad.mul(0.15), sRad, length(sRel.xz.sub(centerXZ)))));
                  }
                  const beerSh = exp(sOcc.negate().mul(2.4));
                  const momentSh = max(beerSh, exp(sOcc.negate().mul(0.75)).mul(0.68));
                  const selfShadow = mix(beerSh, momentSh, momentShadow);

                  // Warm fire uplight illuminating the underside of the curling smoke column
                  const fireUp = vec3(1.0, 0.45, 0.12).mul(fireIntensity.mul(1.8).div(h.mul(h).add(0.85)));
                  const sunUp = smoothstep(-0.04, 0.14, sunDir.y);
                  const smokeCol = vec3(0.42, 0.43, 0.46)
                    .mul(skyCol.mul(0.85).add(sunCol.mul(selfShadow.mul(1.4).mul(sunUp))))
                    .add(fireUp);

                  const stepT = exp(dens.negate().mul(stepLen).mul(1.45));
                  outCol.addAssign(outTrans.mul(smokeCol.mul(float(1.0).sub(stepT)).add(flameCol.mul(flameMask).mul(stepLen))));
                  outTrans.mulAssign(stepT);
                }
              });
            });
          });
        });
      });
    });

    return vec4(outCol, outTrans);
  })();
}

// =========================================================================
// E5: Long-Range Terrain Shadow Map (256² top-down height-field sun march)
// =========================================================================

export interface TerrainShadowMap {
  texture: THREE.Texture;
  /** Re-march only when sun direction moves > 0.5° (0 ms steady state). */
  update(renderer: THREE.WebGPURenderer, sunDir: THREE.Vector3, enabled: boolean): void;
  dispose(): void;
}

export function buildTerrainShadowMap(maps: TerrainMaps): TerrainShadowMap {
  const RES = 256;
  const rt = new THREE.RenderTarget(RES, RES, { type: THREE.UnsignedByteType, depthBuffer: false });
  rt.texture.minFilter = rt.texture.magFilter = THREE.LinearFilter;
  rt.texture.generateMipmaps = false;
  rt.texture.name = 'terrain horizon shadows';

  const uSunDir = uniform(new THREE.Vector3(0.5, 0.3, 0.8));
  const mat = new THREE.NodeMaterial();
  mat.depthTest = false;
  mat.depthWrite = false;
  mat.side = THREE.DoubleSide;

  const vUv = varying(vec2(positionGeometry.x.mul(0.5).add(0.5), float(0.5).sub(positionGeometry.y.mul(0.5))), 'vTsUv');
  mat.vertexNode = vec4(positionGeometry.xy, 0, 1);
  mat.fragmentNode = Fn(() => {
    const h0 = texture(maps.heightNormalTex, vUv).level(float(0)).r.toVar();
    const sDir = normalize(uSunDir).toVar();
    const shadow = float(1.0).toVar();
    If(sDir.y.greaterThan(0.01), () => {
      const horizLen = max(length(sDir.xz), 1e-4);
      const stepUv = sDir.xz.div(horizLen).div(TERRAIN_SIZE).toVar();
      const slopeTan = sDir.y.div(horizLen).toVar();
      const maxOcc = float(0.0).toVar();
      // 20 rising-stride horizon height samples out to ~240 m toward the sun
      Loop(20, ({ i }) => {
        const fi = float(i).add(1.0);
        const distM = fi.mul(fi).mul(0.62);
        const suv = vUv.add(stepUv.mul(distM));
        const inB = suv.x.greaterThan(0.0).and(suv.x.lessThan(1.0)).and(suv.y.greaterThan(0.0)).and(suv.y.lessThan(1.0));
        const hs = texture(maps.heightNormalTex, clamp(suv, 0.002, 0.998)).level(float(0)).r;
        const rayH = h0.add(slopeTan.mul(distM));
        const penumbra = clamp(hs.sub(rayH).div(max(distM.mul(0.08), 1.5)), 0.0, 1.0);
        maxOcc.assign(max(maxOcc, select(inB, penumbra, float(0.0))));
      });
      shadow.assign(float(1.0).sub(maxOcc.mul(0.72)));
    }).Else(() => {
      shadow.assign(float(0.35));
    });
    return vec4(shadow, shadow, shadow, 1.0);
  })();

  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat);
  quad.frustumCulled = false;
  const sc = new THREE.Scene();
  sc.add(quad);
  const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const lastSun = new THREE.Vector3(9, 9, 9);

  return {
    texture: rt.texture,
    update(renderer, sunDir, enabled) {
      if (!enabled) return;
      if (sunDir.distanceTo(lastSun) < 0.009) return;
      lastSun.copy(sunDir);
      uSunDir.value.copy(sunDir);
      const prev = renderer.getRenderTarget();
      const prevAuto = renderer.autoClear;
      renderer.autoClear = false;
      renderer.setRenderTarget(rt);
      renderer.render(sc, cam);
      renderer.setRenderTarget(prev);
      renderer.autoClear = prevAuto;
    },
    dispose() {
      rt.dispose();
      quad.geometry.dispose();
      mat.dispose();
    },
  };
}
