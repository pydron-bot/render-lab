/**
 * 8×8 Hemi-Octahedral Impostor baker & runtime shader (Nature plan Batch B4, after Ryan Brucks 2018 & Nanite):
 *
 *  - Bakes any tree mesh once at startup from 64 upper-hemisphere viewpoints (`8×8` hemi-octahedral grid) into two
 *    `1024×1024` atlases (`128×128` per view):
 *      1. **Albedo + Alpha** (`RGBA8`, linear), edge-dilated background colour so mipmaps never get dark fringes.
 *      2. **World-space Normal + Mask** (`RGBA8`, `normal * 0.5 + 0.5`), enabling real dynamic sun/dusk/night lighting
 *         on distant impostor trees at any hour.
 *  - At runtime, draws one camera-facing spherical billboard quad per distant tree (`1` draw call per species),
 *    encodes the local view direction onto the hemi-octahedron, blends the **3 nearest views** by barycentric weights
 *    for smooth 360° orbiting with zero card-flipping, transforms the baked normal to view space, applies trunk sway
 *    from `wind.ts`, supports seasonal foliage tinting & winter leaf drop, and supports complementary Bayer 4×4
 *    dithered LOD cross-fading.
 */
import * as THREE from 'three/webgpu';
import {
  abs, attribute, cameraPosition, cameraViewMatrix, clamp, cos, Discard, dot, float, floor, Fn, fract,
  length, max, min, mix, normalLocal, normalize, positionGeometry, positionWorld, pow,
  screenCoordinate, select, sin, smoothstep, step, texture, uniform, uv, varyingProperty, vec2, vec3, vec4,
} from 'three/tsl';
import type { WindField } from './wind';

/** TSL node graphs here mix many node types; typed loosely, checked by building them (both backends). */
type N = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const GRID = 8;
const CELL = 128;
const ATLAS = GRID * CELL; // 1024×1024

/** Decode hemi-octahedron grid coordinate (u, v) ∈ [0, 1]² to unit upper-hemisphere direction (y ≥ 0). */
function hemiOctDecode(u: number, v: number, out = new THREE.Vector3()): THREE.Vector3 {
  const ox = u * 2 - 1;
  const oz = v * 2 - 1;
  const px = (ox + oz) * 0.5;
  const pz = (ox - oz) * 0.5;
  const py = Math.max(0, 1 - Math.abs(px) - Math.abs(pz));
  return out.set(px, py, pz).normalize();
}

/** 4×4 Bayer ordered dither threshold in (0, 1) from screen pixel coordinates (16 distinct levels, WGSL-uniform). */
export const bayer4 = (px: N): N => {
  const x = floor(px.x).mod(4.0).toVar();
  const y = floor(px.y).mod(4.0).toVar();
  // Low bit pair (x0, y0) selects the 4× coarse pattern [0, 8, 12, 4]; high bit pair (x1, y1) selects [0, 2, 3, 1].
  const x0 = x.mod(2.0), y0 = y.mod(2.0);
  const x1 = x.div(2.0).floor(), y1 = y.div(2.0).floor();
  const i0 = x0.add(y0.mul(2.0));
  const i1 = x1.add(y1.mul(2.0));
  const coarse = select(i0.lessThan(0.5), float(0), select(i0.lessThan(1.5), float(8), select(i0.lessThan(2.5), float(12), float(4))));
  const fine = select(i1.lessThan(0.5), float(0), select(i1.lessThan(1.5), float(2), select(i1.lessThan(2.5), float(3), float(1))));
  return coarse.add(fine).add(0.5).div(16.0);
};

/** Procedural feathered pine-needle bough silhouette alpha in [0, 1] from bough frond UV (u across width, v stem→tip). */
export const coniferFrondAlpha = (u: N): N => {
  const dx = abs(u.x.sub(0.5)).mul(2.0);
  const v = clamp(u.y, 0.0, 1.0);
  // Broad near collar, gently tapering to a pointed spruce tip, broken into serrated lateral needle sprays
  const env = smoothstep(0.0, 0.14, v).mul(pow(max(float(1.0).sub(v), 0.001), 0.44));
  const subTwigs = sin(v.mul(25.0).add(dx.mul(5.5))).mul(0.20)
    .add(sin(v.mul(54.0).sub(dx.mul(11.0))).mul(0.12))
    .add(sin(u.x.mul(36.0).add(v.mul(38.0))).mul(0.07));
  const maxW = clamp(env.mul(float(0.86).add(subTwigs)).mul(1.18), 0.0, 1.0);
  const stem = float(1.0).sub(smoothstep(0.08, 0.16, dx)).mul(smoothstep(1.0, 0.88, v));
  return max(stem, smoothstep(maxW.add(0.04), maxW.sub(0.06), dx));
};

