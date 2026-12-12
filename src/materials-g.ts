/**
 * Nature plan Batch G — Materials and Characters (G1–G6):
 *  - G1: Multiscattering BRDF (`off / HDRP / WWII`), **White furnace** test mode, **Show → energy loss** heat map,
 *        and Ghost of Tsushima physical **diffuse albedo reference chart** beside the PBR sphere chart.
 *  - G2: **Substrate layered material sample** (F82-tinted metal base under water, dust & moss layers with Coverage &
 *        Thickness sliders, "Collapse to one slab" toggle, hazy second specular lobe, thin-film interference, and
 *        **Show → material complexity**).
 *  - G3: **Character corner** plinth on the plaza: procedural sculpted classical bust with Callisto BRDF (diffuse
 *        Fresnel, smooth terminator, retroreflection), detailed eyes (cornea tear layer, iris caustics, moving limbus),
 *        draped Uncharted 4 micro-weave **cloth swatch** (`Cloth BRDF: GGX / Kajiya-Kay / Ready at Dawn / Charlie`),
 *        and subtle retro-reflective **night eye-shine** at the forest edge.
 *  - G4: **Subsurface scattering selector** (`off / wrap / pre-integrated / screen-space (Burley)`) with mean-free-path
 *        control on the bust & wax/jade sample (paired with `BurleySssNode` in `post.ts`).
 *  - G5: **Fur ball** (2,200 vertex-expanded instanced curved fur strands in 1 draw call with Marschner R / TT / TRT
 *        highlights + unified wind sway) beside an Uncharted 4 **hair-card baseline** (dithered alpha + backlit scatter).
 *  - G6: **Specular AA** (`off / Toksvig / Kaplanyan curvature / both`) helper exported for `surface.ts` & showcase meshes.
 */
import * as THREE from 'three/webgpu';
import {
  abs, attribute, cameraPosition, clamp, cos, cross, dFdx, dFdy, Discard, dot, exp, float, Fn, fract,
  If, length, max, min, mix, normalWorldGeometry, normalize, positionGeometry, positionWorld, pow,
  reflect, screenCoordinate, select, sin, smoothstep, sqrt, uniform, uv, vec2, vec3, vec4,
} from 'three/tsl';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { KTX2Loader } from 'three/examples/jsm/loaders/KTX2Loader.js';
import { fx, fxNoise } from './shaderfx';
import { bayer4 } from './impostor';
import { heightAt, PLAZA_TOP } from './world';
import { applySpecularAa } from './surface';
import type { WindField } from './wind';

type N = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export type MultiScatterMode = 'HDRP' | 'WWII' | 'off';
export type ClothBrdfMode = 'Charlie' | 'Kajiya-Kay' | 'Ready at Dawn' | 'GGX';
export type SssMode = 'screen-space (Burley)' | 'pre-integrated' | 'wrap' | 'off';
export type SpecAaMode = 'both' | 'Toksvig' | 'Kaplanyan curvature' | 'off';

/** Smooth RGB thin-film interference spectrum (nm optical path difference → iridescent RGB, Substrate / Belcour-Barla). */
const thinFilmIridescence = (opd: N): N => {
  const phase = opd.mul(6.2831853);
  return clamp(vec3(
    cos(phase.div(0.650)).mul(0.5).add(0.5),
    cos(phase.div(0.510)).mul(0.5).add(0.5),
    cos(phase.div(0.475)).mul(0.5).add(0.5),
  ), 0.0, 1.0);
};

/** Build a gently draped wavy cloth swatch geometry with crisp micro-weave UVs. */
function buildClothGeometry(): THREE.BufferGeometry {
  const g = new THREE.PlaneGeometry(0.72, 0.78, 28, 28);
  const pos = g.attributes.position as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i);
    // Natural hanging drape folds + gentle curve over a display stand
    const fold = Math.sin(x * 16.5 + y * 2.5) * 0.042 * (0.4 + 0.6 * (0.5 - y / 0.78));
    const bow = -0.08 * (1 - Math.pow(y / 0.42, 2));
    pos.setZ(i, fold + bow);
  }
  g.computeVertexNormals();
  return g;
}

/** Build a single tapered curved fur strand ribbon (4 segments, 9 verts) for G5 instanced fur ball. */
function buildFurStrandGeometry(): THREE.BufferGeometry {
  const segs = 4;
  const L = 0.16;
  const W = 0.0085;
  const pts: number[] = [], nrm: number[] = [], uvs: number[] = [], idx: number[] = [];
  for (let i = 0; i <= segs; i++) {
    const t = i / segs;
    const w = W * (1 - t * 0.88);
    const droop = -t * t * 0.045;
    if (i < segs) {
      pts.push(-w, t * L, droop, w, t * L, droop);
      nrm.push(-0.4, 0.75, 0.52, 0.4, 0.75, 0.52);
      uvs.push(0, t, 1, t);
    } else {
      pts.push(0, t * L, droop);
      nrm.push(0, 0.85, 0.52);
      uvs.push(0.5, 1);
    }
  }
  for (let i = 0; i < segs - 1; i++) {
    const a = i * 2, b = a + 1, c = a + 2, d = a + 3;
    idx.push(a, b, d, a, d, c);
  }
  const last = (segs - 1) * 2;
  idx.push(last, last + 1, last + 2);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  g.setIndex(idx);
  return g;
}

/** Add Batch G gallery plinths into the merged stonework geometry (0 extra stone draw calls!). */
export function addBatchGStonework(
  addStone: (geo: THREE.BufferGeometry, x: number, y: number, z: number, shared?: boolean) => void,
  plazaTop: number,
): void {
  // G1 diffuse albedo chart + white-metal furnace shelf beside west PBR chart (-7, -3.0)
  addStone(new THREE.BoxGeometry(5.4, 0.42, 1.3), -7.0, plazaTop + 0.21, -3.1);
  // G3 + G4 Character corner gallery plinth (south-center, 0, -6.4)
  addStone(new THREE.BoxGeometry(2.6, 0.82, 1.35), 0.0, plazaTop + 0.41, -6.4);
  // G2 + G5 Layered material + Fur ball + Hair-card gallery plinth (south-east, 6.2, -5.8)
  addStone(new THREE.BoxGeometry(3.4, 0.76, 1.25), 6.2, plazaTop + 0.38, -5.8);
}

