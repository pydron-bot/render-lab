/**
 * The shader feature layer: one way to add GLSL to three's built-in materials.
 *
 * Before this, every effect wrapped the material's previous `onBeforeCompile` and string-replaced an include, so a
 * missing anchor silently dropped a feature, a feature that consumed an anchor broke the next one, CSM restored a
 * stale hook when switched off, and every effect built its own cache key and world-position varying.
 *
 * Now each material gets a single hook that applies an ordered list of features. A feature names the injection
 * points it uses (below); a point whose anchor is missing is an error, not a silent no-op. Features are added and
 * removed by id, the program cache key is made from the ids, shared GLSL ("lib") is included once per shader, and
 * features that want the world position share one varying, written after every vertex displacement.
 *
 * Point names follow three's node-material slots where one exists (position → positionNode, color → colorNode,
 * roughness → roughnessNode, normal → normalNode, ao → aoNode, output → outputNode) so a feature is one unit of
 * porting to TSL if Render Lab moves to WebGPU. Sources: Frostbite's Serac (Taylor, SIGGRAPH 2024),
 * docs/papers/frostbite-serac-shader-authoring-taylor.md.
 *
 * WebGPU port, stage 1 (docs/WEBGPU.md): node materials never run `onBeforeCompile`, so on them a feature set only
 * records its GLSL features (`pending`) and applies nothing. Stage 2 rewrites the layer around node slots.
 */
import * as THREE from 'three';

/** Where code can go in a vertex shader. Each is inserted after its anchor except `project`, which replaces it. */
export interface VertexPoints {
  /** Declarations (uniforms, varyings, functions), after `#include <common>`. */
  head?: string;
  /** Edit `transformed` (object space), after `#include <begin_vertex>`. */
  position?: string;
  /** Replaces `#include <project_vertex>`: must define `mvPosition` and write `gl_Position`. One feature at most. */
  project?: string;
  /** After `#include <fog_vertex>`: everything is final here, `mvPosition` included. */
  end?: string;
}

/** Where code can go in a fragment shader, in the order three runs them. */
export interface FragmentPoints {
  head?: string;
  /** First thing in `main()`. */
  mainStart?: string;
  /** After `clipping_planes_fragment`: the place to `discard`. */
  discard?: string;
  /** After `map_fragment`: `diffuseColor` has the base colour map. */
  map?: string;
  /** After `color_fragment`: `diffuseColor` is final. */
  color?: string;
  /** After `roughnessmap_fragment`: set `roughnessFactor`. */
  roughness?: string;
  /** After `normal_fragment_begin`: `normal` is the geometric normal. */
  normalBegin?: string;
  /** After `normal_fragment_maps`: `normal` includes normal maps. */
  normal?: string;
  /** After `aomap_fragment`: scale `reflectedLight.indirectDiffuse` / `indirectSpecular`. */
  ao?: string;
  /** After `dithering_fragment`: `gl_FragColor` is final (debug views). */
  output?: string;
}

type Shader = THREE.WebGLProgramParametersWithUniforms;

export interface Feature {
  /** Unique per material; also part of the program cache key. */
  id: string;
  uniforms?: Record<string, THREE.IUniform>;
  /** Shared GLSL from {@link LIB}, declared once per shader however many features ask. */
  requires?: (keyof typeof LIB)[];
  /** Wants `vFxWorld`, the world position after all vertex displacement. */
  worldPos?: boolean;
  vertex?: VertexPoints;
  fragment?: FragmentPoints;
  /** Escape hatch, run before any injection: renames, or a third-party hook (CSM). Avoid when a point will do. */
  transform?: (shader: Shader, renderer: THREE.WebGLRenderer) => void;
}

/** Shared GLSL. Keep names prefixed `fx` so nothing collides with three's own chunks. */
export const LIB = {
  /** Value noise: `fxHash(vec2)` in [0,1) and smooth `fxNoise(vec2)`. */
  noise: /* glsl */ `
float fxHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float fxNoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(fxHash(i), fxHash(i + vec2(1, 0)), f.x), mix(fxHash(i + vec2(0, 1)), fxHash(i + vec2(1, 1)), f.x), f.y);
}`,
} as const;

const VERTEX_ANCHORS: Record<keyof VertexPoints, string> = {
  head: '#include <common>',
  position: '#include <begin_vertex>',
  project: '#include <project_vertex>',
  end: '#include <fog_vertex>',
};
const FRAGMENT_ANCHORS: Record<keyof FragmentPoints, string> = {
  head: '#include <common>',
  mainStart: 'void main() {',
  discard: '#include <clipping_planes_fragment>',
  map: '#include <map_fragment>',
  color: '#include <color_fragment>',
  roughness: '#include <roughnessmap_fragment>',
  normalBegin: '#include <normal_fragment_begin>',
  normal: '#include <normal_fragment_maps>',
  ao: '#include <aomap_fragment>',
  output: '#include <dithering_fragment>',
};

/** Problems found so far (also shown by Show → shader features). */
export const problems: string[] = [];

export function label(m: THREE.Material): string {
  return m.name ? `${m.name} (${m.type})` : `${m.type} ${m.uuid.slice(0, 4)}`;
}

/** Thrown in development, logged in a build: a feature asked for a point this material's shader does not have. */
function fail(material: THREE.Material, msg: string): void {
  const full = `[shaderfx] ${label(material)}: ${msg}`;
  problems.push(full);
  if (import.meta.env.DEV) throw new Error(full);
  console.error(full);
}