export interface OctImpostor {
  /** Instanced billboard geometry (`geo.instanceCount = N`). */
  geometry: THREE.InstancedBufferGeometry;
  poseAttr: THREE.InstancedBufferAttribute;
  metaAttr: THREE.InstancedBufferAttribute;
  material: THREE.MeshStandardNodeMaterial;
  /** Albedo + alpha atlas texture (for texture-list mipmap/aniso settings). */
  albedoTexture: THREE.Texture;
  /** Normal atlas texture. */
  normalTexture: THREE.Texture;
  /** Uniforms for runtime seasonal tinting, leaf presence, LOD colour debug, and sun backlighting. */
  uSeasonTint: { value: THREE.Color };
  uLeafPresence: { value: number };
  uLodTint: { value: THREE.Color };
  uLodDebug: { value: number };
  /** Bake (or re-bake when `force = true`) the 8×8 albedo & normal atlases. */
  bake(renderer: THREE.WebGPURenderer, force?: boolean): void;
  dispose(): void;
}

export interface ImpostorSpec {
  name: string;
  /** Source high-detail tree geometry (must have position, normal, color; optional uv + leaf mask). */
  sourceGeo: THREE.BufferGeometry;
  /** Optional leaf alpha map (if source tree uses alpha-tested leaf cards). */
  leafMap?: THREE.Texture | null;
  /** Optional seamless bark texture for trunks/branches during atlas baking. */
  barkMap?: THREE.Texture | null;
  /** Optional seamless foliage texture (e.g. conifer boughs) for non-alpha foliage during baking. */
  foliageMap?: THREE.Texture | null;
  /** Apply procedural feathered pine-needle frond silhouette cutout on foliage during baking. */
  coniferCutout?: boolean;
  /** Bounding sphere radius covering the full tree (m). */
  radius: number;
  /** Vertical centre of the tree's bounding sphere (m). */
  centerY: number;
  /** Background bleed colour matching average foliage so mipmaps have zero black fringes. */
  bleedColor: number;
  /** Shared wind field so distant impostors sway with gusts. */
  wind: WindField;
  /** Max instance count for pre-allocated dynamic instance attributes. */
  maxInstances: number;
  /** Whether seasonal colour tinting & winter leaf drop apply strongly (true for broadleaf). */
  deciduous: boolean;
  /** When true (desktop WebGPU), allocate `poseAttr`/`metaAttr` as StorageInstancedBufferAttributes for GPU compute culling. */
  gpuCompute?: boolean;
}

