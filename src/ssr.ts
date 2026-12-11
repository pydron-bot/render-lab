/**
 * Refined screen-space reflections (Nature plan A1), our own trace in place of three's `SSRNode`.
 *
 * Why: the first-generation SSR marches one pixel per step and takes the first sample behind the depth buffer within
 * a fixed screen-space thickness, never refining it. At grazing angles (across the wet plaza) many pixels in a row
 * pass that test, so the hit snaps to whole pixels along the ray and reflections come out as sliding bands.
 *
 * What this does instead, per reflective pixel at half resolution:
 *  - a view-space ray from a point nudged off the surface along its normal, clipped to the near plane and projected
 *    to the screen once; the march then steps a fixed number of pixels at a time (perspective-correct depth along
 *    the way), starting at a blue-noise offset so the stride's error is noise, not bands;
 *  - a hit is a crossing from in front of the depth buffer to behind it, by no more than a thickness that grows with
 *    linear depth (plus the ray's own depth change over that step). The crossing is then refined by binary search
 *    and a final secant step, so the hit lands between pixels instead of on them;
 *  - a ray that passes far behind something (a pillar in front of the wall it is heading for) keeps marching, but
 *    is "hidden": if it is still hidden when the steps or the screen run out, it is a miss, not a false hit
 *    ("fail dark"). A miss leaves the surface's own shading, which already reflects the reflection probe or sky;
 *  - confidence (alpha) fades at the screen edges and on back faces (the hit surface facing away from the ray), and
 *    the reflection fades with the hit's distance off the reflecting plane, as three's SSR weights it;
 *  - the trace is stored premultiplied (rgb × confidence, confidence), averaged over frames by the shared
 *    {@link TemporalHistory}, and upsampled to full resolution by depth.
 *
 * Sources: McGuire & Mara, Efficient GPU screen-space ray tracing (JCGT 2014); Stachowiak, Stochastic screen-space
 * reflections (SIGGRAPH 2015); Assassin's Creed Shadows and UE5 ray tracing talks (fail dark, fallback chain), see
 * docs/papers.
 */
import * as THREE from 'three/webgpu';
import {
  abs, Break, clamp, context, dot, float, Fn, getViewPosition, If, Loop, max, min, mix, perspectiveDepthToViewZ,
  reflect, screenUV, select, smoothstep, texture, uniform, vec2, vec3, vec4,
} from 'three/tsl';
import { blueNoiseNode } from './bluenoise';
import { TemporalHistory, upsampleByDepth } from './history';

/** TSL node graphs here mix many node types; typed loosely, checked by building them (both backends). */
type N = any; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Most march steps per ray (the stride grows so a long ray still fits). */
const MAX_STEPS = 40;
/** Binary-search iterations on a found crossing. */
const REFINE = 6;

export type SSRDebug = 'off' | 'hits' | 'steps';

export interface RefinedSSRInputs {
  /** The frame to reflect (HDR, clamped). */
  color: N;
  /** The pre-pass's depth texture node. */
  depth: N;
  /** The pre-pass's view-space normals texture node. */
  normal: N;
  /** Per-pixel reflectivity in [0, 1] (texture node; `.r`). Zero skips the trace. */
  reflectivity: N;
  camera: THREE.PerspectiveCamera;
  /** `uProjInv` and `uCamWorld` of the post chain (set every frame). */
  projInv: N;
  camWorld: N;
  /** Debug output instead of the reflection: hit UVs, or a heat map of march steps. */
  debug?: SSRDebug;
}

/**
 * The value is the reflection at full resolution, premultiplied by its confidence: `rgb` = colour × confidence,
 * `a` = confidence (0 where nothing was hit). Composite as `frame × (1 − w·a) + rgb × w` for a weight `w`.
 */
export class RefinedSSRNode extends THREE.TempNode {
  static get type(): string { return 'RefinedSSRNode'; }
  /**
   * How far from the reflecting surface (measured off its plane, as three's SSR does) a hit may be, in metres; the
   * reflection fades out toward it. The ray is as long as it takes to get that far (at most `maxRay`).
   */
  readonly maxDistance = uniform(14);
  readonly maxRay = uniform(80);
  /** Hit thickness: this much in metres, plus `thicknessPerMetre` × the hit's distance from the camera. */
  readonly thickness = uniform(0.08);
  readonly thicknessPerMetre = uniform(0.01);
  /** Pixels (of the half-resolution trace) per march step, before stretching to fit MAX_STEPS. */
  readonly stride = uniform(3);
  readonly history: TemporalHistory | null;
  readonly diagName = 'SSR (refined)';

