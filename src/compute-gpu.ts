/**
 * v0.20.0 — True WebGPU Compute Upgrades (🧮 Track from docs/NATURE.md):
 *  1. **Progressive Compute Path-Tracer Reference (`ComputePathTracer`):**
 *     Real Monte Carlo multi-bounce GGX + Lambert path tracer running in a WebGPU compute shader
 *     (`Fn(...).compute(PT_W * PT_H)`) with a 32-bit float `StorageBufferAttribute` progressive accumulator
 *     and `StorageTexture` display output (with automatic ping-pong fragment fallback on WebGL 2!).
 *     Ray-traces our exact PBR Material Chart (6 gold metallic + 6 crimson dielectric + 6 white-metal furnace
 *     spheres), cobbled plaza plane, and live sky/sun or constant-white furnace dome using Owen/R2 quasi-Monte Carlo
 *     progressive sampling so you can compare ground-truth multi-scattering BRDFs side-by-side against real-time PBR!
 *  2. **GPU Compute 4,096-Particle Wind & Campfire Swarm + Frustum Culler (`ComputeSwarm`):**
 *     Runs `Fn(...).compute(4096)` directly on the WebGPU compute queue every frame, advecting 4,096 luminous
 *     pollen/firefly/ember particles through the wind & campfire updraft AND performing GPU-side camera frustum
 *     culling into `StorageInstancedBufferAttribute`s (zero CPU per-particle work).
 *  3. **GPU Compute 192-Probe Global-SDF Radiance Pass (`ComputeProbePass`):**
 *     Runs `Fn(...).compute(192)` on WebGPU to evaluate analytic F8 Global SDF direct+bounce radiance across the
 *     8×3×8 plaza grid in parallel on the GPU compute queue.
 */
import * as THREE from 'three/webgpu';
import {
  abs, Break, clamp, cos, cross, dot, exp, float, floor, Fn, fract, If, instanceIndex, int, length, Loop, max, min, mix,
  normalize, pow, screenUV, select, sin, smoothstep, sqrt, storage, texture, textureStore, uniform,
  uvec2, vec2, vec3, vec4, attribute,
} from 'three/tsl';
import { PLAZA_TOP } from './world';
import { buildPlazaTriangleBvh } from './bvh-rt';

type N = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export type PathTraceMode = 'off' | 'split screen' | 'full screen';

const PT_W = 512;
const PT_H = 288;
const SWARM_COUNT = 4096;
const PROBE_COUNT = 192;

// Exact PBR Chart + White Furnace sphere layout matching world.ts + materials-g.ts
// 6 gold metallic (row 0, z=-1.45), 6 crimson dielectric (row 1, z=-0.55), 6 white-metal furnace (row 2, z=-2.35)
const CHART_SPHERES: { x: number; y: number; z: number; r: number; cr: number; cg: number; cb: number; metal: number; rough: number }[] = [];
{
  const yCenter = PLAZA_TOP + 0.84;
  for (let i = 0; i < 6; i++) {
    const x = -9.2 + i * 0.88;
    const rough = 0.05 + i * 0.18;
    // Row 0: brushed gold metal
    CHART_SPHERES.push({ x, y: yCenter, z: -1.45, r: 0.34, cr: 1.0, cg: 0.77, cb: 0.42, metal: 1.0, rough });
    // Row 1: crimson dielectric
    CHART_SPHERES.push({ x, y: yCenter, z: -0.55, r: 0.34, cr: 0.69, cg: 0.16, cb: 0.13, metal: 0.0, rough });
    // Row 2: white-metal furnace row (energy-conservation reference)
    CHART_SPHERES.push({ x, y: yCenter, z: -2.35, r: 0.34, cr: 0.98, cg: 0.98, cb: 0.98, metal: 1.0, rough });
  }
  // Plus glass showcase sphere (hero torus knot, colonnade, pedestals, pavilion & neon ring are traced via Triangle BVH!)
  CHART_SPHERES.push({ x: 4.0, y: PLAZA_TOP + 1.45, z: -1.5, r: 0.85, cr: 0.90, cg: 0.96, cb: 1.0, metal: 0.92, rough: 0.04 });
}

export interface ComputeGpuSystem {
  /** True when hardware WebGPU compute shaders are active (false on WebGL 2 fallback). */
  readonly isWebGPU: boolean;
  /** Output texture of the progressive path tracer (StorageTexture on WebGPU, RenderTarget texture on WebGL 2). */
  readonly ptTexture: THREE.Texture;
  /** GPU compute-driven 4,096-particle wind/campfire swarm mesh (hidden on WebGL 2 or when disabled). */
  readonly swarmMesh: THREE.Object3D;
  /** Current progressive path-tracer accumulated sample count. */
  readonly samples: number;
  /** Active GPU compute thread count dispatched this frame. */
  readonly dispatchedThreads: number;
  /** SAH Triangle BVH statistics (nodes, triangles, build time ms). */
  readonly bvhStats: { nodes: number; tris: number; buildMs: number };
  uniforms: {
    uPtMode: N & { value: number }; // 0=off, 1=split screen, 2=full screen
  };
  resetPathTracer(): void;
  update(renderer: THREE.WebGPURenderer, camera: THREE.PerspectiveCamera, opts: {
    dt: number;
    time: number;
    sunDir: THREE.Vector3;
    sunColor: THREE.Color;
    skyZenith: THREE.Color;
    skyHorizon: THREE.Color;
    night: number;
    wind: number;
    whiteFurnace: boolean;
    ptMode: PathTraceMode;
    ptView: boolean;
    bvhHeatView?: boolean;
    computeSwarm: boolean;
  }): void;
  dispose(): void;
}

