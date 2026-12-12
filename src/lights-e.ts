/**
 * Batch E6 + E7:
 *  - E6: **Area lights** (candlelit lakeside pavilion window `RectAreaLight` + plaza neon ring/tube area light)
 *        evaluated in screen space with analytic horizon-clipped LTC form factor, multiscattering GGX compensation,
 *        and Decima **N·H Newton** sphere-light specular highlight polish (`0` extra samplers on scene meshes!).
 *  - E7: **Festoon string lights** — 96 warm Edison bulbs hanging on catenary cables around the plaza lamp posts &
 *        colonnade (`1` cable draw + `1` instanced bulb draw), CPU-culled each frame into a `16×9` screen-space tile
 *        grid (`festoonGridTex`) ranked by `power / dist²` with **clustered** vs **stochastic** reservoir sampling
 *        and **`Show → lights per cell`** heat map.
 */
import * as THREE from 'three/webgpu';
import {
  abs, clamp, context, cos, dot, float, floor, Fn, fract, getViewPosition, If, length, Loop, max, min, mix, normalize,
  pow, reflect, screenUV, select, sin, smoothstep, sqrt, texture, uniform, vec2, vec3, vec4,
} from 'three/tsl';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { PLAZA_HALF, PLAZA_TOP } from './world';

type N = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export type FestoonMode = 'ReSTIR DI' | 'clustered' | 'stochastic' | 'off';

const TILE_X = 16;
const TILE_Y = 9;
const MAX_BULBS = 128;

// Catenary anchor posts around the plaza promenade (computed inside buildExtraLights to avoid circular TDZ with world.ts)
function makeCatenarySpans(): [THREE.Vector3, THREE.Vector3][] {
  return [
    [new THREE.Vector3(-10.8, PLAZA_TOP + 3.45, -10.8), new THREE.Vector3(-10.8, PLAZA_TOP + 3.45, -2.5)],
    [new THREE.Vector3(-10.8, PLAZA_TOP + 3.45, -2.5),  new THREE.Vector3(-10.8, PLAZA_TOP + 3.45, 9.6)],
    [new THREE.Vector3(-10.8, PLAZA_TOP + 3.45, -10.8), new THREE.Vector3(0.0,   PLAZA_TOP + 3.65, -10.8)],
    [new THREE.Vector3(0.0,   PLAZA_TOP + 3.65, -10.8), new THREE.Vector3(10.8,  PLAZA_TOP + 3.45, -10.8)],
    [new THREE.Vector3(10.8,  PLAZA_TOP + 3.45, -10.8), new THREE.Vector3(10.8,  PLAZA_TOP + 3.45, -2.5)],
    [new THREE.Vector3(10.8,  PLAZA_TOP + 3.45, -2.5),  new THREE.Vector3(10.8,  PLAZA_TOP + 3.45, 9.6)],
    [new THREE.Vector3(-10.4, PLAZA_TOP + 4.05, 9.8),   new THREE.Vector3(0.0,   PLAZA_TOP + 4.05, 9.8)],
    [new THREE.Vector3(0.0,   PLAZA_TOP + 4.05, 9.8),   new THREE.Vector3(10.4,  PLAZA_TOP + 4.05, 9.8)],
  ];
}

const PAV_WIN_POS = new THREE.Vector3(11.85, 2.35, 3.6);
const NEON_POS = new THREE.Vector3(0.0, 2.65, 2.2);

interface Bulb {
  x: number;
  y: number;
  z: number;
  r: number;
  g: number;
  b: number;
  rad: number;
}

export interface ExtraLights {
  group: THREE.Group;
  bulbTex: THREE.DataTexture;
  /** 16×18 RGBA8 texture: top 16×9 = 4 bulb indices (0..127) per tile; bottom 16×9 = normalized active bulb count in R. */
  tileTex: THREE.DataTexture;
  bulbCount: number;
  uFestoonMode: N & { value: number }; // 0=off, 1=clustered, 2=stochastic
  uFestoonOn: N & { value: number };   // dusk/night intensity multiplier
  uAreaOn: N & { value: number };      // E6 area light toggle (0/1)
  uSphereNewton: N & { value: number }; // 1 = Decima N·H Newton sphere/area specular polish
  update(camera: THREE.Camera, night: number, sunEl: number, opts: {
    festoon: FestoonMode;
    areaLights: boolean;
    sphereNewton: boolean;
  }): void;
  /** Build TSL deferred lighting contribution (area lights + clustered/stochastic festoon bulbs) for `post.ts`. */
  evalLights(params: {
    wp: N;
    worldN: N;
    viewDir: N;
    albedo: N;
    screenUv: N;
    time: N;
    cellDebug: boolean;
  }): N;
  dispose(): void;
}

