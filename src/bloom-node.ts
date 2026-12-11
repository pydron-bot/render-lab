/**
 * Energy-conserving bloom, as in Call of Duty: Advanced Warfare (Jorge
 * Jimenez, "Next Generation Post Processing in Call of Duty: Advanced
 * Warfare", SIGGRAPH 2014) and RDR2: no brightness threshold. The frame is
 * shrunk down a chain of half-size copies with a 13-tap filter, then grown
 * back up with a 3×3 tent filter, each level added onto the next bigger one.
 * The result is a wide, soft glow of EVERYTHING, mixed in at a few percent:
 * bright things bloom because they are bright, not because they pass a cut-off,
 * so there is no threshold to tune between day and night.
 *
 * The node version of bloom.ts (WebGL, v0.5.0), built like three's BloomNode: the passes are drawn in
 * updateBefore(), and the node's value is the frame lerped toward the bloom.
 */
import * as THREE from 'three/webgpu';
import { context, float, Fn, mix, select, texture, uniform, uv, vec2, vec3, vec4, clamp, dot } from 'three/tsl';

/** TSL node graphs here mix many node types; typed loosely, checked by building them (both backends). */
type N = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const quad = new THREE.QuadMesh(new THREE.NodeMaterial());
let state = undefined as unknown as THREE.RendererUtils.RendererState;

/** Finite and non-negative: one NaN would spread through all seven levels and black out the frame. */
const safe = (c: N): N => {
  const t = c.r.add(c.g).add(c.b);
  return select(t.greaterThanEqual(0).and(t.lessThan(1.0e30)), clamp(c, 0, 6.0e4), vec3(0));
};

export class EnergyBloomNode extends THREE.TempNode {
  static get type(): string { return 'EnergyBloomNode'; }
  readonly strength = uniform(0.06);
  private readonly levels: THREE.RenderTarget[] = [];
  private readonly src: THREE.RenderTarget;
  private readonly srcTex: N;
  private readonly downTex: N;
  private readonly upTex: N;
  private readonly texel = uniform(new THREE.Vector2());
  private readonly karis = uniform(0);
  private readonly copyMat = new THREE.NodeMaterial();
  private readonly downMat = new THREE.NodeMaterial();
  private readonly upMat = new THREE.NodeMaterial();
  private readonly size = new THREE.Vector2();

  /** RDR2 and CoD:AW use 6–7 levels: the smallest is a few dozen pixels across, so the glow reaches far. */
  constructor(private readonly input: N, readonly count = 7) {
    super('vec4');
    const rt = () => {
      const r = new THREE.RenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
      r.texture.minFilter = r.texture.magFilter = THREE.LinearFilter;
      r.texture.generateMipmaps = false;
      return r;
    };
    this.src = rt();
    for (let i = 0; i < count; i++) this.levels.push(rt());
    this.srcTex = texture(this.src.texture);
    this.downTex = texture(this.src.texture);
    this.upTex = texture(this.levels[0].texture);
    this.updateBeforeType = THREE.NodeUpdateType.FRAME;
  }

  private setSize(w: number, h: number): void {
    this.src.setSize(w, h);
    for (const l of this.levels) {
      w = Math.max(1, Math.round(w / 2));
      h = Math.max(1, Math.round(h / 2));
      l.setSize(w, h);
    }
  }

  updateBefore(frame: THREE.NodeFrame): undefined {
    const renderer = frame.renderer as THREE.Renderer;
    state = THREE.RendererUtils.resetRendererState(renderer, state);
    renderer.getDrawingBufferSize(this.size);
    this.setSize(this.size.x, this.size.y);
    // The frame as it is (the node's input is a chain of nodes, which can't be read at an offset).
    renderer.setRenderTarget(this.src);
    quad.material = this.copyMat;
    quad.render(renderer);
    // Down: frame → level 0 → … → level N-1. Texel offsets are in the SOURCE's texels.
    quad.material = this.downMat;
    let from = this.src;
    this.levels.forEach((rt, i) => {
      (this.downTex as unknown as THREE.TextureNode).value = from.texture;
      this.texel.value.set(1 / from.width, 1 / from.height);
      this.karis.value = i === 0 ? 1 : 0;
      renderer.setRenderTarget(rt);
      quad.render(renderer);
      from = rt;
    });
    // Up: tent-filter each level and add it onto the next bigger one, so level 0 ends up holding the sum of all.
    quad.material = this.upMat;
    renderer.autoClear = false;
    for (let i = this.levels.length - 1; i > 0; i--) {
      const l = this.levels[i];
      (this.upTex as unknown as THREE.TextureNode).value = l.texture;
      this.texel.value.set(1 / l.width, 1 / l.height);
      renderer.setRenderTarget(this.levels[i - 1]);
      quad.render(renderer);
    }
    THREE.RendererUtils.restoreRendererState(renderer, state);
    return undefined;
  }

