/**
 * The WebGL post chain of v0.5.0, kept unused as the reference for stages 3 and 4 of the WebGPU port
 * (docs/WEBGPU.md); deleted in stage 5. The live chain is post.ts.
 *
 * Post-processing: built as a chain from the settings and rebuilt when one
 * that changes the chain flips. Own passes: height fog with sun glow, god
 * rays, camera motion blur, colour grade + lens, and the depth view; they
 * read a depth pre-pass. The rest are three.js's.
 */
import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { GTAOPass } from 'three/examples/jsm/postprocessing/GTAOPass.js';
import { SSRPass } from 'three/examples/jsm/postprocessing/SSRPass.js';
import { BokehPass } from 'three/examples/jsm/postprocessing/BokehPass.js';
import { SMAAPass } from 'three/examples/jsm/postprocessing/SMAAPass.js';
import { FXAAPass } from 'three/examples/jsm/postprocessing/FXAAPass.js';
import { TAARenderPass } from 'three/examples/jsm/postprocessing/TAARenderPass.js';
import type { Settings } from './features';
import { NO_DEPTH } from './world';
import { EnergyBloomPass } from './bloom';
import { TemporalHistory } from './history';
import { BLUE_NOISE_GLSL, blueNoiseTexture, blueUniforms } from './bluenoise';
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';

blueNoiseTexture();

/** Keep a pass's depth/normal re-renders off the NO_DEPTH layer: those use one override material that ignores
 *  alphaTest, so impostor cards would count as solid rectangles (GTAO then shades the sky behind them). */
function skipNoDepth(pass: object, camera: THREE.Camera): void {
  const p = pass as { _renderOverride: (...a: unknown[]) => void };
  const orig = p._renderOverride.bind(pass);
  p._renderOverride = (...a: unknown[]) => {
    camera.layers.disable(NO_DEPTH);
    try { orig(...a); } finally { camera.layers.enable(NO_DEPTH); }
  };
}

const FULLSCREEN_VS = 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }';

/** World position from depth, shared by the depth-reading passes. */
const RECON = /* glsl */ `
uniform sampler2D tDepth;
uniform mat4 uInvProj;
uniform mat4 uCamWorld;
vec3 viewPosAt(vec2 uv, float d) {
  vec4 ndc = vec4(uv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0);
  vec4 v = uInvProj * ndc;
  return v.xyz / v.w;
}
vec3 worldPosAt(vec2 uv, float d) { return (uCamWorld * vec4(viewPosAt(uv, d), 1.0)).xyz; }
`;

/**
 * Volumetric light: march the first 60 m of air, each step asking "is the sun visible from here?" (a shadow map
 * for the air). Lit air scatters sunlight toward the eye (Henyey-Greenstein phase: mostly forward, so shafts glow
 * when you face the sun). The start of each ray is offset by blue noise, which trades banding for fine noise that
 * accumulation removes. Returns the scattered light (rgb) and the air's transmittance (a).
 */
const VOL_MARCH = /* glsl */ `
uniform sampler2D tVol;
uniform mat4 uVolMat;
uniform float uVolStrength;
${BLUE_NOISE_GLSL}
float sunVis(vec3 p) {
  vec4 s = uVolMat * vec4(p, 1.0);
  vec3 n = s.xyz / s.w * 0.5 + 0.5;
  if (n.x < 0.0 || n.y < 0.0 || n.x > 1.0 || n.y > 1.0 || n.z > 1.0) return 1.0;
  return n.z <= texture2D(tVol, n.xy).r + 0.0015 ? 1.0 : 0.0;
}
vec4 marchLight(vec3 dir, float march, float jitter, int steps) {
  float stepL = march / float(steps);
  float mu0 = dot(dir, uSunDir);
  const float g = 0.55;
  float phase = (1.0 - g * g) / pow(1.0 + g * g - 2.0 * g * mu0, 1.5) * 0.25 + 0.15;
  float scat = 0.0, trans = 1.0;
  for (int i = 0; i < 64; i++) {
    if (i >= steps) break;
    vec3 p = uCamPos + dir * ((float(i) + jitter) * stepL);
    // Ground haze: thick in the first few metres (where the shadows are), thin above.
    float dens = uDensity * 14.0 * exp(-0.22 * max(p.y, 0.0));
    scat += trans * dens * stepL * sunVis(p);
    trans *= exp(-dens * stepL);
  }
  return vec4(uSunCol * phase * scat * uVolStrength * 1.6, trans);
}`;

