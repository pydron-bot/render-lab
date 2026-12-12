/**
 * v1.4.0: Virtual Shadow Maps (UE5-style Paged Clipmap Shadow Atlas).
 *
 * Packs 4 concentric shadow clipmap tiers × 2×2 cached physical pages (16 pages of 512×512 = 2048×2048 HalfFloat
 * linear-depth atlas):
 *  - Tier 0: 36 m span (3.5 cm/texel) — razor-sharp plaza & colonnade shadows
 *  - Tier 1: 84 m span (8.2 cm/texel) — shoreline & surrounding trees
 *  - Tier 2: 196 m span (19 cm/texel) — lake basin & forest ring
 *  - Tier 3: 440 m span (43 cm/texel) — distant valley hills
 *
 * Each page snaps to light-space page multiples (zero shadow-texel crawl!) and caches until the camera shifts
 * across a page boundary or the sun moves > 0.15° — costing **0 shadow draws on steady frames** (capped at 2 dirty
 * pages/frame while moving). Supports rotated 5-tap PCF + `Show → VSM shadow pages` diagnostic overlay.
 */
import * as THREE from 'three/webgpu';
import {
  clamp, cos, dot, float, floor, Fn, fract, If, max, min, mix, positionGeometry, positionWorld, select, sin,
  smoothstep, texture, uniform, vec2, vec3, vec4,
} from 'three/tsl';
import { holdShadows, NO_DEPTH, TRANSMISSIVE } from './world';

type N = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const ATLAS_SZ = 2048;
const PAGE_PX = 512;
const TIERS = 4;
const PAGES_PER_TIER = 4; // 2×2 pages per clipmap tier
const TOTAL_PAGES = TIERS * PAGES_PER_TIER; // 16 pages in a 4×4 atlas
const TIER_SPANS = [36, 84, 196, 440] as const; // full width (m) of each 2×2 tier
const LIGHT_RANGE = 240; // light-space near..far depth range (m)
const MAX_BAKES_PER_FRAME = 4;

export interface VirtualShadowMap {
  readonly atlasTex: THREE.Texture;
  readonly uEnabled: N & { value: number };
  /** 4 light-space view-projection matrices (one per clipmap tier, mapping world pos → [0..1]² UV & [0..1] depth). */
  readonly uTierMats: (N & { value: THREE.Matrix4 })[];
  /** Number of cached pages rendered on the latest frame (0 on steady frames!). */
  pagesBakedThisFrame: number;
  invalidateAll(): void;
  update(renderer: THREE.WebGPURenderer, scene: THREE.Scene, camera: THREE.Camera, sunDir: THREE.Vector3, opts: {
    enabled: boolean;
    night: number;
    hide?: THREE.Object3D[];
  }): void;
  /** Evaluate rotated 5-tap PCF VSM visibility ∈ [0..1] (or color-coded page debug view) in TSL for `post.ts`. */
  evalShadow(params: {
    wp: N;
    worldN: N;
    sunDir: N;
    screenUv: N;
    debugView: boolean;
  }): N;
  dispose(): void;
}

