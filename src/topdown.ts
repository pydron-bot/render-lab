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
import { float, Fn, mix, positionWorld, select, smoothstep, sqrt, texture, uniform, uv, vec2, vec3, vec4, max, clamp, renderGroup } from 'three/tsl';
import { fx } from './shaderfx';

/** Layer 3: drawn only into the top-down map (e.g. every tree as a solid low-poly model). */
export const TOPDOWN = 3;

const SPAN = 520; // m covered, centred on the plaza
const RES = 2048; // ~0.25 m texels
const CAM_Y = 300, NEAR = 1, FAR = 400;

export interface WorldOcclusion {
  uniforms: { uWaoOn: { value: number }; uWaoDebug: { value: number } };
  /** Draw the height map (the world is static, so once). */
  bake(renderer: THREE.WebGPURenderer, scene: THREE.Scene, hide: THREE.Object3D[]): void;
  /** Make a lit node material read the map. */
  addTo(material: THREE.NodeMaterial): void;
}

export function buildWorldOcclusion(): WorldOcclusion {
  const depthTexture = new THREE.DepthTexture(RES, RES);
  depthTexture.type = THREE.UnsignedIntType;
  const rt = new THREE.RenderTarget(RES, RES, { depthTexture });
  const cam = new THREE.OrthographicCamera(-SPAN / 2, SPAN / 2, SPAN / 2, -SPAN / 2, NEAR, FAR);
  cam.position.set(0, CAM_Y, 0);
  cam.up.set(0, 0, -1);
  cam.lookAt(0, 0, 0);
  cam.updateMatrixWorld();
  cam.layers.set(0);
  cam.layers.enable(TOPDOWN);
  // The depth is turned into heights in a half-float texture once after the bake, so it can be filtered: read
  // unfiltered, the 25 cm texels show as blocks round small things like the benches.
  const heightRT = new THREE.RenderTarget(RES, RES, { type: THREE.HalfFloatType, depthBuffer: false });
  heightRT.texture.minFilter = heightRT.texture.magFilter = THREE.LinearFilter;
  heightRT.texture.generateMipmaps = false;
  // Orthographic depth is linear: height = camera height - (near + depth × (far - near)). Nothing drawn = very low.
  const convertMat = new THREE.NodeMaterial();
  const d = texture(depthTexture, uv()).x;
  convertMat.fragmentNode = vec4(select(d.greaterThanEqual(1), float(-1000), float(CAM_Y - NEAR).sub(d.mul(FAR - NEAR))), 0, 0, 1);
  const convert = new THREE.QuadMesh(convertMat);

  const uWaoOn = uniform(1).setGroup(renderGroup), uWaoDebug = uniform(0).setGroup(renderGroup);
  // World xz → the map's texture coordinates. A render target's texture is addressed top-down (v = 0 at NDC y = +1).
  const topMat = uniform(new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse)).setGroup(renderGroup);
  const heights = heightRT.texture;
  type V2 = THREE.Node<'vec2'>;
  type V3 = THREE.Node<'vec3'>;
  /** The world's top surface height at a ground position (or very low outside the map). */
  const topH = Fn(([xz]: [V2]) => {
    const c = topMat.mul(vec4(xz.x, 0, xz.y, 1));
    const t = vec2(c.x.mul(0.5).add(0.5), float(0.5).sub(c.y.mul(0.5))).toVar();
    const inside = t.x.greaterThanEqual(0).and(t.y.greaterThanEqual(0)).and(t.x.lessThanEqual(1)).and(t.y.lessThanEqual(1));
    return select(inside, texture(heights, t).level(float(0)).r, float(-1e3));
  });

  const worldOcclusion = Fn(([p]: [V3]) => {
    // Cover: is something well above this spot (a crown, a beam)? Five taps a metre apart soften its edge.
    const covered = (o: [number, number]) => smoothstep(0.5, 2.0, topH(p.xz.add(vec2(o[0], o[1]))).sub(p.y));
    const cover = covered([0, 0]).add(covered([1, 0])).add(covered([-1, 0])).add(covered([0, 1])).add(covered([0, -1])).div(5);
    // Horizon: in 8 directions, the steepest rise within 12 m (the elevation of the surroundings' skyline).
    let horizon: THREE.Node<'float'> = float(0);
    for (let i = 0; i < 8; i++) {
      const a = i * 0.7853982 + 0.39;
      const dir = vec2(Math.cos(a), Math.sin(a));
      const rise = (r: number) => topH(p.xz.add(dir.mul(r))).sub(p.y).sub(0.3).div(r);
      const t = max(max(max(float(0), rise(1.5)), rise(4.0)), rise(12.0));
      horizon = horizon.add(t.div(sqrt(t.mul(t).add(1)))); // tan → sin of the elevation: the share of sky blocked
    }
    return clamp(float(1).sub(cover.mul(0.85)).mul(float(1).sub(horizon.div(8).mul(0.9))), 0, 1);
  });
  // No setLayout on these two: a uniform read inside a function with a layout is left out of the fragment shader's
  // uniform struct in r186 ("struct member nodeUniform0 not found"), so they are inlined (29 lookups).

  const depthOnly = new THREE.MeshBasicNodeMaterial({ colorWrite: false });

  return {
    uniforms: { uWaoOn, uWaoDebug },
    bake(renderer, scene, hide) {
      const vis = hide.map((o) => o.visible);
      for (const o of hide) o.visible = false;
      const prevOverride = scene.overrideMaterial, prevTarget = renderer.getRenderTarget();
      scene.overrideMaterial = depthOnly;
      renderer.setRenderTarget(rt);
      renderer.clear();
      renderer.render(scene, cam);
      scene.overrideMaterial = prevOverride;
      renderer.setRenderTarget(heightRT);
      convert.render(renderer);
      renderer.setRenderTarget(prevTarget);
      hide.forEach((o, i) => { o.visible = vis[i]; });
    },
    addTo(material) {
      // Large-scale occlusion dims the sky light (ambient and reflections); the sun's own shadow map handles direct
      // light. positionWorld is the final position, so any vertex animation (grass wind) is included.
      const wao = select(uWaoOn.greaterThan(0.5), worldOcclusion(positionWorld), float(1)).toVar('wao');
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
