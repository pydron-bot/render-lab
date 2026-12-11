/**
 * Post-processing on WebGPURenderer: a RenderPipeline fed by one scene pass with multiple render targets (colour,
 * depth, and when an effect needs them view normals, velocity and per-surface reflectivity), rebuilt when a
 * setting that changes the chain flips.
 *
 * The chain, in order: scene → SSR → GTAO → HDR clamp → height fog and volumetric light → god rays → TAA → motion blur → depth of
 * field → bloom → tone mapping and output → grade and lens → SMAA / FXAA (→ the depth view). three's nodes where
 * they exist (GTAO, TRAA, DoF, threshold bloom, SMAA, FXAA, and SSR as the "three.js" quality); our own refined SSR
 * (ssr.ts), fog, god rays, motion blur, grade, lens, depth view, volumetric light (volumetric.ts) and
 * energy-conserving bloom in TSL.
 */
import * as THREE from 'three/webgpu';
import {
  abs, clamp, context, convertToTexture, dFdx, dFdy, dot, exp, Fn, float, fract, getViewPosition, If, length, log2, Loop, max, min, mix, mrt, normalView,
  output, pass, pow, renderOutput, screenUV, select, sin, smoothstep, step, texture, uniform, uv, vec2, vec3, vec4, velocity,
} from 'three/tsl';
import { ao } from 'three/examples/jsm/tsl/display/GTAONode.js';
import { ssr } from 'three/examples/jsm/tsl/display/SSRNode.js';
import { traa } from 'three/examples/jsm/tsl/display/TRAANode.js';
import { dof } from 'three/examples/jsm/tsl/display/DepthOfFieldNode.js';
import { bloom } from 'three/examples/jsm/tsl/display/BloomNode.js';
import { smaa } from 'three/examples/jsm/tsl/display/SMAANode.js';
import { fxaa } from 'three/examples/jsm/tsl/display/FXAANode.js';
import type { Settings } from './features';
import { EnergyBloomNode } from './bloom';
import { holdShadows, NO_DEPTH, TRANSMISSIVE, WATER_Y } from './world';
import { advanceBlueNoise } from './bluenoise';
import { dfgApprox, RefinedSSRNode, type SSRDebug } from './ssr';
import type { TopDownFallback } from './topdown';
import { VolShadow, VolumetricLightNode, volumetricFull, type VolUniforms } from './volumetric';
import { CLOUD_BASE, VolumetricCloudsNode, type CloudSystem } from './clouds';

/** TSL node graphs here mix many node types; typed loosely, checked by building them (both backends). */
type N = any; // eslint-disable-line @typescript-eslint/no-explicit-any

/** What the per-frame uniforms are set from. */
export interface PostFrame {
  dt: number;
  time: number;
  sunDir: THREE.Vector3;
  sunColor: THREE.Color;
  night: number;
  rain: number;
  /** Distance the depth of field focuses at (the orbit target's). */
  focus: number;
  /** 0 above water … 1 fully submerged beneath the lake surface. */
  underwater?: number;
  /** Camera submersion depth beneath the live wave surface, m (0 when above water). */
  underwaterDepth?: number;
}

export interface Post {
  pipeline: THREE.RenderPipeline;
  /** The scene pass and the effects' nodes (for poking from the console). */
  scenePass: ReturnType<typeof pass>;
  nodes: Record<string, unknown>;
  update(f: PostFrame): void;
  render(): void;
  dispose(): void;
}

/** The settings that change which passes are in the chain (anything else is a uniform). */
export const CHAIN_KEYS = ['aa', 'ao', 'ssr', 'ssrQuality', 'dof', 'bloom', 'clouds', 'fog', 'volumetric', 'volQuality', 'godrays', 'motionBlur', 'grade', 'lens', 'view'];

const GRADES: Record<string, { lift: number[]; gamma: number[]; gain: number[]; sat: number; contrast: number }> = {
  off: { lift: [0, 0, 0], gamma: [1, 1, 1], gain: [1, 1, 1], sat: 1, contrast: 1 },
  warm: { lift: [0.02, 0.01, 0.0], gamma: [1.02, 1.0, 0.96], gain: [1.04, 1.0, 0.93], sat: 1.08, contrast: 1.05 },
  cool: { lift: [0.0, 0.01, 0.03], gamma: [0.97, 1.0, 1.04], gain: [0.94, 1.0, 1.06], sat: 0.95, contrast: 1.06 },
  cinematic: { lift: [0.0, 0.02, 0.04], gamma: [1.0, 1.0, 0.98], gain: [1.06, 1.0, 0.9], sat: 1.12, contrast: 1.12 },
  bleach: { lift: [0.02, 0.02, 0.02], gamma: [1, 1, 1], gain: [1, 1, 1], sat: 0.45, contrast: 1.25 },
};

