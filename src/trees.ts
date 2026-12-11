/**
 * Mixed forest with two procedural species, seasonal foliage, backlit foliage lighting, hierarchical wind,
 * 8×8 hemi-octahedral impostors, 32 m spatial-cell culling & smooth dithered projected-area LOD transitions
 * (Nature plan Batch B1, B2, B3, B4, B5).
 */
import * as THREE from 'three/webgpu';
import {
  abs, attribute, cameraPosition, cameraViewMatrix, clamp, cross, Discard, dot, float, Fn, length, log2, max, mix,
  normalWorldGeometry, normalize, positionWorld, pow, screenCoordinate, select, sin, smoothstep, texture, uniform, uv, vec2, vec3, vec4,
} from 'three/tsl';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { heightAt, LAKE, NO_DEPTH, PLAZA_HALF, streamInfoAt } from './world';
import { hash2 } from './tex';
import { TOPDOWN } from './topdown';
import { fx } from './shaderfx';
import { bayer4, buildOctImpostor, type OctImpostor } from './impostor';
import type { WindField } from './wind';
import type { PbrLibrary } from './pbr-textures';

/** TSL node graphs here mix many node types; typed loosely, checked by building them (both backends). */
type N = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export type Season = 'Summer' | 'Autumn' | 'Winter' | 'Spring';

/** Paint colour + aFoliage(leafMask, trunkBend, branchBend, crownAO) onto any part geometry before merging. */
function tagPart(
  raw: THREE.BufferGeometry,
  col: THREE.Color,
  vary: number,
  leafMask: number,
  maxH: number,
  crownCenterY: number,
  crownRad: number,
  keepUv = false,
): THREE.BufferGeometry {
  const g = raw.index ? raw.toNonIndexed() : raw.clone();
  const pos = g.attributes.position as THREE.BufferAttribute;
  const n = pos.count;
  const cArr = new Float32Array(n * 3);
  const fArr = new Float32Array(n * 4);
  if (!keepUv || !g.attributes.uv) {
    const uArr = new Float32Array(n * 2);
    for (let i = 0; i < n; i++) { uArr[i * 2] = 0.5; uArr[i * 2 + 1] = 0.5; }
    g.setAttribute('uv', new THREE.Float32BufferAttribute(uArr, 2));
  }
  if (!g.attributes.normal) g.computeVertexNormals();
  const nrm = g.attributes.normal as THREE.BufferAttribute;

  for (let i = 0; i < n; i++) {
    const px = pos.getX(i), py = pos.getY(i), pz = pos.getZ(i);
    const k = 1 + (hash2(i, Math.round(py * 11 + px * 7)) - 0.5) * vary;
    cArr[i * 3] = Math.min(1, col.r * k);
    cArr[i * 3 + 1] = Math.min(1, col.g * k);
    cArr[i * 3 + 2] = Math.min(1, col.b * k);

    const hFrac = Math.max(0, Math.min(1, py / maxH));
    const rHoriz = Math.hypot(px, pz);
    // Baked crown-depth AO: outer foliage gets 1.0, inner crown near trunk gets 0.42.
    const distFromCrownCenter = Math.hypot(px, py - crownCenterY, pz);
    const crownAO = leafMask > 0.5
      ? Math.max(0.42, Math.min(1.0, 0.35 + (distFromCrownCenter / Math.max(0.5, crownRad)) * 0.72))
      : Math.max(0.55, Math.min(1.0, 0.55 + hFrac * 0.45));
    // Bend crown normals softly outward along crown sphere (B2 foliage lighting) so canopies light smoothly.
    if (leafMask > 0.5) {
      const bx = px, by = (py - crownCenterY) * 0.65 + 0.55 * crownRad, bz = pz;
      const bl = Math.max(1e-4, Math.hypot(bx, by, bz));
      const nx = nrm.getX(i) * 0.35 + (bx / bl) * 0.65;
      const ny = nrm.getY(i) * 0.35 + (by / bl) * 0.65;
      const nz = nrm.getZ(i) * 0.35 + (bz / bl) * 0.65;
      const nl = Math.max(1e-4, Math.hypot(nx, ny, nz));
      nrm.setXYZ(i, nx / nl, ny / nl, nz / nl);
    }
    fArr[i * 4] = leafMask;
    fArr[i * 4 + 1] = hFrac;
    fArr[i * 4 + 2] = Math.min(1, rHoriz / Math.max(0.5, crownRad)) * hFrac;
    fArr[i * 4 + 3] = crownAO;
  }
  g.setAttribute('color', new THREE.Float32BufferAttribute(cArr, 3));
  g.setAttribute('aFoliage', new THREE.Float32BufferAttribute(fArr, 4));
  return g;
}

/** Scale existing geometry UVs cleanly before merging. */
function scaleUv(g: THREE.BufferGeometry, sx: number, sy: number): void {
  const u = g.attributes.uv as THREE.BufferAttribute | undefined;
  if (!u) return;
  for (let i = 0; i < u.count; i++) u.setXY(i, u.getX(i) * sx, u.getY(i) * sy);
}

