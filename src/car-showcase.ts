/**
 * v1.8.0 — Simple-Model Texturing Showcase & Metamaterial / Retroreflective Sports Car:
 *
 * 1. Texturing Gallery (`textureGallery`, 6 draw calls on the south plaza terrace z = -10.2):
 *    Five clean geometric primitives demonstrating distinct procedural PBR shading models:
 *      - Beveled Cube:     Triplanar 3D domain-warped Carrara marble with mineral speckles & lacquer coat.
 *      - Cylinder:         Radial/brushed anisotropic machined aluminum with fine lathe grooves.
 *      - Torus:            2×2 twill woven carbon fiber with alternating warp/weft highlights + clearcoat.
 *      - Chamfered Prism:  Weathered oxidized verdigris patina copper with curvature-driven bare metal edge wear.
 *      - Pillow Dome:      Diamond-quilted saddle leather with stitched seam recesses & tactile micro-grain.
 *
 * 2. Metamaterial & Retroreflective Sports Coupe (`carExhibit`, 8 draw calls at south-east pad (16.8, -8.8)):
 *    A sculpted low-slung GT / rally coupe combining real-world optical metamaterials & retroreflection:
 *      - Photonic Metamaterial Chameleon Paint: thin-film Bragg structural color flop (emerald → cobalt →
 *        violet → copper-gold grazing) + 3D Voronoi metallic micro-flake sparkle under wet clearcoat.
 *      - Corner-Cube / Glass-Microbead Retroreflection: custom TSL retroreflective BRDF peaking sharply
 *        along dot(V, L)^54 + coaxial headlamp return with diamond-prism cell microstructure on the rally
 *        safety stripes, rear cat's-eye reflectors, license plates, and asphalt bay corner studs!
 *      - 2×2 Twill Carbon-Fiber Aero Kit (front splitter, side skirts, rear diffuser, mirror caps & GT wing).
 *      - Anisotropic Forged 5-Twin-Spoke Alloy Wheels with brake discs, crimson calipers & treaded tires.
 *      - Dichroic-tinted polarized cabin glass + auto-intensifying LED DRL headlights & ruby tail lightbar.
 */
import * as THREE from 'three/webgpu';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import {
  Fn, abs, cameraPosition, clamp, cos, dot, float, floor, fract,
  length, max, min, mix, normalLocal, normalWorld, positionLocal, positionWorld,
  pow, sin, smoothstep, uniform, uv, vec2, vec3,
} from 'three/tsl';
import { PLAZA_TOP } from './world';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type N = any;

export type CarPaintMode = 'metamaterial flop' | 'retro-rally white' | 'liquid obsidian';

/** World-space location of the car's exhibition asphalt pad (also excluded from grass placement). */
export const CAR_PAD = { x: 16.8, z: -8.6, yaw: -0.58, halfW: 2.6, halfL: 4.3, y: 0.14 };

export interface CarShowcaseSystem {
  readonly galleryGroup: THREE.Group;
  readonly carGroup: THREE.Group;
  update(opts: {
    time: number;
    sunDir: THREE.Vector3;
    sunColor: THREE.Color;
    night: number;
    paintMode: CarPaintMode;
    showGallery: boolean;
    showCar: boolean;
  }): void;
  dispose(): void;
}

/** Normalize geometry attributes cleanly before mergeGeometries. */
function prepGeo(src: THREE.BufferGeometry): THREE.BufferGeometry {
  const g = src.index ? src.toNonIndexed() : src.clone();
  if (!g.attributes.normal) g.computeVertexNormals();
  if (!g.attributes.uv) {
    const cnt = g.attributes.position.count;
    g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(cnt * 2), 2));
  }
  for (const k of Object.keys(g.attributes)) {
    if (k !== 'position' && k !== 'normal' && k !== 'uv') g.deleteAttribute(k);
  }
  src.dispose();
  return g;
}

/** Simple deterministic 3D value hash in TSL for procedural flakes, marble & grain. */
const hash31 = Fn(([p]: [N]) => {
  const q: N = fract(p.mul(vec3(0.1031, 0.1030, 0.0973))).toVar();
  q.addAssign(dot(q, q.yzx.add(33.33)));
  return fract(q.x.add(q.y).mul(q.z));
});

const noise3 = Fn(([p]: [N]) => {
  const i = floor(p).toVar();
  const f = fract(p).toVar();
  const u = f.mul(f).mul(vec3(3.0).sub(f.mul(2.0))).toVar();
  const n000 = hash31(i);
  const n100 = hash31(i.add(vec3(1, 0, 0)));
  const n010 = hash31(i.add(vec3(0, 1, 0)));
  const n110 = hash31(i.add(vec3(1, 1, 0)));
  const n001 = hash31(i.add(vec3(0, 0, 1)));
  const n101 = hash31(i.add(vec3(1, 0, 1)));
  const n011 = hash31(i.add(vec3(0, 1, 1)));
  const n111 = hash31(i.add(vec3(1, 1, 1)));
  const nx00 = mix(n000, n100, u.x);
  const nx10 = mix(n010, n110, u.x);
  const nx01 = mix(n001, n101, u.x);
  const nx11 = mix(n011, n111, u.x);
  return mix(mix(nx00, nx10, u.y), mix(nx01, nx11, u.y), u.z);
});

const fbm3 = Fn(([p]: [N]) => {
  const n0 = noise3(p).mul(0.54);
  const n1 = noise3(p.mul(2.07).add(vec3(13.1, 7.4, 3.9))).mul(0.28);
  const n2 = noise3(p.mul(4.19).add(vec3(29.7, 11.2, 17.5))).mul(0.18);
  return n0.add(n1).add(n2);
});

