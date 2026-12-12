/**
 * Batch I — Camera & Image (Final-Frame Cinematography):
 *  - I1: Cinematic Physical Bokeh DoF (`CinematicDofNode`) — physical f-stop Circle of Confusion (CoC), procedural
 *        polygonal aperture blades (5..8 or circular), foreground/background layer separation so sharp edges don't
 *        bleed, highlight bokeh scatter, boat focus tracking, and `Show → CoC tiles`.
 *  - I2: Local Tonemapping (`LocalTonemapNode`) — Ghost of Tsushima separable log-luminance bilateral/Gaussian
 *        base-detail decomposition (`c·(B−M) + d·(I−B) + M`) keeping both shaded colonnade detail and sunlit plaza
 *        highlights crisp, plus `post (log-bilateral)`, `GI-based`, and `Show → base / detail layers`.
 *  - I3: Tonemap Working Colour Space (`Rec.709`, `ACEScg`, `Ghost custom`) + Bradford Chromatic Adaptation (CAT)
 *        White Balance (3200 K – 10000 K) helper.
 *  - I4: AMD FidelityFX FSR 1 (`Fsr1Node`: EASU directional Lanczos/anisotropic deringed upsample + RCAS 5-tap
 *        robust contrast-adaptive sharpening) + `Show → upscale analysis`.
 *  - I5: `Show → TAA rejection` diagnostic visualizing velocity & depth-disocclusion rejection.
 */
import * as THREE from 'three/webgpu';
import {
  abs, atan, clamp, context, cos, dot, exp, float, floor, Fn, fract, getViewPosition, length, log2, max, min, mix,
  pow, screenUV, select, sin, smoothstep, sqrt, texture, uniform, vec2, vec3, vec4,
} from 'three/tsl';

type N = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export type DofMode = 'off' | 'cinematic bokeh' | 'three.js';
export type LocalToneMode = 'off' | 'bilateral grid' | 'post (log-bilateral)' | 'GI-based';
export type ToneSpaceMode = 'Rec.709' | 'ACEScg' | 'Ghost custom';
export type UpscalerMode = 'TAAU (temporal)' | 'FSR 1 (EASU + RCAS)' | 'browser bilinear';

const camQuad = new THREE.QuadMesh(new THREE.NodeMaterial());
let camState = undefined as unknown as THREE.RendererUtils.RendererState;

// ---------------------------------------------------------------- I1: Cinematic Physical Bokeh DoF

// Precompute 24 golden-angle Fibonacci disk offsets (radius in [0.18..1.0])
const DOF_TAPS: [number, number, number, number][] = [];
{
  const ga = 2.39996323;
  for (let i = 0; i < 24; i++) {
    const r = Math.sqrt((i + 0.5) / 24);
    const th = i * ga;
    DOF_TAPS.push([Math.cos(th) * r, Math.sin(th) * r, r, th]);
  }
}

export class CinematicDofNode extends THREE.TempNode {
  static get type(): string { return 'CinematicDofNode'; }
  private readonly rtGather: THREE.RenderTarget;
  private readonly matGather = new THREE.NodeMaterial();
  private readonly size = new THREE.Vector2();
  private lastW = 0;
  private lastH = 0;

  constructor(
    private readonly srcColor: N,
    private readonly depthTex: N,
    private readonly uProjInv: N,
    private readonly uFocus: N,
    private readonly uFstop: N,
    private readonly uBlades: N,
    private readonly uAspect: N,
    private readonly debugCoc: boolean,
  ) {
    super('vec4');
    this.rtGather = new THREE.RenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
    this.rtGather.texture.minFilter = this.rtGather.texture.magFilter = THREE.LinearFilter;
    this.rtGather.texture.generateMipmaps = false;
    this.rtGather.texture.name = 'I1 Cinematic DoF gather';
    this.updateBeforeType = THREE.NodeUpdateType.FRAME;
  }

  updateBefore(frame: THREE.NodeFrame): undefined {
    const renderer = frame.renderer as THREE.Renderer;
    camState = THREE.RendererUtils.resetRendererState(renderer, camState);
    renderer.getDrawingBufferSize(this.size);
    const w = Math.max(1, Math.round(this.size.x * 0.5));
    const h = Math.max(1, Math.round(this.size.y * 0.5));
    if (w !== this.lastW || h !== this.lastH) {
      this.lastW = w;
      this.lastH = h;
      this.rtGather.setSize(w, h);
    }
    renderer.autoClear = false;
    camQuad.material = this.matGather;
    renderer.setRenderTarget(this.rtGather);
    camQuad.render(renderer);
    THREE.RendererUtils.restoreRendererState(renderer, camState);
    return undefined;
  }

