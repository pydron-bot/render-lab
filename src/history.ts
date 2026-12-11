/**
 * Temporal history: accumulate a noisy per-pixel signal over frames while the camera moves.
 *
 * Each frame `resolve()` takes the current (noisy) signal and blends it with last frame's result, looked up where
 * the same world point was on screen last frame (reprojected through the depth buffer and the previous
 * view-projection matrix). History is thrown away where it can't be trusted:
 *  - the point was off screen last frame, or something else was in front of it (stored depth disagrees: a
 *    disocclusion), which resets the sample count;
 *  - the history's value is far outside what the current neighbourhood allows (variance clipping), which catches
 *    lighting that changed.
 * It keeps, per pixel: the signal (RGBA), and "meta": sample count, linear depth and the luminance moments m1, m2
 * (mean and mean square over time, for a variance-guided blur later). Ping-pong targets with two outputs each.
 *
 * Used first by the volumetric light; meant for SSR, GTAO, clouds and GI next. Sources: Olejnik, Variable Rate Ray
 * Tracing in CoD (SIGGRAPH 2026); Benyoub, Unity hybrid DXR (2019); Narkowicz & Costa, MegaLights (2025).
 */
import * as THREE from 'three';
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';

const VS = 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }';

const RESOLVE_FS = /* glsl */ `
precision highp float;
uniform sampler2D tCurrent, tHistColor, tHistMeta, tDepth;
uniform mat4 uInvProj, uCamWorld, uPrevViewProj;
uniform vec2 uSize;
uniform float uMaxCount, uValid, uClip;
varying vec2 vUv;
layout(location = 0) out vec4 outColor;
layout(location = 1) out vec4 outMeta;

float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }

void main() {
  vec2 texel = 1.0 / uSize;
  vec4 cur = texture(tCurrent, vUv);
  // World position of this pixel (sky: a point far along the view ray).
  float d = texture(tDepth, vUv).r;
  bool sky = d >= 1.0;
  vec4 v = uInvProj * vec4(vUv * 2.0 - 1.0, (sky ? 0.9999 : d) * 2.0 - 1.0, 1.0);
  v /= v.w;
  float depth = -v.z;
  vec3 wp = (uCamWorld * vec4(v.xyz, 1.0)).xyz;

  // Variance of the current signal around this pixel: the range history is allowed to sit in.
  vec4 m1 = vec4(0.0), m2 = vec4(0.0);
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    vec4 s = texture(tCurrent, vUv + vec2(x, y) * texel);
    m1 += s; m2 += s * s;
  }
  m1 /= 9.0; m2 /= 9.0;
  vec4 sigma = sqrt(max(m2 - m1 * m1, 0.0));

  float count = 0.0;
  vec4 hist = cur;
  vec2 moments = vec2(luma(cur.rgb), luma(cur.rgb) * luma(cur.rgb));
  vec4 pc = uPrevViewProj * vec4(wp, 1.0);
  vec2 puv = pc.xy / pc.w * 0.5 + 0.5;
  if (uValid > 0.5 && pc.w > 0.0 && all(greaterThanEqual(puv, vec2(0.0))) && all(lessThanEqual(puv, vec2(1.0)))) {
    vec4 meta = texture(tHistMeta, puv);
    // Same surface as last frame? Its depth then (stored) should match where this point would have been (clip w).
    float rel = abs(meta.g - pc.w) / max(pc.w, 1e-3);
    if (meta.r > 0.0 && (sky ? meta.g > 500.0 : rel < 0.08)) {
      count = meta.r;
      hist = texture(tHistColor, puv);
      moments = meta.ba;
      // Variance clipping: pull history into the current neighbourhood's range.
      vec4 lo = m1 - uClip * sigma, hi = m1 + uClip * sigma;
      hist = clamp(hist, lo, hi);
    }
  }
  count = min(count + 1.0, uMaxCount);
  float a = 1.0 / count;
  outColor = mix(hist, cur, a);
  float l = luma(cur.rgb);
  moments = mix(moments, vec2(l, l * l), a);
  outMeta = vec4(count, sky ? 1e4 : depth, moments);
}`;

/** Debug view: sample count as a heat map (black: just reset, white: full history). */
const COUNT_FS = /* glsl */ `
uniform sampler2D tMeta; uniform float uMaxCount; varying vec2 vUv;
void main() {
  float c = texture2D(tMeta, vUv).r / uMaxCount;
  gl_FragColor = vec4(c < 0.5 ? vec3(c * 2.0, 0.0, 0.2) : vec3(1.0, (c - 0.5) * 2.0, (c - 0.5) * 2.0), 1.0);
}`;