/** Shared 2×2 diagonal twill carbon-fiber weave material (used on both Gallery Torus & Car Aero Kit). */
function makeCarbonFiberMaterial(scale = 26.0): THREE.MeshPhysicalNodeMaterial {
  const mat = new THREE.MeshPhysicalNodeMaterial({
    roughness: 0.24,
    metalness: 0.22,
    clearcoat: 1.0,
    clearcoatRoughness: 0.055,
  });
  mat.name = 'carbon-fiber-twill';

  const weaveCoord = Fn(() => {
    // Triplanar-friendly object-space coordinates so stretched aero parts stay uniformly woven
    const an = abs(normalLocal);
    const p = positionLocal.mul(scale);
    const uvXY = p.xy;
    const uvXZ = p.xz;
    const uvYZ = p.yz;
    const useY = an.y.greaterThan(an.x).and(an.y.greaterThan(an.z));
    const useX = an.x.greaterThan(an.z);
    return useY.select(uvXZ, useX.select(uvYZ, uvXY));
  });

  const twillPattern = Fn(() => {
    const q = weaveCoord().toVar();
    const cell = floor(q);
    const f = fract(q);
    // 2×2 twill stepping: diagonal phase shifts by 1 per row
    const phase = fract(cell.x.add(cell.y).mul(0.25));
    const isWarp = phase.lessThan(0.5);
    const domeU = sin(f.x.mul(3.14159));
    const domeV = sin(f.y.mul(3.14159));
    const fiberSheen = isWarp.select(domeU.mul(0.85).add(0.15), domeV.mul(0.85).add(0.15));
    // View-dependent directional highlight differs between warp & weft tows!
    const V = normalize(cameraPosition.sub(positionWorld));
    const dirBias = abs(dot(V, vec3(0.7, 0.3, 0.65)));
    const contrast = isWarp.select(mix(float(0.62), float(1.18), dirBias), mix(float(1.15), float(0.65), dirBias));
    return vec2(fiberSheen.mul(contrast), isWarp.select(float(0.0), float(1.0)));
  });

  mat.colorNode = Fn(() => {
    const tw = twillPattern();
    const base = mix(vec3(0.022, 0.025, 0.030), vec3(0.13, 0.145, 0.165), clamp(tw.x, 0.0, 1.0));
    return base;
  })();
  mat.roughnessNode = Fn(() => {
    const tw = twillPattern();
    return mix(float(0.38), float(0.16), clamp(tw.x, 0.0, 1.0));
  })();
  return mat;
}

/** Shared brushed anisotropic aluminum material (used on Gallery Cylinder & Car Forged Alloy Wheels). */
function makeBrushedMetalMaterial(tintHex = 0xd6dce4, radial = false): THREE.MeshPhysicalNodeMaterial {
  const tint = new THREE.Color(tintHex);
  const mat = new THREE.MeshPhysicalNodeMaterial({
    metalness: 0.96,
    roughness: 0.26,
    clearcoat: 0.18,
    clearcoatRoughness: 0.2,
  });
  mat.name = radial ? 'brushed-metal-radial' : 'brushed-metal-lathe';
  mat.colorNode = Fn(() => {
    const p = positionLocal;
    const band = radial
      ? sin(length(p.xy).mul(160.0)).mul(0.5).add(0.5)
      : sin(p.y.mul(220.0).add(noise3(vec3(p.x.mul(18.0), p.y.mul(140.0), p.z.mul(18.0))).mul(3.5))).mul(0.5).add(0.5);
    const grain = noise3(vec3(p.x.mul(12.0), p.y.mul(180.0), p.z.mul(12.0)));
    // Anisotropic sheen along brushed grain direction
    const V = normalize(cameraPosition.sub(positionWorld));
    const aniso = pow(float(1.0).sub(abs(dot(V, normalWorld))), float(2.2)).mul(0.16);
    const shade = float(0.84).add(band.mul(0.10)).add(grain.mul(0.08)).add(aniso);
    return vec3(tint.r, tint.g, tint.b).mul(shade);
  })();
  mat.roughnessNode = Fn(() => {
    const p = positionLocal;
    const g = noise3(vec3(p.x.mul(16.0), p.y.mul(190.0), p.z.mul(16.0)));
    return clamp(float(0.18).add(g.mul(0.18)), 0.14, 0.42);
  })();
  return mat;
}

function normalize(v: N): N {
  return v.normalize();
}

