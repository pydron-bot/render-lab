/**
 * Temporal history on the node renderer: accumulate a noisy per-pixel signal over frames while the camera moves.
 *
 * Each frame `resolve()` blends the current (noisy) signal with last frame's result, looked up where the same
 * world point was on screen last frame (reprojected through the depth buffer and the previous view-projection
 * matrix). History is thrown away where it can't be trusted:
 *  - the point was off screen last frame, or something else was in front of it (stored depth disagrees: a
 *    disocclusion), which resets the sample count;
 *  - the history's value is far outside what the current neighbourhood allows (variance clipping), which catches
 *    lighting that changed.
 * It keeps, per pixel: the signal (RGBA), and "meta": sample count, linear depth and the luminance moments m1, m2
 * (mean and mean square over time, for a variance-guided blur later). The GLSL wrote both with two outputs of one
 * pass; here they are two passes over the same graph (half resolution, so cheap), each ping-ponging two targets.
 *
 * Sources: Olejnik, Variable Rate Ray Tracing in CoD (SIGGRAPH 2026); Benyoub, Unity hybrid DXR (2019); Narkowicz
 * & Costa, MegaLights (2025).
 */
import * as THREE from 'three/webgpu';
import {
  abs, clamp, dot, exp, float, floor, Fn, getViewPosition, ivec2, max, min, mix, screenUV, select, sqrt, texture, uniform, vec2, vec3,
  vec4,
} from 'three/tsl';

/** TSL node graphs here mix many node types; typed loosely, checked by building them (both backends). */
type N = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const quad = new THREE.QuadMesh(new THREE.NodeMaterial());

function target(filter: THREE.MagnificationTextureFilter): THREE.RenderTarget {
  const rt = new THREE.RenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
  rt.texture.minFilter = rt.texture.magFilter = filter;
  rt.texture.generateMipmaps = false;
  return rt;
}

export class TemporalHistory {
  /** Most frames blended into one pixel: higher is smoother, slower to follow changes. */
  readonly maxCount = uniform(16);
  /** Variance-clip width in standard deviations: lower rejects more (less ghosting, more noise). */
  readonly clip = uniform(1.5);
  /** Last frame's projection × view matrix (set each frame before resolving). */
  readonly prevViewProj = uniform(new THREE.Matrix4());
  /** The accumulated signal, for reading (its texture follows the ping-pong). */
  readonly color: N;
  /** Per pixel: sample count, linear depth, luminance mean, luminance mean square. */
  readonly meta: N;

  private readonly colorRts = [target(THREE.LinearFilter), target(THREE.LinearFilter)];
  private readonly metaRts = [target(THREE.NearestFilter), target(THREE.NearestFilter)];
  private readonly histColor: N;
  private readonly histMeta: N;
  private readonly texel = uniform(new THREE.Vector2(1, 1));
  private readonly valid = uniform(0);
  private readonly colorMat = new THREE.NodeMaterial();
  private readonly metaMat = new THREE.NodeMaterial();
  private cur = 0;
  private width = 0;
  private height = 0;

  /**
   * `current`: the noisy signal (a texture node of the same size as the history). `depth`: the scene's depth
   * texture node (any size). `projInv` and `camWorld`: this frame's camera.
   */
  constructor(private readonly current: N, private readonly depth: N, private readonly projInv: N, private readonly camWorld: N) {
    this.histColor = texture(this.colorRts[0].texture);
    this.histMeta = texture(this.metaRts[0].texture);
    this.color = texture(this.colorRts[0].texture);
    this.meta = texture(this.metaRts[0].texture);
  }