export class TemporalHistory {
  /** Most frames blended into one pixel: higher is smoother, slower to follow changes. */
  maxCount = 16;
  /** Variance-clip width in standard deviations: lower rejects more (less ghosting, more noise). */
  clip = 1.5;
  private rts: [THREE.WebGLRenderTarget, THREE.WebGLRenderTarget];
  private cur = 0;
  private valid = false;
  private quad: FullScreenQuad;
  private mat: THREE.ShaderMaterial;
  private countMat: THREE.ShaderMaterial;

  constructor(width: number, height: number) {
    const make = () => {
      const rt = new THREE.WebGLRenderTarget(width, height, {
        count: 2, type: THREE.HalfFloatType, depthBuffer: false,
        minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter,
      });
      // Meta (count, depth) must not be blended between pixels when looked up.
      rt.textures[1].minFilter = rt.textures[1].magFilter = THREE.NearestFilter;
      return rt;
    };
    this.rts = [make(), make()];
    this.mat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      uniforms: {
        tCurrent: { value: null }, tHistColor: { value: null }, tHistMeta: { value: null }, tDepth: { value: null },
        uInvProj: { value: new THREE.Matrix4() }, uCamWorld: { value: new THREE.Matrix4() }, uPrevViewProj: { value: new THREE.Matrix4() },
        uSize: { value: new THREE.Vector2(width, height) }, uMaxCount: { value: 16 }, uValid: { value: 0 }, uClip: { value: 1.5 },
      },
      vertexShader: VS,
      fragmentShader: RESOLVE_FS,
      depthTest: false, depthWrite: false,
    });
    this.countMat = new THREE.ShaderMaterial({
      uniforms: { tMeta: { value: null }, uMaxCount: { value: 16 } },
      vertexShader: VS, fragmentShader: COUNT_FS, depthTest: false, depthWrite: false,
    });
    this.quad = new FullScreenQuad(this.mat);
  }

  /** The accumulated signal (valid after the first resolve). */
  get texture(): THREE.Texture { return this.rts[this.cur].textures[0]; }
  /** Per pixel: sample count, linear depth, luminance mean, luminance mean square. */
  get meta(): THREE.Texture { return this.rts[this.cur].textures[1]; }

  /** Forget everything (a camera cut, a setting change). */
  reset(): void { this.valid = false; }

  setSize(width: number, height: number): void {
    for (const rt of this.rts) rt.setSize(width, height);
    this.mat.uniforms.uSize.value.set(width, height);
    this.valid = false;
  }

  /**
   * Blend `current` (same size as the history) into it. `depth` is the scene's depth texture (any size);
   * `prevViewProj` is last frame's projection × view matrix.
   */
  resolve(renderer: THREE.WebGLRenderer, current: THREE.Texture, depth: THREE.Texture, camera: THREE.Camera, prevViewProj: THREE.Matrix4): void {
    const prev = this.rts[this.cur], next = this.rts[1 - this.cur];
    const u = this.mat.uniforms;
    u.tCurrent.value = current;
    u.tHistColor.value = prev.textures[0];
    u.tHistMeta.value = prev.textures[1];
    u.tDepth.value = depth;
    u.uInvProj.value.copy((camera as THREE.PerspectiveCamera).projectionMatrixInverse);
    u.uCamWorld.value.copy(camera.matrixWorld);
    u.uPrevViewProj.value.copy(prevViewProj);
    u.uMaxCount.value = this.maxCount;
    u.uClip.value = this.clip;
    u.uValid.value = this.valid ? 1 : 0;
    const before = renderer.getRenderTarget();
    renderer.setRenderTarget(next);
    this.quad.render(renderer);
    renderer.setRenderTarget(before);
    this.cur = 1 - this.cur;
    this.valid = true;
  }

  /** Draw the sample count as a heat map into the current render target (Show → history length). */
  drawCount(renderer: THREE.WebGLRenderer): void {
    this.countMat.uniforms.tMeta.value = this.meta;
    this.countMat.uniforms.uMaxCount.value = this.maxCount;
    this.quad.material = this.countMat;
    this.quad.render(renderer);
    this.quad.material = this.mat;
  }

  dispose(): void {
    for (const rt of this.rts) rt.dispose();
    this.mat.dispose();
    this.countMat.dispose();
    this.quad.dispose();
  }
}