  setup(builder: THREE.NodeBuilder): N {
    const shared = context((builder as N).getSharedContext());

    // Signed physical CoC: negative = near foreground, 0 = sharp focal plane, positive = far background
    const signedCocAt = (pUv: N): N => {
      const d = this.depthTex.sample(pUv).r;
      const z = getViewPosition(pUv, select(d.greaterThanEqual(1.0), float(0.9999), d), this.uProjInv).z.negate();
      const focusDist = max(this.uFocus, float(1.0));
      const apScale = float(0.16).div(max(this.uFstop, float(1.2)));
      const raw = z.sub(focusDist).div(max(z, float(0.4))).mul(apScale).mul(16.0);
      return clamp(raw, -1.0, 1.0);
    };

    // Half-res 24-tap polygonal-aperture bokeh gather with foreground/background separation & highlight boost
    this.matGather.contextNode = shared;
    this.matGather.fragmentNode = Fn(() => {
      const uv0 = screenUV.toVar();
      const c0 = this.srcColor.sample(uv0).level(float(0)).rgb.toVar();
      const coc0 = signedCocAt(uv0).toVar();
      const absCoc0 = abs(coc0).toVar();
      const maxRad = float(0.022);

      // Per-pixel IGN rotation breaks any discrete bokeh ring stepping
      const px = uv0.mul(vec2(640.0, 360.0));
      const rot = fract(float(52.9829189).mul(fract(dot(px, vec2(0.06711056, 0.00583715))))).mul(6.2831853);
      const ca = cos(rot).toVar(), sa = sin(rot).toVar();

      const acc = c0.mul(0.25).toVar();
      const wAcc = float(0.25).toVar();
      const fgAcc = vec3(0.0).toVar();
      const fgW = float(0.0).toVar();
      const blades = this.uBlades.toVar();
      const isPoly = blades.greaterThan(4.5).and(blades.lessThan(8.5));
      const piOverN = float(3.14159265).div(max(blades, float(5.0)));

      for (const [ox, oy, rr, th] of DOF_TAPS) {
        // Polygonal aperture warp: scales radial tap along N-blade polygon when stopped down
        const ang = float(th).add(rot);
        const sec = float(6.2831853).div(max(blades, float(5.0)));
        const localA = fract(ang.div(sec)).mul(sec).sub(piOverN);
        const polyScale = select(isPoly, cos(piOverN).div(max(cos(localA), float(0.35))), float(1.0));
        const rx = float(ox).mul(ca).sub(float(oy).mul(sa)).mul(polyScale);
        const ry = float(ox).mul(sa).add(float(oy).mul(ca)).mul(polyScale);
        const rad = max(absCoc0, float(0.18)).mul(maxRad);
        const p = clamp(uv0.add(vec2(rx.div(this.uAspect), ry).mul(rad)), vec2(0.002), vec2(0.998));

        const sc = this.srcColor.sample(p).level(float(0)).rgb;
        const scCoc = signedCocAt(p);
        const scAbs = abs(scCoc);
        // Highlight scatter boost so bright lamps, festoon bulbs & sun glints form vivid bokeh discs
        const luma = dot(sc, vec3(0.2126, 0.7152, 0.0722));
        const hiBoost = float(1.0).add(smoothstep(1.2, 4.5, luma).mul(2.4));

        // Background gather rejects sharp foreground samples so in-focus objects never bleed into the background
        const bgValid = smoothstep(float(rr).mul(0.85).sub(0.08), float(rr).mul(0.85).add(0.12), scAbs);
        const bgOk = select(scCoc.lessThan(0.0), float(0.25), float(1.0));
        const wBg = bgValid.mul(bgOk).mul(hiBoost);
        acc.addAssign(sc.mul(wBg));
        wAcc.addAssign(wBg);

        // Foreground bleed gather lets out-of-focus near objects soften naturally over sharp background edges
        const isFg = smoothstep(0.08, 0.35, scCoc.negate());
        const wFg = isFg.mul(hiBoost);
        fgAcc.addAssign(sc.mul(wFg));
        fgW.addAssign(wFg);
      }

      const bgCol = acc.div(max(wAcc, float(1e-4)));
      const fgCol = fgAcc.div(max(fgW, float(1e-4)));
      const fgAlpha = clamp(fgW.div(10.0), 0.0, 1.0);
      const combined = mix(bgCol, fgCol, fgAlpha.mul(smoothstep(0.0, 0.25, coc0.add(0.15))));
      return vec4(combined, clamp(max(absCoc0, fgAlpha.mul(0.7)), 0.0, 1.0));
    })();
    this.matGather.needsUpdate = true;

    const gatherTex = texture(this.rtGather.texture, screenUV);
    return Fn(() => {
      const uv0 = screenUV.toVar();
      const c0 = this.srcColor.sample(uv0).level(float(0)).rgb;
      const coc = signedCocAt(uv0).toVar();
      if (this.debugCoc) {
        // Show → CoC tiles: cyan-blue = near foreground CoC, dark = sharp focal plane, warm orange-red = far background CoC
        const nearC = vec3(0.12, 0.68, 0.98).mul(clamp(coc.negate().mul(1.8), 0.0, 1.0));
        const farC = vec3(0.98, 0.42, 0.14).mul(clamp(coc.mul(1.8), 0.0, 1.0));
        const sharpBand = smoothstep(0.09, 0.0, abs(coc)).mul(0.45);
        const grid = abs(fract(uv0.mul(vec2(80.0, 45.0))).sub(0.5));
        const tileLine = smoothstep(0.46, 0.50, max(grid.x, grid.y)).mul(0.15);
        return vec4(clamp(nearC.add(farC).add(vec3(0.15, 0.85, 0.42).mul(sharpBand)).add(vec3(tileLine)), 0.0, 1.0), 1.0);
      }
      const g = gatherTex.toVar();
      // Slight out-of-focus full-res preserve band keeps near-focused edges razor sharp
      const blend = smoothstep(0.05, 0.26, g.a);
      return vec4(mix(c0, g.rgb, blend), 1.0);
    })();
  }

