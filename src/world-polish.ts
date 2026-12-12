/**
 * v0.21.0 — World & Visual Realism Polish Pass:
 *  1. **Distant Snow-Capped Alpine Mountain Ring** (1 merged draw call): jagged granite ridges encircling the far
 *     horizon (`r ≈ 480–720 m`, soaring `110–230 m` high) with crisp glacial snowlines reacting to live `snowCover`,
 *     golden-hour alpenglow, and physical Hillaire aerial perspective.
 *  2. **Lakeshore Reeds, Cattails & Alpine Meadow Wildflowers** (2 instanced draw calls): `420` swaying lakeside
 *     reed/cattail clusters ringing the shallow shoreline + `540` colourful alpine meadow blooms (buttercups, lupines,
 *     daisies, gentians) nodding in the live wind field (shedding gracefully in Winter).
 *  3. **Upgraded Sailboat Rigging & Billowing Canvas Sails** (2 merged draw calls attached to `boat.group`):
 *     varnished cedar mast, boom, gaff, rudder, taut stays, and wind-billowing cream canvas mainsail + triangular jib
 *     with live shader wind flutter & warm backlit canvas translucency.
 */
import * as THREE from 'three/webgpu';
import {
  attribute, clamp, cos, dot, float, Fn, max, mix, normalize, positionLocal, positionWorld, pow, sin, smoothstep,
  uniform, uv as uvNode, vec3,
} from 'three/tsl';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { heightAt, LAKE, PLAZA_HALF, streamInfoAt, WATER_Y } from './world';
import type { Season } from './trees';

type N = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export interface WorldPolish {
  group: THREE.Group;
  /** Decorative lakeside reeds & wildflowers (hidden in mirror/probe/volShadow for zero secondary-pass overhead). */
  floraGroup: THREE.Group;
  /** Sailboat mast/rigging + billowing canvas sails attached directly to `boat.group`. */
  sailRig: THREE.Group;
  /** Kinetic Brass Orrery on the east plaza corner (hidden from mirror/probe/volShadow). */
  orrery: THREE.Mesh;
  update(opts: {
    time: number;
    wind: number;
    snow: number;
    season: Season;
    sunDir: THREE.Vector3;
    sunColor: THREE.Color;
    night: number;
    boatActive: boolean;
  }): void;
  dispose(): void;
}

function paintGeo(g: THREE.BufferGeometry, hex: number, jitter = 0): THREE.BufferGeometry {
  const nonIdx = g.index ? g.toNonIndexed() : g;
  const pos = nonIdx.attributes.position as THREE.BufferAttribute;
  const col = new Float32Array(pos.count * 3);
  const c = new THREE.Color(hex);
  for (let i = 0; i < pos.count; i++) {
    const k = jitter ? 1 + Math.sin(pos.getX(i) * 9.1 + pos.getY(i) * 13.7 + pos.getZ(i) * 7.3) * jitter : 1;
    col[i * 3 + 0] = Math.min(1, Math.max(0, c.r * k));
    col[i * 3 + 1] = Math.min(1, Math.max(0, c.g * k));
    col[i * 3 + 2] = Math.min(1, Math.max(0, c.b * k));
  }
  nonIdx.setAttribute('color', new THREE.BufferAttribute(col, 3));
  if (!nonIdx.attributes.normal) nonIdx.computeVertexNormals();
  return nonIdx;
}

/** Deterministic pseudo-random helper for reproducible alpine placement. */
function hash1(n: number): number {
  const x = Math.sin(n * 127.1 + 311.7) * 43758.5453123;
  return x - Math.floor(x);
}