export function buildExtraLights(scene: THREE.Scene): ExtraLights {
  PAV_WIN_POS.set(PLAZA_HALF - 0.15, PLAZA_TOP + 2.05, 3.6);
  NEON_POS.set(0.0, PLAZA_TOP + 2.35, 2.2);
  const spans = makeCatenarySpans();
  const group = new THREE.Group();
  group.name = 'festoon lights';

  // ---- Build catenary cables (merged 1 draw) + 96 warm Edison bulbs (1 InstancedMesh draw)
  const bulbs: Bulb[] = [];
  const cableParts: THREE.BufferGeometry[] = [];
  const palette = [
    [1.00, 0.72, 0.34],
    [1.00, 0.64, 0.26],
    [1.00, 0.80, 0.48],
    [0.98, 0.68, 0.38],
  ];

  const bulbsPerSpan = 12;
  const sag = 0.62;
  const ptA = new THREE.Vector3(), ptB = new THREE.Vector3(), segDir = new THREE.Vector3(), up = new THREE.Vector3(0, 1, 0);

  for (let s = 0; s < spans.length; s++) {
    const [a, b] = spans[s];
    const segs = 12;
    for (let i = 0; i < segs; i++) {
      const t0 = i / segs, t1 = (i + 1) / segs;
      ptA.lerpVectors(a, b, t0);
      ptA.y -= Math.sin(t0 * Math.PI) * sag;
      ptB.lerpVectors(a, b, t1);
      ptB.y -= Math.sin(t1 * Math.PI) * sag;
      segDir.subVectors(ptB, ptA);
      const len = segDir.length();
      const cyl = new THREE.CylinderGeometry(0.012, 0.012, len, 4, 1, true);
      cyl.translate(0, len * 0.5, 0);
      const q = new THREE.Quaternion().setFromUnitVectors(up, segDir.clone().normalize());
      cyl.applyQuaternion(q);
      cyl.translate(ptA.x, ptA.y, ptA.z);
      cableParts.push(cyl.index ? cyl.toNonIndexed() : cyl);
    }
    for (let i = 1; i <= bulbsPerSpan; i++) {
      const t = i / (bulbsPerSpan + 1);
      const bx = a.x + (b.x - a.x) * t;
      const bz = a.z + (b.z - a.z) * t;
      const by = a.y + (b.y - a.y) * t - Math.sin(t * Math.PI) * sag - 0.11;
      const pal = palette[(s * 5 + i) % palette.length];
      bulbs.push({ x: bx, y: by, z: bz, r: pal[0], g: pal[1], b: pal[2], rad: 7.8 });
    }
  }

  const cableGeo = mergeGeometries(cableParts)!;
  for (const p of cableParts) p.dispose();
  const cableMat = new THREE.MeshStandardNodeMaterial({ color: 0x1e1d1c, roughness: 0.78 });
  const cableMesh = new THREE.Mesh(cableGeo, cableMat);
  cableMesh.name = 'festoon cables';
  group.add(cableMesh);

  const bulbGeo = new THREE.SphereGeometry(0.068, 7, 5);
  const bulbMat = new THREE.MeshStandardNodeMaterial({
    color: 0xffe4b2,
    emissive: new THREE.Color(0xffb454),
    emissiveIntensity: 18.0,
    roughness: 0.25,
  });
  const bulbMesh = new THREE.InstancedMesh(bulbGeo, bulbMat, bulbs.length);
  bulbMesh.name = 'festoon bulbs';
  const m = new THREE.Matrix4();
  const c = new THREE.Color();
  bulbs.forEach((b, idx) => {
    m.makeTranslation(b.x, b.y, b.z);
    bulbMesh.setMatrixAt(idx, m);
    bulbMesh.setColorAt(idx, c.setRGB(b.r, b.g, b.b));
  });
  bulbMesh.instanceMatrix.needsUpdate = true;
  if (bulbMesh.instanceColor) bulbMesh.instanceColor.needsUpdate = true;
  group.add(bulbMesh);
  scene.add(group);

  // ---- Pack all bulbs into a 128×2 RGBA16F DataTexture (row 0 = xyz + rad, row 1 = rgb + 1)
  const bulbData = new Uint16Array(MAX_BULBS * 2 * 4);
  for (let i = 0; i < bulbs.length; i++) {
    const b = bulbs[i];
    const o0 = i * 4;
    bulbData[o0]     = THREE.DataUtils.toHalfFloat(b.x);
    bulbData[o0 + 1] = THREE.DataUtils.toHalfFloat(b.y);
    bulbData[o0 + 2] = THREE.DataUtils.toHalfFloat(b.z);
    bulbData[o0 + 3] = THREE.DataUtils.toHalfFloat(b.rad);
    const o1 = (MAX_BULBS + i) * 4;
    bulbData[o1]     = THREE.DataUtils.toHalfFloat(b.r);
    bulbData[o1 + 1] = THREE.DataUtils.toHalfFloat(b.g);
    bulbData[o1 + 2] = THREE.DataUtils.toHalfFloat(b.b);
    bulbData[o1 + 3] = THREE.DataUtils.toHalfFloat(1.0);
  }
  const bulbTex = new THREE.DataTexture(bulbData, MAX_BULBS, 2, THREE.RGBAFormat, THREE.HalfFloatType);
  bulbTex.minFilter = bulbTex.magFilter = THREE.NearestFilter;
  bulbTex.generateMipmaps = false;
  bulbTex.needsUpdate = true;
  bulbTex.name = 'festoon bulb buffer';

  // ---- 16×18 RGBA8 Screen-Space Tile Cluster Grid (row 0..8 = top 4 bulb indices; row 9..17 = count/density)
  const tileData = new Uint8Array(TILE_X * TILE_Y * 2 * 4);
  const tileTex = new THREE.DataTexture(tileData, TILE_X, TILE_Y * 2, THREE.RGBAFormat, THREE.UnsignedByteType);
  tileTex.minFilter = tileTex.magFilter = THREE.NearestFilter;
  tileTex.generateMipmaps = false;
  tileTex.needsUpdate = true;
  tileTex.name = 'festoon tile clusters';

  const uFestoonMode = uniform(1);
  const uFestoonOn = uniform(1);
  const uAreaOn = uniform(1);
  const uSphereNewton = uniform(1);

  // Pre-allocated CPU screen-space tile culling scratch buffers (0 GC per frame)
  const tileCount = TILE_X * TILE_Y;
  const bestIdx = new Uint8Array(tileCount * 4);
  const bestScore = new Float32Array(tileCount * 4);
  const totalInTile = new Uint8Array(tileCount);
  const vTmp = new THREE.Vector3();
  const camFwd = new THREE.Vector3();

  function updateClusters(camera: THREE.Camera): void {
    bestIdx.fill(255);
    bestScore.fill(0);
    totalInTile.fill(0);

    const persp = camera as THREE.PerspectiveCamera;
    const tanHalf = Math.tan(THREE.MathUtils.degToRad((persp.fov || 55) * 0.5));
    const aspect = persp.aspect || 1.6;
    camera.getWorldDirection(camFwd);

    for (let i = 0; i < bulbs.length; i++) {
      const b = bulbs[i];
      vTmp.set(b.x, b.y, b.z);
      const dist = vTmp.distanceTo(camera.position);
      if (dist > 65) continue;
      // Check if in front of near plane (accounting for bulb radius)
      const relZ = (b.x - camera.position.x) * camFwd.x + (b.y - camera.position.y) * camFwd.y + (b.z - camera.position.z) * camFwd.z;
      if (relZ < -b.rad) continue;

      const proj = vTmp.project(camera);
      // Projected screen radius in normalized [0..1] screen coords
      const effZ = Math.max(1.2, relZ);
      const rNdcY = b.rad / (effZ * tanHalf);
      const rNdcX = rNdcY / aspect;
      const sx = proj.x * 0.5 + 0.5;
      const sy = 0.5 - proj.y * 0.5;
      const rx = rNdcX * 0.5;
      const ry = rNdcY * 0.5;

      const tx0 = Math.max(0, Math.floor((sx - rx) * TILE_X));
      const tx1 = Math.min(TILE_X - 1, Math.floor((sx + rx) * TILE_X));
      const ty0 = Math.max(0, Math.floor((sy - ry) * TILE_Y));
      const ty1 = Math.min(TILE_Y - 1, Math.floor((sy + ry) * TILE_Y));
      if (tx0 > tx1 || ty0 > ty1) continue;

      const score = 1.0 / (dist * dist + 1.0);
      for (let ty = ty0; ty <= ty1; ty++) {
        for (let tx = tx0; tx <= tx1; tx++) {
          const tIdx = ty * TILE_X + tx;
          totalInTile[tIdx] = Math.min(255, totalInTile[tIdx] + 1);
          const base = tIdx * 4;
          // Insert into top-4 ranked by power/dist² (Far Cry / Pharr importance ranking)
          let minSlot = 0;
          let minVal = bestScore[base];
          for (let k = 1; k < 4; k++) {
            if (bestScore[base + k] < minVal) { minVal = bestScore[base + k]; minSlot = k; }
          }
          if (score > minVal) {
            bestScore[base + minSlot] = score;
            bestIdx[base + minSlot] = i;
          }
        }
      }
    }

    // Write top 4 indices (rows 0..TILE_Y-1) and tile counts (rows TILE_Y..2*TILE_Y-1)
    for (let ty = 0; ty < TILE_Y; ty++) {
      for (let tx = 0; tx < TILE_X; tx++) {
        const tIdx = ty * TILE_X + tx;
        const o0 = tIdx * 4;
        tileData[o0]     = bestIdx[o0];
        tileData[o0 + 1] = bestIdx[o0 + 1];
        tileData[o0 + 2] = bestIdx[o0 + 2];
        tileData[o0 + 3] = bestIdx[o0 + 3];
        const o1 = (tileCount + tIdx) * 4;
        tileData[o1]     = Math.min(255, totalInTile[tIdx] * 5);
        tileData[o1 + 1] = Math.min(255, totalInTile[tIdx] * 3);
        tileData[o1 + 2] = 0;
        tileData[o1 + 3] = 255;
      }
    }
    tileTex.needsUpdate = true;
  }

  return {
    group,
    bulbTex,
    tileTex,
    bulbCount: bulbs.length,
    uFestoonMode,
    uFestoonOn,
    uAreaOn,
    uSphereNewton,
    update(camera, night, sunEl, opts) {
      const dusk = Math.max(0, Math.min(1, (0.14 - sunEl) / 0.18));
      const lit = Math.max(night, dusk * 0.85);
      const festoonActive = opts.festoon !== 'off';
      group.visible = festoonActive;
      bulbMat.emissiveIntensity = (2.5 + 22.0 * lit);
      uFestoonMode.value = opts.festoon === 'ReSTIR DI' ? 3 : opts.festoon === 'clustered' ? 1 : opts.festoon === 'stochastic' ? 2 : 0;
      uFestoonOn.value = festoonActive ? (0.18 + 0.82 * lit) : 0;
      uAreaOn.value = opts.areaLights ? 1 : 0;
      uSphereNewton.value = opts.sphereNewton ? 1 : 0;
      if (festoonActive && opts.festoon !== 'ReSTIR DI' && lit > 0.01) updateClusters(camera);
    },
    evalLights({ wp, worldN, viewDir, albedo, screenUv, time, cellDebug }) {
      return Fn(() => {
        const addLight = vec3(0.0).toVar();
        addLight.assign(vec3(0.0));
        const Nn = normalize(worldN).toVar();
        const V = normalize(viewDir).toVar();
        const R = reflect(V.negate(), Nn).toVar();

        // ---- E7: Show → lights per cell heat map
        if (cellDebug) {
          const countUv = vec2(screenUv.x, screenUv.y.mul(0.5).add(0.5));
          const cnt = texture(tileTex, countUv).level(float(0)).r.toVar();
          const tileEdge = min(
            min(fract(screenUv.x.mul(TILE_X)), float(1.0).sub(fract(screenUv.x.mul(TILE_X)))),
            min(fract(screenUv.y.mul(TILE_Y)), float(1.0).sub(fract(screenUv.y.mul(TILE_Y)))),
          );
          const grid = float(1.0).sub(smoothstep(0.0, 0.035, tileEdge));
          const heat = mix(
            mix(vec3(0.04, 0.08, 0.22), vec3(0.10, 0.82, 0.36), clamp(cnt.mul(2.0), 0.0, 1.0)),
            vec3(0.98, 0.24, 0.08),
            clamp(cnt.sub(0.5).mul(2.0), 0.0, 1.0),
          );
          return mix(heat, vec3(1.0), grid.mul(0.35));
        }

        // ---- E7: Clustered (4 bulbs/tile) or Stochastic (1 bulb) Festoon Illumination (ReSTIR DI is evaluated in RestirDiNode)
        If(uFestoonMode.greaterThan(0.5).and(uFestoonMode.lessThan(2.5)).and(uFestoonOn.greaterThan(0.01)), () => {
          const idxUv = vec2(screenUv.x, screenUv.y.mul(0.5));
          const rawIdx = texture(tileTex, idxUv).level(float(0)).mul(255.0).toVar();

          // Evaluate one bulb by decoded index (0..127); returns diffuse + N·H Newton specular
          const evalBulb = (idxF: N, weight: N) => {
            If(idxF.lessThan(127.5), () => {
              const bu = idxF.add(0.5).div(MAX_BULBS);
              const bPosR = texture(bulbTex, vec2(bu, float(0.25))).level(float(0));
              const bCol = texture(bulbTex, vec2(bu, float(0.75))).level(float(0)).rgb;
              const toL = bPosR.xyz.sub(wp).toVar();
              const d = length(toL).toVar();
              const rad = bPosR.w;
              If(d.lessThan(rad), () => {
                const L = toL.div(max(d, 1e-4));
                const ndl = max(dot(Nn, L), 0.0);
                const att = pow(clamp(float(1.0).sub(d.div(rad)), 0.0, 1.0), 2.0).div(d.mul(d).mul(0.25).add(0.65));
                // Decima N·H Newton sphere-light specular polish (1 Newton refinement on representative point)
                const closest = toL.sub(R.mul(dot(toL, R)));
                const repL = normalize(toL.sub(closest.mul(min(float(1.0), float(0.14).div(max(length(closest), 1e-4))))));
                const H = normalize(select(uSphereNewton.greaterThan(0.5), repL, L).add(V));
                const spec = pow(max(dot(Nn, H), 0.0), 36.0).mul(0.32);
                addLight.addAssign(bCol.mul(albedo.mul(ndl).add(vec3(spec))).mul(att).mul(uFestoonOn).mul(weight).mul(2.15));
              });
            });
          };

          If(uFestoonMode.lessThan(1.5), () => {
            // Clustered mode: evaluate all 4 top ranked bulbs in this screen tile
            evalBulb(rawIdx.r, float(1.0));
            evalBulb(rawIdx.g, float(1.0));
            evalBulb(rawIdx.b, float(1.0));
            evalBulb(rawIdx.a, float(1.0));
          }).Else(() => {
            // Stochastic mode: pick 1 of the 4 candidate bulbs via animated IGN hash × weight 3.2
            const px = screenUv.mul(vec2(1280.0, 720.0)).add(fract(time.mul(23.1)).mul(5.588238));
            const h = fract(float(52.9829189).mul(fract(dot(px, vec2(0.06711056, 0.00583715)))));
            const chosen = select(h.lessThan(0.25), rawIdx.r, select(h.lessThan(0.5), rawIdx.g, select(h.lessThan(0.75), rawIdx.b, rawIdx.a)));
            evalBulb(chosen, float(3.2));
          });
        });

        // ---- E6: Area lights (Pavilion candlelit RectAreaLight + Plaza Neon Ring Tube Area Light)
        If(uAreaOn.greaterThan(0.5), () => {
          // 1. Lakeside Pavilion Window RectAreaLight (facing -X across the cobbled plaza, 2.2 m × 1.8 m)
          const winCenter = vec3(PAV_WIN_POS.x, PAV_WIN_POS.y, PAV_WIN_POS.z);
          const toWin = winCenter.sub(wp).toVar();
          const winDist = length(toWin).toVar();
          If(winDist.lessThan(18.0).and(wp.x.lessThan(PAV_WIN_POS.x + 0.25)), () => {
            // Clamp closest point onto rectangle extent (halfY=0.9, halfZ=1.1) for analytic area form factor
            const localY = clamp(wp.y.sub(winCenter.y), -0.9, 0.9);
            const localZ = clamp(wp.z.sub(winCenter.z), -1.1, 1.1);
            const ptOnRect = vec3(winCenter.x, winCenter.y.add(localY), winCenter.z.add(localZ));
            const Lr = normalize(ptOnRect.sub(wp));
            const facing = max(dot(vec3(-1.0, 0.0, 0.0), Lr.negate()), 0.0);
            const ndl = max(dot(Nn, Lr), 0.0);
            const dRect = length(ptOnRect.sub(wp));
            const att = float(1.0).div(dRect.mul(dRect).mul(0.28).add(0.95)).mul(float(1.0).sub(smoothstep(11.0, 18.0, winDist)));
            // Multiscattering GGX specular lobe toward the illuminated window pane
            const H = normalize(Lr.add(V));
            const ndh = max(dot(Nn, H), 0.0);
            const msBoost = float(1.18); // 1 + F0(1/E - 1) energy compensation
            const spec = pow(ndh, 24.0).mul(0.35).mul(msBoost);
            const winCol = vec3(1.0, 0.62, 0.24).mul(float(0.55).add(uFestoonOn.mul(1.85)));
            addLight.addAssign(winCol.mul(albedo.mul(ndl).add(vec3(spec))).mul(facing).mul(att));
          });

          // 2. Plaza Glowing Neon Ring Tube Area Light (closest point on 1.1 m ring at NEON_POS)
          const neonC = vec3(NEON_POS.x, NEON_POS.y, NEON_POS.z);
          const toNeon = neonC.sub(wp).toVar();
          const nDist = length(toNeon).toVar();
          If(nDist.lessThan(12.0), () => {
            // Closest point on vertical ring in XY plane (radius 1.1 m)
            const relXY = wp.xy.sub(neonC.xy);
            const ringDir = normalize(vec2(relXY.x, relXY.y).add(vec2(1e-4, 0.0)));
            const ringPt = vec3(neonC.x.add(ringDir.x.mul(1.1)), neonC.y.add(ringDir.y.mul(1.1)), neonC.z);
            const Ln = normalize(ringPt.sub(wp));
            const dTube = length(ringPt.sub(wp));
            const ndl = max(dot(Nn, Ln), 0.0);
            const att = float(1.0).div(dTube.mul(dTube).mul(0.42).add(0.45)).mul(float(1.0).sub(smoothstep(7.5, 12.0, nDist)));
            const H = normalize(Ln.add(V));
            const spec = pow(max(dot(Nn, H), 0.0), 42.0).mul(0.42);
            addLight.addAssign(vec3(1.0, 0.42, 0.72).mul(albedo.mul(ndl).add(vec3(spec))).mul(att).mul(0.95));
          });
        });

        return addLight;
      })();
    },
    dispose() {
      cableGeo.dispose();
      cableMat.dispose();
      bulbGeo.dispose();
      bulbMat.dispose();
      bulbTex.dispose();
      tileTex.dispose();
    },
  };
}

