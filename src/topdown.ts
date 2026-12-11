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
const RES = 2048; // ~0.25 m texels
const CAM_Y = 300, NEAR = 1, FAR = 400;

export interface WorldOcclusion {
  uniforms: { uWaoOn: { value: number }; uWaoDebug: { value: number } };
  /** Draw the height map and pre-bake the 2D occlusion texture (the world is static, so once). */
  bake(renderer: THREE.WebGPURenderer, scene: THREE.Scene, hide: THREE.Object3D[], groundMeshes: THREE.Object3D[]): void;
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

  const depthToY = (d: THREE.Node<'float'>) => select(d.greaterThanEqual(1), float(-1000), float(CAM_Y - NEAR).sub(d.mul(FAR - NEAR)));
  const convertMat = new THREE.NodeMaterial();
  convertMat.fragmentNode = vec4(depthToY(texture(topDepthTex, uv()).x), 0, 0, 1);
  const convert = new THREE.QuadMesh(convertMat);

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

  return {
    uniforms: { uWaoOn, uWaoDebug },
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
        renderer.setRenderTarget(waoRT);
        bakeQuad.render(renderer);
      } finally {
        scene.overrideMaterial = prevOverride;
        renderer.setRenderTarget(prevTarget);
        restoreShadows();
        for (const g of groundMeshes) g.layers.disable(TOPDOWN_GROUND);
        hide.forEach((o, i) => { o.visible = vis[i]; });
      }
      // Free the temporary bake targets once the GPU submit has finished (~40 MB VRAM).
      window.setTimeout(() => {
        topDepthTex.dispose();
        topRT.dispose();
        groundDepthTex.dispose();
        groundRT.dispose();
        heightRT.dispose();
        depthOnly.dispose();
        convertMat.dispose();
        bakeMat.dispose();
      }, 1500);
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