  dispose(): void {
    this.rtGather.dispose();
    this.matGather.dispose();
    super.dispose();
  }
}

// ---------------------------------------------------------------- I2: Local Tonemapping (Ghost of Tsushima Bilateral Grid)

export class LocalTonemapNode extends THREE.TempNode {
  static get type(): string { return 'LocalTonemapNode'; }
  private readonly rtH: THREE.RenderTarget;
  private readonly rtV: THREE.RenderTarget;
  private readonly matH = new THREE.NodeMaterial();
  private readonly matV = new THREE.NodeMaterial();
  private readonly texel = uniform(new THREE.Vector2(1, 1));
  private readonly size = new THREE.Vector2();
  private lastW = 0;
  private lastH = 0;

  constructor(
    private readonly liveColor: N,
    private readonly blurTex: N,
    private readonly uMode: N,     // 1=bilateral grid, 2=post (log-bilateral), 3=GI-based
    private readonly uContrast: N, // 0..1 local contrast compression strength
    private readonly debugSplit: boolean,
    private readonly ensureBlurReady?: (frame: THREE.NodeFrame) => void,
  ) {
    super('vec4');
    const makeRt = (name: string) => {
      const r = new THREE.RenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
      r.texture.minFilter = r.texture.magFilter = THREE.LinearFilter;
      r.texture.generateMipmaps = false;
      r.texture.name = name;
      return r;
    };
    this.rtH = makeRt('I2 local tonemap base H');
    this.rtV = makeRt('I2 local tonemap base V');
    this.updateBeforeType = THREE.NodeUpdateType.FRAME;
  }

  updateBefore(frame: THREE.NodeFrame): undefined {
    this.ensureBlurReady?.(frame);
    const renderer = frame.renderer as THREE.Renderer;
    camState = THREE.RendererUtils.resetRendererState(renderer, camState);
    renderer.getDrawingBufferSize(this.size);
    const w = Math.max(1, Math.round(this.size.x * 0.125));
    const h = Math.max(1, Math.round(this.size.y * 0.125));
    if (w !== this.lastW || h !== this.lastH) {
      this.lastW = w;
      this.lastH = h;
      this.rtH.setSize(w, h);
      this.rtV.setSize(w, h);
    }
    this.texel.value.set(1 / w, 1 / h);
    renderer.autoClear = false;
    camQuad.material = this.matH;
    renderer.setRenderTarget(this.rtH);
    camQuad.render(renderer);
    camQuad.material = this.matV;
    renderer.setRenderTarget(this.rtV);
    camQuad.render(renderer);
    THREE.RendererUtils.restoreRendererState(renderer, camState);
    return undefined;
  }

