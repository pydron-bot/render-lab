/**
 * Refined screen-space reflections (Nature plan A1), our own trace in place of three's `SSRNode`.
 *
 * Why: the first-generation SSR marches one pixel per step and takes the first sample behind the depth buffer within
 * a fixed screen-space thickness, never refining it. At grazing angles (across the wet plaza) many pixels in a row
 * pass that test, so the hit snaps to whole pixels along the ray and reflections come out as sliding bands.
 *
 * What this does instead, per reflective smooth pixel at half resolution:
 *  - **Per-pixel roughness & early-out:** skips non-reflective pixels (`reflectivity <= 0`) and surfaces rougher than
 *    `maxRoughness` (`0.55`); scales ray length down as roughness increases so rough surfaces fall back sooner;
 *  - **Variable ray count (CoD VRRT):** traces 2 GGX-cone-jittered rays on disoccluded glossy/rough pixels
 *    (`historyCount < 3`) and 1 ray once temporally converged or on mirror-smooth puddles;
 *  - **Hierarchical min-depth march (Hi-Z / closest-HZB):** walks a 5-level half-float linear depth pyramid
 *    (`src/hiz.ts`), stepping up mip levels across empty space and dropping down to mip 0 on crossings so thin
 *    occluders (lamp poles, pillars, bench legs) are never skipped, then refines with 5 binary-search + 1 secant step;
 *  - **Fail dark + top-down height-map fallback:** a ray still hidden behind an occluder when steps run out fails dark
 *    (no false hit or leak-through). An unoccluded miss resumes from its last visible world point through the baked
 *    top-down colour + height map (`src/topdown.ts`) to catch off-screen hills, trees and colonnade; remaining misses
 *    keep the surface's own reflection probe / sky;
 *  - **Demodulated accumulation:** clamps per-sample fireflies, compresses HDR luminance (`L^0.625`) before temporal
 *    accumulation (8-frame variance-clipped {@link TemporalHistory}) and depth-aware upsampling, then decompresses
 *    (`L^1.6`) and modulates at full resolution by analytic `DFGApprox` (Lazarov 2013) in `post.ts`.
 *
 * Sources: McGuire & Mara (JCGT 2014); Stachowiak (SIGGRAPH 2015); AC Shadows, UE5 RT, Unity DXR, CoD VRRT,
 * Lumen & Far Cry 5 talks (see docs/papers).
 */
import * as THREE from 'three/webgpu';
import {
  abs, Break, clamp, context, cos, cross, dot, exp2, float, Fn, fract, getViewPosition, If, int, Loop, max, min, mix,
  normalize, perspectiveDepthToViewZ, pow, reflect, screenUV, select, sin, smoothstep, sqrt, texture, uniform, vec2,
  vec3, vec4,
} from 'three/tsl';
import { blueNoiseNode } from './bluenoise';
import { TemporalHistory, upsampleByDepth } from './history';
import { HIZ_MIPS, HizPyramid } from './hiz';
import type { TopDownFallback } from './topdown';

/** TSL node graphs here mix many node types; typed loosely, checked by building them (both backends). */
type N = any; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Maximum Hi-Z traversal iterations per ray. */
const MAX_STEPS = 44;
/** Binary-search iterations on a found screen-space crossing. */
const REFINE = 5;
/** Top-down height-map fallback steps on unoccluded screen misses. */
const FALLBACK_STEPS = 10;

export type SSRDebug = 'off' | 'hits' | 'steps';

export interface RefinedSSRInputs {
  /** The frame to reflect (HDR, clamped). */
  color: N;
  /** The pre-pass's depth texture node. */
  depth: N;
  /** The pre-pass's view-space normals texture node. */
  normal: N;
  /** Pre-pass surface MRT: `.r` = reflectivity in [0, 1] (zero skips), `.g` = roughness in [0, 1]. */
  surface: N;
  /** Baked top-down colour + world-height map for off-screen fallback misses (optional). */
  fallback?: TopDownFallback | null;
  camera: THREE.PerspectiveCamera;
  /** `uProjInv` and `uCamWorld` of the post chain (set every frame). */
  projInv: N;
  camWorld: N;
  /** Debug output instead of the reflection: hit UVs + source colours, or a heat map of march steps. */
  debug?: SSRDebug;
}