  private readonly trace = new THREE.RenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
  private readonly traceMat = new THREE.NodeMaterial();
  private readonly quad = new THREE.QuadMesh(this.traceMat);
  private readonly res = uniform(new THREE.Vector2(1, 1));
  private readonly proj = uniform(new THREE.Matrix4());
  private readonly near = uniform(0.1);
  private readonly far = uniform(1000);
  private readonly size = new THREE.Vector2();
  private state = undefined as unknown as THREE.RendererUtils.RendererState;

  constructor(private readonly i: RefinedSSRInputs) {
    super('vec4');
    this.trace.texture.generateMipmaps = false;
    this.trace.texture.name = 'SSR: half-res trace';
    this.history = (i.debug ?? 'off') === 'off' ? new TemporalHistory(texture(this.trace.texture), i.depth, i.projInv, i.camWorld) : null;
    if (this.history) {
      // Reflections move with parallax that the surface's reprojection doesn't follow: keep history short.
      this.history.maxCount.value = 8;
      this.history.clip.value = 1.25;
    }
    this.updateBeforeType = THREE.NodeUpdateType.FRAME;
  }

  updateBefore(frame: THREE.NodeFrame): undefined {
    const renderer = frame.renderer as THREE.Renderer;
    const cam = this.i.camera;
    this.proj.value.copy(cam.projectionMatrix);
    this.near.value = cam.near;
    this.far.value = cam.far;
    this.state = THREE.RendererUtils.resetRendererState(renderer, this.state);
    renderer.getDrawingBufferSize(this.size);
    const w = Math.max(1, Math.ceil(this.size.x / 2)), h = Math.max(1, Math.ceil(this.size.y / 2));
    if (w !== this.trace.width || h !== this.trace.height) this.trace.setSize(w, h);
    this.res.value.set(w, h);
    renderer.setRenderTarget(this.trace);
    this.quad.render(renderer);
    if (this.history) {
      this.history.setSize(w, h);
      this.history.resolve(renderer);
    }
    THREE.RendererUtils.restoreRendererState(renderer, this.state);
    return undefined;
  }

  setup(builder: THREE.NodeBuilder): N {
    const shared = context((builder as N).getSharedContext());
    this.traceMat.contextNode = shared;
    this.traceMat.fragmentNode = this.traceGraph();
    this.traceMat.needsUpdate = true;
    if (!this.history) return texture(this.trace.texture).sample(screenUV);
    this.history.setup(shared);
    const i = this.i, projInv = i.projInv;
    return Fn(() => {
      const d = i.depth.sample(screenUV).r.toVar();
      const viewDepth = select(d.greaterThanEqual(1), float(1e4), getViewPosition(screenUV, d, projInv).z.negate());
      return upsampleByDepth(this.history!.color, this.history!.meta, this.res, viewDepth);
    })();
  }