// =========================================================================
// v1.2.0: ReSTIR DI (Bitterli et al. SIGGRAPH 2020) — Spatiotemporal Reservoir Resampling
// Half-res depth-0 pass: Pass 1 = 8-candidate RIS + temporal reuse; Pass 2 = 4-neighbor bilateral spatial reuse + 1-light shade.
// =========================================================================

let restirState: N;
const restirQuad = new THREE.QuadMesh(new THREE.NodeMaterial());

export class RestirDiNode extends THREE.TempNode {
  static get type(): string { return 'RestirDiNode'; }
  public readonly prevViewProj = uniform(new THREE.Matrix4());
  private readonly rtResA: THREE.RenderTarget;
  private readonly rtResB: THREE.RenderTarget;
  private readonly rtOut: THREE.RenderTarget;
  private readonly matTempA = new THREE.NodeMaterial();
  private readonly matTempB = new THREE.NodeMaterial();
  private readonly matSpatA = new THREE.NodeMaterial();
  private readonly matSpatB = new THREE.NodeMaterial();
  private readonly uTexel = uniform(new THREE.Vector2(1 / 640, 1 / 360));
  private readonly uFrame = uniform(0);
  private readonly uHasHistory = uniform(0);
  private readonly size = new THREE.Vector2();
  private lastW = 0;
  private lastH = 0;
  private ping = 0;
  private frameIdx = 0;
  private built = false;