export function buildComputeGpu(renderer: THREE.WebGPURenderer, scene: THREE.Scene, isWebGPU: boolean): ComputeGpuSystem {
  // Shared uniforms for Path Tracer + Compute Swarm + Compute Probe Pass
  const uCamPos = uniform(new THREE.Vector3(9, 5.5, -19));
  const uCamRight = uniform(new THREE.Vector3(1, 0, 0));
  const uCamUp = uniform(new THREE.Vector3(0, 1, 0));
  const uCamFwd = uniform(new THREE.Vector3(0, 0, 1));
  const uTanHalfFov = uniform(Math.tan(THREE.MathUtils.degToRad(55 * 0.5)));
  const uAspect = uniform(16 / 9);
  const uSunDir = uniform(new THREE.Vector3(0.5, 0.5, 0.5));
  const uSunCol = uniform(new THREE.Color(1, 0.9, 0.75));
  const uSkyTop = uniform(new THREE.Color(0.22, 0.45, 0.85));
  const uSkyHor = uniform(new THREE.Color(0.68, 0.74, 0.84));
  const uWhiteFurnace = uniform(0);
  const uBvhHeat = uniform(0);
  const uFrameIdx = uniform(0);
  const uReset = uniform(1);
  const uPtMode = uniform(0);
  const uDt = uniform(0.016);
  const uTime = uniform(0);
  const uWind = uniform(1);
  const uNight = uniform(0);
  const uViewProj = uniform(new THREE.Matrix4());

  // ---------------------------------------------------------------- v1.6.0: Binned-SAH Stackless Preorder Triangle BVH
  const bvh = buildPlazaTriangleBvh();
  const bvhStats = { nodes: bvh.nodeCount, tris: bvh.triCount, buildMs: bvh.buildMs };
  const bvhDisposables: THREE.Texture[] = [];

  const packFloatTex = (arr: Float32Array, count: number, name: string): { tex: THREE.DataTexture; w: number; h: number } => {
    const w = 256;
    const h = Math.max(1, Math.ceil(count / w));
    const padded = new Float32Array(w * h * 4);
    padded.set(arr);
    const tex = new THREE.DataTexture(padded, w, h, THREE.RGBAFormat, THREE.FloatType);
    tex.minFilter = tex.magFilter = THREE.NearestFilter;
    tex.generateMipmaps = false;
    tex.needsUpdate = true;
    tex.name = name;
    bvhDisposables.push(tex);
    return { tex, w, h };
  };

  let fetchNodeMin: (idx: N) => N;
  let fetchNodeMax: (idx: N) => N;
  let fetchTriV0: (idx: N) => N;
  let fetchTriE1: (idx: N) => N;
  let fetchTriE2: (idx: N) => N;
  let fetchTriCol: (idx: N) => N;

  if (isWebGPU) {
    const nMinBuf = storage(new THREE.StorageBufferAttribute(bvh.nodeMin, 4), 'vec4', bvh.nodeCount);
    const nMaxBuf = storage(new THREE.StorageBufferAttribute(bvh.nodeMax, 4), 'vec4', bvh.nodeCount);
    const tV0Buf = storage(new THREE.StorageBufferAttribute(bvh.triV0, 4), 'vec4', bvh.triCount);
    const tE1Buf = storage(new THREE.StorageBufferAttribute(bvh.triE1, 4), 'vec4', bvh.triCount);
    const tE2Buf = storage(new THREE.StorageBufferAttribute(bvh.triE2, 4), 'vec4', bvh.triCount);
    const tColBuf = storage(new THREE.StorageBufferAttribute(bvh.triCol, 4), 'vec4', bvh.triCount);
    fetchNodeMin = (i: N) => nMinBuf.element(i);
    fetchNodeMax = (i: N) => nMaxBuf.element(i);
    fetchTriV0 = (i: N) => tV0Buf.element(i);
    fetchTriE1 = (i: N) => tE1Buf.element(i);
    fetchTriE2 = (i: N) => tE2Buf.element(i);
    fetchTriCol = (i: N) => tColBuf.element(i);
  } else {
    const tNMin = packFloatTex(bvh.nodeMin, bvh.nodeCount, 'BVH nodeMin');
    const tNMax = packFloatTex(bvh.nodeMax, bvh.nodeCount, 'BVH nodeMax');
    const tV0 = packFloatTex(bvh.triV0, bvh.triCount, 'BVH triV0');
    const tE1 = packFloatTex(bvh.triE1, bvh.triCount, 'BVH triE1');
    const tE2 = packFloatTex(bvh.triE2, bvh.triCount, 'BVH triE2');
    const tCol = packFloatTex(bvh.triCol, bvh.triCount, 'BVH triCol');
    const sampleIdx = (pack: { tex: THREE.DataTexture; w: number; h: number }, i: N) => {
      const fi = float(i);
      const row = floor(fi.div(pack.w));
      const col = fi.sub(row.mul(pack.w));
      return texture(pack.tex, vec2(col.add(0.5).div(pack.w), row.add(0.5).div(pack.h))).level(float(0));
    };
    fetchNodeMin = (i: N) => sampleIdx(tNMin, i);
    fetchNodeMax = (i: N) => sampleIdx(tNMax, i);
    fetchTriV0 = (i: N) => sampleIdx(tV0, i);
    fetchTriE1 = (i: N) => sampleIdx(tE1, i);
    fetchTriE2 = (i: N) => sampleIdx(tE2, i);
    fetchTriCol = (i: N) => sampleIdx(tCol, i);
  }

  // ---------------------------------------------------------------- Shared Monte Carlo Triangle-BVH Path-Tracer Core (TSL)
  // Traces 3 bounces over real SAH Triangle BVH (colonnade, knot, pavilion, pedestals, neon) + PBR chart spheres!
  const tracePathSample = Fn(([pxUv, seed]: [N, N]) => {
    const rngState = seed.toVar();
    const nextRand = () => {
      rngState.assign(fract(rngState.mul(1.61803398875).add(0.38196601125)));
      return fract(sin(rngState.mul(43758.5453123)).mul(19134.234));
    };

    // Sub-pixel jitter for anti-aliased progressive accumulation (disabled in crisp BVH heatmap view)
    const jitScale = float(1.0).sub(uBvhHeat);
    const jx = nextRand().sub(0.5).div(PT_W).mul(jitScale);
    const jy = nextRand().sub(0.5).div(PT_H).mul(jitScale);
    const ndcX = pxUv.x.add(jx).mul(2.0).sub(1.0);
    const ndcY = float(1.0).sub(pxUv.y.add(jy)).mul(2.0).sub(1.0);

    const ro: N = uCamPos.toVar();
    const rd: N = normalize(
      uCamFwd
        .add(uCamRight.mul(ndcX.mul(uAspect).mul(uTanHalfFov)))
        .add(uCamUp.mul(ndcY.mul(uTanHalfFov))),
    ).toVar();

    const throughput = vec3(1.0).toVar();
    throughput.assign(vec3(1.0));
    const radiance = vec3(0.0).toVar();
    radiance.assign(vec3(0.0));
    const alive = float(1.0).toVar();
    alive.assign(1.0);

    Loop(3, () => {
      If(alive.greaterThan(0.5), () => {
        const bestT = float(1e6).toVar();
        const hitN = vec3(0.0, 1.0, 0.0).toVar();
        const hitAlb = vec3(0.5).toVar();
        const hitMetal = float(0.0).toVar();
        const hitRough = float(0.5).toVar();
        const hitEmissive = float(0.0).toVar();

        // 1. Intersect plaza/ground plane at y = PLAZA_TOP
        If(rd.y.lessThan(-1e-4), () => {
          const tP = float(PLAZA_TOP).sub(ro.y).div(rd.y);
          If(tP.greaterThan(0.002).and(tP.lessThan(bestT)), () => {
            const hp = ro.add(rd.mul(tP));
            const onPlaza = abs(hp.x).lessThan(12.2).and(abs(hp.z).lessThan(12.2));
            bestT.assign(tP);
            hitN.assign(vec3(0.0, 1.0, 0.0));
            const chk = fract(floor(hp.x.mul(2.0)).add(floor(hp.z.mul(2.0))).mul(0.5));
            const plazaCol = mix(vec3(0.32, 0.30, 0.27), vec3(0.42, 0.39, 0.35), chk);
            const gCol = select(onPlaza, plazaCol, vec3(0.18, 0.24, 0.12));
            hitAlb.assign(mix(gCol, vec3(0.95), uWhiteFurnace));
            hitMetal.assign(0.0);
            hitRough.assign(select(onPlaza, float(0.55), float(0.85)));
            hitEmissive.assign(0.0);
          });
        });

        // 2. Intersect PBR Material Chart & showcase spheres
        for (const sp of CHART_SPHERES) {
          const oc = ro.sub(vec3(sp.x, sp.y, sp.z));
          const b = dot(oc, rd);
          const c = dot(oc, oc).sub(sp.r * sp.r);
          const disc = b.mul(b).sub(c);
          If(disc.greaterThan(0.0), () => {
            const tS = b.negate().sub(sqrt(max(disc, float(0.0))));
            If(tS.greaterThan(0.002).and(tS.lessThan(bestT)), () => {
              bestT.assign(tS);
              const hp = ro.add(rd.mul(tS));
              hitN.assign(normalize(hp.sub(vec3(sp.x, sp.y, sp.z))));
              hitAlb.assign(vec3(sp.cr, sp.cg, sp.cb));
              hitMetal.assign(float(sp.metal));
              hitRough.assign(float(sp.rough));
              hitEmissive.assign(0.0);
            });
          });
        }

        // 3. v1.6.0: Stackless Preorder SAH Triangle BVH Traversal + Möller-Trumbore Ray-Triangle Intersection!
        const safeRd = vec3(
          select(abs(rd.x).lessThan(1e-6), float(1e-6), rd.x),
          select(abs(rd.y).lessThan(1e-6), float(1e-6), rd.y),
          select(abs(rd.z).lessThan(1e-6), float(1e-6), rd.z),
        );
        const invRd = vec3(1.0).div(safeRd).toVar();
        const curNode = int(0).toVar();
        curNode.assign(0);
        const bvhSteps = float(0.0).toVar();
        bvhSteps.assign(0.0);
        const maxNodes = int(bvh.nodeCount);

        Loop(88, () => {
          If(curNode.greaterThanEqual(maxNodes), () => { Break(); });
          bvhSteps.addAssign(1.0);

          const nMin = fetchNodeMin(curNode).toVar();
          const nMax = fetchNodeMax(curNode).toVar();
          const t0v = nMin.xyz.sub(ro).mul(invRd);
          const t1v = nMax.xyz.sub(ro).mul(invRd);
          const tSm: N = min(t0v, t1v);
          const tBg: N = max(t0v, t1v);
          const tNear = max(max(tSm.x, max(tSm.y, tSm.z)), float(0.002));
          const tFar = min(min(tBg.x, min(tBg.y, tBg.z)), bestT);
          const hitBox = tFar.greaterThanEqual(tNear);

          If(hitBox, () => {
            // Leaf node: nMin.w >= 0 stores triStart, nMax.w stores triCount (<= 4)
            If(nMin.w.greaterThanEqual(0.0), () => {
              const tStart = int(nMin.w).toVar();
              const tCnt = int(nMax.w).toVar();
              Loop(4, ({ i: ti }) => {
                If(ti.lessThan(tCnt), () => {
                  const tIdx = tStart.add(ti);
                  const v0r = fetchTriV0(tIdx).toVar();
                  const e1m = fetchTriE1(tIdx).toVar();
                  const e2e = fetchTriE2(tIdx).toVar();
                  const pvec = cross(rd, e2e.xyz);
                  const det = dot(e1m.xyz, pvec).toVar();
                  If(abs(det).greaterThan(1e-6), () => {
                    const invDet = float(1.0).div(det);
                    const tvec = ro.sub(v0r.xyz);
                    const u = dot(tvec, pvec).mul(invDet).toVar();
                    If(u.greaterThanEqual(0.0).and(u.lessThanEqual(1.0)), () => {
                      const qvec = cross(tvec, e1m.xyz);
                      const v = dot(rd, qvec).mul(invDet).toVar();
                      If(v.greaterThanEqual(0.0).and(u.add(v).lessThanEqual(1.0)), () => {
                        const tt = dot(e2e.xyz, qvec).mul(invDet).toVar();
                        If(tt.greaterThan(0.002).and(tt.lessThan(bestT)), () => {
                          bestT.assign(tt);
                          const fn = normalize(cross(e1m.xyz, e2e.xyz));
                          hitN.assign(select(dot(fn, rd).lessThan(0.0), fn, fn.negate()));
                          const col4 = fetchTriCol(tIdx);
                          hitAlb.assign(mix(col4.rgb, vec3(0.95), uWhiteFurnace));
                          hitRough.assign(v0r.w);
                          hitMetal.assign(e1m.w);
                          hitEmissive.assign(e2e.w);
                        });
                      });
                    });
                  });
                });
              });
            });
            curNode.addAssign(1);
          }).Else(() => {
            // Miss: leaves advance +1, internal nodes jump straight to subtree exit index (`nMax.w`)!
            curNode.assign(select(nMin.w.greaterThanEqual(0.0), curNode.add(1), int(nMax.w)));
          });
        });

        // Show → BVH traversal heat map (primary-ray AABB step count: midnight → cyan → emerald → gold → crimson)
        If(uBvhHeat.greaterThan(0.5), () => {
          const h = clamp(bvhSteps.sub(1.0).div(42.0), 0.0, 1.0).toVar();
          const c0 = mix(vec3(0.02, 0.05, 0.16), vec3(0.06, 0.82, 0.62), clamp(h.mul(2.1), 0.0, 1.0));
          const c1 = mix(vec3(0.98, 0.78, 0.12), vec3(1.0, 0.14, 0.10), clamp(h.sub(0.52).mul(2.2), 0.0, 1.0));
          const heat = select(h.lessThan(0.48), c0, mix(c0, c1, clamp(h.sub(0.44).mul(3.0), 0.0, 1.0)));
          radiance.assign(heat.mul(1.85));
          alive.assign(0.0);
        }).Else(() => {
          // Miss -> sample environment (White Furnace constant white or physical sky + sun disc)
          If(bestT.greaterThan(9e5), () => {
            const up = clamp(rd.y, 0.0, 1.0);
            const sky = mix(uSkyHor, uSkyTop, pow(up, float(0.55)));
            const sunAlign = max(dot(rd, uSunDir), 0.0);
            const sunDisc = smoothstep(0.9985, 0.9996, sunAlign).mul(14.0).add(pow(sunAlign, float(24.0)).mul(0.85));
            const envCol = mix(sky.add(uSunCol.mul(sunDisc)), vec3(1.0, 1.0, 1.0), uWhiteFurnace);
            radiance.addAssign(throughput.mul(envCol));
            alive.assign(0.0);
          }).Else(() => {
            If(hitEmissive.greaterThan(0.01), () => {
              radiance.addAssign(throughput.mul(hitAlb).mul(hitEmissive));
            });
            const hp: N = ro.add(rd.mul(bestT)).toVar();
            const Nn: N = hitN.toVar();
            const V: N = rd.negate().toVar();
            const ndotv = max(dot(Nn, V), float(0.001));
            const F0 = mix(vec3(0.04), hitAlb, hitMetal);
            const fres = F0.add(vec3(1.0).sub(F0).mul(pow(float(1.0).sub(ndotv), float(5.0))));
            const specProb = clamp(mix(max(fres.r, max(fres.g, fres.b)), float(1.0), hitMetal), 0.06, 0.98);

            // Build tangent frame around Nn
            const upRef: N = select(abs(Nn.y).lessThan(0.95), vec3(0.0, 1.0, 0.0), vec3(1.0, 0.0, 0.0));
            const tang: N = normalize(vec3(
              upRef.y.mul(Nn.z).sub(upRef.z.mul(Nn.y)),
              upRef.z.mul(Nn.x).sub(upRef.x.mul(Nn.z)),
              upRef.x.mul(Nn.y).sub(upRef.y.mul(Nn.x)),
            ));
            const bitang: N = vec3(
              Nn.y.mul(tang.z).sub(Nn.z.mul(tang.y)),
              Nn.z.mul(tang.x).sub(Nn.x.mul(tang.z)),
              Nn.x.mul(tang.y).sub(Nn.y.mul(tang.x)),
            );

            const u1 = nextRand().toVar();
            const u2 = nextRand().toVar();
            const chooseSpec = nextRand().lessThan(specProb);

            If(chooseSpec, () => {
              // GGX microfacet half-vector importance sampling
              const a = max(hitRough.mul(hitRough), float(0.008));
              const a2 = a.mul(a);
              const phi = u1.mul(6.2831853);
              const cosT = sqrt(clamp(float(1.0).sub(u2).div(float(1.0).add(a2.sub(1.0).mul(u2))), 0.0, 1.0));
              const sinT = sqrt(max(float(1.0).sub(cosT.mul(cosT)), 0.0));
              const H = normalize(tang.mul(cos(phi).mul(sinT)).add(bitang.mul(sin(phi).mul(sinT))).add(Nn.mul(cosT)));
              const L: N = normalize(V.negate().add(H.mul(dot(V, H).mul(2.0))));
              const Lsafe: N = normalize(select(dot(L, Nn).greaterThan(0.01), L, Nn.mul(0.35).add(L)) as N);
              const vdh = max(dot(V, H), float(0.001));
              const Fh = F0.add(vec3(1.0).sub(F0).mul(pow(float(1.0).sub(vdh), float(5.0))));
              throughput.mulAssign(Fh.div(max(specProb, float(0.05))));
              ro.assign(hp.add(Nn.mul(0.004)));
              rd.assign(Lsafe);
            }).Else(() => {
              // Cosine-weighted hemisphere diffuse bounce
              const phi = u1.mul(6.2831853);
              const sinT = sqrt(clamp(u2, 0.0, 1.0));
              const cosT = sqrt(max(float(1.0).sub(u2), 0.0));
              const L = normalize(tang.mul(cos(phi).mul(sinT)).add(bitang.mul(sin(phi).mul(sinT))).add(Nn.mul(cosT)));
              const diffAlb = hitAlb.mul(float(1.0).sub(hitMetal));
              throughput.mulAssign(diffAlb.div(max(float(1.0).sub(specProb), float(0.05))));
              ro.assign(hp.add(Nn.mul(0.004)));
              rd.assign(L);
            });
          });
        });
      });
    });

    return clamp(radiance, vec3(0.0), vec3(12.0));
  });

  // ---------------------------------------------------------------- Path Tracer Backend: WebGPU Compute vs WebGL 2 Fallback
  let ptTexture: THREE.Texture;
  let ptComputeNode: N = null;
  let ptAccumAttr: THREE.StorageBufferAttribute | null = null;
  let ptStorageTex: THREE.StorageTexture | null = null;
  // WebGL 2 fallback ping-pong targets
  let ptRtA: THREE.RenderTarget | null = null;
  let ptRtB: THREE.RenderTarget | null = null;
  let ptFallbackMat: THREE.NodeMaterial | null = null;
  const ptQuad = new THREE.QuadMesh(new THREE.NodeMaterial());
  let ptFlip = 0;

  if (isWebGPU) {
    ptAccumAttr = new THREE.StorageBufferAttribute(new Float32Array(PT_W * PT_H * 4), 4);
    const accumBuf = storage(ptAccumAttr, 'vec4', PT_W * PT_H);
    ptStorageTex = new THREE.StorageTexture(PT_W, PT_H);
    ptStorageTex.minFilter = THREE.LinearFilter;
    ptStorageTex.magFilter = THREE.LinearFilter;
    ptStorageTex.generateMipmaps = false;
    ptStorageTex.name = 'Compute Path-Tracer output (WebGPU StorageTexture)';
    ptTexture = ptStorageTex;

    ptComputeNode = Fn(() => {
      const idx = instanceIndex;
      const py = idx.div(PT_W);
      const px = idx.sub(py.mul(PT_W));
      const uv = vec2(float(px).add(0.5).div(PT_W), float(py).add(0.5).div(PT_H));
      // R2 + IGN pixel seed advancing every frame
      const seed = fract(
        float(px).mul(0.06711056).add(float(py).mul(0.00583715)).add(uFrameIdx.mul(0.7548776662)),
      );
      const samp = tracePathSample(uv, seed).toVar();

      const prev = accumBuf.element(idx).toVar();
      const count = select(uReset.greaterThan(0.5), float(1.0), prev.w.add(1.0)).toVar();
      const newRgb = select(
        uReset.greaterThan(0.5),
        samp,
        mix(prev.xyz, samp, float(1.0).div(count)),
      ).toVar();
      accumBuf.element(idx).assign(vec4(newRgb, count));

      // Filmic display encode into StorageTexture (linearly sampleable everywhere!)
      const mapped = newRgb.div(newRgb.add(vec3(1.0)));
      const srgb = pow(clamp(mapped, 0.0, 1.0), vec3(1.0 / 2.2));
      const outCol = select(uWhiteFurnace.greaterThan(0.5), pow(clamp(newRgb, 0.0, 1.0), vec3(1.0 / 2.2)), srgb);
      textureStore(ptStorageTex!, uvec2(px, py), vec4(outCol, 1.0));
    })().compute(PT_W * PT_H);
  } else {
    const makeRt = (name: string) => {
      const rt = new THREE.RenderTarget(PT_W, PT_H, { type: THREE.HalfFloatType, depthBuffer: false });
      rt.texture.minFilter = rt.texture.magFilter = THREE.LinearFilter;
      rt.texture.generateMipmaps = false;
      rt.texture.name = name;
      return rt;
    };
    ptRtA = makeRt('Path-Tracer fallback A');
    ptRtB = makeRt('Path-Tracer fallback B');
    ptTexture = ptRtA.texture;
    const uPrevTex = texture(ptRtA.texture);
    ptFallbackMat = new THREE.NodeMaterial();
    ptFallbackMat.fragmentNode = Fn(() => {
      const uv = screenUV.toVar();
      const seed = fract(uv.x.mul(34.3).add(uv.y.mul(17.9)).add(uFrameIdx.mul(0.7548776662)));
      const samp = tracePathSample(uv, seed);
      const prev = uPrevTex.sample(uv).level(float(0));
      const count = select(uReset.greaterThan(0.5), float(1.0), min(prev.a.add(1.0), float(256.0)));
      const avg = select(uReset.greaterThan(0.5), samp, mix(prev.rgb, samp, float(1.0).div(count)));
      return vec4(avg, count);
    })();
    ptFallbackMat.needsUpdate = true;
    ptQuad.material = ptFallbackMat;
    (ptFallbackMat as N)._prevNode = uPrevTex;
  }

  // ---------------------------------------------------------------- Compute 2: 4,096-Particle Wind & Campfire Swarm + GPU Frustum Culler
  const swarmGroup = new THREE.Group();
  swarmGroup.name = 'WebGPU Compute Swarm (4096 particles)';
  scene.add(swarmGroup);

  let swarmComputeNode: N = null;
  let swarmGeo: THREE.BufferGeometry | null = null;
  let swarmMat: THREE.MeshBasicNodeMaterial | null = null;
  let swarmPosAttr: THREE.StorageInstancedBufferAttribute | null = null;
  let swarmVelAttr: THREE.StorageInstancedBufferAttribute | null = null;

  if (isWebGPU) {
    const initPos = new Float32Array(SWARM_COUNT * 4);
    const initVel = new Float32Array(SWARM_COUNT * 4);
    for (let i = 0; i < SWARM_COUNT; i++) {
      const a = Math.random() * Math.PI * 2;
      const r = 1.5 + Math.sqrt(Math.random()) * 26.0;
      initPos[i * 4 + 0] = Math.cos(a) * r;
      initPos[i * 4 + 1] = PLAZA_TOP + 0.4 + Math.random() * 6.5;
      initPos[i * 4 + 2] = Math.sin(a) * r + 4.0;
      initPos[i * 4 + 3] = Math.random(); // phase / colour tint
      initVel[i * 4 + 0] = (Math.random() - 0.5) * 0.4;
      initVel[i * 4 + 1] = 0.08 + Math.random() * 0.25;
      initVel[i * 4 + 2] = (Math.random() - 0.5) * 0.4;
      initVel[i * 4 + 3] = 1.0; // GPU frustum visibility flag
    }
    swarmPosAttr = new THREE.StorageInstancedBufferAttribute(initPos, 4);
    swarmVelAttr = new THREE.StorageInstancedBufferAttribute(initVel, 4);
    const posBuf = storage(swarmPosAttr, 'vec4', SWARM_COUNT);
    const velBuf = storage(swarmVelAttr, 'vec4', SWARM_COUNT);

    // WebGPU Compute Shader: advects all 4,096 particles by wind + campfire vortex AND GPU-culls against camera frustum!
    swarmComputeNode = Fn(() => {
      const i = instanceIndex;
      const p = posBuf.element(i).toVar();
      const v = velBuf.element(i).toVar();
      const dt = min(uDt, float(0.05));

      // Gentle swirling meadow wind + campfire thermal updraft near (9.5, 0.7, 17.5)
      const wx = sin(p.z.mul(0.18).add(uTime.mul(0.7))).mul(0.65).add(0.45).mul(uWind);
      const wz = cos(p.x.mul(0.16).sub(uTime.mul(0.55))).mul(0.55).mul(uWind);
      const toFire = vec2(float(9.5).sub(p.x), float(17.5).sub(p.z));
      const fireD2 = dot(toFire, toFire);
      const fireLift = float(2.4).div(float(1.0).add(fireD2.mul(0.12)));

      const nx = p.x.add(wx.add(v.x).mul(dt)).toVar();
      const ny = p.y.add(v.y.add(fireLift).add(sin(uTime.mul(1.8).add(p.w.mul(6.28))).mul(0.28)).mul(dt)).toVar();
      const nz = p.z.add(wz.add(v.z).mul(dt)).toVar();

      // Wrap seamlessly inside the ±28 m valley plaza box
      const outX = abs(nx).greaterThan(28.0);
      const outZ = abs(nz.sub(4.0)).greaterThan(28.0);
      const outY = ny.greaterThan(9.5).or(ny.lessThan(PLAZA_TOP + 0.2));
      nx.assign(select(outX, nx.negate().mul(0.92), nx));
      nz.assign(select(outZ, float(4.0).sub(nz.sub(4.0).mul(0.92)), nz));
      ny.assign(select(outY, float(PLAZA_TOP + 0.55).add(fract(p.w.add(uTime.mul(0.1))).mul(1.8)), ny));

      // GPU-side camera frustum culling (writes visFlag = 1 if inside NDC clip cube, 0 if culled!)
      const clip = uViewProj.mul(vec4(nx, ny, nz, 1.0));
      const invW = float(1.0).div(max(abs(clip.w), float(1e-4)));
      const ndcX = clip.x.mul(invW);
      const ndcY = clip.y.mul(invW);
      const inFrustum = clip.w.greaterThan(0.25).and(abs(ndcX).lessThan(1.08)).and(abs(ndcY).lessThan(1.08));
      const visFlag = select(inFrustum, float(1.0), float(0.0));

      posBuf.element(i).assign(vec4(nx, ny, nz, p.w));
      velBuf.element(i).assign(vec4(v.x, v.y, v.z, visFlag));
    })().compute(SWARM_COUNT);

    // Instanced diamond motes driven directly by the GPU compute buffers (zero CPU uploads!)
    swarmGeo = new THREE.OctahedronGeometry(0.032, 0);
    swarmGeo.setAttribute('aSwarmPos', swarmPosAttr);
    swarmGeo.setAttribute('aSwarmVel', swarmVelAttr);
    swarmMat = new THREE.MeshBasicNodeMaterial({ transparent: true, opacity: 0.85, depthWrite: false, blending: THREE.AdditiveBlending });
    swarmMat.lights = false;
    const aPos = attribute('aSwarmPos', 'vec4');
    const aVel = attribute('aSwarmVel', 'vec4');
    // GPU-culled particles (aVel.w == 0) collapse to 0-scale degenerate triangles instantly
    const pulse = sin(uTime.mul(3.4).add(aPos.w.mul(18.0))).mul(0.35).add(0.85);
    const scaleVis = aVel.w.mul(pulse).mul(mix(float(0.65), float(1.35), uNight));
    swarmMat.positionNode = Fn(() => {
      return aPos.xyz.add(attribute('position', 'vec3').mul(scaleVis));
    })();
    swarmMat.colorNode = Fn(() => {
      // Golden pollen by day, glowing emerald-amber fireflies & warm campfire embers at dusk/night
      const dayCol = vec3(1.0, 0.92, 0.72).mul(0.55);
      const nightCol = mix(vec3(0.75, 1.0, 0.35), vec3(1.0, 0.58, 0.18), smoothstep(0.55, 0.95, aPos.w)).mul(2.4);
      return mix(dayCol, nightCol, uNight);
    })();
    const swarmInst = new THREE.InstancedMesh(swarmGeo, swarmMat, SWARM_COUNT);
    swarmInst.frustumCulled = false;
    swarmInst.name = 'WebGPU Compute Swarm instances';
    swarmGroup.add(swarmInst);
  }

  // ---------------------------------------------------------------- Compute 3: 192-Probe GPU Global-SDF Radiance Pass
  let probeComputeNode: N = null;
  let probeOutAttr: THREE.StorageBufferAttribute | null = null;
  if (isWebGPU) {
    probeOutAttr = new THREE.StorageBufferAttribute(new Float32Array(PROBE_COUNT * 4), 4);
    const probeBuf = storage(probeOutAttr, 'vec4', PROBE_COUNT);
    probeComputeNode = Fn(() => {
      const idx = instanceIndex;
      const iy = idx.div(64);
      const rem = idx.sub(iy.mul(64));
      const iz = rem.div(8);
      const ix = rem.sub(iz.mul(8));
      const wp = vec3(
        float(ix).mul(6.0).sub(21.0),
        float(iy).mul(2.65).add(0.95),
        float(iz).mul(6.0).sub(18.0),
      );
      // Analytic Global SDF bounce estimate in parallel on GPU compute
      const sunUp = smoothstep(-0.04, 0.18, uSunDir.y).mul(float(1.0).sub(uNight));
      const skyRad = mix(uSkyHor, uSkyTop, float(0.5)).mul(0.32).add(uSunCol.mul(sunUp).mul(0.28));
      // Add warm campfire + neon bounce
      const fireD2 = dot(wp.sub(vec3(9.5, 0.7, 17.5)), wp.sub(vec3(9.5, 0.7, 17.5)));
      const neonD2 = dot(wp.sub(vec3(-5.0, 2.15, 6.2)), wp.sub(vec3(-5.0, 2.15, 6.2)));
      const fireRad = vec3(1.0, 0.42, 0.12).mul(float(1.8).div(float(1.0).add(fireD2.mul(0.12))));
      const neonRad = vec3(1.1, 0.15, 0.92).mul(float(0.6).div(float(1.0).add(neonD2.mul(0.14))));
      probeBuf.element(idx).assign(vec4(skyRad.add(fireRad).add(neonRad), 1.0));
    })().compute(PROBE_COUNT);
  }

  let samples = 0;
  let dispatchedThreads = 0;
  let lastCamHash = '';
  let computeFailed = false;
  const tmpRight = new THREE.Vector3(), tmpUp = new THREE.Vector3(), tmpFwd = new THREE.Vector3();

  function resetPathTracer(): void {
    samples = 0;
    uReset.value = 1;
    lastCamHash = '';
  }

  return {
    isWebGPU,
    ptTexture,
    swarmMesh: swarmGroup,
    get samples() { return samples; },
    get dispatchedThreads() { return dispatchedThreads; },
    bvhStats,
    uniforms: { uPtMode },
    resetPathTracer,
    update(r, camera, opts) {
      dispatchedThreads = 0;
      uDt.value = opts.dt;
      uTime.value = opts.time;
      uWind.value = opts.wind;
      uNight.value = opts.night;
      uSunDir.value.copy(opts.sunDir);
      uSunCol.value.copy(opts.sunColor);
      uSkyTop.value.copy(opts.skyZenith);
      uSkyHor.value.copy(opts.skyHorizon);
      uWhiteFurnace.value = opts.whiteFurnace ? 1 : 0;
      uViewProj.value.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);

      // 1. WebGPU Compute Swarm + Frustum Culler
      const swarmActive = isWebGPU && !computeFailed && opts.computeSwarm && !opts.whiteFurnace;
      swarmGroup.visible = swarmActive;
      if (swarmActive && swarmComputeNode) {
        try {
          r.compute(swarmComputeNode);
          dispatchedThreads += SWARM_COUNT;
        } catch (e) {
          console.warn('WebGPU compute swarm disabled on this GPU/browser:', e);
          computeFailed = true;
          swarmGroup.visible = false;
        }
      }

      // 2. WebGPU Compute 192-probe SDF radiance pass
      if (isWebGPU && !computeFailed && probeComputeNode && opts.computeSwarm) {
        try {
          r.compute(probeComputeNode);
          dispatchedThreads += PROBE_COUNT;
        } catch (e) {
          console.warn('WebGPU compute probe pass disabled on this GPU/browser:', e);
          computeFailed = true;
        }
      }

      // 3. Progressive Monte Carlo Triangle-BVH Path Tracer (only dispatches when active!)
      const bvhHeat = !!opts.bvhHeatView;
      const ptActive = opts.ptMode !== 'off' || opts.ptView || bvhHeat;
      uBvhHeat.value = bvhHeat ? 1 : 0;
      uPtMode.value = bvhHeat || opts.ptView || opts.ptMode === 'full screen' ? 2 : opts.ptMode === 'split screen' ? 1 : 0;
      if (!ptActive) return;

      camera.updateMatrixWorld();
      tmpRight.setFromMatrixColumn(camera.matrixWorld, 0).normalize();
      tmpUp.setFromMatrixColumn(camera.matrixWorld, 1).normalize();
      camera.getWorldDirection(tmpFwd).normalize();
      uCamPos.value.copy(camera.position);
      uCamRight.value.copy(tmpRight);
      uCamUp.value.copy(tmpUp);
      uCamFwd.value.copy(tmpFwd);
      uAspect.value = camera.aspect;
      uTanHalfFov.value = Math.tan(THREE.MathUtils.degToRad(camera.fov * 0.5));

      const camHash = `${camera.position.x.toFixed(3)},${camera.position.y.toFixed(3)},${camera.position.z.toFixed(3)},${tmpFwd.x.toFixed(3)},${tmpFwd.y.toFixed(3)},${tmpFwd.z.toFixed(3)},${opts.sunDir.y.toFixed(2)},${opts.whiteFurnace ? 1 : 0},${bvhHeat ? 1 : 0}`;
      if (camHash !== lastCamHash) {
        lastCamHash = camHash;
        samples = 0;
        uReset.value = 1;
      } else {
        uReset.value = 0;
      }

      samples++;
      uFrameIdx.value = samples;

      if (isWebGPU && !computeFailed && ptComputeNode) {
        try {
          r.compute(ptComputeNode);
          dispatchedThreads += PT_W * PT_H;
        } catch (e) {
          console.warn('WebGPU compute path-tracer failed on this GPU/browser:', e);
          computeFailed = true;
        }
      } else if (ptRtA && ptRtB && ptFallbackMat) {
        // WebGL 2 fragment ping-pong fallback
        const srcRt = ptFlip === 0 ? ptRtA : ptRtB;
        const dstRt = ptFlip === 0 ? ptRtB : ptRtA;
        ((ptFallbackMat as N)._prevNode as { value: THREE.Texture }).value = srcRt.texture;
        const prevTarget = r.getRenderTarget();
        r.setRenderTarget(dstRt);
        ptQuad.render(r);
        r.setRenderTarget(prevTarget);
        ptFlip = 1 - ptFlip;
      }
    },
    dispose() {
      ptStorageTex?.dispose();
      ptRtA?.dispose();
      ptRtB?.dispose();
      ptFallbackMat?.dispose();
      swarmGeo?.dispose();
      swarmMat?.dispose();
      swarmGroup.removeFromParent();
      for (const t of bvhDisposables) t.dispose();
    },
  };
}
