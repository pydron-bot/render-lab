/**
 * Volumetric light on the node renderer (TSL), the port of v0.5.0's GLSL in post.ts:
 *
 * March the first 60 m of air along each pixel's ray, each step asking "is the sun visible from here?" (a depth map
 * drawn from the sun: a shadow map for the air). Lit air scatters sunlight toward the eye (Henyey-Greenstein phase:
 * mostly forward, so shafts glow when you face the sun). The start of each ray is offset by blue noise, which trades
 * banding for fine noise that accumulation removes. The march returns the scattered light (rgb) and the air's
 * transmittance (a).
 *
 * Two qualities: every pixel marching 40 steps each frame, or {@link VolumetricLightNode}: a quarter of the pixels
 * marching 16 steps, accumulated over frames by a {@link TemporalHistory} and upsampled by depth.
 */
import * as THREE from 'three/webgpu';
import {
  abs, clamp, context, dot, exp, float, floor, Fn, getViewPosition, ivec2, Loop, max, min, pow, screenUV, select, step, texture,
  uniform, vec3, vec4,
} from 'three/tsl';
import { blueNoiseNode } from './bluenoise';
import { TemporalHistory } from './history-node';
import { holdShadows } from './world';

/** TSL node graphs here mix many node types; typed loosely, checked by building them (both backends). */
type N = any; // eslint-disable-line @typescript-eslint/no-explicit-any

/** The uniforms the march reads, owned by the post chain and set each frame. */
export interface VolUniforms {
  projInv: N; camWorld: N; camPos: N; sunDir: N; sunCol: N; density: N;
  /** World → the sun map's texture coordinates (xy) and depth (z). */
  volMat: N;
  /** 1 while the sun is up, 0 otherwise (no shafts, no extinction). */
  strength: N;
}

/** The air's shadow map: a depth map of the default layer (not sky, water, impostor cards) seen from the sun. */
export class VolShadow {
  readonly rt: THREE.RenderTarget;
  readonly cam = new THREE.OrthographicCamera(-75, 75, 75, -75, 1, 600);
  readonly depth: N;
  private readonly depthOnly = new THREE.MeshBasicNodeMaterial({ colorWrite: false });
  private readonly bias = new THREE.Matrix4();
  private readonly f = new THREE.Vector3();

  constructor(renderer: THREE.WebGPURenderer, readonly size = 1024) {
    // MeshBasicNodeMaterial defaults to lights = true in three r186, which attaches lightsNode and triggers every
    // live shadow map to re-render for volShadow.cam; disable lights so this stays a pure depth pass.
    this.depthOnly.lights = false;
    const depthTexture = new THREE.DepthTexture(size, size);
    depthTexture.type = THREE.UnsignedIntType;
    this.rt = new THREE.RenderTarget(size, size, { depthTexture });
    this.rt.texture.name = 'volumetric: sun depth map';
    this.depth = texture(depthTexture);
    this.cam.layers.set(0);
    // Projection for this backend's depth range (WebGPU: z in [0, 1]; WebGL 2: [-1, 1]).
    this.cam.coordinateSystem = renderer.coordinateSystem;
    this.cam.updateProjectionMatrix();
    // NDC → texture coordinates (running down from the top on both backends) and stored depth.
    const z = renderer.coordinateSystem === THREE.WebGLCoordinateSystem ? 0.5 : 1;
    this.bias.set(0.5, 0, 0, 0.5, 0, -0.5, 0, 0.5, 0, 0, z, 1 - z, 0, 0, 0, 1);
  }

