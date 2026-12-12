/**
 * D6: 3-Tier Terrain Virtual Texture Clipmap (CoD Large-Scale Terrain adapted for WebGPU + WebGL 2).
 *
 * Packs three seamless terrain detail tiers into a single `2048×1024` RGBA8 page atlas (8 MB, zero extra bindings):
 *  - **Tier 0 (Near)**: `96` dynamic `128×128` pages (4 px border gutter, `16 m × 16 m` = `0.13 m/texel`), prioritized
 *    forward along the camera's look direction and skipping deep submerged lakebed pages.
 *  - **Tier 1 (Mid)**: `512×512` rolling clipmap (`320 m × 320 m` = `0.625 m/texel`) shifted ahead of the camera and
 *    re-baked lazily only when the camera moves `>= 32 m` (0 ms steady state).
 *  - **Tier 2 (Far)**: `512×512` whole-valley fallback (`1400 m` = `2.73 m/texel`, baked once).
 * A `32×32` nearest-filtered indirection table maps `[-256, +256]²` to resident Tier 0 slots while 4-tap bilinear
 * residency checks smoothly feather Tier 0 → Tier 1 → Tier 2 with zero rectangular page seams.
 */
import * as THREE from 'three/webgpu';
import {
  clamp, float, Fn, If, int, max, mix, positionGeometry, smoothstep, texture, uniform, varying, vec2, vec3, vec4,
} from 'three/tsl';
import { fxNoise } from './shaderfx';
import type { PbrLibrary } from './pbr-textures';
import { TERRAIN_HALF, TERRAIN_SIZE, type TerrainMaps } from './terrain-lod';
import { LAKE } from './world';

type N = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export const VT_ATLAS_W = 2048;
export const VT_ATLAS_H = 1024;
const PAGE_PX = 128;
const BORDER_PX = 4;
const USABLE_PX = PAGE_PX - BORDER_PX * 2; // 120 px inner usable area (4 px gutter on all sides)
const COLS_W = VT_ATLAS_W / PAGE_PX;       // 16 columns across 2048 px
const ROWS_H = VT_ATLAS_H / PAGE_PX;       // 8 rows across 1024 px
const MAX_SLOTS = 96;                      // 64 slots in left 1024×1024 + 32 slots in bottom-right 1024×512
export const VT_GRID = 32;                 // 32×32 virtual page grid covering 512 m × 512 m around origin
export const VT_PAGE_WORLD = 16;           // 16 m × 16 m per virtual page (13.3 cm/texel)
export const VT_WORLD_SPAN = VT_GRID * VT_PAGE_WORLD; // 512 m
export const VT_WORLD_HALF = VT_WORLD_SPAN * 0.5;     // 256 m

// Tier 1 (Mid rolling clipmap) & Tier 2 (Far whole-valley fallback) occupy the top-right 1024×512 of the same atlas.
const MID_X = 1024;
const MID_Y = 0;
const MID_SZ = 512;
const MID_BORDER_PX = 2;
const MID_USABLE_PX = MID_SZ - MID_BORDER_PX * 2; // 508 px usable inner window
export const VT_MID_SPAN = 320;                   // 320 m × 320 m rolling window (0.625 m/texel)
const MID_SNAP = 16;
const MID_REBAKE_DIST = 32;

const FALLBACK_X = 1536;
const FALLBACK_Y = 0;
const FALLBACK_SZ = 512;

const MAX_PAGES_PER_FRAME = 8;

/** Map slot index `0..95` to `(sx, sy)` tile coordinates on the `16×8` grid without overlapping Mid/Far (`sx>=8, sy<4`). */
function slotCoords(slotIdx: number): [number, number] {
  if (slotIdx < 64) return [slotIdx % 8, Math.floor(slotIdx / 8)];
  const k = slotIdx - 64;
  return [8 + (k % 8), 4 + Math.floor(k / 8)];
}

const TERRAIN_DECALS: readonly [number, number, number, number, number][] = [
  [14.2, 19.6, 2.8, 0.7, 0.85],
  [17.5, 23.2, 2.5, 2.6, 0.80],
  [25.5, 29.8, 2.6, 4.1, 0.78],
  [-12.6, 8.2, 2.4, 1.5, 0.82],
];

const heightReveal = (weight: N, detailH: N, sharpness: number) =>
  clamp(detailH.mul(sharpness).add(weight.mul(1 + sharpness)).sub(sharpness), 0.0, 1.0);