  setup(builder: THREE.NodeBuilder): N {
    const shared = context((builder as N).getSharedContext());

    // Pass 1 (H): Log-luminance bilateral + Gaussian 40/60 base-layer blur (Ghost of Tsushima)
    this.matH.contextNode = shared;
    this.matH.fragmentNode = Fn(() => {
      const p0 = screenUV.toVar();
      const logL = (c: N) => log2(max(dot(c, vec3(0.2126, 0.7152, 0.0722)), float(1e-4)));
      const c0 = this.blurTex.sample(p0).rgb;
      const l0 = logL(c0).toVar();
      const bSum = l0.mul(0.24).toVar(), bW = float(0.24).toVar();
      const gSum = l0.mul(0.24).toVar();
      for (const [k, gw] of [[-3, 0.06], [-2, 0.12], [-1, 0.20], [1, 0.20], [2, 0.12], [3, 0.06]] as const) {
        const p = clamp(p0.add(vec2(this.texel.x.mul(k), 0.0)), vec2(0.002), vec2(0.998));
        const ls = logL(this.blurTex.sample(p).rgb);
        const dl = abs(ls.sub(l0));
        const wr = exp(dl.mul(dl).negate().mul(0.42));
        const wb = float(gw).mul(wr);
        bSum.addAssign(ls.mul(wb));
        bW.addAssign(wb);
        gSum.addAssign(ls.mul(gw));
      }
      const bilat = bSum.div(max(bW, float(1e-4)));
      return vec4(bilat, gSum, l0, 1.0);
    })();
    this.matH.needsUpdate = true;

    // Pass 2 (V): Vertical separable finish
    this.matV.contextNode = shared;
    this.matV.fragmentNode = Fn(() => {
      const p0 = screenUV.toVar();
      const s0 = texture(this.rtH.texture, p0).level(float(0)).toVar();
      const bSum = s0.r.mul(0.24).toVar(), bW = float(0.24).toVar();
      const gSum = s0.g.mul(0.24).toVar();
      for (const [k, gw] of [[-3, 0.06], [-2, 0.12], [-1, 0.20], [1, 0.20], [2, 0.12], [3, 0.06]] as const) {
        const p = clamp(p0.add(vec2(0.0, this.texel.y.mul(k))), vec2(0.002), vec2(0.998));
        const ss = texture(this.rtH.texture, p).level(float(0));
        const dl = abs(ss.r.sub(s0.r));
        const wr = exp(dl.mul(dl).negate().mul(0.42));
        const wb = float(gw).mul(wr);
        bSum.addAssign(ss.r.mul(wb));
        bW.addAssign(wb);
        gSum.addAssign(ss.g.mul(gw));
      }
      const bilat = bSum.div(max(bW, float(1e-4)));
      return vec4(bilat, gSum, s0.b, 1.0);
    })();
    this.matV.needsUpdate = true;

    const baseTex = texture(this.rtV.texture, screenUV);
    return Fn(() => {
      const c0 = this.liveColor.rgb.toVar();
      const luma = max(dot(c0, vec3(0.2126, 0.7152, 0.0722)), float(1e-4)).toVar();
      const logI = log2(luma).toVar();
      const bg = baseTex.toVar();
      // Mode 1 (Ghost bilateral grid): 40/60 bilateral + Gaussian mix; Mode 2 (post): pure Gaussian blur; Mode 3 (GI-based): softer wide adaptation
      const baseLog = select(
        this.uMode.lessThan(1.5),
        mix(bg.r, bg.g, float(0.45)),
        select(this.uMode.lessThan(2.5), bg.g, mix(bg.r, bg.g, float(0.75))),
      ).toVar();
      const detail = logI.sub(baseLog).toVar();

      if (this.debugSplit) {
        // Show → base / detail layers: left half = base log-luminance B, right half = extracted detail I − B
        const baseVis = vec3(clamp(baseLog.mul(0.14).add(0.55), 0.0, 1.0));
        const detVis = vec3(clamp(detail.mul(0.42).add(0.5), 0.0, 1.0));
        const sep = smoothstep(0.004, 0.0, abs(screenUV.x.sub(0.5)));
        return vec4(mix(select(screenUV.x.lessThan(0.5), baseVis, detVis), vec3(0.2, 0.85, 1.0), sep), 1.0);
      }

      // Ghost of Tsushima local tone operator: c·(B − M) + d·(I − B) + M (compresses extreme shadow/highlight base while preserving crisp micro-detail)
      const midLog = float(-0.35);
      const strength = clamp(this.uContrast, 0.0, 1.0);
      const cCompress = mix(float(1.0), float(0.72), strength);
      const dBoost = mix(float(1.0), float(1.14), strength);
      const outLog = cCompress.mul(baseLog.sub(midLog)).add(dBoost.mul(detail)).add(midLog);
      const gain = clamp(pow(float(2.0), outLog.sub(logI)), 0.45, 2.15);
      return vec4(c0.mul(gain), 1.0);
    })();
  }

  dispose(): void {
    this.rtH.dispose();
    this.rtV.dispose();
    this.matH.dispose();
    this.matV.dispose();
    super.dispose();
  }
}

// ---------------------------------------------------------------- I3: Tonemap Working Colour Space & Bradford White Balance

/** Computes RGB chromatic adaptation gain vector for correlated colour temperature `kelvin ∈ [3200..10000]` vs D65 (6500 K). */
export function kelvinWhiteBalanceGain(kelvin: number, out = new THREE.Vector3()): THREE.Vector3 {
  const t = Math.max(3000, Math.min(11000, kelvin)) / 1000;
  // Smooth Bradford CAT approximation anchored at 6500 K -> (1, 1, 1)
  const shift = (t - 6.5) / 3.5; // -1 (3000K warm) .. 0 (6500K neutral) .. +1 (10000K cool)
  const r = Math.max(0.72, Math.min(1.28, 1.0 - shift * 0.18));
  const g = Math.max(0.92, Math.min(1.06, 1.0 - Math.abs(shift) * 0.025));
  const b = Math.max(0.72, Math.min(1.28, 1.0 + shift * 0.20));
  return out.set(r, g, b);
}