export function buildOctImpostor(spec: ImpostorSpec): OctImpostor {
  const { name, sourceGeo, leafMap, barkMap, foliageMap, coniferCutout, radius, centerY, bleedColor, wind, maxInstances, deciduous } = spec;

  const albedoRT = new THREE.RenderTarget(ATLAS, ATLAS, { type: THREE.UnsignedByteType, depthBuffer: true });
  // Disable mipmaps on the 8×8 atlas so distant impostors never bleed across neighbouring 128×128 tile borders!
  albedoRT.texture.minFilter = THREE.LinearFilter;
  albedoRT.texture.magFilter = THREE.LinearFilter;
  albedoRT.texture.generateMipmaps = false;
  albedoRT.texture.colorSpace = THREE.SRGBColorSpace;
  albedoRT.texture.name = `impostor albedo: ${name}`;

  const normalRT = new THREE.RenderTarget(ATLAS, ATLAS, { type: THREE.UnsignedByteType, depthBuffer: true });
  normalRT.texture.minFilter = THREE.LinearFilter;
  normalRT.texture.magFilter = THREE.LinearFilter;
  normalRT.texture.generateMipmaps = false;
  normalRT.texture.name = `impostor normal: ${name}`;

  // Bake scene 1: unlit textured albedo + alpha (samples bark on trunks and leaf/bough maps on foliage).
  const aFolBake = attribute<'vec4'>('aFoliage', 'vec4');
  const vColBake = attribute<'vec3'>('color', 'vec3');
  const bakeAlbedoMat = new THREE.MeshBasicNodeMaterial({
    side: THREE.DoubleSide,
  });
  bakeAlbedoMat.lights = false;
  bakeAlbedoMat.colorNode = Fn(() => {
    const isLeaf = aFolBake.x.greaterThan(0.5);
    const u0 = uv();
    const bRgb = barkMap ? texture(barkMap, u0).level(float(0)).rgb : vec3(1);
    const fUv = coniferCutout ? vec2(u0.x.mul(1.5), u0.y.mul(2.0)) : u0;
    const fSmp = leafMap
      ? texture(leafMap, u0).level(float(0))
      : foliageMap
        ? vec4(texture(foliageMap, fUv).level(float(0)).rgb, coniferCutout ? coniferFrondAlpha(u0) : float(1))
        : vec4(1);
    if (leafMap || coniferCutout) Discard(isLeaf.and(fSmp.a.lessThan(0.42)));
    const texRgb = select(isLeaf, fSmp.rgb, bRgb);
    // Bake realistic crown ambient occlusion (shaded interior / lower canopy, sunlit upper crown) so distant
    // impostor trees match LOD0/LOD1 volume & depth instead of looking flat/pale across the lake!
    const crownGrad = smoothstep(float(centerY - radius * 0.85), float(centerY + radius * 0.72), positionGeometry.y);
    const skyAo = mix(float(0.76), float(1.04), clamp(normalLocal.y.mul(0.5).add(0.5), 0.0, 1.0));
    const crownAo = mix(float(0.48), float(1.0), crownGrad).mul(skyAo);
    const boost = select(isLeaf, float(1.04), float(1.02));
    const linCol = clamp(vColBake.mul(texRgb).mul(boost).mul(crownAo), 0.0, 1.0);
    // Encode sRGB into the 8-bit atlas so dark spruce needles never lose shadow precision and match LOD0/LOD1 1:1.
    return vec4(linCol.pow(vec3(1.0 / 2.2)), 1);
  })();

  // Bake scene 2: object-space surface normal packed into [0, 1] RGB (with same leaf alpha test).
  const bakeNormalMat = new THREE.MeshBasicNodeMaterial({
    side: THREE.DoubleSide,
  });
  bakeNormalMat.lights = false;
  bakeNormalMat.colorNode = Fn(() => {
    const isLeaf = aFolBake.x.greaterThan(0.5);
    if (leafMap) {
      const a = texture(leafMap, uv()).level(float(0)).a;
      Discard(isLeaf.and(a.lessThan(0.42)));
    } else if (coniferCutout) {
      Discard(isLeaf.and(coniferFrondAlpha(uv()).lessThan(0.42)));
    }
    return vec4(normalize(normalLocal).mul(0.5).add(0.5), 1);
  })();

  const bakeMeshA = new THREE.Mesh(sourceGeo, bakeAlbedoMat);
  const bakeMeshN = new THREE.Mesh(sourceGeo, bakeNormalMat);
  const sceneA = new THREE.Scene();
  sceneA.add(bakeMeshA);
  const sceneN = new THREE.Scene();
  sceneN.add(bakeMeshN);

  const cam = new THREE.OrthographicCamera(-radius, radius, radius, -radius, 0.1, radius * 6);
  const dir = new THREE.Vector3();
  const prevClear = new THREE.Color();
  let baked = false;

  function bake(renderer: THREE.WebGPURenderer, force = false): void {
    if (baked && !force) return;
    baked = true;
    const prevTarget = renderer.getRenderTarget();
    const prevAuto = renderer.autoClear;
    const prevAlpha = renderer.getClearAlpha();
    const prevScissor = renderer.getScissorTest();
    renderer.getClearColor(prevClear);

    const renderAtlas = (rt: THREE.RenderTarget, sc: THREE.Scene, clearHex: number) => {
      // Three r186 WebGPURenderer reads sub-tile viewport & scissor from `renderTarget.viewport` / `.scissor`,
      // NOT `renderer.setViewport()` (which only mutates the canvas target).
      rt.viewport.set(0, 0, ATLAS, ATLAS);
      rt.scissor.set(0, 0, ATLAS, ATLAS);
      rt.scissorTest = false;
      renderer.setRenderTarget(rt);
      renderer.setScissorTest(false);
      renderer.setClearColor(clearHex, 0);
      renderer.clear(true, true, false);
      renderer.autoClear = false;
      rt.scissorTest = true;
      renderer.setScissorTest(true);
      for (let iy = 0; iy < GRID; iy++) {
        // Match runtime `octUv * (GRID - 1)` exactly so grid texel centres align 1:1 with hemi-octahedral angles.
        const v = iy / (GRID - 1);
        // Three r186 unifies render-target viewports & sampling to top-down on both WebGPU and WebGL 2.
        const vpY = iy * CELL;
        for (let ix = 0; ix < GRID; ix++) {
          const u = ix / (GRID - 1);
          hemiOctDecode(u, v, dir);
          cam.position.set(dir.x * radius * 3, centerY + dir.y * radius * 3, dir.z * radius * 3);
          cam.up.set(0, 1, 0);
          if (dir.y > 0.995) cam.up.set(0, 0, -1);
          cam.lookAt(0, centerY, 0);
          cam.updateMatrixWorld();
          rt.viewport.set(ix * CELL, vpY, CELL, CELL);
          rt.scissor.set(ix * CELL, vpY, CELL, CELL);
          renderer.render(sc, cam);
        }
      }
      rt.scissorTest = false;
      rt.viewport.set(0, 0, ATLAS, ATLAS);
      rt.scissor.set(0, 0, ATLAS, ATLAS);
    };

    try {
      renderAtlas(albedoRT, sceneA, bleedColor);
      renderAtlas(normalRT, sceneN, 0x80ff80); // default upward normal (0, 1, 0) in background bleed
    } finally {
      renderer.setRenderTarget(prevTarget);
      renderer.setScissorTest(prevScissor);
      renderer.setClearColor(prevClear, prevAlpha);
      renderer.autoClear = prevAuto;
    }
  }

  // ---- Runtime spherical billboard quad as InstancedBufferGeometry (zero 4×4 instanceMatrix overhead)
  const baseQuad = new THREE.PlaneGeometry(radius * 2, radius * 2);
  const quad = new THREE.InstancedBufferGeometry();
  quad.index = baseQuad.index;
  quad.attributes.position = baseQuad.attributes.position;
  quad.attributes.normal = baseQuad.attributes.normal;
  quad.attributes.uv = baseQuad.attributes.uv;
  quad.instanceCount = 0;
  const poseArr = new Float32Array(maxInstances * 4); // (x, y, z, scaleXZ)
  const metaArr = new Float32Array(maxInstances * 4); // (rotY, lodFade, seed, scaleY)
  const poseAttr = spec.gpuCompute
    ? new THREE.StorageInstancedBufferAttribute(poseArr, 4)
    : new THREE.InstancedBufferAttribute(poseArr, 4);
  const metaAttr = spec.gpuCompute
    ? new THREE.StorageInstancedBufferAttribute(metaArr, 4)
    : new THREE.InstancedBufferAttribute(metaArr, 4);
  if (!spec.gpuCompute) {
    poseAttr.setUsage(THREE.DynamicDrawUsage);
    metaAttr.setUsage(THREE.DynamicDrawUsage);
  }
  quad.setAttribute('aImpPose', poseAttr);
  quad.setAttribute('aImpMeta', metaAttr);

  // Read directly from the geometry's attached InstancedBufferAttributes (NOT `instancedBufferAttribute(...)`, which
  // wraps arrays in a private StaticDrawUsage InterleavedBuffer that ignores per-frame `.needsUpdate = true`!).
  const aPose = attribute<'vec4'>('aImpPose', 'vec4');
  const aMeta = attribute<'vec4'>('aImpMeta', 'vec4');
  const albedoNode = texture(albedoRT.texture);
  const normalNode = texture(normalRT.texture);

  const uSeasonTint = uniform(new THREE.Color(1, 1, 1));
  const uLeafPresence = uniform(1);
  const uLodTint = uniform(new THREE.Color(1, 1, 1));
  const uLodDebug = uniform(0);

  const vCell0 = varyingProperty('vec2', 'vImpC0');
  const vCell1 = varyingProperty('vec2', 'vImpC1');
  const vCell2 = varyingProperty('vec2', 'vImpC2');
  const vWeights = varyingProperty('vec3', 'vImpW');
  const vQuadUv = varyingProperty('vec2', 'vImpUv');
  const vRotY = varyingProperty('float', 'vImpRot');
  const vFade = varyingProperty('float', 'vImpFade');
  const vSeed = varyingProperty('float', 'vImpSeed');

  const material = new THREE.MeshStandardNodeMaterial({ roughness: 0.9, metalness: 0, side: THREE.DoubleSide });
  material.name = `octahedral impostor (${name})`;

  // Vertex shader: orient spherical billboard to camera, compute 3 nearest hemi-octahedral cells + barycentric weights,
  // and sway upper half with global wind field so distant forests breathe with gusts.
  material.positionNode = Fn(() => {
    const center = vec3(aPose.x, aPose.y.add(float(centerY).mul(aMeta.w)), aPose.z).toVar();
    const toCam = cameraPosition.sub(center).toVar();
    const dist = max(length(toCam), 0.001);
    const fwd = toCam.div(dist).toVar();
    const right = normalize(select(abs(fwd.y).greaterThan(0.98), vec3(1, 0, 0), vec3(fwd.z, float(0), fwd.x.negate()))).toVar();
    const up = normalize(vec3(
      fwd.y.mul(right.z).sub(fwd.z.mul(right.y)),
      fwd.z.mul(right.x).sub(fwd.x.mul(right.z)),
      fwd.x.mul(right.y).sub(fwd.y.mul(right.x)),
    )).toVar();

    // Rotate view direction by -rotY into the tree's local frame for hemi-octahedron encoding.
    const cR = cos(aMeta.x), sR = sin(aMeta.x);
    const localFwd = vec3(
      fwd.x.mul(cR).sub(fwd.z.mul(sR)),
      max(fwd.y, 0.0),
      fwd.x.mul(sR).add(fwd.z.mul(cR)),
    ).toVar();
    const l1 = max(abs(localFwd.x).add(localFwd.y).add(abs(localFwd.z)), 1e-4);
    const px = localFwd.x.div(l1), pz = localFwd.z.div(l1);
    const octUv = clamp(vec2(px.add(pz).mul(0.5).add(0.5), px.sub(pz).mul(0.5).add(0.5)), 0.001, 0.999).toVar();

    // 3 enclosing grid cells + barycentric weights in the 8×8 grid.
    const gPos = octUv.mul(GRID - 1).toVar();
    const gBase = floor(gPos).toVar();
    const f = fract(gPos).toVar();
    const upper = f.x.greaterThan(f.y);
    const c0 = gBase;
    const c1 = gBase.add(select(upper, vec2(1, 0), vec2(0, 1)));
    const c2 = gBase.add(vec2(1, 1));
    const w0 = float(1).sub(select(upper, f.x, f.y));
    const w1 = select(upper, f.x.sub(f.y), f.y.sub(f.x));
    const w2 = select(upper, f.y, f.x);

    vCell0.assign(c0);
    vCell1.assign(c1);
    vCell2.assign(c2);
    vWeights.assign(vec3(w0, w1, w2));
    // Flip V for top-down render-target texture addressing (uv.y = 1 is top of tree → cellV = 0).
    vQuadUv.assign(vec2(uv().x, float(1).sub(uv().y)));
    vRotY.assign(aMeta.x);
    vFade.assign(aMeta.y);
    vSeed.assign(aMeta.z);

    // Subtle trunk wind sway on top half of the billboard.
    const wv = wind.windAt(vec2(aPose.x, aPose.z));
    const topMask = smoothstep(0.0, 1.0, uv().y);
    const sway = vec3(wv.x, float(0), wv.y).mul(topMask.mul(topMask)).mul(0.28).mul(aPose.w);

    // GPU-culled instances (aMeta.y == 0) collapse cleanly to degenerate 0-area triangles before rasterization!
    const vis = select(abs(aMeta.y).greaterThan(1e-4), float(1), float(0));
    const lx = positionGeometry.x.mul(aPose.w).mul(vis);
    const ly = positionGeometry.y.mul(aMeta.w).mul(vis);
    return center.add(right.mul(lx)).add(up.mul(ly)).add(sway.mul(vis));
  })();

  const cellUv = (cell: N, q: N) => cell.add(clamp(q, 0.02, 0.98)).div(GRID);

  material.colorNode = Fn(() => {
    const q = vQuadUv;
    // Explicit `.level(0)` emits WGSL `textureSampleLevel` (both atlases have generateMipmaps = false, and explicit
    // LOD keeps fragment shaders valid under WGSL uniform control flow even alongside `Discard`).
    const a0 = albedoNode.sample(cellUv(vCell0, q)).level(float(0));
    const a1 = albedoNode.sample(cellUv(vCell1, q)).level(float(0));
    const a2 = albedoNode.sample(cellUv(vCell2, q)).level(float(0));
    const col = a0.mul(vWeights.x).add(a1.mul(vWeights.y)).add(a2.mul(vWeights.z)).toVar();

    // Strictly complementary Bayer 4×4 dither for smooth LOD cross-fade:
    // vFade >= 0 (fading in, weight f) drops thr >= f (keeps thr < f); vFade < 0 (fading out, -f) drops thr < f (keeps thr >= f).
    const thr = bayer4(screenCoordinate.xy);
    const fadeAbs = abs(vFade);
    const dropLod = select(vFade.greaterThanEqual(0), fadeAbs.lessThanEqual(thr), fadeAbs.greaterThan(thr));
    // Alpha test + dither discard (winter leaf presence raises alpha cutoff on deciduous crowns).
    const cutoff = deciduous ? mix(float(0.86), float(0.42), uLeafPresence) : float(0.42);
    const dead = col.a.lessThan(cutoff).or(dropLod);
    Discard(dead);

    // Subtle per-tree seasonal colour variation (vivid autumn gold/crimson on broadleaf, cool frost in winter).
    const warmShift = mix(vec3(0.92, 0.96, 0.92), vec3(1.12, 0.98, 0.88), vSeed);
    let rgb = col.rgb.mul(uSeasonTint).mul(warmShift);
    // Optional Show → LOD colours (cyan when inside active cross-fade band, red for pure impostor).
    const inBlend = fadeAbs.lessThan(0.99);
    const dbg = select(inBlend, vec3(0.15, 0.92, 0.98), uLodTint);
    rgb = mix(rgb, dbg as N, uLodDebug);
    return vec4(rgb, 1);
  })();

  // Blend baked object-space normals across the 3 octahedral views, rotate by tree Y rotation, and convert to view space.
  // Explicit `.level(0)` is REQUIRED in WGSL because `colorNode` runs `Discard(...)` before `normalNode` executes.
  material.normalNode = Fn(() => {
    const q = vQuadUv;
    const n0 = normalNode.sample(cellUv(vCell0, q)).level(float(0)).xyz.mul(2).sub(1);
    const n1 = normalNode.sample(cellUv(vCell1, q)).level(float(0)).xyz.mul(2).sub(1);
    const n2 = normalNode.sample(cellUv(vCell2, q)).level(float(0)).xyz.mul(2).sub(1);
    const locN = normalize(n0.mul(vWeights.x).add(n1.mul(vWeights.y)).add(n2.mul(vWeights.z))).toVar();
    const cR = cos(vRotY), sR = sin(vRotY);
    const worldN = normalize(vec3(
      locN.x.mul(cR).add(locN.z.mul(sR)),
      locN.y,
      locN.z.mul(cR).sub(locN.x.mul(sR)),
    ));
    return normalize(cameraViewMatrix.mul(vec4(worldN, 0)).xyz);
  })();

  return {
    geometry: quad,
    poseAttr,
    metaAttr,
    material,
    albedoTexture: albedoRT.texture,
    normalTexture: normalRT.texture,
    uSeasonTint,
    uLeafPresence,
    uLodTint,
    uLodDebug,
    bake,
    dispose() {
      quad.dispose();
      material.dispose();
      albedoRT.dispose();
      normalRT.dispose();
      bakeAlbedoMat.dispose();
      bakeNormalMat.dispose();
    },
  };
}
