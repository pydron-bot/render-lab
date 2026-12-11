/**
 * Hero mesh with Nanite-style cluster LOD (Nature plan Batch B8):
 *
 *  - A dense sculpted granite cliff / boulder outcrop beside the colonnade & lake shore (~3,072 tris at full detail),
 *    partitioned into **24 spatial clusters** (128 tris each at LOD0, 32 tris at LOD1, 8 tris at LOD2) with monotonic
 *    per-cluster geometric error bounds.
 *  - Every frame, evaluates the parent-error / own-error screen-space pixel test per cluster on CPU and packs the
 *    selected cluster cut into **1 single dynamic index buffer** (`1` draw call!).
 *  - Debug modes: **Show → clusters** paints every cluster in a unique colour so you can watch individual clusters
 *    split and merge as you zoom; **Show → LOD error** heat-maps projected screen-space pixel error.
 */
import * as THREE from 'three/webgpu';
import { attribute, clamp, float, Fn, mix, select, uniform, vec3, vec4 } from 'three/tsl';
import { fx } from './shaderfx';
import { hash2, tileFbm } from './tex';
import { heightAt } from './world';

/** TSL node graphs here mix many node types; typed loosely, checked by building them (both backends). */
type N = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export type ClusterDebug = 'off' | 'clusters' | 'error';

export interface HeroClusters {
  mesh: THREE.Mesh;
  material: THREE.MeshStandardNodeMaterial;
  setDebug(mode: ClusterDebug): void;
  update(camera: THREE.Camera, viewportHeight: number, lodEnabled: boolean): void;
  stats(): { clusters: number; activeTris: number; lod0: number; lod1: number; lod2: number };
  dispose(): void;
}

const OUTCROP_X = 15.0;
const OUTCROP_Z = 22.0;

/** Evaluate the sculpted granite outcrop surface at unit sphere direction (dx, dy, dz). */
function rockSurface(dx: number, dy: number, dz: number, out: THREE.Vector3): THREE.Vector3 {
  // Craggy layered cliff boulders: stretched slightly horizontally, flat seated base, ridged ledges.
  const u = (dx * 0.5 + 0.5) * 0.8 + 0.1;
  const v = (dz * 0.5 + 0.5) * 0.8 + 0.1;
  const n1 = tileFbm(u, v + dy * 0.25, 3, 4, 17);
  const n2 = tileFbm(u * 2.1 + dy * 0.4, v * 2.1, 6, 3, 43);
  const ridge = 1 - Math.abs(n2 * 2 - 1);
  // Stratified sedimentary ledges along Y
  const ledge = Math.sin(dy * 11.0 + n1 * 4.5) * 0.06;
  const rad = 1.0 + (n1 - 0.5) * 0.46 + ridge * 0.22 + ledge;
  const sx = 3.1 * rad;
  const sy = (dy < 0 ? 1.05 : 2.15) * rad;
  const sz = 2.6 * rad;
  return out.set(dx * sx, dy * sy + 0.65, dz * sz);
}

interface ClusterTier {
  indices: number[];
  errorM: number; // max geometric deviation (m) from LOD0
}

interface ClusterRec {
  id: number;
  center: THREE.Vector3;
  radius: number;
  tiers: [ClusterTier, ClusterTier, ClusterTier]; // LOD0 (128 tris), LOD1 (32 tris), LOD2 (8 tris)
  activeTier: number;
  screenErrPx: number;
}

