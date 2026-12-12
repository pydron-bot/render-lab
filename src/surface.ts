/**
 * Batch D surface shaders:
 *  - D1: Tiling break-up (`off` / `tile hiding` / `hex-tiling` with Heitz-Neyret contrast preservation & `.grad()`).
 *  - D2: Multi-layer height-blended terrain (grass, alpine, beach sand/pebbles, triplanar cliff rock + vista UVs).
 *  - D3: Plaza cobble POM self-shadowing, height-modulated mossy mortar & world-triplanar travertine stonework.
 *  - D4: Zero-draw-call projected box/disc surface decals (cracked moss/lichen patches with analytic `.grad()`).
 *  - D5: Close-up high-frequency detail normals, CoD WWII colored interreflection AO & directional micro-shadowing.
 */
import * as THREE from 'three/webgpu';
import {
  attribute, cameraPosition, cameraViewMatrix, clamp, cos, dFdx, dFdy, dot, float, floor, Fn, fract,
  If, int, length, Loop, max, min, mix, normalWorldGeometry, normalize, positionWorld, pow, select, sin, smoothstep,
  sqrt, texture, uniform, uv as uvNode, vec2, vec3, vec4,
} from 'three/tsl';
import { fx, fxNoise } from './shaderfx';
import type { PbrArrayMaps, PbrLibrary, PbrMaterialMaps } from './pbr-textures';
import { TERRAIN_HALF, TERRAIN_SIZE } from './terrain-lod';
import { VT_GRID, VT_PAGE_WORLD, VT_WORLD_HALF, VT_WORLD_SPAN, type TerrainVT } from './terrain-vt';

/** Loose TSL node alias (validated by building shaders on both WebGPU & WebGL 2). */
type N = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export type TilingMode = 'hex-tiling' | 'tile hiding' | 'off';

export interface SurfaceUniforms {
  /** 0 = off, 1 = tile hiding (1-tap), 2 = hex-tiling (3-tap contrast-preserving). */
  uTilingMode: N & { value: number };
  /** 1 = enable POM self-shadowing along sunDir on the plaza. */
  uPomShadows: N & { value: number };
  /** 1 = enable projected surface decals (plaza & terrain). */
  uDecals: N & { value: number };
  /** 1 = enable close-up detail normals, interreflection AO & micro-shadowing. */
  uDetailNormals: N & { value: number };
  /** 1 = normal maps on, 0 = flat geometric normals. */
  uNormalStrength: N & { value: number };
  /** Live sun direction (world space, normalised) for POM self-shadowing & micro-shadowing. */
  uSunDir: N & { value: THREE.Vector3 };
  /** E10: Snow cover accumulation (0..1) on upward-facing surfaces. */
  uSnow: N & { value: number };
  /** G6: Specular AA mode (0=off, 1=Toksvig, 2=Kaplanyan curvature, 3=both). */
  uSpecAa: N & { value: number };
  /** G2: Thin-film oil slick interference on wet puddles (0/1). */
  uThinFilm: N & { value: number };
}

export function createSurfaceUniforms(): SurfaceUniforms {
  return {
    uTilingMode: uniform(2),
    uPomShadows: uniform(1),
    uDecals: uniform(1),
    uDetailNormals: uniform(1),
    uNormalStrength: uniform(1),
    uSunDir: uniform(new THREE.Vector3(0.5, 0.5, 0.5)),
    uSnow: uniform(0),
    uSpecAa: uniform(3),
    uThinFilm: uniform(1),
  };
}

/**
 * G6: Specular Anti-Aliasing roughness widening (Toksvig normal-variance + Kaplanyan geometric curvature filtering).
 * Returns widened roughness ∈ [rough, 0.98] with 0 extra texture samples — kills distant specular shimmer!
 */
export function applySpecularAa(rough: N, worldN: N, uSpecAaMode: N): N {
  const r = clamp(rough, 0.04, 0.98);
  const dnDx = dFdx(normalWorldGeometry);
  const dnDy = dFdy(normalWorldGeometry);
  const curvVar = min(dot(dnDx, dnDx).add(dot(dnDy, dnDy)).mul(0.55), 0.22);
  const wnDx: N = dFdx(worldN);
  const wnDy: N = dFdy(worldN);
  const tokVar = min(dot(wnDx, wnDx).add(dot(wnDy, wnDy)).mul(0.45), 0.26);
  const useVar = select(uSpecAaMode.lessThan(1.5), tokVar, select(uSpecAaMode.lessThan(2.5), curvVar, max(tokVar, curvVar)));
  const widened = clamp(sqrt(r.mul(r).add(useVar)), r, 0.98);
  return select(uSpecAaMode.greaterThan(0.5), widened, r);
}

/** Deterministic 2D → 2D hash in [0, 1) for hex-tiling / tile-hiding cells (WGSL + GLSL safe). */
const hash22 = Fn(([p]: [N]): N => {
  const q = vec2(dot(p, vec2(127.1, 311.7)), dot(p, vec2(269.5, 183.3)));
  return fract(sin(q).mul(43758.5453));
}).setLayout({ name: 'surfHash22', type: 'vec2', inputs: [{ name: 'p', type: 'vec2' }] });

/** Rotate a 2D vector by (cosA, sinA). */
const rot2 = (v: N, ca: N, sa: N) => vec2(v.x.mul(ca).sub(v.y.mul(sa)), v.x.mul(sa).add(v.y.mul(ca)));

/**
 * D1: Emit hex-tiling / tile-hiding sampling for Albedo + Height/Roughness from a `DataArrayTexture` inside an enclosing `Fn`.
 * Uses 1 shared array binding per map type (`albedo`, `hra`) instead of separate per-layer bindings.
 */