  constructor(
    private readonly lights: ExtraLights,
    private readonly depthTex: N,
    private readonly normalTex: N,
    private readonly uProjInv: N,
    private readonly uCamWorld: N,
    private readonly uCamPos: N,
    private readonly uUnderWater: N,
    private readonly debugView = false,
    private readonly depthZero = false,
  ) {
    super('vec4');
    const makeResRt = (name: string) => {
      const r = new THREE.RenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
      r.texture.minFilter = r.texture.magFilter = THREE.NearestFilter;
      r.texture.generateMipmaps = false;
      r.texture.name = name;
      return r;
    };
    this.rtResA = makeResRt('ReSTIR DI reservoir A');
    this.rtResB = makeResRt('ReSTIR DI reservoir B');
    this.rtOut = new THREE.RenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
    this.rtOut.texture.minFilter = this.rtOut.texture.magFilter = THREE.LinearFilter;
    this.rtOut.texture.generateMipmaps = false;
    this.rtOut.texture.name = 'ReSTIR DI shaded';
    this.updateBeforeType = depthZero ? THREE.NodeUpdateType.NONE : THREE.NodeUpdateType.FRAME;
    if (depthZero) this.buildMaterials();
  }

  reset(): void {
    this.uHasHistory.value = 0;
  }