/**
 * Analytic EnvBRDF approximation (Lazarov 2013 / Karis): returns `vec2(scale, bias)` such that
 * `F0 * scale + bias` approximates the split-sum specular reflectance for `(roughness, NdotV)`.
 */
export function dfgApprox(roughness: N, ndotv: N): N {
  const r = vec4(-1.0, -0.0275, -0.572, 0.022).mul(roughness).add(vec4(1.0, 0.0425, 1.04, -0.04)).toVar();
  const a004 = min(r.x.mul(r.x), exp2(ndotv.mul(-9.28))).mul(r.x).add(r.y);
  return vec2(-1.04, 1.04).mul(a004).add(r.zw);
}

const luma = (c: N) => dot(c, vec3(0.2126, 0.7152, 0.0722));

/**
 * The value is the demodulated reflection at full resolution, premultiplied by its confidence:
 * `rgb` = linear incoming colour × confidence, `a` = confidence (0 where nothing was hit).
 * Composite with analytic DFG weight `w` as `frame × (1 − w·a) + rgb × w`.
 */
export class RefinedSSRNode extends THREE.TempNode {
  static get type(): string { return 'RefinedSSRNode'; }
  /** Maximum plane-normal reflection distance (m) for mirror surfaces; shrinks as roughness rises. */
  readonly maxDistance = uniform(14);
  readonly maxRay = uniform(80);
  /** Surfaces rougher than this skip SSR tracing (smoothness early-out). */
  readonly maxRoughness = uniform(0.55);
  /** Per-sample luminance firefly clamp (keeps single bright hits from blowing out rough temporal averages). */
  readonly maxLuminance = uniform(8.0);
  /** Hit thickness: this much in metres, plus `thicknessPerMetre` × the hit's distance from the camera. */
  readonly thickness = uniform(0.08);
  readonly thicknessPerMetre = uniform(0.01);
  readonly history: TemporalHistory | null;
  readonly hiz: HizPyramid;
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
    this.hiz = new HizPyramid(i.depth);
    this.trace.texture.generateMipmaps = false;
    this.trace.texture.name = 'SSR: half-res trace';
    this.history = (i.debug ?? 'off') === 'off' ? new TemporalHistory(texture(this.trace.texture), i.depth, i.projInv, i.camWorld) : null;
    if (this.history) {
      // Reflections move with parallax that surface reprojection doesn't follow: keep history short.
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
    const fullW = Math.max(1, this.size.x), fullH = Math.max(1, this.size.y);
    // 1) Build the 5-level linear min/max depth pyramid from the pre-pass depth buffer.
    this.hiz.build(renderer, fullW, fullH, cam.near, cam.far);
    const w = this.hiz.mips[0].width, h = this.hiz.mips[0].height;
    if (w !== this.trace.width || h !== this.trace.height) this.trace.setSize(w, h);
    this.res.value.set(w, h);
    // Ensure history targets are sized before trace reads last frame's history count (VRRT).
    if (this.history) this.history.setSize(w, h);
    // 2) Trace reflections at half resolution using Hi-Z + height-map fallback.
    renderer.setRenderTarget(this.trace);
    this.quad.render(renderer);
    // 3) Accumulate compressed reflections across frames with 3×3 neighbourhood variance clipping.
    if (this.history) this.history.resolve(renderer);
    THREE.RendererUtils.restoreRendererState(renderer, this.state);
    return undefined;
  }