function emitTiledArrayAlbedoHra(
  arr: PbrArrayMaps,
  layer: number,
  meanCol: THREE.Color,
  uvIn: N,
  ddxIn: N,
  ddyIn: N,
  uTilingMode: N,
): { alb: N; h: N; rough: N } {
  const alb = vec3(0).toVar();
  const h = float(0.5).toVar();
  const rough = float(0.85).toVar();
  const meanVec = vec3(meanCol.r, meanCol.g, meanCol.b);
  const lay = int(layer);

  If(uTilingMode.lessThan(0.5), () => {
    alb.assign(texture(arr.albedo, uvIn).depth(lay).grad(ddxIn, ddyIn).rgb);
    const hra = texture(arr.hra, uvIn).depth(lay).grad(ddxIn, ddyIn);
    h.assign(hra.r);
    rough.assign(hra.b);
  }).ElseIf(uTilingMode.lessThan(1.5), () => {
    const cell = floor(uvIn).toVar();
    const hv = hash22(cell).toVar();
    const ang = floor(hv.x.mul(4.0)).mul(1.5707963).toVar();
    const ca = cos(ang).toVar(), sa = sin(ang).toVar();
    const flipX = float(1.0).sub(floor(hv.y.mul(2.0)).mul(2.0)).toVar();
    const loc: N = fract(uvIn).sub(0.5).toVar();
    const rLoc = rot2(vec2(loc.x.mul(flipX), loc.y), ca, sa).add(0.5);
    const rDx = rot2(vec2(ddxIn.x.mul(flipX), ddxIn.y), ca, sa);
    const rDy = rot2(vec2(ddyIn.x.mul(flipX), ddyIn.y), ca, sa);
    alb.assign(texture(arr.albedo, rLoc).depth(lay).grad(rDx, rDy).rgb);
    const hra = texture(arr.hra, rLoc).depth(lay).grad(rDx, rDy);
    h.assign(hra.r);
    rough.assign(hra.b);
  }).Else(() => {
    const s = vec2(uvIn.x.sub(uvIn.y.mul(0.57735027)), uvIn.y.mul(1.15470054)).toVar();
    const base = floor(s).toVar();
    const f = fract(s).toVar();

    const v1 = base.toVar();
    const v2 = base.add(vec2(1, 1)).toVar();
    const v3 = base.add(vec2(0, 1)).toVar();
    const w1 = float(1).sub(f.y).toVar();
    const w2 = f.x.toVar();
    const w3 = f.y.sub(f.x).toVar();
    If(f.x.greaterThan(f.y), () => {
      v3.assign(base.add(vec2(1, 0)));
      w1.assign(float(1).sub(f.x));
      w2.assign(f.y);
      w3.assign(f.x.sub(f.y));
    });

    const sw1 = pow(max(w1, 1e-4), 6.0).toVar();
    const sw2 = pow(max(w2, 1e-4), 6.0).toVar();
    const sw3 = pow(max(w3, 1e-4), 6.0).toVar();
    const wSum = sw1.add(sw2).add(sw3).toVar();
    sw1.divAssign(wSum); sw2.divAssign(wSum); sw3.divAssign(wSum);

    const h1 = hash22(v1).toVar(), a1 = h1.x.mul(6.2831853).toVar(), c1 = cos(a1).toVar(), s1 = sin(a1).toVar();
    const u1 = rot2(uvIn, c1, s1).add(h1), dx1 = rot2(ddxIn, c1, s1), dy1 = rot2(ddyIn, c1, s1);

    const h2 = hash22(v2).toVar(), a2 = h2.x.mul(6.2831853).toVar(), c2 = cos(a2).toVar(), s2 = sin(a2).toVar();
    const u2 = rot2(uvIn, c2, s2).add(h2), dx2 = rot2(ddxIn, c2, s2), dy2 = rot2(ddyIn, c2, s2);

    const h3 = hash22(v3).toVar(), a3 = h3.x.mul(6.2831853).toVar(), c3 = cos(a3).toVar(), s3 = sin(a3).toVar();
    const u3 = rot2(uvIn, c3, s3).add(h3), dx3 = rot2(ddxIn, c3, s3), dy3 = rot2(ddyIn, c3, s3);

    const col1 = texture(arr.albedo, u1).depth(lay).grad(dx1, dy1).rgb;
    const col2 = texture(arr.albedo, u2).depth(lay).grad(dx2, dy2).rgb;
    const col3 = texture(arr.albedo, u3).depth(lay).grad(dx3, dy3).rgb;
    const avgCol = col1.mul(sw1).add(col2.mul(sw2)).add(col3.mul(sw3));
    const invNorm = float(1.0).div(max(sqrt(sw1.mul(sw1).add(sw2.mul(sw2)).add(sw3.mul(sw3))), 0.42));
    alb.assign(clamp(meanVec.add(avgCol.sub(meanVec).mul(mix(1.0, invNorm, 0.7))), 0.0, 1.0));

    // Single HRA lookup at continuous UV (height/roughness doesn't need 3× hex taps; cuts bandwidth in half!)
    const r0 = texture(arr.hra, uvIn).depth(lay).grad(ddxIn, ddyIn);
    h.assign(r0.r);
    rough.assign(r0.b);
  });

  return { alb, h, rough };
}

/**
 * D1: Emit hex-tiling / tile-hiding sampling for Normal XY + Cavity AO from a `DataArrayTexture` inside an enclosing `Fn`.
 */
function emitTiledArrayNormalAo(
  arr: PbrArrayMaps,
  layer: number,
  uvIn: N,
  ddxIn: N,
  ddyIn: N,
  uTilingMode: N,
): { nXY: N; ao: N } {
  const nXY = vec2(0).toVar();
  const ao = float(0.85).toVar();
  const lay = int(layer);

  If(uTilingMode.lessThan(0.5), () => {
    nXY.assign(texture(arr.normal, uvIn).depth(lay).grad(ddxIn, ddyIn).xy.mul(2).sub(1));
    ao.assign(texture(arr.hra, uvIn).depth(lay).grad(ddxIn, ddyIn).g);
  }).ElseIf(uTilingMode.lessThan(1.5), () => {
    const cell = floor(uvIn).toVar();
    const hv = hash22(cell).toVar();
    const ang = floor(hv.x.mul(4.0)).mul(1.5707963).toVar();
    const ca = cos(ang).toVar(), sa = sin(ang).toVar();
    const flipX = float(1.0).sub(floor(hv.y.mul(2.0)).mul(2.0)).toVar();
    const loc: N = fract(uvIn).sub(0.5).toVar();
    const rLoc = rot2(vec2(loc.x.mul(flipX), loc.y), ca, sa).add(0.5);
    const rDx = rot2(vec2(ddxIn.x.mul(flipX), ddxIn.y), ca, sa);
    const rDy = rot2(vec2(ddyIn.x.mul(flipX), ddyIn.y), ca, sa);
    const rawN = texture(arr.normal, rLoc).depth(lay).grad(rDx, rDy).xy.mul(2).sub(1);
    const unN = rot2(rawN, ca, sa.negate());
    nXY.assign(vec2(unN.x.mul(flipX), unN.y));
    ao.assign(texture(arr.hra, rLoc).depth(lay).grad(rDx, rDy).g);
  }).Else(() => {
    const s = vec2(uvIn.x.sub(uvIn.y.mul(0.57735027)), uvIn.y.mul(1.15470054)).toVar();
    const base = floor(s).toVar();
    const f = fract(s).toVar();

    const v1 = base.toVar();
    const v2 = base.add(vec2(1, 1)).toVar();
    const v3 = base.add(vec2(0, 1)).toVar();
    const w1 = float(1).sub(f.y).toVar();
    const w2 = f.x.toVar();
    const w3 = f.y.sub(f.x).toVar();
    If(f.x.greaterThan(f.y), () => {
      v3.assign(base.add(vec2(1, 0)));
      w1.assign(float(1).sub(f.x));
      w2.assign(f.y);
      w3.assign(f.x.sub(f.y));
    });

    const sw1 = pow(max(w1, 1e-4), 6.0).toVar();
    const sw2 = pow(max(w2, 1e-4), 6.0).toVar();
    const sw3 = pow(max(w3, 1e-4), 6.0).toVar();
    const wSum = sw1.add(sw2).add(sw3).toVar();
    sw1.divAssign(wSum); sw2.divAssign(wSum); sw3.divAssign(wSum);

    const h1 = hash22(v1).toVar(), a1 = h1.x.mul(6.2831853).toVar(), c1 = cos(a1).toVar(), s1 = sin(a1).toVar();
    const u1 = rot2(uvIn, c1, s1).add(h1), dx1 = rot2(ddxIn, c1, s1), dy1 = rot2(ddyIn, c1, s1);

    const h2 = hash22(v2).toVar(), a2 = h2.x.mul(6.2831853).toVar(), c2 = cos(a2).toVar(), s2 = sin(a2).toVar();
    const u2 = rot2(uvIn, c2, s2).add(h2), dx2 = rot2(ddxIn, c2, s2), dy2 = rot2(ddyIn, c2, s2);

    const h3 = hash22(v3).toVar(), a3 = h3.x.mul(6.2831853).toVar(), c3 = cos(a3).toVar(), s3 = sin(a3).toVar();
    const u3 = rot2(uvIn, c3, s3).add(h3), dx3 = rot2(ddxIn, c3, s3), dy3 = rot2(ddyIn, c3, s3);

    const n1 = rot2(texture(arr.normal, u1).depth(lay).grad(dx1, dy1).xy.mul(2).sub(1), c1, s1.negate());
    const n2 = rot2(texture(arr.normal, u2).depth(lay).grad(dx2, dy2).xy.mul(2).sub(1), c2, s2.negate());
    const n3 = rot2(texture(arr.normal, u3).depth(lay).grad(dx3, dy3).xy.mul(2).sub(1), c3, s3.negate());
    nXY.assign(n1.mul(sw1).add(n2.mul(sw2)).add(n3.mul(sw3)));

    const ao1 = texture(arr.hra, u1).depth(lay).grad(dx1, dy1).g;
    const ao2 = texture(arr.hra, u2).depth(lay).grad(dx2, dy2).g;
    const ao3 = texture(arr.hra, u3).depth(lay).grad(dx3, dy3).g;
    ao.assign(ao1.mul(sw1).add(ao2.mul(sw2)).add(ao3.mul(sw3)));
  });

  return { nXY, ao };
}