/** Species 0: Alpine conifer with tapered grooved bark trunk & tiered organic drooping needle whorls. */
function buildConifer(detail: 0 | 1): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  // Neutral-warm multipliers tuned so Nano Banana bark & spruce bough textures match deep alpine pine tones 1:1 with impostors.
  const bark = new THREE.Color(0xc2b2a2);
  const needles = [new THREE.Color(0x6c8a66), new THREE.Color(0x769670), new THREE.Color(0x82a47a), new THREE.Color(0x8eb286), new THREE.Color(0x98bc90)];

  const trunk = new THREE.CylinderGeometry(0.08, 0.26, 6.2, detail === 0 ? 8 : 5, 1, true);
  trunk.translate(0, 3.1, 0);
  scaleUv(trunk, 2.0, 4.5);
  parts.push(tagPart(trunk, bark, 0.16, 0, 10.5, 5.5, 2.5, true));
  trunk.dispose();

  const tiers = detail === 0 ? 5 : 2;
  const segs = detail === 0 ? 11 : 6;
  for (let i = 0; i < tiers; i++) {
    const t = i / tiers;
    const r = 2.45 * (1 - t * 0.72);
    const h = (detail === 0 ? 2.55 : 4.5) * (1 - t * 0.22);
    const yBase = 1.65 + i * (detail === 0 ? 1.55 : 3.0);
    const cone = new THREE.ConeGeometry(r, h, segs, detail === 0 ? 2 : 1, true);
    // Scallop the skirt rim slightly into organic drooping bough lobes so conifers don't look like plastic cones.
    const cp = cone.attributes.position as THREE.BufferAttribute;
    for (let v = 0; v < cp.count; v++) {
      const vx = cp.getX(v), vy = cp.getY(v), vz = cp.getZ(v);
      const rad = Math.hypot(vx, vz);
      if (rad > 0.15) {
        const ang = Math.atan2(vz, vx);
        const lobe = 1 + 0.14 * Math.sin(ang * (detail === 0 ? 5 : 3) + i * 2.1);
        const droop = -0.18 * (rad / r) * (1 - (vy + h * 0.5) / h);
        cp.setXYZ(v, vx * lobe, vy + droop, vz * lobe);
      }
    }
    cone.translate(0, yBase + h * 0.5, 0);
    cone.computeVertexNormals();
    scaleUv(cone, Math.max(2.2, r * 2.15), Math.max(1.4, h * 1.05));
    parts.push(tagPart(cone, needles[Math.min(needles.length - 1, detail === 0 ? i : i * 2 + 1)], 0.20, 1, 10.5, 5.5, 2.5, true));
    cone.dispose();
  }
  const merged = mergeGeometries(parts)!;
  for (const p of parts) p.dispose();
  return merged;
}