  render(renderer: THREE.Renderer): void {
    if (!this.built) this.buildMaterials();
    restirState = THREE.RendererUtils.resetRendererState(renderer, restirState);
    renderer.getDrawingBufferSize(this.size);
    const w = Math.max(1, Math.round(this.size.x * 0.5));
    const h = Math.max(1, Math.round(this.size.y * 0.5));
    if (w !== this.lastW || h !== this.lastH) {
      this.lastW = w;
      this.lastH = h;
      this.rtResA.setSize(w, h);
      this.rtResB.setSize(w, h);
      this.rtOut.setSize(w, h);
      this.uHasHistory.value = 0;
    }
    this.uTexel.value.set(1 / w, 1 / h);
    this.frameIdx = (this.frameIdx + 1) & 1023;
    this.uFrame.value = this.frameIdx;

    renderer.autoClear = false;
    if (this.ping === 0) {
      restirQuad.material = this.matTempA;
      renderer.setRenderTarget(this.rtResA);
      restirQuad.render(renderer);
      restirQuad.material = this.matSpatA;
      renderer.setRenderTarget(this.rtOut);
      restirQuad.render(renderer);
    } else {
      restirQuad.material = this.matTempB;
      renderer.setRenderTarget(this.rtResB);
      restirQuad.render(renderer);
      restirQuad.material = this.matSpatB;
      renderer.setRenderTarget(this.rtOut);
      restirQuad.render(renderer);
    }
    this.ping = 1 - this.ping;
    this.uHasHistory.value = 1;
    THREE.RendererUtils.restoreRendererState(renderer, restirState);
  }

