/**
 * Energy-conserving bloom, as in Call of Duty: Advanced Warfare (Jorge
 * Jimenez, "Next Generation Post Processing in Call of Duty: Advanced
 * Warfare", SIGGRAPH 2014) and RDR2: no brightness threshold. The frame is
 * shrunk down a chain of half-size copies with a 13-tap filter, then grown
 * back up with a 3×3 tent filter, each level added onto the next bigger one.
 * The result is a wide, soft glow of EVERYTHING, mixed in at a few percent:
 * bright things bloom because they are bright, not because they pass a cut-off,
 * so there is no threshold to tune between day and night.
 */
import * as THREE from 'three';
import { FullScreenQuad, Pass } from 'three/examples/jsm/postprocessing/Pass.js';

const VS = 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }';

/** 13 taps in 5 overlapping 4-tap boxes (CoD:AW). The first downsample weights each box by 1/(1+luma)
 *  (a "Karis average") so a single blazing pixel cannot flicker into a big flashing blob. */
const DOWN_FS = /* glsl */ `
uniform sampler2D tSrc;
uniform vec2 uTexel;
uniform float uKaris;
varying vec2 vUv;
// Every sample is made finite and non-negative: one NaN would spread through all seven levels and the final mix
// would black out the whole frame. (Comparison rather than isnan(), which ANGLE may remove.)
vec3 s(vec2 o) {
  vec3 c = texture2D(tSrc, vUv + o * uTexel).rgb;
  float t = c.r + c.g + c.b;
  return (t >= 0.0 && t < 1.0e30) ? clamp(c, 0.0, 6.0e4) : vec3(0.0);
}
float w(vec3 c) { return uKaris > 0.5 ? 1.0 / (1.0 + dot(c, vec3(0.2126, 0.7152, 0.0722))) : 1.0; }
vec3 box(vec3 a, vec3 b, vec3 c, vec3 d, out float wt) {
  float wa = w(a), wb = w(b), wc = w(c), wd = w(d);
  wt = wa + wb + wc + wd;
  return a * wa + b * wb + c * wc + d * wd;
}
void main() {
  vec3 A = s(vec2(-2.0, 2.0)), B = s(vec2(0.0, 2.0)), C = s(vec2(2.0, 2.0));
  vec3 D = s(vec2(-1.0, 1.0)), E = s(vec2(1.0, 1.0));
  vec3 F = s(vec2(-2.0, 0.0)), G = s(vec2(0.0, 0.0)), H = s(vec2(2.0, 0.0));
  vec3 I = s(vec2(-1.0, -1.0)), J = s(vec2(1.0, -1.0));
  vec3 K = s(vec2(-2.0, -2.0)), L = s(vec2(0.0, -2.0)), M = s(vec2(2.0, -2.0));
  float w0, w1, w2, w3, w4;
  vec3 c0 = box(D, E, I, J, w0); // centre box: half the weight
  vec3 c1 = box(A, B, F, G, w1), c2 = box(B, C, G, H, w2), c3 = box(F, G, K, L, w3), c4 = box(G, H, L, M, w4);
  vec3 sum = c0 * 0.5 / w0 + (c1 / w1 + c2 / w2 + c3 / w3 + c4 / w4) * 0.125;
  gl_FragColor = vec4(sum, 1.0);
}`;

/** 3×3 tent, added (by blending) onto the next bigger level. */
const UP_FS = /* glsl */ `
uniform sampler2D tSrc;
uniform vec2 uTexel;
varying vec2 vUv;
vec3 s(vec2 o) { return texture2D(tSrc, vUv + o * uTexel).rgb; }
void main() {
  vec3 c = s(vec2(0.0)) * 4.0
    + (s(vec2(-1.0, 0.0)) + s(vec2(1.0, 0.0)) + s(vec2(0.0, -1.0)) + s(vec2(0.0, 1.0))) * 2.0
    + s(vec2(-1.0, -1.0)) + s(vec2(1.0, -1.0)) + s(vec2(-1.0, 1.0)) + s(vec2(1.0, 1.0));
  gl_FragColor = vec4(c / 16.0, 1.0);
}`;

