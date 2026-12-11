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
import * as THREE from 'three';
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';

/** Layer 3: drawn only into the top-down map (e.g. every tree as a solid low-poly model). */
export const TOPDOWN = 3;

const SPAN = 520; // m covered, centred on the plaza
const RES = 2048; // ~0.25 m texels
const CAM_Y = 300, NEAR = 1, FAR = 400;

export interface WorldOcclusion {
  uniforms: {
    tTop: { value: THREE.Texture };
    uTopMat: { value: THREE.Matrix4 };
    uWaoOn: { value: number };
    uWaoDebug: { value: number };
  };
  /** Draw the height map (the world is static, so once). */
  bake(renderer: THREE.WebGLRenderer, scene: THREE.Scene, hide: THREE.Object3D[]): void;
  /** Make a lit material (Standard or Lambert) read the map. */
  addTo(material: THREE.Material): void;
}

const CHUNK = /* glsl */ `
uniform sampler2D tTop;
uniform mat4 uTopMat;
uniform float uWaoOn, uWaoDebug;
varying vec3 vWaoW;
// The world's top surface height at a ground position (or very low outside the map).
float topH(vec2 xz) {
  vec4 c = uTopMat * vec4(xz.x, 0.0, xz.y, 1.0);
  vec2 uv = c.xy * 0.5 + 0.5;
  if (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) return -1e3;
  return texture2D(tTop, uv).r;
}
float worldOcclusion(vec3 p) {
  // Cover: is something well above this spot (a crown, a beam)? Five taps a metre apart soften its edge.
  float cover = 0.0;
  cover += smoothstep(0.5, 2.0, topH(p.xz) - p.y);
  cover += smoothstep(0.5, 2.0, topH(p.xz + vec2(1.0, 0.0)) - p.y);
  cover += smoothstep(0.5, 2.0, topH(p.xz - vec2(1.0, 0.0)) - p.y);
  cover += smoothstep(0.5, 2.0, topH(p.xz + vec2(0.0, 1.0)) - p.y);
  cover += smoothstep(0.5, 2.0, topH(p.xz - vec2(0.0, 1.0)) - p.y);
  cover /= 5.0;
  // Horizon: in 8 directions, the steepest rise within 12 m (the elevation of the surroundings' skyline).
  float horizon = 0.0;
  for (int i = 0; i < 8; i++) {
    float a = float(i) * 0.7853982 + 0.39;
    vec2 d = vec2(cos(a), sin(a));
    float t = 0.0;
    t = max(t, (topH(p.xz + d * 1.5) - p.y - 0.3) / 1.5);
    t = max(t, (topH(p.xz + d * 4.0) - p.y - 0.3) / 4.0);
    t = max(t, (topH(p.xz + d * 12.0) - p.y - 0.3) / 12.0);
    horizon += t / sqrt(1.0 + t * t); // tan → sin of the elevation: the share of that direction's sky that is blocked
  }
  horizon /= 8.0;
  return clamp((1.0 - 0.85 * cover) * (1.0 - 0.9 * horizon), 0.0, 1.0);
}
`;

export function buildWorldOcclusion(): WorldOcclusion {
  const depthTexture = new THREE.DepthTexture(RES, RES);
  depthTexture.type = THREE.UnsignedIntType;
  const rt = new THREE.WebGLRenderTarget(RES, RES, { depthTexture });
  const cam = new THREE.OrthographicCamera(-SPAN / 2, SPAN / 2, SPAN / 2, -SPAN / 2, NEAR, FAR);
  cam.position.set(0, CAM_Y, 0);
  cam.up.set(0, 0, -1);
  cam.lookAt(0, 0, 0);
  cam.updateMatrixWorld();
  cam.layers.set(0);
  cam.layers.enable(TOPDOWN);
  // The depth is turned into heights in a half-float texture once after the bake: depth textures cannot be filtered
  // in WebGL 2, and read unfiltered the 25 cm texels show as blocks round small things like the benches.
  const heightRT = new THREE.WebGLRenderTarget(RES, RES, { type: THREE.HalfFloatType, depthBuffer: false });
  heightRT.texture.minFilter = heightRT.texture.magFilter = THREE.LinearFilter;
  heightRT.texture.generateMipmaps = false;
  const convert = new FullScreenQuad(new THREE.ShaderMaterial({
    uniforms: { tDepth: { value: depthTexture } },
    vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
    // Orthographic depth is linear: height = camera height - (near + depth × (far - near)). Nothing drawn = very low.
    fragmentShader: `uniform sampler2D tDepth; varying vec2 vUv;
      void main() {
        float d = texture2D(tDepth, vUv).r;
        gl_FragColor = vec4(d >= 1.0 ? -1000.0 : ${(CAM_Y - NEAR).toFixed(1)} - d * ${(FAR - NEAR).toFixed(1)}, 0.0, 0.0, 1.0);
      }`,
  }));
  const uniforms: WorldOcclusion['uniforms'] = {
    tTop: { value: heightRT.texture },
    uTopMat: { value: new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse) },
    uWaoOn: { value: 1 },
    uWaoDebug: { value: 0 },
  };
  const depthOnly = new THREE.MeshBasicMaterial({ colorWrite: false });

  return {
    uniforms,
    bake(renderer, scene, hide) {
      const vis = hide.map((o) => o.visible);
      for (const o of hide) o.visible = false;
      const prevOverride = scene.overrideMaterial, prevTarget = renderer.getRenderTarget();
      scene.overrideMaterial = depthOnly;
      renderer.setRenderTarget(rt);
      renderer.clear(true, true, false);
      renderer.render(scene, cam);
      renderer.setRenderTarget(heightRT);
      convert.render(renderer);
      renderer.setRenderTarget(prevTarget);
      scene.overrideMaterial = prevOverride;
      hide.forEach((o, i) => { o.visible = vis[i]; });
    },
    addTo(material) {
      const prev = material.onBeforeCompile, prevKey = material.customProgramCacheKey;
      material.onBeforeCompile = function (shader, r) {
        prev.call(this, shader, r);
        Object.assign(shader.uniforms, uniforms);
        // World position from the final view-space position, so any vertex animation (grass wind) is included.
        shader.vertexShader = shader.vertexShader
          .replace('#include <common>', '#include <common>\nvarying vec3 vWaoW;')
          .replace('#include <fog_vertex>', '#include <fog_vertex>\nvWaoW = transpose(mat3(viewMatrix)) * (mvPosition.xyz - viewMatrix[3].xyz);');
        shader.fragmentShader = shader.fragmentShader
          .replace('#include <common>', `#include <common>\n${CHUNK}`)
          .replace('#include <aomap_fragment>', `#include <aomap_fragment>
            // Large-scale occlusion dims the sky light (ambient and reflections); the sun's own shadow map handles direct light.
            float wao = uWaoOn > 0.5 ? worldOcclusion(vWaoW) : 1.0;
            reflectedLight.indirectDiffuse *= wao;
            reflectedLight.indirectSpecular *= wao;`)
          .replace('#include <dithering_fragment>', '#include <dithering_fragment>\nif (uWaoDebug > 0.5) gl_FragColor = vec4(vec3(wao), 1.0);');
      };
      const key = `${prevKey.call(material)}|wao`;
      material.customProgramCacheKey = () => key;
      material.needsUpdate = true;
    },
  };
}