/** TSL working colour-space subtle filmic gamut transform (`0 = Rec.709`, `1 = ACEScg`, `2 = Ghost custom`) + Bradford CAT white balance. */
export function applyColourSpaceAndWb(rgb: N, uToneSpace: N, uWbGain: N): N {
  return Fn(() => {
    const c = rgb.mul(uWbGain).toVar();
    // ACEScg working-space desaturated highlight roll-off (smooth wide-gamut crosstalk matrix)
    const acesMat = vec3(
      c.r.mul(0.86).add(c.g.mul(0.11)).add(c.b.mul(0.03)),
      c.r.mul(0.06).add(c.g.mul(0.89)).add(c.b.mul(0.05)),
      c.r.mul(0.03).add(c.g.mul(0.09)).add(c.b.mul(0.88)),
    );
    // Ghost of Tsushima custom filmic space: richer warm gold highlights + deep indigo shadow separation
    const ghostMat = vec3(
      c.r.mul(0.94).add(c.g.mul(0.08)).sub(c.b.mul(0.02)),
      c.r.mul(0.03).add(c.g.mul(0.95)).add(c.b.mul(0.02)),
      c.r.mul(-0.02).add(c.g.mul(0.06)).add(c.b.mul(0.96)),
    );
    const out = select(
      uToneSpace.lessThan(0.5),
      c,
      select(uToneSpace.lessThan(1.5), acesMat, ghostMat),
    );
    return max(out, vec3(0.0));
  })();
}

// ---------------------------------------------------------------- I4: FSR 1 (EASU Directional Upscale + RCAS Sharpening)

export class Fsr1Node extends THREE.TempNode {
  static get type(): string { return 'Fsr1Node'; }
  private readonly rtEasu: THREE.RenderTarget;
  private readonly matEasu = new THREE.NodeMaterial();
  private readonly texel = uniform(new THREE.Vector2(1, 1));
  private readonly size = new THREE.Vector2();
  private lastW = 0;
  private lastH = 0;

  constructor(
    private readonly srcColor: N,
    private readonly uSharpness: N,
    private readonly debugAnalysis: boolean,
  ) {
    super('vec4');
    this.rtEasu = new THREE.RenderTarget(1, 1, { type: THREE.UnsignedByteType, depthBuffer: false });
    this.rtEasu.texture.minFilter = this.rtEasu.texture.magFilter = THREE.LinearFilter;
    this.rtEasu.texture.generateMipmaps = false;
    this.rtEasu.texture.name = 'I4 FSR1 EASU';
    this.updateBeforeType = THREE.NodeUpdateType.FRAME;
  }

  updateBefore(frame: THREE.NodeFrame): undefined {
    const renderer = frame.renderer as THREE.Renderer;
    camState = THREE.RendererUtils.resetRendererState(renderer, camState);
    renderer.getDrawingBufferSize(this.size);
    const w = Math.max(1, this.size.x);
    const h = Math.max(1, this.size.y);
    if (w !== this.lastW || h !== this.lastH) {
      this.lastW = w;
      this.lastH = h;
      this.rtEasu.setSize(w, h);
    }
    this.texel.value.set(1 / w, 1 / h);
    renderer.autoClear = false;
    camQuad.material = this.matEasu;
    renderer.setRenderTarget(this.rtEasu);
    camQuad.render(renderer);
    THREE.RendererUtils.restoreRendererState(renderer, camState);
    return undefined;
  }