  /** Draw the depth map around `focus` and update `volMat`, the matrix the march looks points up with. */
  render(renderer: THREE.Renderer, scene: THREE.Scene, focus: THREE.Vector3, sunDir: THREE.Vector3, volMat: THREE.Matrix4, hide: THREE.Object3D[] = []): void {
    // Snap the focus to the map's texels (on the ground plane) so the shafts don't shimmer as the camera moves.
    const texel = 150 / this.size;
    const f = this.f.copy(focus);
    f.x = Math.round(f.x / texel) * texel;
    f.z = Math.round(f.z / texel) * texel;
    this.cam.position.copy(f).addScaledVector(sunDir, 300);
    this.cam.up.set(0, 1, 0);
    if (Math.abs(sunDir.y) > 0.99) this.cam.up.set(0, 0, 1);
    this.cam.lookAt(f);
    this.cam.updateMatrixWorld();
    volMat.multiplyMatrices(this.bias, this.cam.projectionMatrix).multiply(this.cam.matrixWorldInverse);
    const vis = hide.map((o) => o.visible);
    for (const o of hide) o.visible = false;
    const restoreShadows = holdShadows(scene);
    const prevOverride = scene.overrideMaterial, prevTarget = renderer.getRenderTarget();
    try {
      scene.overrideMaterial = this.depthOnly;
      renderer.setRenderTarget(this.rt);
      renderer.clear(true, true, false);
      renderer.render(scene, this.cam);
    } finally {
      renderer.setRenderTarget(prevTarget);
      scene.overrideMaterial = prevOverride;
      restoreShadows();
      hide.forEach((o, i) => { o.visible = vis[i]; });
    }
  }

  dispose(): void {
    this.rt.depthTexture?.dispose();
    this.rt.dispose();
    this.depthOnly.dispose();
  }
}

/** The march along `dir` for `march` metres (TSL; call inside an Fn). */
export function marchLight(u: VolUniforms, sunMap: N, dir: N, march: N, jitter: N, steps: number): N {
  const stepL = march.div(steps).toVar();
  const g = 0.55;
  const mu0 = dot(dir, u.sunDir);
  const phase = float(1 - g * g).div(pow(float(1 + g * g).sub(mu0.mul(2 * g)), 1.5)).mul(0.25).add(0.15);
  const scat = float(0).toVar(), trans = float(1).toVar();
  Loop(steps, ({ i }: { i: N }) => {
    const p = u.camPos.add(dir.mul(float(i).add(jitter).mul(stepL))).toVar();
    // Ground haze: thick in the first few metres (where the shadows are), thin above.
    const dens = u.density.mul(14).mul(exp(max(p.y, 0).mul(-0.22))).toVar();
    const s = u.volMat.mul(vec4(p, 1)).toVar();
    const n = s.xyz.div(s.w).toVar();
    const inside = n.x.greaterThanEqual(0).and(n.y.greaterThanEqual(0)).and(n.x.lessThanEqual(1)).and(n.y.lessThanEqual(1)).and(n.z.lessThanEqual(1));
    const vis = select(inside, step(n.z, sunMap.sample(clamp(n.xy, 0, 1)).r.add(0.0015)), float(1));
    scat.addAssign(trans.mul(dens).mul(stepL).mul(vis));
    trans.mulAssign(exp(dens.negate().mul(stepL)));
  });
  return vec4((u.sunCol as N).mul(phase).mul(scat).mul(u.strength).mul(1.6), trans);
}

/** This pixel's ray: direction, marched length (60 m at most, also through the sky) and linear depth. */
function ray(u: VolUniforms, depth: N): { dir: N; march: N; viewDepth: N } {
  const d0 = depth.sample(screenUV).r.toVar();
  const sky = d0.greaterThanEqual(1);
  const vp = getViewPosition(screenUV, select(sky, 0.9999, d0), u.projInv).toVar();
  const wp = u.camWorld.mul(vec4(vp, 1)).xyz;
  const r = wp.sub(u.camPos).toVar();
  const dist = r.length().toVar();
  return { dir: r.div(dist), march: min(select(sky, float(60), dist), 60), viewDepth: select(sky, float(1e4), vp.z.negate()) };
}

/** Full resolution, every frame: 40 steps for every pixel. */
export function volumetricFull(u: VolUniforms, sunMap: N, depth: N): N {
  return Fn(() => {
    const r = ray(u, depth);
    return marchLight(u, sunMap, r.dir, r.march, blueNoiseNode(), 40);
  })();
}

/**
 * Half resolution + history: a quarter of the pixels march 16 steps each frame (drawn in updateBefore), history
 * averages the blue-noise jitter away even while the camera moves, and the node's value is the light upsampled to
 * full resolution by depth.
 */
