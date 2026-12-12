/**
 * Mixed forest with two procedural species, seasonal foliage, backlit foliage lighting, hierarchical wind,
 * 8×8 hemi-octahedral impostors, 32 m spatial-cell culling & smooth dithered projected-area LOD transitions
 * (Nature plan Batch B1, B2, B3, B4, B5).
 */
import * as THREE from 'three/webgpu';
import {
  abs, attribute, cameraPosition, cameraViewMatrix, clamp, cross, Discard, dot, float, Fn, instanceIndex, length, log2, max, mix,
  normalWorldGeometry, normalize, positionWorld, pow, screenCoordinate, select, sin, smoothstep, storage, texture, uniform, uv, vec2, vec3, vec4,
} from 'three/tsl';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { heightAt, LAKE, NO_DEPTH, PLAZA_HALF, streamInfoAt } from './world';
import { hash2 } from './tex';
import { TOPDOWN } from './topdown';
import { fx } from './shaderfx';
import { bayer4, buildOctImpostor, coniferFrondAlpha, type OctImpostor } from './impostor';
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

/** Build one 3D tented/arched pine bough frond radiating along +Z (origin at trunk stem, drooping then upturning at tip). */
function buildConiferBough(len: number, halfW: number, droop: number, upturn: number, withFin: boolean): THREE.BufferGeometry {
  // 3 lengthwise cross-sections (v = 0, 0.52, 1.0) × 3 lateral points (left wing, raised central spine, right wing)
  const pts: number[] = [];
  const uvs: number[] = [];
  const idx: number[] = [];
  const rows: [number, number, number, number][] = [
    [0.0,  0.0,   halfW * 0.42, 0.06],
    [0.52, -droop * 0.65, halfW * 1.0,  0.14],
    [1.0,  -droop + upturn, halfW * 0.28, 0.03],
  ];
  for (let r = 0; r < rows.length; r++) {
    const [v, yMid, hw, tent] = rows[r];
    const z = v * len;
    // Left edge (droops gently below central spine), raised spine, right edge
    pts.push(-hw, yMid - tent, z); uvs.push(0.0, v);
    pts.push(0.0, yMid + tent * 0.55, z); uvs.push(0.5, v);
    pts.push(hw,  yMid - tent, z); uvs.push(1.0, v);
  }
  for (let r = 0; r < 2; r++) {
    const a = r * 3, b = (r + 1) * 3;
    // Left wing + right wing quads
    idx.push(a, b, a + 1, a + 1, b, b + 1);
    idx.push(a + 1, b + 1, a + 2, a + 2, b + 1, b + 2);
  }
  // Vertical cross-fin along the bough spine gives full 3D needle volume when viewed strictly side-on!
  if (withFin) {
    const base = pts.length / 3;
    const hFin = halfW * 0.52;
    pts.push(0, -hFin * 0.35, 0.05 * len); uvs.push(0.15, 0.05);
    pts.push(0, hFin * 0.65,  0.05 * len); uvs.push(0.85, 0.05);
    pts.push(0, -droop * 0.65 - hFin * 0.55, 0.54 * len); uvs.push(0.05, 0.54);
    pts.push(0, -droop * 0.65 + hFin * 0.62, 0.54 * len); uvs.push(0.95, 0.54);
    pts.push(0, -droop + upturn - hFin * 0.16, 0.98 * len); uvs.push(0.32, 0.98);
    pts.push(0, -droop + upturn + hFin * 0.24, 0.98 * len); uvs.push(0.68, 0.98);
    idx.push(base, base + 2, base + 1, base + 1, base + 2, base + 3);
    idx.push(base + 2, base + 4, base + 3, base + 3, base + 4, base + 5);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

/** Species 0: Realistic alpine Douglas fir / spruce with tapered bark trunk, wood limbs & organic radiating drooping needle bough whorls. */
function buildConifer(detail: 0 | 1): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const bark = new THREE.Color(0xc0ae9c);
  // Deep cool spruce shadow underside → sunlit alpine evergreen crown
  const needles = [
    new THREE.Color(0x526e4e),
    new THREE.Color(0x5e7d58),
    new THREE.Color(0x6c8d64),
    new THREE.Color(0x7a9c70),
    new THREE.Color(0x88aa7c),
  ];

  // 1. Tall tapered grooved pine trunk visible between lower boughs (with subtle organic curve)
  const trunkH = 9.5;
  const trunk = new THREE.CylinderGeometry(0.045, 0.28, trunkH, detail === 0 ? 8 : 5, detail === 0 ? 4 : 2, true);
  const tp = trunk.attributes.position as THREE.BufferAttribute;
  for (let i = 0; i < tp.count; i++) {
    const x = tp.getX(i), y = tp.getY(i), z = tp.getZ(i);
    const h01 = (y + trunkH * 0.5) / trunkH;
    // Slight natural root flare at base + gentle S-curve up the stem
    const flare = 1 + Math.pow(Math.max(0, 1 - h01 * 5.5), 2) * 0.38;
    const bendX = Math.sin(h01 * Math.PI) * 0.08;
    const bendZ = Math.cos(h01 * Math.PI * 1.3) * 0.05 - 0.05;
    tp.setXYZ(i, x * flare + bendX, y, z * flare + bendZ);
  }
  trunk.translate(0, trunkH * 0.5, 0);
  trunk.computeVertexNormals();
  scaleUv(trunk, 2.2, 6.0);
  parts.push(tagPart(trunk, bark, 0.16, 0, 10.6, 5.4, 2.7, true));
  trunk.dispose();

  // 2. Organic tiered bough whorls radiating at golden-angle offsets (no geometric cones!)
  const whorls = detail === 0 ? 11 : 6;
  const golden = 2.39996323;
  let bIdx = 0;

  for (let w = 0; w < whorls; w++) {
    const t = w / (whorls - 1); // 0 = lowest sweeping boughs (~1.65 m), 1 = upper spire (~9.35 m)
    const yBase = 1.65 + t * 7.65;
    // Classic spruce silhouette: wide irregular lower skirt tapering organically to a feathery crown spire
    const maxReach = (2.65 * Math.pow(1 - t * 0.84, 0.92)) + (hash2(w, 71) - 0.5) * 0.32;
    const count = detail === 0
      ? Math.max(4, Math.round(7 - t * 3.0))
      : Math.max(3, Math.round(5 - t * 2.0));
    const colIdx = Math.min(needles.length - 1, Math.floor(t * needles.length));

    for (let j = 0; j < count; j++) {
      bIdx++;
      const az = (j / count) * Math.PI * 2 + w * golden + (hash2(bIdx, 11) - 0.5) * 0.38;
      const len = Math.max(0.55, maxReach * (0.84 + hash2(bIdx, 17) * 0.34));
      const halfW = len * (detail === 0 ? 0.56 : 0.78) * (0.9 + hash2(bIdx, 23) * 0.24);
      // Lower boughs sag gracefully under needle weight & upturn at tips; upper crown boughs angle upward
      const droop = len * (0.34 * (1 - t * 0.78));
      const upturn = len * (0.14 + t * 0.22);
      const yOff = (hash2(bIdx, 29) - 0.5) * 0.42;
      const roll = (hash2(bIdx, 37) - 0.5) * 0.34;
      const pitch = (0.16 - t * 0.52) + (hash2(bIdx, 41) - 0.5) * 0.14;

      const bough = buildConiferBough(len, halfW, droop, upturn, detail === 0 && t < 0.78);
      bough.rotateZ(roll);
      bough.rotateX(pitch);
      bough.rotateY(az);
      // Embed root 6 cm inside trunk center so boughs connect solidly at all angles
      bough.translate(Math.sin(az) * 0.04, yBase + yOff, Math.cos(az) * 0.04);
      parts.push(tagPart(bough, needles[colIdx], 0.22, 1, 10.6, 5.4, 2.7, true));
      bough.dispose();

      // Add a short woody bark limb tucked beneath the heaviest lower boughs on LOD0
      if (detail === 0 && t < 0.38 && j % 2 === 0) {
        const limbLen = len * 0.55;
        const limb = new THREE.CylinderGeometry(0.025, 0.06, limbLen, 4, 1, true);
        limb.rotateX(Math.PI * 0.5 + 0.22);
        limb.translate(0, -0.06, limbLen * 0.5);
        limb.rotateY(az);
        limb.translate(0, yBase + yOff - 0.06, 0);
        parts.push(tagPart(limb, bark, 0.14, 0, 10.6, 5.4, 2.7, true));
        limb.dispose();
      }
    }
  }

  // 3. Feathery vertical crown leader spire (3 crossed upright bough tips at 9.1 → 10.5 m)
  const spireCount = detail === 0 ? 3 : 2;
  for (let s = 0; s < spireCount; s++) {
    const az = (s / spireCount) * Math.PI * 2 + 0.4;
    const tip = buildConiferBough(1.45, 0.56, 0.05, 0.18, false);
    tip.rotateX(-Math.PI * 0.44);
    tip.rotateY(az);
    tip.translate(0, 9.05, 0);
    parts.push(tagPart(tip, needles[needles.length - 1], 0.18, 1, 10.6, 5.4, 2.7, true));
    tip.dispose();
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
  /** True when TAA / TAAU is active so wider Bayer dither LOD cross-fade resolves cleanly. */
  taaActive?: boolean;
}

export interface Forest {
  group: THREE.Group;
  materials: THREE.MeshStandardNodeMaterial[];
  /** Impostor + leaf textures so mipmap/aniso settings apply to them. */
  textures: THREE.Texture[];
  update(camera: THREE.Camera, opts: ForestOptions): void;
  /** Swap forest to 2 low-poly solid LOD1 draws during planar water mirror rendering; returns restore callback. */
  enterMirrorLowLod(): () => void;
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

  const isWebGPU = !(renderer.backend as unknown as { isWebGLBackend?: boolean })?.isWebGLBackend;
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const gpuImpCull = isWebGPU && !isIOS;

  // ---- Build 8×8 Hemi-Octahedral Impostors for both species (B4) using photographic bark & foliage maps
  const impostors: [OctImpostor, OctImpostor] = [
    buildOctImpostor({
      name: 'conifer', sourceGeo: conifer0, leafMap: null, barkMap: pbr.bark.albedo, foliageMap: pbr.coniferBough.albedo, coniferCutout: true,
      radius: 5.6, centerY: 5.2, bleedColor: 0x264428, wind, maxInstances: Math.max(1, maxPerSpecies[0]), deciduous: false, gpuCompute: gpuImpCull,
    }),
    buildOctImpostor({
      name: 'broadleaf', sourceGeo: broad0, leafMap: leafTex, barkMap: pbr.bark.albedo, foliageMap: null,
      radius: 5.2, centerY: 4.9, bleedColor: 0x5c8b3d, wind, maxInstances: Math.max(1, maxPerSpecies[1]), deciduous: true, gpuCompute: gpuImpCull,
    }),
  ];

  // ---- B7: WebGPU Compute Frustum & Projected-Area Culler for distant forest impostors (zero CPU uploads!)
  const uCullViewProj = uniform(new THREE.Matrix4());
  const uCullCamPos = uniform(new THREE.Vector3());
  const uCullFovScale = uniform(1.92);
  const uCullT12 = uniform(0.003);
  const uCullBand = uniform(0.09);
  const uCullOn = uniform(1);
  const uCullImpOn = uniform(1);
  const uCullLodOn = uniform(1);
  const gpuImpCompute: (N | null)[] = [null, null];
  const speciesCounts = [0, 0];

  if (gpuImpCull) {
    for (let sp = 0; sp < 2; sp++) {
      const list = spots.filter((s) => s.species === sp);
      const count = list.length;
      speciesCounts[sp] = count;
      if (count === 0) continue;
      const imp = impostors[sp];
      const pArr = imp.poseAttr.array as Float32Array;
      const mArr = imp.metaAttr.array as Float32Array;
      const srcArr = new Float32Array(count * 4); // (rotY, radius, seed, scaleY)
      for (let i = 0; i < count; i++) {
        const s = list[i];
        const o4 = i * 4;
        pArr[o4] = s.x; pArr[o4 + 1] = s.y; pArr[o4 + 2] = s.z; pArr[o4 + 3] = s.scaleXZ;
        mArr[o4] = s.rotY; mArr[o4 + 1] = 0; mArr[o4 + 2] = s.seed; mArr[o4 + 3] = s.scaleY;
        srcArr[o4] = s.rotY; srcArr[o4 + 1] = s.radius; srcArr[o4 + 2] = s.seed; srcArr[o4 + 3] = s.scaleY;
      }
      imp.poseAttr.needsUpdate = true;
      imp.metaAttr.needsUpdate = true;
      const srcAttr = new THREE.StorageBufferAttribute(srcArr, 4);
      const poseBuf = storage(imp.poseAttr as THREE.StorageInstancedBufferAttribute, 'vec4', count);
      const metaBuf = storage(imp.metaAttr as THREE.StorageInstancedBufferAttribute, 'vec4', count);
      const srcBuf = storage(srcAttr, 'vec4', count);
      gpuImpCompute[sp] = Fn(() => {
        const i = instanceIndex;
        const p = poseBuf.element(i);
        const s = srcBuf.element(i); // x=rotY, y=radius, z=seed, w=scaleY
        const center = vec3(p.x, p.y.add(4.0), p.z);
        const clip = uCullViewProj.mul(vec4(center, 1.0));
        const rClip = s.y.mul(1.65);
        const inFrust = clip.w.greaterThan(rClip.negate())
          .and(abs(clip.x).lessThanEqual(clip.w.add(rClip)))
          .and(abs(clip.y).lessThanEqual(clip.w.add(rClip)));
        const visFrust = select(uCullOn.greaterThan(0.5), inFrust, clip.w.greaterThan(-1e5));

        const d = center.sub(uCullCamPos);
        const dist2 = max(dot(d, d), float(4.0));
        const proj = s.y.mul(s.y).div(dist2).mul(uCullFovScale);
        const hi12 = uCullT12.mul(float(1.0).add(uCullBand));
        const lo12 = uCullT12.mul(float(1.0).sub(uCullBand));
        const inBand = proj.greaterThan(lo12).and(proj.lessThan(hi12));
        const fBand = clamp(proj.sub(lo12).div(max(hi12.sub(lo12), float(1e-6))), 0.0, 1.0).negate();
        const lodFade = select(proj.lessThanEqual(lo12), float(1.0), select(inBand, fBand, float(0.0)));
        const active = uCullImpOn.greaterThan(0.5).and(uCullLodOn.greaterThan(0.5)).and(visFrust);
        const fade = select(active, lodFade, float(0.0));
        metaBuf.element(i).assign(vec4(s.x, fade, s.z, s.w));
      })().compute(count);
    }
  }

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
          const coniferUv = vec2(u.x.mul(1.5), u.y.mul(2.0));
          const cardSample = isBroad
            ? leafTexNode.sample(u).level(mip)
            : vec4(coniferAlbNode.sample(coniferUv).level(mip).rgb, coniferFrondAlpha(u));

          // Strictly complementary Bayer 4×4 dither for smooth LOD cross-fade:
          // fade >= 0 (fading in, weight f) drops thr >= f (keeps thr < f); fade < 0 (fading out, -f) drops thr < f (keeps thr >= f).
          const thr = bayer4(screenCoordinate.xy);
          const fade = aMeta.x;
          const fadeAbs = abs(fade);
          const dropLod = select(fade.greaterThanEqual(0), fadeAbs.lessThanEqual(thr), fadeAbs.greaterThan(thr));

          // Winter leaf drop + alpha cutout on broadleaf leaf cards AND feathered pine-needle boughs (wood bark stays intact!).
          const foliageDrop = isBroad
            ? isLeaf.and(uLeafPresence.lessThan(0.05).or(cardSample.a.lessThan(mix(float(0.95), float(0.38), uLeafPresence))))
            : isLeaf.and(cardSample.a.lessThan(0.42));
          Discard(dropLod.or(foliageDrop));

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
          const fN = isBroad ? vec2(0.0) : coniferNrmNode.sample(vec2(u.x.mul(1.5), u.y.mul(2.0))).level(mip).xy.mul(2.0).sub(1.0);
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
  // Camera & LOD dirty cache: skips all CPU spatial-cell traversal and 6 GPU instance-buffer uploads when steady!
  const lastCamPos = new THREE.Vector3(1e9, 1e9, 1e9);
  const lastCamQuat = new THREE.Quaternion();
  let lastOptHash = '';
  let gpuImpComputeFailed = false;

  const savedTreeVis = [false, false, false, false, false, false, false];
  const restoreMirrorTrees = () => {
    lod0Meshes[0].mesh.visible = savedTreeVis[0];
    lod0Meshes[1].mesh.visible = savedTreeVis[1];
    lod1Meshes[0].mesh.visible = savedTreeVis[2];
    lod1Meshes[1].mesh.visible = savedTreeVis[3];
    impMeshes[0].visible = savedTreeVis[4];
    impMeshes[1].visible = savedTreeVis[5];
    poolGroup.visible = savedTreeVis[6];
    occMeshes[0].layers.set(TOPDOWN);
    occMeshes[1].layers.set(TOPDOWN);
  };

  return {
    group,
    enterMirrorLowLod() {
      savedTreeVis[0] = lod0Meshes[0].mesh.visible;
      savedTreeVis[1] = lod0Meshes[1].mesh.visible;
      savedTreeVis[2] = lod1Meshes[0].mesh.visible;
      savedTreeVis[3] = lod1Meshes[1].mesh.visible;
      savedTreeVis[4] = impMeshes[0].visible;
      savedTreeVis[5] = impMeshes[1].visible;
      savedTreeVis[6] = poolGroup.visible;
      lod0Meshes[0].mesh.visible = false;
      lod0Meshes[1].mesh.visible = false;
      lod1Meshes[0].mesh.visible = false;
      lod1Meshes[1].mesh.visible = false;
      impMeshes[0].visible = false;
      impMeshes[1].visible = false;
      poolGroup.visible = false;
      occMeshes[0].layers.set(0);
      occMeshes[1].layers.set(0);
      return restoreMirrorTrees;
    },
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
        lastOptHash = '';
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

      const t01 = o.lod ? 0.0085 / Math.max(0.35, o.deviceFactor) : 0;     // ~68 m for a 5 m radius tree at desktop
      const t12 = o.impostors ? 0.0030 / Math.max(0.35, o.deviceFactor) : 0; // ~118 m
      // Narrow the Bayer dither transition when TAA/TAAU is off so midground trees don't park in a visible checkerboard.
      const band = o.smoothLod ? (o.taaActive ? 0.09 : 0.03) : 0;

      const optHash = `${o.culling ? 1 : 0}|${o.lod ? 1 : 0}|${o.smoothLod ? 1 : 0}|${o.taaActive ? 1 : 0}|${o.impostors ? 1 : 0}|${o.deviceFactor.toFixed(2)}|${(persp.fov || 55).toFixed(1)}`;
      const camMoved = cp.distanceToSquared(lastCamPos) > 4e-4 || Math.abs(camera.quaternion.dot(lastCamQuat)) < 0.999999;
      if (!camMoved && optHash === lastOptHash) return;
      lastCamPos.copy(cp);
      lastCamQuat.copy(camera.quaternion);
      lastOptHash = optHash;

      // B7: Dispatch WebGPU compute frustum + projected-area culling for distant forest impostors (zero CPU uploads!).
      let useGpuImp = gpuImpCull && !gpuImpComputeFailed;
      if (useGpuImp) {
        uCullViewProj.value.copy(projScreen);
        uCullCamPos.value.copy(cp);
        uCullFovScale.value = fovScale;
        uCullT12.value = t12;
        uCullBand.value = band;
        uCullOn.value = o.culling ? 1 : 0;
        uCullImpOn.value = o.impostors ? 1 : 0;
        uCullLodOn.value = o.lod ? 1 : 0;
        try {
          for (let sp = 0; sp < 2; sp++) {
            if (gpuImpCompute[sp]) renderer.compute(gpuImpCompute[sp]);
            impostors[sp].geometry.instanceCount = o.impostors && o.lod ? speciesCounts[sp] : 0;
            impMeshes[sp].visible = o.impostors && o.lod && speciesCounts[sp] > 0;
          }
        } catch (e) {
          console.warn('[trees] GPU impostor culling fallback to CPU:', e);
          gpuImpComputeFailed = true;
          useGpuImp = false;
        }
      }

      frustum.setFromProjectionMatrix(projScreen);

      const c0 = [0, 0];
      const c1 = [0, 0];
      const c2 = [0, 0];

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
        if (useGpuImp) return;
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

        if (!useGpuImp) {
          impostors[sp].geometry.instanceCount = c2[sp];
          impMeshes[sp].visible = c2[sp] > 0;
          impostors[sp].poseAttr.needsUpdate = true;
          impostors[sp].metaAttr.needsUpdate = true;
        }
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