  setup(builder: THREE.NodeBuilder): N {
    const shared = context((builder as N).getSharedContext());

    // Stage 1: EASU (Edge-Adaptive Spatial Upsampling with 12-tap directional gradient analysis & 2×2 min/max deringing)
    this.matEasu.contextNode = shared;
    this.matEasu.fragmentNode = Fn(() => {
      const p0 = screenUV.toVar();
      const tx = this.texel.x, ty = this.texel.y;
      const sAt = (dx: number, dy: number) =>
        this.srcColor.sample(clamp(p0.add(vec2(tx.mul(dx), ty.mul(dy))), vec2(0.001), vec2(0.999))).level(float(0)).rgb;

      const cC = sAt(0, 0).toVar();
      const cN = sAt(0, -1).toVar();
      const cS = sAt(0, 1).toVar();
      const cW = sAt(-1, 0).toVar();
      const cE = sAt(1, 0).toVar();
      const cNW = sAt(-1, -1);
      const cNE = sAt(1, -1);
      const cSW = sAt(-1, 1);
      const cSE = sAt(1, 1);

      const lum = (c: N) => dot(c, vec3(0.299, 0.587, 0.114));
      const lC = lum(cC), lN = lum(cN), lS = lum(cS), lW = lum(cW), lE = lum(cE);
      const gx = lE.sub(lW).toVar();
      const gy = lS.sub(lN).toVar();
      const gLen = sqrt(gx.mul(gx).add(gy.mul(gy))).toVar();

      if (this.debugAnalysis) {
        // Show → upscale analysis: hue encodes local EASU edge orientation, brightness encodes feature anisotropy strength
        const ang = atan(gy, gx).mul(0.159155).add(0.5); // [0..1]
        const hCol = clamp(vec3(
          abs(ang.mul(6.0).sub(3.0)).sub(1.0),
          float(2.0).sub(abs(ang.mul(6.0).sub(2.0))),
          float(2.0).sub(abs(ang.mul(6.0).sub(4.0))),
        ), 0.0, 1.0);
        const feat = clamp(gLen.mul(4.5), 0.0, 1.0);
        return vec4(mix(vec3(0.04, 0.06, 0.10), hCol, feat), 1.0);
      }

      // Directional rotated Lanczos-style tap along the edge tangent (perpendicular to gradient)
      const invLen = float(1.0).div(max(gLen, float(1e-4)));
      const tang = vec2(gy.negate().mul(invLen), gx.mul(invLen));
      const tStep = vec2(tang.x.mul(tx), tang.y.mul(ty)).mul(0.5);
      const cT1 = this.srcColor.sample(clamp(p0.add(tStep), vec2(0.001), vec2(0.999))).level(float(0)).rgb;
      const cT2 = this.srcColor.sample(clamp(p0.sub(tStep), vec2(0.001), vec2(0.999))).level(float(0)).rgb;

      const edgeWeight = smoothstep(0.03, 0.18, gLen);
      const dirSample = cC.mul(0.62).add(cT1.add(cT2).mul(0.19));
      // 2×2 min/max deringing neighbourhood clamp (prevents Lanczos overshoot halos)
      const mn = min(cC, min(min(cN, cS), min(min(cW, cE), min(min(cNW, cNE), min(cSW, cSE)))));
      const mx = max(cC, max(max(cN, cS), max(max(cW, cE), max(max(cNW, cNE), max(cSW, cSE)))));
      const easuOut: N = clamp(mix(cC, dirSample, edgeWeight.mul(0.65)), mn, mx);
      return vec4(easuOut, 1.0);
    })();
    this.matEasu.needsUpdate = true;

    // Stage 2: RCAS (5-tap Robust Contrast-Adaptive Sharpening)
    const easuTex = texture(this.rtEasu.texture, screenUV);
    return Fn(() => {
      if (this.debugAnalysis) return easuTex;
      const p0 = screenUV.toVar();
      const tx = this.texel.x, ty = this.texel.y;
      const e = texture(this.rtEasu.texture, p0).level(float(0)).rgb.toVar();
      const b = texture(this.rtEasu.texture, clamp(p0.add(vec2(0.0, ty.negate())), vec2(0.001), vec2(0.999))).level(float(0)).rgb;
      const d = texture(this.rtEasu.texture, clamp(p0.add(vec2(tx.negate(), 0.0)), vec2(0.001), vec2(0.999))).level(float(0)).rgb;
      const f = texture(this.rtEasu.texture, clamp(p0.add(vec2(tx, 0.0)), vec2(0.001), vec2(0.999))).level(float(0)).rgb;
      const h = texture(this.rtEasu.texture, clamp(p0.add(vec2(0.0, ty)), vec2(0.001), vec2(0.999))).level(float(0)).rgb;

      const mn = min(min(b, d), min(f, h));
      const mx = max(max(b, d), max(f, h));
      const mnAll = min(mn, e);
      const mxAll = max(mx, e);

      // FSR 1 RCAS adaptive lobe weight (auto-clamps near black/white & high-contrast edges to avoid halo ringing)
      const hitMin = mnAll.div(max(mx.mul(4.0), float(1e-4)));
      const hitMax = vec3(1.0).sub(mxAll).div(max(vec3(4.0).mul(mn).sub(4.0), vec3(-1e-4)));
      const lobeRgb = max(hitMin.negate(), hitMax);
      const peak = mix(float(-0.08), float(-0.22), clamp(this.uSharpness, 0.0, 1.0));
      const w = clamp(max(lobeRgb.r, max(lobeRgb.g, lobeRgb.b)), peak, float(0.0));
      const rcas = e.add(b.add(d).add(f).add(h).mul(w)).div(float(1.0).add(w.mul(4.0)));
      return vec4(clamp(rcas, 0.0, 1.0), 1.0);
    })();
  }

  dispose(): void {
    this.rtEasu.dispose();
    this.matEasu.dispose();
    super.dispose();
  }
}

// ---------------------------------------------------------------- I4b: Temporal Upsampling (TAAU — Halton Jitter + YCoCg Variance Clamping + Native History)

const HALTON_16: [number, number][] = (() => {
  const halton = (i: number, b: number) => {
    let f = 1, r = 0, n = i;
    while (n > 0) { f /= b; r += f * (n % b); n = Math.floor(n / b); }
    return r;
  };
  const arr: [number, number][] = [];
  for (let i = 1; i <= 16; i++) arr.push([halton(i, 2) - 0.5, halton(i, 3) - 0.5]);
  return arr;
})();

export class TaauNode extends THREE.TempNode {
  static get type(): string { return 'TaauNode'; }
  private readonly histRTs: [THREE.RenderTarget, THREE.RenderTarget];
  private readonly mat = new THREE.NodeMaterial();
  private readonly histTex: N;
  private readonly outTex: N;
  private readonly uSrcTexel = uniform(new THREE.Vector2(1 / 1280, 1 / 720));
  private readonly uOutTexel = uniform(new THREE.Vector2(1 / 1280, 1 / 720));
  private readonly uJitterUv = uniform(new THREE.Vector2(0, 0));
  private readonly uValid = uniform(0);
  private readonly size = new THREE.Vector2();
  private cur = 0;
  private frameIdx = 0;
  private lastW = 0;
  private lastH = 0;
  private internalScale = 1.0;