function smooth(a: number, b: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

/** A per-pixel hash in [0, 1). */
const hash = (p: N): N => fract(sin(dot(p, vec2(12.9898, 78.233))).mul(43758.5453));

/**
 * The sky's sun disc is thousands of times brighter than anything else and can overflow half float to inf, and one
 * NaN pixel can spread through any blur after it. Clamp first (inf -> 6e4, so a later rescale can't make inf * 0 =
 * NaN) and reject NaN with plain comparisons, which no compiler may optimise away (as v0.4.1 learned of isnan()).
 * Then cap the brightest channel at `cap`, keeping the hue, so bloom and god rays spread a glow rather than a
 * white-out. Energy-conserving bloom needs the real range (a lamp must be far brighter than a wall to glow at 5%),
 * so it gets a much higher cap.
 */
function finite(c: N, cap: number): N {
  const v = c.rgb;
  const t = v.r.add(v.g).add(v.b);
  const ok = t.greaterThanEqual(0).and(t.lessThan(1.0e30));
  const rgb: N = (select(ok, clamp(v, 0, 6.0e4), select(t.greaterThan(0), vec3(cap), vec3(0))) as N).toVar();
  const m = max(max(rgb.r, rgb.g), rgb.b);
  // Opaque: the scene pass's alpha is below 1 where transparent surfaces drew, and the page would show through.
  return vec4(select(m.greaterThan(cap), rgb.mul(float(cap).div(m)), rgb) as N, 1);
}

/**
 * Half-resolution 2-pass separable depth+normal-aware bilateral denoiser for GTAO.
 * Replaces three's inline full-resolution 16-tap Poisson DenoiseNode (48 full-res texture fetches/px) with
 * 5 horizontal + 5 vertical taps at W/2×H/2 (~19× fewer fetches, eliminating the iGPU AO cliff).
 */
const postQuad = new THREE.QuadMesh(new THREE.NodeMaterial());
let postState = undefined as unknown as THREE.RendererUtils.RendererState;

class BilateralAoNode extends THREE.TempNode {
  static get type(): string { return 'BilateralAoNode'; }
  private readonly rtH: THREE.RenderTarget;
  private readonly rtV: THREE.RenderTarget;
  private readonly matH = new THREE.NodeMaterial();
  private readonly matV = new THREE.NodeMaterial();
  private readonly texel = uniform(new THREE.Vector2(1, 1));
  private readonly size = new THREE.Vector2();
  private lastW = 0;
  private lastH = 0;

  constructor(
    private readonly aoTex: N,
    private readonly depthTex: N,
    private readonly normalTex: N,
    private readonly uProjInv: N,
  ) {
    super('vec4');
    const makeRt = (name: string) => {
      const r = new THREE.RenderTarget(1, 1, { type: THREE.UnsignedByteType, depthBuffer: false });
      r.texture.minFilter = r.texture.magFilter = THREE.LinearFilter;
      r.texture.generateMipmaps = false;
      r.texture.name = name;
      return r;
    };
    this.rtH = makeRt('AO denoise H');
    this.rtV = makeRt('AO denoise V');
    this.updateBeforeType = THREE.NodeUpdateType.FRAME;
  }

  updateBefore(frame: THREE.NodeFrame): undefined {
    const renderer = frame.renderer as THREE.Renderer;
    postState = THREE.RendererUtils.resetRendererState(renderer, postState);
    renderer.getDrawingBufferSize(this.size);
    const w = Math.max(1, Math.round(this.size.x * 0.5));
    const h = Math.max(1, Math.round(this.size.y * 0.5));
    if (w !== this.lastW || h !== this.lastH) {
      this.lastW = w;
      this.lastH = h;
      this.rtH.setSize(w, h);
      this.rtV.setSize(w, h);
    }
    this.texel.value.set(1 / w, 1 / h);
    renderer.autoClear = false;
    postQuad.material = this.matH;
    renderer.setRenderTarget(this.rtH);
    postQuad.render(renderer);
    postQuad.material = this.matV;
    renderer.setRenderTarget(this.rtV);
    postQuad.render(renderer);
    THREE.RendererUtils.restoreRendererState(renderer, postState);
    return undefined;
  }

  setup(builder: THREE.NodeBuilder): N {
    const shared = context((builder as N).getSharedContext());
    const makePass = (srcTex: N, dx: number, dy: number) => Fn(() => {
      const p0 = screenUV.toVar();
      const d0 = this.depthTex.sample(p0).r.toVar();
      const c0 = srcTex.sample(p0).level(float(0)).r.toVar();
      const n0 = this.normalTex.sample(p0).level(float(0)).rgb.toVar();
      const z0 = getViewPosition(p0, select(d0.greaterThanEqual(1), float(0.9999), d0), this.uProjInv).z.toVar();
      const sum = c0.mul(0.28).toVar();
      const wSum = float(0.28).toVar();
      const stepUv = vec2(this.texel.x.mul(dx), this.texel.y.mul(dy)).toVar();
      for (const [k, gw] of [[-2, 0.12], [-1, 0.24], [1, 0.24], [2, 0.12]] as const) {
        const p = clamp(p0.add(stepUv.mul(k)), 0.001, 0.999);
        const s = srcTex.sample(p).level(float(0)).r;
        const d = this.depthTex.sample(p).r;
        const n = this.normalTex.sample(p).level(float(0)).rgb;
        const z = getViewPosition(p, select(d.greaterThanEqual(1), float(0.9999), d), this.uProjInv).z;
        const dz = abs(z.sub(z0)).div(max(z0.negate().mul(0.06), 0.12));
        const wD = exp(dz.mul(dz).negate());
        const wN = pow(max(dot(n0, n), 0), 4.0);
        const w = float(gw).mul(wD).mul(wN).mul(step(d, float(0.99999)));
        sum.addAssign(s.mul(w));
        wSum.addAssign(w);
      }
      const aoOut = select(d0.greaterThanEqual(1).or(dot(n0, n0).lessThan(0.01)), float(1), sum.div(max(wSum, 1e-4)));
      return vec4(aoOut, aoOut, aoOut, 1);
    });
    this.matH.contextNode = shared;
    this.matH.fragmentNode = makePass(this.aoTex, 1, 0)();
    this.matH.needsUpdate = true;
    this.matV.contextNode = shared;
    this.matV.fragmentNode = makePass(texture(this.rtH.texture), 0, 1)();
    this.matV.needsUpdate = true;
    return texture(this.rtV.texture, screenUV);
  }

  dispose(): void {
    this.rtH.dispose();
    this.rtV.dispose();
    this.matH.dispose();
    this.matV.dispose();
    super.dispose();
  }
}

/**
 * Half-resolution 24-step screen-space god rays (radial sun-shaft march).
 * Runs at W/2×H/2 (~6.7× fewer depth fetches than 40 full-res steps) and skips GPU execution entirely when
 * the sun is off-screen or below the horizon (`uGodStrength <= 0.001`).
 */
class GodRaysNode extends THREE.TempNode {
  static get type(): string { return 'GodRaysNode'; }
  private readonly rt: THREE.RenderTarget;
  private readonly mat = new THREE.NodeMaterial();
  private readonly size = new THREE.Vector2();
  private lastW = 0;
  private lastH = 0;

  constructor(
    private readonly depthTex: N,
    private readonly uSunUv: N,
    private readonly uAspect: N,
    private readonly uGodStrength: { value: number } & N,
  ) {
    super('vec4');
    this.rt = new THREE.RenderTarget(1, 1, { type: THREE.UnsignedByteType, depthBuffer: false });
    this.rt.texture.minFilter = this.rt.texture.magFilter = THREE.LinearFilter;
    this.rt.texture.generateMipmaps = false;
    this.rt.texture.name = 'god rays';
    this.updateBeforeType = THREE.NodeUpdateType.FRAME;
  }

  updateBefore(frame: THREE.NodeFrame): undefined {
    if (this.uGodStrength.value <= 0.001) return undefined;
    const renderer = frame.renderer as THREE.Renderer;
    postState = THREE.RendererUtils.resetRendererState(renderer, postState);
    renderer.getDrawingBufferSize(this.size);
    const w = Math.max(1, Math.round(this.size.x * 0.5));
    const h = Math.max(1, Math.round(this.size.y * 0.5));
    if (w !== this.lastW || h !== this.lastH) {
      this.lastW = w;
      this.lastH = h;
      this.rt.setSize(w, h);
    }
    renderer.autoClear = false;
    postQuad.material = this.mat;
    renderer.setRenderTarget(this.rt);
    postQuad.render(renderer);
    THREE.RendererUtils.restoreRendererState(renderer, postState);
    return undefined;
  }

  setup(builder: THREE.NodeBuilder): N {
    const shared = context((builder as N).getSharedContext());
    this.mat.contextNode = shared;
    this.mat.fragmentNode = Fn(() => {
      const steps = 24;
      const delta = this.uSunUv.sub(screenUV).div(steps).toVar();
      const p = screenUV.add(delta.mul(hash(screenUV.mul(1000)))).toVar();
      const acc = float(0).toVar(), w = float(1).toVar();
      Loop(steps, () => {
        p.addAssign(delta);
        const off = p.sub(this.uSunUv).mul(vec2(this.uAspect, 1));
        const disc = exp(dot(off, off).mul(-28));
        acc.addAssign(step(0.99999, this.depthTex.sample(clamp(p, 0, 1)).r).mul(disc).mul(w));
        w.mulAssign(0.96);
      });
      const v = clamp(acc.div(steps), 0, 1);
      return vec4(v, v, v, 1);
    })();
    this.mat.needsUpdate = true;
    return texture(this.rt.texture, screenUV);
  }

  dispose(): void {
    this.rt.dispose();
    this.mat.dispose();
    super.dispose();
  }
}

/** A material's SSR surface properties (`.r` = reflectivity, `.g` = effective roughness), for the pre-pass MRT. */
class SurfaceSsrNode extends THREE.Node {
  static get type(): string { return 'SurfaceSsrNode'; }
  constructor() { super('vec4'); }
  setup(builder: THREE.NodeBuilder): N {
    const mat = builder.material as (THREE.Material & {
      roughness?: number; roughnessNode?: N; clearcoat?: number; clearcoatRoughness?: number;
    }) | null;
    const refl = (mat?.userData?.reflectivity as N | undefined) ?? float(0);
    let rough: N;
    if (typeof mat?.userData?.ssrRoughness === 'number') {
      rough = float(mat.userData.ssrRoughness);
    } else if (mat && typeof mat.clearcoat === 'number' && mat.clearcoat > 0.5) {
      rough = float(mat.clearcoatRoughness ?? 0.04);
    } else if (mat?.roughnessNode) {
      rough = float(mat.roughnessNode);
    } else if (mat && typeof mat.roughness === 'number') {
      rough = float(mat.roughness);
    } else {
      rough = float(1);
    }
    return vec4(refl, clamp(rough, 0.02, 1), 0, 1);
  }
}

export function buildPost(
  renderer: THREE.WebGPURenderer, scene: THREE.Scene, camera: THREE.PerspectiveCamera, s: Settings,
  volHide: THREE.Object3D[] = [], topFallback: TopDownFallback | null = null, clouds: CloudSystem | null = null,
): Post {
  // Show → shader features is an overlay panel, world occlusion / water cascades / clusters / LOD error are drawn by
  // the materials themselves, and history length replaces the finished image at the end.
  const view = ['shader features', 'history length', 'world occlusion', 'water cascades', 'clusters', 'LOD error'].includes(String(s.view)) ? 'final' : String(s.view);
  // Show → SSR hits / SSR steps: the refined trace's debug output, whatever the SSR settings.
  const ssrDebug: SSRDebug = view === 'SSR hits' ? 'hits' : view === 'SSR steps' ? 'steps' : 'off';
  const cloudCostView = view === 'cloud cost';
  const final = view === 'final';
  const taaOn = s.aa === 'TAA';
  const ssrOn = (!!s.ssr && final) || ssrDebug !== 'off';
  const ssrRefined = ssrDebug !== 'off' || s.ssrQuality !== 'three.js';
  const aoOn = (!!s.ao && ssrDebug === 'off' && !cloudCostView) || view === 'AO only';
  const motionOn = !!s.motionBlur && final;
  const needNormal = aoOn || ssrOn || view === 'normals';
  const needVelocity = taaOn || motionOn;
  const volOn = !!s.volumetric && final;
  const volHistory = volOn && s.volQuality !== 'full res, every frame';
  const cloudsOn = !!clouds && ((s.clouds === 'volumetric' && final) || cloudCostView);

  const cap = s.bloom === 'energy-conserving' ? 60 : 3;
  // Everything this chain creates that holds GPU resources (render targets, materials), disposed with it: a
  // rebuild used to leak ~18 textures (bloom levels, the denoiser, DoF, SMAA, texture copies), until the tab ran
  // out of memory.
  const owned: { dispose(): void }[] = [];
  const own = <T>(n: T): T => { if (typeof (n as { dispose?: unknown })?.dispose === 'function') owned.push(n as unknown as { dispose(): void }); return n; };
  const scenePass = own(pass(scene, camera, { samples: s.aa === 'MSAA 4×' ? 4 : 0 }));
  (scenePass as N).diagName = 'scene pass';
  if (needVelocity) scenePass.setMRT(mrt({ output, velocity }));
  // Depth, normals and reflectivity for the screen-space effects come from a pre-pass that leaves out the NO_DEPTH
  // layer (sky, water, impostor cards, stars, dust, distant lights, flare), as v0.5.0's depth pre-pass did. In the
  // scene pass the dust motes and stars would write their depth and normals over what is behind them, and GTAO
  // turned every mote into a black block.
  const needDepth = needNormal || final || cloudCostView || view === 'depth' || view === 'quad utilisation';
  let prePass: ReturnType<typeof pass> | null = null;
  if (needDepth) {
    prePass = own(pass(scene, camera));
    (prePass as N).diagName = needNormal ? 'normals pre-pass' : 'depth pre-pass';
    // The pre-pass renders through its own copy of the camera (it needs different layers), and three redraws live
    // shadow maps once per frame for each camera: every shadow was drawn twice. It only writes normals/depth, so it
    // holds them all while it draws.
    const draw = prePass.updateBefore.bind(prePass);
    prePass.updateBefore = (frame: THREE.NodeFrame) => {
      const restore = holdShadows(scene);
      try { return draw(frame); } finally { restore(); }
    };
    // Exclude NO_DEPTH and TRANSMISSIVE (stream water, glass sphere, soap bubble) and render opaque geometry only:
    // drawing transmissive/transparent meshes in the pre-pass triggered full-screen framebuffer copies of normalView
    // into WebGPU's shared framebuffer texture mid-pass (splitting the render pass, zeroing its timestamp, and risking
    // stale/dropped prePass depth & normals when the stream entered the frustum).
    const layers = new THREE.Layers();
    layers.mask = camera.layers.mask & ~(1 << NO_DEPTH) & ~(1 << TRANSMISSIVE);
    prePass.setLayers(layers);
    prePass.transparent = false;
    if (needNormal || ssrOn) {
      const pre: Record<string, N> = { output: vec4(normalView, 1) };
      if (ssrOn) pre.reflectivity = new SurfaceSsrNode();
      prePass.setMRT(mrt(pre));
    } else {
      // When neither GTAO, SSR nor normals view is active, skip normal shading (POM, mud slopes) in the pre-pass.
      const depthOnly = own(new THREE.MeshBasicNodeMaterial({ colorWrite: false }));
      depthOnly.lights = false;
      prePass.overrideMaterial = depthOnly;
    }
  }
  if (view === 'wireframe') scenePass.overrideMaterial = own(new THREE.MeshBasicNodeMaterial({ color: 0x9fe8ff, wireframe: true }));

  const depthOf = (): N => prePass!.getTextureNode('depth');
  const normal = needNormal ? prePass!.getTextureNode('output') as N : null;
  const vel = needVelocity ? scenePass.getTextureNode('velocity') as N : null;
  let color: N = scenePass.getTextureNode('output');

  // ---- per-frame uniforms
  const uProjInv = uniform(new THREE.Matrix4()), uCamWorld = uniform(new THREE.Matrix4()), uCamPos = uniform(new THREE.Vector3());
  const uSunDir = uniform(new THREE.Vector3()), uFogCol = uniform(new THREE.Color()), uSunCol = uniform(new THREE.Color());
  const uDensity = uniform(0.012), uFalloff = uniform(0.09);
  const uSunUv = uniform(new THREE.Vector2()), uGodCol = uniform(new THREE.Color()), uGodStrength = uniform(0), uAspect = uniform(1);
  const uMotion = uniform(1), uTime = uniform(0), uFocus = uniform(20);
  const uNear = uniform(camera.near);
  const uVolMat = uniform(new THREE.Matrix4()), uVolStrength = uniform(0);
  const uUnderWater = uniform(0), uUnderDepth = uniform(0), uUnderNight = uniform(0);
  const vu: VolUniforms = { projInv: uProjInv, camWorld: uCamWorld, camPos: uCamPos, sunDir: uSunDir, sunCol: uSunCol, density: uDensity, volMat: uVolMat, strength: uVolStrength };

  // ---- screen-space reflections, refined (ssr.ts): Hi-Z closest-depth trace at half res, roughness-driven ray
  // length & smoothness early-out, variable ray count (VRRT), top-down height-map fallback on misses, firefly clamp
  // + L^0.625 luminance compression through TemporalHistory, then modulated here by analytic DFGApprox.
  let ssrRefinedNode: RefinedSSRNode | null = null;
  if (ssrOn && ssrRefined) {
    const surf = prePass!.getTextureNode('reflectivity') as N;
    const ssrInput = own(convertToTexture(finite(color, 3)));
    ssrRefinedNode = own(new RefinedSSRNode({
      color: ssrInput, depth: depthOf(), normal: normal!, surface: surf, fallback: topFallback,
      camera, projInv: uProjInv, camWorld: uCamWorld, debug: ssrDebug,
    }));
    const sr = ssrRefinedNode as N, c = color;
    color = ssrDebug !== 'off' ? vec4(sr.rgb, 1) : Fn(() => {
      const vp = getViewPosition(screenUV, depthOf().r, uProjInv).toVar();
      const V = vp.negate().normalize().toVar(), Nn = normal!.rgb.normalize().toVar();
      const ndotv = max(dot(Nn, V), 0.001).toVar();
      const sf = surf.rg.toVar();
      const ab = dfgApprox(clamp(sf.g, 0.02, 1), ndotv);
      const w = clamp(sf.r.mul(ab.x).add(ab.y.mul(min(sf.r.mul(4), 1))), 0, 1).toVar();
      return vec4(c.rgb.mul(float(1).sub(w.mul(sr.a))).add(sr.rgb.mul(w)), c.a);
    })();
  }

  // ---- screen-space reflections, three.js: three's SSR, scaled by each surface's reflectivity (its "metalness"
  // input). v0.5.0's SSRPass blended toward the reflection; SSRNode returns the reflection already weighted.
  let ssrNode: ReturnType<typeof ssr> | null = null;
  if (ssrOn && !ssrRefined) {
    const refl = prePass!.getTextureNode('reflectivity') as N;
    // SSR reads the HDR-clamped frame: on stone that reflects a few percent, scattered hits on the neon ring's raw
    // emissive (24) would otherwise sparkle.
    const ssrInput = own(convertToTexture(finite(color, 3)));
    ssrNode = own(ssr(ssrInput, depthOf(), normal!, { metalnessNode: refl.r, roughnessNode: float(0.08), camera }));
    ssrNode.resolutionScale = 0.5;
    ssrNode.maxDistance.value = 14;
    ssrNode.thickness.value = 0.1;
    // SSRNode returns the reflection already weighted (reflectivity × distance falloff × Fresnel) with the hit's
    // distance in alpha. v0.5.0's SSRPass blended the frame TOWARD the reflection by that weight, so rebuild it here
    // and blend the same way; adding it on top washes the reflection out over bright wet stone.
    const sr = ssrNode as N, c = color;
    color = Fn(() => {
      const vp = getViewPosition(screenUV, depthOf().r, uProjInv).toVar();
      const I = vp.normalize().toVar(), Nn = normal!.rgb.normalize().toVar();
      const R = I.sub(Nn.mul(dot(I, Nn).mul(2)));
      const dPlane = sr.a.mul(abs(dot(I, Nn)));
      const att = clamp(float(1).sub(dPlane.div(14)), 0, 1);
      const w = refl.r.mul(att.mul(att)).mul(dot(I, R).add(1).div(2)).mul(step(1e-4, sr.a));
      return vec4(c.rgb.mul(float(1).sub(clamp(w, 0, 1))).add(sr.rgb), c.a);
    })();
  }

  // ---- ambient occlusion: three's half-res GTAO + half-res separable bilateral denoiser (~19× fewer fetches than full-res DenoiseNode).
  let aoNode: ReturnType<typeof ao> | null = null;
  if (aoOn) {
    aoNode = own(ao(depthOf(), normal!, camera));
    aoNode.resolutionScale = 0.5;
    aoNode.radius.value = 0.6;
    aoNode.distanceExponent.value = 1;
    aoNode.thickness.value = 1;
    aoNode.scale.value = 1.2;
    const aoValue = (own(new BilateralAoNode(aoNode.getTextureNode(), depthOf(), normal!, uProjInv)) as N).r;
    color = view === 'AO only' ? vec4(vec3(aoValue), 1) : vec4(color.rgb.mul(aoValue), color.a);
  }
  if (view === 'normals') color = vec4(normal!.rgb.mul(0.5).add(0.5), 1);
  // B5 debug: Show → quad utilisation visualizes 2×2 pixel quad depth/edge density (blue = efficient large surfaces,
  // orange/red = high sub-pixel edge/depth discontinuities where tiny triangles waste 2×2 GPU shading lanes).
  if (view === 'quad utilisation') {
    color = Fn(() => {
      const d = depthOf().r.toVar();
      const vp = getViewPosition(screenUV, select(d.greaterThanEqual(1), 0.9999, d), uProjInv).toVar();
      const dx = length(dFdx(vp)), dy = length(dFdy(vp));
      const disc = clamp(dx.add(dy).div(max(vp.z.negate().mul(0.018), 0.02)).sub(0.35), 0, 1).toVar();
      const heat = select(
        disc.lessThan(0.5),
        mix(vec3(0.05, 0.14, 0.42), vec3(0.14, 0.78, 0.35), disc.mul(2)),
        mix(vec3(0.14, 0.78, 0.35), vec3(0.98, 0.20, 0.08), disc.sub(0.5).mul(2)),
      );
      return vec4(select(d.greaterThanEqual(1), vec3(0.03, 0.05, 0.08), heat), 1);
    })();
  }

  color = finite(color, cap);

  // ---- volumetric clouds (Batch C): quarter-res checkerboard march + half-res temporal reprojection,
  // composited cleanly onto sky pixels (or in front of scenery when flying inside the cloud deck) before fog & god rays.
  let cloudsNode: VolumetricCloudsNode | null = null;
  if (cloudsOn) {
    cloudsNode = own(new VolumetricCloudsNode(clouds!, depthOf(), { projInv: uProjInv, camWorld: uCamWorld, camPos: uCamPos }, cloudCostView));
    const c = color, cl = cloudsNode as N;
    color = cloudCostView ? vec4(cl.rgb, 1) : Fn(() => {
      const d = depthOf().r;
      const showCloud = d.greaterThanEqual(0.9995).or(uCamPos.y.greaterThan(CLOUD_BASE - 120.0));
      const cv = cl.toVar();
      const comp = c.rgb.mul(cv.a).add(cv.rgb);
      return select(showCloud, vec4(comp, c.a), c);
    })();
  }

  // ---- volumetric light: the air's shadow map is drawn in update(); the march is per pixel or half-res + history.
  const volShadow = volOn ? own(new VolShadow(renderer)) : null;
  const volNode = volHistory ? own(new VolumetricLightNode(vu, volShadow!.depth, depthOf())) : null;
  if (volOn) {
    const c = color, baseFog = !!s.fog;
    const L: N = volNode ?? volumetricFull(vu, volShadow!.depth, depthOf());
    color = Fn(() => {
      const d = depthOf().r;
      const vp = getViewPosition(screenUV, select(d.greaterThanEqual(1), 0.9999, d), uProjInv);
      const wp = uCamWorld.mul(vec4(vp, 1)).xyz;
      const ray = wp.sub(uCamPos);
      const dist = length(ray).toVar();
      const dir = ray.div(dist).toVar();
      const l = L.toVar();
      // The haze also dims what is behind it (extinction), which is what makes lit beams stand out.
      const lit = c.rgb.mul(mix(1, l.a, uVolStrength)).toVar();
      if (!baseFog) return vec4(lit.add(l.rgb), c.a);
      // Height fog as below, but the sun's share of it now comes from the shafts (with shadows): no flat glow.
      const k = uFalloff.mul(dir.y).toVar();
      const base = uDensity.mul(exp(uFalloff.negate().mul(max(uCamPos.y, 0)))).toVar();
      const amount = select(abs(k).greaterThan(1e-4), base.mul(float(1).sub(exp(k.negate().mul(dist)))).div(k), base.mul(dist));
      const f = float(1).sub(exp(amount.negate()));
      return vec4(select(d.greaterThanEqual(1), lit, mix(lit, uFogCol, f)).add(l.rgb), c.a);
    })();
  }

  // ---- exponential height fog with a glow toward the sun, integrated along each pixel's ray.
  if (s.fog && final && !volOn) {
    const c = color;
    color = Fn(() => {
      const d = depthOf().r;
      const vp = getViewPosition(screenUV, d, uProjInv);
      const wp = uCamWorld.mul(vec4(vp, 1)).xyz;
      const ray = wp.sub(uCamPos);
      const dist = length(ray).toVar();
      const dir = ray.div(dist).toVar();
      const k = uFalloff.mul(dir.y).toVar();
      const base = uDensity.mul(exp(uFalloff.negate().mul(max(uCamPos.y, 0)))).toVar();
      const amount = select(abs(k).greaterThan(1e-4), base.mul(float(1).sub(exp(k.negate().mul(dist)))).div(k), base.mul(dist));
      const f = float(1).sub(exp(amount.negate()));
      const mu: N = max(dot(dir, uSunDir), 0);
      const fc = (uFogCol as N).add((uSunCol as N).mul(pow(mu, 8).mul(0.25).add(pow(mu, 48).mul(0.9))));
      // Suppress dry-air height fog while submerged so the underwater Beer-Lambert medium takes over cleanly.
      const dryF = f.mul(float(1).sub(uUnderWater));
      return select(d.greaterThanEqual(1), c, vec4(mix(c.rgb, fc, dryF), c.a));
    })();
  }

  // ---- god rays: half-res 24-step radial march toward the sun on screen; skipped on GPU when sun is off-screen/night.
  if (s.godrays && final) {
    const c = color;
    const rays = own(new GodRaysNode(depthOf(), uSunUv, uAspect, uGodStrength)) as N;
    color = Fn(() => {
      const add = select(uGodStrength.greaterThan(0.001), uGodCol.mul(rays.r).mul(uGodStrength), vec3(0));
      return vec4(c.rgb.add(add), c.a);
    })();
  }

  // ---- underwater view shader: Beer-Lambert depth absorption, turquoise-navy water fog respecting Snell's window,
  // animated underwater sun shafts, floating plankton shimmer, and waterline meniscus (0 cost when above water).
  if (final) {
    const c = color;
    color = Fn(() => {
      const out = c.toVar();
      If(uUnderWater.greaterThan(0.001), () => {
        const uw = uUnderWater.toVar();
        const d = depthOf().r.toVar();
        const isSky = d.greaterThanEqual(0.9995);
        const vp = getViewPosition(screenUV, select(isSky, float(0.9999), d), uProjInv).toVar();
        const wp = uCamWorld.mul(vec4(vp, 1)).xyz;
        const ray = wp.sub(uCamPos);
        const rawDist = length(ray).toVar();
        const dir = ray.div(max(rawDist, 1e-4)).toVar();
        // For sky pixels seen through Snell's window, clamp optical path to the water column thickness to the surface.
        const distToSurf = max(float(WATER_Y).sub(uCamPos.y).div(max(dir.y, 0.14)), float(0.5));
        const dist = select(isSky, min(distToSurf, float(26.0)), rawDist).toVar();

        // Physically-based Beer-Lambert underwater absorption: red vanishes in ~4–5 m, green ~14 m, cyan-blue furthest.
        const atten = exp(dist.negate().mul(vec3(0.22, 0.072, 0.048))).toVar();
        const sunUp = smoothstep(-0.04, 0.18, uSunDir.y).mul(float(1).sub(uUnderNight)).toVar();
        const depthDim = exp(uUnderDepth.negate().mul(0.18)).toVar();
        const sunAlign = max(dot(dir, uSunDir), 0).toVar();

        // Rich sunlit cyan-turquoise near the surface deepening to dark pelagic navy with depth & night.
        const shallowFog = vec3(0.032, 0.23, 0.27).mul(depthDim).mul(float(0.32).add(sunUp.mul(0.75)));
        const deepFog = vec3(0.006, 0.044, 0.078).mul(float(0.24).add(sunUp.mul(0.76)));
        const waterFog = mix(deepFog, shallowFog, clamp(dir.y.mul(0.5).add(0.5), 0, 1))
          .add((uSunCol as N).mul(vec3(0.16, 0.42, 0.40)).mul(pow(sunAlign, 5.0).mul(0.55).add(pow(sunAlign, 24.0).mul(0.45))).mul(sunUp).mul(depthDim))
          .toVar();

        // Respect Snell's window when looking steeply upward: clear refracted view of sky/clouds, deep fog toward horizon.
        const fogAmount = select(
          isSky,
          clamp(smoothstep(0.76, 0.36, dir.y).mul(0.84).add(float(1).sub(exp(dist.negate().mul(0.085))).mul(0.32)), 0, 0.94),
          float(1).sub(exp(dist.negate().mul(0.075))),
        );
        const absorbed = out.rgb.mul(mix(vec3(1), atten, uw));
        const fogged = mix(absorbed, waterFog, fogAmount.mul(uw)).toVar();

        // Silky animated underwater volumetric sun shafts (crepuscular curtains slanting down from surface waves).
        // Project view direction perpendicular to the sun vector so shafts read as continuous diagonal light beams.
        const rayPerp = dir.sub(uSunDir.mul(dot(dir, uSunDir))).toVar();
        const az = rayPerp.x.mul(9.5).add(rayPerp.z.mul(6.5));
        const b1 = sin(az.add(uTime.mul(0.85))).mul(0.5).add(0.5);
        const b2 = sin(az.mul(1.73).sub(uTime.mul(1.15)).add(1.4)).mul(0.5).add(0.5);
        const b3 = sin(az.mul(2.81).add(uTime.mul(0.62)).add(2.7)).mul(0.5).add(0.5);
        const shaftPattern = pow(b1.mul(0.50).add(b2.mul(0.32)).add(b3.mul(0.18)), 3.0);
        const shaftDist = smoothstep(0.5, 6.5, dist).mul(float(1).sub(smoothstep(20.0, 52.0, dist)));
        const shaftAngle = pow(clamp(dir.y.mul(0.5).add(0.58), 0, 1), 1.4).mul(float(0.28).add(pow(sunAlign, 2.5).mul(1.05)));
        const shafts = (uSunCol as N).mul(vec3(0.32, 0.85, 0.92)).mul(shaftPattern).mul(shaftDist).mul(shaftAngle).mul(sunUp).mul(depthDim).mul(0.65);
        fogged.addAssign(shafts.mul(uw));

        // Delicate round suspended plankton & micro-bubble bokeh drifting slowly upward (smooth circular SDF per cell).
        const bubbleLayer = (scale: number, speed: number, seed: number) => {
          const g = screenUV.mul(vec2(uAspect.mul(scale), float(scale))).add(vec2(sin(uTime.mul(0.3 + seed * 0.1).add(seed)).mul(0.35), uTime.mul(speed)));
          const id = g.floor();
          const f = g.fract();
          const cx = float(0.22).add(hash(id.add(seed)).mul(0.56));
          const cy = float(0.22).add(hash(id.add(seed + 19.3)).mul(0.56));
          const r = length(f.sub(vec2(cx, cy)));
          const alive = step(0.72, hash(id.add(seed + 41.7)));
          return smoothstep(0.11, 0.02, r).mul(alive);
        };
        const motes = bubbleLayer(16.0, 0.14, 1.7).mul(0.65).add(bubbleLayer(28.0, 0.22, 5.3).mul(0.45));
        fogged.addAssign(vec3(0.52, 0.92, 0.96).mul(motes).mul(float(0.10).add(sunUp.mul(0.22))).mul(uw));

        // Subtle aquatic rim darkening + crisp cyan-white meniscus band right as the lens crosses the water surface.
        const cc = screenUV.sub(0.5);
        const rim = smoothstep(0.24, 0.84, length(cc.mul(vec2(uAspect, 1))));
        fogged.mulAssign(float(1).sub(rim.mul(0.28).mul(uw)));
        const crossing = uw.mul(float(1).sub(uw)).mul(4.0);
        const meniscusWave = sin(screenUV.x.mul(18.0).add(uTime.mul(4.5))).mul(0.025);
        const meniscusLine = exp(pow(screenUV.y.sub(0.5).add(meniscusWave).mul(14.0), 2.0).negate());
        fogged.addAssign(vec3(0.55, 0.90, 0.98).mul(meniscusLine).mul(crossing).mul(0.65));

        out.assign(vec4(fogged, out.a));
      });
      return out;
    })();
  }

  // ---- temporal anti-aliasing: three's TRAA (jitters the camera itself), on the lit, fogged HDR frame.
  let taaNode: ReturnType<typeof traa> | null = null;
  if (taaOn) {
    // three's helpers wrap their input in a texture copy that nothing disposes: make it here, owned.
    taaNode = own(traa(own(convertToTexture(color)), scenePass.getTextureNode('depth'), vel!, camera));
    // Tighter velocity rejection (default 128 px kept ~65% stale history on 40 px pans at ultrawide/4K) and stricter
    // depth disocclusion rejection so moving past silhouettes (colonnade, lamp posts) never leaves ghost trails.
    taaNode.maxVelocityLength = 24;
    taaNode.depthThreshold = 0.0002;
    color = taaNode as N;
  }

  // ---- camera motion blur: 10 taps along each pixel's screen motion since last frame, capped.
  if (motionOn) {
    const src = own(convertToTexture(color)) as N;
    color = Fn(() => {
      // Velocity is in NDC (y up); screen UVs run down, so flip y and halve.
      const v = vel!.sample(screenUV).xy.mul(vec2(0.5, -0.5)).mul(uMotion).toVar();
      const len = length(v);
      v.assign(select(len.greaterThan(0.08), v.mul(float(0.08).div(len)), v));
      const sum = vec3(0).toVar();
      for (let i = 0; i < 10; i++) sum.addAssign(src.sample(screenUV.sub(v.mul(i / 9 - 0.5))).rgb);
      return vec4(sum.div(10), 1);
    })();
  }

  // ---- depth of field: three's bokeh DoF, focused on the orbit target.
  if (s.dof && final) color = own(dof(own(convertToTexture(color)), prePass!.getViewZNode() as N, uFocus, float(9), float(1.2))) as N;

  // ---- bloom
  let thresholdBloom: ReturnType<typeof bloom> | null = null;
  if (s.bloom === 'threshold' && final) {
    // Bake upstream shader work (fog, 40-tap god rays, SSR blend) once so BloomNode's high-pass and the final
    // composite don't evaluate the whole graph twice.
    if (!color?.isTextureNode && typeof color?.getTextureNode !== 'function') color = own(convertToTexture(color));
    // At a quarter of the screen, where v0.5.0's UnrealBloomPass started its mip chain (given half the size, it
    // halves again): the same glow radius in screen pixels.
    thresholdBloom = own(bloom(color, 0.45, 0.35, 1.8).setResolutionScale(0.25));
    color = color.add(thresholdBloom as N);
  } else if (s.bloom === 'energy-conserving' && final) {
    color = own(new EnergyBloomNode(color)) as unknown as N;
  }

  // ---- tone mapping and the output colour space, then display-space touches.
  color = renderOutput(color);
  const grade = GRADES[String(s.grade)] ?? GRADES.off;
  if ((s.grade !== 'off' || s.lens) && final) {
    const lens = !!s.lens;
    const src = lens ? own(convertToTexture(color)) as N : null;
    const c0 = color;
    const v3 = (a: number[]) => vec3(a[0], a[1], a[2]);
    color = Fn(() => {
      const cc = screenUV.sub(0.5).toVar();
      let c: N;
      if (src) {
        // Gentle underwater wave-refraction wobble when submerged (0 overhead when above water).
        const uWobble = vec2(
          sin(screenUV.y.mul(16.0).add(uTime.mul(2.8))),
          sin(screenUV.x.mul(13.0).sub(uTime.mul(2.3))),
        ).mul(0.0035).mul(uUnderWater);
        const baseUv = clamp(screenUV.add(uWobble), 0.002, 0.998);
        // Chromatic aberration: red and blue pulled apart toward the edges (slightly stronger through water).
        const off = cc.mul(dot(cc, cc)).mul(float(0.018).add(uUnderWater.mul(0.014)));
        c = vec3(src.sample(clamp(baseUv.sub(off), 0.002, 0.998)).r, src.sample(baseUv).g, src.sample(clamp(baseUv.add(off), 0.002, 0.998)).b).toVar();
      } else c = c0.rgb.toVar();
      c.assign(c.mul(v3(grade.gain)).add(v3(grade.lift).mul(float(1).sub(c))));
      c.assign(pow(max(c, vec3(0)), float(1).div(v3(grade.gamma))));
      const l = dot(c, vec3(0.2126, 0.7152, 0.0722));
      c.assign(mix(vec3(l), c, grade.sat));
      c.assign(c.sub(0.5).mul(grade.contrast).add(0.5));
      if (lens) {
        const v = smoothstep(0.85, 0.25, length(cc.mul(vec2(uAspect, 1))).mul(0.9));
        c.mulAssign(mix(0.55, 1, v));
        const g = hash(screenUV.mul(1000).add(uTime.mul(61)));
        c.addAssign(g.sub(0.5).mul(0.035));
      }
      return vec4(clamp(c, 0, 1) as N, 1);
    })();
  }
  if (s.aa === 'SMAA') color = own(smaa(own(convertToTexture(color)))) as N;
  else if (s.aa === 'FXAA') color = own(fxaa(own(convertToTexture(color)))) as N;

  // ---- Show → depth: log distance, white near.
  if (view === 'depth') {
    const z = prePass!.getViewZNode() as N;
    const v = float(1).sub(clamp(log2(max(z.negate(), uNear)).div(Math.log2(800)), 0, 1));
    color = vec4(vec3(v), 1);
  }

  // ---- Show → history length (needs the half-res + history volumetric light; otherwise the image as it is).
  // (The light itself stays in the graph, at zero weight, or nothing would run its march and history passes.)
  if (s.view === 'history length' && volNode) color = vec4(volNode.historyView().rgb.add((volNode as N).rgb.mul(0)), 1);

  const pipeline = new THREE.RenderPipeline(renderer, color);
  pipeline.outputColorTransform = false;

  const sunNdc = new THREE.Vector3(), fwd = new THREE.Vector3(), fogA = new THREE.Color(), fogB = new THREE.Color();
  const ahead = new THREE.Vector3(), viewProj = new THREE.Matrix4(), lastViewProj = new THREE.Matrix4();
  let first = true;
  return {
    pipeline,
    scenePass,
    get nodes() { return { prePass, ssr: ssrNode ?? ssrRefinedNode, ao: aoNode, taa: taaNode, bloom: thresholdBloom, vol: volNode, volShadow, clouds: cloudsNode, renderOutput, vec4, vec3, float }; },
    update(f) {
      uProjInv.value.copy(camera.projectionMatrixInverse);
      uCamWorld.value.copy(camera.matrixWorld);
      uCamPos.value.copy(camera.position);
      uSunDir.value.copy(f.sunDir);
      uNear.value = camera.near;
      uAspect.value = camera.aspect;
      uTime.value = f.time;
      uFocus.value = f.focus;
      const el = f.sunDir.y, day = 1 - f.night;
      fogA.setRGB(0.42, 0.5, 0.62);
      fogB.setRGB(0.55, 0.42, 0.33);
      uFogCol.value.copy(fogA).lerp(fogB, smooth(0.35, 0.03, el)).multiplyScalar(0.025 + 0.9 * day);
      uSunCol.value.copy(f.sunColor).multiplyScalar(day * smooth(-0.05, 0.1, el) * 0.8);
      uDensity.value = 0.0015 + 0.003 * f.rain;
      if (volShadow) {
        // The air's shadow map: centred ~45 m ahead of the camera, where shafts are seen.
        camera.getWorldDirection(ahead);
        ahead.y = 0;
        ahead.normalize().multiplyScalar(45).add(camera.position);
        ahead.y = 0;
        const sunUp = f.sunDir.y > -0.02 && f.night < 0.5;
        if (sunUp) volShadow.render(renderer, scene, ahead, f.sunDir, uVolMat.value, volHide);
        uVolStrength.value = sunUp ? 1 : 0;
      }
      if (volShadow || ssrRefinedNode || cloudsNode) advanceBlueNoise();
      // Last frame's camera, for reprojecting the history.
      viewProj.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      if (volNode) volNode.history.prevViewProj.value.copy(first ? viewProj : lastViewProj);
      if (ssrRefinedNode?.history) ssrRefinedNode.history.prevViewProj.value.copy(first ? viewProj : lastViewProj);
      if (cloudsNode) cloudsNode.prevViewProj.value.copy(first ? viewProj : lastViewProj);
      lastViewProj.copy(viewProj);
      first = false;
      const uw = f.underwater ?? 0;
      uUnderWater.value = uw;
      uUnderDepth.value = f.underwaterDepth ?? 0;
      uUnderNight.value = f.night;
      // God rays: the sun's position on screen (UVs run down), faded as it leaves the screen, sets, or submerges.
      sunNdc.copy(camera.position).addScaledVector(f.sunDir, 4000).project(camera);
      const inFront = f.sunDir.dot(camera.getWorldDirection(fwd)) > 0;
      uSunUv.value.set(sunNdc.x * 0.5 + 0.5, 0.5 - sunNdc.y * 0.5);
      const onScreen = smooth(1.6, 1.0, Math.max(Math.abs(sunNdc.x), Math.abs(sunNdc.y)));
      uGodStrength.value = inFront ? 0.55 * onScreen * smooth(-0.03, 0.06, el) * day * (1 - uw) : 0;
      uGodCol.value.copy(f.sunColor).multiplyScalar(0.9);
      // Motion blur as long as a 60 fps camera's shutter, whatever the frame rate.
      uMotion.value = Math.min(1.5, 0.75 / 60 / Math.max(f.dt, 1 / 240));
      if (thresholdBloom) {
        // Threshold bloom: by day only the truly hot things bloom (sun glare on wet stone would smear everywhere);
        // at night lamps and neon do.
        thresholdBloom.threshold.value = THREE.MathUtils.lerp(2.4, 0.75, f.night);
        thresholdBloom.strength.value = THREE.MathUtils.lerp(0.45, 0.7, f.night);
      }
    },
    render() { pipeline.render(); },
    dispose() {
      dropRenderObjects(renderer, owned);
      for (const n of owned) {
        n.dispose();
        // Depth textures of a node's own targets: three frees them only for targets it rendered into, and TRAA's
        // history target is only ever copied into.
        for (const v of Object.values(n)) if ((v as N)?.isRenderTarget) (v as N).depthTexture?.dispose();
      }
      pipeline.dispose();
    },
  };
}

/**
 * three keeps a render object (bindings, pipeline, and the material's compiled node state) for every object drawn
 * into every render target, until the object or its material is disposed; a disposed target doesn't free them. The
 * scene and pre-pass draw every mesh into the chain's own targets, so each rebuild left a full set behind (~30 MB of
 * node graphs). Here the render objects drawn into the old chain's targets are disposed with it. (Not on a target's
 * own 'dispose': three's RenderTarget.setSize fires that, and dynamic resolution would recompile every frame it moves.)
 */
function dropRenderObjects(renderer: THREE.WebGPURenderer, nodes: object[]) {
  const rts = new Set<unknown>();
  const visit = (v: unknown, depth: number) => {
    if (!v || typeof v !== 'object') return;
    if ((v as N).isRenderTarget) { rts.add(v); return; }
    if (depth === 0 || (v as N).isNode && depth < 2 || (v as N).isTexture) return;
    for (const x of Array.isArray(v) ? v : Object.values(v)) visit(x, depth - 1);
  };
  for (const n of nodes) for (const v of Object.values(n)) visit(v, 2);
  const all = (renderer as N)._objects?._renderObjects as Set<N> | undefined;
  if (!all || rts.size === 0) return;
  for (const ro of [...all]) if (rts.has(ro.context?.renderTarget)) ro.dispose();
}