/** Species 1: Broadleaf birch/maple with recursive L-system branching trunk & alpha-tested leaf cluster cards. */
function buildBroadleaf(detail: 0 | 1): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const barkCol = new THREE.Color(0xd2c2b2);
  const leafCols = [new THREE.Color(0xd8e8c8), new THREE.Color(0xe6f2d4), new THREE.Color(0xcce2bc), new THREE.Color(0xd2e4c2)];

  // Helper to add a tapered branch cylinder from `a` to `b`.
  const addBranch = (a: THREE.Vector3, b: THREE.Vector3, r0: number, r1: number, segs: number) => {
    const dir = new THREE.Vector3().subVectors(b, a);
    const len = dir.length();
    const cyl = new THREE.CylinderGeometry(r1, r0, len, segs, 1, false);
    cyl.translate(0, len * 0.5, 0);
    scaleUv(cyl, Math.max(1, r0 * 7), Math.max(1, len * 0.9));
    const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.clone().normalize());
    cyl.applyQuaternion(q);
    cyl.translate(a.x, a.y, a.z);
    parts.push(tagPart(cyl, barkCol, 0.14, 0, 9.2, 5.8, 3.2, true));
    cyl.dispose();
  };

  // Main trunk + gentle fork
  const p0 = new THREE.Vector3(0, 0, 0);
  const p1 = new THREE.Vector3(0.08, 2.5, -0.05);
  const p2 = new THREE.Vector3(-0.05, 4.6, 0.08);
  addBranch(p0, p1, 0.28, 0.20, detail === 0 ? 7 : 5);
  addBranch(p1, p2, 0.20, 0.13, detail === 0 ? 6 : 4);

  // L-system primary limbs & secondary twigs collecting foliage tip anchor points.
  const leafAnchors: THREE.Vector3[] = [new THREE.Vector3(0, 7.6, 0), new THREE.Vector3(0.4, 7.1, -0.3)];
  const primaryCount = detail === 0 ? 5 : 4;
  for (let i = 0; i < primaryCount; i++) {
    const ang = (i / primaryCount) * Math.PI * 2 + 0.35;
    const startY = 2.7 + (i % 3) * 0.72;
    const origin = new THREE.Vector3(0, startY, 0);
    const reach = 1.9 + hash2(i, 5) * 0.9;
    const tip = new THREE.Vector3(Math.cos(ang) * reach, startY + 2.0 + hash2(i, 9) * 1.1, Math.sin(ang) * reach);
    addBranch(origin, tip, 0.13, 0.06, detail === 0 ? 5 : 4);
    leafAnchors.push(tip.clone());
    leafAnchors.push(origin.clone().lerp(tip, 0.65).add(new THREE.Vector3(0, 0.55, 0)));

    if (detail === 0) {
      for (const side of [-1, 1]) {
        const subAng = ang + side * 0.58;
        const mid = origin.clone().lerp(tip, 0.55);
        const subTip = mid.clone().add(new THREE.Vector3(Math.cos(subAng) * 1.15, 1.05 + hash2(i * 3 + side, 13) * 0.5, Math.sin(subAng) * 1.15));
        addBranch(mid, subTip, 0.065, 0.03, 4);
        leafAnchors.push(subTip);
      }
    }
  }

  // Add crossed alpha-tested leaf cluster cards at each branch tip.
  const cardSize = detail === 0 ? 2.35 : 3.25;
  const cardsPerAnchor = detail === 0 ? 2 : 1;
  leafAnchors.forEach((pt, idx) => {
    for (let c = 0; c < cardsPerAnchor; c++) {
      const plane = new THREE.PlaneGeometry(cardSize, cardSize);
      const yaw = hash2(idx * 5 + c, 21) * Math.PI + c * (Math.PI * 0.5);
      const tilt = (hash2(idx * 5 + c, 23) - 0.5) * 0.95;
      plane.rotateX(tilt);
      plane.rotateY(yaw);
      plane.translate(
        pt.x + (hash2(idx, c + 31) - 0.5) * 0.55,
        pt.y + (hash2(idx, c + 37) - 0.5) * 0.45,
        pt.z + (hash2(idx, c + 41) - 0.5) * 0.55,
      );
      parts.push(tagPart(plane, leafCols[(idx + c) % leafCols.length], 0.18, 1, 9.2, 5.8, 3.2, true));
      plane.dispose();
    }
  });

  const merged = mergeGeometries(parts)!;
  for (const p of parts) p.dispose();
  return merged;
}

export interface ForestOptions {
  instancing: boolean;
  lod: boolean;
  smoothLod: boolean;
  impostors: boolean;
  lodColours: boolean;
  culling: boolean;
  windAnim: boolean;
  season: Season;
  sunDir: THREE.Vector3;
  sunColor: THREE.Color;
  night: number;
  deviceFactor: number;
}

export interface Forest {
  group: THREE.Group;
  materials: THREE.MeshStandardNodeMaterial[];
  /** Impostor + leaf textures so mipmap/aniso settings apply to them. */
  textures: THREE.Texture[];
  update(camera: THREE.Camera, opts: ForestOptions): void;
  dispose(): void;
}

interface TreeSpot {
  x: number; y: number; z: number;
  rotY: number;
  scaleXZ: number;
  scaleY: number;
  radius: number;
  seed: number;
  species: 0 | 1; // 0 = conifer, 1 = broadleaf
  matrix: THREE.Matrix4;
  /** Hysteresis state: last discrete LOD chosen (0, 1, or 2). */
  lastLod: number;
}

interface SpatialCell {
  sphere: THREE.Sphere;
  indices: number[];
}

const SEASON_CFG: Record<Season, { conifer: number; broadleaf: number; leafPresence: number }> = {
  Summer: { conifer: 0xffffff, broadleaf: 0xffffff, leafPresence: 1.0 },
  Spring: { conifer: 0xb6e0a0, broadleaf: 0xc8f088, leafPresence: 0.92 },
  Autumn: { conifer: 0xddd4b8, broadleaf: 0xf29638, leafPresence: 0.85 },
  Winter: { conifer: 0xb0c8d4, broadleaf: 0xc2b298, leafPresence: 0.0 },
};