export function buildVirtualShadowMap(): VirtualShadowMap {
  // Color target stores linear light-space depth [0..1] in R (FloatType/HalfFloatType) with hardware depth buffer for Z-test!
  const rt = new THREE.RenderTarget(ATLAS_SZ, ATLAS_SZ, {
    type: THREE.HalfFloatType,
    depthBuffer: true,
    stencilBuffer: false,
  });
  rt.texture.minFilter = THREE.NearestFilter;
  rt.texture.magFilter = THREE.NearestFilter;
  rt.texture.generateMipmaps = false;
  rt.texture.name = 'VSM paged shadow atlas 2048';

  const uEnabled = uniform(0);
  const uLightView = uniform(new THREE.Matrix4());
  const uLightOriginZ = uniform(0);
  const uTierMats = Array.from({ length: TIERS }, () => uniform(new THREE.Matrix4()));

  // Scissor-respecting sub-tile clear quad: in WebGPU, `autoClear = true` (`loadOp: 'clear'`) ignores scissor rects
  // and wipes the entire 2048² atlas! Drawing a far-plane quad clears ONLY the 512² color+depth sub-tile!
  const clearMat = new THREE.NodeMaterial();
  clearMat.depthTest = true;
  clearMat.depthFunc = THREE.AlwaysDepth;
  clearMat.depthWrite = true;
  clearMat.side = THREE.DoubleSide;
  clearMat.vertexNode = vec4(positionGeometry.xy, float(1.0), float(1.0));
  clearMat.fragmentNode = vec4(1.0, 1.0, 1.0, 1.0);
  const clearQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), clearMat);
  clearQuad.frustumCulled = false;
  const clearScene = new THREE.Scene();
  clearScene.add(clearQuad);
  const clearCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 2);

  // Unlit linear-depth override material (`lights = false` prevents shadow recursion per Guardrail #2!)
  const depthMat = new THREE.MeshBasicNodeMaterial();
  depthMat.lights = false;
  depthMat.side = THREE.DoubleSide;
  depthMat.colorNode = Fn(() => {
    const lv = uLightView.mul(vec4(positionWorld, 1.0));
    // Light camera looks down -Z, so depth ∈ [0, LIGHT_RANGE] is -lv.z
    const zNorm = clamp(lv.z.negate().sub(uLightOriginZ).div(LIGHT_RANGE), 0.0, 1.0);
    return vec4(zNorm, zNorm, zNorm, 1.0);
  })();

  const lightCam = new THREE.OrthographicCamera(-10, 10, 10, -10, 0.5, LIGHT_RANGE);
  lightCam.layers.enableAll();
  lightCam.layers.disable(NO_DEPTH);
  lightCam.layers.disable(TRANSMISSIVE);

  interface PageCache {
    tier: number;
    qx: number; // 0 or 1 within tier's 2×2 grid
    qz: number; // 0 or 1
    tileX: number; // 0..3 in atlas
    tileY: number; // 0..3 in atlas
    keyX: number;
    keyZ: number;
    dirty: boolean;
  }

  // Atlas layout: Tier 0 = (0..1, 0..1), Tier 1 = (2..3, 0..1), Tier 2 = (0..1, 2..3), Tier 3 = (2..3, 2..3)
  const pages: PageCache[] = [];
  for (let tier = 0; tier < TIERS; tier++) {
    const baseTx = (tier & 1) * 2;
    const baseTy = (tier >> 1) * 2;
    for (let qz = 0; qz < 2; qz++) {
      for (let qx = 0; qx < 2; qx++) {
        pages.push({
          tier, qx, qz,
          tileX: baseTx + qx,
          tileY: baseTy + qz,
          keyX: 1e9, keyZ: 1e9,
          dirty: true,
        });
      }
    }
  }

  const lastSun = new THREE.Vector3(9, 9, 9);
  const upVec = new THREE.Vector3(0, 1, 0);
  const altUp = new THREE.Vector3(0, 0, 1);
  const lightX = new THREE.Vector3();
  const lightY = new THREE.Vector3();
  const lightZ = new THREE.Vector3();
  const fwd = new THREE.Vector3();
  const focus = new THREE.Vector3();
  const tmpOrigin = new THREE.Vector3();
  const baseView = new THREE.Matrix4();
  const tierCenterX = [0, 0, 0, 0];
  const tierCenterY = [0, 0, 0, 0];

  const vsm: VirtualShadowMap = {
    atlasTex: rt.texture,
    uEnabled,
    uTierMats,
    pagesBakedThisFrame: 0,
    invalidateAll() {
      for (const p of pages) p.dirty = true;
    },
    update(renderer, scene, camera, sunDir, opts) {
      uEnabled.value = opts.enabled ? 1 : 0;
      vsm.pagesBakedThisFrame = 0;
      if (!opts.enabled || opts.night > 0.65 || sunDir.y < 0.01) return;

      // Build stable orthonormal sun basis (Z points toward sun, camera looks down -Z)
      lightZ.copy(sunDir).normalize();
      const refUp = Math.abs(lightZ.y) > 0.96 ? altUp : upVec;
      lightX.crossVectors(refUp, lightZ).normalize();
      lightY.crossVectors(lightZ, lightX).normalize();

      // Invalidate all pages if sun angle moved > ~0.15°
      if (lightZ.distanceTo(lastSun) > 0.0026) {
        lastSun.copy(lightZ);
        for (const p of pages) p.dirty = true;
      }

      // Compute camera-forward focus point in world space, projected onto the sun's XY plane
      camera.getWorldDirection(fwd);
      focus.copy(camera.position).addScaledVector(fwd, 12);
      focus.y = Math.max(0, Math.min(20, focus.y * 0.35));
      const fLx = focus.dot(lightX);
      const fLy = focus.dot(lightY);

      // Update each tier's snapped center (snapped to half-tier page size so pages stay 100% cacheable!)
      for (let t = 0; t < TIERS; t++) {
        const halfSpan = TIER_SPANS[t] * 0.5;
        const pageWorld = halfSpan; // each quadrant page is halfSpan × halfSpan
        const snapX = Math.round(fLx / pageWorld) * pageWorld;
        const snapY = Math.round(fLy / pageWorld) * pageWorld;
        tierCenterX[t] = snapX;
        tierCenterY[t] = snapY;

        // Build tier matrix mapping world pos → (u ∈ [0..1], v ∈ [0..1], zNorm ∈ [0..1])
        // Center of tier in world space (placed LIGHT_RANGE*0.5 toward sun so near=0..LIGHT_RANGE covers valley)
        const baseZ = focus.dot(lightZ) + LIGHT_RANGE * 0.5;
        // Matrix rows: x -> (dot(p, lightX) - (snapX - halfSpan)) / TIER_SPANS[t]
        //              y -> (dot(p, lightY) - (snapY - halfSpan)) / TIER_SPANS[t]
        //              z -> (baseZ - dot(p, lightZ)) / LIGHT_RANGE
        const invS = 1 / TIER_SPANS[t];
        const invR = 1 / LIGHT_RANGE;
        const ox = -(snapX - halfSpan) * invS;
        const oy = -(snapY - halfSpan) * invS;
        const oz = baseZ * invR;
        uTierMats[t].value.set(
          lightX.x * invS, lightX.y * invS, lightX.z * invS, ox,
          lightY.x * invS, lightY.y * invS, lightY.z * invS, oy,
          -lightZ.x * invR, -lightZ.y * invR, -lightZ.z * invR, oz,
          0, 0, 0, 1,
        );

        // Mark any quadrant whose snapped page coordinate shifted as dirty
        for (let i = 0; i < PAGES_PER_TIER; i++) {
          const p = pages[t * PAGES_PER_TIER + i];
          const kx = Math.round(snapX / pageWorld) + p.qx;
          const ky = Math.round(snapY / pageWorld) + p.qz;
          if (p.keyX !== kx || p.keyZ !== ky) {
            p.keyX = kx;
            p.keyZ = ky;
            p.dirty = true;
          }
        }
      }

      // Collect dirty pages (prioritize near Tier 0 first, capped per frame for smooth latency)
      const queue: PageCache[] = [];
      for (const p of pages) {
        if (p.dirty) {
          queue.push(p);
          if (queue.length >= MAX_BAKES_PER_FRAME) break;
        }
      }
      if (queue.length === 0) return;

      // Render dirty pages into their 512×512 atlas tiles with shadows held & override material!
      const undoShadows = holdShadows(scene);
      const hidden: [THREE.Object3D, boolean][] = [];
      if (opts.hide) {
        for (const o of opts.hide) {
          if (o.visible) { hidden.push([o, true]); o.visible = false; }
        }
      }
      const prevTarget = renderer.getRenderTarget();
      const prevAuto = renderer.autoClear;
      const prevScissor = renderer.getScissorTest();
      const prevOverride = scene.overrideMaterial;
      const prevClearCol = new THREE.Color();
      renderer.getClearColor(prevClearCol);
      const prevClearAlpha = renderer.getClearAlpha();

      scene.overrideMaterial = depthMat;
      renderer.setRenderTarget(rt);
      renderer.autoClear = false;

      // Base view matrix aligned to sun basis
      const baseZ = focus.dot(lightZ) + LIGHT_RANGE * 0.5;
      try {
        for (const p of queue) {
          const halfSpan = TIER_SPANS[p.tier] * 0.5;
          const pageW = halfSpan;
          const cx = tierCenterX[p.tier] - halfSpan + (p.qx + 0.5) * pageW;
          const cy = tierCenterY[p.tier] - halfSpan + (p.qz + 0.5) * pageW;

          tmpOrigin.set(0, 0, 0)
            .addScaledVector(lightX, cx)
            .addScaledVector(lightY, cy)
            .addScaledVector(lightZ, baseZ);

          lightCam.position.copy(tmpOrigin);
          lightCam.up.copy(lightY);
          lightCam.lookAt(
            tmpOrigin.x - lightZ.x * 10,
            tmpOrigin.y - lightZ.y * 10,
            tmpOrigin.z - lightZ.z * 10,
          );
          lightCam.left = -pageW * 0.5;
          lightCam.right = pageW * 0.5;
          lightCam.top = pageW * 0.5;
          lightCam.bottom = -pageW * 0.5;
          lightCam.near = 0.5;
          lightCam.far = LIGHT_RANGE;
          lightCam.updateMatrixWorld();
          lightCam.updateProjectionMatrix();

          baseView.copy(lightCam.matrixWorldInverse);
          uLightView.value.copy(baseView);
          uLightOriginZ.value = 0;

          const vpX = p.tileX * PAGE_PX;
          const vpY = p.tileY * PAGE_PX;
          rt.viewport.set(vpX, vpY, PAGE_PX, PAGE_PX);
          rt.scissor.set(vpX, vpY, PAGE_PX, PAGE_PX);
          rt.scissorTest = true;
          renderer.setScissorTest(true);
          // Clear ONLY this 512² page (color=1.0, depth=1.0) without wiping cached neighbor pages!
          renderer.render(clearScene, clearCam);
          renderer.render(scene, lightCam);
          p.dirty = false;
          vsm.pagesBakedThisFrame++;
        }
      } finally {
        rt.scissorTest = false;
        rt.viewport.set(0, 0, ATLAS_SZ, ATLAS_SZ);
        rt.scissor.set(0, 0, ATLAS_SZ, ATLAS_SZ);
        scene.overrideMaterial = prevOverride;
        renderer.setClearColor(prevClearCol, prevClearAlpha);
        renderer.setScissorTest(prevScissor);
        renderer.setRenderTarget(prevTarget);
        renderer.autoClear = prevAuto;
        for (const [o] of hidden) o.visible = true;
        undoShadows();
      }
    },
    evalShadow({ wp, worldN, sunDir, screenUv, debugView }) {
      return Fn(() => {
        const Nn = worldN;
        const ndl = max(dot(Nn, sunDir), 0.0).toVar();
        // Normal-offset bias prevents self-shadowing acne across all 4 tiers
        const biasWp = wp.add(Nn.mul(0.11)).toVar();

        // Pick finest tier containing biasWp inside [0.03..0.97]²
        const chosenUv = vec2(0.0).toVar();
        const chosenZ = float(0.0).toVar();
        const chosenTier = float(-1.0).toVar();
        const chosenTile = vec2(0.0).toVar();
        chosenTier.assign(float(-1.0));

        for (let t = 0; t < TIERS; t++) {
          const lp = uTierMats[t].mul(vec4(biasWp, 1.0)).xyz.toVar();
          const inT = lp.x.greaterThan(0.025).and(lp.x.lessThan(0.975))
            .and(lp.y.greaterThan(0.025)).and(lp.y.lessThan(0.975))
            .and(lp.z.greaterThan(0.002)).and(lp.z.lessThan(0.995));
          If(chosenTier.lessThan(0.0).and(inT), () => {
            chosenTier.assign(float(t));
            chosenUv.assign(lp.xy);
            chosenZ.assign(lp.z);
            chosenTile.assign(vec2(float((t & 1) * 2), float((t >> 1) * 2)));
          });
        }

        if (debugView) {
          // Show → VSM shadow pages: Emerald = Tier 0 (3.5 cm), Cyan = Tier 1 (8 cm), Gold = Tier 2 (19 cm), Coral = Tier 3 (43 cm)
          const pageLoc = fract(chosenUv.mul(2.0));
          const edge = min(min(pageLoc.x, float(1.0).sub(pageLoc.x)), min(pageLoc.y, float(1.0).sub(pageLoc.y)));
          const grid = float(1.0).sub(smoothstep(0.0, 0.018, edge));
          const col = select(
            chosenTier.lessThan(0.0), vec3(0.14, 0.14, 0.18),
            select(chosenTier.lessThan(0.5), vec3(0.10, 0.84, 0.42),
              select(chosenTier.lessThan(1.5), vec3(0.14, 0.72, 0.96),
                select(chosenTier.lessThan(2.5), vec3(0.96, 0.74, 0.16), vec3(0.95, 0.34, 0.24)))),
          );
          return vec4(mix(col, vec3(1.0), grid.mul(0.8)), 1.0);
        }

        const vis = float(1.0).toVar();
        vis.assign(float(1.0));
        If(chosenTier.greaterThanEqual(0.0).and(ndl.greaterThan(0.005)), () => {
          // Map tier UV ∈ [0..1]² into its 2×2 quadrant of the 4×4 atlas (respecting WebGPU/WebGL RT Y orientation!)
          const qx = floor(chosenUv.x.mul(2.0));
          const qy = floor(chosenUv.y.mul(2.0));
          const loc = fract(chosenUv.mul(2.0)).toVar();
          // Inset 2 px inside each 512² page so 5-tap PCF never crosses a page gutter!
          const pageBase = vec2(chosenTile.x.add(qx), chosenTile.y.add(qy)).mul(0.25);
          const inset = 2.0 / ATLAS_SZ;
          const usable = (PAGE_PX - 4.0) / ATLAS_SZ;
          const centerAtlasUv = vec2(
            pageBase.x.add(inset).add(loc.x.mul(usable)),
            pageBase.y.add(inset).add(float(1.0).sub(loc.y).mul(usable)),
          ).toVar();

          // Rotated 5-tap Poisson PCF kernel
          const px = screenUv.mul(vec2(1280.0, 720.0));
          const ang = fract(float(52.9829189).mul(fract(dot(px, vec2(0.06711056, 0.00583715))))).mul(6.2831853);
          const ca = cos(ang).toVar(), sa = sin(ang).toVar();
          const rad = float(1.45 / ATLAS_SZ);
          const bias = float(0.0018).add(chosenTier.mul(0.0012)).toVar();
          const minUv = pageBase.add(inset);
          const maxUv = pageBase.add(0.25 - inset);

          const acc = float(0.0).toVar();
          const taps: [number, number][] = [[0, 0], [1, 0], [-0.5, 0.866], [-0.5, -0.866], [0.4, -0.6]];
          for (const [ox, oy] of taps) {
            const rx = float(ox).mul(ca).sub(float(oy).mul(sa)).mul(rad);
            const ry = float(ox).mul(sa).add(float(oy).mul(ca)).mul(rad);
            const suv = clamp(centerAtlasUv.add(vec2(rx, ry)), minUv, maxUv);
            const mapZ = texture(rt.texture, suv).level(float(0)).r;
            acc.addAssign(select(chosenZ.sub(bias).lessThan(mapZ), float(1.0), float(0.0)));
          }
          vis.assign(acc.mul(0.2));
        });

        return vec4(vis, vis, vis, 1.0);
      })();
    },
    dispose() {
      rt.dispose();
      depthMat.dispose();
      clearQuad.geometry.dispose();
      clearMat.dispose();
    },
  };

  return vsm;
}