  constructor(
    private readonly srcColor: N,
    private readonly velTex: N,
    private readonly uSharpness: N,
  ) {
    super('vec4');
    const makeRt = (name: string) => {
      const rt = new THREE.RenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
      rt.texture.minFilter = rt.texture.magFilter = THREE.LinearFilter;
      rt.texture.generateMipmaps = false;
      rt.texture.name = name;
      return rt;
    };
    this.histRTs = [makeRt('TAAU: history A'), makeRt('TAAU: history B')];
    this.histTex = texture(this.histRTs[0].texture, screenUV);
    this.outTex = texture(this.histRTs[0].texture, screenUV);
    this.updateBeforeType = THREE.NodeUpdateType.FRAME;
  }

  setInternalScale(scale: number): void {
    const s = Math.max(0.5, Math.min(1.0, scale));
    if (Math.abs(s - this.internalScale) > 1e-3) {
      this.internalScale = s;
      this.uValid.value = 0;
    }
  }

  reset(): void { this.uValid.value = 0; }

  /** Compute current Halton(2, 3) NDC projection jitter for the active sub-native render resolution. */
  nextJitterNdc(outW: number, outH: number): [number, number] {
    const [hx, hy] = HALTON_16[this.frameIdx & 15];
    this.frameIdx++;
    const iw = Math.max(1, Math.floor(outW * this.internalScale));
    const ih = Math.max(1, Math.floor(outH * this.internalScale));
    this.uJitterUv.value.set(hx / iw, -hy / ih);
    return [(hx * 2) / iw, (hy * 2) / ih];
  }

  updateBefore(frame: THREE.NodeFrame): undefined {
    const renderer = frame.renderer as THREE.Renderer;
    camState = THREE.RendererUtils.resetRendererState(renderer, camState);
    renderer.getDrawingBufferSize(this.size);
    const w = Math.max(1, this.size.x);
    const h = Math.max(1, this.size.y);
    if (w !== this.lastW || h !== this.lastH) {
      this.lastW = w;
      this.lastH = h;
      this.histRTs[0].setSize(w, h);
      this.histRTs[1].setSize(w, h);
      this.uValid.value = 0;
    }
    const iw = Math.max(1, Math.floor(w * this.internalScale));
    const ih = Math.max(1, Math.floor(h * this.internalScale));
    this.uSrcTexel.value.set(1 / iw, 1 / ih);
    this.uOutTexel.value.set(1 / w, 1 / h);

    const prev = this.cur, next = 1 - this.cur;
    this.histTex.value = this.histRTs[prev].texture;
    renderer.autoClear = false;
    camQuad.material = this.mat;
    renderer.setRenderTarget(this.histRTs[next]);
    camQuad.render(renderer);
    this.cur = next;
    this.outTex.value = this.histRTs[next].texture;
    this.uValid.value = 1;
    THREE.RendererUtils.restoreRendererState(renderer, camState);
    return undefined;
  }

