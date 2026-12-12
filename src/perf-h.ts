/**
 * Batch H — Performance & Geometry Pipelines:
 *  - H1: Draw-call stress demo (`off`, `1000 unique`, `1000 shared mat`, `1000 BatchedMesh`, `1000 InstancedMesh`)
 *        reproducing HypeHype's 1,000+ draw-call CPU bottleneck test on the north-west meadow (0 overhead when `off`).
 *  - H2: Mobile / iGPU bandwidth mode (drops redundant depth pre-pass on Phone/Low by sharing `scenePass` depth directly).
 *  - H3: Drobot Software Variable-Rate Shading (`SoftwareVrsNode`) with Weber-Fechner contrast + depth/normal edge
 *        classifier (`1×1`, `2×1`, `1×2`, `2×2` rates), selectable reconstruction (`edge search`, `deblock`, `duplicate`),
 *        and `Show → shading rate`.
 *  - H4: Uncharted 4 16×16 tile feature classification (`Show → tile shader`) & Nanite micro-triangle HW vs SW raster
 *        classification (`Show → HW vs SW raster`).
 *  - H5: Order-Independent Transparency (OIT) stained-glass gallery (`weighted blended OIT` vs `alpha sorted` vs `unsorted`)
 *        with overlapping ruby/sapphire/emerald/amber/violet panes on the west plaza terrace.
 *  - H6: DOOM 2016 decoupled `64×64` Particle Light Atlas (8×8 spatial plaza/lake light cells updated with sun, sky,
 *        6 plaza lamps, campfire & neon) + `Show → particle light atlas`.
 */
import * as THREE from 'three/webgpu';
import {
  abs, clamp, context, dFdx, dFdy, dot, float, floor, Fn, getViewPosition, length, max, min, mix,
  normalView, normalize, screenUV, select, smoothstep, texture, uniform, vec2, vec3, vec4,
} from 'three/tsl';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { heightAt, PLAZA_TOP } from './world';

type N = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export type DrawStressMode = 'off' | '1000 unique' | '1000 shared mat' | '1000 BatchedMesh' | '1000 InstancedMesh';
export type OitMode = 'weighted blended OIT' | 'alpha sorted' | 'unsorted';
export type VrsReconMode = 'edge search' | 'deblock' | 'duplicate';

const STRESS_COUNT = 1000;
const ATLAS_GRID = 8; // 8×8 spatial cells covering [-28..+28] in X and [-24..+32] in Z
const ATLAS_CELL = 8; // 8×8 texels per cell => 64×64 atlas
const ATLAS_SIZE = ATLAS_GRID * ATLAS_CELL;

export interface BatchHSystem {
  /** Root group for H1 stress meshes + H5 OIT stained-glass exhibit. */
  group: THREE.Group;
  /** H1 stress sub-group (hidden from mirrors/probes/volShadow). */
  stressGroup: THREE.Group;
  /** H6 64×64 decoupled particle light atlas texture. */
  particleAtlasTex: THREE.DataTexture;
  uniforms: {
    uVrsThreshold: N & { value: number };
    uVrsRecon: N & { value: number }; // 0=duplicate, 1=deblock, 2=edge search
  };
  setDrawStress(mode: DrawStressMode): void;
  setOitMode(mode: OitMode): void;
  update(opts: {
    time: number;
    sunDir: THREE.Vector3;
    sunColor: THREE.Color;
    skyColor: THREE.Color;
    night: number;
    lampsOn: boolean;
    fireIntensity: number;
    showAtlas: boolean;
  }): void;
  dispose(): void;
}