function fogShader(volumetric: boolean, history: boolean) {
  return {
    defines: { ...(volumetric ? { VOLUMETRIC: 1 } : {}), ...(volumetric && history ? { VOL_HISTORY: 1 } : {}) },
    uniforms: {
      tVol: { value: null as THREE.Texture | null }, uVolMat: { value: new THREE.Matrix4() }, uVolStrength: { value: 1 }, uBaseFog: { value: 1 },
      tDiffuse: { value: null }, tDepth: { value: null }, uInvProj: { value: new THREE.Matrix4() }, uCamWorld: { value: new THREE.Matrix4() },
      uCamPos: { value: new THREE.Vector3() }, uSunDir: { value: new THREE.Vector3() }, uFogCol: { value: new THREE.Color() }, uSunCol: { value: new THREE.Color() },
      uDensity: { value: 0.012 }, uFalloff: { value: 0.09 },
      tVolLight: { value: null as THREE.Texture | null }, tVolMeta: { value: null as THREE.Texture | null },
      uVolSize: { value: new THREE.Vector2(1, 1) }, uHistView: { value: 0 }, uHistMax: { value: 16 },
      ...blueUniforms,
    },
    vertexShader: FULLSCREEN_VS,
    fragmentShader: /* glsl */ `
      uniform sampler2D tDiffuse;
      ${RECON}
      uniform vec3 uCamPos, uSunDir, uFogCol, uSunCol;
      uniform float uDensity, uFalloff, uBaseFog;
      varying vec2 vUv;
      #ifdef VOLUMETRIC
      ${VOL_MARCH}
      #endif
      #ifdef VOL_HISTORY
      uniform sampler2D tVolLight, tVolMeta;
      uniform vec2 uVolSize;
      uniform float uHistView, uHistMax;
      // The light was marched at half resolution: upsample it from the 4 nearest texels, each weighted by how close
      // its depth is to this pixel's, so shafts don't bleed across the edges of pillars and trees.
      vec4 volUpsample(float depth) {
        vec2 f = vUv * uVolSize - 0.5;
        vec2 i0 = floor(f), t = f - i0;
        ivec2 hi = ivec2(uVolSize) - 1;
        vec4 acc = vec4(0.0), best = vec4(0.0, 0.0, 0.0, 1.0);
        float wsum = 0.0, bestErr = 1e9;
        for (int k = 0; k < 4; k++) {
          ivec2 o = ivec2(k & 1, k >> 1);
          ivec2 c = clamp(ivec2(i0) + o, ivec2(0), hi);
          vec4 sv = texelFetch(tVolLight, c, 0);
          float err = abs(texelFetch(tVolMeta, c, 0).g - depth) / max(depth, 1e-3);
          float w = (o.x == 1 ? t.x : 1.0 - t.x) * (o.y == 1 ? t.y : 1.0 - t.y) * exp(-err * 30.0);
          acc += sv * w; wsum += w;
          if (err < bestErr) { bestErr = err; best = sv; }
        }
        return wsum > 1e-4 ? acc / wsum : best;
      }
      #endif
      void main() {
        vec4 c = texture2D(tDiffuse, vUv);
        float d = texture2D(tDepth, vUv).r;
        #ifdef VOLUMETRIC
        bool sky = d >= 1.0;
        if (sky) d = 0.9999;
        #else
        if (d >= 1.0) { gl_FragColor = c; return; }
        #endif
        vec3 wp = worldPosAt(vUv, d);
        vec3 ray = wp - uCamPos;
        float dist = length(ray);
        vec3 dir = ray / dist;
        #ifdef VOLUMETRIC
        #ifdef VOL_HISTORY
        if (uHistView > 0.5) {
          // Show → history length: black where history was just thrown away, white where it is full.
          float h = texture2D(tVolMeta, vUv).r / uHistMax;
          gl_FragColor = vec4(h < 0.5 ? vec3(h * 2.0, 0.0, 0.25 * (1.0 - h)) : vec3(1.0, (h - 0.5) * 2.0, (h - 0.5) * 2.0), 1.0);
          return;
        }
        vec4 L = volUpsample(sky ? 1e4 : -viewPosAt(vUv, d).z);
        #else
        vec4 L = marchLight(dir, min(sky ? 60.0 : dist, 60.0), blueNoise(gl_FragCoord.xy), 40);
        #endif
        vec3 shafts = L.rgb;
        // The haze also dims what is behind it (extinction), which is what makes lit beams stand out.
        c.rgb *= mix(1.0, L.a, uVolStrength);
        if (sky) { gl_FragColor = vec4(c.rgb + shafts, c.a); return; }
        #endif
        if (uBaseFog < 0.5) {
          #ifdef VOLUMETRIC
          gl_FragColor = vec4(c.rgb + shafts, c.a);
          #else
          gl_FragColor = c;
          #endif
          return;
        }
        // Exponential height fog, integrated along the ray: density * e^(-falloff * height).
        float k = uFalloff * dir.y;
        float base = uDensity * exp(-uFalloff * max(uCamPos.y, 0.0));
        float amount = abs(k) > 1e-4 ? base * (1.0 - exp(-k * dist)) / k : base * dist;
        float f = 1.0 - exp(-amount);
        // In-scattering: the fog glows toward the sun.
        float mu = max(dot(dir, uSunDir), 0.0);
        #ifdef VOLUMETRIC
        // The sun's share of the fog now comes from the shafts (with shadows), so the flat glow is dropped.
        gl_FragColor = vec4(mix(c.rgb, uFogCol, f) + shafts, c.a);
        #else
        vec3 fc = uFogCol + uSunCol * (pow(mu, 8.0) * 0.25 + pow(mu, 48.0) * 0.9);
        gl_FragColor = vec4(mix(c.rgb, fc, f), c.a);
        #endif
      }`,
  };
}