/** Build the 5-model Simple-Model Texturing Showcase on the south plaza terrace. */
function buildTexturingGallery(scene: THREE.Scene): {
  group: THREE.Group;
  dispose: () => void;
} {
  const group = new THREE.Group();
  group.name = 'texturing gallery';
  scene.add(group);

  const geos: THREE.BufferGeometry[] = [];
  const mats: THREE.Material[] = [];

  const baseY = PLAZA_TOP;
  const gz = -10.1;

  // Sleek dark-slate gallery plinth (1 draw call)
  const plinthGeo = new THREE.BoxGeometry(7.2, 0.54, 1.12);
  const plinthMat = new THREE.MeshPhysicalNodeMaterial({
    color: 0x3a3e44,
    roughness: 0.62,
    metalness: 0.08,
    clearcoat: 0.12,
  });
  plinthMat.name = 'gallery-plinth';
  const plinth = new THREE.Mesh(plinthGeo, plinthMat);
  plinth.position.set(0, baseY + 0.27, gz);
  plinth.castShadow = true;
  plinth.receiveShadow = true;
  group.add(plinth);
  geos.push(plinthGeo);
  mats.push(plinthMat);

  const topY = baseY + 0.54;

  // 1. Beveled Cube — Triplanar 3D Domain-Warped Carrara Marble
  const cubeShape = new THREE.Shape();
  const s = 0.22, r = 0.04;
  cubeShape.moveTo(-s + r, -s);
  cubeShape.lineTo(s - r, -s); cubeShape.quadraticCurveTo(s, -s, s, -s + r);
  cubeShape.lineTo(s, s - r); cubeShape.quadraticCurveTo(s, s, s - r, s);
  cubeShape.lineTo(-s + r, s); cubeShape.quadraticCurveTo(-s, s, -s, s - r);
  cubeShape.lineTo(-s, -s + r); cubeShape.quadraticCurveTo(-s, -s, -s + r, -s);
  const marbleGeo = new THREE.ExtrudeGeometry(cubeShape, { depth: 0.36, bevelEnabled: true, bevelThickness: 0.04, bevelSize: 0.04, bevelSegments: 4 });
  marbleGeo.center();
  const marbleMat = new THREE.MeshPhysicalNodeMaterial({
    roughness: 0.14,
    metalness: 0.0,
    clearcoat: 0.92,
    clearcoatRoughness: 0.06,
  });
  marbleMat.name = 'tex-carrara-marble';
  marbleMat.colorNode = Fn(() => {
    const p = positionLocal.mul(4.8).toVar();
    const w = fbm3(p.mul(1.15)).toVar();
    const w2 = fbm3(p.mul(2.6).add(vec3(w.mul(3.2)))).toVar();
    const vein = pow(abs(sin(p.x.mul(2.4).add(p.y.mul(1.6)).add(w.mul(6.8)).add(w2.mul(2.4)))), float(0.28));
    const fineVein = pow(abs(sin(p.z.mul(5.2).sub(p.x.mul(3.1)).add(w2.mul(7.5)))), float(0.22));
    const carrara = mix(vec3(0.32, 0.35, 0.40), vec3(0.95, 0.94, 0.91), vein.mul(0.82).add(fineVein.mul(0.18)));
    const warmMineral = mix(carrara, vec3(0.76, 0.68, 0.56), smoothstep(0.72, 0.94, w2).mul(0.35));
    return warmMineral;
  })();
  const marbleMesh = new THREE.Mesh(marbleGeo, marbleMat);
  marbleMesh.position.set(-2.7, topY + 0.24, gz);
  marbleMesh.rotation.y = 0.42;
  marbleMesh.castShadow = true;
  marbleMesh.receiveShadow = true;
  group.add(marbleMesh);
  geos.push(marbleGeo);
  mats.push(marbleMat);

  // 2. Cylinder — Anisotropic Brushed & Machined Aluminum
  const cylGeo = new THREE.CylinderGeometry(0.23, 0.23, 0.46, 40, 1);
  const cylMat = makeBrushedMetalMaterial(0xd8dfe8, false);
  const cylMesh = new THREE.Mesh(cylGeo, cylMat);
  cylMesh.position.set(-1.35, topY + 0.23, gz);
  cylMesh.castShadow = true;
  cylMesh.receiveShadow = true;
  group.add(cylMesh);
  geos.push(cylGeo);
  mats.push(cylMat);

  // 3. Torus — 2×2 Twill Woven Carbon Fiber + Lacquer Clearcoat
  const torGeo = new THREE.TorusGeometry(0.21, 0.095, 24, 48);
  const torMat = makeCarbonFiberMaterial(34.0);
  const torMesh = new THREE.Mesh(torGeo, torMat);
  torMesh.position.set(0.0, topY + 0.31, gz);
  torMesh.rotation.set(0.22, -0.35, 0);
  torMesh.castShadow = true;
  torMesh.receiveShadow = true;
  group.add(torMesh);
  geos.push(torGeo);
  mats.push(torMat);

  // 4. Chamfered Hex Prism — Oxidized Verdigris Copper with Edge Wear
  const hexGeo = new THREE.CylinderGeometry(0.24, 0.26, 0.44, 6, 1);
  const patinaMat = new THREE.MeshPhysicalNodeMaterial({ clearcoat: 0.08 });
  patinaMat.name = 'tex-patina-copper';
  const patinaMask = Fn(() => {
    const p = positionLocal.mul(6.5);
    const n = fbm3(p).toVar();
    // High-curvature rim/edges near top, bottom & hex corners wear down to gleaming copper
    const rimY = smoothstep(0.13, 0.22, abs(positionLocal.y));
    const cornerR = smoothstep(0.19, 0.255, length(positionLocal.xz));
    const edgeWear = clamp(max(rimY, cornerR.mul(0.85)).add(n.sub(0.45).mul(0.55)), 0.0, 1.0);
    return smoothstep(0.42, 0.72, edgeWear);
  });
  patinaMat.colorNode = Fn(() => {
    const wear = patinaMask();
    const verdigris = mix(vec3(0.14, 0.44, 0.37), vec3(0.32, 0.68, 0.56), fbm3(positionLocal.mul(14.0)));
    const copper = vec3(0.84, 0.46, 0.26);
    return mix(verdigris, copper, wear);
  })();
  patinaMat.metalnessNode = Fn(() => mix(float(0.08), float(0.95), patinaMask()))();
  patinaMat.roughnessNode = Fn(() => mix(float(0.84), float(0.20), patinaMask()))();
  const hexMesh = new THREE.Mesh(hexGeo, patinaMat);
  hexMesh.position.set(1.35, topY + 0.22, gz);
  hexMesh.rotation.y = 0.28;
  hexMesh.castShadow = true;
  hexMesh.receiveShadow = true;
  group.add(hexMesh);
  geos.push(hexGeo);
  mats.push(patinaMat);

  // 5. Rounded Dome — Diamond-Quilted Stitched Saddle Leather
  const domeGeo = new THREE.SphereGeometry(0.26, 36, 24);
  domeGeo.scale(1.0, 0.82, 1.0);
  const leatherMat = new THREE.MeshPhysicalNodeMaterial({
    metalness: 0.0,
    sheen: 0.35,
    sheenRoughness: 0.62,
    sheenColor: new THREE.Color(0x9b6640),
  });
  leatherMat.name = 'tex-quilted-leather';
  const quiltSeam = Fn(() => {
    const u = uv().mul(vec2(16.0, 10.0));
    // 45° rotated diamond lattice
    const d1 = abs(fract(u.x.add(u.y)).sub(0.5)).mul(2.0);
    const d2 = abs(fract(u.x.sub(u.y)).sub(0.5)).mul(2.0);
    const edge = min(d1, d2);
    const puff = smoothstep(0.0, 0.26, edge);
    // Dashed saddle stitch right beside each quilted seam
    const stitchDash = smoothstep(0.35, 0.65, sin(u.x.add(u.y).mul(24.0)).mul(0.5).add(0.5));
    const isStitch = smoothstep(0.09, 0.04, edge).mul(smoothstep(0.015, 0.035, edge)).mul(stitchDash);
    return vec2(puff, isStitch);
  });
  leatherMat.colorNode = Fn(() => {
    const q = quiltSeam();
    const grain = fbm3(positionLocal.mul(52.0));
    const leatherBase = mix(vec3(0.26, 0.12, 0.055), vec3(0.46, 0.23, 0.11), q.x.mul(0.75).add(grain.mul(0.25)));
    const threadCol = vec3(0.86, 0.75, 0.56);
    return mix(leatherBase, threadCol, q.y.mul(0.88));
  })();
  leatherMat.roughnessNode = Fn(() => {
    const q = quiltSeam();
    const grain = fbm3(positionLocal.mul(60.0));
    return clamp(mix(float(0.86), float(0.42), q.x).add(grain.mul(0.12)), 0.34, 0.92);
  })();
  const domeMesh = new THREE.Mesh(domeGeo, leatherMat);
  domeMesh.position.set(2.7, topY + 0.20, gz);
  domeMesh.castShadow = true;
  domeMesh.receiveShadow = true;
  group.add(domeMesh);
  geos.push(domeGeo);
  mats.push(leatherMat);

  return {
    group,
    dispose() {
      scene.remove(group);
      for (const g of geos) g.dispose();
      for (const m of mats) m.dispose();
    },
  };
}

