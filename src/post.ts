/**
 * Post-processing on WebGPURenderer: a RenderPipeline fed by a scene pass, rebuilt when a setting that changes the
 * chain flips.
 *
 * Stage 1 of the WebGPU port (docs/WEBGPU.md): render, the NaN/inf guard, tone mapping and output. The rest of the
 * v0.5.0 chain (post-webgl.ts: GTAO, SSR, TAA/SMAA/FXAA, fog and volumetric light, god rays, motion blur, DoF,
 * both blooms, grade and lens, the debug views) returns in stages 3 and 4; the panel greys those controls out
 * until then.
 */
import * as THREE from 'three/webgpu';
import { clamp, max, pass, select, vec3, vec4 } from 'three/tsl';
import type { Settings } from './features';

export interface Post {
  pipeline: THREE.RenderPipeline;
  render(): void;
  dispose(): void;
}

/** The settings that change which passes are in the chain (anything else is a uniform). */
export const CHAIN_KEYS = ['aa', 'ao', 'ssr', 'dof', 'bloom', 'fog', 'volumetric', 'volQuality', 'godrays', 'motionBlur', 'grade', 'lens', 'view'];

/**
 * The sky's sun disc is thousands of times brighter than anything else and can overflow half float to inf, and one
 * NaN pixel can spread through any blur after it. Clamp first (inf -> 6e4, so a later rescale can't make inf * 0 =
 * NaN) and reject NaN with plain comparisons, which no compiler may optimise away (as v0.4.1 learned of isnan()).
 */
function finite(c: THREE.Node<'vec4'>): THREE.Node<'vec4'> {
  const v = c.rgb;
  const t = v.r.add(v.g).add(v.b);
  const ok = t.greaterThanEqual(0).and(t.lessThan(1.0e30));
  const rgb = select(ok, clamp(v, 0, 6.0e4), select(t.greaterThan(0), vec3(60), vec3(0)));
  // Opaque: the scene pass's alpha is below 1 where transparent surfaces drew, and the page would show through.
  return vec4(max(rgb, vec3(0)), 1);
}

export function buildPost(renderer: THREE.WebGPURenderer, scene: THREE.Scene, camera: THREE.PerspectiveCamera, s: Settings): Post {
  const scenePass = pass(scene, camera, { samples: s.aa === 'MSAA 4×' ? 4 : 0 });
  const pipeline = new THREE.RenderPipeline(renderer, finite(scenePass.getTextureNode('output')));
  return {
    pipeline,
    render() { pipeline.render(); },
    dispose() {
      scenePass.dispose();
      pipeline.dispose();
    },
  };
}