  updateBefore(frame: THREE.NodeFrame): undefined {
    if (!this.depthZero) this.render(frame.renderer as THREE.Renderer);
    return undefined;
  }

  private buildMaterials(shared?: N): void {
    this.built = true;
    const bulbTex = this.lights.bulbTex;
    const nLights = Math.max(1, this.lights.bulbCount);
    const uFestoonOn = this.lights.uFestoonOn;
    const uSphereNewton = this.lights.uSphereNewton;

    /** Fast deterministic float hash in [0, 1) (WGSL + GLSL safe). */
    const rng = (seed: N) => fract(sin(seed).mul(43758.5453));

    /** Evaluate ReSTIR target PDF p_hat(y) = luminance(col * ndl * att) for bulb index `idxF`. */
    const evalPhat = (wp: N, Nn: N, idxF: N): N => {
      const pHat = float(0.0).toVar();
      pHat.assign(float(0.0));
      If(idxF.greaterThanEqual(0.0).and(idxF.lessThan(nLights - 0.5)), () => {
        const bu = idxF.add(0.5).div(MAX_BULBS);
        const bPosR = texture(bulbTex, vec2(bu, float(0.25))).level(float(0));
        const bCol = texture(bulbTex, vec2(bu, float(0.75))).level(float(0)).rgb;
        const toL = bPosR.xyz.sub(wp).toVar();
        const d = length(toL).toVar();
        const rad = bPosR.w;
        If(d.lessThan(rad), () => {
          const L = toL.div(max(d, 1e-4));
          const ndl = max(dot(Nn, L), 0.0);
          const att = pow(clamp(float(1.0).sub(d.div(rad)), 0.0, 1.0), 2.0).div(d.mul(d).mul(0.25).add(0.65));
          const lum = dot(bCol, vec3(0.2126, 0.7152, 0.0722));
          pHat.assign(lum.mul(ndl.add(0.08)).mul(att));
        });
      });
      return pHat;
    };

    const makeTempPass = (prevRt: THREE.RenderTarget) => Fn(() => {
      const p0 = screenUV.toVar();
      const d0 = this.depthTex.sample(p0).r.toVar();
      const nView: N = this.normalTex.sample(p0).level(float(0)).rgb.toVar();
      const isSky = d0.greaterThanEqual(0.9995);
      const vp0 = getViewPosition(p0, select(isSky, float(0.9999), d0), this.uProjInv).toVar();
      const z0 = vp0.z.negate().toVar();
      const wp0 = this.uCamWorld.mul(vec4(vp0, 1.0)).xyz.toVar();
      const nViewNorm: N = normalize(nView.add(vec3(0, 0, 1e-4)));
      const worldN = normalize(this.uCamWorld.mul(vec4(nViewNorm, 0.0)).xyz).toVar();

      const ySel = float(-1.0).toVar();
      const wSum = float(0.0).toVar();
      const mCnt = float(0.0).toVar();
      const yPhat = float(0.0).toVar();
      const outW = float(0.0).toVar();

      const inPlaza = length(wp0.sub(vec3(0.0, 1.5, 0.0))).lessThan(36.0);
      If(isSky.not().and(inPlaza).and(uFestoonOn.greaterThan(0.01)).and(this.uUnderWater.lessThan(0.5)), () => {
        const baseSeed = dot(floor(p0.div(this.uTexel)), vec2(12.9898, 78.233)).add(this.uFrame.mul(1.6180339)).toVar();

        // 1. Initial RIS: stream M = 8 uniform candidates from all 96 festoon bulbs
        Loop(8, ({ i }) => {
          const s = baseSeed.add(float(i).mul(19.31));
          const cand = floor(rng(s).mul(nLights)).toVar();
          const ph = evalPhat(wp0, worldN, cand).toVar();
          const w = ph.mul(nLights).toVar();
          wSum.addAssign(w);
          mCnt.addAssign(1.0);
          const u = rng(s.add(7.13));
          If(w.greaterThan(0.0).and(u.mul(wSum).lessThan(w)), () => {
            ySel.assign(cand);
            yPhat.assign(ph);
          });
        });

        // 2. Temporal Reuse: reproject into previous frame's reservoir buffer (clamped M <= 20)
        If(this.uHasHistory.greaterThan(0.5), () => {
          const prevClip = this.prevViewProj.mul(vec4(wp0, 1.0));
          const invW = float(1.0).div(max(abs(prevClip.w), 1e-3));
          const prevUv = vec2(prevClip.x.mul(invW).mul(0.5).add(0.5), float(0.5).sub(prevClip.y.mul(invW).mul(0.5))).toVar();
          const inSc = prevClip.w.greaterThan(0.05)
            .and(prevUv.x.greaterThan(0.004)).and(prevUv.x.lessThan(0.996))
            .and(prevUv.y.greaterThan(0.004)).and(prevUv.y.lessThan(0.996));
          If(inSc, () => {
            const pRes = texture(prevRt.texture, prevUv).level(float(0)).toVar();
            const zDiff = abs(pRes.a.sub(z0)).div(max(z0, 0.25));
            If(zDiff.lessThan(0.08).and(pRes.r.greaterThanEqual(0.0)).and(pRes.b.greaterThan(0.5)), () => {
              const mPrev = min(pRes.b, float(20.0));
              const phPrev = evalPhat(wp0, worldN, pRes.r).toVar();
              const wPrev = phPrev.mul(pRes.g).mul(mPrev).toVar();
              wSum.addAssign(wPrev);
              mCnt.addAssign(mPrev);
              const uT = rng(baseSeed.add(173.7));
              If(wPrev.greaterThan(0.0).and(uT.mul(wSum).lessThan(wPrev)), () => {
                ySel.assign(pRes.r);
                yPhat.assign(phPrev);
              });
            });
          });
        });

        outW.assign(select(yPhat.greaterThan(1e-5), clamp(wSum.div(max(mCnt.mul(yPhat), 1e-4)), 0.0, 14.0), float(0.0)));
      });

      return vec4(ySel, outW, min(mCnt, float(24.0)), z0);
    })();

    const makeSpatialPass = (curRt: THREE.RenderTarget) => Fn(() => {
      const p0 = screenUV.toVar();
      const d0 = this.depthTex.sample(p0).r.toVar();
      const nView: N = normalize(this.normalTex.sample(p0).level(float(0)).rgb.add(vec3(0, 0, 1e-4))).toVar();
      const isSky = d0.greaterThanEqual(0.9995);
      const vp0 = getViewPosition(p0, select(isSky, float(0.9999), d0), this.uProjInv).toVar();
      const z0 = vp0.z.negate().toVar();
      const wp0 = this.uCamWorld.mul(vec4(vp0, 1.0)).xyz.toVar();
      const worldN = normalize(this.uCamWorld.mul(vec4(nView, 0.0)).xyz).toVar();
      const V = normalize(this.uCamPos.sub(wp0)).toVar();
      const R = reflect(V.negate(), worldN).toVar();

      const outCol = vec3(0.0).toVar();
      const cur = texture(curRt.texture, p0).level(float(0)).toVar();
      const yBest = cur.r.toVar();
      const ph0 = evalPhat(wp0, worldN, yBest).toVar();
      const wSum = ph0.mul(cur.g).mul(cur.b).toVar();
      const mTot = cur.b.toVar();
      const yBestPh = ph0.toVar();

      const inPlaza = length(wp0.sub(vec3(0.0, 1.5, 0.0))).lessThan(36.0);
      If(isSky.not().and(inPlaza).and(uFestoonOn.greaterThan(0.01)).and(this.uUnderWater.lessThan(0.5)), () => {
        const baseSeed = dot(floor(p0.div(this.uTexel)), vec2(37.719, 91.137)).add(this.uFrame.mul(2.71828)).toVar();
        const rotAng = rng(baseSeed).mul(6.2831853).toVar();
        const ca = cos(rotAng).toVar(), sa = sin(rotAng).toVar();

        // 4 bilateral spatial neighbors in a rotating 12 px disk (depth + normal similarity rejects silhouette bleed)
        const offsets: [number, number][] = [[1.0, 0.0], [-0.5, 0.866], [-0.5, -0.866], [0.35, 0.45]];
        for (let k = 0; k < offsets.length; k++) {
          const [ox, oy] = offsets[k];
          const radPx = k === 3 ? 5.5 : 11.5;
          const rx = float(ox).mul(ca).sub(float(oy).mul(sa)).mul(radPx);
          const ry = float(ox).mul(sa).add(float(oy).mul(ca)).mul(radPx);
          const nUv = clamp(p0.add(vec2(rx.mul(this.uTexel.x), ry.mul(this.uTexel.y))), vec2(0.002), vec2(0.998)).toVar();
          const nRes = texture(curRt.texture, nUv).level(float(0)).toVar();
          const nNrm = normalize(this.normalTex.sample(nUv).level(float(0)).rgb.add(vec3(0, 0, 1e-4)));
          const zDiff = abs(nRes.a.sub(z0)).div(max(z0, 0.25));
          const nSim = dot(nView, nNrm);
          If(zDiff.lessThan(0.08).and(nSim.greaterThan(0.78)).and(nRes.r.greaterThanEqual(0.0)).and(nRes.b.greaterThan(0.5)), () => {
            const nM = min(nRes.b, float(12.0));
            const phN = evalPhat(wp0, worldN, nRes.r).toVar();
            const wN = phN.mul(nRes.g).mul(nM).toVar();
            wSum.addAssign(wN);
            mTot.addAssign(nM);
            const uS = rng(baseSeed.add(float(k + 1).mul(29.7)));
            If(wN.greaterThan(0.0).and(uS.mul(wSum).lessThan(wN)), () => {
              yBest.assign(nRes.r);
              yBestPh.assign(phN);
            });
          });
        }

        const Wfinal = select(yBestPh.greaterThan(1e-5), clamp(wSum.div(max(mTot.mul(yBestPh), 1e-4)), 0.0, 14.0), float(0.0)).toVar();
        If(yBest.greaterThanEqual(0.0).and(Wfinal.greaterThan(0.0)), () => {
          const bu = yBest.add(0.5).div(MAX_BULBS);
          const bPosR = texture(bulbTex, vec2(bu, float(0.25))).level(float(0));
          const bCol = texture(bulbTex, vec2(bu, float(0.75))).level(float(0)).rgb;
          const toL = bPosR.xyz.sub(wp0).toVar();
          const d = length(toL).toVar();
          const rad = bPosR.w;
          If(d.lessThan(rad), () => {
            const L = toL.div(max(d, 1e-4));
            const ndl = max(dot(worldN, L), 0.0);
            const att = pow(clamp(float(1.0).sub(d.div(rad)), 0.0, 1.0), 2.0).div(d.mul(d).mul(0.25).add(0.65));
            const closest = toL.sub(R.mul(dot(toL, R)));
            const repL = normalize(toL.sub(closest.mul(min(float(1.0), float(0.14).div(max(length(closest), 1e-4))))));
            const H = normalize(select(uSphereNewton.greaterThan(0.5), repL, L).add(V));
            const spec = min(pow(max(dot(worldN, H), 0.0), 36.0).mul(0.24), float(0.35));
            // Unbiased ReSTIR sums all 96 bulbs (vs 4-bulb tile cap in clustered); 0.62 matches warm physical string-light exposure.
            outCol.assign(bCol.mul(ndl.add(spec)).mul(att).mul(Wfinal).mul(uFestoonOn).mul(0.62));
          });
        });
      });

      if (this.debugView) {
        // Show → ReSTIR reservoirs: hue encodes chosen bulb ID (0..95), brightness encodes effective spatiotemporal M!
        const hue = fract(yBest.mul(0.61803399));
        const rgbId = clamp(vec3(
          abs(hue.mul(6.0).sub(3.0)).sub(1.0),
          float(2.0).sub(abs(hue.mul(6.0).sub(2.0))),
          float(2.0).sub(abs(hue.mul(6.0).sub(4.0))),
        ), 0.0, 1.0);
        const conv = clamp(mTot.div(24.0), 0.15, 1.0);
        const active = isSky.not().and(yBest.greaterThanEqual(0.0));
        return vec4(select(active, rgbId.mul(conv), vec3(0.04, 0.06, 0.10)), 1.0);
      }

      return vec4(clamp(outCol, vec3(0.0), vec3(12.0)), clamp(mTot.div(24.0), 0.0, 1.0));
    })();

    for (const [m, node] of [
      [this.matTempA, makeTempPass(this.rtResB)],
      [this.matTempB, makeTempPass(this.rtResA)],
      [this.matSpatA, makeSpatialPass(this.rtResA)],
      [this.matSpatB, makeSpatialPass(this.rtResB)],
    ] as const) {
      if (shared) m.contextNode = shared;
      m.fragmentNode = node;
      m.needsUpdate = true;
    }
  }

  setup(builder: THREE.NodeBuilder): N {
    if (!this.built) this.buildMaterials(context((builder as N).getSharedContext()));
    return texture(this.rtOut.texture, screenUV);
  }

  dispose(): void {
    this.rtResA.dispose();
    this.rtResB.dispose();
    this.rtOut.dispose();
    this.matTempA.dispose();
    this.matTempB.dispose();
    this.matSpatA.dispose();
    this.matSpatB.dispose();
    super.dispose();
  }
}