  /** Build both passes' graphs (call from the owning node's setup, with its shared context). */
  setup(shared: N): void {
    const graph = (which: 'color' | 'meta') => Fn(() => {
      const luma = (c: N) => dot(c, vec3(0.2126, 0.7152, 0.0722));
      const cur = this.current.sample(screenUV).toVar();
      // World position of this pixel (sky: a point far along the view ray).
      const d = this.depth.sample(screenUV).r.toVar();
      const sky = d.greaterThanEqual(1);
      const vp = getViewPosition(screenUV, select(sky, 0.9999, d), this.projInv).toVar();
      const depth = vp.z.negate();
      const wp = this.camWorld.mul(vec4(vp, 1)).xyz;

      // Variance of the current signal around this pixel: the range history is allowed to sit in.
      const m1 = vec4(0).toVar(), m2 = vec4(0).toVar();
      for (let y = -1; y <= 1; y++) for (let x = -1; x <= 1; x++) {
        const s = this.current.sample(screenUV.add(vec2(x, y).mul(this.texel)));
        m1.addAssign(s);
        m2.addAssign(s.mul(s));
      }
      m1.divAssign(9);
      m2.divAssign(9);
      const sigma = sqrt(max(m2.sub(m1.mul(m1)), vec4(0)));

      // Where this point was last frame. Texture coordinates run down from the top on both backends.
      const pc = this.prevViewProj.mul(vec4(wp, 1)).toVar();
      const ndc = pc.xy.div(pc.w);
      const puv = vec2(ndc.x.mul(0.5).add(0.5), float(0.5).sub(ndc.y.mul(0.5))).toVar();
      const inside = puv.x.greaterThanEqual(0).and(puv.y.greaterThanEqual(0)).and(puv.x.lessThanEqual(1)).and(puv.y.lessThanEqual(1));
      const meta = this.histMeta.sample(puv).toVar();
      // Same surface as last frame? Its depth then (stored) should match where this point would have been (clip w).
      const rel = abs(meta.g.sub(pc.w)).div(max(pc.w, 1e-3));
      const accept = this.valid.greaterThan(0.5).and(pc.w.greaterThan(0)).and(inside).and(meta.r.greaterThan(0))
        .and(select(sky, meta.g.greaterThan(500), rel.lessThan(0.08))).toVar();
      // Variance clipping: pull history into the current neighbourhood's range.
      const hist = select(accept, clamp(this.histColor.sample(puv), m1.sub(sigma.mul(this.clip)), m1.add(sigma.mul(this.clip))), cur);
      const l = luma(cur.rgb).toVar();
      const now = vec2(l, l.mul(l));
      const moments = select(accept, meta.ba, now);
      const count = min(select(accept, meta.r, float(0)).add(1), this.maxCount).toVar();
      const a = float(1).div(count);
      if (which === 'color') return mix(hist, cur, a);
      return vec4(count, select(sky, float(1e4), depth), mix(moments, now, a));
    })();
    this.colorMat.contextNode = shared;
    this.colorMat.fragmentNode = graph('color');
    this.colorMat.needsUpdate = true;
    this.metaMat.contextNode = shared;
    this.metaMat.fragmentNode = graph('meta');
    this.metaMat.needsUpdate = true;
  }

  /** Forget everything (a camera cut, a setting change). */
  reset(): void { this.valid.value = 0; }

  setSize(width: number, height: number): void {
    if (width === this.width && height === this.height) return;
    this.width = width;
    this.height = height;
    for (const rt of [...this.colorRts, ...this.metaRts]) rt.setSize(width, height);
    this.texel.value.set(1 / width, 1 / height);
    this.valid.value = 0;
  }

  /** Blend the current signal into the history (the caller saves and restores the renderer's state). */
  resolve(renderer: THREE.Renderer): void {
    const prev = this.cur, next = 1 - this.cur;
    this.histColor.value = this.colorRts[prev].texture;
    this.histMeta.value = this.metaRts[prev].texture;
    renderer.setRenderTarget(this.colorRts[next]);
    quad.material = this.colorMat;
    quad.render(renderer);
    renderer.setRenderTarget(this.metaRts[next]);
    quad.material = this.metaMat;
    quad.render(renderer);
    this.cur = next;
    this.color.value = this.colorRts[next].texture;
    this.meta.value = this.metaRts[next].texture;
    this.valid.value = 1;
  }

  dispose(): void {
    for (const rt of [...this.colorRts, ...this.metaRts]) rt.dispose();
    this.colorMat.dispose();
    this.metaMat.dispose();
  }
}

/**
 * TSL (inside an Fn): a half-resolution history read at full resolution, from its 4 nearest texels, each weighted by
 * how close its stored depth (`meta.g`) is to this pixel's `viewDepth`, so the signal doesn't bleed across edges.
 * `size` is the history's size in texels (a vec2 uniform). Falls back to the closest-depth texel where all four
 * are rejected.
 */
export function upsampleByDepth(signal: N, meta: N, size: N, viewDepth: N): N {
  const depth = float(viewDepth).toVar();
  const f: N = screenUV.mul(size).sub(0.5).toVar();
  const i0: N = floor(f).toVar();
  const t = f.sub(i0).toVar();
  const hi = ivec2(size).sub(1);
  const acc = vec4(0).toVar(), best = vec4(0, 0, 0, 1).toVar();
  const wsum = float(0).toVar(), bestErr = float(1e9).toVar();
  for (let k = 0; k < 4; k++) {
    const ox = k & 1, oy = k >> 1;
    const c = (clamp as N)(ivec2(i0).add(ivec2(ox, oy)), ivec2(0), hi).toVar();
    const sv = signal.load(c).toVar();
    const err = abs(meta.load(c).g.sub(depth)).div(max(depth, 1e-3)).toVar();
    const w = (ox ? t.x : float(1).sub(t.x)).mul(oy ? t.y : float(1).sub(t.y)).mul(exp(err.mul(-30)));
    acc.addAssign(sv.mul(w));
    wsum.addAssign(w);
    best.assign(select(err.lessThan(bestErr), sv, best));
    bestErr.assign(min(err, bestErr));
  }
  return select(wsum.greaterThan(1e-4), acc.div(wsum), best);
}