/**
 * World-space triplanar albedo + HRA sampler on a `DataArrayTexture` layer (6 taps, no wasted normal taps).
 */
function sampleTriplanarArrayAlbedoHra(
  arr: PbrArrayMaps,
  layer: number,
  scale: number,
  pX: N, dxX: N, dyX: N,
  pY: N, dxY: N, dyY: N,
  pZ: N, dxZ: N, dyZ: N,
  geomN: N = normalWorldGeometry,
): { albedo: N; hra: N } {
  const lay = int(layer);
  const bwRaw = pow(geomN.abs(), vec3(4.0));
  const bw = bwRaw.div(max(bwRaw.x.add(bwRaw.y).add(bwRaw.z), 1e-4));

  const uvX = pX.mul(scale), ddxX = dxX.mul(scale), ddyX = dyX.mul(scale);
  const uvY = pY.mul(scale), ddxY = dxY.mul(scale), ddyY = dyY.mul(scale);
  const uvZ = pZ.mul(scale), ddxZ = dxZ.mul(scale), ddyZ = dyZ.mul(scale);

  const aX = texture(arr.albedo, uvX).depth(lay).grad(ddxX, ddyX).rgb;
  const aY = texture(arr.albedo, uvY).depth(lay).grad(ddxY, ddyY).rgb;
  const aZ = texture(arr.albedo, uvZ).depth(lay).grad(ddxZ, ddyZ).rgb;
  const albedo = aX.mul(bw.x).add(aY.mul(bw.y)).add(aZ.mul(bw.z));

  const hX = texture(arr.hra, uvX).depth(lay).grad(ddxX, ddyX).rgb;
  const hY = texture(arr.hra, uvY).depth(lay).grad(ddxY, ddyY).rgb;
  const hZ = texture(arr.hra, uvZ).depth(lay).grad(ddxZ, ddyZ).rgb;
  const hra = hX.mul(bw.x).add(hY.mul(bw.y)).add(hZ.mul(bw.z));

  return { albedo, hra };
}

/**
 * World-space triplanar normal sampler on a `DataArrayTexture` layer (3 taps only).
 */
function sampleTriplanarArrayNormal(
  arr: PbrArrayMaps,
  layer: number,
  scale: number,
  pX: N, dxX: N, dyX: N,
  pY: N, dxY: N, dyY: N,
  pZ: N, dxZ: N, dyZ: N,
  geomN: N = normalWorldGeometry,
): N {
  const lay = int(layer);
  const bwRaw = pow(geomN.abs(), vec3(4.0));
  const bw = bwRaw.div(max(bwRaw.x.add(bwRaw.y).add(bwRaw.z), 1e-4));

  const uvX = pX.mul(scale), ddxX = dxX.mul(scale), ddyX = dyX.mul(scale);
  const uvY = pY.mul(scale), ddxY = dxY.mul(scale), ddyY = dyY.mul(scale);
  const uvZ = pZ.mul(scale), ddxZ = dxZ.mul(scale), ddyZ = dyZ.mul(scale);

  const nX = texture(arr.normal, uvX).depth(lay).grad(ddxX, ddyX).xy.mul(2).sub(1);
  const nY = texture(arr.normal, uvY).depth(lay).grad(ddxY, ddyY).xy.mul(2).sub(1);
  const nZ = texture(arr.normal, uvZ).depth(lay).grad(ddxZ, ddyZ).xy.mul(2).sub(1);
  return vec3(0, nX.y, nX.x).mul(bw.x)
    .add(vec3(nY.x, 0, nY.y).mul(bw.y))
    .add(vec3(nZ.x, nZ.y, 0).mul(bw.z));
}

/**
 * World-space triplanar sampler with explicit derivatives (pure expression, safe inside or outside `Fn`).
 */
function sampleTriplanar(
  maps: PbrMaterialMaps,
  scale: number,
  pX: N, dxX: N, dyX: N,
  pY: N, dxY: N, dyY: N,
  pZ: N, dxZ: N, dyZ: N,
): { albedo: N; worldPerturb: N; hra: N } {
  const bwRaw = pow(normalWorldGeometry.abs(), vec3(4.0));
  const bw = bwRaw.div(max(bwRaw.x.add(bwRaw.y).add(bwRaw.z), 1e-4));

  const uvX = pX.mul(scale), ddxX = dxX.mul(scale), ddyX = dyX.mul(scale);
  const uvY = pY.mul(scale), ddxY = dxY.mul(scale), ddyY = dyY.mul(scale);
  const uvZ = pZ.mul(scale), ddxZ = dxZ.mul(scale), ddyZ = dyZ.mul(scale);

  const aX = texture(maps.albedo, uvX).grad(ddxX, ddyX).rgb;
  const aY = texture(maps.albedo, uvY).grad(ddxY, ddyY).rgb;
  const aZ = texture(maps.albedo, uvZ).grad(ddxZ, ddyZ).rgb;
  const albedo = aX.mul(bw.x).add(aY.mul(bw.y)).add(aZ.mul(bw.z));

  const nX = texture(maps.normal, uvX).grad(ddxX, ddyX).xy.mul(2).sub(1);
  const nY = texture(maps.normal, uvY).grad(ddxY, ddyY).xy.mul(2).sub(1);
  const nZ = texture(maps.normal, uvZ).grad(ddxZ, ddyZ).xy.mul(2).sub(1);
  const worldPerturb = vec3(0, nX.y, nX.x).mul(bw.x)
    .add(vec3(nY.x, 0, nY.y).mul(bw.y))
    .add(vec3(nZ.x, nZ.y, 0).mul(bw.z));

  const hX = texture(maps.hra, uvX).grad(ddxX, ddyX).rgb;
  const hY = texture(maps.hra, uvY).grad(ddxY, ddyY).rgb;
  const hZ = texture(maps.hra, uvZ).grad(ddxZ, ddyZ).rgb;
  const hra = hX.mul(bw.x).add(hY.mul(bw.y)).add(hZ.mul(bw.z));

  return { albedo, worldPerturb, hra };
}