  /** The half-resolution march (one fragment per trace texel). */
  private traceGraph(): N {
    const { depth, normal, reflectivity, color, projInv } = this.i;
    const debug = this.i.debug ?? 'off';
    const { proj, near, far, res } = this;
    const viewZAt = (uv: N) => perspectiveDepthToViewZ(depth.sample(uv).r, near, far);
    // View-space point → (screen pixel xy, 1/w) of the trace target. Texture coordinates run down on both backends.
    const project = (p: N) => {
      const c = proj.mul(vec4(p, 1)).toVar();
      const k = float(1).div(c.w);
      return vec3(vec2(c.x.mul(k).mul(0.5).add(0.5), float(0.5).sub(c.y.mul(k).mul(0.5))).mul(res), k);
    };

    return Fn(() => {
      const out = vec4(0).toVar();
      const uv = screenUV;
      const d = depth.sample(uv).r.toVar();
      const refl = reflectivity.sample(uv).r.toVar();
      If(d.lessThan(1).and(refl.greaterThan(1e-3)), () => {
        const vp = getViewPosition(uv, d, projInv).toVar();
        const n = normal.sample(uv).level(0).rgb.normalize().toVar();
        const V = vp.normalize().toVar();
        const R = reflect(V, n).normalize().toVar();
        // Start off the surface so the ray can't hit its own pixel: a little more farther away (depth precision).
        const o = vp.add(n.mul(float(0.02).add(vp.z.negate().mul(0.002)))).toVar();
        const len = min(this.maxDistance.div(max(dot(R, n), 0.05)), this.maxRay).toVar();
        // Clip the ray to just in front of the near plane (view z is negative ahead of the camera).
        If(o.z.add(R.z.mul(len)).greaterThan(near.negate().mul(1.5)), () => {
          len.assign(near.negate().mul(1.5).sub(o.z).div(min(R.z, -1e-4)));
        });
        const e = o.add(R.mul(len)).toVar();
        const p0 = project(o).toVar(), p1 = project(e).toVar();
        // z/w along the ray interpolates linearly in screen space, so ray depth = (z/w) / (1/w).
        const q0 = o.z.mul(p0.z).toVar(), q1 = e.z.mul(p1.z).toVar();
        const pixels = max(abs(p1.x.sub(p0.x)), abs(p1.y.sub(p0.y))).toVar();
        const steps = clamp(pixels.div(this.stride).ceil(), 1, MAX_STEPS).toVar();
        const dt = float(1).div(steps).toVar();
        const jitter = blueNoiseNode().toVar();

        const rayZ = (t: N) => mix(q0, q1, t).div(mix(p0.z, p1.z, t));
        const uvAt = (t: N) => mix(p0.xy, p1.xy, t).div(res);

        const prevT = float(0).toVar(), prevZ = o.z.toVar();
        const lo = float(0).toVar(), hi = float(0).toVar();
        const found = float(0).toVar(), hidden = float(0).toVar(), taken = float(0).toVar();
        Loop(MAX_STEPS, ({ i: k }: { i: N }) => {
          If(float(k).greaterThanEqual(steps), () => { Break(); });
          const t = float(k).add(jitter).mul(dt).toVar();
          const suv = uvAt(t).toVar();
          If(suv.x.lessThan(0).or(suv.x.greaterThan(1)).or(suv.y.lessThan(0)).or(suv.y.greaterThan(1)), () => { Break(); });
          taken.addAssign(1);
          const rz = rayZ(t).toVar();
          const sz = viewZAt(suv).toVar();
          // How far the ray is behind the depth buffer (both z negative; positive = behind).
          const behind = sz.sub(rz).toVar();
          const thick = this.thickness.add(sz.negate().mul(this.thicknessPerMetre)).add(abs(rz.sub(prevZ))).toVar();
          If(behind.greaterThan(0), () => {
            If(hidden.lessThan(0.5).and(behind.lessThan(thick)), () => {
              found.assign(1);
              lo.assign(prevT);
              hi.assign(t);
              Break();
            });
            hidden.assign(1);
          }).Else(() => {
            hidden.assign(0);
          });
          prevT.assign(t);
          prevZ.assign(rz);
        });

        If(found.greaterThan(0.5), () => {
          // Binary search between the last sample in front (lo) and the first behind (hi), then one secant step.
          Loop(REFINE, () => {
            const m = lo.add(hi).mul(0.5).toVar();
            If(viewZAt(uvAt(m)).sub(rayZ(m)).greaterThan(0), () => { hi.assign(m); }).Else(() => { lo.assign(m); });
          });
          const bLo = viewZAt(uvAt(lo)).sub(rayZ(lo)).toVar(), bHi = viewZAt(uvAt(hi)).sub(rayZ(hi)).toVar();
          const t = mix(lo, hi, clamp(bLo.div(min(bLo.sub(bHi), -1e-6)), 0, 1)).toVar();
          const huv = uvAt(t).toVar();
          // Confidence: screen edges and back faces; then the same fade with distance off the reflecting plane as
          // three's SSR, so the two qualities are weighted alike.
          const edge = min(min(huv.x, float(1).sub(huv.x)), min(huv.y, float(1).sub(huv.y)));
          const fEdge = smoothstep(0, 0.08, edge);
          const hn = normal.sample(huv).level(0).rgb.normalize();
          const fBack = smoothstep(-0.05, 0.25, dot(hn, R).negate());
          // The hit on the ray in view space (perspective-correct, like rayZ).
          const hp = mix(o.mul(p0.z), e.mul(p1.z), t).div(mix(p0.z, p1.z, t));
          const fall = clamp(float(1).sub(dot(hp.sub(vp), n).div(this.maxDistance)), 0, 1);
          const conf = clamp(fEdge.mul(fBack).mul(fall.mul(fall)), 0, 1).toVar();
          if (debug === 'hits') out.assign(vec4(huv.mul(conf), conf.mul(0.25), 1));
          else out.assign(vec4(color.sample(huv).level(0).rgb.mul(conf), conf));
        }).Else(() => {
          // Miss: the surface keeps its own (probe or sky) reflection. Debug: blue.
          if (debug === 'hits') out.assign(vec4(0.05, 0.1, 0.6, 1));
        });
        if (debug === 'steps') {
          const h = taken.div(MAX_STEPS).toVar();
          out.assign(vec4(clamp(h.mul(2), 0, 1), clamp(h.mul(2).sub(1), 0, 1), select(found.greaterThan(0.5), float(0), float(0.35)), 1));
        }
      });
      return out;
    })();
  }

  dispose(): void {
    this.trace.dispose();
    this.traceMat.dispose();
    this.history?.dispose();
    super.dispose();
  }
}
