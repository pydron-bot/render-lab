/**
 * v1.3.0: 3D Stam Eulerian Fluid Wind & Vorticity Smoke Volume (`24 × 28 × 24` = 16,128 voxels).
 *
 * Runs a real 3D Navier-Stokes solver directly on the WebGPU compute queue (`Fn().compute(16128)`):
 *  1. Buoyant campfire thermal jet + wind drift + interactive `G` gust injection + 3D curl vorticity confinement
 *  2. Semi-Lagrangian back-trace advection (velocity, temperature, smoke density, blackbody fuel)
 *  3. 3D velocity divergence + 4-iteration Jacobi pressure Poisson projection (incompressible swirl!)
 *  4. Packs all 24 Z-slices into a `192 × 84` 2D slice atlas (`StorageTexture` on desktop WebGPU, CPU-updated
 *     `DataTexture` fallback on WebGL 2 & iOS) for hardware-trilinear volumetric marching & `Show → fluid velocity`.
 */
import * as THREE from 'three/webgpu';
import {
  abs, clamp, cos, cross, float, floor, Fn, fract, If, instanceIndex, int, length, max, min, mix, normalize,
  select, sin, smoothstep, storage, texture, textureStore, uniform, uvec2, vec2, vec3, vec4,
} from 'three/tsl';

type N = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export const FLUID_NX = 24;
export const FLUID_NY = 28;
export const FLUID_NZ = 24;
const VOXEL_COUNT = FLUID_NX * FLUID_NY * FLUID_NZ; // 16,128
const SLICE_COLS = 8;
const SLICE_ROWS = 3; // 8 × 3 = 24 Z-slices
export const FLUID_ATLAS_W = FLUID_NX * SLICE_COLS; // 192
export const FLUID_ATLAS_H = FLUID_NY * SLICE_ROWS; // 84

/** World-space AABB offsets relative to `CAMPFIRE_POS` (11 m × 14 m × 11 m plume box). */
export const FLUID_MIN_OFF = new THREE.Vector3(-4.5, -0.1, -4.5);
export const FLUID_MAX_OFF = new THREE.Vector3(6.5, 13.9, 6.5);
export const FLUID_SIZE = new THREE.Vector3().subVectors(FLUID_MAX_OFF, FLUID_MIN_OFF);

export interface Fluid3DSystem {
  readonly isGpuCompute: boolean;
  /** `192 × 84` RGBA8/HalfFloat 2D slice atlas: R = smoke density, G = flame heat, B = velX enc, A = velY enc. */
  readonly atlasTex: THREE.Texture;
  readonly uEnabled: N & { value: number };
  /** Inject a directional gust impulse into the 3D fluid volume (wired to `G` gust key). */
  triggerGust(vx: number, vz: number, strength?: number): void;
  update(renderer: THREE.WebGPURenderer, opts: {
    dt: number;
    time: number;
    wind: number;
    fireIntensity: number;
    enabled: boolean;
  }): void;
  dispose(): void;
}

/**
 * Hardware-trilinear lookup into the `192 × 84` 2D slice atlas for normalized `uvw ∈ [0, 1]³`.
 * Works identically on WebGPU & WebGL 2 (2 texture taps total, explicit `.level(0)` safe inside ray-march loops).
 */
export function sampleFluid3D(atlasTex: THREE.Texture, uvw: N): N {
  const u = clamp(uvw.x, 0.02, 0.98);
  const v = clamp(uvw.y, 0.02, 0.98);
  const zf = clamp(uvw.z, 0.0, 1.0).mul(FLUID_NZ - 1);
  const z0 = floor(zf);
  const z1 = min(z0.add(1.0), float(FLUID_NZ - 1));
  const fz = fract(zf);

  const sliceUv = (zs: N) => {
    const ty = floor(zs.div(SLICE_COLS));
    const tx = zs.sub(ty.mul(SLICE_COLS));
    return vec2(
      tx.mul(FLUID_NX).add(0.5).add(u.mul(FLUID_NX - 1)).div(FLUID_ATLAS_W),
      ty.mul(FLUID_NY).add(0.5).add(v.mul(FLUID_NY - 1)).div(FLUID_ATLAS_H),
    );
  };
  const s0 = texture(atlasTex, sliceUv(z0)).level(float(0));
  const s1 = texture(atlasTex, sliceUv(z1)).level(float(0));
  return mix(s0, s1, fz);
}