/**
 * Far Cry 5 / Doom Eternal height-modulated reveal mask:
 * `saturate(s * detail + (1 + s) * weight - s)` so high-relief detail pokes through first and grime fills cracks first.
 */
const heightReveal = (weight: N, detailH: N, sharpness: number) =>
  clamp(detailH.mul(sharpness).add(weight.mul(1 + sharpness)).sub(sharpness), 0.0, 1.0);

/**
 * D5: CoD WWII colored interreflection AO (`A / (1 - ρ * (1 - A))`) + directional micro-shadowing (`clamp(n·l / cos θ)²`).
 */
function computeMicroAo(cavityAo: N, albedo: N, worldN: N, uSunDir: N, uDetailNormals: N): THREE.Node<'float'> {
  const lum = clamp(dot(albedo, vec3(0.299, 0.587, 0.114)), 0.05, 0.85);
  const interAo = cavityAo.div(max(float(1.0).sub(lum.mul(float(1.0).sub(cavityAo))), 0.15));
  const cosTheta = max(sqrt(max(float(1.0).sub(cavityAo), 0.0)), 0.12);
  const ndl = clamp(dot(worldN, uSunDir), 0.0, 1.0);
  const microSh = pow(clamp(ndl.sub(float(1.0).sub(cavityAo).mul(0.55)).div(cosTheta), 0.0, 1.0), 2.0);
  const combined = clamp(interAo.mul(mix(0.68, 1.0, microSh)), 0.18, 1.0);
  return mix(float(1.0), combined, uDetailNormals) as THREE.Node<'float'>;
}

/**
 * D4: Projected surface decal specs (zero extra draw calls — evaluated in shader with tight bbox culling & `.grad()`).
 * [cx, cz, radiusM, rotRad, strength, kind] where kind=0 is moss/lichen patch, kind=1 is weathered damp/grime stain.
 */
const PLAZA_DECALS: readonly [number, number, number, number, number, number][] = [
  [-10.4, 10.1, 1.45, 0.4, 0.92, 0], // Colonnade pillar base 0 (west)
  [-4.4, 10.2, 1.35, 1.9, 0.88, 0],  // Colonnade pillar base 2
  [4.5, 10.1, 1.50, 3.6, 0.90, 0],   // Colonnade pillar base 5
  [10.4, 10.0, 1.55, 5.1, 0.95, 0],  // Colonnade pillar base 7 (east, near lake)
  [11.0, 3.6, 1.75, 2.3, 0.88, 0],   // Beside the D8 stone pavilion kerb
  [0.6, 2.3, 1.35, 1.1, 0.72, 1],    // Weathered damp stain around knot pedestal
  [4.3, -1.2, 1.25, 4.2, 0.70, 1],   // Weathered damp ring around glass pedestal
  [-10.6, -9.8, 1.60, 0.9, 0.85, 0], // Southwest plaza corner moss
];

const TERRAIN_DECALS: readonly [number, number, number, number, number, number][] = [
  [14.2, 19.6, 2.8, 0.7, 0.85, 0],  // Moss patch hugging the lakeside hero cliff base
  [17.5, 23.2, 2.5, 2.6, 0.80, 0],  // East flank of hero cliff
  [25.5, 29.8, 2.6, 4.1, 0.78, 0],  // Mossy bank right above stream delta
  [-12.6, 8.2, 2.4, 1.5, 0.82, 0],  // West plaza retaining edge moss
];

/**
 * Evaluate projected decals inside an enclosing `Fn`, returning `vec4(color.rgb, alpha)`.
 * Uses analytic world derivatives computed ONCE outside the `If` (zero mip seams at borders).
 */
function emitDecalLoop(
  decalTex: THREE.Texture,
  list: readonly [number, number, number, number, number, number][],
  wpXZ: N,
  dpx: N,
  dpy: N,
  baseHeight: N,
  uDecals: N,
): N {
  const outCol = vec3(0.18, 0.28, 0.11).toVar();
  const outAlpha = float(0.0).toVar();
  // Explicitly emit initial values before entering conditional decal blocks (prevents lazy-init inside If).
  outCol.assign(vec3(0.18, 0.28, 0.11));
  outAlpha.assign(float(0.0));

  If(uDecals.greaterThan(0.5), () => {
    for (const [cx, cz, rad, rot, str, kind] of list) {
      const rel = wpXZ.sub(vec2(cx, cz)).toVar();
      If(rel.x.abs().lessThan(rad).and(rel.y.abs().lessThan(rad)), () => {
        const invD = 1 / (rad * 2);
        const c = Math.cos(rot), s = Math.sin(rot);
        const rx = rel.x.mul(c).sub(rel.y.mul(s));
        const ry = rel.x.mul(s).add(rel.y.mul(c));
        const duv = vec2(rx, ry).mul(invD).add(0.5).toVar();

        const dx = vec2(dpx.x.mul(c).sub(dpx.y.mul(s)), dpx.x.mul(s).add(dpx.y.mul(c))).mul(invD);
        const dy = vec2(dpy.x.mul(c).sub(dpy.y.mul(s)), dpy.x.mul(s).add(dpy.y.mul(c))).mul(invD);

        const smp = texture(decalTex, duv).grad(dx, dy).toVar();
        const reveal = heightReveal(smp.a.mul(str), float(1.0).sub(baseHeight), kind === 0 ? 1.55 : 2.1);
        const mask = reveal.mul(smoothstep(0.04, 0.25, smp.a));

        if (kind === 0) {
          outCol.assign(mix(outCol, smp.rgb, clamp(mask.mul(1.2), 0, 1)));
        } else {
          const stain = mix(vec3(0.16, 0.14, 0.11), smp.rgb.mul(0.55), 0.55);
          outCol.assign(mix(outCol, stain, mask));
        }
        outAlpha.assign(max(outAlpha, mask));
      });
    }
  });

  return vec4(outCol, outAlpha);
}

// =========================================================================
// D2: Multi-layer Terrain Materials (grass, alpine, sand/pebbles, triplanar rock + vista UVs)
// =========================================================================