/**
 * Volumetric light at half resolution, accumulated over frames by a {@link TemporalHistory}: a quarter of the
 * pixels march each frame, and history averages the blue-noise jitter away even while the camera moves. The fog
 * pass then upsamples the result by depth.
 */
export interface VolLight {
  history: TemporalHistory;
  /** Steps per ray in the half-resolution march. */
  steps: { value: number };
  render(renderer: THREE.WebGLRenderer, camera: THREE.Camera, prevViewProj: THREE.Matrix4): void;
  dispose(): void;
}
function makeVolLight(fog: ShaderPass, w: number, h: number): VolLight {
  const hw = Math.max(1, Math.ceil(w / 2)), hh = Math.max(1, Math.ceil(h / 2));
  const rt = new THREE.WebGLRenderTarget(hw, hh, { type: THREE.HalfFloatType, depthBuffer: false });
  const history = new TemporalHistory(hw, hh);
  const fu = fog.uniforms;
  const shared = ['tDepth', 'uInvProj', 'uCamWorld', 'uCamPos', 'uSunDir', 'uSunCol', 'uDensity', 'tVol', 'uVolMat', 'uVolStrength', 'tBlue', 'uBlueFrame'];
  const mat = new THREE.ShaderMaterial({
    uniforms: { ...Object.fromEntries(shared.map((k) => [k, fu[k]])), uSteps: { value: 16 } },
    vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
    fragmentShader: /* glsl */ `
      ${RECON}
      uniform vec3 uCamPos, uSunDir, uSunCol;
      uniform float uDensity, uSteps;
      varying vec2 vUv;
      ${VOL_MARCH}
      void main() {
        float d = texture2D(tDepth, vUv).r;
        bool sky = d >= 1.0;
        vec3 wp = worldPosAt(vUv, sky ? 0.9999 : d);
        vec3 ray = wp - uCamPos;
        float dist = length(ray);
        gl_FragColor = marchLight(ray / dist, min(sky ? 60.0 : dist, 60.0), blueNoise(gl_FragCoord.xy), int(uSteps));
      }`,
    depthTest: false, depthWrite: false,
  });
  const quad = new FullScreenQuad(mat);
  fu.uVolSize.value.set(hw, hh);
  return {
    history,
    steps: mat.uniforms.uSteps,
    render(renderer, camera, prevViewProj) {
      const before = renderer.getRenderTarget();
      renderer.setRenderTarget(rt);
      quad.render(renderer);
      renderer.setRenderTarget(before);
      history.resolve(renderer, rt.texture, fu.tDepth.value as THREE.Texture, camera, prevViewProj);
      fu.tVolLight.value = history.texture;
      fu.tVolMeta.value = history.meta;
      fu.uHistMax.value = history.maxCount;
    },
    dispose() { rt.dispose(); history.dispose(); mat.dispose(); quad.dispose(); },
  };
}