  setup(builder: THREE.NodeBuilder): N {
    const shared = context((builder as N).getSharedContext());
    this.hiz.setup(shared);
    if (this.history) this.history.setup(shared);
    this.traceMat.contextNode = shared;
    this.traceMat.fragmentNode = this.traceGraph();
    this.traceMat.needsUpdate = true;
    if (!this.history) return texture(this.trace.texture).sample(screenUV);
    const i = this.i, projInv = i.projInv;
    return Fn(() => {
      const d = i.depth.sample(screenUV).r.toVar();
      const viewDepth = select(d.greaterThanEqual(1), float(1e4), getViewPosition(screenUV, d, projInv).z.negate());
      const up = upsampleByDepth(this.history!.color, this.history!.meta, this.res, viewDepth).toVar();
      const conf = clamp(up.a, 0, 1).toVar();
      const outRgb = vec3(0).toVar();
      // Decompress luminance: L = (L')^(1 / 0.625) = L' * (L')^0.6, then re-premultiply by confidence.
      If(conf.greaterThan(1e-4), () => {
        const raw = max(up.rgb.div(conf), vec3(0)).toVar();
        const lp = max(luma(raw), 1e-4);
        outRgb.assign(raw.mul(pow(lp, 0.6)).mul(conf));
      });
      return vec4(outRgb, conf);
    })();
  }