export interface TerrainVT {
  /** 2048×1024 RGBA8 atlas: RGB = linear blended terrain albedo, A = roughness. */
  atlasTex: THREE.Texture;
  /** 32×32 RGBA8 nearest indirection table: R = (sx+0.5)/16, G = (sy+0.5)/8, B = recency, A = resident (0 or 1). */
  indirTex: THREE.DataTexture;
  /** World-space rectangle `(minX, minZ, span, span)` of the active `512×512` Mid-Range rolling clipmap. */
  uMidRect: N & { value: THREE.Vector4 };
  /** 1 = terrain fragment shader reads virtual texture; 0 = direct multi-layer evaluation. */
  uEnabled: N & { value: number };
  /** 1 = `Show → terrain VT pages` debug overlay (cached page grid, borders, residency heat). */
  uDebug: N & { value: number };
  /** Number of resident pages currently cached in the 96-slot atlas. */
  residentCount: number;
  /** Pages baked on the most recent frame (0 once converged). */
  bakedThisFrame: number;
  /** Stream up to 8 dirty pages per frame ahead of the camera; updates Mid clipmap lazily & bakes Far once. */
  update(renderer: THREE.WebGPURenderer, camera: THREE.Camera, enabled: boolean, debug: boolean): void;
  /** Invalidate all pages overlapping a world rectangle (e.g. when mud/decals change). */
  invalidateWorldRect(minX: number, minZ: number, maxX: number, maxZ: number): void;
  /** Force all cached pages, Mid clipmap & Far fallback to re-bake (called when PBR textures finish loading). */
  invalidateAll(): void;
  dispose(): void;
}