function godrayShader() {
  return {
    uniforms: {
      tDiffuse: { value: null }, tDepth: { value: null }, uSunUv: { value: new THREE.Vector2() }, uSunCol: { value: new THREE.Color() },
      uStrength: { value: 0 }, uAspect: { value: 1 },
    },
    vertexShader: FULLSCREEN_VS,
    fragmentShader: /* glsl */ `
      uniform sampler2D tDiffuse, tDepth;
      uniform vec2 uSunUv;
      uniform vec3 uSunCol;
      uniform float uStrength, uAspect;
      varying vec2 vUv;
      void main() {
        vec4 c = texture2D(tDiffuse, vUv);
        if (uStrength <= 0.0) { gl_FragColor = c; return; }
        // March from this pixel toward the sun on screen; open sky (depth 1) along the way lets light through.
        const int N = 40;
        vec2 delta = (uSunUv - vUv) / float(N);
        vec2 uv = vUv;
        float jitter = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453);
        uv += delta * jitter;
        float acc = 0.0, w = 1.0;
        for (int i = 0; i < N; i++) {
          uv += delta;
          vec2 off = (uv - uSunUv) * vec2(uAspect, 1.0);
          float disc = exp(-dot(off, off) * 28.0);
          acc += step(0.99999, texture2D(tDepth, clamp(uv, 0.0, 1.0)).r) * disc * w;
          w *= 0.975;
        }
        acc /= float(N);
        gl_FragColor = vec4(c.rgb + uSunCol * acc * uStrength, c.a);
      }`,
  };
}

function motionBlurShader() {
  return {
    uniforms: {
      tDiffuse: { value: null }, tDepth: { value: null }, uInvProj: { value: new THREE.Matrix4() }, uCamWorld: { value: new THREE.Matrix4() },
      uPrevViewProj: { value: new THREE.Matrix4() }, uScale: { value: 1 },
    },
    vertexShader: FULLSCREEN_VS,
    fragmentShader: /* glsl */ `
      uniform sampler2D tDiffuse;
      ${RECON}
      uniform mat4 uPrevViewProj;
      uniform float uScale;
      varying vec2 vUv;
      void main() {
        float d = min(texture2D(tDepth, vUv).r, 0.99995);
        vec3 wp = worldPosAt(vUv, d);
        vec4 prev = uPrevViewProj * vec4(wp, 1.0);
        vec2 prevUv = prev.xy / prev.w * 0.5 + 0.5;
        vec2 vel = (vUv - prevUv) * uScale;
        float len = length(vel);
        if (len > 0.08) vel *= 0.08 / len;
        vec3 sum = vec3(0.0);
        const int N = 10;
        for (int i = 0; i < N; i++) sum += texture2D(tDiffuse, vUv - vel * (float(i) / float(N - 1) - 0.5)).rgb;
        gl_FragColor = vec4(sum / float(N), 1.0);
      }`,
  };
}