export class VolumetricLightNode extends THREE.TempNode {
  static get type(): string { return 'VolumetricLightNode'; }
  readonly history: TemporalHistory;
  private readonly march = new THREE.RenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
  private readonly marchMat = new THREE.NodeMaterial();
  private readonly quad = new THREE.QuadMesh(this.marchMat);
  private readonly volSize = uniform(new THREE.Vector2(1, 1));
  private readonly size = new THREE.Vector2();
  private state = undefined as unknown as THREE.RendererUtils.RendererState;

  constructor(private readonly u: VolUniforms, private readonly sunMap: N, private readonly depth: N) {
    super('vec4');
    this.march.texture.generateMipmaps = false;
    this.march.texture.name = 'volumetric: half-res march';
    this.history = new TemporalHistory(texture(this.march.texture), depth, u.projInv, u.camWorld);
    this.updateBeforeType = THREE.NodeUpdateType.FRAME;
  }

  updateBefore(frame: THREE.NodeFrame): undefined {
    const renderer = frame.renderer as THREE.Renderer;
    this.state = THREE.RendererUtils.resetRendererState(renderer, this.state);
    renderer.getDrawingBufferSize(this.size);
    const w = Math.max(1, Math.ceil(this.size.x / 2)), h = Math.max(1, Math.ceil(this.size.y / 2));
    if (w !== this.march.width || h !== this.march.height) this.march.setSize(w, h);
    this.history.setSize(w, h);
    this.volSize.value.set(w, h);
    renderer.setRenderTarget(this.march);
    this.quad.render(renderer);
    this.history.resolve(renderer);
    THREE.RendererUtils.restoreRendererState(renderer, this.state);
    return undefined;
  }

  setup(builder: THREE.NodeBuilder): N {
    const shared = context((builder as N).getSharedContext());
    this.marchMat.contextNode = shared;
    this.marchMat.fragmentNode = Fn(() => {
      const r = ray(this.u, this.depth);
      return marchLight(this.u, this.sunMap, r.dir, r.march, blueNoiseNode(), 16);
    })();
    this.marchMat.needsUpdate = true;
    this.history.setup(shared);

    // The light was marched at half resolution: upsample it from the 4 nearest texels, each weighted by how close
    // its depth is to this pixel's, so shafts don't bleed across the edges of pillars and trees.
    const light = this.history.color, meta = this.history.meta;
    return Fn(() => {
      const depth = ray(this.u, this.depth).viewDepth.toVar();
      const f = screenUV.mul(this.volSize).sub(0.5).toVar();
      const i0 = floor(f).toVar();
      const t = f.sub(i0).toVar();
      const hi = ivec2(this.volSize).sub(1);
      const acc = vec4(0).toVar(), best = vec4(0, 0, 0, 1).toVar();
      const wsum = float(0).toVar(), bestErr = float(1e9).toVar();
      for (let k = 0; k < 4; k++) {
        const ox = k & 1, oy = k >> 1;
        const c = (clamp as N)(ivec2(i0).add(ivec2(ox, oy)), ivec2(0), hi).toVar();
        const sv = light.load(c).toVar();
        const err = abs(meta.load(c).g.sub(depth)).div(max(depth, 1e-3)).toVar();
        const w = (ox ? t.x : float(1).sub(t.x)).mul(oy ? t.y : float(1).sub(t.y)).mul(exp(err.mul(-30)));
        acc.addAssign(sv.mul(w));
        wsum.addAssign(w);
        best.assign(select(err.lessThan(bestErr), sv, best));
        bestErr.assign(min(err, bestErr));
      }
      return select(wsum.greaterThan(1e-4), acc.div(wsum), best);
    })();
  }

  /** Show → history length: black where history was just thrown away, white where it is full. */
  historyView(): N {
    const meta = this.history.meta, max = this.history.maxCount;
    return Fn(() => {
      const h = meta.sample(screenUV).r.div(max).toVar();
      const lo = vec3(h.mul(2), 0, float(0.25).mul(float(1).sub(h)));
      const hiC = vec3(1, h.sub(0.5).mul(2), h.sub(0.5).mul(2));
      return vec4(select(h.lessThan(0.5), lo, hiC), 1);
    })();
  }

  dispose(): void {
    this.march.dispose();
    this.marchMat.dispose();
    this.history.dispose();
    super.dispose();
  }
}

