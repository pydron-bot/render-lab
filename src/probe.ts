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
import * as THREE from 'three/webgpu';
import { Fn, clamp, cubeTexture, max, positionLocal, select, vec3, vec4 } from 'three/tsl';
import { holdShadows, PLAZA_TOP, type World } from './world';

const SIZE = 128;

export interface Probe {
  /** Bake the whole cube now at `at` and make it the scene's environment. */
  bake(renderer: THREE.WebGPURenderer, at: THREE.Vector3): void;
  /** Draw the next face at `at`; after the sixth, prefilter and swap it in. */
  step(renderer: THREE.WebGPURenderer, at: THREE.Vector3): void;
  /** The plaza's probe position. */
  home: THREE.Vector3;
  dispose(): void;
}

export function buildProbe(world: World, hide: THREE.Object3D[]): Probe {
  // Use HalfFloatType (rgba16float): universally renderable & filterable on Safari/iPadOS WebGPU (without
  // float32-filterable) and WebGL 2 (without EXT_color_buffer_float), while clampMat still rejects Inf/NaN cleanly.
  const rawRT = new THREE.CubeRenderTarget(SIZE, {
    type: THREE.HalfFloatType, generateMipmaps: false, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
  });
  rawRT.texture.name = 'probe: scene';
  const cubeRT = new THREE.CubeRenderTarget(SIZE, { type: THREE.HalfFloatType, generateMipmaps: false });
  cubeRT.texture.name = 'probe: copy';
  const cube = new THREE.CubeCamera(0.3, 6000, rawRT);
  const clampScene = new THREE.Scene();
  // No isnan() (some compilers drop it): clamp first (inf -> 6e4) so the rescale below can't make inf * 0 = NaN, then
  // reject anything that still fails an ordinary comparison (NaN fails them all). Cap at 16 (as v0.5.0).
  const clampMat = new THREE.NodeMaterial();
  clampMat.side = THREE.BackSide;
  clampMat.depthTest = clampMat.depthWrite = false;
  clampMat.colorNode = Fn(() => {
    const c = cubeTexture(rawRT.texture, positionLocal).rgb;
    const t = c.r.add(c.g).add(c.b);
    const v = select(t.greaterThanEqual(0).and(t.lessThan(1.0e30)), clamp(c, 0, 6.0e4), vec3(0)).toVar();
    const m = max(max(v.r, v.g), v.b);
    return vec4(select(m.greaterThan(16), v.mul(m.reciprocal().mul(16)), v), 1);
  })();
  clampScene.add(new THREE.Mesh(new THREE.BoxGeometry(10, 10, 10), clampMat));
  const copyCube = new THREE.CubeCamera(1, 20, cubeRT);
  // Default layer (opaque scene) plus the sky's layer; sprites and particles are hidden below.
  for (const c of cube.children as THREE.Camera[]) c.layers.enable(1);
  let pmrem: THREE.PMREMGenerator | null = null;
  let envRT: THREE.RenderTarget | null = null;
  let stage = 0; // 0..5 = draw face, 6 = run PMREM prefilter on its own frame (never stacked with a cube draw)
  let stepTick = 0;
  let lastCaptureTime = 0;
  const lastCapturePos = new THREE.Vector3(1e9, 1e9, 1e9);
  const su = world.sky;

  /** Render faces [from, to) with the probe's simplifications, then restore the scene. */
  function draw(renderer: THREE.WebGPURenderer, at: THREE.Vector3, from: number, to: number): void {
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
    const crest = world.crestWater.mesh.visible;
    const water = world.water.visible;
    const cheap = world.cheapWater.visible;
    const cloudDomePrev = world.clouds.reflectionDome.visible;
    world.crestWater.mesh.visible = false;
    world.water.visible = false;
    world.cheapWater.visible = true;
    world.clouds.reflectionDome.visible = true;
    // As in the sky capture: no sun disc and a weaker halo (the sun's light comes from the directional light).
    const disc = su.showSunDisc.value, mie = su.mieCoefficient.value;
    su.showSunDisc.value = 0;
    su.mieCoefficient.value = mie * 0.25;
    const prevTarget = renderer.getRenderTarget(), prevFace = renderer.getActiveCubeFace(), prevMip = renderer.getActiveMipmapLevel();
    const prevXr = renderer.xr.enabled;
    renderer.xr.enabled = false;
    // The node renderer redraws a live shadow map for every new camera in a frame; the probe's six face cameras
    // would redraw them all six times. Hold every shadow (CSM cascades included) without traversing the whole scene.
    const restoreShadows = holdShadows(world.scene);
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
    restoreShadows();
    renderer.setRenderTarget(prevTarget, prevFace, prevMip);
    su.showSunDisc.value = disc;
    su.mieCoefficient.value = mie;
    world.crestWater.mesh.visible = crest;
    world.water.visible = water;
    world.cheapWater.visible = cheap;
    world.clouds.reflectionDome.visible = cloudDomePrev;
    hide.forEach((o, i) => { o.visible = vis[i]; });
  }

  function filter(renderer: THREE.WebGPURenderer): void {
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
      stage = 0;
      stepTick = 0;
      lastCapturePos.copy(at);
      lastCaptureTime = performance.now();
    },
    step(renderer, at) {
      const now = performance.now();
      // When stationary, hold the freshly baked probe for 550 ms before starting the next rolling refresh
      // (eliminates constant 7 ms PMREM stalls every 6 frames on static cameras while still catching drifting clouds/boat).
      if (stage === 0 && at.distanceToSquared(lastCapturePos) < 0.12 && now - lastCaptureTime < 550) {
        return;
      }
      // Pace rolling live updates to 1 stage every 2 frames (~4.3 Hz full cube refresh) and run PMREM on stage 6 alone.
      stepTick++;
      if ((stepTick & 1) === 1) return;
      if (stage < 6) {
        draw(renderer, at, stage, stage + 1);
        stage++;
      } else {
        filter(renderer);
        stage = 0;
        lastCapturePos.copy(at);
        lastCaptureTime = now;
      }
    },
    dispose() {
      rawRT.dispose();
      cubeRT.dispose();
      envRT?.dispose();
      pmrem?.dispose();
    },
  };
}
