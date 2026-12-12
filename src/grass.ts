/**
 * Upgraded meadow grass (Nature plan Batch B2, B3, B5, B6):
 *
 *  - **Curved 3-segment blades with rounded normals** (left/right edges tilted ±32° for natural curved highlights),
 *    with automatic **1-segment far index-buffer swapping** beyond 28 m (5 tris → 1 tri per far blade).
 *  - **Randomised-order strand LOD with width compensation** (Indiana Jones / Frostbite hair): blades are Fisher-Yates
 *    shuffled per 24 m chunk at build time so `mesh.count` subsamples uniformly, while surviving distant blades widen
 *    smoothly by `1 / √keptFraction` (clamped ≤ 2.1×, with min ~1 px screen-width floor) so density never steps or shimmers.
 *  - **Terrain root colour blending + Seasons:** blade roots adopt the exact terrain colour at `(x, z)` and shift
 *    smoothly with the active season (Spring / Summer / Autumn / Winter).
 *  - **Unified wind field (B3):** reads `wind.windAt(root.xz)` so gusts, camera wake, boat wake, meadow vortex and
 *    interactive `G` gust bursts roll seamlessly across the meadow.
 *  - **Marschner-like grass shading (B2):** narrow tilted specular rim + warm golden back-lit transmission lobe.
 */
import * as THREE from 'three/webgpu';
import { skyLit } from './skylight';
import {
  abs, attribute, cameraPosition, clamp, dot, float, Fn, fract, If, length, max, min, mix, normalize, positionGeometry,
  positionWorld, pow, select, sin, smoothstep, sqrt, texture, uniform, uv, vec2, vec3, vec4,
} from 'three/tsl';
import { fx } from './shaderfx';
import { heightAt, LAKE, MUD, PLAZA_HALF, streamInfoAt } from './world';
import { hash2, tileFbm } from './tex';
import type { WindField } from './wind';
import type { Season } from './trees';
import type { PbrLibrary } from './pbr-textures';

const CHUNK = 24;
const PER_CHUNK = 14400;
const REACH = 64;

const NEAR_IDX = [0, 1, 3, 0, 3, 2, 2, 3, 5, 2, 5, 4, 4, 5, 6]; // 3 segments, 5 tris
const FAR_IDX = [0, 1, 6];                                      // 1 segment, 1 tri (same 7-vertex buffer!)

