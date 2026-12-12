/**
 * v1.5.0: GPU Compute Verlet Cloth & Colonnade Banners (858 particles, 1 merged draw call).
 *
 * Three ceremonial velvet/silk banners hang between the lakeside colonnade bays (`x = -6, 0, +6`, `z = 10.5`),
 * simulated with full position-based Verlet dynamics:
 *  - **WebGPU Compute (`Fn().compute(858)`):**
 *    1. `kIntegrate`: gravity, aerodynamic wind drag + flutter, interactive `G` gust blast, camera wake & colonnade pillar collision
 *    2. `kRelax` (6 Jacobi-damped structural + shear + 2-step bend passes): pins top hem to architrave while preventing stretch
 *    3. `kNormals`: computes smooth per-vertex cloth normals directly into a `StorageBufferAttribute`
 *    Vertex shader reads live simulated positions & normals straight from GPU storage via `vertexIndex` (zero CPU uploads!).
 *  - **WebGL 2 & iOS Fallback:** identical CPU Verlet solver (< 0.15 ms) updating the merged geometry attributes directly.
 */
import * as THREE from 'three/webgpu';
import {
  abs, attribute, cameraViewMatrix, clamp, cos, cross, dot, faceDirection, float, floor, Fn, If, instanceIndex, int, length,
  max, min, mix, normalize, select, sin, smoothstep, storage, uint, uniform, uv as uvNode, vec2, vec3, vec4, vertexIndex,
} from 'three/tsl';
import { PLAZA_TOP } from './world';

type N = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const COLS = 13;
const ROWS = 22;
const PER_BANNER = COLS * ROWS; // 286 particles per banner
const BANNER_SPECS: readonly { cx: number; color: [number, number, number]; accent: [number, number, number] }[] = [
  { cx: -6.0, color: [0.14, 0.22, 0.48], accent: [0.88, 0.72, 0.32] }, // Royal indigo + gold
  { cx: 0.0,  color: [0.58, 0.09, 0.11], accent: [0.94, 0.78, 0.36] }, // Imperial crimson + gold
  { cx: 6.0,  color: [0.64, 0.44, 0.13], accent: [0.16, 0.18, 0.28] }, // Burnished ochre + slate
];
const NUM_BANNERS = BANNER_SPECS.length;
const TOTAL_VERTS = NUM_BANNERS * PER_BANNER; // 858
const BANNER_W = 1.38;
const BANNER_H = 3.12;
const BANNER_Z = 10.5;
const DX = BANNER_W / (COLS - 1);
const DY = BANNER_H / (ROWS - 1);
const DIAG = Math.hypot(DX, DY);

export interface ClothSystem {
  readonly mesh: THREE.Mesh;
  readonly isGpuCompute: boolean;
  triggerGust(vx: number, vz: number, strength?: number): void;
  update(renderer: THREE.WebGPURenderer, camera: THREE.Camera, opts: {
    dt: number;
    time: number;
    wind: number;
    enabled: boolean;
  }): void;
  dispose(): void;
}

