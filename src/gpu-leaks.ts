/**
 * Memory leaks in three r186's node renderer, patched here.
 *
 * Two of its node caches keep GPU textures for render targets and cameras that are gone, so every rebuild
 * of the post chain (a settings change) leaked memory until the tab ran out (found with the leak listing in the
 * stage 4 notes, docs/WEBGPU.md):
 *  - ViewportTextureNode (the screen copy that glass refracts) keeps one copy per render target in a WeakMap, and
 *    never frees the copy's GPU texture when the target is disposed. Here the copy is freed with its target.
 *  - The water mirror keeps a render target per camera (see water-mesh.ts, which prunes them).
 *
 * And one keeps whole shader builders in the JS heap, about 2 MB each: the point-light shadow filter
 * (PointShadowNode's `pointShadowFilter`) makes its near/far uniforms with update callbacks that share a closure
 * scope with code that reads `builder`, and each material's builder state keeps those uniforms. So every material
 * lit by a shadowed lamp kept its entire builder alive (with Ultra's lamp shadows, 1.5 GB of heap at start and
 * ~400 MB more per rebuild, which crashed the tab after a few setting changes). The filter below is three's, with
 * the uniforms made outside the builder's scope, one pair per shadow.
 *
 * Not a leak but close to one: CSMShadowNode.setup() makes a new cascade uniform buffer every time a material is
 * built, named after the buffer node's id. So no two materials shared a shader program, and every rebuild of the
 * post chain compiled ~95 new ones that were never freed. Here its graph is made once per CSM and shared.
 *
 * And `getSharedContext()` (below) carried builders along too.
 */
import * as THREE from 'three/webgpu';
import { CSMShadowNode } from 'three/examples/jsm/csm/CSMShadowNode.js';
import { Fn, If, float, reference, renderGroup, uniform, viewZToLogarithmicDepth, viewZToPerspectiveDepth, viewZToReversedPerspectiveDepth } from 'three/tsl';

type ViewportProto = { getTextureForReference(reference?: unknown): THREE.Texture; __rlPatched?: boolean };
const proto = THREE.ViewportTextureNode.prototype as unknown as ViewportProto;
if (!proto.__rlPatched) {
  proto.__rlPatched = true;
  const tied = new WeakSet<THREE.Texture>();
  const orig = proto.getTextureForReference;
  proto.getTextureForReference = function (this: unknown, reference: unknown = null) {
    const tex = orig.call(this, reference);
    const rt = reference as THREE.RenderTarget | null;
    if (rt && (rt as { isRenderTarget?: boolean }).isRenderTarget && !tied.has(tex)) {
      tied.add(tex);
      rt.addEventListener('dispose', () => tex.dispose());
    }
    return tex;
  };
}

type N = any; // eslint-disable-line @typescript-eslint/no-explicit-any
type Shadow = THREE.LightShadow & { camera: THREE.PerspectiveCamera };
const nearFar = new WeakMap<Shadow, { near: N; far: N; bias: N }>();
/** The shadow's near/far/bias uniforms; their callbacks capture only the shadow. */
function shadowUniforms(shadow: Shadow) {
  let u = nearFar.get(shadow);
  if (!u) {
    u = {
      near: (uniform as N)('float').setGroup(renderGroup).onRenderUpdate(() => shadow.camera.near),
      far: (uniform as N)('float').setGroup(renderGroup).onRenderUpdate(() => shadow.camera.far),
      bias: (reference as N)('bias', 'float', shadow).setGroup(renderGroup),
    };
    nearFar.set(shadow, u);
  }
  return u;
}

const pointShadowFilter = Fn(({ filterFn, shadowCoord, depthTexture, shadow }: N, builder: N) => {
  const { near, far, bias } = shadowUniforms(shadow);
  const { reversedDepthBuffer, logarithmicDepthBuffer } = builder.renderer; // read now: no closure below sees `builder`
  const shadowPosition = shadowCoord.xyz.toConst();
  const shadowPositionAbs = shadowPosition.abs().toConst();
  const viewZ = shadowPositionAbs.x.max(shadowPositionAbs.y).max(shadowPositionAbs.z);
  const result = float(1).toVar();
  If(viewZ.sub(far).lessThanEqual(0).and(viewZ.sub(near).greaterThanEqual(0)), () => {
    let dp: N;
    if (reversedDepthBuffer) { dp = viewZToReversedPerspectiveDepth(viewZ.negate(), near, far); dp.subAssign(bias); }
    else if (logarithmicDepthBuffer) { dp = viewZToLogarithmicDepth(viewZ.negate(), near, far); dp.addAssign(bias); }
    else { dp = viewZToPerspectiveDepth(viewZ.negate(), near, far); dp.addAssign(bias); }
    result.assign(filterFn({ depthTexture, bd3D: shadowPosition.normalize(), dp, shadow }));
  });
  return result;
});

type PointProto = { setupShadowFilter(builder: unknown, args: N): N; __rlPatched?: boolean };
const pproto = THREE.PointShadowNode.prototype as unknown as PointProto;
if (!pproto.__rlPatched) {
  pproto.__rlPatched = true;
  pproto.setupShadowFilter = (_builder, { filterFn, depthTexture, shadowCoord, shadow }) =>
    (pointShadowFilter as N)({ filterFn, depthTexture, shadowCoord, shadow });
}

export {};

type CsmProto = { setup(builder: unknown): N; _init(builder: unknown): void; _setupFade(): N; _setupStandard(): N;
  camera: unknown; fade: boolean; __rlNode?: N; __rlFade?: boolean; __rlPatched?: boolean };
const cproto = CSMShadowNode.prototype as unknown as CsmProto;
if (!cproto.__rlPatched) {
  cproto.__rlPatched = true;
  cproto.setup = function (this: CsmProto, builder: unknown) {
    if (this.camera === null) this._init(builder);
    if (!this.__rlNode || this.__rlFade !== this.fade) {
      this.__rlFade = this.fade;
      this.__rlNode = this.fade === true ? this._setupFade() : this._setupStandard();
    }
    return this.__rlNode;
  };
}

/**
 * `NodeBuilder.getSharedContext()` passes a material's context on to the quads its nodes draw with (three's RTTNode
 * and VSM shadows, our bloom and volumetric), including the builder's setup closures. Those kept the whole builder
 * alive for as long as the quad lived (a few per rebuild of the post chain), and would run the old material's setup
 * in the new one. They are left out here.
 */
type BuilderProto = { getSharedContext(): Record<string, unknown>; __rlPatched?: boolean };
const bproto = THREE.NodeBuilder.prototype as unknown as BuilderProto;
if (!bproto.__rlPatched) {
  bproto.__rlPatched = true;
  const orig = bproto.getSharedContext;
  bproto.getSharedContext = function (this: unknown) {
    const c = orig.call(this);
    for (const k of ['setupNormal', 'setupClearcoatNormal', 'setupPositionView', 'setupModelViewProjection']) delete c[k];
    return c;
  };
}