/** Grade (lift/gamma/gain, saturation, contrast) and lens touches, in display space after tone mapping. */
function gradeShader() {
  return {
    uniforms: {
      tDiffuse: { value: null }, uLift: { value: new THREE.Vector3() }, uGamma: { value: new THREE.Vector3(1, 1, 1) }, uGain: { value: new THREE.Vector3(1, 1, 1) },
      uSat: { value: 1 }, uContrast: { value: 1 }, uLens: { value: 0 }, uTime: { value: 0 }, uAspect: { value: 1 },
    },
    vertexShader: FULLSCREEN_VS,
    fragmentShader: /* glsl */ `
      uniform sampler2D tDiffuse;
      uniform vec3 uLift, uGamma, uGain;
      uniform float uSat, uContrast, uLens, uTime, uAspect;
      varying vec2 vUv;
      void main() {
        vec2 cc = vUv - 0.5;
        vec3 c;
        if (uLens > 0.5) {
          // Chromatic aberration: red and blue pulled apart toward the edges.
          vec2 off = cc * dot(cc, cc) * 0.018;
          c = vec3(texture2D(tDiffuse, vUv - off).r, texture2D(tDiffuse, vUv).g, texture2D(tDiffuse, vUv + off).b);
        } else c = texture2D(tDiffuse, vUv).rgb;
        c = c * uGain + uLift * (1.0 - c);
        c = pow(max(c, 0.0), 1.0 / uGamma);
        float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
        c = mix(vec3(l), c, uSat);
        c = (c - 0.5) * uContrast + 0.5;
        if (uLens > 0.5) {
          float v = smoothstep(0.85, 0.25, length(cc * vec2(uAspect, 1.0)) * 0.9);
          c *= mix(0.55, 1.0, v);
          float g = fract(sin(dot(vUv * 1000.0 + uTime * 61.0, vec2(12.9898, 78.233))) * 43758.5453);
          c += (g - 0.5) * 0.035;
        }
        gl_FragColor = vec4(clamp(c, 0.0, 1.0), 1.0);
      }`,
  };
}

function depthViewShader() {
  return {
    uniforms: { tDiffuse: { value: null }, tDepth: { value: null }, uNear: { value: 0.25 }, uFar: { value: 6000 } },
    vertexShader: FULLSCREEN_VS,
    fragmentShader: /* glsl */ `
      uniform sampler2D tDepth;
      uniform float uNear, uFar;
      varying vec2 vUv;
      void main() {
        float d = texture2D(tDepth, vUv).r;
        float z = (2.0 * uNear * uFar) / (uFar + uNear - (d * 2.0 - 1.0) * (uFar - uNear));
        float v = 1.0 - clamp(log2(z) / log2(800.0), 0.0, 1.0);
        gl_FragColor = vec4(vec3(v), 1.0);
      }`,
  };
}

const GRADES: Record<string, { lift: number[]; gamma: number[]; gain: number[]; sat: number; contrast: number }> = {
  off: { lift: [0, 0, 0], gamma: [1, 1, 1], gain: [1, 1, 1], sat: 1, contrast: 1 },
  warm: { lift: [0.02, 0.01, 0.0], gamma: [1.02, 1.0, 0.96], gain: [1.04, 1.0, 0.93], sat: 1.08, contrast: 1.05 },
  cool: { lift: [0.0, 0.01, 0.03], gamma: [0.97, 1.0, 1.04], gain: [0.94, 1.0, 1.06], sat: 0.95, contrast: 1.06 },
  cinematic: { lift: [0.0, 0.02, 0.04], gamma: [1.0, 1.0, 0.98], gain: [1.06, 1.0, 0.9], sat: 1.12, contrast: 1.12 },
  bleach: { lift: [0.02, 0.02, 0.02], gamma: [1, 1, 1], gain: [1, 1, 1], sat: 0.45, contrast: 1.25 },
};

export interface Post {
  composer: EffectComposer;
  depthRT: THREE.WebGLRenderTarget;
  needsDepth: boolean;
  fog: ShaderPass | null;
  godrays: ShaderPass | null;
  motion: ShaderPass | null;
  grade: ShaderPass | null;
  depthView: ShaderPass | null;
  taa: TAARenderPass | null;
  bokeh: BokehPass | null;
  bloom: UnrealBloomPass | null;
  energyBloom: EnergyBloomPass | null;
  vol: VolShadow | null;
  volLight: VolLight | null;
  dispose(): void;
}