  /** The half-resolution Hi-Z + fallback march (one fragment per trace texel). */
  private traceGraph(): N {
    const { depth, normal, surface, color, projInv, camWorld, fallback } = this.i;
    const debug = this.i.debug ?? 'off';
    const { proj, near, far, res, hiz } = this;
    const fbTex = fallback ? texture(fallback.texture) : null;
    const fbInvSpan = fallback ? 1 / fallback.span : 0;
    const prevMeta = this.history ? this.history.meta : null;

    // Positive linear view-space depth (m) from full-res pre-pass depth, used for sub-pixel refinement.
    const linZAt = (at: N) => {
      const d = depth.sample(clamp(at, 0, 1)).r.toVar();
      return select(d.greaterThanEqual(1), far, perspectiveDepthToViewZ(d, near, far).negate());
    };
    // View-space point → (mip-0 pixel xy, 1/w). Texture coordinates run down on both backends.
    const project = (p: N) => {
      const c = proj.mul(vec4(p, 1)).toVar();
      const k = float(1).div(c.w);
      return vec3(vec2(c.x.mul(k).mul(0.5).add(0.5), float(0.5).sub(c.y.mul(k).mul(0.5))).mul(res), k);
    };

    return Fn(() => {
      const out = vec4(0).toVar();
      const uv = screenUV;
      // Top-level uniform reads before any branching (WGSL static uniformity).
      const bn = blueNoiseNode().toVar();
      const d = depth.sample(uv).r.toVar();
      const surf = surface.sample(uv).level(float(0)).rg.toVar();
      const refl = surf.r;
      const rough = clamp(surf.g, 0.02, 1.0).toVar();
      const prevCount = prevMeta ? prevMeta.sample(uv).level(float(0)).r.toVar() : float(0).toVar();

      If(d.lessThan(1).and(refl.greaterThan(1e-3)), () => {
        // Smoothness early-out: rough surfaces keep their probe/sky reflection without tracing.
        If(rough.greaterThan(this.maxRoughness), () => {
          if (debug === 'hits') out.assign(vec4(0.38, 0.08, 0.38, 1));
        }).Else(() => {
          const vp = getViewPosition(uv, d, projInv).toVar();
          const n = normal.sample(uv).level(float(0)).rgb.normalize().toVar();
          const V = vp.normalize().toVar();
          const R0 = reflect(V, n).normalize().toVar();

          // Orthonormal basis around the mirror direction R0 for roughness-cone jitter.
          const upRef = select(abs(R0.z).lessThan(0.99), vec3(0, 0, 1), vec3(1, 0, 0));
          const T = normalize(cross(upRef, R0)).toVar();
          const B = cross(R0, T).toVar();

          // Ray distance scales down with roughness (rougher lobes fall back to the probe sooner).
          const roughFade = clamp(float(1).sub(rough.div(this.maxRoughness)), 0.2, 1.0).toVar();
          const effMaxDist = this.maxDistance.mul(roughFade).toVar();

          // CoD VRRT: 2 rays on disoccluded glossy/rough pixels, 1 ray once converged or on mirror puddles.
          const rayCount = select(rough.greaterThan(0.06).and(prevCount.lessThan(3.0)), int(2), int(1)).toVar();
          const accRgb = vec3(0).toVar();
          const accConf = float(0).toVar();
          const totalTaken = float(0).toVar();
          const anyFound = float(0).toVar();
          const dbgOut = vec4(0.05, 0.1, 0.6, 1).toVar(); // default debug: probe/sky miss (deep blue)

          Loop(2, ({ i: rIdx }: { i: N }) => {
            If(rIdx.greaterThanEqual(rayCount), () => { Break(); });

            // Low-discrepancy Cranley-Patterson scrambled 2D offset per ray.
            const u1 = fract(bn.add(float(rIdx).mul(0.61803399))).toVar();
            const u2 = fract(bn.mul(1.61803399).add(float(rIdx).mul(0.38196601))).toVar();

            // Perturb R0 inside a GGX-like cone scaled by roughness²; keep above the surface hemisphere.
            const R = R0.toVar();
            If(rough.greaterThan(0.04), () => {
              const cone = rough.mul(rough).mul(0.42);
              const rad = sqrt(u1).mul(cone).toVar();
              const phi = u2.mul(6.2831853).toVar();
              const candidate = normalize(R0.add(T.mul(cos(phi).mul(rad))).add(B.mul(sin(phi).mul(rad)))).toVar();
              R.assign(select(dot(candidate, n).greaterThan(0.03), candidate, R0));
            });

            // Start off the surface so the ray can't hit its own pixel (scales slightly with depth).
            const o = vp.add(n.mul(float(0.02).add(vp.z.negate().mul(0.002)))).toVar();
            const len = min(effMaxDist.div(max(dot(R, n), 0.05)), this.maxRay).toVar();
            // Clip the ray to just in front of the near plane (view z is negative ahead of the camera).
            If(o.z.add(R.z.mul(len)).greaterThan(near.negate().mul(1.5)), () => {
              len.assign(near.negate().mul(1.5).sub(o.z).div(min(R.z, -1e-4)));
            });
            const e = o.add(R.mul(len)).toVar();
            const p0 = project(o).toVar(), p1 = project(e).toVar();
            // Positive linear depth along the ray: (-z/w) / (1/w) interpolates perspectively.
            const q0 = o.z.negate().mul(p0.z).toVar(), q1 = e.z.negate().mul(p1.z).toVar();
            const pixels = max(abs(p1.x.sub(p0.x)), abs(p1.y.sub(p0.y))).toVar();
            const dtMin = float(1).div(max(pixels, 1.0)).toVar();

            const rayLinZ = (t: N) => mix(q0, q1, t).div(mix(p0.z, p1.z, t));
            const uvAt = (t: N) => mix(p0.xy, p1.xy, t).div(res);

            // ---- 1) Stackless closest-HZB (Hi-Z) march
            const mip = int(0).toVar();
            const t = u1.mul(dtMin).mul(1.5).toVar();
            const prevT = float(0).toVar();
            const prevVisT = float(0).toVar();
            const lo = float(0).toVar(), hi = float(0).toVar();
            const found = float(0).toVar(), hidden = float(0).toVar();

            Loop(MAX_STEPS, () => {
              If(t.greaterThanEqual(1), () => { Break(); });
              const suv = uvAt(t).toVar();
              If(suv.x.lessThan(0).or(suv.x.greaterThan(1)).or(suv.y.lessThan(0)).or(suv.y.greaterThan(1)), () => { Break(); });
              totalTaken.addAssign(1);

              const cell = hiz.sampleMip(mip, suv).toVar(); // r = minZ (closest), g = maxZ
              const cellPx = exp2(float(mip));
              const stepT = max(cellPx.mul(dtMin), dtMin).toVar();
              const tNext = min(t.add(stepT), float(1)).toVar();
              const rz0 = rayLinZ(t).toVar();
              const rz1 = rayLinZ(tNext).toVar();

              // Entire step lies strictly in front of the closest surface in this Hi-Z cell: safe to leap and climb up.
              If(max(rz0, rz1).lessThan(cell.r), () => {
                prevT.assign(tNext);
                prevVisT.assign(tNext);
                t.assign(tNext);
                hidden.assign(0);
                If(mip.lessThan(int(HIZ_MIPS - 1)), () => { mip.addAssign(int(1)); });
              }).Else(() => {
                If(mip.greaterThan(int(0)), () => {
                  // Ray entered behind a coarse cell: descend one mip level without advancing t.
                  mip.subAssign(int(1));
                }).Else(() => {
                  // Finest level (mip 0): test against closest surface thickness.
                  const sz = cell.r;
                  const behind = rz1.sub(sz).toVar();
                  const thick = this.thickness.add(sz.mul(this.thicknessPerMetre)).add(abs(rz1.sub(rz0))).toVar();
                  If(behind.greaterThan(0), () => {
                    If(hidden.lessThan(0.5).and(behind.lessThan(thick)), () => {
                      found.assign(1);
                      lo.assign(prevT);
                      hi.assign(tNext);
                      Break();
                    });
                    hidden.assign(1);
                    prevT.assign(tNext);
                    t.assign(tNext);
                  }).Else(() => {
                    prevT.assign(tNext);
                    prevVisT.assign(tNext);
                    t.assign(tNext);
                    hidden.assign(0);
                    mip.assign(int(1));
                  });
                });
              });
            });

            If(found.greaterThan(0.5), () => {
              anyFound.assign(1);
              // Refine crossing on full-resolution depth: 5 binary-search steps + 1 secant step.
              Loop(REFINE, () => {
                const m = lo.add(hi).mul(0.5).toVar();
                If(rayLinZ(m).sub(linZAt(uvAt(m))).greaterThan(0), () => { hi.assign(m); }).Else(() => { lo.assign(m); });
              });
              const bLo = rayLinZ(lo).sub(linZAt(uvAt(lo))).toVar();
              const bHi = rayLinZ(hi).sub(linZAt(uvAt(hi))).toVar();
              const tHit = mix(lo, hi, clamp(bLo.div(min(bLo.sub(bHi), -1e-6)), 0, 1)).toVar();
              const huv = clamp(uvAt(tHit), 0, 1).toVar();

              const edge = min(min(huv.x, float(1).sub(huv.x)), min(huv.y, float(1).sub(huv.y)));
              const fEdge = smoothstep(0, 0.08, edge);
              const hn = normal.sample(huv).level(float(0)).rgb.normalize();
              const fBack = smoothstep(-0.05, 0.25, dot(hn, R).negate());
              const hp = mix(o.mul(p0.z), e.mul(p1.z), tHit).div(mix(p0.z, p1.z, tHit));
              const fall = clamp(float(1).sub(dot(hp.sub(vp), n).div(effMaxDist)), 0, 1);
              const conf = clamp(fEdge.mul(fBack).mul(fall.mul(fall)), 0, 1).toVar();

              // Sample incoming HDR radiance directly from sceneColor with NaN/Inf guard + hue-preserving firefly clamp.
              const rawHit = color.sample(huv).level(float(0)).rgb.toVar();
              const hitSum = rawHit.r.add(rawHit.g).add(rawHit.b);
              const hitOk = hitSum.greaterThanEqual(0).and(hitSum.lessThan(1.0e30));
              const safeHit = select(hitOk, clamp(rawHit, 0, 6.0e4), vec3(0)).toVar();
              const hl = luma(safeHit).toVar();
              const clamped = select(hl.greaterThan(this.maxLuminance), safeHit.mul(this.maxLuminance.div(hl)), safeHit);
              accRgb.addAssign(clamped.mul(conf));
              accConf.addAssign(conf);
              if (debug === 'hits') dbgOut.assign(vec4(huv.mul(conf), conf.mul(0.25), 1));
            }).Else(() => {
              // ---- 2) Unoccluded screen miss: continue ray through the top-down height-map fallback.
              // If `hidden >= 0.5`, fail dark: don't leak through an occluder to hills behind it.
              if (fbTex) {
                If(hidden.lessThan(0.5), () => {
                  const vpResume = mix(o.mul(p0.z), e.mul(p1.z), prevVisT).div(mix(p0.z, p1.z, prevVisT));
                  const wOrigin = camWorld.mul(vec4(vpResume, 1)).xyz.toVar();
                  const wDir = normalize(camWorld.mul(vec4(R, 0)).xyz).toVar();
                  // Only march the terrain/canopy height field when the ray isn't heading steeply into open sky.
                  If(wDir.y.lessThan(0.35), () => {
                    const fbRange = float(65.0).mul(roughFade).toVar();
                    const prevD = float(0).toVar();
                    const fbFound = float(0).toVar();
                    const fbLo = float(0).toVar(), fbHi = float(0).toVar();
                    Loop(FALLBACK_STEPS, ({ i: fk }: { i: N }) => {
                      const s = float(fk).add(u2).div(FALLBACK_STEPS);
                      const dist = s.mul(s).mul(fbRange).add(0.75).toVar();
                      const wp = wOrigin.add(wDir.mul(dist)).toVar();
                      const fuv = vec2(wp.x.mul(fbInvSpan).add(0.5), wp.z.mul(fbInvSpan).add(0.5)).toVar();
                      If(fuv.x.lessThan(0).or(fuv.x.greaterThan(1)).or(fuv.y.lessThan(0)).or(fuv.y.greaterThan(1)), () => { Break(); });
                      const th = fbTex.sample(fuv).level(float(0)).a.toVar();
                      const below = th.sub(wp.y).toVar();
                      If(th.greaterThan(-500).and(below.greaterThan(0)).and(below.lessThan(14.0)), () => {
                        fbFound.assign(1);
                        fbLo.assign(prevD);
                        fbHi.assign(dist);
                        Break();
                      });
                      prevD.assign(dist);
                    });
                    If(fbFound.greaterThan(0.5), () => {
                      anyFound.assign(1);
                      // 2 binary steps to tighten the height-map intersection.
                      Loop(2, () => {
                        const fm = fbLo.add(fbHi).mul(0.5).toVar();
                        const wp = wOrigin.add(wDir.mul(fm));
                        const fuv = clamp(vec2(wp.x.mul(fbInvSpan).add(0.5), wp.z.mul(fbInvSpan).add(0.5)), 0, 1);
                        If(fbTex.sample(fuv).level(float(0)).a.greaterThan(wp.y), () => { fbHi.assign(fm); }).Else(() => { fbLo.assign(fm); });
                      });
                      const hitDist = fbLo.add(fbHi).mul(0.5).toVar();
                      const wpHit = wOrigin.add(wDir.mul(hitDist));
                      const fuvHit = clamp(vec2(wpHit.x.mul(fbInvSpan).add(0.5), wpHit.z.mul(fbInvSpan).add(0.5)), 0, 1);
                      const fbCol = fbTex.sample(fuvHit).level(float(0)).rgb.toVar();
                      const fbFall = clamp(float(1).sub(hitDist.div(fbRange)), 0, 1);
                      const fbConf = float(0.75).mul(fbFall).mul(roughFade).toVar();
                      accRgb.addAssign(fbCol.mul(fbConf));
                      accConf.addAssign(fbConf);
                      // Cyan in Show → SSR hits marks a top-down height-map fallback hit.
                      if (debug === 'hits') dbgOut.assign(vec4(0.05, 0.78, 0.88, 1));
                    });
                  });
                });
              }
            });
          });

          if (debug === 'hits') {
            out.assign(dbgOut);
          } else if (debug === 'steps') {
            const h = totalTaken.div(float(MAX_STEPS)).toVar();
            out.assign(vec4(clamp(h.mul(2), 0, 1), clamp(h.mul(2).sub(1), 0, 1), select(anyFound.greaterThan(0.5), float(0), float(0.35)), 1));
          } else {
            const invRays = float(1).div(float(rayCount));
            const avgConf = clamp(accConf.mul(invRays), 0, 1).toVar();
            If(avgConf.greaterThan(1e-4), () => {
              // Average incoming linear radiance, compress luminance (L^0.625) before temporal accumulation, premultiply.
              const avgRgb = max(accRgb.mul(invRays).div(avgConf), vec3(0)).toVar();
              const l = max(luma(avgRgb), 1e-4);
              const compressed = avgRgb.mul(pow(l, -0.375));
              out.assign(vec4(compressed.mul(avgConf), avgConf));
            });
          }
        });
      });
      return out;
    })();
  }

  dispose(): void {
    this.hiz.dispose();
    this.trace.dispose();
    this.traceMat.dispose();
    this.history?.dispose();
    super.dispose();
  }
}