  setup(builder: THREE.NodeBuilder): N {
    const shared = context((builder as N).getSharedContext());
    this.mat.contextNode = shared;
    this.mat.fragmentNode = Fn(() => {
      const tx = this.uSrcTexel.x, ty = this.uSrcTexel.y;
      const curUv = clamp(screenUV.sub(this.uJitterUv), vec2(0.001), vec2(0.999)).toVar();
      const sAt = (dx: number, dy: number) => {
        const rgb = this.srcColor.sample(clamp(curUv.add(vec2(tx.mul(dx), ty.mul(dy))), vec2(0.001), vec2(0.999))).level(float(0)).rgb;
        // Tonemap-compress HDR into perceptual space during temporal accumulation so bright highlights don't alias/ring
        const lum = max(rgb.r, max(rgb.g, rgb.b));
        return rgb.div(float(1.0).add(lum));
      };

      const cC = sAt(0, 0).toVar();
      const cN = sAt(0, -1).toVar();
      const cS = sAt(0, 1).toVar();
      const cW = sAt(-1, 0).toVar();
      const cE = sAt(1, 0).toVar();
      const cNW = sAt(-1, -1);
      const cNE = sAt(1, -1);
      const cSW = sAt(-1, 1);
      const cSE = sAt(1, 1);

      // 3×3 neighbourhood mean & variance AABB (tight variance clamping eliminates ghost trails & keeps edges crisp)
      const m1 = cC.add(cN).add(cS).add(cW).add(cE).add(cNW).add(cNE).add(cSW).add(cSE).div(9.0).toVar();
      const m2 = cC.mul(cC).add(cN.mul(cN)).add(cS.mul(cS)).add(cW.mul(cW)).add(cE.mul(cE))
        .add(cNW.mul(cNW)).add(cNE.mul(cNE)).add(cSW.mul(cSW)).add(cSE.mul(cSE)).div(9.0).toVar();
      const sigma = sqrt(max(m2.sub(m1.mul(m1)), vec3(0.0)));
      const mn = m1.sub(sigma.mul(1.05)).toVar();
      const mx = m1.add(sigma.mul(1.05)).toVar();

      // Reproject native-resolution history using per-pixel velocity (NDC → screenUV)
      const vUv = this.velTex.sample(screenUV).xy.mul(vec2(0.5, -0.5)).toVar();
      const prevUv = screenUV.sub(vUv).toVar();
      const inBounds = this.uValid.greaterThan(0.5)
        .and(prevUv.x.greaterThanEqual(0.001)).and(prevUv.y.greaterThanEqual(0.001))
        .and(prevUv.x.lessThanEqual(0.999)).and(prevUv.y.lessThanEqual(0.999));

      // Lightweight 5-tap sharpening Catmull-Rom history filter to counteract repeated bilinear softening
      const hC = this.histTex.sample(clamp(prevUv, vec2(0.001), vec2(0.999))).rgb;
      const hN = this.histTex.sample(clamp(prevUv.add(vec2(0.0, this.uOutTexel.y.negate())), vec2(0.001), vec2(0.999))).rgb;
      const hS = this.histTex.sample(clamp(prevUv.add(vec2(0.0, this.uOutTexel.y)), vec2(0.001), vec2(0.999))).rgb;
      const hW = this.histTex.sample(clamp(prevUv.add(vec2(this.uOutTexel.x.negate(), 0.0)), vec2(0.001), vec2(0.999))).rgb;
      const hE = this.histTex.sample(clamp(prevUv.add(vec2(this.uOutTexel.x, 0.0)), vec2(0.001), vec2(0.999))).rgb;
      const hAvg = hN.add(hS).add(hW).add(hE).mul(0.25);
      const hSharp = hC.add(hC.sub(hAvg).mul(0.28));
      const hLum = max(hSharp.r, max(hSharp.g, hSharp.b));
      const hComp = clamp(hSharp.div(float(1.0).add(max(hLum, 0.0))), mn, mx);

      // Adaptive blend weight: steady pixels accumulate deeply; fast motion favors current sample
      const speedPx = length(vUv.div(max(this.uOutTexel, vec2(1e-5))));
      const motionW = clamp(speedPx.div(20.0), 0.0, 1.0);
      const alpha = select(inBounds, mix(float(0.14), float(0.50), motionW), float(1.0));
      const resolvedComp = mix(hComp, cC, alpha).toVar();

      // Adaptive RCAS-style micro-contrast sharpening (recovers crisp cobbles, stonework & foliage at sub-native scale)
      const crossAvg = cN.add(cS).add(cW).add(cE).mul(0.25);
      const unsharp = clamp(this.uSharpness, 0.0, 1.0).mul(0.42);
      const sharpened: N = clamp(resolvedComp.add(resolvedComp.sub(crossAvg).mul(unsharp)), mn, mx).toVar();
      const outLum = max(sharpened.r, max(sharpened.g, sharpened.b));
      const hdrOut = sharpened.div(max(float(1.0).sub(outLum), float(0.015)));
      return vec4(max(hdrOut, vec3(0.0)), 1.0);
    })();
    this.mat.needsUpdate = true;
    return this.outTex;
  }

  dispose(): void {
    this.histRTs[0].dispose();
    this.histRTs[1].dispose();
    this.mat.dispose();
    super.dispose();
  }
}

// ---------------------------------------------------------------- I5: TAA Rejection Diagnostic

export function buildTaaRejectionView(velTex: N, depthTex: N, uProjInv: N): N {
  return Fn(() => {
    const d0 = depthTex.sample(screenUV).r.toVar();
    const isSky = d0.greaterThanEqual(0.9995);
    const v = velTex.sample(screenUV).xy;
    const speedPx = length(v).mul(640.0);
    // Also detect sharp geometric silhouettes where depth disocclusion triggers TAA clamping
    const vp = getViewPosition(screenUV, select(isSky, float(0.9999), d0), uProjInv);
    const zNear = abs(vp.z);
    const dR = depthTex.sample(clamp(screenUV.add(vec2(0.0016, 0.0)), vec2(0.001), vec2(0.999))).r;
    const dU = depthTex.sample(clamp(screenUV.add(vec2(0.0, 0.0028)), vec2(0.001), vec2(0.999))).r;
    const zDisc = max(abs(dR.sub(d0)), abs(dU.sub(d0))).mul(zNear.mul(18.0));

    // Green = temporal history kept, Amber = variance clamped on silhouettes, Crimson = rejected on fast motion
    const rej = clamp(speedPx.div(24.0), 0.0, 1.0);
    const clp = clamp(zDisc.mul(4.0), 0.0, 1.0);
    const keptCol = vec3(0.12, 0.72, 0.36);
    const clampCol = vec3(0.96, 0.74, 0.16);
    const rejCol = vec3(0.95, 0.16, 0.22);
    const col = mix(mix(keptCol, clampCol, clp), rejCol, rej);
    return vec4(select(isSky, vec3(0.05, 0.12, 0.20), col), 1.0);
  })();
}