export function attachTerrainSurface(
  terrainMat: THREE.MeshStandardNodeMaterial,
  pbr: PbrLibrary,
  surf: SurfaceUniforms,
  opts?: { biomeNode?: N; geomNormalNode?: N; vt?: TerrainVT },
): void {
  terrainMat.vertexColors = false;
  const aBiome = opts?.biomeNode ?? attribute<'vec4'>('aBiome', 'vec4'); // x=alpine, y=sand, z=rock, w=mud
  const geomN = (opts?.geomNormalNode ?? normalWorldGeometry) as THREE.Node<'vec3'>;
  const vt = opts?.vt;

  const grassCol = new THREE.Color(0x3f5d24);
  const alpineCol = new THREE.Color(0x6d633b);
  const sandCol = new THREE.Color(0x9b8b69);

  // Pass 1 (inside `Fn`): Blended multi-layer Albedo + Roughness (or 2-tap D6 Virtual Texture lookup when active).
  const tColRough = Fn(() => {
    const wp = positionWorld.toVar();
    const uvTile = wp.xz.mul(0.22).toVar();
    const ddx = dFdx(uvTile).toVar(), ddy = dFdy(uvTile).toVar();
    const uvVista = wp.xz.mul(0.024).toVar();
    const vdx = dFdx(uvVista).toVar(), vdy = dFdy(uvVista).toVar();
    const pX = wp.zy, dxX = dFdx(pX).toVar(), dyX = dFdy(pX).toVar();
    const pY = wp.xz, dxY = dFdx(pY).toVar(), dyY = dFdy(pY).toVar();
    const pZ = wp.xy, dxZ = dFdx(pZ).toVar(), dyZ = dFdy(pZ).toVar();
    const dpx = dFdx(wp.xz).toVar(), dpy = dFdy(wp.xz).toVar();

    const finAlb = vec3(0.25, 0.35, 0.16).toVar();
    const finRough = float(0.88).toVar();

    const runDirect = () => {
      // Distort vertex-interpolated biome boundaries with world noise to hide the 5 m vertex grid
      const nBorder = fxNoise(wp.xz.mul(0.14)).sub(0.5).mul(0.32)
        .add(fxNoise(wp.xz.mul(0.42).add(19.3)).sub(0.5).mul(0.14)).toVar();
      const wAlpine = clamp(aBiome.x.add(nBorder.mul(smoothstep(0.0, 0.25, aBiome.x.mul(float(1).sub(aBiome.x)).mul(4)))), 0.0, 1.0).toVar();
      const wSand = clamp(aBiome.y.add(nBorder.mul(0.65).mul(smoothstep(0.0, 0.2, aBiome.y.mul(float(1).sub(aBiome.y)).mul(4)))), 0.0, 1.0).toVar();
      const wRock = clamp(aBiome.z.add(nBorder.mul(0.55).mul(smoothstep(0.0, 0.2, aBiome.z.mul(float(1).sub(aBiome.z)).mul(4)))), 0.0, 1.0).toVar();
      const wMud = clamp(aBiome.w, 0.0, 1.0).toVar();

      // Layer 0: Lush meadow grass (base, layer 0 in terrainArray)
      const g0 = emitTiledArrayAlbedoHra(pbr.terrainArray, 0, grassCol, uvTile, ddx, ddy, surf.uTilingMode);
      finAlb.assign(g0.alb);
      const finH = g0.h.toVar();
      finRough.assign(g0.rough);

      // Layer 1: Dry alpine / pine-needle earth (layer 1, skipped where wAlpine ≈ 0)
      If(wAlpine.greaterThan(0.01), () => {
        const a1 = emitTiledArrayAlbedoHra(pbr.terrainArray, 1, alpineCol, uvTile, ddx, ddy, surf.uTilingMode);
        const b = heightReveal(wAlpine, a1.h, 1.6).toVar();
        const borderRim = b.mul(float(1.0).sub(b)).mul(4.0);
        finAlb.assign(mix(finAlb, a1.alb, b).mul(float(1.0).sub(borderRim.mul(0.08))));
        finH.assign(mix(finH, a1.h, b));
        finRough.assign(mix(finRough, a1.rough, b));
      });

      // Layer 2: Lakeshore damp sand & river pebbles (layer 2, skipped where wSand ≈ 0)
      If(wSand.greaterThan(0.01), () => {
        const s2 = emitTiledArrayAlbedoHra(pbr.terrainArray, 2, sandCol, uvTile.mul(1.25), ddx.mul(1.25), ddy.mul(1.25), surf.uTilingMode);
        const b = heightReveal(wSand, s2.h, 1.85).toVar();
        const borderRim = b.mul(float(1.0).sub(b)).mul(4.0);
        finAlb.assign(mix(finAlb, s2.alb, b).mul(float(1.0).sub(borderRim.mul(0.12))));
        finH.assign(mix(finH, s2.h, b));
        finRough.assign(mix(finRough, s2.rough, b));
      });

      // Layer 3: Stratified granite cliff rock — triplanar projected on slopes & mountain ridges (layer 3)
      If(wRock.greaterThan(0.01), () => {
        const r3 = sampleTriplanarArrayAlbedoHra(pbr.terrainArray, 3, 0.16, pX, dxX, dyX, pY, dxY, dyY, pZ, dxZ, dyZ, geomN);
        const b = heightReveal(wRock, r3.hra.x, 1.9).toVar();
        finAlb.assign(mix(finAlb, r3.albedo, b));
        finH.assign(mix(finH, r3.hra.x, b));
        finRough.assign(mix(finRough, r3.hra.z, b));
      });

      // Deep lakebed / stream silt tinting
      If(wMud.greaterThan(0.01), () => {
        finAlb.assign(mix(finAlb, vec3(0.18, 0.16, 0.11), wMud.mul(0.72)));
        finRough.assign(mix(finRough, 0.55, wMud.mul(0.6)));
      });

      // Macro Vista UVs: distance-faded large-scale variation so distant valley hills stay rich & natural
      const camDist = length(cameraPosition.sub(wp)).toVar();
      const vistaFade = smoothstep(28.0, 145.0, camDist).toVar();
      const macroNoise = fxNoise(wp.xz.mul(0.014)).mul(0.65).add(fxNoise(wp.xz.mul(0.042).add(7.1)).mul(0.35)).toVar();
      If(vistaFade.greaterThan(0.01), () => {
        const vGrass = texture(pbr.terrainArray.albedo, uvVista).depth(int(0)).grad(vdx, vdy).rgb;
        const vAlpine = texture(pbr.terrainArray.albedo, uvVista).depth(int(1)).grad(vdx, vdy).rgb;
        const vCol = mix(vGrass, vAlpine, clamp(wAlpine.add(macroNoise.sub(0.45).mul(0.6)), 0, 1));
        finAlb.assign(mix(finAlb, finAlb.mul(0.55).add(vCol.mul(0.55)), vistaFade.mul(0.58)));
      });
      finAlb.mulAssign(mix(0.84, 1.14, macroNoise));

      // D4: Projected terrain moss decals near cliff & stream mouth
      const tDec = emitDecalLoop(pbr.decalMoss, TERRAIN_DECALS, wp.xz, dpx, dpy, finH, surf.uDecals).toVar();
      finAlb.assign(mix(finAlb, tDec.rgb, tDec.a));
      finRough.assign(mix(finRough, 0.92, tDec.a));
    };

    if (vt) {
      If(vt.uEnabled.greaterThan(0.5), () => {
        // D6: 3-Tier Virtual Texture fast path (2048×1024 atlas: 96 Near 16 m pages → Mid 320 m clipmap → Far 1400 m).
        const vtUv = wp.xz.add(VT_WORLD_HALF).div(VT_WORLD_SPAN).toVar();
        const inGrid = vtUv.x.greaterThanEqual(0.0).and(vtUv.x.lessThan(1.0))
          .and(vtUv.y.greaterThanEqual(0.0)).and(vtUv.y.lessThan(1.0));
        const indir = texture(vt.indirTex, clamp(vtUv, 0.0, 0.9999)).level(float(0)).toVar();
        const resident = inGrid.and(indir.a.greaterThan(0.5));
        const loc = fract(wp.xz.add(VT_WORLD_HALF).div(VT_PAGE_WORLD)).toVar();

        // Guaranteed C0-continuous smooth feather along every boundary (edges + convex/concave corners) of resident pages.
        const nearW = float(0.0).toVar();
        nearW.assign(float(0.0));
        If(resident, () => {
          const gp = vtUv.mul(VT_GRID).sub(0.5).toVar();
          const g0 = floor(gp).toVar();
          const gf = fract(gp).toVar();
          const invG = 1.0 / VT_GRID;
          const loC = 0.5 * invG;
          const hiC = 1.0 - 0.5 * invG;
          const a00 = texture(vt.indirTex, clamp(g0.add(0.5).mul(invG), loC, hiC)).level(float(0)).a;
          const a10 = texture(vt.indirTex, clamp(g0.add(vec2(1.5, 0.5)).mul(invG), loC, hiC)).level(float(0)).a;
          const a01 = texture(vt.indirTex, clamp(g0.add(vec2(0.5, 1.5)).mul(invG), loC, hiC)).level(float(0)).a;
          const a11 = texture(vt.indirTex, clamp(g0.add(vec2(1.5, 1.5)).mul(invG), loC, hiC)).level(float(0)).a;
          const bilerpA = mix(mix(a00, a10, gf.x), mix(a01, a11, gf.x), gf.y);
          nearW.assign(smoothstep(0.76, 0.99, bilerpA));
        });

        // Tier 1 (Mid 512×512 rolling 320 m window) & Tier 2 (Far 512×512 whole-valley fallback), feathered over ~29 m.
        const midLoc = wp.xz.sub(vt.uMidRect.xy).div(vt.uMidRect.zw).toVar();
        const midEdge = min(min(midLoc.x, float(1.0).sub(midLoc.x)), min(midLoc.y, float(1.0).sub(midLoc.y))).toVar();
        const midW = smoothstep(0.0, 0.09, midEdge).toVar();

        const baseSmp = vec4(0.25, 0.35, 0.16, 0.88).toVar();
        baseSmp.assign(vec4(0.25, 0.35, 0.16, 0.88));
        If(nearW.lessThan(0.995), () => {
          const farSmp = vec4(0.25, 0.35, 0.16, 0.88).toVar();
          If(midW.lessThan(0.995), () => {
            const fbUv = clamp(wp.xz.add(TERRAIN_HALF).div(TERRAIN_SIZE), 0.002, 0.998);
            const farUv = vec2(float(0.75).add(fbUv.x.mul(0.25)), fbUv.y.mul(0.5));
            farSmp.assign(texture(vt.atlasTex, farUv).level(float(0)));
          });
          If(midW.greaterThan(0.005), () => {
            const cMid = clamp(midLoc, 0.0, 1.0);
            const midUv = vec2(
              float(0.5 + 2.0 / 2048.0).add(cMid.x.mul(508.0 / 2048.0)),
              float(2.0 / 1024.0).add(cMid.y.mul(508.0 / 1024.0)),
            );
            const midSmp = texture(vt.atlasTex, midUv).level(float(0));
            baseSmp.assign(mix(farSmp, midSmp, midW));
          }).Else(() => {
            baseSmp.assign(farSmp);
          });
          // Zero-mean procedural grain preserves natural grass/earth texture across Mid & Far tiers with zero tone shift!
          const gNoise = fxNoise(wp.xz.mul(0.28)).mul(0.55).add(fxNoise(wp.xz.mul(0.85).add(11.7)).mul(0.45));
          baseSmp.rgb.mulAssign(mix(0.87, 1.13, gNoise));
        });

        If(nearW.greaterThan(0.005), () => {
          const sx = floor(indir.x.mul(16.0));
          const sy = floor(indir.y.mul(8.0));
          const nearUv = vec2(
            sx.div(16.0).add(4.0 / 2048.0).add(loc.x.mul(120.0 / 2048.0)),
            sy.div(8.0).add(4.0 / 1024.0).add(loc.y.mul(120.0 / 1024.0)),
          );
          const nearSmp = texture(vt.atlasTex, nearUv).level(float(0));
          baseSmp.assign(mix(baseSmp, nearSmp, nearW));
        });

        finAlb.assign(baseSmp.rgb);
        finRough.assign(baseSmp.a);

        // `Show → terrain VT pages` overlay: green/teal = Near 16 m pages, blue = Mid 320 m clipmap, amber = Far valley.
        If(vt.uDebug.greaterThan(0.5), () => {
          const edge = min(min(loc.x, float(1.0).sub(loc.x)), min(loc.y, float(1.0).sub(loc.y)));
          const gridLine = float(1.0).sub(smoothstep(0.0, 0.025, edge));
          const nearTint = mix(vec3(0.10, 0.82, 0.38), vec3(0.12, 0.72, 0.95), fract(indir.x.mul(13.0).add(indir.y.mul(7.0))));
          const midFarTint = mix(vec3(0.95, 0.55, 0.12), vec3(0.25, 0.45, 0.92), midW);
          const tileTint = mix(midFarTint, nearTint, nearW);
          finAlb.assign(mix(mix(finAlb, tileTint, 0.52), vec3(1.0, 1.0, 1.0), gridLine.mul(0.75)));
        });
      }).Else(() => {
        runDirect();
      });
    } else {
      runDirect();
    }

    // E10: Snow accumulation on upward-facing terrain above the lake waterline
    If(surf.uSnow.greaterThan(0.005), () => {
      const sNoise = fxNoise(wp.xz.mul(0.09)).mul(0.32).add(fxNoise(wp.xz.mul(0.38)).mul(0.18));
      const upMask = smoothstep(0.45, 0.86, geomN.y.add(sNoise.sub(0.2)));
      const dryLand = smoothstep(-0.35, 0.25, wp.y);
      const sMask = clamp(upMask.mul(dryLand).mul(surf.uSnow).mul(1.35), 0.0, 1.0);
      const snowAlb = mix(vec3(0.76, 0.82, 0.90), vec3(0.92, 0.95, 0.98), sNoise);
      finAlb.assign(mix(finAlb, snowAlb, sMask));
      finRough.assign(mix(finRough, 0.42, sMask));
    });

    return vec4(finAlb, clamp(finRough, 0.15, 0.98));
  })().toVar('tColRough');

  // Pass 2 (inside `Fn`): Distance-culled lean terrain Normal + D5 Micro-AO (returns `vec4(worldN.xyz, microAo)`).
  // Skips normal/cavity fetches past 85 m where 4 m grass grain is sub-pixel — ~4× lower bandwidth on distant hills!
  const tNrmAo = Fn(() => {
    const wp = positionWorld.toVar();
    const uvTile = wp.xz.mul(0.22).toVar();
    const ddx = dFdx(uvTile).toVar(), ddy = dFdy(uvTile).toVar();
    const pX = wp.zy, dxX = dFdx(pX).toVar(), dyX = dFdy(pX).toVar();
    const pY = wp.xz, dxY = dFdx(pY).toVar(), dyY = dFdy(pY).toVar();
    const pZ = wp.xy, dxZ = dFdx(pZ).toVar(), dyZ = dFdy(pZ).toVar();

    const camDist = length(cameraPosition.sub(wp)).toVar();
    const nFade = float(1.0).sub(smoothstep(55.0, 145.0, camDist)).mul(surf.uNormalStrength as THREE.Node<'float'>).toVar();

    const finNrm = vec3(0.0).toVar();
    const finAo = float(1.0).toVar();

    If(nFade.greaterThan(0.01), () => {
      const wAlpine = clamp(aBiome.x, 0.0, 1.0).toVar();
      const wSand = clamp(aBiome.y, 0.0, 1.0).toVar();
      const wRock = clamp(aBiome.z, 0.0, 1.0).toVar();

      const gN = texture(pbr.terrainArray.normal, uvTile).depth(int(0)).grad(ddx, ddy).xy.mul(2).sub(1);
      finNrm.assign(vec3(gN.x, 0.0, gN.y));
      finAo.assign(texture(pbr.terrainArray.hra, uvTile).depth(int(0)).grad(ddx, ddy).g);

      If(wAlpine.greaterThan(0.05), () => {
        const aN = texture(pbr.terrainArray.normal, uvTile).depth(int(1)).grad(ddx, ddy).xy.mul(2).sub(1);
        finNrm.assign(mix(finNrm, vec3(aN.x, 0.0, aN.y), wAlpine));
      });
      If(wSand.greaterThan(0.05), () => {
        const sN = texture(pbr.terrainArray.normal, uvTile.mul(1.25)).depth(int(2)).grad(ddx.mul(1.25), ddy.mul(1.25)).xy.mul(2).sub(1);
        finNrm.assign(mix(finNrm, vec3(sN.x, 0.0, sN.y), wSand));
      });
      If(wRock.greaterThan(0.05), () => {
        const rN = sampleTriplanarArrayNormal(pbr.terrainArray, 3, 0.16, pX, dxX, dyX, pY, dxY, dyY, pZ, dxZ, dyZ, geomN);
        finNrm.assign(mix(finNrm, rN, wRock));
      });
    });

    const worldN = normalize(geomN.add(finNrm.mul(float(0.85).mul(nFade)))).toVar();
    // Use representative valley mid-albedo so `tNrmAo` never pulls `tColRough` into `NORMAL` scope!
    const aoNear = mix(float(1.0), computeMicroAo(finAo, vec3(0.32, 0.36, 0.22), worldN, surf.uSunDir, surf.uDetailNormals), nFade);
    return vec4(worldN, aoNear);
  })().toVar('tNrmAo');

  fx(terrainMat).add({
    id: 'terrain-layers',
    slots: {
      color: () => vec4(tColRough.rgb, 1.0),
      normal: () => normalize(cameraViewMatrix.mul(vec4(tNrmAo.xyz, 0)).xyz),
      roughness: () => tColRough.w,
      ao: (prev) => prev.mul(tNrmAo.w),
    },
  });
}