/** Build the sculpted GT / Rally Sports Coupe combining Metamaterial Chameleon Paint & Optical Retroreflection. */
function buildMetamaterialCar(scene: THREE.Scene): {
  group: THREE.Group;
  uniforms: {
    uSunDir: { value: THREE.Vector3 };
    uSunCol: { value: THREE.Color };
    uNight: { value: number };
    uPaintMode: { value: number };
  };
  dispose: () => void;
} {
  const group = new THREE.Group();
  group.name = 'metamaterial sports car';
  group.position.set(CAR_PAD.x, CAR_PAD.y, CAR_PAD.z);
  group.rotation.y = CAR_PAD.yaw;
  scene.add(group);

  const geos: THREE.BufferGeometry[] = [];
  const mats: THREE.Material[] = [];

  const uSunDir = uniform(new THREE.Vector3(0.5, 0.3, 0.8));
  const uSunCol = uniform(new THREE.Color(1.0, 0.88, 0.72));
  const uNight = uniform(0.0);
  const uPaintMode = uniform(0.0); // 0 = metamaterial flop, 1 = retro-rally white, 2 = liquid obsidian

  // ---- 1. Exhibition Asphalt Pad + Painted Bay Lines (1 draw call)
  const padGeo = new THREE.BoxGeometry(CAR_PAD.halfW * 2, 0.14, CAR_PAD.halfL * 2);
  const padMat = new THREE.MeshPhysicalNodeMaterial({ roughness: 0.78, metalness: 0.02 });
  padMat.name = 'car-asphalt-pad';
  padMat.colorNode = Fn(() => {
    const p = positionLocal;
    const agg = fbm3(p.mul(14.0));
    const fine = hash31(floor(p.mul(64.0)));
    const asp = vec3(0.09, 0.095, 0.105).add(vec3(agg.mul(0.045).add(fine.mul(0.025))));
    // Crisp painted white parking bay border lines on top face
    const ax = abs(p.x), az = abs(p.z);
    const borderX = smoothstep(2.22, 2.24, ax).mul(smoothstep(2.38, 2.36, ax)).mul(smoothstep(3.98, 3.94, az));
    const borderZ = smoothstep(3.82, 3.84, az).mul(smoothstep(3.98, 3.96, az)).mul(smoothstep(2.38, 2.34, ax));
    const lineMask = max(borderX, borderZ).mul(smoothstep(0.05, 0.068, p.y));
    return mix(asp, vec3(0.84, 0.86, 0.88), lineMask.mul(0.85));
  })();
  const padMesh = new THREE.Mesh(padGeo, padMat);
  padMesh.position.y = -0.07;
  padMesh.receiveShadow = true;
  group.add(padMesh);
  geos.push(padGeo);
  mats.push(padMat);

  // ---- 2. Sculpted GT Coupe Bodywork — Photonic Metamaterial Chameleon Paint + 3D Metallic Flakes (1 draw call)
  // Profiled side silhouette extruded cleanly across width, plus sculpted flared fenders, hood bulge & greenhouse shoulders
  const bodyParts: THREE.BufferGeometry[] = [];

  // Main GT fastback side profile (in local YZ plane: +Z = front nose, -Z = rear tail)
  const sideShape = new THREE.Shape();
  sideShape.moveTo(-2.14, 0.28);  // Rear lower valence
  sideShape.lineTo(-2.18, 0.68);  // Rear bumper / tail fascia
  sideShape.lineTo(-2.06, 0.88);  // Rear deck edge
  sideShape.lineTo(-1.32, 0.94);  // Rear haunch shoulder
  sideShape.lineTo(-0.56, 1.24);  // Fastback roof peak
  sideShape.lineTo(0.28, 1.23);   // Front windshield header
  sideShape.lineTo(0.86, 0.88);   // Base of windshield / cowl
  sideShape.lineTo(1.78, 0.74);   // Sloped sculpted hood
  sideShape.lineTo(2.14, 0.56);   // Nose peak
  sideShape.lineTo(2.18, 0.30);   // Front lower air dam
  sideShape.lineTo(1.88, 0.24);   // Front chin
  sideShape.lineTo(-1.88, 0.24);  // Underbody sill
  sideShape.closePath();

  const coreExtrude = new THREE.ExtrudeGeometry(sideShape, {
    depth: 1.56,
    bevelEnabled: true,
    bevelThickness: 0.14,
    bevelSize: 0.09,
    bevelSegments: 5,
  });
  // ExtrudeGeometry extrudes along +Z from an XY shape; rotate Y by -PI/2 so shape X -> +Z (car length) and extrude Z -> X (width)
  coreExtrude.translate(0, 0, -0.78);
  coreExtrude.rotateY(-Math.PI * 0.5);
  bodyParts.push(prepGeo(coreExtrude));

  // Sculpted wide fender haunches over all 4 wheels (gives muscular sports-car stance!)
  for (const sx of [-1, 1]) {
    for (const wz of [1.34, -1.32]) {
      const arch = new THREE.CylinderGeometry(0.45, 0.47, 0.28, 20, 1, false, 0, Math.PI);
      arch.rotateZ(Math.PI * 0.5);
      arch.scale(1.0, 0.92, 1.18);
      arch.translate(sx * 0.84, 0.42, wz);
      bodyParts.push(prepGeo(arch));
    }
    // Side rocker / door sculpt rib
    const sill = new THREE.BoxGeometry(0.16, 0.24, 1.85);
    sill.translate(sx * 0.88, 0.38, 0.02);
    bodyParts.push(prepGeo(sill));
  }

  // Sculpted hood power-dome
  const hoodDome = new THREE.BoxGeometry(0.96, 0.12, 1.18);
  hoodDome.rotateX(0.11);
  hoodDome.translate(0, 0.83, 1.32);
  bodyParts.push(prepGeo(hoodDome));

  const bodyGeo = mergeGeometries(bodyParts)!;
  for (const g of bodyParts) g.dispose();

  const bodyMat = new THREE.MeshPhysicalNodeMaterial({
    metalness: 0.84,
    roughness: 0.16,
    clearcoat: 1.0,
    clearcoatRoughness: 0.04,
    iridescence: 0.85,
    iridescenceIOR: 1.48,
    iridescenceThicknessRange: [240, 620],
  });
  bodyMat.name = 'car-metamaterial-paint';

  // Metamaterial structural color flop (angle-dependent Bragg thin-film shift) + 3D Voronoi metallic flake sparkle!
  bodyMat.colorNode = Fn(() => {
    const V = normalize(cameraPosition.sub(positionWorld));
    const Nn = normalize(normalWorld);
    const ndv = clamp(dot(Nn, V), 0.0, 1.0).toVar();
    const fres = pow(float(1.0).sub(ndv), float(1.75)).toVar();

    // Photonic thin-film structural color sweep: emerald-teal -> electric cobalt -> royal violet -> copper-gold grazing
    const cCore = vec3(0.02, 0.44, 0.42);    // Head-on morpho emerald-teal
    const cMid = vec3(0.06, 0.20, 0.72);     // Mid-angle photonic cobalt
    const cEdge = vec3(0.56, 0.12, 0.64);    // Oblique royal violet
    const cGraze = vec3(0.88, 0.46, 0.12);   // Grazing copper-gold interference rim
    const flop01 = mix(cCore, cMid, smoothstep(0.05, 0.42, fres));
    const flop02 = mix(flop01, cEdge, smoothstep(0.38, 0.72, fres));
    const metaPaint = mix(flop02, cGraze, smoothstep(0.68, 0.96, fres));

    // Mode 1: pearl rally white with subtle cyan-gold interference sheen
    const rallyWhite = mix(vec3(0.88, 0.90, 0.92), vec3(0.76, 0.88, 0.98), fres.mul(0.55));
    // Mode 2: liquid obsidian dark metallic with emerald-violet edge flip
    const obsidian = mix(vec3(0.025, 0.028, 0.036), vec3(0.14, 0.22, 0.34), fres.mul(0.85));

    const isWhite = uPaintMode.greaterThan(0.5).and(uPaintMode.lessThan(1.5));
    const isObs = uPaintMode.greaterThan(1.5);
    const basePaint = isObs.select(obsidian, isWhite.select(rallyWhite, metaPaint));

    // 3D metallic micro-flake sparkle (discrete cell-hashed normals catching sun & grazing highlights)
    const flakeCell = floor(positionLocal.mul(95.0));
    const fh: N = hash31(flakeCell);
    const fh2: N = hash31(flakeCell.add(vec3(17.3, 41.9, 9.1)));
    const sparkleDir = normalize(vec3(fh.sub(0.5), fh2.sub(0.5), float(0.85)));
    const H = normalize(V.add(normalize(uSunDir)));
    const glint = pow(max(dot(normalize(Nn.add(sparkleDir.mul(0.28))), H), float(0.0)), float(42.0));
    const flakeSparkle = smoothstep(0.55, 0.98, fh).mul(glint).mul(0.95);
    const flakeTint = isWhite.select(vec3(0.95, 0.98, 1.0), mix(vec3(0.35, 0.95, 0.85), vec3(1.0, 0.75, 0.35), fres));

    return basePaint.add(flakeTint.mul(flakeSparkle));
  })();

  const bodyMesh = new THREE.Mesh(bodyGeo, bodyMat);
  bodyMesh.castShadow = true;
  bodyMesh.receiveShadow = true;
  group.add(bodyMesh);
  geos.push(bodyGeo);
  mats.push(bodyMat);

  // ---- 3. Tinted Polarized Dichroic Cabin Glass (windshield, side windows, rear fastback glass — 1 draw call)
  const glassParts: THREE.BufferGeometry[] = [];
  // Windshield pane (sits cleanly flush-proud over the beveled cowl-to-roof slope)
  const wshield = new THREE.BoxGeometry(1.52, 0.05, 0.80);
  wshield.rotateX(0.52);
  wshield.translate(0, 1.12, 0.64);
  glassParts.push(prepGeo(wshield));
  // Rear fastback louvered window
  const rglass = new THREE.BoxGeometry(1.48, 0.05, 0.90);
  rglass.rotateX(-0.36);
  rglass.translate(0, 1.14, -1.00);
  glassParts.push(prepGeo(rglass));
  // Side greenhouse windows (proud of the side body bevel so dark polarized glass reads crisply)
  for (const sx of [-1, 1]) {
    const swin = new THREE.BoxGeometry(0.05, 0.28, 1.24);
    swin.rotateZ(sx * 0.16);
    swin.translate(sx * 0.91, 1.07, -0.14);
    glassParts.push(prepGeo(swin));
  }
  const glassGeo = mergeGeometries(glassParts)!;
  for (const g of glassParts) g.dispose();

  const glassMat = new THREE.MeshPhysicalNodeMaterial({
    color: 0x09131d,
    roughness: 0.05,
    metalness: 0.15,
    clearcoat: 1.0,
    clearcoatRoughness: 0.03,
    iridescence: 0.55,
    iridescenceIOR: 1.38,
  });
  glassMat.name = 'car-cabin-glass';
  const glassMesh = new THREE.Mesh(glassGeo, glassMat);
  glassMesh.castShadow = false;
  group.add(glassMesh);
  geos.push(glassGeo);
  mats.push(glassMat);

  // ---- 4. 2×2 Twill Carbon-Fiber Aero Kit (front splitter, side skirts, rear diffuser, mirror stalks & GT wing — 1 draw call)
  const aeroParts: THREE.BufferGeometry[] = [];
  // Front splitter
  const splitter = new THREE.BoxGeometry(1.94, 0.055, 0.56);
  splitter.translate(0, 0.21, 2.02);
  aeroParts.push(prepGeo(splitter));
  // Side aero skirts
  for (const sx of [-1, 1]) {
    const skirt = new THREE.BoxGeometry(0.18, 0.06, 2.10);
    skirt.translate(sx * 0.94, 0.21, 0.02);
    aeroParts.push(prepGeo(skirt));
    // Aero side mirrors
    const mir = new THREE.BoxGeometry(0.22, 0.10, 0.14);
    mir.translate(sx * 0.96, 0.92, 0.56);
    aeroParts.push(prepGeo(mir));
  }
  // Rear diffuser + vertical strakes
  const diff = new THREE.BoxGeometry(1.80, 0.16, 0.42);
  diff.translate(0, 0.25, -2.06);
  aeroParts.push(prepGeo(diff));
  for (const fx of [-0.55, -0.18, 0.18, 0.55]) {
    const fin = new THREE.BoxGeometry(0.035, 0.17, 0.46);
    fin.translate(fx, 0.22, -2.10);
    aeroParts.push(prepGeo(fin));
  }
  // GT Swan-Neck Rear Wing + Endplates
  const wingBlade = new THREE.BoxGeometry(1.88, 0.05, 0.34);
  wingBlade.rotateX(-0.14);
  wingBlade.translate(0, 1.18, -2.02);
  aeroParts.push(prepGeo(wingBlade));
  for (const sx of [-1, 1]) {
    const pylon = new THREE.BoxGeometry(0.045, 0.34, 0.22);
    pylon.translate(sx * 0.54, 1.00, -1.96);
    aeroParts.push(prepGeo(pylon));
    const endp = new THREE.BoxGeometry(0.035, 0.24, 0.44);
    endp.translate(sx * 0.95, 1.18, -2.02);
    aeroParts.push(prepGeo(endp));
  }
  // Front air-intake grille recess
  const grille = new THREE.BoxGeometry(1.32, 0.22, 0.10);
  grille.translate(0, 0.38, 2.18);
  aeroParts.push(prepGeo(grille));

  const aeroGeo = mergeGeometries(aeroParts)!;
  for (const g of aeroParts) g.dispose();
  const aeroMat = makeCarbonFiberMaterial(24.0);
  const aeroMesh = new THREE.Mesh(aeroGeo, aeroMat);
  aeroMesh.castShadow = true;
  aeroMesh.receiveShadow = true;
  group.add(aeroMesh);
  geos.push(aeroGeo);
  mats.push(aeroMat);

  // ---- 5. Optical Retroreflective Stripes, Safety Chevrons, Cat's-Eye Reflectors, Plates & Bay Studs (1 draw call!)
  // Uses true corner-cube / glass-microbead retroreflective BRDF:
  //   - Backscatter lobe pow(max(dot(V, L_sun), 0), 54) returning sunlight straight back to viewer
  //   - Coaxial camera-headlamp return pow(max(dot(N, V), 0), 0.7) modulated by diamond-prism micro-cells!
  const retroParts: THREE.BufferGeometry[] = [];
  // Side high-visibility rally racing stripes along both doors
  for (const sx of [-1, 1]) {
    const stripe = new THREE.BoxGeometry(0.025, 0.11, 2.02);
    stripe.translate(sx * 0.97, 0.46, 0.02);
    retroParts.push(prepGeo(stripe));
    // Side amber marker reflectors near front & rear wheel arches
    const fMark = new THREE.BoxGeometry(0.028, 0.055, 0.16);
    fMark.translate(sx * 0.98, 0.48, 1.84);
    retroParts.push(prepGeo(fMark));
  }
  // Hood & roof center retroreflective twin rally stripes
  for (const sx of [-0.14, 0.14]) {
    const hStripe = new THREE.BoxGeometry(0.085, 0.016, 1.16);
    hStripe.rotateX(0.11);
    hStripe.translate(sx, 0.90, 1.33);
    retroParts.push(prepGeo(hStripe));
  }
  // Rear bumper crimson/amber cat's-eye reflector bars + rear & front retroreflective license plates (proud of body bevels)
  for (const sx of [-0.66, 0.66]) {
    const rRefl = new THREE.BoxGeometry(0.36, 0.068, 0.036);
    rRefl.translate(sx, 0.44, -2.33);
    retroParts.push(prepGeo(rRefl));
  }
  const rearPlate = new THREE.BoxGeometry(0.48, 0.145, 0.032);
  rearPlate.translate(0, 0.48, -2.33);
  retroParts.push(prepGeo(rearPlate));
  const frontPlate = new THREE.BoxGeometry(0.46, 0.135, 0.032);
  frontPlate.translate(0, 0.36, 2.33);
  retroParts.push(prepGeo(frontPlate));
  // 4 retroreflective highway cat's-eye road studs marking the exhibition bay corners!
  for (const sx of [-2.28, 2.28]) {
    for (const sz of [-3.88, 3.88]) {
      const stud = new THREE.BoxGeometry(0.16, 0.045, 0.16);
      stud.translate(sx, 0.022, sz);
      retroParts.push(prepGeo(stud));
    }
  }

  const retroGeo = mergeGeometries(retroParts)!;
  for (const g of retroParts) g.dispose();

  const retroMat = new THREE.MeshPhysicalNodeMaterial({
    roughness: 0.18,
    metalness: 0.15,
    clearcoat: 1.0,
    clearcoatRoughness: 0.05,
  });
  retroMat.name = 'car-retroreflective-optics';

  const retroEval = Fn(() => {
    const V = normalize(cameraPosition.sub(positionWorld));
    const Nn = normalize(normalWorld);
    const L = normalize(uSunDir);
    const ndv = max(dot(Nn, V), float(0.0)).toVar();
    // 1. Prismatic diamond corner-cube micro-lattice (visible close-up like 3M Scotchlite tape!)
    const pCell = positionLocal.mul(48.0);
    const px = abs(fract(pCell.x.add(pCell.z)).sub(0.5)).mul(2.0);
    const py = abs(fract(pCell.y.sub(pCell.z)).sub(0.5)).mul(2.0);
    const prismFacet = float(0.72).add(smoothstep(0.1, 0.85, max(px, py)).mul(0.55));
    // 2. Solar opposition-surge retroreflection: peaks intensely when sun is behind camera (dot(V, L) -> 1)!
    const sunAlign = max(dot(V, L), float(0.0));
    const solarRetro = pow(sunAlign, float(48.0)).mul(max(dot(Nn, L), float(0.0))).mul(6.5);
    // 3. Coaxial headlamp / camera-axis retroreflection: cat's-eye return up to ~68° incidence (dramatic at dusk/night!)
    const camDist = length(cameraPosition.sub(positionWorld));
    const headlampAtten = float(1.0).div(float(1.0).add(camDist.mul(camDist).mul(0.008)));
    const coaxEnvelope = smoothstep(0.18, 0.72, ndv).mul(pow(ndv, float(0.55)));
    const nightBoost = mix(float(0.95), float(2.8), uNight);
    const coaxRetro = coaxEnvelope.mul(headlampAtten).mul(nightBoost).mul(1.65);

    // Colour-code by position on car: crimson rear bumper cat's-eyes, bright silver-white plates, safety-amber side/bay chevrons
    const isRearRed = positionLocal.z.lessThan(-2.1).and(abs(positionLocal.x).greaterThan(0.32));
    const isPlate = abs(positionLocal.x).lessThan(0.28).and(abs(positionLocal.z).greaterThan(2.0));
    const isBayStud = positionLocal.y.lessThan(0.12);
    const chevron = fract(positionLocal.z.mul(4.5).add(positionLocal.y.mul(4.5))).lessThan(0.5);
    const stripeTint = chevron.select(vec3(1.0, 0.76, 0.14), vec3(0.96, 0.98, 1.0));
    const baseCol = isRearRed.select(
      vec3(1.0, 0.10, 0.08),
      isPlate.select(vec3(0.94, 0.97, 1.0), isBayStud.select(vec3(1.0, 0.70, 0.10), stripeTint)),
    );
    const retroEnergy = coaxRetro.add(solarRetro).mul(prismFacet);
    return vec3(baseCol.r.mul(retroEnergy), baseCol.g.mul(retroEnergy), baseCol.b.mul(retroEnergy));
  });

  retroMat.colorNode = Fn(() => {
    const isRearRed = positionLocal.z.lessThan(-2.1).and(abs(positionLocal.x).greaterThan(0.32));
    const isPlate = abs(positionLocal.x).lessThan(0.28).and(abs(positionLocal.z).greaterThan(2.0));
    return isRearRed.select(vec3(0.68, 0.06, 0.05), isPlate.select(vec3(0.84, 0.87, 0.90), vec3(0.92, 0.72, 0.16)));
  })();
  retroMat.emissiveNode = retroEval();

  const retroMesh = new THREE.Mesh(retroGeo, retroMat);
  retroMesh.receiveShadow = true;
  group.add(retroMesh);
  geos.push(retroGeo);
  mats.push(retroMat);

  // ---- 6. Four Treaded Rubber Tires (1 draw call)
  const tireParts: THREE.BufferGeometry[] = [];
  const wheelCoords: [number, number][] = [
    [-0.90, 1.34], [0.90, 1.34],
    [-0.90, -1.32], [0.90, -1.32],
  ];
  for (const [wx, wz] of wheelCoords) {
    const tire = new THREE.CylinderGeometry(0.355, 0.355, 0.27, 28);
    tire.rotateZ(Math.PI * 0.5);
    tire.translate(wx, 0.355, wz);
    tireParts.push(prepGeo(tire));
  }
  const tireGeo = mergeGeometries(tireParts)!;
  for (const g of tireParts) g.dispose();
  const tireMat = new THREE.MeshPhysicalNodeMaterial({
    color: 0x16181c,
    roughness: 0.88,
    metalness: 0.02,
  });
  tireMat.name = 'car-tires';
  const tireMesh = new THREE.Mesh(tireGeo, tireMat);
  tireMesh.castShadow = true;
  tireMesh.receiveShadow = true;
  group.add(tireMesh);
  geos.push(tireGeo);
  mats.push(tireMat);

  // ---- 7. Anisotropic Forged 5-Spoke Alloy Wheels + Brake Discs (proud of tire outer face — 1 draw call)
  const rimParts: THREE.BufferGeometry[] = [];
  for (const [wx, wz] of wheelCoords) {
    const sign = Math.sign(wx);
    // Outer alloy barrel ring
    const lip = new THREE.TorusGeometry(0.245, 0.030, 10, 28);
    lip.rotateY(Math.PI * 0.5);
    lip.translate(wx + sign * 0.136, 0.355, wz);
    rimParts.push(prepGeo(lip));
    // Center hub + ventilated brake disc
    const hub = new THREE.CylinderGeometry(0.072, 0.072, 0.30, 16);
    hub.rotateZ(Math.PI * 0.5);
    hub.translate(wx + sign * 0.015, 0.355, wz);
    rimParts.push(prepGeo(hub));
    const disc = new THREE.CylinderGeometry(0.215, 0.215, 0.03, 20);
    disc.rotateZ(Math.PI * 0.5);
    disc.translate(wx + sign * 0.122, 0.355, wz);
    rimParts.push(prepGeo(disc));
    // 5 twin-spokes cleanly visible on outer wheel face
    for (let sp = 0; sp < 5; sp++) {
      const ang = (sp / 5) * Math.PI * 2;
      const spoke = new THREE.BoxGeometry(0.032, 0.24, 0.036);
      spoke.translate(0, 0.12, 0);
      spoke.rotateX(ang);
      spoke.translate(wx + sign * 0.142, 0.355, wz);
      rimParts.push(prepGeo(spoke));
    }
  }
  const rimGeo = mergeGeometries(rimParts)!;
  for (const g of rimParts) g.dispose();
  const rimMat = makeBrushedMetalMaterial(0xdbe2ec, true);
  const rimMesh = new THREE.Mesh(rimGeo, rimMat);
  rimMesh.castShadow = true;
  group.add(rimMesh);
  geos.push(rimGeo);
  mats.push(rimMat);

  // ---- 8. Glowing LED DRL Headlights, Ruby Tail Lightbar & Crimson Brake Calipers (1 draw call!)
  const ledParts: THREE.BufferGeometry[] = [];
  // Front crisp white-blue LED DRL blades (proud of nose bevel)
  for (const sx of [-0.66, 0.66]) {
    const drl = new THREE.BoxGeometry(0.40, 0.085, 0.08);
    drl.rotateY(sx * -0.22);
    drl.translate(sx, 0.58, 2.27);
    ledParts.push(prepGeo(drl));
  }
  // Full-width sculpted ruby LED tail lightbar (proud of rear bevel)
  const tailBar = new THREE.BoxGeometry(1.72, 0.095, 0.065);
  tailBar.translate(0, 0.72, -2.31);
  ledParts.push(prepGeo(tailBar));
  // Crimson brake calipers tucked right behind outer spokes
  for (const [wx, wz] of wheelCoords) {
    const sign = Math.sign(wx);
    const cal = new THREE.BoxGeometry(0.055, 0.12, 0.09);
    cal.translate(wx + sign * 0.132, 0.39, wz - Math.sign(wz) * 0.14);
    ledParts.push(prepGeo(cal));
  }
  const ledGeo = mergeGeometries(ledParts)!;
  for (const g of ledParts) g.dispose();

  const ledMat = new THREE.MeshPhysicalNodeMaterial({
    roughness: 0.15,
    metalness: 0.1,
    clearcoat: 1.0,
  });
  ledMat.name = 'car-leds-calipers';
  ledMat.colorNode = Fn(() => {
    const isFront = positionLocal.z.greaterThan(1.7);
    const isRear = positionLocal.z.lessThan(-1.8);
    return isFront.select(vec3(0.92, 0.96, 1.0), isRear.select(vec3(0.95, 0.08, 0.06), vec3(0.84, 0.08, 0.06)));
  })();
  ledMat.emissiveNode = Fn(() => {
    const isFront = positionLocal.z.greaterThan(1.7);
    const isRear = positionLocal.z.lessThan(-1.8);
    const boost = mix(float(2.2), float(6.5), uNight);
    return isFront.select(
      vec3(0.82, 0.93, 1.0).mul(boost),
      isRear.select(vec3(1.0, 0.07, 0.05).mul(boost.mul(0.85)), vec3(0.0)),
    );
  })();
  const ledMesh = new THREE.Mesh(ledGeo, ledMat);
  group.add(ledMesh);
  geos.push(ledGeo);
  mats.push(ledMat);

  return {
    group,
    uniforms: { uSunDir, uSunCol, uNight, uPaintMode },
    dispose() {
      scene.remove(group);
      for (const g of geos) g.dispose();
      for (const m of mats) m.dispose();
    },
  };
}

export function buildCarShowcase(scene: THREE.Scene): CarShowcaseSystem {
  const gallery = buildTexturingGallery(scene);
  const car = buildMetamaterialCar(scene);
  return {
    galleryGroup: gallery.group,
    carGroup: car.group,
    update(opts) {
      gallery.group.visible = opts.showGallery;
      car.group.visible = opts.showCar;
      if (opts.showCar) {
        car.uniforms.uSunDir.value.copy(opts.sunDir);
        car.uniforms.uSunCol.value.copy(opts.sunColor);
        car.uniforms.uNight.value = opts.night;
        car.uniforms.uPaintMode.value = opts.paintMode === 'retro-rally white' ? 1 : opts.paintMode === 'liquid obsidian' ? 2 : 0;
      }
    },
    dispose() {
      gallery.dispose();
      car.dispose();
    },
  };
}