  setup(builder: THREE.NodeBuilder): N {
    const shared = context((builder as N).getSharedContext());
    this.copyMat.contextNode = shared;
    this.copyMat.fragmentNode = this.input;
    this.copyMat.needsUpdate = true;

    /** 13 taps in 5 overlapping 4-tap boxes (CoD:AW). The first downsample weights each box by 1/(1+luma)
     *  (a "Karis average") so a single blazing pixel cannot flicker into a big flashing blob. */
    const down = Fn(() => {
      const s = (x: number, y: number) => safe(this.downTex.sample(uv().add(vec2(x, y).mul(this.texel))).rgb);
      const w = (c: N) => select(this.karis.greaterThan(0.5), float(1).div(dot(c, vec3(0.2126, 0.7152, 0.0722)).add(1)), float(1));
      const box = (a: N, b: N, c: N, d: N): [N, N] => {
        const wa = w(a), wb = w(b), wc = w(c), wd = w(d);
        return [a.mul(wa).add(b.mul(wb)).add(c.mul(wc)).add(d.mul(wd)), wa.add(wb).add(wc).add(wd)];
      };
      const A = s(-2, 2).toVar(), B = s(0, 2).toVar(), C = s(2, 2).toVar();
      const D = s(-1, 1).toVar(), E = s(1, 1).toVar();
      const F = s(-2, 0).toVar(), G = s(0, 0).toVar(), H = s(2, 0).toVar();
      const I = s(-1, -1).toVar(), J = s(1, -1).toVar();
      const K = s(-2, -2).toVar(), L = s(0, -2).toVar(), M = s(2, -2).toVar();
      const [c0, w0] = box(D, E, I, J); // centre box: half the weight
      const [c1, w1] = box(A, B, F, G), [c2, w2] = box(B, C, G, H), [c3, w3] = box(F, G, K, L), [c4, w4] = box(G, H, L, M);
      const sum = c0.mul(0.5).div(w0).add(c1.div(w1).add(c2.div(w2)).add(c3.div(w3)).add(c4.div(w4)).mul(0.125));
      return vec4(sum, 1);
    });
    this.downMat.contextNode = shared;
    this.downMat.fragmentNode = down();
    this.downMat.needsUpdate = true;

    /** 3×3 tent, added (by blending) onto the next bigger level. */
    const up = Fn(() => {
      const s = (x: number, y: number) => this.upTex.sample(uv().add(vec2(x, y).mul(this.texel))).rgb;
      const c = s(0, 0).mul(4)
        .add(s(-1, 0).add(s(1, 0)).add(s(0, -1)).add(s(0, 1)).mul(2))
        .add(s(-1, -1)).add(s(1, -1)).add(s(-1, 1)).add(s(1, 1));
      return vec4(c.div(16), 1);
    });
    Object.assign(this.upMat, {
      blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor,
      depthTest: false, depthWrite: false,
    });
    this.upMat.contextNode = shared;
    this.upMat.fragmentNode = up();
    this.upMat.needsUpdate = true;

    // Lerp the frame toward the bloom: energy is moved, not added. Never let a bad bloom texel replace the image.
    return Fn(() => {
      const c = this.srcTex.sample(uv());
      const b = texture(this.levels[0].texture).sample(uv()).rgb.div(this.count);
      const t = b.r.add(b.g).add(b.b);
      const bb = select(t.greaterThanEqual(0).and(t.lessThan(1.0e30)), b, c.rgb);
      return vec4(mix(c.rgb, bb, this.strength), c.a);
    })();
  }

  dispose(): void {
    this.src.dispose();
    for (const l of this.levels) l.dispose();
    this.copyMat.dispose();
    this.downMat.dispose();
    this.upMat.dispose();
    super.dispose();
  }
}