// =========================================================================
// D3 + D4 + D5: Plaza Cobblestones (POM self-shadowing, mossy mortar, decals, detail normals & micro-AO)
// =========================================================================

export function attachPlazaDetails(
  plazaMat: THREE.MeshPhysicalNodeMaterial,
  pbr: PbrLibrary,
  surf: SurfaceUniforms,
  pomUv: N,
  stoneH: N,
  uPom: N,
): void {
  const uv0 = uvNode();
  const gx = dFdx(uv0).toVar('pGx');
  const gy = dFdy(uv0).toVar('pGy');
  const wp = positionWorld;
  const camDist = length(cameraPosition.sub(wp)).toVar('pCamDist');

  // D3: POM Self-Shadowing inside a single `Fn` returning `float`
  const pomShadow = Fn(() => {
    const out = float(1.0).toVar();
    If(uPom.greaterThan(0.5).and(surf.uPomShadows.greaterThan(0.5)).and(camDist.lessThan(30.0)).and(surf.uSunDir.y.greaterThan(0.05)), () => {
      const fade = float(1.0).sub(smoothstep(20.0, 30.0, camDist));
      const L = surf.uSunDir;
      // Plaza tangent space: u = +x, v = -z, up = +y
      const lt = vec3(L.x, L.z.negate(), L.y).toVar();
      const stepUV = lt.xy.div(max(lt.z, 0.22)).mul(0.0055).toVar();
      const stepH = float(0.11).toVar();
      const curUv = pomUv.toVar();
      const rayH = stoneH.toVar();
      const occ = float(0.0).toVar();
      Loop(6, () => {
        curUv.addAssign(stepUV);
        rayH.addAssign(stepH);
        const sampleH = texture(pbr.cobble.hra, curUv).grad(gx, gy).r;
        occ.assign(max(occ, sampleH.sub(rayH).mul(2.4)));
      });
      out.assign(float(1.0).sub(clamp(occ, 0.0, 0.62).mul(fade)));
    });
    return out;
  })().toVar('pomShadow');

  // D4: Projected plaza moss & grime decals inside a single `Fn` returning `vec4(col.rgb, alpha)`
  const pDecal = Fn(() => {
    const wpXZ = positionWorld.xz.toVar();
    const dpx = dFdx(wpXZ).toVar();
    const dpy = dFdy(wpXZ).toVar();
    return emitDecalLoop(pbr.decalMoss, PLAZA_DECALS, wpXZ, dpx, dpy, stoneH, surf.uDecals);
  })().toVar('pDecal');

  // D3: Height-modulated mossy mortar & grime (creeps into recessed mortar cracks near kerb & colonnade first!)
  const edgeDist = max(wp.x.abs(), wp.z.abs());
  const kerbMask = smoothstep(8.2, 11.8, edgeDist);
  const colMask = float(1.0).sub(smoothstep(0.8, 4.5, wp.z.sub(10.2).abs()));
  const mossNoise = fxNoise(wp.xz.mul(0.55)).mul(0.65).add(fxNoise(wp.xz.mul(1.9).add(11.4)).mul(0.35));
  const rawMossW = clamp(max(kerbMask.mul(0.75), colMask.mul(0.55)).mul(mossNoise.mul(1.25)).add(mossNoise.sub(0.55).mul(0.35)), 0, 1);
  const mortarMoss = heightReveal(rawMossW, float(1.0).sub(stoneH), 2.2).toVar('pMortarMoss');

  // D5: Close-up high-frequency mineral grain detail normal + cavity micro-AO / interreflection AO
  const hraSample = texture(pbr.cobble.hra, pomUv).grad(gx, gy).rgb.toVar('pHra');
  const microFade = float(1.0).sub(smoothstep(3.0, 16.0, camDist)).mul(surf.uDetailNormals).mul(surf.uNormalStrength);
  const microN = texture(pbr.microNormal, pomUv.mul(4.5)).grad(gx.mul(4.5), gy.mul(4.5)).xy.mul(2).sub(1);
  const microWorldPerturb = vec3(microN.x, 0.0, microN.y.negate()).mul(microFade.mul(0.38));
  const viewPerturb = cameraViewMatrix.mul(vec4(microWorldPerturb, 0)).xyz;

  const mossCol = vec3(0.14, 0.24, 0.09);

  fx(plazaMat).add({
    id: 'plaza-detail-d',
    slots: {
      color: (prev) => {
        let col = prev.rgb;
        col = mix(col, mossCol, mortarMoss.mul(0.78));
        col = mix(col, pDecal.rgb, pDecal.a);
        col = col.mul(pomShadow);
        // E10: Snow settling into cobble mortar & across the plaza when Weather = Snow
        const pSnowNoise = fxNoise(wp.xz.mul(0.55));
        const pSnow = clamp(heightReveal(surf.uSnow.mul(0.92), float(1.0).sub(stoneH).add(pSnowNoise.mul(0.25)), 1.4), 0.0, 1.0);
        col = mix(col, vec3(0.84, 0.89, 0.95), pSnow.mul(smoothstep(0.01, 0.12, surf.uSnow)));
        return vec4(col, prev.a);
      },
      roughness: (prev) => {
        let r = mix(prev, hraSample.z, 0.65);
        r = mix(r, 0.94, mortarMoss);
        r = mix(r, 0.90, pDecal.a);
        return applySpecularAa(r, normalize(vec3(microWorldPerturb.x, float(1.0), microWorldPerturb.z)), surf.uSpecAa);
      },
      normal: (prev) => normalize(prev.add(viewPerturb)),
      ao: (prev) => {
        const aoVal = computeMicroAo(hraSample.y, vec3(0.42, 0.41, 0.39), vec3(0, 1, 0), surf.uSunDir, surf.uDetailNormals);
        return prev.mul(aoVal).mul(mix(1.0, pomShadow, 0.35));
      },
    },
  });
}

