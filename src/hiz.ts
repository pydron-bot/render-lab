/**
 * Hierarchical linear depth pyramid (Hi-Z / closest-HZB): 5 half-float mip levels starting at half the screen
 * resolution (1/2 → 1/32), each texel storing (minZ, maxZ) in positive view-space metres.
 *
 * Built once per frame from the pre-pass depth buffer with 5 tiny fullscreen reductions (separate targets per mip so
 * there is no read/write texture feedback hazard on WebGPU or WebGL 2). Used by refined SSR (src/ssr.ts) for
 * stackless closest-HZB traversal — skipping empty space in large strides without jumping over thin occluders — and
 * designed to be shared with clouds and GTAO later.
 *
 * Sources: Lumen (Wright, SIGGRAPH 2022); Far Cry 5 (McAuley, SIGGRAPH 2018).
 */
import * as THREE from 'three/webgpu';
import {
  clamp, float, Fn, If, int, max, min, perspectiveDepthToViewZ, select, texture, uniform, uv, vec2, vec4,
} from 'three/tsl';

/** TSL node graphs here mix many node types; typed loosely, checked by building them (both backends). */
type N = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export const HIZ_MIPS = 5;

const quad = new THREE.QuadMesh(new THREE.NodeMaterial());

function makeTarget(name: string): THREE.RenderTarget {
  const rt = new THREE.RenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
  rt.texture.minFilter = rt.texture.magFilter = THREE.NearestFilter;
  rt.texture.generateMipmaps = false;
  rt.texture.name = name;
  return rt;
}

export class HizPyramid {
  readonly mips: THREE.RenderTarget[] = [];
  readonly mipTex: N[] = [];
  /** Dimensions (px) of mip 0 (half the drawing buffer). */
  readonly baseSize = uniform(new THREE.Vector2(1, 1));

  private readonly srcTex: N;
  private readonly srcTexel = uniform(new THREE.Vector2(1, 1));
  private readonly near = uniform(0.25);
  private readonly far = uniform(6000);
  private readonly initMat = new THREE.NodeMaterial();
  private readonly downMat = new THREE.NodeMaterial();
  private lastW = 0;
  private lastH = 0;

  constructor(private readonly depth: N) {
    for (let i = 0; i < HIZ_MIPS; i++) {
      const rt = makeTarget(`Hi-Z mip ${i}`);
      this.mips.push(rt);
      this.mipTex.push(texture(rt.texture));
    }
    this.srcTex = texture(this.mips[0].texture);
  }

  /** Build the mip-0 conversion and mip-k reduction shaders (call from the owning node's setup). */
  setup(shared: N): void {
    // Mip 0: reduce 2×2 full-res depth texels into positive linear view-space metres (r = minZ, g = maxZ).
    const linZ = (at: N) => {
      const d = this.depth.sample(clamp(at, 0, 1)).r.toVar();
      return select(d.greaterThanEqual(1), this.far, perspectiveDepthToViewZ(d, this.near, this.far).negate());
    };
    this.initMat.contextNode = shared;
    this.initMat.fragmentNode = Fn(() => {
      const p = uv().toVar();
      const h = this.srcTexel.mul(0.5).toVar();
      const z0 = linZ(p.add(vec2(h.x.negate(), h.y.negate()))).toVar();
      const z1 = linZ(p.add(vec2(h.x, h.y.negate()))).toVar();
      const z2 = linZ(p.add(vec2(h.x.negate(), h.y))).toVar();
      const z3 = linZ(p.add(vec2(h.x, h.y))).toVar();
      return vec4(min(min(z0, z1), min(z2, z3)), max(max(z0, z1), max(z2, z3)), 0, 1);
    })();
    this.initMat.needsUpdate = true;

    // Mips 1..N-1: reduce 2×2 texels of the previous mip (min of r, max of g).
    this.downMat.contextNode = shared;
    this.downMat.fragmentNode = Fn(() => {
      const p = uv().toVar();
      const h = this.srcTexel.mul(0.5).toVar();
      const s0 = this.srcTex.sample(clamp(p.add(vec2(h.x.negate(), h.y.negate())), 0, 1)).level(float(0)).rg.toVar();
      const s1 = this.srcTex.sample(clamp(p.add(vec2(h.x, h.y.negate())), 0, 1)).level(float(0)).rg.toVar();
      const s2 = this.srcTex.sample(clamp(p.add(vec2(h.x.negate(), h.y)), 0, 1)).level(float(0)).rg.toVar();
      const s3 = this.srcTex.sample(clamp(p.add(vec2(h.x, h.y)), 0, 1)).level(float(0)).rg.toVar();
      return vec4(min(min(s0.x, s1.x), min(s2.x, s3.x)), max(max(s0.y, s1.y), max(s2.y, s3.y)), 0, 1);
    })();
    this.downMat.needsUpdate = true;
  }

  private setSize(fullW: number, fullH: number): void {
    if (fullW === this.lastW && fullH === this.lastH) return;
    this.lastW = fullW;
    this.lastH = fullH;
    let w = fullW, h = fullH;
    for (let i = 0; i < HIZ_MIPS; i++) {
      w = Math.max(1, Math.ceil(w / 2));
      h = Math.max(1, Math.ceil(h / 2));
      this.mips[i].setSize(w, h);
    }
    this.baseSize.value.set(this.mips[0].width, this.mips[0].height);
  }

  /** Populate all mip levels from the pre-pass depth buffer (caller saves/restores renderer state). */
  build(renderer: THREE.Renderer, fullW: number, fullH: number, near: number, far: number): void {
    this.near.value = near;
    this.far.value = far;
    this.setSize(fullW, fullH);

    // Mip 0 from full-res depth.
    this.srcTexel.value.set(1 / Math.max(1, fullW), 1 / Math.max(1, fullH));
    quad.material = this.initMat;
    renderer.setRenderTarget(this.mips[0]);
    quad.render(renderer);

    // Mips 1..N-1 from previous mip.
    quad.material = this.downMat;
    for (let i = 1; i < HIZ_MIPS; i++) {
      const prev = this.mips[i - 1], cur = this.mips[i];
      (this.srcTex as unknown as THREE.TextureNode).value = prev.texture;
      this.srcTexel.value.set(1 / prev.width, 1 / prev.height);
      renderer.setRenderTarget(cur);
      quad.render(renderer);
    }
  }

  /**
   * TSL (inside an Fn): sample (minZ, maxZ) at integer mip level `mip` (0..HIZ_MIPS-1) and UV `at`.
   * Executes a single explicit-LOD fetch (WGSL-uniform inside dynamic loops).
   */
  sampleMip(mip: N, at: N): N {
    const res = vec2(this.far, this.far).toVar();
    const p = clamp(at, 0, 1).toVar();
    If(mip.lessThanEqual(int(0)), () => {
      res.assign(this.mipTex[0].sample(p).level(float(0)).rg);
    }).ElseIf(mip.equal(int(1)), () => {
      res.assign(this.mipTex[1].sample(p).level(float(0)).rg);
    }).ElseIf(mip.equal(int(2)), () => {
      res.assign(this.mipTex[2].sample(p).level(float(0)).rg);
    }).ElseIf(mip.equal(int(3)), () => {
      res.assign(this.mipTex[3].sample(p).level(float(0)).rg);
    }).Else(() => {
      res.assign(this.mipTex[4].sample(p).level(float(0)).rg);
    });
    return res;
  }

  dispose(): void {
    for (const rt of this.mips) rt.dispose();
    this.initMat.dispose();
    this.downMat.dispose();
  }
}
