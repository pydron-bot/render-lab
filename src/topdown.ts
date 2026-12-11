/**
 * Top-down world occlusion: the large-scale ambient occlusion screen-space AO
 * cannot see. The scene is drawn once from straight above into a depth map,
 * which is a height map of the world's top surface (tree crowns, the
 * colonnade's beam, the hills). A ground pixel then asks two questions of it:
 * is something overhead (cover), and how high does the world rise around me
 * (horizon)? Both dim the sky light reaching it: the forest floor goes dark,
 * so does the strip under the colonnade, and valleys get a little darker.
 *
 * RDR2 combines baked large-scale AO and a top-down world "lightmap" with its
 * screen-space AO; many open worlds (Far Cry, Ghost Recon, Horizon) keep such a
 * top-down height or occlusion map of the world around the player.
 */
import * as THREE from 'three/webgpu';
import { float, Fn, If, positionWorld, select, smoothstep, sqrt, texture, uniform, uv, vec2, vec3, vec4, max, clamp, renderGroup } from 'three/tsl';
import { fx } from './shaderfx';
import { holdShadows } from './world';

/** Layer 3: drawn only into the top-down map (e.g. every tree as a solid low-poly model). */
export const TOPDOWN = 3;
/** Layer 4: temporary layer used once during bake to capture ground-only depth (terrain + plaza). */
const TOPDOWN_GROUND = 4;

const SPAN = 520; // m covered, centred on the plaza
const RES = 2048; // ~0.25 m texels for occlusion bake
const FALLBACK_RES = 512; // ~1 m texels for SSR off-screen height + colour fallback
const CAM_Y = 300, NEAR = 1, FAR = 400;

export interface TopDownFallback {
  /** 512² HalfFloat texture: rgb = top-down lit colour, a = world top-surface height (m, -1000 outside). */
  texture: THREE.Texture;
  /** World-space span covered (m), centred at (0, 0). */
  span: number;
}

export interface WorldOcclusion {
  uniforms: { uWaoOn: { value: number }; uWaoDebug: { value: number } };
  /** Baked top-down colour + height map for SSR's off-screen fallback chain. */
  fallback: TopDownFallback;
  /** Draw the height map and pre-bake the 2D occlusion + SSR fallback textures (the world is static, so once). */
  bake(renderer: THREE.WebGPURenderer, scene: THREE.Scene, hide: THREE.Object3D[], groundMeshes: THREE.Object3D[]): void;
  /** Refresh the top-down fallback's lit colour when time of day / lighting changes (same cadence as IBL capture). */
  refreshFallback(renderer: THREE.WebGPURenderer, scene: THREE.Scene, hide: THREE.Object3D[]): void;
  /** Make a lit node material read the pre-baked occlusion map. */
  addTo(material: THREE.NodeMaterial): void;
}