function bladeGeometry(): THREE.BufferGeometry {
  // Tapered curved blade: 3 segments, 7 verts, rounded normals tilted ±32° across width + UVs for vein texture.
  const H = 0.64, W = 0.056;
  const pts: number[] = [], cols: number[] = [], nrm: number[] = [], uvs: number[] = [];
  const rows = [0, 0.34, 0.68, 1];
  rows.forEach((t, i) => {
    const w = W * (1 - t) ** 0.78;
    const bend = t * t * 0.16;
    if (i < 3) {
      pts.push(-w, t * H, bend, w, t * H, bend);
      // Rounded cross-section normals: left edge tilts -X, right edge tilts +X.
      nrm.push(-0.52, 0.76, 0.39, 0.52, 0.76, 0.39);
      uvs.push(0, t, 1, t);
    } else {
      pts.push(0, t * H, bend);
      nrm.push(0, 0.85, 0.52);
      uvs.push(0.5, 1);
    }
  });
  const nv = pts.length / 3;
  // Vertex colour stores vertical root→tip gradient (multiplied by per-instance terrain-matched colour).
  for (let i = 0; i < nv; i++) {
    const t = pts[i * 3 + 1] / H;
    const k = 0.52 + 0.60 * t;
    cols.push(k, k * (0.98 + 0.08 * t), k * (0.88 + 0.12 * t));
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(cols, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  g.setIndex(NEAR_IDX);
  return g;
}

/** Match the terrain vertex colour at (x, z) so grass roots blend invisibly into the hillside (B6). */
function groundTintAt(x: number, z: number, out: THREE.Color): THREE.Color {
  const n = tileFbm(x / 300 + 0.5, z / 300 + 0.5, 4, 3, 30);
  const lush = new THREE.Color(0x4b6a28);
  const dry = new THREE.Color(0x88814a);
  return out.copy(lush).lerp(dry, Math.max(0, n - 0.38) * 1.5);
}

const GRASS_SEASON: Record<Season, number> = {
  Summer: 0xffffff,
  Spring: 0xbef292,
  Autumn: 0xdca958,
  Winter: 0xaab8a8,
};

export interface GrassOptions {
  density: number;
  distanceLod: boolean;
  culling: boolean;
  wind: boolean;
  windStrength: number;
  time: number;
  season: Season;
  sunDir: THREE.Vector3;
  sunColor: THREE.Color;
  night: number;
}

export interface Grass {
  group: THREE.Group;
  material: THREE.MeshLambertNodeMaterial;
  update(camera: THREE.Camera, o: GrassOptions): void;
  /** Temporarily hide far grass chunks (> maxDist from camera) during normals/depth pre-pass; returns restore callback. */
  prePassCull(camPos: THREE.Vector3, maxDist: number): () => void;
  total(): number;
}

export function buildGrass(wind: WindField, pbr: PbrLibrary): Grass {
  const blade = bladeGeometry();
  const nearIndex = new THREE.Uint16BufferAttribute(NEAR_IDX, 1);
  const farIndex = new THREE.Uint16BufferAttribute(FAR_IDX, 1);
  const bladeTexNode = texture(pbr.grassBlade);

  const uWindOn = uniform(1);
  const uDistLodOn = uniform(1);
  const uCullOn = uniform(1);
  const uCullViewProj = uniform(new THREE.Matrix4());
  const uSeasonCol = uniform(new THREE.Color(1, 1, 1));
  const uSunDir = uniform(new THREE.Vector3(0.5, 0.5, 0.5));
  const uSunCol = uniform(new THREE.Color(1, 0.9, 0.8));
  const uNight = uniform(0);

  const material = skyLit(new THREE.MeshLambertNodeMaterial({ vertexColors: true, side: THREE.DoubleSide }));
  material.name = 'grass';
  const root = attribute<'vec3'>('grassRoot', 'vec3');

  // B3 + B5 + B7: GPU per-blade frustum culling + unified wind field + width-compensated strand LOD.
  fx(material).add({
    id: 'grass-wind',
    slots: {
      position: (p) => Fn(() => {
        const outPos = p.toVar();
        // GPU-side per-blade clip-frustum culling: off-screen blades inside partially-visible 24 m chunks collapse
        // to degenerate zero-area triangles immediately, skipping all wind/width ALU & rasterization!
        const clip = uCullViewProj.mul(vec4(root, 1.0)).toVar();
        const pad = float(1.15);
        const inFrust = clip.w.greaterThan(-0.75)
          .and(abs(clip.x).lessThanEqual(clip.w.mul(pad).add(1.2)))
          .and(abs(clip.y).lessThanEqual(clip.w.mul(pad).add(1.4)));
        const keep = uCullOn.lessThan(0.5).or(inFrust);
        If(keep, () => {
          const tt = clamp(positionGeometry.y.div(0.64), 0, 1).toVar();
          const toCam = cameraPosition.sub(root);
          const dist = length(toCam).toVar();

          // Width compensation (Indiana Jones / Frostbite): widen surviving far blades smoothly to preserve coverage.
          const lodFrac = mix(float(1), clamp(float(1).sub(max(float(0), dist.sub(18.0)).div(46.0)), 0.14, 1.0), uDistLodOn);
          const wComp = min(float(2.15), float(1).div(sqrt(lodFrac)));
          const minScreenW = clamp(dist.mul(0.022), 1.0, 2.2);
          const widthBoost = max(wComp, minScreenW).sub(1.0);
          // Push local X outward from blade spine (keeps root anchored, widens blade body smoothly).
          const widen = p.sub(vec3(root.x, p.y, root.z)).mul(vec3(widthBoost.mul(0.45), float(0), widthBoost.mul(0.45)));

          // Unified wind field (global scrolling gusts + camera/boat/vortex/G-gust motors) + fine blade flutter.
          const wv = wind.windAt(root.xz).toVar();
          const flutter = sin(wind.uTime.mul(5.1).add(root.x.mul(2.3)).add(root.z.mul(1.9))).mul(0.05).mul(wind.uStrength);
          const bend = tt.mul(tt).mul(uWindOn);
          const dx = wv.x.mul(0.28).add(flutter).mul(bend);
          const dz = wv.y.mul(0.28).add(flutter.mul(-0.6)).mul(bend);
          const droop = length(vec2(dx, dz)).mul(-0.34);
          outPos.assign(p.add(widen).add(vec3(dx, droop, dz)));
        }).Else(() => {
          outPos.assign(root);
        });
        return outPos;
      })(),
    },
  });

  // B2 + B6: Photographic grass blade fibre detail, seasonal meadow tint, Marschner-like back-lit transmission & specular sheen.
  fx(material).add({
    id: 'grass-lit',
    slots: {
      color: (prev) => Fn(() => {
        const u = uv();
        // Pick a deterministic horizontal slice of the botanical grass texture per blade root so blades vary naturally.
        const sliceX = fract(root.x.mul(0.37).add(root.z.mul(0.71)));
        const bladeSample = bladeTexNode.sample(vec2(sliceX.add(u.x.mul(0.12)), u.y)).rgb;
        // Blend photographic blade vein contrast with terrain-matched root/instance tint (keeping bright natural saturation).
        const detailMul = mix(vec3(0.68), bladeSample.mul(1.72), 0.58);
        return vec4(prev.rgb.mul(detailMul).mul(uSeasonCol), prev.a);
      })(),
      emissive: (prev) => Fn(() => {
        const tt = clamp(positionGeometry.y.div(0.64), 0, 1).toVar();
        const sunUp = smoothstep(-0.04, 0.16, uSunDir.y).mul(float(1).sub(uNight));
        const V = normalize(cameraPosition.sub(positionWorld));
        // Broad warm Marschner TT back-lit transmission when looking toward the sun.
        const trans = pow(max(dot(V, uSunDir.negate()), 0), 3.6).mul(tt).mul(0.55);
        // Narrow tilted cuticle specular sheen along the blade curve.
        const H = normalize(uSunDir.add(V));
        const spec = pow(max(dot(normalize(vec3(0, 0.85, 0.52)), H), 0), 28.0).mul(tt.mul(tt)).mul(0.22);
        const tint = vec3(0.42, 0.52, 0.14).mul(uSeasonCol.rgb);
        return prev.add(uSunCol.rgb.mul(tint.mul(trans).add(vec3(spec))).mul(sunUp));
      })(),
    },
  });

  const group = new THREE.Group();
  const chunks: { mesh: THREE.InstancedMesh; centre: THREE.Vector3; max: number; isFar: boolean }[] = [];
  const m = new THREE.Matrix4(), q = new THREE.Quaternion(), s = new THREE.Vector3(), p = new THREE.Vector3(), up = new THREE.Vector3(0, 1, 0);
  const col = new THREE.Color(), groundCol = new THREE.Color();
  let seed = 1;

  for (let cz = -REACH; cz < REACH; cz += CHUNK) {
    for (let cx = -REACH; cx < REACH; cx += CHUNK) {
      // Collect valid blade spots first so we can Fisher-Yates shuffle them for uniform LOD subsampling (B5).
      const items: { x: number; h: number; z: number; yaw: number; sc: number; scY: number; hueOff: number; lumOff: number }[] = [];
      for (let i = 0; i < PER_CHUNK * 2 && items.length < PER_CHUNK; i++) {
        const x = cx + hash2(seed, i) * CHUNK, z = cz + hash2(i, seed + 3) * CHUNK;
        const r = Math.hypot(x, z);
        if (r > REACH) continue;
        if (Math.abs(x) < PLAZA_HALF + 0.6 && Math.abs(z) < PLAZA_HALF + 0.6) continue;
        if (Math.abs(x - MUD.x) < MUD.half - 0.3 && Math.abs(z - MUD.z) < MUD.half - 0.3) continue;
        // Skip under the B8 hero rock outcrop around (15, 22), the v1.8.0 car exhibition pad, as well as the lake & stream.
        if (Math.hypot(x - 15, z - 22) < 4.8) continue;
        {
          const dxC = x - 16.8, dzC = z + 8.6;
          const ca = Math.cos(-0.58), sa = Math.sin(-0.58);
          const lxC = dxC * ca - dzC * sa, lzC = dxC * sa + dzC * ca;
          if (Math.abs(lxC) < 3.25 && Math.abs(lzC) < 5.0) continue;
        }
        const h = heightAt(x, z);
        if (h < -0.35 || Math.hypot(x - LAKE.x, (z - LAKE.z) * 0.8) < LAKE.r - 2) continue;
        if (x > 10 && x < 66 && z > -2 && z < 50) {
          const st = streamInfoAt(x, z);
          if (st.dist < st.halfW + 0.65) continue;
        }
        if (hash2(Math.floor(x * 0.7), Math.floor(z * 0.7)) < 0.16) continue;
        items.push({
          x, h, z,
          yaw: hash2(i, seed + 9) * Math.PI * 2,
          sc: 0.62 + hash2(i, seed + 7) * 0.88,
          scY: 0.7 + hash2(i, seed + 11) * 0.72,
          hueOff: (hash2(i, seed + 13) - 0.5) * 0.05,
          lumOff: (hash2(i, seed + 15) - 0.5) * 0.18,
        });
      }
      seed++;
      const n = items.length;
      if (n === 0) continue;

      // Fisher-Yates shuffle (deterministic) so any prefix [0..count) is a uniform spatial subsample.
      for (let i = n - 1; i > 0; i--) {
        const j = Math.floor(hash2(seed * 97 + i, i * 13 + 7) * (i + 1));
        const tmp = items[i]; items[i] = items[j]; items[j] = tmp;
      }

      const roots = new Float32Array(n * 3);
      const geo = blade.clone();
      geo.setIndex(nearIndex);
      geo.setAttribute('grassRoot', new THREE.InstancedBufferAttribute(roots, 3));
      const mesh = new THREE.InstancedMesh(geo, material, n);
      for (let i = 0; i < n; i++) {
        const it = items[i];
        q.setFromAxisAngle(up, it.yaw);
        m.compose(p.set(it.x, it.h, it.z), q, s.set(it.sc, it.sc * it.scY, it.sc));
        mesh.setMatrixAt(i, m);
        roots.set([it.x, it.h, it.z], i * 3);
        // Blend blade base colour smoothly with terrain ground colour at (x, z) + subtle per-blade variation.
        groundTintAt(it.x, it.z, groundCol);
        col.setHSL(0.22 + it.hueOff, 0.44, 0.46 + it.lumOff).lerp(groundCol, 0.48);
        mesh.setColorAt(i, col);
      }
      mesh.count = n;
      mesh.receiveShadow = true;
      mesh.computeBoundingSphere();
      if (mesh.boundingSphere) mesh.boundingSphere.radius += 1.0;
      group.add(mesh);
      chunks.push({ mesh, centre: new THREE.Vector3(cx + CHUNK / 2, 0, cz + CHUNK / 2), max: n, isFar: false });
    }
  }

  const savedVis: boolean[] = new Array(chunks.length);
  const restoreVis = () => {
    for (let i = 0; i < chunks.length; i++) chunks[i].mesh.visible = savedVis[i];
  };

  return {
    group,
    material,
    total: () => chunks.reduce((a, c) => a + (c.mesh.visible ? c.mesh.count : 0), 0),
    prePassCull(camPos, maxDist) {
      const r2 = maxDist > 0 ? (maxDist + CHUNK * 0.72) ** 2 : -1;
      for (let i = 0; i < chunks.length; i++) {
        const c = chunks[i];
        savedVis[i] = c.mesh.visible;
        if (c.mesh.visible) {
          const dx = c.centre.x - camPos.x;
          const dz = c.centre.z - camPos.z;
          if (r2 < 0 || dx * dx + dz * dz > r2) c.mesh.visible = false;
        }
      }
      return restoreVis;
    },
    update(camera, o) {
      uWindOn.value = o.wind ? 1 : 0;
      uDistLodOn.value = o.distanceLod ? 1 : 0;
      uCullOn.value = o.culling ? 1 : 0;
      uCullViewProj.value.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      uSeasonCol.value.setHex(GRASS_SEASON[o.season] ?? 0xffffff);
      uSunDir.value.copy(o.sunDir);
      uSunCol.value.copy(o.sunColor);
      uNight.value = o.night;

      const cp = camera.position;
      for (const c of chunks) {
        const d = Math.hypot(c.centre.x - cp.x, c.centre.z - cp.z);
        const lod = o.distanceLod ? Math.max(0.14, 1 - Math.max(0, d - 18) / 46) : 1;
        const n = Math.floor(c.max * o.density * lod);
        c.mesh.count = n;
        c.mesh.visible = n > 0;
        c.mesh.frustumCulled = o.culling;
        // B6: Segment skipping for far grass chunks (> 30 m uses 1-segment / 1-tri index buffer).
        const wantFar = o.distanceLod && d > 30;
        if (wantFar !== c.isFar) {
          c.isFar = wantFar;
          c.mesh.geometry.setIndex(wantFar ? farIndex : nearIndex);
        }
      }
    },
  };
}