export function buildTerrainVT(pbr: PbrLibrary, maps: TerrainMaps): TerrainVT {
  const rt = new THREE.RenderTarget(VT_ATLAS_W, VT_ATLAS_H, {
    type: THREE.UnsignedByteType,
    depthBuffer: false,
    stencilBuffer: false,
  });
  // Disable mipmaps on the tiled page atlas so bilinear filtering never bleeds across page gutters.
  rt.texture.minFilter = THREE.LinearFilter;
  rt.texture.magFilter = THREE.LinearFilter;
  rt.texture.generateMipmaps = false;
  rt.texture.colorSpace = THREE.LinearSRGBColorSpace;
  rt.texture.name = 'terrain VT atlas';

  const indirData = new Uint8Array(VT_GRID * VT_GRID * 4);
  const indirTex = new THREE.DataTexture(indirData, VT_GRID, VT_GRID, THREE.RGBAFormat, THREE.UnsignedByteType);
  indirTex.wrapS = indirTex.wrapT = THREE.ClampToEdgeWrapping;
  indirTex.minFilter = indirTex.magFilter = THREE.NearestFilter;
  indirTex.generateMipmaps = false;
  indirTex.needsUpdate = true;
  indirTex.name = 'terrain VT indirection';

  const uEnabled = uniform(0);
  const uDebug = uniform(0);
  const uMidRect = uniform(new THREE.Vector4(-VT_MID_SPAN * 0.5, -VT_MID_SPAN * 0.5, VT_MID_SPAN, VT_MID_SPAN));

  // ---- Unlit GPU page baker (renders a single 128×128 page or the 256×256 whole-valley fallback per call)
  const uPageRect = uniform(new THREE.Vector4(-TERRAIN_HALF, -TERRAIN_HALF, TERRAIN_SIZE, TERRAIN_SIZE));
  const uPageMip = uniform(0); // 0 = high-res page, 3 = valley fallback mip
  const uDecalsOn = uniform(1);

  const bakeMat = new THREE.NodeMaterial();
  bakeMat.depthTest = false;
  bakeMat.depthWrite = false;
  bakeMat.side = THREE.DoubleSide;

  // Map plane [-1..1]² to top-down UV [0..1]² matching Three r186 RenderTarget orientation on WebGPU & WebGL 2.
  const vTileUv = varying(vec2(positionGeometry.x.mul(0.5).add(0.5), float(0.5).sub(positionGeometry.y.mul(0.5))), 'vVtUv');
  bakeMat.vertexNode = vec4(positionGeometry.xy, 0, 1);

  bakeMat.fragmentNode = Fn(() => {
    const wx = uPageRect.x.add(vTileUv.x.mul(uPageRect.z)).toVar();
    const wz = uPageRect.y.add(vTileUv.y.mul(uPageRect.w)).toVar();
    const wpXZ = vec2(wx, wz).toVar();
    const mapUv = clamp(wpXZ.add(TERRAIN_HALF).div(TERRAIN_SIZE), 0.0, 1.0);
    const bio = texture(maps.biomeTex, mapUv).level(float(0));

    const nBorder = fxNoise(wpXZ.mul(0.14)).sub(0.5).mul(0.32)
      .add(fxNoise(wpXZ.mul(0.42).add(19.3)).sub(0.5).mul(0.14)).toVar();
    const wAlpine = clamp(bio.x.add(nBorder.mul(smoothstep(0.0, 0.25, bio.x.mul(float(1).sub(bio.x)).mul(4)))), 0.0, 1.0).toVar();
    const wSand = clamp(bio.y.add(nBorder.mul(0.65).mul(smoothstep(0.0, 0.2, bio.y.mul(float(1).sub(bio.y)).mul(4)))), 0.0, 1.0).toVar();
    const wRock = clamp(bio.z.add(nBorder.mul(0.55).mul(smoothstep(0.0, 0.2, bio.z.mul(float(1).sub(bio.z)).mul(4)))), 0.0, 1.0).toVar();
    const wMud = clamp(bio.w, 0.0, 1.0).toVar();

    const uvTile = wpXZ.mul(0.22);
    const mip = uPageMip;
    const gAlb = texture(pbr.terrainArray.albedo, uvTile).depth(int(0)).level(mip).rgb;
    const gHra = texture(pbr.terrainArray.hra, uvTile).depth(int(0)).level(mip);
    const finAlb = gAlb.toVar();
    const finH = gHra.r.toVar();
    const finRough = gHra.b.toVar();

    If(wAlpine.greaterThan(0.01), () => {
      const aAlb = texture(pbr.terrainArray.albedo, uvTile).depth(int(1)).level(mip).rgb;
      const aHra = texture(pbr.terrainArray.hra, uvTile).depth(int(1)).level(mip);
      const b = heightReveal(wAlpine, aHra.r, 1.6).toVar();
      const rim = b.mul(float(1).sub(b)).mul(4.0);
      finAlb.assign(mix(finAlb, aAlb, b).mul(float(1).sub(rim.mul(0.08))));
      finH.assign(mix(finH, aHra.r, b));
      finRough.assign(mix(finRough, aHra.b, b));
    });

    If(wSand.greaterThan(0.01), () => {
      const sAlb = texture(pbr.terrainArray.albedo, uvTile.mul(1.25)).depth(int(2)).level(mip).rgb;
      const sHra = texture(pbr.terrainArray.hra, uvTile.mul(1.25)).depth(int(2)).level(mip);
      const b = heightReveal(wSand, sHra.r, 1.85).toVar();
      const rim = b.mul(float(1).sub(b)).mul(4.0);
      finAlb.assign(mix(finAlb, sAlb, b).mul(float(1).sub(rim.mul(0.12))));
      finH.assign(mix(finH, sHra.r, b));
      finRough.assign(mix(finRough, sHra.b, b));
    });

    If(wRock.greaterThan(0.01), () => {
      const rAlb = texture(pbr.terrainArray.albedo, wpXZ.mul(0.16)).depth(int(3)).level(mip).rgb;
      const rHra = texture(pbr.terrainArray.hra, wpXZ.mul(0.16)).depth(int(3)).level(mip);
      const b = heightReveal(wRock, rHra.r, 1.9).toVar();
      finAlb.assign(mix(finAlb, rAlb, b));
      finH.assign(mix(finH, rHra.r, b));
      finRough.assign(mix(finRough, rHra.b, b));
    });

    If(wMud.greaterThan(0.01), () => {
      finAlb.assign(mix(finAlb, vec3(0.18, 0.16, 0.11), wMud.mul(0.72)));
      finRough.assign(mix(finRough, 0.55, wMud.mul(0.6)));
    });

    const macro = fxNoise(wpXZ.mul(0.014)).mul(0.65).add(fxNoise(wpXZ.mul(0.042).add(7.1)).mul(0.35));
    finAlb.mulAssign(mix(0.84, 1.14, macro));

    // Bake projected terrain moss decals straight into the VT pages (0 runtime decal cost when VT is on!)
    If(uDecalsOn.greaterThan(0.5), () => {
      for (const [cx, cz, rad, rot, str] of TERRAIN_DECALS) {
        const rel = wpXZ.sub(vec2(cx, cz)).toVar();
        If(rel.x.abs().lessThan(rad).and(rel.y.abs().lessThan(rad)), () => {
          const invD = 1 / (rad * 2);
          const c = Math.cos(rot), s = Math.sin(rot);
          const duv = vec2(rel.x.mul(c).sub(rel.y.mul(s)), rel.x.mul(s).add(rel.y.mul(c))).mul(invD).add(0.5);
          const smp = texture(pbr.decalMoss, duv).level(float(0));
          const rev = heightReveal(smp.a.mul(str), float(1).sub(finH), 1.55);
          const mask = rev.mul(smoothstep(0.04, 0.25, smp.a));
          finAlb.assign(mix(finAlb, smp.rgb, clamp(mask.mul(1.2), 0, 1)));
          finRough.assign(mix(finRough, 0.92, mask));
        });
      }
    });

    return vec4(finAlb, clamp(finRough, 0.15, 0.98));
  })();

  const bakeQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), bakeMat);
  bakeQuad.frustumCulled = false;
  const bakeScene = new THREE.Scene();
  bakeScene.add(bakeQuad);
  const bakeCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

  // ---- CPU LRU Page Cache State
  interface SlotState {
    gx: number;
    gz: number;
    dirty: boolean;
    lastUsed: number;
  }
  const slots: SlotState[] = Array.from({ length: MAX_SLOTS }, () => ({ gx: -1, gz: -1, dirty: true, lastUsed: 0 }));
  // Map virtual page index (gz * VT_GRID + gx) → slot index (-1 if uncached)
  const pageToSlot = new Int16Array(VT_GRID * VT_GRID).fill(-1);
  let frameTick = 1;
  let fallbackDirty = true;
  let midDirty = true;
  let midCenterX = 1e9;
  let midCenterZ = 1e9;
  let indirDirty = true;
  const tmpDir = new THREE.Vector3();

  pbr.ready.then(() => {
    vt.invalidateAll();
  });

  function writeIndir(gx: number, gz: number, slotIdx: number, age: number): void {
    const o = (gz * VT_GRID + gx) * 4;
    if (slotIdx < 0) {
      indirData[o] = 0; indirData[o + 1] = 0; indirData[o + 2] = 0; indirData[o + 3] = 0;
    } else {
      const [sx, sy] = slotCoords(slotIdx);
      indirData[o] = Math.round(((sx + 0.5) / COLS_W) * 255);
      indirData[o + 1] = Math.round(((sy + 0.5) / ROWS_H) * 255);
      indirData[o + 2] = Math.min(255, Math.max(20, age));
      indirData[o + 3] = 255;
    }
    indirDirty = true;
  }

  function renderSubTile(renderer: THREE.WebGPURenderer, vpX: number, vpY: number, vpW: number, vpH: number): void {
    rt.viewport.set(vpX, vpY, vpW, vpH);
    rt.scissor.set(vpX, vpY, vpW, vpH);
    rt.scissorTest = true;
    renderer.setScissorTest(true);
    renderer.render(bakeScene, bakeCam);
  }

  // Reusable list of desired virtual pages around camera sorted by forward-biased visibility score
  const desired: { gx: number; gz: number; score: number }[] = [];

  const vt: TerrainVT = {
    atlasTex: rt.texture,
    indirTex,
    uMidRect,
    uEnabled,
    uDebug,
    residentCount: 0,
    bakedThisFrame: 0,
    invalidateAll() {
      fallbackDirty = true;
      midDirty = true;
      for (let i = 0; i < MAX_SLOTS; i++) {
        if (slots[i].gx >= 0) slots[i].dirty = true;
      }
    },
    invalidateWorldRect(minX, minZ, maxX, maxZ) {
      const gx0 = Math.max(0, Math.floor((minX + VT_WORLD_HALF) / VT_PAGE_WORLD));
      const gx1 = Math.min(VT_GRID - 1, Math.floor((maxX + VT_WORLD_HALF) / VT_PAGE_WORLD));
      const gz0 = Math.max(0, Math.floor((minZ + VT_WORLD_HALF) / VT_PAGE_WORLD));
      const gz1 = Math.min(VT_GRID - 1, Math.floor((maxZ + VT_WORLD_HALF) / VT_PAGE_WORLD));
      for (let gz = gz0; gz <= gz1; gz++) {
        for (let gx = gx0; gx <= gx1; gx++) {
          const slotIdx = pageToSlot[gz * VT_GRID + gx];
          if (slotIdx >= 0) slots[slotIdx].dirty = true;
        }
      }
      // Mark Mid clipmap dirty if the invalidated rect overlaps it
      const r = uMidRect.value;
      if (maxX >= r.x && minX <= r.x + r.z && maxZ >= r.y && minZ <= r.y + r.w) midDirty = true;
    },
    update(renderer, camera, enabled, debug) {
      uEnabled.value = enabled ? 1 : 0;
      uDebug.value = debug ? 1 : 0;
      vt.bakedThisFrame = 0;
      if (!enabled) return;

      frameTick++;
      const cx = camera.position.x;
      const cz = camera.position.z;
      camera.getWorldDirection(tmpDir);
      const hLen = Math.hypot(tmpDir.x, tmpDir.z);
      const fx = hLen > 1e-4 ? tmpDir.x / hLen : 0;
      const fz = hLen > 1e-4 ? tmpDir.z / hLen : 1;

      // Lazy Tier 1 (Mid 512×512 rolling clipmap): snap 40 m ahead of camera to 16 m multiples, rebake only on >= 32 m move.
      const targetMidX = Math.round((cx + fx * 40) / MID_SNAP) * MID_SNAP;
      const targetMidZ = Math.round((cz + fz * 40) / MID_SNAP) * MID_SNAP;
      if (Math.hypot(targetMidX - midCenterX, targetMidZ - midCenterZ) >= MID_REBAKE_DIST) {
        midCenterX = targetMidX;
        midCenterZ = targetMidZ;
        midDirty = true;
      }

      // Score candidate Tier 0 pages biased forward along view direction & deprioritizing deep lakebed!
      desired.length = 0;
      const focusX = cx + fx * 44;
      const focusZ = cz + fz * 44;
      const fgx = Math.floor((focusX + VT_WORLD_HALF) / VT_PAGE_WORLD);
      const fgz = Math.floor((focusZ + VT_WORLD_HALF) / VT_PAGE_WORLD);
      const rad = 9;
      for (let dz = -rad; dz <= rad; dz++) {
        const gz = fgz + dz;
        if (gz < 0 || gz >= VT_GRID) continue;
        for (let dx = -rad; dx <= rad; dx++) {
          const gx = fgx + dx;
          if (gx < 0 || gx >= VT_GRID) continue;
          const px = -VT_WORLD_HALF + (gx + 0.5) * VT_PAGE_WORLD;
          const pz = -VT_WORLD_HALF + (gz + 0.5) * VT_PAGE_WORLD;
          const vx = px - cx;
          const vz = pz - cz;
          const dCam = Math.hypot(vx, vz);
          let score = dCam;
          if (dCam >= 26) {
            const dotFwd = (vx * fx + vz * fz) / dCam;
            const dirMul = 1.0 - 0.52 * dotFwd; // 0.48× ahead, 1.52× behind camera
            const lakeD = Math.hypot(px - LAKE.x, (pz - LAKE.z) * 0.8);
            const lakePen = lakeD < LAKE.r - 12 ? 44 : 0; // dry shore & hillsides beat deep submerged bed
            score = dCam * dirMul + lakePen;
          }
          desired.push({ gx, gz, score });
        }
      }
      desired.sort((a, b) => a.score - b.score);
      const topN = Math.min(MAX_SLOTS, desired.length);

      // Touch already-resident pages so LRU only evicts far pages outside the active working set.
      const toBake: { slotIdx: number; gx: number; gz: number }[] = [];
      for (let i = 0; i < topN; i++) {
        const { gx, gz } = desired[i];
        const key = gz * VT_GRID + gx;
        const existing = pageToSlot[key];
        if (existing >= 0) {
          slots[existing].lastUsed = frameTick;
          if (slots[existing].dirty && toBake.length < MAX_PAGES_PER_FRAME) {
            toBake.push({ slotIdx: existing, gx, gz });
          }
        }
      }

      // Allocate LRU slots for missing high-priority pages (up to budget per frame).
      for (let i = 0; i < topN && toBake.length < MAX_PAGES_PER_FRAME; i++) {
        const { gx, gz } = desired[i];
        const key = gz * VT_GRID + gx;
        if (pageToSlot[key] >= 0) continue;

        let bestSlot = -1;
        let oldest = Infinity;
        for (let s = 0; s < MAX_SLOTS; s++) {
          if (slots[s].gx < 0) { bestSlot = s; break; }
          if (slots[s].lastUsed < oldest) { oldest = slots[s].lastUsed; bestSlot = s; }
        }
        if (bestSlot < 0) break;

        // Evict old owner if present
        const old = slots[bestSlot];
        if (old.gx >= 0) {
          pageToSlot[old.gz * VT_GRID + old.gx] = -1;
          writeIndir(old.gx, old.gz, -1, 0);
        }
        old.gx = gx;
        old.gz = gz;
        old.dirty = true;
        old.lastUsed = frameTick;
        pageToSlot[key] = bestSlot;
        toBake.push({ slotIdx: bestSlot, gx, gz });
      }

      if (!fallbackDirty && !midDirty && toBake.length === 0) {
        if (indirDirty) {
          indirTex.needsUpdate = true;
          indirDirty = false;
        }
        return;
      }

      // Render Far fallback, Mid rolling clipmap, and dirty Near pages directly into their sub-tiles in `rt`!
      const prevTarget = renderer.getRenderTarget();
      const prevAuto = renderer.autoClear;
      const prevScissor = renderer.getScissorTest();
      renderer.setRenderTarget(rt);
      renderer.autoClear = false;

      try {
        if (fallbackDirty) {
          fallbackDirty = false;
          uPageMip.value = 3.0;
          uPageRect.value.set(-TERRAIN_HALF, -TERRAIN_HALF, TERRAIN_SIZE, TERRAIN_SIZE);
          renderSubTile(renderer, FALLBACK_X, FALLBACK_Y, FALLBACK_SZ, FALLBACK_SZ);
          vt.bakedThisFrame++;
        }

        if (midDirty) {
          midDirty = false;
          const midMinX = midCenterX - VT_MID_SPAN * 0.5;
          const midMinZ = midCenterZ - VT_MID_SPAN * 0.5;
          uMidRect.value.set(midMinX, midMinZ, VT_MID_SPAN, VT_MID_SPAN);
          const midBorder = (MID_BORDER_PX / MID_USABLE_PX) * VT_MID_SPAN;
          const midFull = VT_MID_SPAN + midBorder * 2;
          uPageMip.value = 1.5;
          uPageRect.value.set(midMinX - midBorder, midMinZ - midBorder, midFull, midFull);
          renderSubTile(renderer, MID_X, MID_Y, MID_SZ, MID_SZ);
          vt.bakedThisFrame++;
        }

        // Expand each Near page's world rect by the 4 px border gutter so bilinear taps at page edges are seamless!
        const borderWorld = (BORDER_PX / USABLE_PX) * VT_PAGE_WORLD;
        const fullWorld = VT_PAGE_WORLD + borderWorld * 2;
        uPageMip.value = 0.0;

        for (const item of toBake) {
          const [sx, sy] = slotCoords(item.slotIdx);
          const wx0 = -VT_WORLD_HALF + item.gx * VT_PAGE_WORLD - borderWorld;
          const wz0 = -VT_WORLD_HALF + item.gz * VT_PAGE_WORLD - borderWorld;
          uPageRect.value.set(wx0, wz0, fullWorld, fullWorld);
          renderSubTile(renderer, sx * PAGE_PX, sy * PAGE_PX, PAGE_PX, PAGE_PX);
          slots[item.slotIdx].dirty = false;
          writeIndir(item.gx, item.gz, item.slotIdx, 220);
          vt.bakedThisFrame++;
        }
      } finally {
        rt.scissorTest = false;
        rt.viewport.set(0, 0, VT_ATLAS_W, VT_ATLAS_H);
        rt.scissor.set(0, 0, VT_ATLAS_W, VT_ATLAS_H);
        renderer.setScissorTest(prevScissor);
        renderer.setRenderTarget(prevTarget);
        renderer.autoClear = prevAuto;
      }

      let resCount = 0;
      for (let i = 0; i < MAX_SLOTS; i++) if (slots[i].gx >= 0 && !slots[i].dirty) resCount++;
      vt.residentCount = resCount;

      if (indirDirty) {
        indirTex.needsUpdate = true;
        indirDirty = false;
      }
    },
    dispose() {
      rt.dispose();
      indirTex.dispose();
      bakeQuad.geometry.dispose();
      bakeMat.dispose();
    },
  };

  return vt;
}