export function buildWorldOcclusion(): WorldOcclusion {
  const topDepthTex = new THREE.DepthTexture(RES, RES);
  topDepthTex.type = THREE.UnsignedIntType;
  const topRT = new THREE.RenderTarget(RES, RES, { depthTexture: topDepthTex });
  const groundDepthTex = new THREE.DepthTexture(RES, RES);
  groundDepthTex.type = THREE.UnsignedIntType;
  const groundRT = new THREE.RenderTarget(RES, RES, { depthTexture: groundDepthTex });

  const cam = new THREE.OrthographicCamera(-SPAN / 2, SPAN / 2, SPAN / 2, -SPAN / 2, NEAR, FAR);
  cam.position.set(0, CAM_Y, 0);
  cam.up.set(0, 0, -1);
  cam.lookAt(0, 0, 0);
  cam.updateMatrixWorld();
  cam.layers.set(0);
  cam.layers.enable(TOPDOWN);

  const groundCam = cam.clone();
  groundCam.layers.set(TOPDOWN_GROUND);

  // Convert top-surface depth to world heights once in a filterable half-float texture, then pre-bake the 29-tap
  // cover + horizon occlusion into a single 2D texture so runtime terrain/plaza/grass shading costs 1 tap instead of 29.
  const heightRT = new THREE.RenderTarget(RES, RES, { type: THREE.HalfFloatType, depthBuffer: false });
  heightRT.texture.minFilter = heightRT.texture.magFilter = THREE.LinearFilter;
  heightRT.texture.generateMipmaps = false;

  const waoRT = new THREE.RenderTarget(RES, RES, { type: THREE.UnsignedByteType, depthBuffer: false });
  waoRT.texture.minFilter = waoRT.texture.magFilter = THREE.LinearFilter;
  waoRT.texture.generateMipmaps = false;
  waoRT.texture.name = 'world occlusion';

  // Compact 512² targets for SSR's top-down height-map fallback: height is kept once (1 MB), colour is refreshed only
  // when lighting changes (same cadence as captureEnv), and both pack into `fallbackRT` (rgb = colour, a = height).
  const topColorRT = new THREE.RenderTarget(FALLBACK_RES, FALLBACK_RES, { type: THREE.HalfFloatType });
  topColorRT.texture.minFilter = topColorRT.texture.magFilter = THREE.LinearFilter;
  topColorRT.texture.generateMipmaps = false;
  topColorRT.texture.name = 'top-down: colour';

  const heightSmallRT = new THREE.RenderTarget(FALLBACK_RES, FALLBACK_RES, { type: THREE.HalfFloatType, depthBuffer: false });
  heightSmallRT.texture.minFilter = heightSmallRT.texture.magFilter = THREE.LinearFilter;
  heightSmallRT.texture.generateMipmaps = false;
  heightSmallRT.texture.name = 'top-down: height (512)';

  const fallbackRT = new THREE.RenderTarget(FALLBACK_RES, FALLBACK_RES, { type: THREE.HalfFloatType, depthBuffer: false });
  fallbackRT.texture.minFilter = fallbackRT.texture.magFilter = THREE.LinearFilter;
  fallbackRT.texture.generateMipmaps = false;
  fallbackRT.texture.name = 'top-down: SSR fallback';

  const depthToY = (d: THREE.Node<'float'>) => select(d.greaterThanEqual(1), float(-1000), float(CAM_Y - NEAR).sub(d.mul(FAR - NEAR)));
  const convertMat = new THREE.NodeMaterial();
  convertMat.fragmentNode = vec4(depthToY(texture(topDepthTex, uv()).x), 0, 0, 1);
  const convert = new THREE.QuadMesh(convertMat);

  // Downsample 2048² heightRT once into 512² heightSmallRT so the large heightRT can still be freed after startup.
  const copyHeightMat = new THREE.NodeMaterial();
  copyHeightMat.fragmentNode = vec4(texture(heightRT.texture, uv()).r, 0, 0, 1);
  const copyHeight = new THREE.QuadMesh(copyHeightMat);

  // Pack finite-clamped top-down lit colour (.rgb) and world height (.a) into fallbackRT.
  const packMat = new THREE.NodeMaterial();
  packMat.fragmentNode = Fn(() => {
    const c = texture(topColorRT.texture, uv()).rgb;
    const t = c.r.add(c.g).add(c.b);
    const safeC = select(t.greaterThanEqual(0).and(t.lessThan(1.0e30)), clamp(c, 0, 6.0), vec3(0));
    const h = texture(heightSmallRT.texture, uv()).r;
    return vec4(safeC, h);
  })();
  const packQuad = new THREE.QuadMesh(packMat);

  // Pre-bake pass: evaluates the exact 29-tap cover + horizon occlusion once per texel using the ground height at uv().
  const heights = heightRT.texture;
  const bakeMat = new THREE.NodeMaterial();
  const invSpan = 1 / SPAN;
  const topHAt = (t: THREE.Node<'vec2'>) => {
    const inside = t.x.greaterThanEqual(0).and(t.y.greaterThanEqual(0)).and(t.x.lessThanEqual(1)).and(t.y.lessThanEqual(1));
    return select(inside, texture(heights, t).level(float(0)).r, float(-1e3));
  };
  bakeMat.fragmentNode = Fn(() => {
    const puv = uv().toVar();
    const py = depthToY(texture(groundDepthTex, puv).x).toVar();
    // Cover: is something well above this spot (a crown, a beam)? Five taps a metre apart soften its edge.
    const covered = (dx: number, dz: number) => smoothstep(0.5, 2.0, topHAt(puv.add(vec2(dx * invSpan, dz * invSpan))).sub(py));
    const cover = covered(0, 0).add(covered(1, 0)).add(covered(-1, 0)).add(covered(0, 1)).add(covered(0, -1)).div(5);
    // Horizon: in 8 directions, the steepest rise within 12 m (the elevation of the surroundings' skyline).
    let horizon: THREE.Node<'float'> = float(0);
    for (let i = 0; i < 8; i++) {
      const a = i * 0.7853982 + 0.39;
      const dx = Math.cos(a) * invSpan, dz = Math.sin(a) * invSpan;
      const rise = (r: number) => topHAt(puv.add(vec2(dx * r, dz * r))).sub(py).sub(0.3).div(r);
      const t = max(max(max(float(0), rise(1.5)), rise(4.0)), rise(12.0));
      horizon = horizon.add(t.div(sqrt(t.mul(t).add(1)))); // tan → sin of the elevation: the share of sky blocked
    }
    const occ = clamp(float(1).sub(cover.mul(0.85)).mul(float(1).sub(horizon.div(8).mul(0.9))), 0, 1);
    return vec4(occ, occ, occ, 1);
  })();
  const bakeQuad = new THREE.QuadMesh(bakeMat);

  const uWaoOn = uniform(1).setGroup(renderGroup), uWaoDebug = uniform(0).setGroup(renderGroup);
  // World xz → the map's texture coordinates. A render target's texture is addressed top-down (v = 0 at NDC y = +1).
  const topMat = uniform(new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse)).setGroup(renderGroup);
  const waoTex = waoRT.texture;

  const depthOnly = new THREE.MeshBasicNodeMaterial({ colorWrite: false });
  depthOnly.lights = false; // prevent MeshBasicNodeMaterial from triggering shadow passes during bake
  const prevClearCol = new THREE.Color();
  let heightReady = false;

  function renderFallbackColor(renderer: THREE.WebGPURenderer, scene: THREE.Scene, hide: THREE.Object3D[]): void {
    const vis = hide.map((o) => o.visible);
    for (const o of hide) o.visible = false;
    const restoreShadows = holdShadows(scene);
    const prevTarget = renderer.getRenderTarget();
    const prevAlpha = renderer.getClearAlpha();
    renderer.getClearColor(prevClearCol);
    try {
      renderer.setRenderTarget(topColorRT);
      renderer.setClearColor(0x000000, 0);
      renderer.clear();
      renderer.render(scene, cam);
      renderer.setRenderTarget(fallbackRT);
      packQuad.render(renderer);
    } finally {
      renderer.setClearColor(prevClearCol, prevAlpha);
      renderer.setRenderTarget(prevTarget);
      restoreShadows();
      hide.forEach((o, i) => { o.visible = vis[i]; });
    }
  }

  return {
    uniforms: { uWaoOn, uWaoDebug },
    fallback: { texture: fallbackRT.texture, span: SPAN },
    bake(renderer, scene, hide, groundMeshes) {
      const vis = hide.map((o) => o.visible);
      for (const o of hide) o.visible = false;
      for (const g of groundMeshes) g.layers.enable(TOPDOWN_GROUND);
      const restoreShadows = holdShadows(scene);
      const prevOverride = scene.overrideMaterial, prevTarget = renderer.getRenderTarget();
      try {
        scene.overrideMaterial = depthOnly;
        renderer.setRenderTarget(topRT);
        renderer.clear();
        renderer.render(scene, cam);
        renderer.setRenderTarget(groundRT);
        renderer.clear();
        renderer.render(scene, groundCam);
        scene.overrideMaterial = prevOverride;
        renderer.setRenderTarget(heightRT);
        convert.render(renderer);
        renderer.setRenderTarget(heightSmallRT);
        copyHeight.render(renderer);
        renderer.setRenderTarget(waoRT);
        bakeQuad.render(renderer);
        heightReady = true;
      } finally {
        scene.overrideMaterial = prevOverride;
        renderer.setRenderTarget(prevTarget);
        restoreShadows();
        for (const g of groundMeshes) g.layers.disable(TOPDOWN_GROUND);
        hide.forEach((o, i) => { o.visible = vis[i]; });
      }
      renderFallbackColor(renderer, scene, hide);
      // Free the temporary 2048² bake targets once the GPU submit has finished (~40 MB VRAM).
      window.setTimeout(() => {
        topDepthTex.dispose();
        topRT.dispose();
        groundDepthTex.dispose();
        groundRT.dispose();
        heightRT.dispose();
        depthOnly.dispose();
        convertMat.dispose();
        copyHeightMat.dispose();
        bakeMat.dispose();
      }, 1500);
    },
    refreshFallback(renderer, scene, hide) {
      if (!heightReady) return;
      renderFallbackColor(renderer, scene, hide);
    },
    addTo(material) {
      // Single bilinear lookup into the pre-baked occlusion map, skipped entirely when worldAo is toggled off.
      const wao = Fn(() => {
        const out = float(1).toVar();
        If(uWaoOn.greaterThan(0.5), () => {
          const c = topMat.mul(vec4(positionWorld.x, 0, positionWorld.z, 1));
          const t = vec2(c.x.mul(0.5).add(0.5), float(0.5).sub(c.y.mul(0.5))).toVar();
          const inside = t.x.greaterThanEqual(0).and(t.y.greaterThanEqual(0)).and(t.x.lessThanEqual(1)).and(t.y.lessThanEqual(1));
          out.assign(select(inside, texture(waoTex, t).level(float(0)).r, float(1)));
        });
        return out;
      })().toVar('wao');
      fx(material).add({
        id: 'wao',
        slots: {
          ao: (prev) => prev.mul(wao),
          output: (prev) => select(uWaoDebug.greaterThan(0.5), vec4(vec3(wao), 1), prev),
        },
      });
    },
  };
}