export function buildForest(renderer: THREE.WebGPURenderer, wind: WindField, pbr: PbrLibrary): Forest {
  const leafTex = pbr.broadleafCard;
  const leafTexNode = texture(leafTex);
  const barkAlbNode = texture(pbr.bark.albedo);
  const barkNrmNode = texture(pbr.bark.normal);
  const coniferAlbNode = texture(pbr.coniferBough.albedo);
  const coniferNrmNode = texture(pbr.coniferBough.normal);

  const conifer0 = buildConifer(0), conifer1 = buildConifer(1);
  const broad0 = buildBroadleaf(0), broad1 = buildBroadleaf(1);

  // Shared per-frame lighting & season uniforms for all forest materials.
  const uSunDir = uniform(new THREE.Vector3(0.5, 0.5, 0.5));
  const uSunCol = uniform(new THREE.Color(1, 0.9, 0.8));
  const uNight = uniform(0);
  const uWindOn = uniform(1);
  const uConiferTint = uniform(new THREE.Color(1, 1, 1));
  const uBroadTint = uniform(new THREE.Color(1, 1, 1));
  const uBroadAutumn = uniform(0); // 1 in Autumn for golden/crimson per-tree variation
  const uLeafPresence = uniform(1);
  const uLodDebug = uniform(0);

  // ---- Build placement spots: conifers on hills/north, broadleaf clusters around lake & stream edges
  const spots: TreeSpot[] = [];
  let k = 0;
  while (spots.length < 3800 && k < 60000) {
    k++;
    const x = (hash2(k, 1) - 0.5) * 520, z = (hash2(k, 2) - 0.5) * 520;
    const r = Math.hypot(x, z);
    if (r > 250 || Math.max(Math.abs(x), Math.abs(z)) < PLAZA_HALF + 14) continue;
    const lakeDist = Math.hypot(x - LAKE.x, (z - LAKE.z) * 0.8);
    if (lakeDist < LAKE.r + 9) continue;
    if (x > 8 && x < 68 && z > -4 && z < 52 && streamInfoAt(x, z).dist < 4.5) continue;
    if (Math.abs(r - 205) < 10) continue;
    const h = heightAt(x, z);
    if (h < 0.2) continue;
    const dense = z < 0 ? 0.82 : 0.42;
    if (hash2(k, 3) > dense) continue;

    // Broadleaf birch/maples prefer lower elevations near the lake shore, stream & meadow edges (~28% overall).
    const nearWater = lakeDist < LAKE.r + 48 || (x > 12 && x < 72 && z > -6 && z < 44);
    const broadProb = nearWater ? 0.52 : (h < 6 ? 0.24 : 0.08);
    const species: 0 | 1 = hash2(k, 19) < broadProb ? 1 : 0;

    const scaleXZ = 0.72 + hash2(k, 4) * 0.68;
    const scaleY = scaleXZ * (0.85 + hash2(k, 6) * 0.36);
    const rotY = hash2(k, 5) * Math.PI * 2;
    const m = new THREE.Matrix4().compose(
      new THREE.Vector3(x, h - 0.12, z),
      new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), rotY),
      new THREE.Vector3(scaleXZ, scaleY, scaleXZ),
    );
    spots.push({
      x, y: h - 0.12, z, rotY, scaleXZ, scaleY,
      radius: (species === 0 ? 5.2 : 5.0) * Math.max(scaleXZ, scaleY),
      seed: hash2(k, 29),
      species,
      matrix: m,
      lastLod: 2,
    });
  }

  const N = spots.length;
  const maxPerSpecies = [0, 0];
  for (const s of spots) maxPerSpecies[s.species]++;

  // ---- Group trees into 32 m spatial cells for fast per-frame frustum culling (B5)
  const CELL_M = 32;
  const cellMap = new Map<string, number[]>();
  spots.forEach((s, idx) => {
    const key = `${Math.floor(s.x / CELL_M)},${Math.floor(s.z / CELL_M)}`;
    let list = cellMap.get(key);
    if (!list) { list = []; cellMap.set(key, list); }
    list.push(idx);
  });
  const cells: SpatialCell[] = [];
  for (const indices of cellMap.values()) {
    const box = new THREE.Box3();
    for (const i of indices) {
      const s = spots[i];
      // Expand bounds by max wind sway (+1.2 m) so swaying crowns never pop out at frustum edges (B3).
      const pad = s.radius + 1.2;
      box.expandByPoint(new THREE.Vector3(s.x - pad, s.y - 1, s.z - pad));
      box.expandByPoint(new THREE.Vector3(s.x + pad, s.y + 11 * s.scaleY, s.z + pad));
    }
    const sphere = new THREE.Sphere();
    box.getBoundingSphere(sphere);
    cells.push({ sphere, indices });
  }

  // ---- Build 8×8 Hemi-Octahedral Impostors for both species (B4) using photographic bark & foliage maps
  const impostors: [OctImpostor, OctImpostor] = [
    buildOctImpostor({
      name: 'conifer', sourceGeo: conifer0, leafMap: null, barkMap: pbr.bark.albedo, foliageMap: pbr.coniferBough.albedo,
      radius: 5.5, centerY: 5.1, bleedColor: 0x2a4d2c, wind, maxInstances: Math.max(1, maxPerSpecies[0]), deciduous: false,
    }),
    buildOctImpostor({
      name: 'broadleaf', sourceGeo: broad0, leafMap: leafTex, barkMap: pbr.bark.albedo, foliageMap: null,
      radius: 5.2, centerY: 4.9, bleedColor: 0x5c8b3d, wind, maxInstances: Math.max(1, maxPerSpecies[1]), deciduous: true,
    }),
  ];

  // ---- Build lit foliage node materials (B1/B2/B3/B5) via `shaderfx`
  const makeFoliageMat = (
    species: 0 | 1,
    lodIdx: 0 | 1,
    lodColorHex: number,
  ): THREE.MeshStandardNodeMaterial => {
    const isBroad = species === 1;
    const mat = new THREE.MeshStandardNodeMaterial({
      vertexColors: true,
      roughness: 0.88,
      metalness: 0,
      side: THREE.DoubleSide,
    });
    mat.name = `${isBroad ? 'broadleaf' : 'conifer'} LOD${lodIdx}`;

    const aFol = attribute<'vec4'>('aFoliage', 'vec4'); // (leafMask, trunkBend, branchBend, crownAO)
    // Read attached per-instance attribute directly so `.needsUpdate = true` re-uploads every frame on WebGPU.
    const aMeta = attribute<'vec4'>('aTreeMeta', 'vec4'); // (lodFade, rootX, rootZ, seed)
    const lodCol = new THREE.Color(lodColorHex);
    const tintU = isBroad ? uBroadTint : uConiferTint;

    // B3: Hierarchical tree wind (trunk sway + branch sway + leaf tip flutter from shared wind field).
    fx(mat).add({
      id: 'tree-wind',
      slots: {
        position: (p) => Fn(() => {
          const wv = wind.windAt(vec2(aMeta.y, aMeta.z)).toVar();
          const trunk = aFol.y.mul(aFol.y).mul(0.42);
          const branch = aFol.z.mul(sin(wind.uTime.mul(2.1).add(aMeta.w.mul(18.0)).add(p.y.mul(0.8))).mul(0.5).add(0.5)).mul(0.16);
          const flutter = aFol.x.mul(sin(wind.uTime.mul(5.8).add(p.x.mul(3.1)).add(p.z.mul(2.7)).add(aMeta.w.mul(31.0)))).mul(0.055);
          const amp = trunk.add(branch);
          const sway = vec3(wv.x.mul(amp).add(flutter), float(0), wv.y.mul(amp).add(flutter.mul(0.7))).mul(uWindOn);
          return p.add(sway);
        })(),
      },
    });

    // B1/B2/B5: Photorealistic bark/bough/leaf maps, seasonal palette, winter leaf drop, Bayer LOD dither, crown AO & backlit SSS.
    fx(mat).add({
      id: 'foliage-lit',
      slots: {
        color: (prev) => Fn(() => {
          const isLeaf = aFol.x.greaterThan(0.5);
          const camDist = length(cameraPosition.sub(positionWorld));
          const mip = clamp(log2(max(camDist.mul(0.035), 1.0)), 0.0, 2.2);
          const u = uv();
          // Sample textures with explicit distance mip so WGSL control flow stays 100% uniform across Discard.
          const barkRgb = barkAlbNode.sample(u).level(mip).rgb;
          const cardSample = isBroad
            ? leafTexNode.sample(u).level(mip)
            : vec4(coniferAlbNode.sample(u).level(mip).rgb, 1.0);

          // Strictly complementary Bayer 4×4 dither for smooth LOD cross-fade:
          // fade >= 0 (fading in, weight f) drops thr >= f (keeps thr < f); fade < 0 (fading out, -f) drops thr < f (keeps thr >= f).
          const thr = bayer4(screenCoordinate.xy);
          const fade = aMeta.x;
          const fadeAbs = abs(fade);
          const dropLod = select(fade.greaterThanEqual(0), fadeAbs.lessThanEqual(thr), fadeAbs.greaterThan(thr));

          // Winter leaf drop + alpha test on broadleaf leaf cards (wood bark stays intact in Winter!).
          const winterDrop = isBroad
            ? isLeaf.and(uLeafPresence.lessThan(0.05).or(cardSample.a.lessThan(mix(float(0.95), float(0.38), uLeafPresence))))
            : float(0).greaterThan(1);
          Discard(dropLod.or(winterDrop));

          // Seasonal foliage palette: vivid gold/orange/crimson per-tree variety on broadleaf maples in Autumn.
          const autumnCol = mix(vec3(1.18, 0.72, 0.16), vec3(0.96, 0.28, 0.14), aMeta.w);
          const seasonMul = isBroad
            ? mix(tintU.rgb, autumnCol, uBroadAutumn)
            : tintU.rgb.mul(mix(vec3(0.88, 0.94, 0.88), vec3(1.12, 1.08, 0.96), aMeta.w));
          const leafCol = prev.rgb.mul(cardSample.rgb).mul(seasonMul).mul(1.18);
          const woodCol = prev.rgb.mul(barkRgb).mul(1.12);
          const baseRgb = select(isLeaf, leafCol, woodCol);

          // Show → LOD colours (LOD0 green, LOD1 yellow, active dither blend band bright cyan).
          const inBlend = fadeAbs.lessThan(0.99);
          const dbg = select(inBlend, vec3(0.15, 0.92, 0.98), vec3(lodCol.r, lodCol.g, lodCol.b));
          return vec4(mix(baseRgb, dbg, uLodDebug), 1);
        })(),
        normal: () => Fn(() => {
          const isLeaf = aFol.x.greaterThan(0.5);
          const camDist = length(cameraPosition.sub(positionWorld));
          const nFade = float(1.0).sub(smoothstep(24.0, 58.0, camDist));
          const mip = clamp(log2(max(camDist.mul(0.035), 1.0)), 0.0, 2.0);
          const u = uv();
          const bN = barkNrmNode.sample(u).level(mip).xy.mul(2.0).sub(1.0);
          const fN = isBroad ? vec2(0.0) : coniferNrmNode.sample(u).level(mip).xy.mul(2.0).sub(1.0);
          const nXY = select(isLeaf, fN.mul(0.55), bN.mul(0.85)).mul(nFade);
          // Orthonormal cylindrical tangent frame built from normalWorldGeometry (never normalWorld!).
          const Nw = normalWorldGeometry;
          const upRef = select(abs(Nw.y).greaterThan(0.92), vec3(1, 0, 0), vec3(0, 1, 0));
          const T = normalize(cross(upRef, Nw));
          const B = cross(Nw, T);
          const pertW = normalize(Nw.add(T.mul(nXY.x)).add(B.mul(nXY.y)));
          return normalize(cameraViewMatrix.mul(vec4(pertW, 0)).xyz);
        })(),
        ao: (prev) => prev.mul(aFol.w),
        // B2: Energy-conserving thin-slab backlit translucency (sunlit needles & leaves glow toward the dusk sun).
        emissive: (prev) => Fn(() => {
          const sunUp = smoothstep(-0.04, 0.18, uSunDir.y).mul(float(1).sub(uNight));
          const V = normalize(cameraPosition.sub(positionWorld));
          const back = pow(max(dot(V, uSunDir.negate()), 0), 3.2);
          const thickness = aFol.x.mul(float(0.35).add(aFol.w.mul(0.65)));
          const glowCol = isBroad
            ? mix(vec3(0.28, 0.42, 0.10), vec3(0.55, 0.24, 0.06), uBroadAutumn)
            : vec3(0.14, 0.28, 0.08);
          return prev.add(glowCol.mul(uSunCol).mul(back).mul(thickness).mul(sunUp).mul(0.95));
        })(),
      },
    });
    return mat;
  };

  // ---- Build InstancedMeshes for LOD0 & LOD1 per species + Mesh(InstancedBufferGeometry) for Octahedral Impostors
  const group = new THREE.Group();
  group.name = 'forest';

  const makeLodInstanced = (species: 0 | 1, lodIdx: 0 | 1, srcGeo: THREE.BufferGeometry, lodHex: number) => {
    const cap = Math.max(1, maxPerSpecies[species]);
    const geo = srcGeo.clone();
    const metaArr = new Float32Array(cap * 4);
    const metaAttr = new THREE.InstancedBufferAttribute(metaArr, 4);
    metaAttr.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('aTreeMeta', metaAttr);
    const mat = makeFoliageMat(species, lodIdx, lodHex);
    const mesh = new THREE.InstancedMesh(geo, mat, cap);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.count = 0;
    mesh.frustumCulled = false;
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.name = `${species === 0 ? 'conifer' : 'broadleaf'} LOD${lodIdx}`;
    group.add(mesh);
    return { mesh, mat, metaAttr, metaArr };
  };

  const lod0Meshes = [makeLodInstanced(0, 0, conifer0, 0x55ee55), makeLodInstanced(1, 0, broad0, 0x55ee55)];
  const lod1Meshes = [makeLodInstanced(0, 1, conifer1, 0xffdd44), makeLodInstanced(1, 1, broad1, 0xffdd44)];

  const impMeshes = impostors.map((imp, sp) => {
    const m = new THREE.Mesh(imp.geometry, imp.material);
    m.layers.set(NO_DEPTH); // Impostor quads skip depth pre-pass (as before, avoiding GTAO card halos)
    m.frustumCulled = false;
    m.name = `${sp === 0 ? 'conifer' : 'broadleaf'} octahedral impostors`;
    imp.uLodTint.value.set(0xff5544);
    group.add(m);
    return m;
  });

  // Solid low-poly occluders on TOPDOWN layer so top-down world occlusion & SSR fallback see every tree.
  const occMat = new THREE.MeshStandardNodeMaterial({ vertexColors: true, roughness: 0.9 });
  const occMeshes = [conifer1, broad1].map((g, sp) => {
    const list = spots.filter((s) => s.species === sp);
    const m = new THREE.InstancedMesh(g, occMat, Math.max(1, list.length));
    list.forEach((s, i) => m.setMatrixAt(i, s.matrix));
    m.count = list.length;
    m.layers.set(TOPDOWN);
    m.frustumCulled = false;
    group.add(m);
    return m;
  });

  // Non-instanced fallback pool (when user toggles GPU instancing OFF to see draw-call cost).
  const POOL = 1200;
  const pool: THREE.Mesh[] = [];
  const poolGroup = new THREE.Group();
  poolGroup.visible = false;
  group.add(poolGroup);
  const plainMat = new THREE.MeshStandardNodeMaterial({ vertexColors: true, roughness: 0.9, side: THREE.DoubleSide });

  const frustum = new THREE.Frustum();
  const projScreen = new THREE.Matrix4();
  const order = new Int32Array(N);
  const d2Arr = new Float32Array(N);
  let baked = false;
  let needRebake = false;
  pbr.ready.then(() => { needRebake = true; });

  return {
    group,
    materials: [
      lod0Meshes[0].mat, lod0Meshes[1].mat,
      lod1Meshes[0].mat, lod1Meshes[1].mat,
      impostors[0].material, impostors[1].material,
    ],
    // Textures are owned and managed in pbr.allTextures; keep impostor RenderTargetTextures separate.
    textures: [],
    update(camera, o) {
      if (!baked || needRebake) {
        const force = baked && needRebake;
        baked = true;
        needRebake = false;
        impostors[0].bake(renderer, force);
        impostors[1].bake(renderer, force);
      }

      // Update per-frame lighting, wind & season uniforms.
      uSunDir.value.copy(o.sunDir);
      uSunCol.value.copy(o.sunColor);
      uNight.value = o.night;
      uWindOn.value = o.windAnim ? 1 : 0;
      uLodDebug.value = o.lodColours ? 1 : 0;

      const sc = SEASON_CFG[o.season] ?? SEASON_CFG.Summer;
      uConiferTint.value.setHex(sc.conifer);
      uBroadTint.value.setHex(sc.broadleaf);
      uBroadAutumn.value = o.season === 'Autumn' ? 1 : 0;
      uLeafPresence.value = sc.leafPresence;
      impostors[0].uSeasonTint.value.setHex(sc.conifer);
      impostors[1].uSeasonTint.value.setHex(sc.broadleaf);
      impostors[1].uLeafPresence.value = sc.leafPresence;
      impostors[0].uLodDebug.value = o.lodColours ? 1 : 0;
      impostors[1].uLodDebug.value = o.lodColours ? 1 : 0;

      const cp = camera.position;
      const persp = camera as THREE.PerspectiveCamera;
      const fovScale = 1 / Math.tan(THREE.MathUtils.degToRad((persp.fov || 55) * 0.5));

      if (!o.instancing) {
        // Non-instanced demo mode: one draw call per nearby tree.
        for (const l of lod0Meshes) l.mesh.visible = false;
        for (const l of lod1Meshes) l.mesh.visible = false;
        for (const m of impMeshes) m.visible = false;
        poolGroup.visible = true;
        for (let i = 0; i < N; i++) {
          order[i] = i;
          const dx = spots[i].x - cp.x, dz = spots[i].z - cp.z;
          d2Arr[i] = dx * dx + dz * dz;
        }
        const sorted = Array.from(order).sort((a, b) => d2Arr[a] - d2Arr[b]).slice(0, POOL);
        sorted.forEach((idx, j) => {
          const s = spots[idx];
          let m = pool[j];
          if (!m) {
            m = new THREE.Mesh(conifer0, plainMat);
            m.matrixAutoUpdate = false;
            m.castShadow = true;
            m.receiveShadow = true;
            pool.push(m);
            poolGroup.add(m);
          }
          const d = Math.sqrt(d2Arr[idx]);
          m.geometry = d < 45 || !o.lod ? (s.species === 0 ? conifer0 : broad0) : (s.species === 0 ? conifer1 : broad1);
          m.matrix.copy(s.matrix);
          m.matrixWorldNeedsUpdate = true;
          m.frustumCulled = o.culling;
          m.visible = true;
        });
        return;
      }

      poolGroup.visible = false;
      projScreen.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      frustum.setFromProjectionMatrix(projScreen);

      const c0 = [0, 0];
      const c1 = [0, 0];
      const c2 = [0, 0];

      // Projected-area thresholds (one metric everywhere, scaled by deviceFactor; B5).
      // Keep full LOD0 out to ~68 m so close/midground trees stay crisp without visible screen-door transitions.
      const t01 = o.lod ? 0.0085 / Math.max(0.35, o.deviceFactor) : 0;     // ~68 m for a 5 m radius tree at desktop
      const t12 = o.impostors ? 0.0030 / Math.max(0.35, o.deviceFactor) : 0; // ~118 m
      const band = o.smoothLod ? 0.09 : 0;

      const push0 = (s: TreeSpot, fade: number) => {
        const sp = s.species;
        const idx = c0[sp]++;
        const bucket = lod0Meshes[sp];
        bucket.mesh.setMatrixAt(idx, s.matrix);
        const o4 = idx * 4;
        bucket.metaArr[o4] = fade;
        bucket.metaArr[o4 + 1] = s.x;
        bucket.metaArr[o4 + 2] = s.z;
        bucket.metaArr[o4 + 3] = s.seed;
      };
      const push1 = (s: TreeSpot, fade: number) => {
        const sp = s.species;
        const idx = c1[sp]++;
        const bucket = lod1Meshes[sp];
        bucket.mesh.setMatrixAt(idx, s.matrix);
        const o4 = idx * 4;
        bucket.metaArr[o4] = fade;
        bucket.metaArr[o4 + 1] = s.x;
        bucket.metaArr[o4 + 2] = s.z;
        bucket.metaArr[o4 + 3] = s.seed;
      };
      const pushImp = (s: TreeSpot, fade: number) => {
        const sp = s.species;
        const idx = c2[sp]++;
        const imp = impostors[sp];
        const pArr = imp.poseAttr.array as Float32Array;
        const mArr = imp.metaAttr.array as Float32Array;
        const o4 = idx * 4;
        pArr[o4] = s.x; pArr[o4 + 1] = s.y; pArr[o4 + 2] = s.z; pArr[o4 + 3] = s.scaleXZ;
        mArr[o4] = s.rotY; mArr[o4 + 1] = fade; mArr[o4 + 2] = s.seed; mArr[o4 + 3] = s.scaleY;
      };

      // Per-frame 32 m spatial-cell culling + projected-area LOD with hysteresis & dithered cross-fade band.
      for (let ci = 0; ci < cells.length; ci++) {
        const cell = cells[ci];
        if (o.culling && !frustum.intersectsSphere(cell.sphere)) continue;
        const list = cell.indices;
        for (let j = 0; j < list.length; j++) {
          const s = spots[list[j]];
          const dx = s.x - cp.x, dy = s.y + 4 - cp.y, dz = s.z - cp.z;
          const dist2 = Math.max(4, dx * dx + dy * dy + dz * dz);
          const proj = ((s.radius * s.radius) / dist2) * fovScale;

          if (!o.lod) {
            push0(s, 1);
            continue;
          }

          if (band > 0) {
            // Smooth complementary Bayer dither transition bands [T*(1-band), T*(1+band)]!
            const hi01 = t01 * (1 + band), lo01 = t01 * (1 - band);
            const hi12 = t12 * (1 + band), lo12 = t12 * (1 - band);
            if (proj >= hi01) {
              push0(s, 1);
            } else if (proj > lo01) {
              const f = (proj - lo01) / (hi01 - lo01); // 0..1 weight of LOD0
              push0(s, f);
              push1(s, -f);
            } else if (!o.impostors || proj >= hi12) {
              push1(s, 1);
            } else if (proj > lo12) {
              const f = (proj - lo12) / (hi12 - lo12); // 0..1 weight of LOD1
              push1(s, f);
              pushImp(s, -f);
            } else {
              pushImp(s, 1);
            }
          } else {
            // Hard LOD with subtle 10% hysteresis when smooth cross-fade is toggled off.
            const h01 = s.lastLod === 0 ? t01 * 0.92 : t01 * 1.08;
            const h12 = s.lastLod <= 1 ? t12 * 0.92 : t12 * 1.08;
            if (proj >= h01) { s.lastLod = 0; push0(s, 1); }
            else if (!o.impostors || proj >= h12) { s.lastLod = 1; push1(s, 1); }
            else { s.lastLod = 2; pushImp(s, 1); }
          }
        }
      }

      for (let sp = 0; sp < 2; sp++) {
        lod0Meshes[sp].mesh.count = c0[sp];
        lod0Meshes[sp].mesh.visible = c0[sp] > 0;
        lod0Meshes[sp].mesh.instanceMatrix.needsUpdate = true;
        lod0Meshes[sp].metaAttr.needsUpdate = true;

        lod1Meshes[sp].mesh.count = c1[sp];
        lod1Meshes[sp].mesh.visible = c1[sp] > 0;
        lod1Meshes[sp].mesh.instanceMatrix.needsUpdate = true;
        lod1Meshes[sp].metaAttr.needsUpdate = true;

        impostors[sp].geometry.instanceCount = c2[sp];
        impMeshes[sp].visible = c2[sp] > 0;
        impostors[sp].poseAttr.needsUpdate = true;
        impostors[sp].metaAttr.needsUpdate = true;
      }
    },
    dispose() {
      conifer0.dispose(); conifer1.dispose();
      broad0.dispose(); broad1.dispose();
      for (const l of lod0Meshes) { l.mesh.geometry.dispose(); l.mat.dispose(); }
      for (const l of lod1Meshes) { l.mesh.geometry.dispose(); l.mat.dispose(); }
      for (const imp of impostors) imp.dispose();
      for (const o of occMeshes) o.dispose();
      occMat.dispose();
      plainMat.dispose();
    },
  };
}