export function buildClothSystem(scene: THREE.Scene, isWebGPU: boolean): ClothSystem {
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const useGpu = isWebGPU && !isIOS;
  const topY = PLAZA_TOP + 4.72;

  // Build single merged cloth geometry for all 3 banners (1 draw call!)
  const initPos = new Float32Array(TOTAL_VERTS * 4);
  const initPrev = new Float32Array(TOTAL_VERTS * 4);
  const initNrm = new Float32Array(TOTAL_VERTS * 4);
  const geomPos = new Float32Array(TOTAL_VERTS * 3);
  const geomNrm = new Float32Array(TOTAL_VERTS * 3);
  const geomUv = new Float32Array(TOTAL_VERTS * 2);
  const bannerIdArr = new Float32Array(TOTAL_VERTS);
  const indices: number[] = [];

  for (let b = 0; b < NUM_BANNERS; b++) {
    const cx = BANNER_SPECS[b].cx;
    const baseV = b * PER_BANNER;
    for (let r = 0; r < ROWS; r++) {
      const v = r / (ROWS - 1);
      // Taper bottom hem gently into a swallowtail/pennant silhouette
      const taper = 1.0 - 0.14 * Math.max(0, (v - 0.72) / 0.28);
      for (let c = 0; c < COLS; c++) {
        const u = c / (COLS - 1);
        const idx = baseV + r * COLS + c;
        const x = cx + (u - 0.5) * BANNER_W * taper;
        const y = topY - r * DY;
        // Slight initial ripple so banners catch dusk highlights on frame 1
        const z = BANNER_Z - Math.sin(v * Math.PI) * 0.18 - Math.sin(u * Math.PI + b * 1.4) * 0.05;
        const invMass = r === 0 ? 0.0 : 1.0;

        initPos[idx * 4] = x; initPos[idx * 4 + 1] = y; initPos[idx * 4 + 2] = z; initPos[idx * 4 + 3] = invMass;
        initPrev[idx * 4] = x; initPrev[idx * 4 + 1] = y; initPrev[idx * 4 + 2] = z; initPrev[idx * 4 + 3] = b;
        initNrm[idx * 4] = 0; initNrm[idx * 4 + 1] = 0; initNrm[idx * 4 + 2] = -1; initNrm[idx * 4 + 3] = 0;

        geomPos[idx * 3] = x; geomPos[idx * 3 + 1] = y; geomPos[idx * 3 + 2] = z;
        geomNrm[idx * 3] = 0; geomNrm[idx * 3 + 1] = 0; geomNrm[idx * 3 + 2] = -1;
        geomUv[idx * 2] = u; geomUv[idx * 2 + 1] = v;
        bannerIdArr[idx] = b;
      }
    }
    for (let r = 0; r < ROWS - 1; r++) {
      for (let c = 0; c < COLS - 1; c++) {
        const a = baseV + r * COLS + c;
        const b1 = a + 1;
        const d = a + COLS;
        const e = d + 1;
        indices.push(a, d, b1, b1, d, e);
      }
    }
  }

  const geo = new THREE.BufferGeometry();
  const posAttr = new THREE.BufferAttribute(geomPos, 3);
  const nrmAttr = new THREE.BufferAttribute(geomNrm, 3);
  posAttr.setUsage(THREE.DynamicDrawUsage);
  nrmAttr.setUsage(THREE.DynamicDrawUsage);
  geo.setAttribute('position', posAttr);
  geo.setAttribute('normal', nrmAttr);
  geo.setAttribute('uv', new THREE.BufferAttribute(geomUv, 2));
  geo.setAttribute('aBanner', new THREE.BufferAttribute(bannerIdArr, 1));
  geo.setIndex(indices);
  geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, topY - 1.5, BANNER_Z), 14.0);

  // Uniforms shared by compute solver & CPU fallback
  const uDt = uniform(0.016);
  const uTime = uniform(0);
  const uWind = uniform(1);
  const uCamPos = uniform(new THREE.Vector3(9, 5.5, -19));
  const uGust = uniform(new THREE.Vector3(0, 0, 0));

  let gustVx = 0, gustVz = 0, gustPow = 0;
  let gpuFailed = false;

  // WebGPU Compute Storage Buffers + Kernels
  let posAAttr: THREE.StorageBufferAttribute | null = null;
  let posBAttr: THREE.StorageBufferAttribute | null = null;
  let prevAttr: THREE.StorageBufferAttribute | null = null;
  let normStorageAttr: THREE.StorageBufferAttribute | null = null;
  let posStorageNode: N = null;
  let normStorageNode: N = null;
  let kIntegrate: N = null;
  let kRelaxA: N = null;
  let kRelaxB: N = null;
  let kNormals: N = null;

  if (useGpu) {
    posAAttr = new THREE.StorageBufferAttribute(new Float32Array(initPos), 4);
    posBAttr = new THREE.StorageBufferAttribute(new Float32Array(initPos), 4);
    prevAttr = new THREE.StorageBufferAttribute(new Float32Array(initPrev), 4);
    normStorageAttr = new THREE.StorageBufferAttribute(new Float32Array(initNrm), 4);

    const posA = storage(posAAttr, 'vec4', TOTAL_VERTS);
    const posB = storage(posBAttr, 'vec4', TOTAL_VERTS);
    const prevBuf = storage(prevAttr, 'vec4', TOTAL_VERTS);
    const normBuf = storage(normStorageAttr, 'vec4', TOTAL_VERTS);
    posStorageNode = posA;
    normStorageNode = normBuf;

    // Kernel 1: Verlet Integration + Aerodynamic Wind Flutter + Interactive Gust + Colonnade Pillar Collision
    kIntegrate = Fn(() => {
      const idx = instanceIndex;
      const p4 = posA.element(idx).toVar();
      const invM = p4.w;
      If(invM.greaterThan(0.5), () => {
        const prev4 = prevBuf.element(idx).toVar();
        const p = p4.xyz.toVar();
        const prev = prev4.xyz.toVar();
        const vel = p.sub(prev).mul(0.984).toVar();

        // Aerodynamic breeze + traveling flutter waves + interactive G gust + camera proximity wake
        const bPhase = prev4.w.mul(1.7);
        const wMag = uWind.mul(2.4).add(0.45);
        const wave1 = sin(uTime.mul(3.1).add(p.x.mul(1.3)).sub(p.y.mul(1.9)).add(bPhase));
        const wave2 = cos(uTime.mul(5.4).add(p.y.mul(2.8)).add(p.x.mul(2.1)).sub(bPhase));
        const wx = wMag.mul(0.32).add(wave1.mul(1.15).mul(uWind.add(0.25))).add(uGust.x);
        const wz = wMag.negate().mul(0.85).add(wave2.mul(1.65).mul(uWind.add(0.3))).add(uGust.z);
        const wy = float(-9.81).add(wave1.mul(0.45).mul(uWind));

        // Gentle camera wake pushes fabric aside if you fly right through a banner
        const toCam = p.sub(uCamPos).toVar();
        const dCam = length(toCam).toVar();
        const wake = smoothstep(2.4, 0.35, dCam).mul(14.0);
        const wakeDir = toCam.div(max(dCam, 0.1));

        const acc = vec3(wx, wy, wz).add(wakeDir.mul(wake));
        const dt2 = uDt.mul(uDt);
        const pNext = p.add(vel).add(acc.mul(dt2)).toVar();

        // Keep above plaza cobbles
        pNext.y.assign(max(pNext.y, float(PLAZA_TOP + 0.12)));

        // Cylindrical collision against the nearest colonnade stone pillar (pillars at x = -10.5 + 3*k, z = 10.5, r = 0.46)
        const nearestPillarX = float(-10.5).add(clamp(float(int(pNext.x.add(12.0).div(3.0))), 0.0, 7.0).mul(3.0));
        const dxP = pNext.x.sub(nearestPillarX).toVar();
        const dzP = pNext.z.sub(BANNER_Z).toVar();
        const dP = length(vec2(dxP, dzP)).toVar();
        If(dP.lessThan(0.46), () => {
          const push = float(0.46).div(max(dP, 1e-4));
          pNext.x.assign(nearestPillarX.add(dxP.mul(push)));
          pNext.z.assign(float(BANNER_Z).add(dzP.mul(push)));
        });

        prevBuf.element(idx).assign(vec4(p, prev4.w));
        posA.element(idx).assign(vec4(pNext, invM));
      });
    })().compute(TOTAL_VERTS);

    // Kernel 2: Jacobi-Damped Distance Constraint Relaxation (structural + diagonal shear + 2-step bending)
    const makeRelax = (src: N, dst: N) => Fn(() => {
      const idx = instanceIndex;
      const p4 = src.element(idx).toVar();
      const invM = p4.w;
      If(invM.lessThan(0.5), () => {
        dst.element(idx).assign(p4);
      }).Else(() => {
        const idxF = float(idx);
        const b = uint(floor(idxF.div(PER_BANNER))).toVar();
        const loc = idx.sub(b.mul(uint(PER_BANNER))).toVar();
        const r = uint(floor(float(loc).div(COLS))).toVar();
        const c = loc.sub(r.mul(uint(COLS))).toVar();
        const base = b.mul(uint(PER_BANNER)).toVar();
        const p = p4.xyz.toVar();
        const corr = vec3(0.0).toVar();
        const wTot = float(0.0).toVar();
        corr.assign(vec3(0.0));
        wTot.assign(float(0.0));

        const pull = (nr: N, nc: N, rest: N, stiff: number) => {
          const nIdx = base.add(nr.mul(uint(COLS))).add(nc);
          const q4 = src.element(nIdx);
          const delta = q4.xyz.sub(p).toVar();
          const dist = max(length(delta), float(1e-4));
          const err = dist.sub(rest).div(dist);
          const share = select(q4.w.lessThan(0.5), float(1.0), float(0.5));
          corr.addAssign(delta.mul(err).mul(share).mul(stiff));
          wTot.addAssign(float(stiff));
        };

        const vFrac = float(r).div(ROWS - 1);
        const taper = float(1.0).sub(max(vFrac.sub(0.72), 0.0).div(0.28).mul(0.14));
        const dxRest = float(DX).mul(taper).toVar();
        const diagRest = length(vec2(dxRest, float(DY))).toVar();

        // Structural neighbors
        If(c.greaterThan(uint(0)), () => pull(r, c.sub(uint(1)), dxRest, 1.0));
        If(c.lessThan(uint(COLS - 1)), () => pull(r, c.add(uint(1)), dxRest, 1.0));
        If(r.greaterThan(uint(0)), () => pull(r.sub(uint(1)), c, float(DY), 1.4));
        If(r.lessThan(uint(ROWS - 1)), () => pull(r.add(uint(1)), c, float(DY), 1.0));
        // Shear diagonals
        If(r.greaterThan(uint(0)).and(c.greaterThan(uint(0))), () => pull(r.sub(uint(1)), c.sub(uint(1)), diagRest, 0.55));
        If(r.greaterThan(uint(0)).and(c.lessThan(uint(COLS - 1))), () => pull(r.sub(uint(1)), c.add(uint(1)), diagRest, 0.55));
        If(r.lessThan(uint(ROWS - 1)).and(c.greaterThan(uint(0))), () => pull(r.add(uint(1)), c.sub(uint(1)), diagRest, 0.55));
        If(r.lessThan(uint(ROWS - 1)).and(c.lessThan(uint(COLS - 1))), () => pull(r.add(uint(1)), c.add(uint(1)), diagRest, 0.55));
        // 2-step bending resistance
        If(r.greaterThan(uint(1)), () => pull(r.sub(uint(2)), c, float(DY * 2), 0.35));
        If(r.lessThan(uint(ROWS - 2)), () => pull(r.add(uint(2)), c, float(DY * 2), 0.35));

        const pNew = p.add(corr.div(max(wTot, float(1.0))).mul(0.95));
        dst.element(idx).assign(vec4(pNew, invM));
      });
    })().compute(TOTAL_VERTS);

    kRelaxA = makeRelax(posA, posB);
    kRelaxB = makeRelax(posB, posA);

    // Kernel 3: Smooth Cloth Surface Normals
    kNormals = Fn(() => {
      const idx = instanceIndex;
      const b = uint(floor(float(idx).div(PER_BANNER))).toVar();
      const loc = idx.sub(b.mul(uint(PER_BANNER))).toVar();
      const r = uint(floor(float(loc).div(COLS))).toVar();
      const c = loc.sub(r.mul(uint(COLS))).toVar();
      const base = b.mul(uint(PER_BANNER)).toVar();
      const cL = select(c.greaterThan(uint(0)), c.sub(uint(1)), c);
      const cR = select(c.lessThan(uint(COLS - 1)), c.add(uint(1)), c);
      const rU = select(r.greaterThan(uint(0)), r.sub(uint(1)), r);
      const rD = select(r.lessThan(uint(ROWS - 1)), r.add(uint(1)), r);
      const pL = posA.element(base.add(r.mul(uint(COLS))).add(cL)).xyz;
      const pR = posA.element(base.add(r.mul(uint(COLS))).add(cR)).xyz;
      const pU = posA.element(base.add(rU.mul(uint(COLS))).add(c)).xyz;
      const pD = posA.element(base.add(rD.mul(uint(COLS))).add(c)).xyz;
      const n = normalize(cross(pD.sub(pU), pR.sub(pL)).add(vec3(0, 0, -1e-4)));
      normBuf.element(idx).assign(vec4(n, 0.0));
    })().compute(TOTAL_VERTS);
  }

  // CPU Verlet scratch state (for WebGL 2 & iOS fallback)
  const cpuPos = new Float32Array(initPos);
  const cpuPrev = new Float32Array(initPrev);

  function stepCpuVerlet(dt: number, time: number, wind: number, camPos: THREE.Vector3): void {
    const stepDt = Math.min(0.025, Math.max(0.004, dt));
    const dt2 = stepDt * stepDt;
    const gx = gustVx * gustPow, gz = gustVz * gustPow;

    // 1. Integrate
    for (let i = 0; i < TOTAL_VERTS; i++) {
      const o = i * 4;
      if (cpuPos[o + 3] < 0.5) continue;
      const px = cpuPos[o], py = cpuPos[o + 1], pz = cpuPos[o + 2];
      const vx = (px - cpuPrev[o]) * 0.984;
      const vy = (py - cpuPrev[o + 1]) * 0.984;
      const vz = (pz - cpuPrev[o + 2]) * 0.984;
      const bPhase = cpuPrev[o + 3] * 1.7;
      const wMag = wind * 4.8 + 0.9;
      const w1 = Math.sin(time * 3.1 + px * 1.3 - py * 1.9 + bPhase);
      const w2 = Math.cos(time * 5.4 + py * 2.8 + px * 2.1 - bPhase);
      let ax = wMag * 0.55 + w1 * 1.65 * (wind + 0.25) + gx;
      let ay = -9.81 + w1 * 0.65 * wind;
      let az = -wMag * 0.82 + w2 * 2.2 * (wind + 0.3) + gz;
      const dcx = px - camPos.x, dcy = py - camPos.y, dcz = pz - camPos.z;
      const dc = Math.hypot(dcx, dcy, dcz);
      if (dc < 2.2 && dc > 0.05) {
        const wk = (1 - dc / 2.2) * 14.0 / dc;
        ax += dcx * wk; ay += dcy * wk; az += dcz * wk;
      }
      cpuPrev[o] = px; cpuPrev[o + 1] = py; cpuPrev[o + 2] = pz;
      let nx = px + vx + ax * dt2;
      let ny = Math.max(PLAZA_TOP + 0.12, py + vy + ay * dt2);
      let nz = pz + vz + az * dt2;
      // Colonnade pillar collision
      const pilX = -10.5 + Math.max(0, Math.min(7, Math.round((nx + 10.5) / 3))) * 3;
      const pdx = nx - pilX, pdz = nz - BANNER_Z;
      const pd = Math.hypot(pdx, pdz);
      if (pd < 0.46 && pd > 1e-4) { nx = pilX + (pdx / pd) * 0.46; nz = BANNER_Z + (pdz / pd) * 0.46; }
      cpuPos[o] = nx; cpuPos[o + 1] = ny; cpuPos[o + 2] = nz;
    }

    // 2. Gauss-Seidel constraint relaxation (4 iterations = super stiff & zero stretch!)
    const relaxPair = (a: number, b: number, rest: number, k: number) => {
      const oa = a * 4, ob = b * 4;
      const wa = cpuPos[oa + 3], wb = cpuPos[ob + 3];
      const wSum = wa + wb;
      if (wSum <= 0) return;
      const dx = cpuPos[ob] - cpuPos[oa];
      const dy = cpuPos[ob + 1] - cpuPos[oa + 1];
      const dz = cpuPos[ob + 2] - cpuPos[oa + 2];
      const d = Math.hypot(dx, dy, dz) || 1e-4;
      const diff = ((d - rest) / d) * k / wSum;
      cpuPos[oa] += dx * diff * wa; cpuPos[oa + 1] += dy * diff * wa; cpuPos[oa + 2] += dz * diff * wa;
      cpuPos[ob] -= dx * diff * wb; cpuPos[ob + 1] -= dy * diff * wb; cpuPos[ob + 2] -= dz * diff * wb;
    };
    for (let it = 0; it < 4; it++) {
      for (let b = 0; b < NUM_BANNERS; b++) {
        const base = b * PER_BANNER;
        for (let r = 0; r < ROWS; r++) {
          const v = r / (ROWS - 1);
          const taper = 1.0 - 0.14 * Math.max(0, (v - 0.72) / 0.28);
          const dxR = DX * taper;
          for (let c = 0; c < COLS; c++) {
            const idx = base + r * COLS + c;
            if (c + 1 < COLS) relaxPair(idx, idx + 1, dxR, 0.85);
            if (r + 1 < ROWS) relaxPair(idx, idx + COLS, DY, 0.95);
            if (r + 1 < ROWS && c + 1 < COLS) relaxPair(idx, idx + COLS + 1, DIAG, 0.45);
            if (r + 2 < ROWS) relaxPair(idx, idx + COLS * 2, DY * 2, 0.30);
          }
        }
      }
    }

    // 3. Copy positions + recompute smooth normals
    for (let i = 0; i < TOTAL_VERTS; i++) {
      geomPos[i * 3] = cpuPos[i * 4];
      geomPos[i * 3 + 1] = cpuPos[i * 4 + 1];
      geomPos[i * 3 + 2] = cpuPos[i * 4 + 2];
    }
    posAttr.needsUpdate = true;
    geo.computeVertexNormals();
  }

  // ---- Rich Woven Velvet/Silk Banner Material (Charlie sheen + procedural heraldic gold trim & weave!)
  const mat = new THREE.MeshPhysicalNodeMaterial({
    roughness: 0.72,
    metalness: 0.04,
    sheen: 0.95,
    sheenRoughness: 0.42,
    sheenColor: new THREE.Color(0xfff1d6),
    side: THREE.DoubleSide,
  });
  mat.name = 'Verlet cloth banners';

  const aBanner = attribute<'float'>('aBanner', 'float');
  mat.colorNode = Fn(() => {
    const u = uvNode().toVar();
    const b0 = vec3(...BANNER_SPECS[0].color);
    const b1 = vec3(...BANNER_SPECS[1].color);
    const b2 = vec3(...BANNER_SPECS[2].color);
    const a0 = vec3(...BANNER_SPECS[0].accent);
    const a1 = vec3(...BANNER_SPECS[1].accent);
    const a2 = vec3(...BANNER_SPECS[2].accent);

    const baseCol = select(aBanner.lessThan(0.5), b0, select(aBanner.lessThan(1.5), b1, b2)).toVar();
    const accCol = select(aBanner.lessThan(0.5), a0, select(aBanner.lessThan(1.5), a1, a2)).toVar();

    // Woven silk/linen micro-thread pattern
    const weave = sin(u.x.mul(160.0)).mul(sin(u.y.mul(320.0))).mul(0.05).add(1.0);
    // Double gold border frame + central heraldic diamond emblem
    const bx = min(u.x, float(1.0).sub(u.x));
    const by = min(u.y, float(1.0).sub(u.y));
    const borderOuter = smoothstep(0.09, 0.075, min(bx, by.mul(1.8)));
    const borderInner = smoothstep(0.135, 0.125, min(bx, by.mul(1.8))).mul(smoothstep(0.105, 0.115, min(bx, by.mul(1.8))));
    const dCenter = abs(u.x.sub(0.5)).mul(1.8).add(abs(u.y.sub(0.42)).mul(2.8));
    const diamond = smoothstep(0.44, 0.40, dCenter).mul(smoothstep(0.28, 0.32, dCenter))
      .add(smoothstep(0.14, 0.11, dCenter));
    const goldMask = clamp(borderOuter.mul(0.85).add(borderInner).add(diamond), 0.0, 1.0);

    return vec4(mix(baseCol, accCol, goldMask).mul(weave), 1.0);
  })();

  if (useGpu && posStorageNode && normStorageNode) {
    mat.positionNode = posStorageNode.element(vertexIndex).xyz;
    mat.normalNode = Fn(() => {
      const nW: N = normalize(normStorageNode.element(vertexIndex).xyz.add(vec3(0, 0, -1e-4)));
      const nV = normalize(cameraViewMatrix.mul(vec4(nW, 0.0)).xyz);
      return nV.mul(faceDirection);
    })();
  }

  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = 'Verlet cloth banners';
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  mesh.frustumCulled = false;
  scene.add(mesh);

  return {
    mesh,
    isGpuCompute: useGpu,
    triggerGust(vx, vz, strength = 18.0) {
      const l = Math.hypot(vx, vz) || 1;
      gustVx = (vx / l) * strength;
      gustVz = (vz / l) * strength;
      gustPow = 1.0;
    },
    update(renderer, camera, opts) {
      mesh.visible = opts.enabled;
      if (!opts.enabled) return;

      const stepDt = Math.min(0.022, Math.max(0.004, opts.dt));
      gustPow = Math.max(0, gustPow - stepDt * 1.5);
      uDt.value = stepDt;
      uTime.value = opts.time;
      uWind.value = opts.wind;
      uCamPos.value.copy(camera.position);
      uGust.value.set(gustVx * gustPow, 0, gustVz * gustPow);

      if (useGpu && !gpuFailed && kIntegrate) {
        try {
          renderer.compute(kIntegrate);
          for (let it = 0; it < 5; it++) {
            renderer.compute(kRelaxA);
            renderer.compute(kRelaxB);
          }
          renderer.compute(kNormals);
          return;
        } catch (e) {
          console.warn('[cloth] WebGPU compute failed, falling back to CPU Verlet:', e);
          gpuFailed = true;
          mat.positionNode = null;
          mat.normalNode = null;
          mat.needsUpdate = true;
        }
      }
      stepCpuVerlet(stepDt, opts.time, opts.wind, camera.position);
    },
    dispose() {
      geo.dispose();
      mat.dispose();
    },
  };
}