// =========================================================================
// D3 + D5: World-Triplanar Travertine Stonework (colonnade, kerb, benches, pedestals, D8 pavilion)
// =========================================================================

export function attachTravertineSurface(
  stoneMat: THREE.MeshStandardNodeMaterial,
  pbr: PbrLibrary,
  surf: SurfaceUniforms,
): void {
  const wp = positionWorld;
  const pX = wp.zy, dxX = dFdx(pX).toVar('sDxX'), dyX = dFdy(pX).toVar('sDyX');
  const pY = wp.xz, dxY = dFdx(pY).toVar('sDxY'), dyY = dFdy(pY).toVar('sDyY');
  const pZ = wp.xy, dxZ = dFdx(pZ).toVar('sDxZ'), dyZ = dFdy(pZ).toVar('sDyZ');

  const tri = sampleTriplanar(pbr.travertine, 0.42, pX, dxX, dyX, pY, dxY, dyY, pZ, dxZ, dyZ);

  // Subtle base weathering patina near plaza floor (y = 0.25..1.1 m) + gentle block tint variation
  const macroVar = fxNoise(wp.xz.mul(0.35).add(wp.y.mul(0.4))).mul(0.14).add(0.93);
  const groundPatina = float(1.0).sub(smoothstep(0.25, 1.15, wp.y)).mul(0.32);
  const patMask = heightReveal(groundPatina, float(1.0).sub(tri.hra.x), 1.8);
  const alb: N = mix(tri.albedo.mul(macroVar), vec3(0.24, 0.26, 0.18), patMask.mul(0.55)).toVar('sAlb');

  // D5: Close-up mineral grain detail normal
  const camDist: N = length(cameraPosition.sub(wp)).toVar('sCamDist');
  const microFade: N = float(1.0).sub(smoothstep(2.5, 16.0, camDist)).mul(surf.uDetailNormals).mul(surf.uNormalStrength);
  const mnX: N = texture(pbr.microNormal, pX.mul(2.4)).grad(dxX.mul(2.4), dyX.mul(2.4)).xy.mul(2).sub(1);
  const mnZ: N = texture(pbr.microNormal, pZ.mul(2.4)).grad(dxZ.mul(2.4), dyZ.mul(2.4)).xy.mul(2).sub(1);
  const microPerturb: N = vec3(mnZ.x, mnX.y.add(mnZ.y).mul(0.5), mnX.x).mul(microFade.mul(0.32));

  const worldN: N = normalize(normalWorldGeometry.add(tri.worldPerturb.mul(float(0.75).mul(surf.uNormalStrength))).add(microPerturb)).toVar('sWorldN');
  const viewN: N = normalize(cameraViewMatrix.mul(vec4(worldN, 0)).xyz).toVar('sViewN');
  const microAo = computeMicroAo(tri.hra.y, alb, worldN, surf.uSunDir, surf.uDetailNormals).toVar('sMicroAo');

  fx(stoneMat).add({
    id: 'travertine-d',
    slots: {
      color: () => {
        const upSnow = smoothstep(0.55, 0.88, normalWorldGeometry.y).mul(surf.uSnow);
        return vec4(mix(alb, vec3(0.86, 0.90, 0.96), upSnow.mul(0.92)), 1.0);
      },
      normal: () => viewN,
      roughness: () => applySpecularAa(clamp(mix(tri.hra.z, 0.88, patMask.mul(0.5)), 0.38, 0.94), worldN, surf.uSpecAa),
      ao: (prev) => prev.mul(microAo),
    },
  });
}