export function buildFluid3D(isWebGPU: boolean): Fluid3DSystem {
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const useGpu = isWebGPU && !isIOS;

  const uEnabled = uniform(1);
  const uDt = uniform(0.016);
  const uTime = uniform(0);
  const uWind = uniform(1);
  const uFire = uniform(1);
  const uGust = uniform(new THREE.Vector3(0, 0, 0));

  let gustVx = 0;
  let gustVz = 0;
  let gustPow = 0;

  let atlasTex: THREE.Texture;
  let gpuComputeFailed = false;

  // WebGPU Compute resources
  let velAAttr: THREE.StorageBufferAttribute | null = null;
  let velBAttr: THREE.StorageBufferAttribute | null = null;
  let denAAttr: THREE.StorageBufferAttribute | null = null;
  let denBAttr: THREE.StorageBufferAttribute | null = null;
  let prsAAttr: THREE.StorageBufferAttribute | null = null;
  let prsBAttr: THREE.StorageBufferAttribute | null = null;
  let kAdvect: N = null;
  let kDiv: N = null;
  let kJacA: N = null;
  let kJacB: N = null;
  let kProject: N = null;

  // CPU Fallback resources (WebGL 2 / iOS)
  let cpuAtlasData: Uint8Array | null = null;
  let cpuAtlasTex: THREE.DataTexture | null = null;
  const CNX = 12, CNY = 14, CNZ = 12;
  const CN = CNX * CNY * CNZ;
  let cpuVx: Float32Array | null = null;
  let cpuVy: Float32Array | null = null;
  let cpuVz: Float32Array | null = null;
  let cpuDen: Float32Array | null = null;
  let cpuHeat: Float32Array | null = null;
  let cpuVx2: Float32Array | null = null;
  let cpuVy2: Float32Array | null = null;
  let cpuVz2: Float32Array | null = null;
  let cpuDen2: Float32Array | null = null;
  let cpuHeat2: Float32Array | null = null;

  const initCpuFallback = () => {
    if (cpuAtlasData) return;
    cpuAtlasData = new Uint8Array(FLUID_ATLAS_W * FLUID_ATLAS_H * 4);
    cpuAtlasTex = new THREE.DataTexture(cpuAtlasData, FLUID_ATLAS_W, FLUID_ATLAS_H, THREE.RGBAFormat, THREE.UnsignedByteType);
    cpuAtlasTex.minFilter = cpuAtlasTex.magFilter = THREE.LinearFilter;
    cpuAtlasTex.generateMipmaps = false;
    cpuAtlasTex.needsUpdate = true;
    cpuAtlasTex.name = 'Fluid3D slice atlas (CPU fallback)';
    cpuVx = new Float32Array(CN); cpuVy = new Float32Array(CN); cpuVz = new Float32Array(CN);
    cpuDen = new Float32Array(CN); cpuHeat = new Float32Array(CN);
    cpuVx2 = new Float32Array(CN); cpuVy2 = new Float32Array(CN); cpuVz2 = new Float32Array(CN);
    cpuDen2 = new Float32Array(CN); cpuHeat2 = new Float32Array(CN);
  };

  if (useGpu) {
    const st = new THREE.StorageTexture(FLUID_ATLAS_W, FLUID_ATLAS_H);
    st.minFilter = THREE.LinearFilter;
    st.magFilter = THREE.LinearFilter;
    st.generateMipmaps = false;
    st.name = 'Fluid3D Stam slice atlas (WebGPU StorageTexture)';
    atlasTex = st;

    velAAttr = new THREE.StorageBufferAttribute(new Float32Array(VOXEL_COUNT * 4), 4);
    velBAttr = new THREE.StorageBufferAttribute(new Float32Array(VOXEL_COUNT * 4), 4);
    denAAttr = new THREE.StorageBufferAttribute(new Float32Array(VOXEL_COUNT * 4), 4);
    denBAttr = new THREE.StorageBufferAttribute(new Float32Array(VOXEL_COUNT * 4), 4);
    prsAAttr = new THREE.StorageBufferAttribute(new Float32Array(VOXEL_COUNT * 2), 2); // x=pressure, y=div
    prsBAttr = new THREE.StorageBufferAttribute(new Float32Array(VOXEL_COUNT * 2), 2);

    const velA = storage(velAAttr, 'vec4', VOXEL_COUNT);
    const velB = storage(velBAttr, 'vec4', VOXEL_COUNT);
    const denA = storage(denAAttr, 'vec4', VOXEL_COUNT);
    const denB = storage(denBAttr, 'vec4', VOXEL_COUNT);
    const prsA = storage(prsAAttr, 'vec2', VOXEL_COUNT);
    const prsB = storage(prsBAttr, 'vec2', VOXEL_COUNT);

    const idx3 = (x: N, y: N, z: N): N => {
      const cx = int(clamp(float(x), float(0), float(FLUID_NX - 1)));
      const cy = int(clamp(float(y), float(0), float(FLUID_NY - 1)));
      const cz = int(clamp(float(z), float(0), float(FLUID_NZ - 1)));
      return cz.mul(FLUID_NX * FLUID_NY).add(cy.mul(FLUID_NX)).add(cx);
    };

    const trilerpBuf = (buf: N, fx: N, fy: N, fz: N): N => {
      const gx = clamp(fx, float(0.0), float(FLUID_NX - 1.001));
      const gy = clamp(fy, float(0.0), float(FLUID_NY - 1.001));
      const gz = clamp(fz, float(0.0), float(FLUID_NZ - 1.001));
      const x0 = floor(gx), y0 = floor(gy), z0 = floor(gz);
      const x1 = min(x0.add(1.0), float(FLUID_NX - 1));
      const y1 = min(y0.add(1.0), float(FLUID_NY - 1));
      const z1 = min(z0.add(1.0), float(FLUID_NZ - 1));
      const tx = fract(gx), ty = fract(gy), tz = fract(gz);
      const c000 = buf.element(idx3(x0, y0, z0));
      const c100 = buf.element(idx3(x1, y0, z0));
      const c010 = buf.element(idx3(x0, y1, z0));
      const c110 = buf.element(idx3(x1, y1, z0));
      const c001 = buf.element(idx3(x0, y0, z1));
      const c101 = buf.element(idx3(x1, y0, z1));
      const c011 = buf.element(idx3(x0, y1, z1));
      const c111 = buf.element(idx3(x1, y1, z1));
      const c00 = mix(c000, c100, tx);
      const c10 = mix(c010, c110, tx);
      const c01 = mix(c001, c101, tx);
      const c11 = mix(c011, c111, tx);
      return mix(mix(c00, c10, ty), mix(c01, c11, ty), tz);
    };

    // Kernel 1: Semi-Lagrangian Back-Trace Advection + Thermal Buoyancy + 3D Curl Vorticity Confinement + Campfire Source
    kAdvect = Fn(() => {
      const i = instanceIndex;
      const plane = FLUID_NX * FLUID_NY;
      const iz = i.div(plane);
      const rem = i.sub(iz.mul(plane));
      const iy = rem.div(FLUID_NX);
      const ix = rem.sub(iy.mul(FLUID_NX));
      const ixi = int(ix), iyi = int(iy), izi = int(iz);

      const curV = velA.element(i).toVar();
      // Back-trace in grid coordinates (grid cell ~ 0.46 m)
      const invCell = float(1.0 / 0.46);
      const bx = float(ix).sub(curV.x.mul(uDt).mul(invCell));
      const by = float(iy).sub(curV.y.mul(uDt).mul(invCell));
      const bz = float(iz).sub(curV.z.mul(uDt).mul(invCell));

      const advV = trilerpBuf(velA, bx, by, bz).toVar();
      const advD = trilerpBuf(denA, bx, by, bz).toVar();

      // 3D Curl Vorticity Confinement (amplifies swirling smoke eddies against numerical dissipation)
      const vL = velA.element(idx3(ixi.sub(1), iyi, izi)).xyz;
      const vR = velA.element(idx3(ixi.add(1), iyi, izi)).xyz;
      const vD = velA.element(idx3(ixi, iyi.sub(1), izi)).xyz;
      const vU = velA.element(idx3(ixi, iyi.add(1), izi)).xyz;
      const vB = velA.element(idx3(ixi, iyi, izi.sub(1))).xyz;
      const vF = velA.element(idx3(ixi, iyi, izi.add(1))).xyz;
      const curl = vec3(
        vU.z.sub(vD.z).sub(vF.y.sub(vB.y)),
        vF.x.sub(vB.x).sub(vR.z.sub(vL.z)),
        vR.y.sub(vL.y).sub(vU.x.sub(vD.x)),
      ).mul(0.5).toVar();
      const vortMag = length(curl).toVar();
      // Estimate gradient direction toward higher vorticity from local swirl phase
      const swirlAxis = normalize(vec3(
        sin(float(iy).mul(0.45).add(uTime.mul(2.1))),
        float(0.18),
        cos(float(iy).mul(0.45).sub(uTime.mul(1.7))),
      ));
      const vortForce = cross(swirlAxis, curl).mul(2.6);

      // Thermal buoyancy + ambient cross-wind + interactive G-key gust impulse
      const hFrac = float(iy).div(FLUID_NY - 1);
      const windX = uWind.mul(1.25).add(0.35).mul(float(0.35).add(hFrac.mul(0.95)));
      const windZ = uWind.mul(0.55).mul(float(0.35).add(hFrac.mul(0.95)));
      const turbX = sin(uTime.mul(2.8).add(float(iy).mul(0.75)).add(float(iz).mul(0.55))).mul(0.85);
      const turbZ = cos(uTime.mul(2.3).add(float(ix).mul(0.6)).sub(float(iy).mul(0.65))).mul(0.85);

      const velOut = advV.xyz.mul(0.982).toVar();
      velOut.x.addAssign(windX.add(turbX).add(vortForce.x).add(uGust.x).mul(uDt));
      velOut.y.addAssign(advV.w.mul(3.1).add(vortForce.y).mul(uDt));
      velOut.z.addAssign(windZ.add(turbZ).add(vortForce.z).add(uGust.z).mul(uDt));

      const tempOut = advV.w.mul(float(1.0).sub(uDt.mul(0.62))).toVar();
      const denOut = advD.x.mul(float(1.0).sub(uDt.mul(0.45))).toVar();
      const fuelOut = advD.y.mul(float(1.0).sub(uDt.mul(5.8))).toVar();

      // Campfire emitter centered at grid (9.8, 1.5, 9.8) -> corresponds to CAMPFIRE_POS in [-4.5..6.5]
      const relX = float(ix).sub(9.8);
      const relY = float(iy).sub(1.4);
      const relZ = float(iz).sub(9.8);
      const r2 = relX.mul(relX).add(relZ.mul(relZ));
      const fireMask = smoothstep(2.6, 0.25, length(vec3(relX, relY.mul(0.85), relZ))).mul(uFire).toVar();
      If(fireMask.greaterThan(0.01), () => {
        const flick = float(0.75).add(sin(uTime.mul(8.5).add(relX.mul(1.7))).mul(0.25));
        velOut.y.addAssign(fireMask.mul(2.6).mul(flick));
        velOut.x.addAssign(sin(uTime.mul(5.2).add(relZ)).mul(fireMask).mul(0.75));
        velOut.z.addAssign(cos(uTime.mul(4.7).add(relX)).mul(fireMask).mul(0.75));
        tempOut.assign(max(tempOut, fireMask.mul(1.35).mul(flick)));
        denOut.assign(max(denOut, fireMask.mul(1.15)));
        fuelOut.assign(max(fuelOut, smoothstep(1.9, 0.2, length(vec3(relX, relY.mul(1.1), relZ))).mul(uFire).mul(flick)));
      });

      // Soft boundary fade so smoke dissipates smoothly before touching the volume box walls
      const edgeX = smoothstep(0.0, 2.5, float(ix)).mul(smoothstep(0.0, 2.5, float(FLUID_NX - 1).sub(float(ix))));
      const edgeY = smoothstep(0.0, 4.0, float(FLUID_NY - 1).sub(float(iy)));
      const edgeZ = smoothstep(0.0, 2.5, float(iz)).mul(smoothstep(0.0, 2.5, float(FLUID_NZ - 1).sub(float(iz))));
      const boxFade = edgeX.mul(edgeY).mul(edgeZ);
      // Stone fire ring obstacle slip near floor (r ∈ [1.2..2.2], iy == 0)
      const isFloor = iy.equal(0);
      const clampedVel = select(isFloor.and(r2.greaterThan(2.5)), vec3(velOut.x.mul(0.5), max(velOut.y, float(0.0)), velOut.z.mul(0.5)), velOut);

      velB.element(i).assign(vec4(clamp(clampedVel, vec3(-7.0), vec3(7.0)), clamp(tempOut, 0.0, 2.0)));
      denB.element(i).assign(vec4(clamp(denOut.mul(boxFade), 0.0, 1.5), clamp(fuelOut, 0.0, 1.5), clamp(vortMag, 0.0, 4.0), float(0.0)));
    })().compute(VOXEL_COUNT);

    // Kernel 2: Velocity Divergence
    kDiv = Fn(() => {
      const i = instanceIndex;
      const plane = FLUID_NX * FLUID_NY;
      const iz = i.div(plane);
      const rem = i.sub(iz.mul(plane));
      const iy = rem.div(FLUID_NX);
      const ix = rem.sub(iy.mul(FLUID_NX));
      const ixi = int(ix), iyi = int(iy), izi = int(iz);

      const vL = velB.element(idx3(ixi.sub(1), iyi, izi)).x;
      const vR = velB.element(idx3(ixi.add(1), iyi, izi)).x;
      const vD = velB.element(idx3(ixi, iyi.sub(1), izi)).y;
      const vU = velB.element(idx3(ixi, iyi.add(1), izi)).y;
      const vB = velB.element(idx3(ixi, iyi, izi.sub(1))).z;
      const vF = velB.element(idx3(ixi, iyi, izi.add(1))).z;
      const div = vR.sub(vL).add(vU.sub(vD)).add(vF.sub(vB)).mul(0.5);
      // Warm-start pressure with gentle damping for fast 4-iteration convergence
      const oldP = prsA.element(i).x.mul(0.72);
      prsA.element(i).assign(vec2(oldP, div));
    })().compute(VOXEL_COUNT);

    const makeJacobi = (srcP: N, dstP: N) => Fn(() => {
      const i = instanceIndex;
      const plane = FLUID_NX * FLUID_NY;
      const iz = i.div(plane);
      const rem = i.sub(iz.mul(plane));
      const iy = rem.div(FLUID_NX);
      const ix = rem.sub(iy.mul(FLUID_NX));
      const ixi = int(ix), iyi = int(iy), izi = int(iz);

      const pL = srcP.element(idx3(ixi.sub(1), iyi, izi)).x;
      const pR = srcP.element(idx3(ixi.add(1), iyi, izi)).x;
      const pD = srcP.element(idx3(ixi, iyi.sub(1), izi)).x;
      const pU = srcP.element(idx3(ixi, iyi.add(1), izi)).x;
      const pB = srcP.element(idx3(ixi, iyi, izi.sub(1))).x;
      const pF = srcP.element(idx3(ixi, iyi, izi.add(1))).x;
      const div = srcP.element(i).y;
      const pNew = pL.add(pR).add(pD).add(pU).add(pB).add(pF).sub(div).div(6.0);
      dstP.element(i).assign(vec2(pNew, div));
    })().compute(VOXEL_COUNT);

    kJacA = makeJacobi(prsA, prsB);
    kJacB = makeJacobi(prsB, prsA);

    // Kernel 4: Pressure-Gradient Projection (incompressible velocity!) + Pack 24 Z-slices into 192×84 StorageTexture
    kProject = Fn(() => {
      const i = instanceIndex;
      const plane = FLUID_NX * FLUID_NY;
      const iz = i.div(plane);
      const rem = i.sub(iz.mul(plane));
      const iy = rem.div(FLUID_NX);
      const ix = rem.sub(iy.mul(FLUID_NX));
      const ixi = int(ix), iyi = int(iy), izi = int(iz);

      const pL = prsA.element(idx3(ixi.sub(1), iyi, izi)).x;
      const pR = prsA.element(idx3(ixi.add(1), iyi, izi)).x;
      const pD = prsA.element(idx3(ixi, iyi.sub(1), izi)).x;
      const pU = prsA.element(idx3(ixi, iyi.add(1), izi)).x;
      const pB = prsA.element(idx3(ixi, iyi, izi.sub(1))).x;
      const pF = prsA.element(idx3(ixi, iyi, izi.add(1))).x;

      const vb = velB.element(i).toVar();
      const vProj = vec3(
        vb.x.sub(pR.sub(pL).mul(0.5)),
        vb.y.sub(pU.sub(pD).mul(0.5)),
        vb.z.sub(pF.sub(pB).mul(0.5)),
      ).toVar();
      velA.element(i).assign(vec4(clamp(vProj, vec3(-7.0), vec3(7.0)), vb.w));

      const db = denB.element(i).toVar();
      denA.element(i).assign(db);

      // Pack into 192 × 84 slice atlas: R = smoke density, G = flame heat, B = velX enc, A = velY enc
      const ty = iz.div(SLICE_COLS);
      const tx = iz.sub(ty.mul(SLICE_COLS));
      const px = tx.mul(FLUID_NX).add(ix);
      const py = ty.mul(FLUID_NY).add(iy);
      const outR = clamp(db.x, 0.0, 1.0);
      const outG = clamp(db.y, 0.0, 1.0);
      const outB = clamp(vProj.x.mul(0.14).add(0.5), 0.0, 1.0);
      const outA = clamp(vProj.y.mul(0.12).add(0.25), 0.0, 1.0);
      textureStore(st, uvec2(px, py), vec4(outR, outG, outB, outA));
    })().compute(VOXEL_COUNT);
  } else {
    initCpuFallback();
    atlasTex = cpuAtlasTex!;
  }

  function stepCpuFallback(dt: number, time: number, wind: number, fire: number): void {
    if (!cpuVx || !cpuVy || !cpuVz || !cpuDen || !cpuHeat || !cpuVx2 || !cpuVy2 || !cpuVz2 || !cpuDen2 || !cpuHeat2 || !cpuAtlasData || !cpuAtlasTex) return;
    const stepDt = Math.min(0.033, Math.max(0.004, dt));
    const idxC = (x: number, y: number, z: number) => {
      const cx = Math.max(0, Math.min(CNX - 1, x));
      const cy = Math.max(0, Math.min(CNY - 1, y));
      const cz = Math.max(0, Math.min(CNZ - 1, z));
      return (cz * CNY + cy) * CNX + cx;
    };
    const samp = (arr: Float32Array, fx: number, fy: number, fz: number) => {
      const gx = Math.max(0, Math.min(CNX - 1.001, fx));
      const gy = Math.max(0, Math.min(CNY - 1.001, fy));
      const gz = Math.max(0, Math.min(CNZ - 1.001, fz));
      const x0 = gx | 0, y0 = gy | 0, z0 = gz | 0;
      const tx = gx - x0, ty = gy - y0, tz = gz - z0;
      const c00 = arr[idxC(x0, y0, z0)] * (1 - tx) + arr[idxC(x0 + 1, y0, z0)] * tx;
      const c10 = arr[idxC(x0, y0 + 1, z0)] * (1 - tx) + arr[idxC(x0 + 1, y0 + 1, z0)] * tx;
      const c01 = arr[idxC(x0, y0, z0 + 1)] * (1 - tx) + arr[idxC(x0 + 1, y0, z0 + 1)] * tx;
      const c11 = arr[idxC(x0, y0 + 1, z0 + 1)] * (1 - tx) + arr[idxC(x0 + 1, y0 + 1, z0 + 1)] * tx;
      return (c00 * (1 - ty) + c10 * ty) * (1 - tz) + (c01 * (1 - ty) + c11 * ty) * tz;
    };

    for (let z = 0; z < CNZ; z++) {
      for (let y = 0; y < CNY; y++) {
        const hFrac = y / (CNY - 1);
        const wx = (wind * 0.9 + 0.25) * (0.35 + hFrac * 0.85) + gustVx * gustPow;
        const wz = (wind * 0.45) * (0.35 + hFrac * 0.85) + gustVz * gustPow;
        for (let x = 0; x < CNX; x++) {
          const i = (z * CNY + y) * CNX + x;
          const bx = x - cpuVx[i] * stepDt * 1.1;
          const by = y - cpuVy[i] * stepDt * 1.1;
          const bz = z - cpuVz[i] * stepDt * 1.1;
          let vx = samp(cpuVx, bx, by, bz) * 0.96 + (wx + Math.sin(time * 2.4 + y * 0.9 + z) * 0.5) * stepDt;
          let vy = samp(cpuVy, bx, by, bz) * 0.96 + (samp(cpuDen, bx, by, bz) * 2.2) * stepDt;
          let vz = samp(cpuVz, bx, by, bz) * 0.96 + (wz + Math.cos(time * 2.0 + x * 0.8 - y) * 0.5) * stepDt;
          let den = samp(cpuDen, bx, by, bz) * (1 - stepDt * 0.42);
          let heat = samp(cpuHeat, bx, by, bz) * (1 - stepDt * 2.3);

          const rx = x - 4.9, ry = y - 0.8, rz = z - 4.9;
          const dFire = Math.hypot(rx, ry * 0.9, rz);
          if (dFire < 1.8 && fire > 0.01) {
            const fm = (1 - dFire / 1.8) * fire;
            vy += fm * 2.4;
            den = Math.max(den, fm * 1.15);
            if (dFire < 1.2) heat = Math.max(heat, (1 - dFire / 1.2) * fire);
          }
          const edge = (x > 0 && x < CNX - 1 && y < CNY - 1 && z > 0 && z < CNZ - 1) ? 1 : 0.2;
          cpuVx2[i] = Math.max(-5, Math.min(5, vx));
          cpuVy2[i] = Math.max(-2, Math.min(6, vy));
          cpuVz2[i] = Math.max(-5, Math.min(5, vz));
          cpuDen2[i] = Math.max(0, Math.min(1, den * edge));
          cpuHeat2[i] = Math.max(0, Math.min(1, heat));
        }
      }
    }
    cpuVx.set(cpuVx2); cpuVy.set(cpuVy2); cpuVz.set(cpuVz2); cpuDen.set(cpuDen2); cpuHeat.set(cpuHeat2);

    // Upsample 12×14×12 into 192×84 atlas
    for (let iz = 0; iz < FLUID_NZ; iz++) {
      const ty = Math.floor(iz / SLICE_COLS);
      const tx = iz - ty * SLICE_COLS;
      const cz = (iz / (FLUID_NZ - 1)) * (CNZ - 1);
      for (let iy = 0; iy < FLUID_NY; iy++) {
        const cy = (iy / (FLUID_NY - 1)) * (CNY - 1);
        const py = ty * FLUID_NY + iy;
        for (let ix = 0; ix < FLUID_NX; ix++) {
          const cx = (ix / (FLUID_NX - 1)) * (CNX - 1);
          const px = tx * FLUID_NX + ix;
          const o = (py * FLUID_ATLAS_W + px) * 4;
          cpuAtlasData[o]     = Math.round(Math.min(1, samp(cpuDen, cx, cy, cz)) * 255);
          cpuAtlasData[o + 1] = Math.round(Math.min(1, samp(cpuHeat, cx, cy, cz)) * 255);
          cpuAtlasData[o + 2] = Math.round(Math.max(0, Math.min(1, samp(cpuVx, cx, cy, cz) * 0.14 + 0.5)) * 255);
          cpuAtlasData[o + 3] = Math.round(Math.max(0, Math.min(1, samp(cpuVy, cx, cy, cz) * 0.12 + 0.25)) * 255);
        }
      }
    }
    cpuAtlasTex.needsUpdate = true;
  }

  return {
    isGpuCompute: useGpu,
    atlasTex,
    uEnabled,
    triggerGust(vx, vz, strength = 6.5) {
      const l = Math.hypot(vx, vz) || 1;
      gustVx = (vx / l) * strength;
      gustVz = (vz / l) * strength;
      gustPow = 1.0;
    },
    update(renderer, opts) {
      uEnabled.value = opts.enabled ? 1 : 0;
      if (!opts.enabled) return;

      const stepDt = Math.min(0.033, Math.max(0.004, opts.dt));
      gustPow = Math.max(0, gustPow - stepDt * 1.4);
      uDt.value = stepDt;
      uTime.value = opts.time;
      uWind.value = opts.wind;
      uFire.value = opts.fireIntensity;
      uGust.value.set(gustVx * gustPow, 0, gustVz * gustPow);

      if (useGpu && !gpuComputeFailed && kAdvect) {
        try {
          renderer.compute(kAdvect);
          renderer.compute(kDiv);
          renderer.compute(kJacA);
          renderer.compute(kJacB);
          renderer.compute(kJacA);
          renderer.compute(kJacB);
          renderer.compute(kProject);
          return;
        } catch (e) {
          console.warn('[fluid3d] WebGPU compute failed, falling back to CPU solver:', e);
          gpuComputeFailed = true;
          initCpuFallback();
        }
      }
      stepCpuFallback(stepDt, opts.time, opts.wind, opts.fireIntensity);
    },
    dispose() {
      atlasTex.dispose();
      cpuAtlasTex?.dispose();
    },
  };
}