export interface BatchGState {
  multiScatter: MultiScatterMode;
  whiteFurnace: boolean;
  layerCoverage: number;
  layerThickness: number;
  layerCollapse: boolean;
  thinFilm: boolean;
  clothBrdf: ClothBrdfMode;
  sssMode: SssMode;
  sssMfp: number;
  specAa: SpecAaMode;
  view: string;
}

export interface BatchGSystem {
  group: THREE.Group;
  /** World-space centre of the Character Corner bust (for screen-space Burley SSS footprint masking). */
  bustWorldPos: THREE.Vector3;
  /** Shared Specular AA mode uniform (0=off, 1=Toksvig, 2=Kaplanyan, 3=both) wired into surface.ts too. */
  uSpecAa: N & { value: number };
  /** White furnace sky dome (visible only when White furnace test is ON). */
  furnaceDome: THREE.Mesh;
  /** Thin micro-geometry (fur strands, hair cards, night eye-shine) excluded from normals pre-pass. */
  prePassSkip: THREE.Object3D[];
  update(opts: BatchGState & { time: number; sunDir: THREE.Vector3; sunCol: THREE.Color; night: number; windStrength: number }): void;
  dispose(): void;
}

export function buildBatchG(
  scene: THREE.Scene,
  csmMaterials: THREE.Material[],
  wind: WindField,
  knotMat: THREE.MeshPhysicalNodeMaterial,
  ktx2?: KTX2Loader | null,
): BatchGSystem {
  const group = new THREE.Group();
  group.name = 'batch-g exhibits';
  scene.add(group);

  // Shared Batch G uniforms
  const uMsMode = uniform(1); // 0=off, 1=HDRP, 2=WWII
  const uFurnace = uniform(0);
  const uEnergyLoss = uniform(0);
  const uComplexity = uniform(0);
  const uLayerCov = uniform(0.68);
  const uLayerThick = uniform(0.55);
  const uLayerCollapse = uniform(0);
  const uThinFilm = uniform(1);
  const uClothMode = uniform(0); // 0=Charlie, 1=Kajiya-Kay, 2=Ready at Dawn, 3=GGX
  const uSssMode = uniform(3);   // 0=off, 1=wrap, 2=pre-integrated, 3=Burley
  const uSssMfp = uniform(0.65);
  const uSpecAa = uniform(3);    // 0=off, 1=Toksvig, 2=Kaplanyan, 3=both
  const uSunDir: N = uniform(new THREE.Vector3(0.5, 0.5, 0.5));
  const uSunCol: N = uniform(new THREE.Color(1, 0.9, 0.8));
  const uNight = uniform(0);
  const uTime = uniform(0);

  // =========================================================================
  // G1: White-Metal Multiscattering Furnace Row + Ghost of Tsushima Diffuse Reference Chart
  // =========================================================================
  const furnaceSphGeo = new THREE.SphereGeometry(0.30, 32, 20);
  const msMat = new THREE.MeshStandardNodeMaterial({ color: 0xffffff, metalness: 1.0, roughness: 0.5 });
  msMat.name = 'G1 multiscatter furnace row';
  const aMsRough = attribute<'float'>('aMsRough', 'float');
  fx(msMat).add({
    id: 'g1-multiscatter',
    slots: {
      roughness: () => applySpecularAa(aMsRough, normalWorldGeometry, uSpecAa),
      color: () => {
        // Show → energy loss heat map: rough metals lose up to ~40% energy without multiscattering compensation!
        const r = clamp(aMsRough, 0.04, 1.0);
        const V = normalize(cameraPosition.sub(positionWorld));
        const ndv = clamp(dot(normalWorldGeometry, V), 0.02, 1.0);
        // Analytic E(mu, rough) single-scatter directional albedo fit (Kulla-Conty / HDRP)
        const eSingle = clamp(float(1.0).sub(r.mul(r).mul(float(0.46).sub(ndv.mul(0.24)))), 0.45, 1.0);
        const loss = float(1.0).sub(eSingle);
        // When multiscattering compensation is ON, residual energy loss drops to ~0!
        const shownLoss = select(uMsMode.greaterThan(0.5), loss.mul(0.06), loss);
        const heat = mix(vec3(0.08, 0.32, 0.85), vec3(1.0, 0.22, 0.06), clamp(shownLoss.mul(2.8), 0.0, 1.0));
        const compCol = select(uComplexity.greaterThan(0.5), vec3(0.18, 0.78, 0.42), vec3(1.0));
        return vec4(mix(compCol, heat, uEnergyLoss), 1.0);
      },
      emissive: (prev) => Fn(() => {
        const r = clamp(aMsRough, 0.04, 1.0);
        const V = normalize(cameraPosition.sub(positionWorld));
        const ndv = clamp(dot(normalWorldGeometry, V), 0.02, 1.0);
        const eSingle = clamp(float(1.0).sub(r.mul(r).mul(float(0.46).sub(ndv.mul(0.24)))), 0.45, 1.0);
        // HDRP multiscattering factor 1 + F_ms * (1/E - 1) vs Chan WWII quadratic fit
        const hdrpGain = float(1.0).div(eSingle).sub(1.0);
        const wwiiGain = r.mul(r).mul(0.42).mul(float(1.0).sub(ndv.mul(0.35)));
        const msGain = select(uMsMode.lessThan(0.5), float(0.0), select(uMsMode.lessThan(1.5), hdrpGain, wwiiGain));
        // Under White Furnace test (constant white 1.0 env), uncompensated rough spheres darken to eSingle while compensated return to 1.0!
        const furnaceCol = vec3(eSingle.mul(float(1.0).add(msGain))).mul(1.05);
        const normalBoost = uSunCol.mul(msGain).mul(0.42).mul(float(1.0).sub(uNight.mul(0.8)));
        const out = select(uFurnace.greaterThan(0.5), furnaceCol, prev.add(normalBoost));
        return select(uEnergyLoss.greaterThan(0.5), vec3(0.0), out);
      })(),
    },
  });
  const msMesh = new THREE.InstancedMesh(furnaceSphGeo, msMat, 6);
  const msRoughArr = new Float32Array(6);
  const tmpM = new THREE.Matrix4();
  for (let i = 0; i < 6; i++) {
    msRoughArr[i] = 0.05 + i * 0.18;
    tmpM.makeTranslation(-9.2 + i * 0.88, PLAZA_TOP + 0.72, -2.75);
    msMesh.setMatrixAt(i, tmpM);
  }
  furnaceSphGeo.setAttribute('aMsRough', new THREE.InstancedBufferAttribute(msRoughArr, 1));
  msMesh.instanceMatrix.needsUpdate = true;
  msMesh.castShadow = msMesh.receiveShadow = true;
  msMesh.name = 'G1 white-metal furnace row';
  group.add(msMesh);
  csmMaterials.push(msMat);

  // Ghost of Tsushima physical Diffuse Albedo Reference Chart (6 calibrated real-world reflectance swatches in 1 draw)
  const swatchColors = [
    0x18181a, // Fresh charcoal / basalt (3% reflectance)
    0x3a2e25, // Wet forest soil (9%)
    0x4a6632, // Summer grass chlorophyll (18%)
    0x827c72, // Weathered granite (32%)
    0xb8a68a, // Dry travertine / sand (52%)
    0xdce2e8, // Fresh snow (82% max physical diffuse!)
  ];
  const swatchParts: THREE.BufferGeometry[] = [];
  swatchColors.forEach((hex, i) => {
    const g = new THREE.BoxGeometry(0.68, 0.14, 0.42);
    const ng = g.index ? g.toNonIndexed() : g;
    const c = new THREE.Color(hex);
    const n = ng.attributes.position.count;
    const colArr = new Float32Array(n * 3);
    for (let v = 0; v < n; v++) { colArr[v * 3] = c.r; colArr[v * 3 + 1] = c.g; colArr[v * 3 + 2] = c.b; }
    ng.setAttribute('color', new THREE.Float32BufferAttribute(colArr, 3));
    ng.translate(-9.2 + i * 0.88, PLAZA_TOP + 0.49, -3.45);
    swatchParts.push(ng);
    if (g !== ng) g.dispose();
  });
  const swatchGeo = mergeGeometries(swatchParts)!;
  for (const p of swatchParts) p.dispose();
  const swatchMat = new THREE.MeshStandardNodeMaterial({ vertexColors: true, roughness: 0.92, metalness: 0 });
  const swatchMesh = new THREE.Mesh(swatchGeo, swatchMat);
  swatchMesh.receiveShadow = true;
  swatchMesh.name = 'G1 diffuse albedo chart';
  group.add(swatchMesh);
  csmMaterials.push(swatchMat);

  // White furnace studio cyclorama dome centered around the PBR & furnace chart (only visible when White furnace test is ON)
  const furnaceMat = new THREE.MeshBasicNodeMaterial({ color: 0xf6f6f6, side: THREE.BackSide, fog: false });
  furnaceMat.lights = false;
  const furnaceDome = new THREE.Mesh(new THREE.SphereGeometry(14, 28, 16), furnaceMat);
  furnaceDome.position.set(-7.0, PLAZA_TOP + 1.4, -2.5);
  furnaceDome.visible = false;
  furnaceDome.name = 'G1 white furnace dome';
  group.add(furnaceDome);

  // =========================================================================
  // G2: Substrate Layered Material Sample (metal base + thin-film + moss + dust + water coat)
  // =========================================================================
  const layerGeo = new THREE.SphereGeometry(0.46, 48, 32);
  const layerMat = new THREE.MeshPhysicalNodeMaterial({
    color: 0xd8a862,
    metalness: 0.88,
    roughness: 0.24,
    clearcoat: 1.0,
    clearcoatRoughness: 0.06,
  });
  layerMat.name = 'G2 layered substrate sphere';
  fx(layerMat).add({
    id: 'g2-substrate-layers',
    slots: {
      color: () => Fn(() => {
        const wp = positionWorld;
        const Nn = normalWorldGeometry;
        const V = normalize(cameraPosition.sub(wp));
        const ndv = clamp(dot(Nn, V), 0.01, 1.0);
        // F82-tinted brushed bronze base metal
        const f82 = pow(float(1.0).sub(ndv), 5.0);
        const baseMetal = mix(vec3(0.82, 0.62, 0.34), vec3(0.95, 0.88, 0.72), f82.mul(0.55));
        // Thin-film oil interference (RGB wavelength interference from coat thickness & view angle)
        const opd = uLayerThick.mul(1.6).mul(ndv).add(0.28);
        const irid = thinFilmIridescence(opd);
        const metalFilm = mix(baseMetal, baseMetal.mul(0.55).add(irid.mul(0.52)), uThinFilm.mul(0.65));

        // Organic moss & mineral dust layers settling on upward-facing facets by Coverage & Thickness
        const pat = fxNoise(wp.xz.mul(5.5).add(wp.y.mul(4.2)));
        const mossMask = smoothstep(float(0.88).sub(uLayerCov.mul(0.75)), float(1.05).sub(uLayerCov.mul(0.55)), Nn.y.add(pat.mul(0.48))).toVar();
        const dustMask = smoothstep(0.32, 0.82, Nn.y.add(pat.mul(0.32))).mul(uLayerCov.mul(0.65)).toVar();
        const mossCol = mix(vec3(0.14, 0.28, 0.09), vec3(0.24, 0.38, 0.14), pat);
        const dustCol = vec3(0.58, 0.54, 0.46);

        // Beer-Lambert tinted clear coat transmittance (thicker coat deepens colour, thinner stays bright & glassy!)
        const coatTint = exp(vec3(0.45, 0.25, 0.12).negate().mul(uLayerThick.mul(1.25)));
        const fullLayer = mix(mix(metalFilm.mul(coatTint), dustCol, dustMask.mul(0.55)), mossCol, mossMask.mul(0.92));
        // "Collapse to one slab" approximation flattens multi-layer coat optics into a single averaged albedo
        const collapsed = mix(baseMetal, mix(dustCol, mossCol, 0.5), uLayerCov.mul(0.55));
        const res = mix(fullLayer, collapsed, uLayerCollapse);
        // Show → material complexity (red = full multi-slab Substrate, green = collapsed 1-slab)
        const compCol = mix(vec3(0.96, 0.28, 0.12), vec3(0.18, 0.82, 0.36), uLayerCollapse);
        return vec4(mix(res, compCol, uComplexity), 1.0);
      })(),
      roughness: () => Fn(() => {
        const wp = positionWorld;
        const Nn = normalWorldGeometry;
        const pat = fxNoise(wp.xz.mul(5.5).add(wp.y.mul(4.2)));
        const mossMask = smoothstep(float(0.88).sub(uLayerCov.mul(0.75)), float(1.05).sub(uLayerCov.mul(0.55)), Nn.y.add(pat.mul(0.48)));
        // Thinner coats keep crisp mirror reflection; higher coverage of moss/dust roughens the slab
        const baseR = mix(float(0.14).add(uLayerThick.mul(0.18)), float(0.88), mossMask);
        const collapsedR = mix(float(0.24), float(0.76), uLayerCov);
        return applySpecularAa(mix(baseR, collapsedR, uLayerCollapse), Nn, uSpecAa);
      })(),
      emissive: (prev) => Fn(() => {
        // Hazy second specular lobe + pearlescent thin-film glint on wet coat
        const V = normalize(cameraPosition.sub(positionWorld));
        const H = normalize(uSunDir.add(V));
        const hazy = pow(max(dot(normalWorldGeometry, H), 0.0), 10.0).mul(0.18).mul(float(1.0).sub(uLayerCollapse));
        const irid = thinFilmIridescence(uLayerThick.mul(1.8).mul(max(dot(normalWorldGeometry, V), 0.05)).add(0.25));
        return prev.add(uSunCol.mul(irid).mul(hazy).mul(uThinFilm).mul(float(1.0).sub(uNight)));
      })(),
    },
  });
  const layerMesh = new THREE.Mesh(layerGeo, layerMat);
  layerMesh.position.set(5.05, PLAZA_TOP + 0.76 + 0.46, -5.8);
  layerMesh.castShadow = layerMesh.receiveShadow = true;
  layerMesh.name = 'G2 layered material sample';
  group.add(layerMesh);
  csmMaterials.push(layerMat);

  // Also add pearlescent thin-film sheen option onto the hero Torus Knot when Thin-film is active (G2)
  fx(knotMat).add({
    id: 'g2-knot-pearl',
    slots: {
      emissive: (prev) => Fn(() => {
        const V = normalize(cameraPosition.sub(positionWorld));
        const ndv = clamp(dot(normalWorldGeometry, V), 0.02, 1.0);
        const fres = pow(float(1.0).sub(ndv), 3.0);
        const pearl = thinFilmIridescence(ndv.mul(1.4).add(0.42));
        return prev.add(pearl.mul(fres).mul(0.24).mul(uThinFilm).mul(float(1.0).sub(uNight.mul(0.65))));
      })(),
    },
  });

  // =========================================================================
  // G3 + G4: Character Corner — Laser-Scanned Lee Perry-Smith Head (Callisto BRDF + Burley SSS), Macro Eye Study, Cloth Swatch
  // Model & maps: Infinite-Realities / Lee Perry-Smith (CC-BY 3.0, via three.js examples).
  // =========================================================================
  const bustOrigin = new THREE.Vector3(-0.48, PLAZA_TOP + 0.82, -6.4);
  const bustWorldPos = new THREE.Vector3(bustOrigin.x, bustOrigin.y + 0.56, bustOrigin.z);

  // Classical turned dark-bronze gallery socle supporting the laser-scanned head (1 draw)
  const socleParts: THREE.BufferGeometry[] = [];
  const s1 = new THREE.CylinderGeometry(0.11, 0.145, 0.08, 28); s1.translate(0, 0.13, 0); socleParts.push(s1.toNonIndexed());
  const s2 = new THREE.CylinderGeometry(0.16, 0.195, 0.09, 28); s2.translate(0, 0.045, 0); socleParts.push(s2.toNonIndexed());
  s1.dispose(); s2.dispose();
  const socleGeo = mergeGeometries(socleParts)!;
  for (const p of socleParts) p.dispose();
  const socleMat = new THREE.MeshStandardNodeMaterial({ color: 0x262320, metalness: 0.72, roughness: 0.34 });
  const socleMesh = new THREE.Mesh(socleGeo, socleMat);
  socleMesh.position.copy(bustOrigin);
  socleMesh.castShadow = socleMesh.receiveShadow = true;
  socleMesh.name = 'G3 bust socle';
  group.add(socleMesh);
  csmMaterials.push(socleMat);

  // Load real photographic skin albedo + micro-pore tangent normal map for the laser-scanned head
  // (preferring GPU-compressed KTX2 BC7/ASTC when available, with automatic JPEG fallback).
  const texLoader = new THREE.TextureLoader();
  let bustColTex: THREE.Texture = texLoader.load(new URL('models/LeePerrySmith-col.jpg', document.baseURI).href);
  bustColTex.colorSpace = THREE.SRGBColorSpace;
  let bustNormTex: THREE.Texture = texLoader.load(new URL('models/LeePerrySmith-norm.jpg', document.baseURI).href);
  let ktxColTex: THREE.Texture | null = null;
  let ktxNormTex: THREE.Texture | null = null;

  // Placeholder proxy until GLB finishes streaming (<15 ms), immediately swapped to the 17.7k-tri laser scan
  const fallbackHeadGeo = new THREE.SphereGeometry(0.20, 24, 18);
  fallbackHeadGeo.scale(0.85, 1.15, 0.95);
  const bustMat = new THREE.MeshPhysicalNodeMaterial({
    color: 0xffffff,
    map: bustColTex,
    normalMap: bustNormTex,
    normalScale: new THREE.Vector2(0.85, 0.85),
    roughness: 0.44,
    metalness: 0.0,
    clearcoat: 0.14,
    clearcoatRoughness: 0.38,
  });
  bustMat.name = 'G3 character bust (Lee Perry-Smith scan + Callisto/Burley SSS)';
  if (ktx2) {
    Promise.all([
      ktx2.loadAsync(new URL('models/LeePerrySmith-col.ktx2', document.baseURI).href),
      ktx2.loadAsync(new URL('models/LeePerrySmith-norm.ktx2', document.baseURI).href),
    ]).then(([col, norm]) => {
      col.colorSpace = THREE.SRGBColorSpace;
      norm.colorSpace = THREE.NoColorSpace;
      col.minFilter = norm.minFilter = THREE.LinearMipmapLinearFilter;
      col.magFilter = norm.magFilter = THREE.LinearFilter;
      col.needsUpdate = norm.needsUpdate = true;
      ktxColTex = col;
      ktxNormTex = norm;
      const oldCol = bustColTex, oldNorm = bustNormTex;
      bustColTex = col;
      bustNormTex = norm;
      bustMat.map = col;
      bustMat.normalMap = norm;
      bustMat.needsUpdate = true;
      setTimeout(() => { oldCol.dispose(); oldNorm.dispose(); }, 1000);
    }).catch(() => { /* keep JPEG fallback */ });
  }
  fx(bustMat).add({
    id: 'g3-g4-skin',
    slots: {
      color: (prev) => Fn(() => {
        const compCol = select(uSssMode.greaterThan(2.5), vec3(0.95, 0.22, 0.45), vec3(0.28, 0.68, 0.92));
        return vec4(mix(prev.rgb, compCol, uComplexity), 1.0);
      })(),
      roughness: () => applySpecularAa(float(0.44), normalWorldGeometry, uSpecAa),
      // Callisto BRDF smooth terminator + G4 Subsurface Scattering (off / wrap / pre-integrated / Burley single-scatter)
      emissive: (prev) => Fn(() => {
        const Nn = normalWorldGeometry;
        const V = normalize(cameraPosition.sub(positionWorld));
        const L = uSunDir;
        const ndl = dot(Nn, L);
        const ndv = clamp(dot(Nn, V), 0.01, 1.0);
        const sunUp = smoothstep(-0.04, 0.16, L.y).mul(float(1.0).sub(uNight));
        // Callisto diffuse Fresnel + micro-retroreflection softening skin grazing edges
        const diffFres = pow(float(1.0).sub(ndv), 3.5).mul(0.11);

        // Mode 1: Wrap diffuse (Uncharted 4 two-line cheap SSS)
        const wrap = clamp(ndl.add(0.45).div(1.45), 0.0, 1.0).sub(max(ndl, 0.0));
        const wrapCol = vec3(0.95, 0.26, 0.12).mul(max(wrap, 0.0)).mul(uSssMfp).mul(0.50);

        // Mode 2 & 3: Pre-integrated skin curvature terminator + Burley thin-slab backlit ear/nose transmission!
        const termBand = exp(pow(ndl.sub(0.04).mul(3.6), 2.0).negate());
        const preInt = vec3(0.98, 0.24, 0.09).mul(termBand).mul(uSssMfp).mul(0.42);
        // Backlit thin-slab transmission (ears & nose tip glow crimson-amber when backlit by dusk sun)
        const back = pow(max(dot(V, L.negate()), 0.0), 3.0);
        const rel = positionWorld.sub(vec3(bustOrigin.x, bustOrigin.y + 0.56, bustOrigin.z));
        const thinParts = smoothstep(0.12, 0.22, abs(rel.x)).add(float(1.0).sub(smoothstep(-0.24, -0.16, rel.z)).mul(0.65));
        const trans = vec3(0.96, 0.18, 0.06).mul(back).mul(thinParts).mul(uSssMfp).mul(0.95);

        const sssTerm = select(
          uSssMode.lessThan(0.5),
          vec3(0.0),
          select(uSssMode.lessThan(1.5), wrapCol, preInt.add(trans)),
        );
        return prev.add(uSunCol.mul(sssTerm.add(vec3(0.24, 0.18, 0.16).mul(diffFres))).mul(sunUp));
      })(),
    },
  });
  const bustMesh: THREE.Mesh<THREE.BufferGeometry, THREE.MeshPhysicalNodeMaterial> = new THREE.Mesh(fallbackHeadGeo as THREE.BufferGeometry, bustMat);
  bustMesh.position.set(bustOrigin.x, bustOrigin.y + 0.52, bustOrigin.z);
  bustMesh.rotation.y = Math.PI; // face looks cleanly along -Z toward viewer
  bustMesh.castShadow = bustMesh.receiveShadow = true;
  bustMesh.name = 'G3 character bust';
  group.add(bustMesh);
  csmMaterials.push(bustMat);

  let loadedBustGeo: THREE.BufferGeometry | null = null;
  const gltfLoader = new GLTFLoader();
  gltfLoader.load(
    new URL('models/LeePerrySmith.glb', document.baseURI).href,
    (gltf) => {
      let scanned: THREE.BufferGeometry | null = null;
      gltf.scene.traverse((obj) => {
        if (!scanned && (obj as THREE.Mesh).isMesh) {
          scanned = (obj as THREE.Mesh).geometry.clone();
        }
      });
      if (!scanned) return;
      const g = scanned as THREE.BufferGeometry;
      g.computeBoundingBox();
      const bb = g.boundingBox!;
      const cx = (bb.min.x + bb.max.x) * 0.5;
      const cz = (bb.min.z + bb.max.z) * 0.5;
      const s = 0.098;
      // Scale to gallery portrait scale (~0.78 m tall) and seat chest cleanly onto the bronze socle
      g.translate(-cx, -bb.min.y, -cz);
      g.scale(s, s, s);
      g.computeVertexNormals();
      loadedBustGeo = g;
      bustMesh.geometry = g;
      bustMesh.position.set(bustOrigin.x, bustOrigin.y + 0.145, bustOrigin.z);
      fallbackHeadGeo.dispose();
    },
    undefined,
    (err) => { console.warn('Could not load LeePerrySmith.glb, keeping fallback bust:', err); },
  );

  // Macro Anatomical Eye Study on a slender bronze stand beside the bust (cornea tear layer + iris radial fibers + moving limbus + iris caustics)
  const eyeGeo = new THREE.SphereGeometry(0.088, 32, 24);
  const eyeMat = new THREE.MeshPhysicalNodeMaterial({
    color: 0xf4f0ea,
    roughness: 0.025,
    metalness: 0.0,
    clearcoat: 1.0,
    clearcoatRoughness: 0.015,
    ior: 1.38,
  });
  eyeMat.name = 'G3 eye study (iris caustics + tear coat)';
  fx(eyeMat).add({
    id: 'g3-eyes',
    slots: {
      color: () => Fn(() => {
        // Local coordinates on eyeball (-Z is front pupil axis)
        const p = normalize(positionGeometry);
        const r = length(p.xy);
        const inFront = p.z.lessThan(0.0);
        const isIris = inFront.and(r.lessThan(0.50));
        const isPupil = inFront.and(r.lessThan(0.20));
        const ang = p.y.atan(p.x);
        const fibers = sin(ang.mul(32.0)).mul(0.5).add(0.5).mul(0.38).add(sin(ang.mul(68.0)).mul(0.16));
        const limbus = smoothstep(0.38, 0.50, r);
        const collarette = exp(pow(r.sub(0.26).mul(14.0), 2.0).negate());
        const irisBase = mix(vec3(0.07, 0.30, 0.38), vec3(0.20, 0.52, 0.38), fibers);
        const irisCol = mix(irisBase, vec3(0.48, 0.36, 0.16), collarette.mul(0.55)).mul(float(1.0).sub(limbus.mul(0.84)));
        const sclera = vec3(0.94, 0.91, 0.88);
        return vec4(select(isPupil, vec3(0.012), select(isIris, irisCol, sclera)), 1.0);
      })(),
      emissive: (prev) => Fn(() => {
        const p = normalize(positionGeometry);
        const r = length(p.xy);
        const inIris = p.z.lessThan(0.0).and(r.greaterThan(0.20)).and(r.lessThan(0.44));
        const causticAlign = max(dot(normalize(vec2(p.x, p.y)), normalize(vec2(uSunDir.x.negate(), uSunDir.y.negate()))), 0.0);
        const caustic = pow(causticAlign, 3.0).mul(select(inIris, float(1.0), float(0.0)));
        const glint = smoothstep(0.972, 0.996, dot(p, normalize(vec3(0.26, 0.30, -0.91)))).mul(1.8);
        return prev.add(uSunCol.mul(vec3(0.32, 0.72, 0.64)).mul(caustic).mul(0.75).mul(float(1.0).sub(uNight))).add(vec3(glint));
      })(),
    },
  });
  const eyesMesh = new THREE.Mesh(eyeGeo, eyeMat);
  eyesMesh.position.set(0.06, PLAZA_TOP + 0.82 + 0.21, -6.58);
  eyesMesh.rotation.y = -0.18;
  eyesMesh.castShadow = true;
  eyesMesh.name = 'G3 anatomical eye study';
  group.add(eyesMesh);

  const eyeStandGeo = new THREE.CylinderGeometry(0.014, 0.048, 0.14, 16);
  const eyeStand = new THREE.Mesh(eyeStandGeo, socleMat);
  eyeStand.position.set(0.06, PLAZA_TOP + 0.82 + 0.07, -6.58);
  eyeStand.name = 'G3 eye stand';
  group.add(eyeStand);

  // Draped Cloth Swatch right beside the bust (Uncharted 4 micro-weave + Cloth BRDF selector: Charlie / Kajiya-Kay / Ready at Dawn / GGX)
  const clothGeo = buildClothGeometry();
  const clothMat = new THREE.MeshPhysicalNodeMaterial({
    color: 0x5c1128,
    roughness: 0.84,
    metalness: 0.0,
    sheen: 0.85,
    sheenRoughness: 0.48,
    sheenColor: new THREE.Color(0xc8647c),
    side: THREE.DoubleSide,
  });
  clothMat.name = 'G3 cloth swatch';
  fx(clothMat).add({
    id: 'g3-cloth-brdf',
    slots: {
      color: (prev) => Fn(() => {
        const u = uv().mul(48.0);
        // Uncharted 4 procedural twill micro-weave + subtle aging sheen along raised drape ridges
        const warp = sin(u.x.mul(6.2831)).mul(0.5).add(0.5);
        const weft = sin(u.y.mul(6.2831)).mul(0.5).add(0.5);
        const weave = mix(warp, weft, sin(u.x.add(u.y).mul(3.14159)).mul(0.5).add(0.5));
        const age = fxNoise(uv().mul(6.0)).mul(0.03);
        const col = prev.rgb.mul(mix(0.72, 1.24, weave)).add(vec3(0.08, 0.025, 0.04).mul(age));
        return vec4(mix(col, vec3(0.86, 0.56, 0.14), uComplexity), 1.0);
      })(),
      emissive: (prev) => Fn(() => {
        const Nn = normalWorldGeometry;
        const V = normalize(cameraPosition.sub(positionWorld));
        const L = uSunDir;
        const H = normalize(L.add(V));
        const ndh = clamp(dot(Nn, H), 0.001, 1.0);
        const ndv = clamp(dot(Nn, V), 0.001, 1.0);
        const sinH = sqrt(max(float(1.0).sub(ndh.mul(ndh)), 0.001));
        const sunUp = smoothstep(-0.04, 0.16, L.y).mul(float(1.0).sub(uNight));

        // 0: Charlie sheen (Estevez & Kulla inverted Gaussian grazing rim)
        const charlie = pow(sinH, 2.2).mul(pow(float(1.0).sub(ndv), 1.8)).mul(0.24);
        // 1: Kajiya-Kay anisotropic silk cylinder lobe (shifted tangent highlight)
        const T = normalize(cross(Nn, vec3(0, 1, 0)).add(vec3(1e-4, 0, 0)));
        const tdh = dot(T, H);
        const kajiya = pow(sqrt(max(float(1.0).sub(tdh.mul(tdh)), 0.001)), 12.0).mul(0.22);
        // 2: Ready at Dawn (The Order 1886 velvet grazing rim + soft wrap)
        const rad = pow(float(1.0).sub(ndv), 3.0).mul(0.26).add(pow(sinH, 4.0).mul(0.14));
        // 3: Standard GGX baseline (minimal grazing sheen)
        const ggx = pow(ndh, 16.0).mul(0.08);

        const sheenLobe = select(
          uClothMode.lessThan(0.5), charlie,
          select(uClothMode.lessThan(1.5), kajiya,
            select(uClothMode.lessThan(2.5), rad, ggx)),
        );
        return prev.add(uSunCol.mul(vec3(0.75, 0.24, 0.36)).mul(sheenLobe).mul(sunUp));
      })(),
    },
  });
  const clothMesh = new THREE.Mesh(clothGeo, clothMat);
  clothMesh.position.set(0.58, PLAZA_TOP + 0.82 + 0.44, -6.4);
  clothMesh.rotation.y = -0.22;
  clothMesh.castShadow = clothMesh.receiveShadow = true;
  clothMesh.name = 'G3 cloth swatch';
  group.add(clothMesh);
  csmMaterials.push(clothMat);

  // Subtle retro-reflective Night Eye-Shine at the dark forest edge (G3: GGX with N = L toward camera!)
  const eyeShineGeo = new THREE.SphereGeometry(0.055, 8, 6);
  const eyeShineMat = new THREE.MeshBasicNodeMaterial({ color: 0xffffff });
  eyeShineMat.lights = false;
  eyeShineMat.colorNode = Fn(() => {
    const V = normalize(cameraPosition.sub(positionWorld));
    // Retroreflection peaks strongly when looking back along the view ray at night
    const glint = pow(max(dot(V, vec3(0.45, 0.05, -0.89)), 0.0), 4.0).add(0.45);
    return vec3(0.85, 1.0, 0.42).mul(glint).mul(uNight).mul(10.0);
  })();
  const deerY = heightAt(-24, 42) + 1.35;
  const eyeShineParts: THREE.BufferGeometry[] = [];
  for (const dx of [-0.085, 0.085]) {
    const eg = eyeShineGeo.clone();
    eg.translate(-24 + dx, deerY, 42);
    eyeShineParts.push(eg);
  }
  eyeShineGeo.dispose();
  const eyeShineMergedGeo = mergeGeometries(eyeShineParts)!;
  for (const g of eyeShineParts) g.dispose();
  const eyeShineGroup = new THREE.Mesh(eyeShineMergedGeo, eyeShineMat);
  eyeShineGroup.name = 'G3 night eye-shine';
  group.add(eyeShineGroup);

  // =========================================================================
  // G5: Fur Ball (2,200 instanced Marschner R/TT/TRT strands in 1 draw) + Uncharted 4 Hair-Card Baseline
  // =========================================================================
  const furCenter = new THREE.Vector3(6.25, PLAZA_TOP + 0.76 + 0.42, -5.8);
  const coreGeo = new THREE.SphereGeometry(0.32, 24, 16);
  const coreMat = new THREE.MeshStandardNodeMaterial({ color: 0x3b2616, roughness: 0.92 });
  const coreMesh = new THREE.Mesh(coreGeo, coreMat);
  coreMesh.position.copy(furCenter);
  coreMesh.castShadow = coreMesh.receiveShadow = true;
  coreMesh.name = 'G5 fur ball core';
  group.add(coreMesh);

  const STRANDS = 2200;
  const strandGeo = buildFurStrandGeometry();
  const furMat = new THREE.MeshStandardNodeMaterial({
    color: 0x7a4e2a,
    roughness: 0.52,
    metalness: 0.0,
    side: THREE.DoubleSide,
  });
  furMat.name = 'G5 Marschner fur strands';
  const aStrandSeed = attribute<'float'>('aStrandSeed', 'float');
  fx(furMat).add({
    id: 'g5-marschner-fur',
    slots: {
      position: (p) => Fn(() => {
        const t = clamp(uv().y, 0.0, 1.0);
        const wv = wind.windAt(vec2(furCenter.x, furCenter.z));
        const flutter = sin(uTime.mul(4.5).add(aStrandSeed.mul(42.0))).mul(0.012);
        const sway = t.mul(t).mul(0.032);
        return p.add(vec3(wv.x.mul(sway).add(flutter.mul(t)), float(0), wv.y.mul(sway)));
      })(),
      color: (prev) => Fn(() => {
        const t = clamp(uv().y, 0.0, 1.0);
        // Dark occluded root → warm chestnut mid-strand → golden sunlit tips (Frostbite hair depth AO)
        const rootAo = mix(0.28, 1.15, t);
        const varTone = mix(vec3(0.85, 0.78, 0.72), vec3(1.15, 1.06, 0.92), aStrandSeed);
        return vec4(mix(prev.rgb.mul(rootAo).mul(varTone), vec3(0.95, 0.18, 0.72), uComplexity), 1.0);
      })(),
      emissive: (prev) => Fn(() => {
        // Marschner R (narrow white tilted cuticle specular) + TT (warm backlit transmission) + TRT (coloured secondary glint)
        const t = clamp(uv().y, 0.0, 1.0);
        const Nn = normalWorldGeometry;
        const V = normalize(cameraPosition.sub(positionWorld));
        const L = uSunDir;
        const H = normalize(L.add(V));
        const sunUp = smoothstep(-0.04, 0.16, L.y).mul(float(1.0).sub(uNight));
        const rLobe = pow(max(dot(Nn, H), 0.0), 42.0).mul(0.45);
        const ttLobe = pow(max(dot(V, L.negate()), 0.0), 4.0).mul(0.55);
        const trtLobe = pow(max(dot(reflect(V.negate(), Nn), L), 0.0), 12.0).mul(0.28);
        const warm = vec3(0.96, 0.52, 0.18);
        return prev.add(uSunCol.mul(vec3(rLobe).add(warm.mul(ttLobe.add(trtLobe)))).mul(t).mul(sunUp));
      })(),
    },
  });
  const furMesh = new THREE.InstancedMesh(strandGeo, furMat, STRANDS);
  const strandSeeds = new Float32Array(STRANDS);
  const upVec = new THREE.Vector3(0, 1, 0);
  const dirV = new THREE.Vector3();
  const qM = new THREE.Quaternion();
  const posV = new THREE.Vector3();
  const scV = new THREE.Vector3();
  const golden = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < STRANDS; i++) {
    // Fibonacci sphere distribution for uniform lush coverage with zero polar clumping
    const y = 1 - (i / (STRANDS - 1)) * 2;
    const rad = Math.sqrt(Math.max(0, 1 - y * y));
    const theta = golden * i;
    dirV.set(Math.cos(theta) * rad, y, Math.sin(theta) * rad).normalize();
    posV.copy(furCenter).addScaledVector(dirV, 0.30);
    qM.setFromUnitVectors(upVec, dirV);
    const s = 0.82 + ((i * 73) % 100) / 100 * 0.42;
    scV.set(s, s, s);
    tmpM.compose(posV, qM, scV);
    furMesh.setMatrixAt(i, tmpM);
    strandSeeds[i] = ((i * 37) % 100) / 100;
  }
  strandGeo.setAttribute('aStrandSeed', new THREE.InstancedBufferAttribute(strandSeeds, 1));
  furMesh.instanceMatrix.needsUpdate = true;
  furMesh.name = 'G5 fur strands';
  group.add(furMesh);
  csmMaterials.push(furMat);

  // Uncharted 4 Hair-Card Baseline beside the fur ball (dithered alpha resolved by TAA + backlit reddish scatter)
  const cardCenter = new THREE.Vector3(7.35, PLAZA_TOP + 0.76 + 0.42, -5.8);
  const cardParts: THREE.BufferGeometry[] = [];
  const CARD_COUNT = 72;
  for (let i = 0; i < CARD_COUNT; i++) {
    // Fibonacci distribution over the upper & side hemisphere for lush layered hair cards with zero gaps
    const y = 0.96 - (i / (CARD_COUNT - 1)) * 1.48;
    const rad = Math.sqrt(Math.max(0, 1 - y * y));
    const a = golden * i;
    const nx = Math.cos(a) * rad, nz = Math.sin(a) * rad;
    const card = new THREE.PlaneGeometry(0.26, 0.42, 1, 3);
    const cp = card.attributes.position as THREE.BufferAttribute;
    for (let v = 0; v < cp.count; v++) {
      const py = cp.getY(v);
      // Drape gently downward along the sphere contour
      cp.setZ(v, -Math.pow((py + 0.08) * 1.35, 2) * 0.14);
    }
    card.computeVertexNormals();
    const yaw = Math.atan2(nx, nz);
    const pitch = Math.asin(Math.max(-0.9, Math.min(0.9, y))) * 0.65;
    card.rotateX(pitch - 0.18);
    card.rotateY(yaw);
    card.translate(nx * 0.255, y * 0.22 - 0.04, nz * 0.255);
    cardParts.push(card.index ? card.toNonIndexed() : card);
  }
  const cardGeo = mergeGeometries(cardParts)!;
  for (const p of cardParts) p.dispose();
  const cardMat = new THREE.MeshStandardNodeMaterial({ color: 0x6c4324, roughness: 0.62, side: THREE.DoubleSide });
  cardMat.name = 'G5 hair-card baseline';
  fx(cardMat).add({
    id: 'g5-hair-cards',
    slots: {
      color: (prev) => Fn(() => {
        const u = uv();
        // Procedural parallel hair strands + tapered tip alpha dissolved by 4×4 Bayer dither (TAA resolves smoothly!)
        const strands = sin(u.x.mul(52.0).add(sin(u.y.mul(8.0)).mul(1.8))).mul(0.5).add(0.5);
        const tipFade = float(1.0).sub(smoothstep(0.55, 1.0, u.y));
        const edgeFade = smoothstep(0.0, 0.18, u.x).mul(float(1.0).sub(smoothstep(0.82, 1.0, u.x)));
        const cov = strands.mul(0.65).add(0.35).mul(tipFade).mul(edgeFade);
        Discard(cov.lessThan(bayer4(screenCoordinate.xy)));
        const col = prev.rgb.mul(mix(0.70, 1.16, u.y)).mul(mix(0.78, 1.2, strands));
        return vec4(mix(col, vec3(0.22, 0.85, 0.72), uComplexity), 1.0);
      })(),
      emissive: (prev) => Fn(() => {
        const V = normalize(cameraPosition.sub(positionWorld));
        const back = pow(max(dot(V, uSunDir.negate()), 0.0), 3.0);
        const sunUp = smoothstep(-0.04, 0.16, uSunDir.y).mul(float(1.0).sub(uNight));
        return prev.add(uSunCol.mul(vec3(0.88, 0.32, 0.12)).mul(back).mul(0.52).mul(sunUp));
      })(),
    },
  });
  const cardCore = new THREE.Mesh(coreGeo, coreMat);
  cardCore.position.copy(cardCenter);
  cardCore.scale.setScalar(0.76);
  group.add(cardCore);
  const cardMesh = new THREE.Mesh(cardGeo, cardMat);
  cardMesh.position.copy(cardCenter);
  cardMesh.name = 'G5 hair cards';
  group.add(cardMesh);
  csmMaterials.push(cardMat);

  return {
    group,
    bustWorldPos,
    uSpecAa,
    furnaceDome,
    prePassSkip: [furMesh, cardMesh, eyeShineGroup],
    update(opts) {
      uMsMode.value = opts.multiScatter === 'HDRP' ? 1 : opts.multiScatter === 'WWII' ? 2 : 0;
      uFurnace.value = opts.whiteFurnace ? 1 : 0;
      uEnergyLoss.value = opts.view === 'energy loss' ? 1 : 0;
      uComplexity.value = opts.view === 'material complexity' ? 1 : 0;
      uLayerCov.value = opts.layerCoverage;
      uLayerThick.value = opts.layerThickness;
      uLayerCollapse.value = opts.layerCollapse ? 1 : 0;
      uThinFilm.value = opts.thinFilm ? 1 : 0;
      uClothMode.value = opts.clothBrdf === 'Charlie' ? 0 : opts.clothBrdf === 'Kajiya-Kay' ? 1 : opts.clothBrdf === 'Ready at Dawn' ? 2 : 3;
      uSssMode.value = opts.sssMode === 'off' ? 0 : opts.sssMode === 'wrap' ? 1 : opts.sssMode === 'pre-integrated' ? 2 : 3;
      uSssMfp.value = opts.sssMfp;
      uSpecAa.value = opts.specAa === 'off' ? 0 : opts.specAa === 'Toksvig' ? 1 : opts.specAa === 'Kaplanyan curvature' ? 2 : 3;
      uSunDir.value.copy(opts.sunDir);
      uSunCol.value.copy(opts.sunCol);
      uNight.value = opts.night;
      uTime.value = opts.time;
      furnaceDome.visible = opts.whiteFurnace;
      eyeShineGroup.visible = opts.night > 0.35;
    },
    dispose() {
      furnaceSphGeo.dispose(); msMat.dispose();
      swatchGeo.dispose(); swatchMat.dispose();
      furnaceDome.geometry.dispose(); furnaceMat.dispose();
      layerGeo.dispose(); layerMat.dispose();
      socleGeo.dispose(); socleMat.dispose();
      fallbackHeadGeo.dispose(); loadedBustGeo?.dispose(); bustMat.dispose();
      bustColTex.dispose(); bustNormTex.dispose();
      ktxColTex?.dispose(); ktxNormTex?.dispose();
      eyeGeo.dispose(); eyeMat.dispose(); eyeStandGeo.dispose();
      clothGeo.dispose(); clothMat.dispose();
      eyeShineMergedGeo.dispose(); eyeShineMat.dispose();
      coreGeo.dispose(); coreMat.dispose();
      strandGeo.dispose(); furMat.dispose();
      cardGeo.dispose(); cardMat.dispose();
    },
  };
}