/** The settings that change which passes are in the chain (anything else is a uniform). */
export const CHAIN_KEYS = ['aa', 'ao', 'ssr', 'dof', 'bloom', 'fog', 'volumetric', 'volQuality', 'godrays', 'motionBlur', 'grade', 'lens', 'view'];

export function buildPost(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.PerspectiveCamera, s: Settings, ssrSelects: THREE.Mesh[]): Post {
  const size = renderer.getDrawingBufferSize(new THREE.Vector2());
  const w = size.x, h = size.y;
  const msaa = s.aa === 'MSAA 4×';
  const rt = new THREE.WebGLRenderTarget(w, h, { type: THREE.HalfFloatType, samples: msaa ? 4 : 0 });
  const composer = new EffectComposer(renderer, rt);
  composer.setPixelRatio(1);
  composer.setSize(w, h);

  // Show → shader features is an overlay panel on the normal image; history length is drawn by the fog pass.
  const view = s.view === 'shader features' || s.view === 'history length' ? 'final' : s.view as string;
  let taa: TAARenderPass | null = null;
  if (s.ssr && view === 'final') {
    const ssr = new SSRPass({ renderer, scene, camera, width: w, height: h, selects: ssrSelects, groundReflector: null });
    ssr.thickness = 0.1;
    ssr.infiniteThick = false;
    ssr.maxDistance = 14;
    ssr.blur = true;
    ssr.fresnel = true;
    ssr.distanceAttenuation = true;
    skipNoDepth(ssr, camera);
    ssr.opacity = 1;
    // three's SSR treats every selected surface as a perfect mirror. Let each one supply a reflectivity mask
    // (userData.ssrMask, a material drawn in the metalness pass) and scale the reflection by it.
    const m = ssr.ssrMaterial;
    m.fragmentShader = m.fragmentShader.replace('float op=opacity;', 'float op=opacity*metalness;');
    m.needsUpdate = true;
    type Pass = { _renderMetalness: (rdr: THREE.WebGLRenderer, override: THREE.Material, target: THREE.WebGLRenderTarget, ...a: unknown[]) => void; metalnessOnMaterial: THREE.Material; metalnessOffMaterial: THREE.Material };
    const r = ssr as unknown as Pass;
    const orig = r._renderMetalness.bind(ssr);
    r._renderMetalness = (rdr: THREE.WebGLRenderer, override: THREE.Material, target: THREE.WebGLRenderTarget, ...rest: unknown[]) => {
      if (override !== r.metalnessOnMaterial) return orig(rdr, override, target, ...rest);
      // Our copy of the pass's mask render: selects draw their own mask material (or full white), the rest black.
      const prevTarget = rdr.getRenderTarget(), prevAuto = rdr.autoClear;
      const prevClear = rdr.getClearColor(new THREE.Color()), prevAlpha = rdr.getClearAlpha();
      const bg = scene.background, fogS = scene.fog;
      rdr.setRenderTarget(target);
      rdr.autoClear = false;
      rdr.setClearColor(0x000000, 0);
      rdr.clear();
      scene.background = null;
      scene.fog = null;
      const backup = new Map<THREE.Object3D, THREE.Material | THREE.Material[]>();
      scene.traverseVisible((o) => {
        const mesh = o as THREE.Mesh;
        if (!mesh.material) return;
        backup.set(o, mesh.material);
        mesh.material = ssrSelects.includes(mesh) ? (mesh.userData.ssrMask ?? r.metalnessOnMaterial) : r.metalnessOffMaterial;
      });
      camera.layers.disable(NO_DEPTH);
      rdr.render(scene, camera);
      camera.layers.enable(NO_DEPTH);
      for (const [o, mat] of backup) (o as THREE.Mesh).material = mat;
      scene.background = bg;
      scene.fog = fogS;
      rdr.autoClear = prevAuto;
      rdr.setClearColor(prevClear, prevAlpha);
      rdr.setRenderTarget(prevTarget);
    };
    composer.addPass(ssr);
  } else if (s.aa === 'TAA') {
    taa = new TAARenderPass(scene, camera);
    taa.sampleLevel = 2;
    taa.unbiased = true;
    composer.addPass(taa);
  } else {
    composer.addPass(new RenderPass(scene, camera));
  }
  if (view === 'wireframe' || view === 'normals') {
    const base = composer.passes[0] as RenderPass;
    base.overrideMaterial = view === 'wireframe' ? new THREE.MeshBasicMaterial({ color: 0x9fe8ff, wireframe: true }) : new THREE.MeshNormalMaterial();
  }
  if (s.ao || view === 'AO only') {
    const ao = new GTAOPass(scene, camera, w, h);
    skipNoDepth(ao, camera);
    ao.output = view === 'AO only' ? GTAOPass.OUTPUT.Denoise : GTAOPass.OUTPUT.Default;
    ao.blendIntensity = 1;
    ao.updateGtaoMaterial({ radius: 0.6, distanceExponent: 1, thickness: 1, scale: 1.2 });
    composer.addPass(ao);
  }
  const final = view === 'final';
  const volHistory = !!s.volumetric && s.volQuality !== 'full res, every frame';
  const fog = (s.fog || s.volumetric) && final ? new ShaderPass(fogShader(!!s.volumetric, volHistory)) : null;
  if (fog) fog.uniforms.uBaseFog.value = s.fog ? 1 : 0;
  const vol = s.volumetric && fog ? makeVolShadow(1024) : null;
  if (vol && fog) fog.uniforms.tVol.value = vol.rt.depthTexture;
  const volLight = vol && fog && volHistory ? makeVolLight(fog, w, h) : null;
  if (fog) fog.uniforms.uHistView.value = s.view === 'history length' ? 1 : 0;
  // The sky's sun disc is thousands of times brighter than anything else (and can overflow to inf/NaN in half floats).
  // Clamp it once so bloom and god rays spread a glow rather than a white-out or a black hole. Energy-conserving bloom
  // needs the real range (a lamp must be far brighter than a wall to glow at 5%), so it gets a much higher cap.
  const cap = (s.bloom === 'energy-conserving' ? 60 : 3).toFixed(1);
  composer.addPass(new ShaderPass({
    uniforms: { tDiffuse: { value: null } },
    vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    fragmentShader: `uniform sampler2D tDiffuse; varying vec2 vUv;
      void main() {
        vec4 c = texture2D(tDiffuse, vUv);
        // Clamp before rescaling (inf -> 6e4, so no inf * 0 = NaN), and drop NaN with a comparison, which ANGLE
        // can't optimise away the way it can isnan().
        vec3 v = c.rgb;
        float t = v.r + v.g + v.b;
        v = (t >= 0.0 && t < 1.0e30) ? clamp(v, 0.0, 6.0e4) : (t > 0.0 ? vec3(${cap}) : vec3(0.0));
        float m = max(max(v.r, v.g), v.b);
        gl_FragColor = vec4(m > ${cap} ? v * (${cap} / m) : v, c.a);
      }`,
  }));
  if (fog) composer.addPass(fog);
  const godrays = s.godrays && final ? new ShaderPass(godrayShader()) : null;
  if (godrays) composer.addPass(godrays);
  const motion = s.motionBlur && final ? new ShaderPass(motionBlurShader()) : null;
  if (motion) composer.addPass(motion);
  let bokeh: BokehPass | null = null;
  if (s.dof && final) {
    bokeh = new BokehPass(scene, camera, { focus: 20, aperture: 0.0006, maxblur: 0.008 });
    composer.addPass(bokeh);
  }
  const bloom = s.bloom === 'threshold' && final ? new UnrealBloomPass(new THREE.Vector2(w / 2, h / 2), 0.45, 0.35, 1.8) : null;
  if (bloom) composer.addPass(bloom);
  const energyBloom = s.bloom === 'energy-conserving' && final ? new EnergyBloomPass(w, h) : null;
  if (energyBloom) composer.addPass(energyBloom);
  composer.addPass(new OutputPass());
  const grade = (s.grade !== 'off' || s.lens) && final ? new ShaderPass(gradeShader()) : null;
  if (grade) {
    const g = GRADES[s.grade as string] ?? GRADES.off;
    const u = grade.uniforms;
    u.uLift.value.fromArray(g.lift);
    u.uGamma.value.fromArray(g.gamma);
    u.uGain.value.fromArray(g.gain);
    u.uSat.value = g.sat;
    u.uContrast.value = g.contrast;
    u.uLens.value = s.lens ? 1 : 0;
    composer.addPass(grade);
  }
  if (s.aa === 'SMAA') composer.addPass(new SMAAPass());
  else if (s.aa === 'FXAA') composer.addPass(new FXAAPass());
  const depthView = view === 'depth' ? new ShaderPass(depthViewShader()) : null;
  if (depthView) composer.addPass(depthView);

  const depthTex = new THREE.DepthTexture(w, h);
  depthTex.type = THREE.UnsignedIntType;
  const depthRT = new THREE.WebGLRenderTarget(w, h, { depthTexture: depthTex });
  for (const p of [fog, godrays, motion, depthView]) if (p) p.uniforms.tDepth.value = depthTex;
  composer.setSize(w, h);
  return {
    composer, depthRT, needsDepth: !!(fog || godrays || motion || depthView), fog, godrays, motion, grade, depthView, taa, bokeh, bloom, energyBloom, vol, volLight,
    dispose() {
      for (const p of composer.passes) (p as { dispose?: () => void }).dispose?.();
      composer.dispose();
      depthRT.dispose();
      depthTex.dispose();
      vol?.rt.depthTexture?.dispose();
      vol?.rt.dispose();
      volLight?.dispose();
      rt.dispose();
    },
  };
}