// =========================================================================
// D2 + D5: Hero Cluster-LOD Granite Cliff (triplanar rock + mossy ledges + detail normals)
// =========================================================================

export function attachRockSurface(
  rockMat: THREE.MeshStandardNodeMaterial,
  pbr: PbrLibrary,
  surf: SurfaceUniforms,
): void {
  rockMat.vertexColors = false;
  const wp = positionWorld;
  const pX = wp.zy, dxX = dFdx(pX).toVar('rDxX'), dyX = dFdy(pX).toVar('rDyX');
  const pY = wp.xz, dxY = dFdx(pY).toVar('rDxY'), dyY = dFdy(pY).toVar('rDyY');
  const pZ = wp.xy, dxZ = dFdx(pZ).toVar('rDxZ'), dyZ = dFdy(pZ).toVar('rDyZ');

  const tri = sampleTriplanar(pbr.rock, 0.34, pX, dxX, dyX, pY, dxY, dyY, pZ, dxZ, dyZ);

  // Height-modulated moss cap on upward-facing boulder ledges
  const upMask = smoothstep(0.42, 0.78, normalWorldGeometry.y);
  const mossNoise = fxNoise(wp.xz.mul(0.65)).mul(0.65).add(0.35);
  const mossW = heightReveal(upMask.mul(mossNoise), float(1.0).sub(tri.hra.x), 1.65);
  const mossSample = texture(pbr.grass.albedo, pY.mul(0.35)).grad(dxY.mul(0.35), dyY.mul(0.35)).rgb;
  // Wet waterline darkening near lake level (WATER_Y = -0.8)
  const wetRim = float(1.0).sub(smoothstep(-0.85, -0.35, wp.y));
  const alb: N = mix(tri.albedo, mossSample.mul(0.85), mossW.mul(0.75)).mul(mix(1.0, 0.52, wetRim)).toVar('rAlb');

  // D5: Close-up granite crystalline micro-grain detail normal
  const camDist: N = length(cameraPosition.sub(wp)).toVar('rCamDist');
  const microFade: N = float(1.0).sub(smoothstep(2.5, 18.0, camDist)).mul(surf.uDetailNormals).mul(surf.uNormalStrength);
  const mnX: N = texture(pbr.microNormal, pX.mul(2.8)).grad(dxX.mul(2.8), dyX.mul(2.8)).xy.mul(2).sub(1);
  const mnZ: N = texture(pbr.microNormal, pZ.mul(2.8)).grad(dxZ.mul(2.8), dyZ.mul(2.8)).xy.mul(2).sub(1);
  const microPerturb: N = vec3(mnZ.x, mnX.y.add(mnZ.y).mul(0.5), mnX.x).mul(microFade.mul(0.42));

  const worldN: N = normalize(normalWorldGeometry.add(tri.worldPerturb.mul(float(0.95).mul(surf.uNormalStrength))).add(microPerturb)).toVar('rWorldN');
  const viewN: N = normalize(cameraViewMatrix.mul(vec4(worldN, 0)).xyz).toVar('rViewN');
  const microAo = computeMicroAo(tri.hra.y, alb, worldN, surf.uSunDir, surf.uDetailNormals).toVar('rMicroAo');

  fx(rockMat).add({
    id: 'rock-triplanar-d',
    slots: {
      color: () => vec4(alb, 1.0),
      normal: () => viewN,
      roughness: () => clamp(mix(mix(tri.hra.z, 0.92, mossW), 0.18, wetRim), 0.14, 0.96),
      ao: (prev) => prev.mul(microAo),
    },
  });
}