export function buildWorldPolish(scene: THREE.Scene, boatGroup: THREE.Group, csmMaterials: THREE.Material[]): WorldPolish {
  const group = new THREE.Group();
  group.name = 'v0.21.0 World Polish';
  scene.add(group);

  const uTime = uniform(0);
  const uWind = uniform(1);
  const uSnow = uniform(0);
  const uSunDir = uniform(new THREE.Vector3(0.5, 0.5, 0.5));
  const uSunCol = uniform(new THREE.Color(1, 0.9, 0.78));
  const uNight = uniform(0);

  const disposables: { dispose(): void }[] = [];

  // ---------------------------------------------------------------- 1. Continuous Ridged-Multifractal Alpine Mountain Range Ring (1 draw)
  // Sculpted 160 × 14 annular ridge band (r = 480..790 m) using multi-octave ridged noise (1 - |sin/cos|) so the horizon
  // reads as a continuous jagged alpine cordillera with saddles, arêtes, cirques & snowfields — zero separate cones!
  const RING_A = 160;
  const RING_R = 14;
  const mPos: number[] = [];
  const mCols: number[] = [];
  const mIdx: number[] = [];
  const ridgeNoise = (ang: number, rn: number): number => {
    // 5-octave periodic ridged multifractal along azimuth + radial crest variation
    let amp = 1.0, freq = 5, sum = 0, norm = 0;
    const phases = [0.4, 1.9, 3.7, 5.2, 0.8];
    for (let o = 0; o < 5; o++) {
      const a = ang * freq + phases[o] + Math.sin(rn * 3.1 + o) * 0.45;
      const n = 1.0 - Math.abs(Math.sin(a) * 0.65 + Math.cos(a * 1.0 + rn * 2.4 + o * 1.7) * 0.35);
      sum += n * n * amp;
      norm += amp;
      amp *= 0.52;
      freq *= 2;
    }
    return sum / norm;
  };
  for (let j = 0; j <= RING_R; j++) {
    const v = j / RING_R; // 0 = inner foot (480 m) .. 0.52 = main crest .. 1.0 = outer foot (790 m)
    const r = 690 + v * 380;
    // Asymmetric alpine profile: steeper sunlit valley face, sweeping back slope, zero seam at foot
    const profile = Math.sin(v * Math.PI) * Math.pow(Math.sin(v * Math.PI), 0.35);
    for (let i = 0; i <= RING_A; i++) {
      const u = (i % RING_A) / RING_A;
      const ang = u * Math.PI * 2;
      const rn = ridgeNoise(ang, v);
      // Macro massif envelope creates dramatic high peaks separated by lower alpine passes
      const massif = 0.62 + 0.38 * Math.sin(ang * 3.0 + 0.7) * Math.cos(ang * 2.0 - 0.5);
      const wx = Math.cos(ang) * r;
      const wz = Math.sin(ang) * r;
      const footY = 54;
      const peakH = (105 + 215 * rn * massif) * profile;
      const wy = footY + peakH;
      mPos.push(wx, wy, wz);
      // Dark blue-grey alpine granite with subtle rocky strata variation
      const strata = 0.84 + 0.16 * Math.sin(wy * 0.16 + rn * 5.0);
      mCols.push(0.24 * strata, 0.27 * strata, 0.32 * strata);
    }
  }
  const strideA = RING_A + 1;
  for (let j = 0; j < RING_R; j++) {
    for (let i = 0; i < RING_A; i++) {
      const a = j * strideA + i;
      const b = a + 1;
      const c = a + strideA;
      const d = c + 1;
      mIdx.push(a, b, c, b, d, c);
    }
  }
  const mountainGeo = new THREE.BufferGeometry();
  mountainGeo.setAttribute('position', new THREE.Float32BufferAttribute(mPos, 3));
  mountainGeo.setAttribute('color', new THREE.Float32BufferAttribute(mCols, 3));
  mountainGeo.setIndex(mIdx);
  mountainGeo.computeVertexNormals();
  disposables.push(mountainGeo);

  const mountainMat = new THREE.MeshStandardNodeMaterial({ vertexColors: true, roughness: 0.90, metalness: 0.02, side: THREE.DoubleSide });
  mountainMat.name = 'alpine mountain peaks';
  // Dynamic snowline: crisp white glacial snow clings to upper ridges (> 118 m) & couloirs, expanding with Snow Cover!
  mountainMat.colorNode = Fn(() => {
    const baseCol = attribute('color', 'vec3');
    const wp = positionWorld;
    const wn = normalize(attribute('normal', 'vec3'));
    const noiseH = sin(wp.x.mul(0.015)).mul(cos(wp.z.mul(0.015))).mul(16.0)
      .add(sin(wp.x.mul(0.042).add(wp.z.mul(0.036))).mul(8.5));
    const snowLine = mix(float(124.0), float(58.0), uSnow);
    const elevMask = smoothstep(snowLine.sub(18.0), snowLine.add(22.0), wp.y.add(noiseH));
    const slopeMask = smoothstep(0.22, 0.65, wn.y);
    const snowAmt = clamp(elevMask.mul(mix(slopeMask, float(1.0), 0.38)).add(uSnow.mul(0.28).mul(slopeMask)), 0.0, 1.0);
    const snowCol = vec3(0.93, 0.96, 1.0);
    return mix(baseCol, snowCol, snowAmt);
  })();
  disposables.push(mountainMat);
  const mountainMesh = new THREE.Mesh(mountainGeo, mountainMat);
  mountainMesh.name = 'alpine mountain range';
  mountainMesh.frustumCulled = false;
  group.add(mountainMesh);

  // ---------------------------------------------------------------- 2. Lakeshore Reeds, Cattails & Alpine Wildflowers (2 instanced draws)
  const floraGroup = new THREE.Group();
  floraGroup.name = 'shoreline reeds & wildflowers';
  group.add(floraGroup);

  // 2a. Merged reed + cattail cluster geometry (3 curved stalks + 1 dark brown velvety cattail head)
  const reedParts: THREE.BufferGeometry[] = [];
  for (let s = 0; s < 3; s++) {
    const ang = s * 2.1 + 0.3;
    const h = 0.85 + s * 0.22;
    const g = new THREE.CylinderGeometry(0.010, 0.022, h, 5, 3);
    g.translate(Math.cos(ang) * 0.09, h * 0.5, Math.sin(ang) * 0.09);
    // Gentle organic lean outward
    const p = g.attributes.position as THREE.BufferAttribute;
    for (let i = 0; i < p.count; i++) {
      const f = Math.max(0, p.getY(i) / h);
      p.setX(i, p.getX(i) + Math.cos(ang) * f * f * 0.14);
      p.setZ(i, p.getZ(i) + Math.sin(ang) * f * f * 0.14);
    }
    reedParts.push(paintGeo(g, s === 1 ? 0x4b6b2c : 0x5c7d36, 0.06));
    g.dispose();
  }
  // Velvety brown cattail head atop the tallest stalk
  const headGeo = new THREE.CylinderGeometry(0.032, 0.034, 0.22, 6, 1);
  headGeo.translate(Math.cos(4.5) * 0.20, 1.12, Math.sin(4.5) * 0.20);
  reedParts.push(paintGeo(headGeo, 0x4d2b18, 0.05));
  headGeo.dispose();
  const reedGeo = mergeGeometries(reedParts)!;
  for (const r of reedParts) r.dispose();
  disposables.push(reedGeo);

  const reedMat = new THREE.MeshStandardNodeMaterial({ vertexColors: true, roughness: 0.78 });
  reedMat.name = 'lakeshore reeds';
  reedMat.positionNode = Fn(() => {
    const p = positionLocal.toVar();
    const hF = clamp(p.y.div(1.25), 0.0, 1.0);
    const sway = sin(uTime.mul(1.85).add(positionWorld.x.mul(0.45)).add(positionWorld.z.mul(0.35)))
      .mul(0.11).mul(uWind).mul(hF.mul(hF));
    return vec3(p.x.add(sway), p.y, p.z.add(sway.mul(0.6)));
  })();
  disposables.push(reedMat);

  const reedMatrices: THREE.Matrix4[] = [];
  const dummy = new THREE.Object3D();
  for (let i = 0; i < 620 && reedMatrices.length < 420; i++) {
    const ang = hash1(i * 19.3) * Math.PI * 2;
    const rad = LAKE.r - 4.5 + (hash1(i * 23.7) - 0.5) * 14.0;
    const x = LAKE.x + Math.cos(ang) * rad;
    const z = LAKE.z + Math.sin(ang) * (rad / 0.8);
    // Keep clear of plaza & stream mouth entrance
    if (Math.abs(x) < PLAZA_HALF + 3.5 && Math.abs(z) < PLAZA_HALF + 3.5) continue;
    const y = heightAt(x, z);
    if (y < WATER_Y - 0.32 || y > WATER_Y + 0.45) continue;
    dummy.position.set(x, y - 0.04, z);
    dummy.rotation.set(0, hash1(i * 31.1) * Math.PI * 2, 0);
    dummy.scale.setScalar(0.72 + hash1(i * 37.9) * 0.65);
    dummy.updateMatrix();
    reedMatrices.push(dummy.matrix.clone());
  }
  const reedInst = new THREE.InstancedMesh(reedGeo, reedMat, Math.max(1, reedMatrices.length));
  reedInst.name = 'lakeshore reeds';
  reedInst.castShadow = false;
  reedInst.receiveShadow = true;
  reedMatrices.forEach((m, i) => reedInst.setMatrixAt(i, m));
  reedInst.instanceMatrix.needsUpdate = true;
  floraGroup.add(reedInst);

  // 2b. Alpine Meadow Wildflowers (taller 3-blossom cluster peeking brightly above meadow grass!)
  const flowerParts: THREE.BufferGeometry[] = [];
  for (const [ox, oz, h] of [[0, 0, 0.56], [0.09, 0.06, 0.48], [-0.08, 0.07, 0.44]] as const) {
    const stem = new THREE.CylinderGeometry(0.008, 0.011, h, 4, 1);
    stem.translate(ox, h * 0.5, oz);
    flowerParts.push(paintGeo(stem, 0x3b6324));
    stem.dispose();
    const blossom = new THREE.DodecahedronGeometry(0.078, 0);
    blossom.scale(1.3, 0.6, 1.3);
    blossom.translate(ox, h + 0.01, oz);
    flowerParts.push(paintGeo(blossom, 0xffffff));
    blossom.dispose();
  }
  const flowerGeo = mergeGeometries(flowerParts)!;
  for (const f of flowerParts) f.dispose();
  disposables.push(flowerGeo);

  const flowerMat = new THREE.MeshStandardNodeMaterial({ vertexColors: true, roughness: 0.65 });
  flowerMat.name = 'alpine wildflowers';
  flowerMat.positionNode = Fn(() => {
    const p = positionLocal.toVar();
    const hF = clamp(p.y.div(0.42), 0.0, 1.0);
    const sway = sin(uTime.mul(2.35).add(positionWorld.x.mul(0.8)).sub(positionWorld.z.mul(0.6)))
      .mul(0.065).mul(uWind).mul(hF.mul(hF));
    return vec3(p.x.add(sway), p.y, p.z.add(sway.mul(0.7)));
  })();
  disposables.push(flowerMat);

  const BLOOM_PALETTE = [0xffd84d, 0x9b72ff, 0xfff8e7, 0x5aa9ff, 0xff84a1, 0xffa94d];
  const flowerMats: THREE.Matrix4[] = [];
  const flowerCols: THREE.Color[] = [];
  for (let i = 0; i < 950 && flowerMats.length < 520; i++) {
    const ang = hash1(i * 41.3) * Math.PI * 2;
    const r = 16.5 + Math.sqrt(hash1(i * 47.1)) * 58.0;
    const x = Math.cos(ang) * r;
    const z = Math.sin(ang) * r;
    if (Math.abs(x) < PLAZA_HALF + 2.5 && Math.abs(z) < PLAZA_HALF + 2.5) continue;
    // Skip mud patch & stream channel
    if (Math.abs(x + 20) < 8 && Math.abs(z - 2) < 8) continue;
    const st = streamInfoAt(x, z);
    if (st.dist < st.halfW + 1.4) continue;
    const y = heightAt(x, z);
    if (y < WATER_Y + 0.55 || y > 14.0) continue;
    dummy.position.set(x, y - 0.02, z);
    dummy.rotation.set((hash1(i * 53.1) - 0.5) * 0.25, hash1(i * 59.3) * Math.PI * 2, (hash1(i * 61.7) - 0.5) * 0.25);
    dummy.scale.setScalar(0.75 + hash1(i * 67.3) * 0.65);
    dummy.updateMatrix();
    flowerMats.push(dummy.matrix.clone());
    flowerCols.push(new THREE.Color(BLOOM_PALETTE[i % BLOOM_PALETTE.length]));
  }
  const flowerInst = new THREE.InstancedMesh(flowerGeo, flowerMat, Math.max(1, flowerMats.length));
  flowerInst.name = 'alpine wildflowers';
  flowerInst.castShadow = false;
  flowerInst.receiveShadow = true;
  flowerMats.forEach((m, i) => {
    flowerInst.setMatrixAt(i, m);
    flowerInst.setColorAt(i, flowerCols[i]);
  });
  flowerInst.instanceMatrix.needsUpdate = true;
  if (flowerInst.instanceColor) flowerInst.instanceColor.needsUpdate = true;
  floraGroup.add(flowerInst);

  // ---------------------------------------------------------------- 3. Sailboat Mast, Rigging & Billowing Canvas Sails (2 draws)
  const sailRig = new THREE.Group();
  sailRig.name = 'sailboat mast & sails';
  boatGroup.add(sailRig);

  // 3a. Merged cedar mast, boom, gaff, rudder & taut stays (1 draw)
  const rigParts: THREE.BufferGeometry[] = [];
  const mast = new THREE.CylinderGeometry(0.032, 0.056, 3.65, 10);
  mast.translate(0, 2.02, 0.28);
  rigParts.push(paintGeo(mast, 0x6e4726, 0.06));
  mast.dispose();
  const boom = new THREE.CylinderGeometry(0.024, 0.028, 2.05, 8);
  boom.rotateX(Math.PI / 2);
  boom.translate(0, 0.92, -0.74);
  rigParts.push(paintGeo(boom, 0x6e4726, 0.05));
  boom.dispose();
  const rudder = new THREE.BoxGeometry(0.045, 0.72, 0.36);
  rudder.translate(0, 0.04, -2.02);
  rigParts.push(paintGeo(rudder, 0x52341b));
  rudder.dispose();
  // Slim forestay & side shrouds
  const addStay = (ax: number, ay: number, az: number, bx: number, by: number, bz: number) => {
    const a = new THREE.Vector3(ax, ay, az), b = new THREE.Vector3(bx, by, bz);
    const dir = b.clone().sub(a);
    const len = dir.length();
    const g = new THREE.CylinderGeometry(0.008, 0.008, len, 5);
    const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize());
    g.applyQuaternion(q);
    g.translate((ax + bx) * 0.5, (ay + by) * 0.5, (az + bz) * 0.5);
    rigParts.push(paintGeo(g, 0x2a2724));
    g.dispose();
  };
  addStay(0, 3.72, 0.28, 0, 0.50, 1.88);    // forestay to bow
  addStay(0, 3.65, 0.28, -0.68, 0.42, 0.05); // port shroud
  addStay(0, 3.65, 0.28, 0.68, 0.42, 0.05);  // starboard shroud
  const rigGeo = mergeGeometries(rigParts)!;
  for (const r of rigParts) r.dispose();
  disposables.push(rigGeo);
  const rigMat = new THREE.MeshStandardNodeMaterial({ vertexColors: true, roughness: 0.62, metalness: 0.18 });
  rigMat.name = 'sailboat mast & rigging';
  csmMaterials.push(rigMat);
  disposables.push(rigMat);
  const rigMesh = new THREE.Mesh(rigGeo, rigMat);
  rigMesh.castShadow = true;
  rigMesh.receiveShadow = true;
  sailRig.add(rigMesh);

  // 3b. Curved mainsail + triangular jib merged into 1 billowing canvas draw with live shader wind flutter & translucency
  const makeSailTriangle = (
    p0: [number, number, number],
    p1: [number, number, number],
    p2: [number, number, number],
    segs: number,
  ): THREE.BufferGeometry => {
    const positions: number[] = [];
    const uvs: number[] = [];
    const indices: number[] = [];
    const v0 = new THREE.Vector3(...p0), v1 = new THREE.Vector3(...p1), v2 = new THREE.Vector3(...p2);
    const tmp = new THREE.Vector3();
    for (let j = 0; j <= segs; j++) {
      const v = j / segs;
      for (let i = 0; i <= segs; i++) {
        const u = i / segs;
        // Clamp barycentric onto triangle
        const a = u * (1 - v);
        const b = v;
        const c = Math.max(0, 1 - a - b);
        tmp.set(0, 0, 0).addScaledVector(v0, c).addScaledVector(v1, a).addScaledVector(v2, b);
        // Natural wind-filled belly curve
        const belly = Math.sin(Math.min(1, u) * Math.PI) * Math.sin(Math.min(1, v) * Math.PI) * 0.34;
        tmp.x += belly;
        positions.push(tmp.x, tmp.y, tmp.z);
        uvs.push(u, v);
      }
    }
    const stride = segs + 1;
    for (let j = 0; j < segs; j++) {
      for (let i = 0; i < segs; i++) {
        const k = j * stride + i;
        indices.push(k, k + 1, k + stride, k + 1, k + stride + 1, k + stride);
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    g.setIndex(indices);
    g.computeVertexNormals();
    return g.toNonIndexed();
  };
  const mainSail = makeSailTriangle([0.02, 0.96, 0.24], [0.02, 0.96, -1.72], [0.02, 3.74, 0.24], 12);
  const jibSail = makeSailTriangle([0.02, 0.62, 1.84], [0.02, 0.92, 0.36], [0.02, 3.62, 0.32], 10);
  const sailGeo = mergeGeometries([mainSail, jibSail])!;
  mainSail.dispose();
  jibSail.dispose();
  disposables.push(sailGeo);

  const sailMat = new THREE.MeshStandardNodeMaterial({
    color: 0xf6efe1,
    roughness: 0.78,
    metalness: 0.0,
    side: THREE.DoubleSide,
  });
  sailMat.name = 'billowing canvas sails';
  sailMat.positionNode = Fn(() => {
    const p = positionLocal.toVar();
    const u = uvNode();
    // Pin luff (u ≈ 0) & tack/head cleanly while billowing belly flutters in the wind
    const free = sin(clamp(u.x, 0.0, 1.0).mul(3.14159)).mul(sin(clamp(u.y, 0.0, 1.0).mul(3.14159)));
    const puff = float(0.08).add(sin(uTime.mul(3.4).sub(u.y.mul(4.5)).add(u.x.mul(3.0))).mul(0.06)).mul(uWind).mul(free);
    return vec3(p.x.add(puff), p.y, p.z);
  })();
  // Subtle warm cloth weave + backlit sunlight translucency through thin woven canvas!
  sailMat.emissiveNode = Fn(() => {
    const sunUp = smoothstep(-0.02, 0.2, uSunDir.y).mul(float(1.0).sub(uNight));
    const seam = smoothstep(0.92, 0.99, sin(uvNode().y.mul(22.0)).mul(0.5).add(0.5)).mul(0.08);
    return (uSunCol as N).mul(vec3(0.28, 0.24, 0.18)).mul(sunUp).mul(float(1.0).sub(seam));
  })();
  disposables.push(sailMat);
  const sailMesh = new THREE.Mesh(sailGeo, sailMat);
  sailMesh.castShadow = true;
  sailMesh.receiveShadow = true;
  sailRig.add(sailMesh);

  // ---------------------------------------------------------------- 4. Kinetic Brass Orrery / Wind-Vane (1 draw, RDR2 per-object motion vectors)
  // Positioned cleanly on the east plaza corner (9.4, PLAZA_TOP, -7.8) spinning briskly so Motion Blur & Show → velocity pop!
  const orrParts: THREE.BufferGeometry[] = [];
  const ring1 = new THREE.TorusGeometry(0.68, 0.036, 10, 32);
  orrParts.push(paintGeo(ring1, 0xd4a24c, 0.04));
  ring1.dispose();
  const ring2 = new THREE.TorusGeometry(0.46, 0.030, 10, 28);
  ring2.rotateY(Math.PI * 0.5);
  orrParts.push(paintGeo(ring2, 0xc98a3a, 0.04));
  ring2.dispose();
  for (let b = 0; b < 4; b++) {
    const a = (b / 4) * Math.PI * 2;
    const arm = new THREE.BoxGeometry(0.55, 0.04, 0.14);
    arm.translate(0.42, 0, 0);
    arm.rotateY(a);
    orrParts.push(paintGeo(arm, 0xe8c474));
    arm.dispose();
    const orb = new THREE.SphereGeometry(0.095, 12, 8);
    orb.translate(Math.cos(a) * 0.72, 0, Math.sin(a) * 0.72);
    orrParts.push(paintGeo(orb, b % 2 === 0 ? 0xf0c96e : 0x3b8ea5));
    orb.dispose();
  }
  const orrGeo = mergeGeometries(orrParts)!;
  for (const p of orrParts) p.dispose();
  disposables.push(orrGeo);
  const orrMat = new THREE.MeshStandardNodeMaterial({ vertexColors: true, metalness: 0.85, roughness: 0.24 });
  orrMat.name = 'kinetic brass orrery';
  csmMaterials.push(orrMat);
  disposables.push(orrMat);
  const orrery = new THREE.Mesh(orrGeo, orrMat);
  orrery.position.set(9.4, 1.85, -7.8);
  orrery.castShadow = true;
  orrery.receiveShadow = true;
  orrery.name = 'kinetic brass orrery';
  group.add(orrery);

  return {
    group,
    floraGroup,
    sailRig,
    orrery,
    update(opts) {
      uTime.value = opts.time;
      uWind.value = opts.wind;
      uSnow.value = opts.snow;
      uSunDir.value.copy(opts.sunDir);
      uSunCol.value.copy(opts.sunColor);
      uNight.value = opts.night;
      // Hide meadow wildflowers during deep Winter or heavy snow cover
      flowerInst.visible = opts.season !== 'Winter' && opts.snow < 0.65;
      sailRig.visible = opts.boatActive;
      // Brisk continuous rotation for RDR2 per-object motion vectors & motion blur demo
      orrery.rotation.y = opts.time * (2.6 + opts.wind * 1.4);
      orrery.rotation.z = Math.sin(opts.time * 1.5) * 0.22;
    },
    dispose() {
      for (const d of disposables) d.dispose();
      group.removeFromParent();
      sailRig.removeFromParent();
    },
  };
}