const depthOnly = new THREE.MeshBasicMaterial({ colorWrite: false });

/** Renders the scene's depth (without the sky, sprites and water) for the passes that read it. */
/** The volumetric fog's own sun-view depth map: everything on the default layer (not sky, water, impostor cards). */
export interface VolShadow { rt: THREE.WebGLRenderTarget; cam: THREE.OrthographicCamera; matrix: THREE.Matrix4 }
function makeVolShadow(size: number): VolShadow {
  const depthTexture = new THREE.DepthTexture(size, size);
  depthTexture.type = THREE.UnsignedIntType;
  const rt = new THREE.WebGLRenderTarget(size, size, { depthTexture });
  const cam = new THREE.OrthographicCamera(-75, 75, 75, -75, 1, 600);
  cam.layers.set(0);
  return { rt, cam, matrix: new THREE.Matrix4() };
}
/** Draw the sun-view depth map around `focus` and update the matrix the fog uses to look points up in it. */
export function renderVolShadow(renderer: THREE.WebGLRenderer, scene: THREE.Scene, vol: VolShadow, focus: THREE.Vector3, sunDir: THREE.Vector3): void {
  // Snap the focus to the map's texels (on the ground plane) so the shafts don't shimmer as the camera moves.
  const texel = 150 / vol.rt.width;
  const f = focus.clone();
  f.x = Math.round(f.x / texel) * texel;
  f.z = Math.round(f.z / texel) * texel;
  vol.cam.position.copy(f).addScaledVector(sunDir, 300);
  vol.cam.up.set(0, 1, 0);
  if (Math.abs(sunDir.y) > 0.99) vol.cam.up.set(0, 0, 1);
  vol.cam.lookAt(f);
  vol.cam.updateMatrixWorld();
  vol.matrix.multiplyMatrices(vol.cam.projectionMatrix, vol.cam.matrixWorldInverse);
  const prevOverride = scene.overrideMaterial;
  scene.overrideMaterial = depthOnly;
  renderer.setRenderTarget(vol.rt);
  renderer.clear(true, true, false);
  renderer.render(scene, vol.cam);
  renderer.setRenderTarget(null);
  scene.overrideMaterial = prevOverride;
}

export function renderDepth(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera, post: Post): void {
  const prevOverride = scene.overrideMaterial;
  const prevBg = scene.background;
  scene.overrideMaterial = depthOnly;
  camera.layers.disable(NO_DEPTH);
  renderer.setRenderTarget(post.depthRT);
  renderer.clear(true, true, false);
  renderer.render(scene, camera);
  renderer.setRenderTarget(null);
  camera.layers.enable(NO_DEPTH);
  scene.overrideMaterial = prevOverride;
  scene.background = prevBg;
}