function inject<P extends object>(material: THREE.Material, src: string, anchors: Record<keyof P, string>, features: Feature[], pick: (f: Feature) => P | undefined, stage: string): string {
  for (const point of Object.keys(anchors) as (keyof P)[]) {
    const parts = features.flatMap((f) => {
      const code = pick(f)?.[point] as string | undefined;
      return code ? [{ id: f.id, code }] : [];
    });
    if (!parts.length) continue;
    const anchor = anchors[point];
    const at = src.indexOf(anchor);
    if (at < 0) {
      fail(material, `no ${stage} point "${String(point)}" (anchor ${anchor}) for ${parts.map((p) => p.id).join(', ')}`);
      continue;
    }
    if (point === 'project') {
      if (parts.length > 1) fail(material, `${parts.map((p) => p.id).join(' and ')} both replace the projection`);
      src = src.slice(0, at) + `// fx:${parts[0].id}\n${parts[0].code}` + src.slice(at + anchor.length);
    } else {
      const add = parts.map((p) => `\n// fx:${p.id}\n${p.code}`).join('');
      src = src.slice(0, at + anchor.length) + add + src.slice(at + anchor.length);
    }
  }
  return src;
}

export interface FeatureSet {
  readonly material: THREE.Material;
  add(feature: Feature): void;
  remove(id: string): void;
  has(id: string): boolean;
  ids(): string[];
  /** The last shaders three compiled for this material, after the features (for the debug view). */
  last?: { vertex: string; fragment: string };
  /** A node material: the features are recorded, not applied (until stage 2 of the WebGPU port). */
  pending?: boolean;
}

const sets = new WeakMap<THREE.Material, FeatureSet>();
const hooks = new WeakMap<THREE.Material, THREE.Material['onBeforeCompile']>();
/** Every material with features, for the debug view. */
export const registry = new Set<FeatureSet>();

/** The feature set of a material, creating it (and installing the layer's hook) on first use. */
export function fx(material: THREE.Material): FeatureSet {
  let set = sets.get(material);
  if (set) return set;
  const list: Feature[] = [];
  const noop = THREE.Material.prototype.onBeforeCompile;
  if (material.onBeforeCompile !== noop) fail(material, 'already has an onBeforeCompile hook; adopt it with fxAdopt() instead');
  set = {
    material,
    add(f) {
      if (list.some((x) => x.id === f.id)) fail(material, `feature "${f.id}" added twice`);
      list.push(f);
      material.needsUpdate = true;
    },
    remove(id) {
      const i = list.findIndex((x) => x.id === id);
      if (i >= 0) { list.splice(i, 1); material.needsUpdate = true; }
    },
    has: (id) => list.some((x) => x.id === id),
    ids: () => list.map((x) => x.id),
  };
  sets.set(material, set);
  registry.add(set);
  if ((material as THREE.Material & { isNodeMaterial?: boolean }).isNodeMaterial) {
    set.pending = true;
    return set;
  }
  const me = set;
  material.onBeforeCompile = (shader, renderer) => {
    for (const f of list) if (f.uniforms) Object.assign(shader.uniforms, f.uniforms);
    for (const f of list) f.transform?.(shader, renderer);
    // Shared declarations first, so every feature's head can use them.
    const libs = [...new Set(list.flatMap((f) => f.requires ?? []))].map((k) => `// fx lib:${k}${LIB[k]}`);
    const world = list.some((f) => f.worldPos);
    const head: Feature = { id: 'shared', vertex: {}, fragment: {} };
    const decl = [...libs, world ? 'varying vec3 vFxWorld;' : ''].filter(Boolean).join('\n');
    if (decl) head.vertex!.head = head.fragment!.head = decl;
    // World position from the final view-space position, so any displacement or vertex animation is included.
    if (world) head.vertex!.end = 'vFxWorld = transpose(mat3(viewMatrix)) * (mvPosition.xyz - viewMatrix[3].xyz);';
    const all = [head, ...list];
    shader.vertexShader = inject<VertexPoints>(material, shader.vertexShader, VERTEX_ANCHORS, all, (f) => f.vertex, 'vertex');
    shader.fragmentShader = inject<FragmentPoints>(material, shader.fragmentShader, FRAGMENT_ANCHORS, all, (f) => f.fragment, 'fragment');
    me.last = { vertex: shader.vertexShader, fragment: shader.fragmentShader };
  };
  hooks.set(material, material.onBeforeCompile);
  // three keys compiled programs by this string (plus the hook's source, which every material here shares).
  material.customProgramCacheKey = () => 'fx:' + list.map((x) => x.id).join('|');
  return set;
}

/**
 * Take over a hook something else installed (CSM's `setupMaterial` sets `onBeforeCompile` directly): the hook
 * becomes a feature with this id, run as a transform, and the layer's own hook goes back in place.
 */
export function fxAdopt(material: THREE.Material, id: string): void {
  const hook = material.onBeforeCompile;
  const own = hooks.get(material);
  if (own) material.onBeforeCompile = own;
  else material.onBeforeCompile = THREE.Material.prototype.onBeforeCompile;
  fx(material).add({ id, transform: (shader, r) => hook.call(material, shader, r) });
}
