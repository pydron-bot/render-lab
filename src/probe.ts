/**
 * A local reflection probe: the scene itself (not just the sky) rendered into
 * a small cube map and prefiltered by roughness (PMREM, the split-sum
 * prefilter), then used as the scene's environment. Metal spheres, the wet
 * plaza and the knot then reflect the colonnade, the trees and the hills.
 *
 * RDR2 renders such a cube map EVERY frame from the camera's position: a thin
 * G-buffer of static, opaque, low-LOD geometry only, relit and prefiltered.
 * Here: "baked" draws it once at the plaza (and again when the sun moves);
 * "live" follows the camera and draws one face a frame, so the full cube
 * refreshes every 6 frames, which is how engines spread the cost.
 */
import * as THREE from 'three';
import type { World } from './world';
import { PLAZA_TOP } from './world';

const SIZE = 128;

export interface Probe {
  /** Bake the whole cube now at `at` and make it the scene's environment. */
  bake(renderer: THREE.WebGLRenderer, at: THREE.Vector3): void;
  /** Draw the next face at `at`; after the sixth, prefilter and swap it in. */
  step(renderer: THREE.WebGLRenderer, at: THREE.Vector3): void;
  /** The plaza's probe position. */
  home: THREE.Vector3;
  dispose(): void;
}

export function buildProbe(world: World, hide: THREE.Object3D[]): Probe {
  // Faces are drawn in full float: the sun's highlight in a near-mirror puddle is far past half-float's 65504 and
  // would be infinite, which the prefilter smears into white glare and black NaN holes. Each face is then copied,
  // clamped, into the half-float cube the prefilter reads (the main view has the same clamp in its post chain).
  // Nearest filtering: the copy is texel-for-texel, and linear filtering of float textures needs OES_texture_float_linear,
  // which some GPUs lack (the cube would then sample as black).
  const rawRT = new THREE.WebGLCubeRenderTarget(SIZE, {
    type: THREE.FloatType, generateMipmaps: false, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
  });
  const cubeRT = new THREE.WebGLCubeRenderTarget(SIZE, { type: THREE.HalfFloatType, generateMipmaps: false });
  const cube = new THREE.CubeCamera(0.3, 6000, rawRT);
  const clampScene = new THREE.Scene();
  clampScene.add(new THREE.Mesh(new THREE.BoxGeometry(10, 10, 10), new THREE.ShaderMaterial({
    side: THREE.BackSide, depthTest: false, depthWrite: false,
    uniforms: { tCube: { value: rawRT.texture } },
    vertexShader: 'varying vec3 vDir; void main() { vDir = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    fragmentShader: `uniform samplerCube tCube; varying vec3 vDir;
      void main() {
        // No isnan(): ANGLE/D3D may compile it away. Clamp first (inf -> 6e4) so the rescale below can't make
        // inf * 0 = NaN, then reject anything that still fails an ordinary comparison (NaN fails them all).
        vec3 c = textureCube(tCube, vDir).rgb;
        float t = c.r + c.g + c.b;
        c = (t >= 0.0 && t < 1.0e30) ? clamp(c, 0.0, 6.0e4) : vec3(0.0);
        float m = max(max(c.r, c.g), c.b);
        gl_FragColor = vec4(m > 16.0 ? c * (16.0 / m) : c, 1.0);
      }`,
  })));
  const copyCube = new THREE.CubeCamera(1, 20, cubeRT);
  // Default layer (opaque scene) plus the sky's layer; sprites and particles are hidden below.
  for (const c of cube.children as THREE.Camera[]) c.layers.enable(1);
  let pmrem: THREE.PMREMGenerator | null = null;
  let envRT: THREE.WebGLRenderTarget | null = null;
  let face = 0;
  const su = world.sky.material.uniforms;

  /** Render faces [from, to) with the probe's simplifications, then restore the scene. */
  function draw(renderer: THREE.WebGLRenderer, at: THREE.Vector3, from: number, to: number): void {
    for (const c of [cube, copyCube]) {
      if (c.coordinateSystem !== renderer.coordinateSystem) {
        c.coordinateSystem = renderer.coordinateSystem;
        c.updateCoordinateSystem();
        c.updateMatrixWorld(true);
      }
    }
    cube.position.copy(at);
    cube.updateMatrixWorld(true);
    // Low detail, opaque only: no grass, particles, sprites or flare; the cheap water (no mirror render inside a probe).
    const vis = hide.map((o) => o.visible);
    for (const o of hide) o.visible = false;
    const water = world.water.visible;
    world.water.visible = false;
    world.cheapWater.visible = true;
    // As in the sky capture: no sun disc and a weaker halo (the sun's light comes from the directional light).
    const disc = su.showSunDisc.value, mie = su.mieCoefficient.value;
    su.showSunDisc.value = 0;
    su.mieCoefficient.value = mie * 0.25;
    const prevTarget = renderer.getRenderTarget(), prevFace = renderer.getActiveCubeFace(), prevMip = renderer.getActiveMipmapLevel();
    const prevXr = renderer.xr.enabled;
    renderer.xr.enabled = false;
    const cams = cube.children as THREE.PerspectiveCamera[], copies = copyCube.children as THREE.PerspectiveCamera[];
    for (let i = from; i < to; i++) {
      renderer.setRenderTarget(rawRT, i);
      renderer.clear();
      renderer.render(world.scene, cams[i]);
    }
    for (let i = from; i < to; i++) {
      renderer.setRenderTarget(cubeRT, i);
      renderer.render(clampScene, copies[i]);
    }
    renderer.xr.enabled = prevXr;
    renderer.setRenderTarget(prevTarget, prevFace, prevMip);
    su.showSunDisc.value = disc;
    su.mieCoefficient.value = mie;
    world.water.visible = water;
    world.cheapWater.visible = !water;
    hide.forEach((o, i) => { o.visible = vis[i]; });
  }

  function filter(renderer: THREE.WebGLRenderer): void {
    pmrem ??= new THREE.PMREMGenerator(renderer);
    // Prefilter into the same target each time (no allocation per refresh).
    envRT = pmrem.fromCubemap(cubeRT.texture, envRT);
    world.scene.environment = envRT.texture;
  }

  return {
    home: new THREE.Vector3(0, PLAZA_TOP + 1.6, 0),
    bake(renderer, at) {
      draw(renderer, at, 0, 6);
      filter(renderer);
      face = 0;
    },
    step(renderer, at) {
      draw(renderer, at, face, face + 1);
      face = (face + 1) % 6;
      if (face === 0) filter(renderer);
    },
    dispose() {
      rawRT.dispose();
      cubeRT.dispose();
      envRT?.dispose();
      pmrem?.dispose();
    },
  };
}