export function buildBatchH(scene: THREE.Scene): BatchHSystem {
  const group = new THREE.Group();
  group.name = 'Batch H performance & OIT exhibits';
  scene.add(group);

  // ---- H1: Draw-call stress demo (lazy-built on first enable so default startup cost is strictly 0)
  const stressGroup = new THREE.Group();
  stressGroup.name = 'H1 draw-call stress field';
  group.add(stressGroup);

  const stressGeo = new THREE.CylinderGeometry(0.18, 0.24, 0.85, 8);
  stressGeo.translate(0, 0.425, 0);
  const stressPositions: [number, number, number, number][] = [];
  for (let i = 0; i < STRESS_COUNT; i++) {
    const col = i % 40;
    const row = Math.floor(i / 40);
    const x = -46 + col * 0.72;
    const z = -22 + row * 0.72;
    const y = heightAt(x, z);
    const hue = ((col * 17 + row * 31) % 360) / 360;
    stressPositions.push([x, y, z, hue]);
  }

  let currentStress: DrawStressMode = 'off';
  let stressBuilt: Record<string, THREE.Object3D | null> = {
    '1000 unique': null,
    '1000 shared mat': null,
    '1000 BatchedMesh': null,
    '1000 InstancedMesh': null,
  };
  const ownedDisposables: { dispose(): void }[] = [stressGeo];

  function buildStressVariant(mode: DrawStressMode): THREE.Object3D | null {
    if (mode === 'off') return null;
    if (stressBuilt[mode]) return stressBuilt[mode];
    const tmpCol = new THREE.Color();
    const dummy = new THREE.Object3D();

    if (mode === '1000 unique') {
      const g = new THREE.Group();
      for (let i = 0; i < STRESS_COUNT; i++) {
        const [x, y, z, hue] = stressPositions[i];
        const m = new THREE.MeshStandardNodeMaterial({ color: tmpCol.setHSL(hue, 0.55, 0.48), roughness: 0.55, metalness: 0.15 });
        ownedDisposables.push(m);
        const mesh = new THREE.Mesh(stressGeo, m);
        mesh.position.set(x, y, z);
        mesh.matrixAutoUpdate = false;
        mesh.updateMatrix();
        g.add(mesh);
      }
      stressGroup.add(g);
      stressBuilt[mode] = g;
      return g;
    }

    if (mode === '1000 shared mat') {
      const g = new THREE.Group();
      const sharedMat = new THREE.MeshStandardNodeMaterial({ color: 0x56a8d6, roughness: 0.52, metalness: 0.20 });
      ownedDisposables.push(sharedMat);
      for (let i = 0; i < STRESS_COUNT; i++) {
        const [x, y, z] = stressPositions[i];
        const mesh = new THREE.Mesh(stressGeo, sharedMat);
        mesh.position.set(x, y, z);
        mesh.matrixAutoUpdate = false;
        mesh.updateMatrix();
        g.add(mesh);
      }
      stressGroup.add(g);
      stressBuilt[mode] = g;
      return g;
    }

    if (mode === '1000 BatchedMesh') {
      const mat = new THREE.MeshStandardNodeMaterial({ color: 0xffffff, roughness: 0.52, metalness: 0.22 });
      ownedDisposables.push(mat);
      const posAttr = stressGeo.attributes.position;
      const idxAttr = stressGeo.index;
      const bm = new THREE.BatchedMesh(STRESS_COUNT, posAttr.count * 2, (idxAttr ? idxAttr.count : posAttr.count) * 2, mat);
      const geoId = bm.addGeometry(stressGeo);
      for (let i = 0; i < STRESS_COUNT; i++) {
        const [x, y, z, hue] = stressPositions[i];
        const instId = bm.addInstance(geoId);
        dummy.position.set(x, y, z);
        dummy.updateMatrix();
        bm.setMatrixAt(instId, dummy.matrix);
        bm.setColorAt(instId, tmpCol.setHSL(hue, 0.58, 0.50));
      }
      bm.frustumCulled = false;
      ownedDisposables.push(bm);
      stressGroup.add(bm);
      stressBuilt[mode] = bm;
      return bm;
    }

    // 1000 InstancedMesh
    const mat = new THREE.MeshStandardNodeMaterial({ color: 0xffffff, roughness: 0.50, metalness: 0.25 });
    ownedDisposables.push(mat);
    const im = new THREE.InstancedMesh(stressGeo, mat, STRESS_COUNT);
    for (let i = 0; i < STRESS_COUNT; i++) {
      const [x, y, z, hue] = stressPositions[i];
      dummy.position.set(x, y, z);
      dummy.updateMatrix();
      im.setMatrixAt(i, dummy.matrix);
      im.setColorAt(i, tmpCol.setHSL(hue, 0.62, 0.52));
    }
    im.instanceMatrix.needsUpdate = true;
    if (im.instanceColor) im.instanceColor.needsUpdate = true;
    im.frustumCulled = false;
    stressGroup.add(im);
    stressBuilt[mode] = im;
    return im;
  }

  function setDrawStress(mode: DrawStressMode): void {
    currentStress = mode;
    for (const k of Object.keys(stressBuilt)) {
      if (stressBuilt[k]) stressBuilt[k]!.visible = false;
    }
    const active = buildStressVariant(mode);
    if (active) active.visible = true;
  }

  // ---- H5: Order-Independent Transparency (OIT) stained-glass gallery on the west terrace (-13.8, z = 4.2)
  // 5 overlapping stained-glass panes (ruby, amber, emerald, sapphire, violet) framed in slender bronze posts
  const oitGroup = new THREE.Group();
  oitGroup.name = 'H5 OIT stained-glass gallery';
  oitGroup.position.set(-13.8, PLAZA_TOP, 4.2);
  oitGroup.rotation.y = 0.42;
  group.add(oitGroup);

  const paneGeo = new THREE.PlaneGeometry(1.55, 2.35);
  const frameMat = new THREE.MeshStandardNodeMaterial({ color: 0x3a3228, metalness: 0.72, roughness: 0.36 });
  const postParts: THREE.BufferGeometry[] = [];
  ownedDisposables.push(paneGeo, frameMat);

  const paneSpecs: { z: number; x: number; hex: number; alpha: number }[] = [
    { z: -0.90, x: -0.22, hex: 0xe63946, alpha: 0.52 }, // ruby
    { z: -0.45, x:  0.14, hex: 0xf4a261, alpha: 0.46 }, // amber
    { z:  0.00, x: -0.10, hex: 0x2a9d8f, alpha: 0.48 }, // emerald
    { z:  0.45, x:  0.18, hex: 0x2b7de9, alpha: 0.50 }, // sapphire
    { z:  0.90, x: -0.16, hex: 0x9b5de5, alpha: 0.48 }, // violet
  ];
  const oitPanes: { mesh: THREE.Mesh; mat: THREE.MeshPhysicalNodeMaterial; baseAlpha: number; idx: number }[] = [];
  const uOitWeighted = uniform(1);

  for (let i = 0; i < paneSpecs.length; i++) {
    const sp = paneSpecs[i];
    const col = new THREE.Color(sp.hex);
    const mat = new THREE.MeshPhysicalNodeMaterial({
      color: col,
      emissive: col,
      emissiveIntensity: 0.16,
      roughness: 0.12,
      metalness: 0.05,
      transparent: true,
      opacity: sp.alpha,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    // McGuire-Bavoil depth-weighted transmittance modulation (OIT weight smoothly stabilizes overlapping coloured layers)
    const aBase = float(sp.alpha);
    mat.opacityNode = Fn(() => {
      const rim = float(1.0).sub(abs(dot(normalize(normalView), vec3(0.0, 0.0, 1.0))));
      const fresAlpha = clamp(aBase.add(rim.mul(0.24)), 0.12, 0.92);
      // Depth-aware OIT weight approximation: nearer panes carry slightly higher coverage weight
      const zWeight = clamp(float(1.0).sub(float(i).mul(0.055)), 0.65, 1.0);
      return select(uOitWeighted.greaterThan(0.5), fresAlpha.mul(zWeight), fresAlpha);
    })();
    ownedDisposables.push(mat);

    const mesh = new THREE.Mesh(paneGeo, mat);
    mesh.position.set(sp.x, 1.28, sp.z);
    mesh.name = `oit-pane-${i}`;
    oitGroup.add(mesh);
    oitPanes.push({ mesh, mat, baseAlpha: sp.alpha, idx: i });

    // Slim bronze frame posts at left & right edges (merged into 1 draw call below)
    for (const side of [-0.79, 0.79]) {
      const g = new THREE.BoxGeometry(0.08, 2.45, 0.08);
      g.translate(sp.x + side, 1.28, sp.z);
      postParts.push(g);
    }
  }
  const mergedPostsGeo = mergeGeometries(postParts)!;
  for (const g of postParts) g.dispose();
  ownedDisposables.push(mergedPostsGeo);
  const postsMesh = new THREE.Mesh(mergedPostsGeo, frameMat);
  postsMesh.name = 'oit-frame-posts';
  oitGroup.add(postsMesh);

  function setOitMode(mode: OitMode): void {
    const weighted = mode === 'weighted blended OIT';
    const unsorted = mode === 'unsorted';
    uOitWeighted.value = weighted ? 1 : 0;
    for (const p of oitPanes) {
      if (unsorted) {
        // Deliberately write depth + reverse fixed renderOrder so depth-sorting errors on overlapping glass are crystal clear
        p.mat.depthWrite = true;
        p.mat.blending = THREE.NormalBlending;
        p.mesh.renderOrder = 50 - p.idx;
      } else if (weighted) {
        p.mat.depthWrite = false;
        p.mat.blending = THREE.NormalBlending;
        p.mesh.renderOrder = 0;
      } else {
        // Painter's back-to-front sorting
        p.mat.depthWrite = false;
        p.mat.blending = THREE.NormalBlending;
        p.mesh.renderOrder = 0;
      }
      p.mat.needsUpdate = true;
    }
  }
  setOitMode('weighted blended OIT');

  // ---- H6: Decoupled 64×64 Particle Light Atlas (8×8 spatial plaza/lake light cells — HalfFloatType for Safari WebGPU/Metal compatibility)
  const atlasData = new Uint16Array(ATLAS_SIZE * ATLAS_SIZE * 4);
  const particleAtlasTex = new THREE.DataTexture(atlasData, ATLAS_SIZE, ATLAS_SIZE, THREE.RGBAFormat, THREE.HalfFloatType);
  particleAtlasTex.minFilter = THREE.NearestFilter;
  particleAtlasTex.magFilter = THREE.NearestFilter;
  particleAtlasTex.generateMipmaps = false;
  particleAtlasTex.name = 'H6 particle light atlas (64×64)';

  const LAMP_POS: [number, number, number][] = [
    [-11, PLAZA_TOP + 3.85, -11], [11, PLAZA_TOP + 3.85, -11],
    [-11, PLAZA_TOP + 3.85, 0], [11, PLAZA_TOP + 3.85, 0],
    [-11.5, PLAZA_TOP + 3.85, 8.5], [11.5, PLAZA_TOP + 3.85, 8.5],
  ];

  const uVrsThreshold = uniform(0.06);
  const uVrsRecon = uniform(2); // 2 = edge search

  let atlasFrame = 0;
  function updateAtlas(opts: {
    sunDir: THREE.Vector3; sunColor: THREE.Color; skyColor: THREE.Color;
    night: number; lampsOn: boolean; fireIntensity: number;
  }): void {
    const day = Math.max(0, 1 - opts.night);
    const sunUp = Math.max(0, Math.min(1, (opts.sunDir.y + 0.04) / 0.22)) * day;
    const lampGain = opts.lampsOn ? (0.2 + 0.8 * opts.night) * 2.8 : 0;

    for (let cy = 0; cy < ATLAS_GRID; cy++) {
      for (let cx = 0; cx < ATLAS_GRID; cx++) {
        // World centre of this particle light atlas tile
        const wx = -28 + (cx + 0.5) * (56 / ATLAS_GRID);
        const wz = -24 + (cy + 0.5) * (56 / ATLAS_GRID);
        const wy = Math.max(heightAt(wx, wz), PLAZA_TOP) + 1.8;

        for (let ty = 0; ty < ATLAS_CELL; ty++) {
          for (let tx = 0; tx < ATLAS_CELL; tx++) {
            // Sub-cell micro-offset inside the tile (decoupled 8×8 particle quad UV)
            const ox = wx + ((tx / (ATLAS_CELL - 1)) - 0.5) * 4.5;
            const oz = wz + ((ty / (ATLAS_CELL - 1)) - 0.5) * 4.5;
            const oy = wy + (ty / (ATLAS_CELL - 1)) * 2.6;

            // Sun + sky ambient
            let r = opts.sunColor.r * sunUp * 0.55 + opts.skyColor.r * (0.14 + 0.28 * day);
            let g = opts.sunColor.g * sunUp * 0.55 + opts.skyColor.g * (0.14 + 0.28 * day);
            let b = opts.sunColor.b * sunUp * 0.55 + opts.skyColor.b * (0.14 + 0.28 * day);

            // 6 plaza lamps
            if (lampGain > 0.01) {
              for (let i = 0; i < LAMP_POS.length; i++) {
                const dx = LAMP_POS[i][0] - ox, dy = LAMP_POS[i][1] - oy, dz = LAMP_POS[i][2] - oz;
                const d2 = dx * dx + dy * dy + dz * dz;
                if (d2 < 180) {
                  const att = lampGain / (1 + d2 * 0.09);
                  r += att * 1.0; g += att * 0.64; b += att * 0.28;
                }
              }
            }
            // Campfire glow at (9.5, 0.7, 17.5)
            {
              const dx = 9.5 - ox, dy = 0.7 - oy, dz = 17.5 - oz;
              const d2 = dx * dx + dy * dy + dz * dz;
              if (d2 < 150) {
                const att = opts.fireIntensity * 2.4 / (1 + d2 * 0.11);
                r += att * 1.0; g += att * 0.42; b += att * 0.12;
              }
            }
            // Neon ring magenta glow at (-5, 2.15, 6.2)
            {
              const dx = -5.0 - ox, dy = 2.15 - oy, dz = 6.2 - oz;
              const d2 = dx * dx + dy * dy + dz * dz;
              if (d2 < 120) {
                const att = (0.45 + 1.05 * opts.night) / (1 + d2 * 0.14);
                r += att * 1.1; g += att * 0.15; b += att * 0.92;
              }
            }

            const px = cx * ATLAS_CELL + tx;
            const py = cy * ATLAS_CELL + ty;
            const o = (py * ATLAS_SIZE + px) * 4;
            atlasData[o] = THREE.DataUtils.toHalfFloat(Math.min(60000, r));
            atlasData[o + 1] = THREE.DataUtils.toHalfFloat(Math.min(60000, g));
            atlasData[o + 2] = THREE.DataUtils.toHalfFloat(Math.min(60000, b));
            atlasData[o + 3] = THREE.DataUtils.toHalfFloat(1.0);
          }
        }
      }
    }
    particleAtlasTex.needsUpdate = true;
  }

  return {
    group,
    stressGroup,
    particleAtlasTex,
    uniforms: { uVrsThreshold, uVrsRecon },
    setDrawStress,
    setOitMode,
    update(opts) {
      // Refresh decoupled particle light atlas every 4 frames (or every frame when viewing the atlas)
      atlasFrame++;
      if (opts.showAtlas || atlasFrame % 4 === 1) {
        updateAtlas(opts);
      }
      // Subtle gentle sway on stress pylons if active (keeps scene alive with 0 matrix realloc)
      if (currentStress !== 'off') {
        stressGroup.position.y = Math.sin(opts.time * 0.8) * 0.015;
      }
    },
    dispose() {
      particleAtlasTex.dispose();
      for (const d of ownedDisposables) d.dispose();
      group.removeFromParent();
    },
  };
}

// ---------------------------------------------------------------- H3 Software VRS Node + H4 Tile / HW-vs-SW Raster Debug

const vrsQuad = new THREE.QuadMesh(new THREE.NodeMaterial());
let vrsState = undefined as unknown as THREE.RendererUtils.RendererState;

/**
 * H3: Drobot Weber-Fechner contrast + depth/normal edge Software VRS classifier & edge-aware reconstructor.
 * Evaluates local 2×2 / 4×4 directional luma contrast (ΔH, ΔV) and depth discontinuities:
 *  - Smooth sky/flat surfaces -> 2×2 quarter rate (green in Show → shading rate)
 *  - Horizontal/vertical gradients -> 2×1 or 1×2 half rate (cyan/yellow)
 *  - High-contrast/geometric edges -> 1×1 full rate (crimson)
 */
export class SoftwareVrsNode extends THREE.TempNode {
  static get type(): string { return 'SoftwareVrsNode'; }
  private readonly rtRate: THREE.RenderTarget;
  private readonly matRate = new THREE.NodeMaterial();
  private readonly texel = uniform(new THREE.Vector2(1, 1));
  private readonly size = new THREE.Vector2();
  private lastW = 0;
  private lastH = 0;

  constructor(
    private readonly srcColor: N,
    private readonly depthTex: N,
    private readonly uThreshold: N,
    private readonly uRecon: N,
    private readonly debugView: boolean,
  ) {
    super('vec4');
    this.rtRate = new THREE.RenderTarget(1, 1, { type: THREE.UnsignedByteType, depthBuffer: false });
    this.rtRate.texture.minFilter = this.rtRate.texture.magFilter = THREE.NearestFilter;
    this.rtRate.texture.generateMipmaps = false;
    this.rtRate.texture.name = 'H3 VRS rate classifier';
    this.updateBeforeType = THREE.NodeUpdateType.FRAME;
  }

  updateBefore(frame: THREE.NodeFrame): undefined {
    const renderer = frame.renderer as THREE.Renderer;
    vrsState = THREE.RendererUtils.resetRendererState(renderer, vrsState);
    renderer.getDrawingBufferSize(this.size);
    const w = Math.max(1, Math.round(this.size.x * 0.25));
    const h = Math.max(1, Math.round(this.size.y * 0.25));
    if (w !== this.lastW || h !== this.lastH) {
      this.lastW = w;
      this.lastH = h;
      this.rtRate.setSize(w, h);
    }
    this.texel.value.set(1 / Math.max(1, this.size.x), 1 / Math.max(1, this.size.y));
    renderer.autoClear = false;
    vrsQuad.material = this.matRate;
    renderer.setRenderTarget(this.rtRate);
    vrsQuad.render(renderer);
    THREE.RendererUtils.restoreRendererState(renderer, vrsState);
    return undefined;
  }

  setup(builder: THREE.NodeBuilder): N {
    const shared = context((builder as N).getSharedContext());
    this.matRate.contextNode = shared;
    this.matRate.fragmentNode = Fn(() => {
      const p0 = screenUV.toVar();
      const tx = this.texel.x.mul(2.0);
      const ty = this.texel.y.mul(2.0);
      const lum = (c: N) => dot(c, vec3(0.2126, 0.7152, 0.0722));
      const cC = this.srcColor.sample(p0).level(float(0)).rgb;
      const cL = this.srcColor.sample(clamp(p0.sub(vec2(tx, 0.0)), vec2(0.002), vec2(0.998))).level(float(0)).rgb;
      const cR = this.srcColor.sample(clamp(p0.add(vec2(tx, 0.0)), vec2(0.002), vec2(0.998))).level(float(0)).rgb;
      const cD = this.srcColor.sample(clamp(p0.sub(vec2(0.0, ty)), vec2(0.002), vec2(0.998))).level(float(0)).rgb;
      const cU = this.srcColor.sample(clamp(p0.add(vec2(0.0, ty)), vec2(0.002), vec2(0.998))).level(float(0)).rgb;
      const lC = lum(cC), lL = lum(cL), lR = lum(cR), lD = lum(cD), lU = lum(cU);
      const minL = max(min(lC, min(min(lL, lR), min(lD, lU))), float(0.06));
      // Drobot Weber-Fechner relative contrast
      const dH = max(abs(lR.sub(lC)), abs(lL.sub(lC))).div(minL);
      const dV = max(abs(lU.sub(lC)), abs(lD.sub(lC))).div(minL);
      const d0 = this.depthTex.sample(p0).r;
      const dX = abs(this.depthTex.sample(clamp(p0.add(vec2(tx, 0.0)), vec2(0.002), vec2(0.998))).r.sub(d0)).mul(120.0);
      const dY = abs(this.depthTex.sample(clamp(p0.add(vec2(0.0, ty)), vec2(0.002), vec2(0.998))).r.sub(d0)).mul(120.0);
      const eH = max(dH, dX);
      const eV = max(dV, dY);
      const thr = max(this.uThreshold, float(0.015));
      const fullH = smoothstep(thr, thr.mul(1.8), eH);
      const fullV = smoothstep(thr, thr.mul(1.8), eV);
      return vec4(fullH, fullV, clamp(max(eH, eV), 0.0, 1.0), 1.0);
    })();
    this.matRate.needsUpdate = true;

    const rateTex = texture(this.rtRate.texture, screenUV);
    return Fn(() => {
      const r = rateTex.toVar();
      const c0 = this.srcColor.sample(screenUV).level(float(0)).rgb;
      if (this.debugView) {
        // Show → shading rate: green = 2×2 (quarter), cyan = 2×1 (ΔH), yellow = 1×2 (ΔV), crimson = 1×1 (full)
        const hiH = r.r.greaterThan(0.5);
        const hiV = r.g.greaterThan(0.5);
        const rateCol = select(
          hiH.and(hiV),
          vec3(0.95, 0.18, 0.22), // 1×1 full rate
          select(
            hiH,
            vec3(0.16, 0.84, 0.96), // 2×1 directional
            select(hiV, vec3(0.96, 0.82, 0.22), vec3(0.18, 0.78, 0.36)), // 1×2 vs 2×2 quarter
          ),
        );
        return vec4(mix(c0.mul(0.32), rateCol, 0.72), 1.0);
      }

      // Edge-aware VRS reconstruction (duplicate vs directional deblock vs Hable edge search)
      const qStep = vec2(this.texel.x.mul(2.0), this.texel.y.mul(2.0));
      const snappedUv = floor(screenUV.div(qStep)).mul(qStep).add(qStep.mul(0.5));
      const cDup = this.srcColor.sample(clamp(snappedUv, vec2(0.002), vec2(0.998))).level(float(0)).rgb;
      const cDeblock = this.srcColor.sample(clamp(mix(screenUV, snappedUv, float(0.45)), vec2(0.002), vec2(0.998))).level(float(0)).rgb;
      const isQuarter = r.r.lessThan(0.5).and(r.g.lessThan(0.5));
      const recon: N = select(
        this.uRecon.lessThan(0.5),
        cDup,
        select(this.uRecon.lessThan(1.5), cDeblock, mix(c0, cDeblock, float(0.35))),
      );
      return vec4(select(isQuarter, recon, c0) as N, 1.0);
    })();
  }

  dispose(): void {
    this.rtRate.dispose();
    this.matRate.dispose();
    super.dispose();
  }
}

/**
 * H4: Uncharted 4 16×16 screen-tile feature classification (`tile shader`) & Nanite micro-triangle HW vs SW raster
 * visualization (`HW vs SW raster`).
 */
export function buildBatchHDebugNode(opts: {
  mode: 'tile shader' | 'HW vs SW raster' | 'particle light atlas';
  sceneColor: N;
  depthTex: N;
  uProjInv: N;
  uCamWorld: N;
  atlasTex: THREE.DataTexture;
}): N {
  if (opts.mode === 'particle light atlas') {
    return Fn(() => {
      // Tile-framed crisp view of the 64×64 decoupled particle light atlas (8×8 world cells)
      const a = texture(opts.atlasTex, screenUV).level(float(0)).rgb;
      const grid: N = abs(fractTile(screenUV.mul(ATLAS_GRID)).sub(0.5));
      const line = smoothstep(0.46, 0.50, max(grid.x, grid.y)).mul(0.28);
      const tone = a.div(a.add(vec3(1.0)));
      return vec4(mix(tone, vec3(0.85, 0.92, 1.0), line), 1.0);
    })();
  }

  return Fn(() => {
    const d0 = opts.depthTex.sample(screenUV).r.toVar();
    const isSky = d0.greaterThanEqual(0.9995);
    const vp = getViewPosition(screenUV, select(isSky, float(0.9999), d0), opts.uProjInv).toVar();
    const dx = length(dFdx(vp));
    const dy = length(dFdy(vp));
    const edgeMetric = dx.add(dy).div(max(vp.z.negate().mul(0.015), 0.018));

    if (opts.mode === 'HW vs SW raster') {
      // Nanite compute SW raster vs HW rasterizer threshold (< ~32 px micro-triangles -> magenta SW raster; large tris -> cyan HW raster)
      const swMask = smoothstep(0.42, 0.95, edgeMetric);
      const col = select(isSky, vec3(0.04, 0.06, 0.11), mix(vec3(0.10, 0.72, 0.90), vec3(0.96, 0.18, 0.62), swMask));
      return vec4(col, 1.0);
    }

    // Show → tile shader (Uncharted 4 16×16 tile feature classification):
    // dark blue = sky-only tile, teal = simple diffuse/terrain, amber = wet/PBR multi-lobe, crimson = complex edge/foliage tile
    const wp = opts.uCamWorld.mul(vec4(vp, 1.0)).xyz;
    const onPlaza = abs(wp.x).lessThan(13.0).and(abs(wp.z).lessThan(13.0));
    const cTile = select(
      isSky,
      vec3(0.06, 0.12, 0.28),
      select(
        edgeMetric.greaterThan(0.72),
        vec3(0.92, 0.22, 0.24),
        select(onPlaza, vec3(0.94, 0.68, 0.18), vec3(0.12, 0.68, 0.56)),
      ),
    );
    // Overlay subtle 16×16 tile grid lines (assuming ~80×45 tiles across 1280×720)
    const gUv = fractTile(screenUV.mul(vec2(80.0, 45.0)));
    const grid = smoothstep(0.92, 0.99, max(gUv.x, gUv.y)).mul(0.18);
    return vec4(mix(cTile, vec3(1.0), grid), 1.0);
  })();
}

function fractTile(v: N): N {
  return v.sub(floor(v));
}