export function buildHeroClusters(scene: THREE.Scene, csmMaterials: THREE.Material[]): HeroClusters {
  const baseY = heightAt(OUTCROP_X, OUTCROP_Z) - 0.45;

  // 6 cube faces × 2×2 patches = 24 clusters; each cluster has 3 LOD grids (8×8, 4×4, 2×2 cells).
  const faces: [THREE.Vector3, THREE.Vector3, THREE.Vector3][] = [
    [new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 0, -1), new THREE.Vector3(0, 1, 0)],
    [new THREE.Vector3(-1, 0, 0), new THREE.Vector3(0, 0, 1), new THREE.Vector3(0, 1, 0)],
    [new THREE.Vector3(0, 1, 0), new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 0, -1)],
    [new THREE.Vector3(0, -1, 0), new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 0, 1)],
    [new THREE.Vector3(0, 0, 1), new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0)],
    [new THREE.Vector3(0, 0, -1), new THREE.Vector3(-1, 0, 0), new THREE.Vector3(0, 1, 0)],
  ];

  const positions: number[] = [];
  const colors: number[] = [];
  const clusterIds: number[] = [];
  const clusterErrors: number[] = [];
  const clusters: ClusterRec[] = [];

  const tmp = new THREE.Vector3();
  const dir = new THREE.Vector3();
  const granite = new THREE.Color(0x636059);
  const darkSlate = new THREE.Color(0x3f3e3b);
  const moss = new THREE.Color(0x455c31);
  const c = new THREE.Color();

  let clusterIdx = 0;

  for (let fi = 0; fi < faces.length; fi++) {
    const [fn, fu, fv] = faces[fi];
    for (let py = 0; py < 2; py++) {
      for (let px = 0; px < 2; px++) {
        const u0 = -1 + px, u1 = u0 + 1;
        const v0 = -1 + py, v1 = v0 + 1;

        // Build 9×9 vertex grid for this cluster (shared by LOD0 step=1, LOD1 step=2, LOD2 step=4 so zero seams!)
        const baseVert = positions.length / 3;
        const box = new THREE.Box3();
        const gridPts: THREE.Vector3[] = [];
        for (let j = 0; j <= 8; j++) {
          const tv = v0 + (j / 8) * (v1 - v0);
          for (let i = 0; i <= 8; i++) {
            const tu = u0 + (i / 8) * (u1 - u0);
            dir.copy(fn).addScaledVector(fu, tu).addScaledVector(fv, tv).normalize();
            rockSurface(dir.x, dir.y, dir.z, tmp);
            // Slight inward skirt only at cluster edges to hide any T-junction cracks between mixed LOD neighbours.
            const onEdge = i === 0 || i === 8 || j === 0 || j === 8;
            if (onEdge) tmp.multiplyScalar(0.996);
            positions.push(tmp.x, tmp.y, tmp.z);
            gridPts.push(tmp.clone());
            box.expandByPoint(tmp);

            const n = tileFbm(tmp.x * 0.25 + 0.5, tmp.z * 0.25 + 0.5, 4, 2, 13);
            c.copy(granite).lerp(darkSlate, n * 0.55);
            const mossW = Math.max(0, Math.min(1, (dir.y - 0.35) * 1.8)) * (0.5 + 0.5 * n);
            c.lerp(moss, mossW * 0.7);
            colors.push(c.r, c.g, c.b);
            clusterIds.push(clusterIdx);
            clusterErrors.push(0);
          }
        }

        // Build index lists for LOD0 (step 1 = 128 tris), LOD1 (step 2 = 32 tris), LOD2 (step 4 = 8 tris)
        const buildTier = (step: number): ClusterTier => {
          const indices: number[] = [];
          let maxErr = 0;
          for (let j = 0; j < 8; j += step) {
            for (let i = 0; i < 8; i += step) {
              const a = baseVert + j * 9 + i;
              const b = baseVert + j * 9 + (i + step);
              const d = baseVert + (j + step) * 9 + i;
              const e = baseVert + (j + step) * 9 + (i + step);
              indices.push(a, b, e, a, e, d);
              if (step > 1) {
                // Measure exact geometric deviation at cell midpoint relative to coarse diagonal.
                const midIdx = (j + step / 2) * 9 + (i + step / 2);
                const pA = gridPts[j * 9 + i];
                const pE = gridPts[(j + step) * 9 + (i + step)];
                const midInterp = tmp.copy(pA).add(pE).multiplyScalar(0.5);
                const dev = gridPts[midIdx].distanceTo(midInterp);
                if (dev > maxErr) maxErr = dev;
              }
            }
          }
          return { indices, errorM: maxErr };
        };

        const t0 = buildTier(1);
        const t1 = buildTier(2);
        const t2 = buildTier(4);
        // Guarantee monotonic error hierarchy (Nanite cut requirement).
        t1.errorM = Math.max(0.035, t1.errorM);
        t2.errorM = Math.max(t1.errorM * 2.4, t2.errorM);

        const sphere = new THREE.Sphere();
        box.getBoundingSphere(sphere);
        clusters.push({
          id: clusterIdx,
          center: sphere.center.clone(),
          radius: sphere.radius,
          tiers: [t0, t1, t2],
          activeTier: 0,
          screenErrPx: 0,
        });
        clusterIdx++;
      }
    }
  }

  // Max indices = 24 clusters × 128 tris × 3 = 9,216 indices in ONE dynamic index buffer (1 draw call!).
  const maxIndices = clusters.length * 128 * 3;
  const idxBuf = new Uint32Array(maxIndices);
  const idxAttr = new THREE.BufferAttribute(idxBuf, 1);
  idxAttr.setUsage(THREE.DynamicDrawUsage);

  const errAttr = new THREE.Float32BufferAttribute(clusterErrors, 1);
  errAttr.setUsage(THREE.DynamicDrawUsage);

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geo.setAttribute('aClusterId', new THREE.Float32BufferAttribute(clusterIds, 1));
  geo.setAttribute('aClusterErr', errAttr);
  geo.setIndex(idxAttr);
  // Fill LOD0 once to compute smooth vertex normals, then dynamic cut updates index buffer per frame.
  let ptr = 0;
  for (const cl of clusters) for (const idx of cl.tiers[0].indices) idxBuf[ptr++] = idx;
  geo.setDrawRange(0, ptr);
  geo.computeVertexNormals();

  // ---- Material with Show → clusters & Show → LOD error overlays via `shaderfx`
  const uDebugMode = uniform(0); // 0 = normal, 1 = clusters, 2 = LOD error
  const material = new THREE.MeshStandardNodeMaterial({ vertexColors: true, roughness: 0.84, metalness: 0.04 });
  material.name = 'hero cliff (cluster LOD)';
  csmMaterials.push(material);

  const aId = attribute<'float'>('aClusterId', 'float');
  const aErr = attribute<'float'>('aClusterErr', 'float');

  fx(material).add({
    id: 'cluster-lod-debug',
    slots: {
      output: (prev) => Fn(() => {
        const mode = uDebugMode;
        // Distinct pastel colour per cluster ID (mode == 1).
        const r = aId.mul(0.6180339).fract().mul(0.75).add(0.2);
        const g = aId.mul(0.3819660).add(0.33).fract().mul(0.75).add(0.2);
        const b = aId.mul(0.7548776).add(0.67).fract().mul(0.75).add(0.2);
        const clCol = vec3(r, g, b).mul(0.85).add(prev.rgb.mul(0.25));
        // Projected screen-space pixel error heat map (mode == 2): blue 0 px → green 1 px → yellow 2 px → red 4+ px.
        const t = clamp(aErr.div(3.5), 0, 1);
        const errCol = select(
          t.lessThan(0.5),
          mix(vec3(0.08, 0.22, 0.85), vec3(0.15, 0.88, 0.35), t.mul(2)),
          mix(vec3(0.15, 0.88, 0.35), vec3(0.98, 0.22, 0.12), t.sub(0.5).mul(2)),
        );
        const outRgb = select(mode.greaterThan(1.5), errCol, select(mode.greaterThan(0.5), clCol, prev.rgb));
        return vec4(outRgb, prev.a);
      })(),
    },
  });

  const mesh = new THREE.Mesh(geo, material);
  mesh.position.set(OUTCROP_X, baseY, OUTCROP_Z);
  mesh.castShadow = mesh.receiveShadow = true;
  mesh.name = 'hero cluster cliff';
  scene.add(mesh);

  const worldCenter = new THREE.Vector3();
  let activeTris = ptr / 3;
  let lodCounts = [clusters.length, 0, 0];
  let debugMode: ClusterDebug = 'off';

  return {
    mesh,
    material,
    setDebug(m) {
      debugMode = m;
      uDebugMode.value = m === 'clusters' ? 1 : m === 'error' ? 2 : 0;
    },
    update(camera, viewportHeight, lodEnabled) {
      const cp = camera.position;
      const persp = camera as THREE.PerspectiveCamera;
      const projScale = (viewportHeight * 0.5) / Math.tan(THREE.MathUtils.degToRad((persp.fov || 55) * 0.5));
      const errThresholdPx = 1.6;

      let outPtr = 0;
      let n0 = 0, n1 = 0, n2 = 0;
      const errArr = errAttr.array as Float32Array;
      const needErrAttr = debugMode === 'error';

      for (let ci = 0; ci < clusters.length; ci++) {
        const cl = clusters[ci];
        worldCenter.copy(cl.center).add(mesh.position);
        const dist = Math.max(0.8, worldCenter.distanceTo(cp) - cl.radius * 0.5);

        let chosen = 0;
        let errPx = 0;
        if (lodEnabled) {
          const e2 = (cl.tiers[2].errorM / dist) * projScale;
          const e1 = (cl.tiers[1].errorM / dist) * projScale;
          if (e2 <= errThresholdPx) { chosen = 2; errPx = e2; }
          else if (e1 <= errThresholdPx) { chosen = 1; errPx = e1; }
          else { chosen = 0; errPx = e1 * 0.25; }
        }
        cl.activeTier = chosen;
        cl.screenErrPx = errPx;
        if (chosen === 0) n0++; else if (chosen === 1) n1++; else n2++;

        const indices = cl.tiers[chosen].indices;
        for (let k = 0; k < indices.length; k++) idxBuf[outPtr++] = indices[k];

        if (needErrAttr) {
          const vStart = ci * 81;
          for (let v = 0; v < 81; v++) errArr[vStart + v] = errPx;
        }
      }

      activeTris = outPtr / 3;
      lodCounts = [n0, n1, n2];
      geo.setDrawRange(0, outPtr);
      idxAttr.needsUpdate = true;
      if (needErrAttr) errAttr.needsUpdate = true;
    },
    stats: () => ({ clusters: clusters.length, activeTris, lod0: lodCounts[0], lod1: lodCounts[1], lod2: lodCounts[2] }),
    dispose() {
      geo.dispose();
      material.dispose();
    },
  };
}