/** Lerp the frame toward the bloom: energy is moved, not added. */
const MIX_FS = /* glsl */ `
uniform sampler2D tDiffuse, tBloom;
uniform float uStrength, uLevels;
varying vec2 vUv;
void main() {
  vec4 c = texture2D(tDiffuse, vUv);
  vec3 b = texture2D(tBloom, vUv).rgb / uLevels;
  float t = b.r + b.g + b.b;
  if (!(t >= 0.0 && t < 1.0e30)) b = c.rgb; // never let a bad bloom texel replace the image
  gl_FragColor = vec4(mix(c.rgb, b, uStrength), c.a);
}`;

export class EnergyBloomPass extends Pass {
  strength: number;
  private levels: THREE.WebGLRenderTarget[] = [];
  private quad = new FullScreenQuad();
  private down = new THREE.ShaderMaterial({
    uniforms: { tSrc: { value: null }, uTexel: { value: new THREE.Vector2() }, uKaris: { value: 0 } },
    vertexShader: VS, fragmentShader: DOWN_FS, depthTest: false, depthWrite: false,
  });
  private up = new THREE.ShaderMaterial({
    uniforms: { tSrc: { value: null }, uTexel: { value: new THREE.Vector2() } },
    vertexShader: VS, fragmentShader: UP_FS, depthTest: false, depthWrite: false,
    blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor,
  });
  private mix = new THREE.ShaderMaterial({
    uniforms: { tDiffuse: { value: null }, tBloom: { value: null }, uStrength: { value: 0.05 }, uLevels: { value: 1 } },
    vertexShader: VS, fragmentShader: MIX_FS, depthTest: false, depthWrite: false,
  });

  /** RDR2 and CoD:AW use 6–7 levels: the smallest is a few dozen pixels across, so the glow reaches far. */
  constructor(width: number, height: number, strength = 0.06, readonly count = 7) {
    super();
    this.strength = strength;
    this.setSize(width, height);
  }

  setSize(width: number, height: number): void {
    for (const l of this.levels) l.dispose();
    this.levels = [];
    let w = width, h = height;
    for (let i = 0; i < this.count; i++) {
      w = Math.max(1, Math.round(w / 2));
      h = Math.max(1, Math.round(h / 2));
      const rt = new THREE.WebGLRenderTarget(w, h, { type: THREE.HalfFloatType, depthBuffer: false });
      rt.texture.minFilter = rt.texture.magFilter = THREE.LinearFilter;
      rt.texture.generateMipmaps = false;
      this.levels.push(rt);
    }
  }

  render(renderer: THREE.WebGLRenderer, writeBuffer: THREE.WebGLRenderTarget, readBuffer: THREE.WebGLRenderTarget): void {
    const prevAuto = renderer.autoClear;
    renderer.autoClear = false;
    // Down: frame → level 0 → … → level N-1. Texel offsets are in the SOURCE's texels.
    this.quad.material = this.down;
    let src: THREE.Texture = readBuffer.texture;
    let sw = readBuffer.width, sh = readBuffer.height;
    this.levels.forEach((rt, i) => {
      this.down.uniforms.tSrc.value = src;
      this.down.uniforms.uTexel.value.set(1 / sw, 1 / sh);
      this.down.uniforms.uKaris.value = i === 0 ? 1 : 0;
      renderer.setRenderTarget(rt);
      this.quad.render(renderer);
      src = rt.texture;
      sw = rt.width;
      sh = rt.height;
    });
    // Up: tent-filter each level and add it onto the next bigger one, so level 0 ends up holding the sum of all.
    this.quad.material = this.up;
    for (let i = this.levels.length - 1; i > 0; i--) {
      const from = this.levels[i];
      this.up.uniforms.tSrc.value = from.texture;
      this.up.uniforms.uTexel.value.set(1 / from.width, 1 / from.height);
      renderer.setRenderTarget(this.levels[i - 1]);
      this.quad.render(renderer);
    }
    this.quad.material = this.mix;
    this.mix.uniforms.tDiffuse.value = readBuffer.texture;
    this.mix.uniforms.tBloom.value = this.levels[0].texture;
    this.mix.uniforms.uStrength.value = this.strength;
    this.mix.uniforms.uLevels.value = this.levels.length;
    renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer);
    this.quad.render(renderer);
    renderer.autoClear = prevAuto;
  }

  dispose(): void {
    for (const l of this.levels) l.dispose();
    this.down.dispose();
    this.up.dispose();
    this.mix.dispose();
    this.quad.dispose();
  }
}
