/**
 * D6: Terrain Virtual Texture (CoD Large-Scale Terrain adapted for WebGPU + WebGL 2).
 *
 * Streams blended multi-layer PBR terrain albedo + decals + roughness into a `1024×1024` RGBA8 page atlas
 * (`48` dynamic `128×128` pages with 4 px borders covering `16 m × 16 m` each around the camera, plus a `256×256`
 * whole-valley fallback tile in the bottom row). A `32×32` nearest-filtered indirection texture maps any world
 * coordinate in `[-256, +256]²` to its resident atlas page slot so the terrain shader drops from 4-layer hex-tiling
 * to **2 texture lookups per pixel**.
 */
import * as THREE from 'three/webgpu';
import {
  clamp, float, Fn, If, int, max, mix, positionGeometry, smoothstep, texture, uniform, varying, vec2, vec3, vec4,
} from 'three/tsl';
import { fxNoise } from './shaderfx';
import type { PbrLibrary } from './pbr-textures';
import { TERRAIN_HALF, TERRAIN_SIZE, type TerrainMaps } from './terrain-lod';

type N = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const ATLAS = 1024;
const PAGE_PX = 128;
const BORDER_PX = 4;
const USABLE_PX = PAGE_PX - BORDER_PX * 2; // 120 px inner usable area (4 px gutter on all sides)
const COLS = ATLAS / PAGE_PX;              // 8 columns
const CACHE_ROWS = 6;                      // rows 0..5 = 48 dynamic high-res pages
const MAX_SLOTS = COLS * CACHE_ROWS;       // 48 slots
const GRID = 32;                           // 32×32 virtual page grid covering 512 m × 512 m around origin
export const VT_PAGE_WORLD = 16;           // 16 m × 16 m per virtual page (13.3 cm/texel)
export const VT_WORLD_SPAN = GRID * VT_PAGE_WORLD; // 512 m
export const VT_WORLD_HALF = VT_WORLD_SPAN * 0.5;  // 256 m
// Whole-valley fallback occupies bottom-left 256×256 of the same 1024×1024 atlas (zero extra samplers!)
const FALLBACK_X = 0;
const FALLBACK_Y = CACHE_ROWS * PAGE_PX;   // 768
const FALLBACK_SZ = 256;

const MAX_PAGES_PER_FRAME = 6;

const TERRAIN_DECALS: readonly [number, number, number, number, number][] = [
  [14.2, 19.6, 2.8, 0.7, 0.85],
  [17.5, 23.2, 2.5, 2.6, 0.80],
  [25.5, 29.8, 2.6, 4.1, 0.78],
  [-12.6, 8.2, 2.4, 1.5, 0.82],
];

const heightReveal = (weight: N, detailH: N, sharpness: number) =>
  clamp(detailH.mul(sharpness).add(weight.mul(1 + sharpness)).sub(sharpness), 0.0, 1.0);

export interface TerrainVT {
  /** 1024×1024 RGBA8 atlas: RGB = linear blended terrain albedo, A = roughness. */
  atlasTex: THREE.Texture;
  /** 32×32 RGBA8 nearest indirection table: R = slotX/8, G = slotY/8, B = recency, A = resident (0 or 1). */
  indirTex: THREE.DataTexture;
  /** 1 = terrain fragment shader reads virtual texture (2 lookups); 0 = direct multi-layer evaluation. */
  uEnabled: N & { value: number };
  /** 1 = `Show → terrain VT pages` debug overlay (cached page grid, borders, residency heat). */
  uDebug: N & { value: number };
  /** Number of resident pages currently cached in the 48-slot atlas. */
  residentCount: number;
  /** Pages baked on the most recent frame (0 once converged). */
  bakedThisFrame: number;
  /** Stream up to 6 dirty pages per frame around the camera; bakes fallback once. */
  update(renderer: THREE.WebGPURenderer, camera: THREE.Camera, enabled: boolean, debug: boolean): void;
  /** Invalidate all pages overlapping a world rectangle (e.g. when mud/decals change). */
  invalidateWorldRect(minX: number, minZ: number, maxX: number, maxZ: number): void;
  /** Force all cached pages & fallback to re-bake (called automatically when PBR WebPs finish loading). */
  invalidateAll(): void;
  dispose(): void;
}

export function buildTerrainVT(pbr: PbrLibrary, maps: TerrainMaps): TerrainVT {
  const rt = new THREE.RenderTarget(ATLAS, ATLAS, {
    type: THREE.UnsignedByteType,
    depthBuffer: false,
    stencilBuffer: false,
  });
  // Disable mipmaps on the tiled page atlas so bilinear filtering never bleeds across 128×128 page gutters.
  rt.texture.minFilter = THREE.LinearFilter;
  rt.texture.magFilter = THREE.LinearFilter;
  rt.texture.generateMipmaps = false;
  rt.texture.colorSpace = THREE.LinearSRGBColorSpace;
  rt.texture.name = 'terrain VT atlas';

  const indirData = new Uint8Array(GRID * GRID * 4);
  const indirTex = new THREE.DataTexture(indirData, GRID, GRID, THREE.RGBAFormat, THREE.UnsignedByteType);
  indirTex.wrapS = indirTex.wrapT = THREE.ClampToEdgeWrapping;
  indirTex.minFilter = indirTex.magFilter = THREE.NearestFilter;
  indirTex.generateMipmaps = false;
  indirTex.needsUpdate = true;
  indirTex.name = 'terrain VT indirection';

  const uEnabled = uniform(0);
  const uDebug = uniform(0);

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
  // Map virtual page index (gz * GRID + gx) → slot index (-1 if uncached)
  const pageToSlot = new Int16Array(GRID * GRID).fill(-1);
  let frameTick = 1;
  let fallbackDirty = true;
  let indirDirty = true;

  pbr.ready.then(() => {
    vt.invalidateAll();
  });

  function writeIndir(gx: number, gz: number, slotIdx: number, age: number): void {
    const o = (gz * GRID + gx) * 4;
    if (slotIdx < 0) {
      indirData[o] = 0; indirData[o + 1] = 0; indirData[o + 2] = 0; indirData[o + 3] = 0;
    } else {
      const sx = slotIdx % COLS;
      const sy = Math.floor(slotIdx / COLS);
      indirData[o] = Math.round(((sx + 0.5) / COLS) * 255);
      indirData[o + 1] = Math.round(((sy + 0.5) / COLS) * 255);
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

  // Reusable list of desired virtual pages around camera sorted by distance
  const desired: { gx: number; gz: number; d2: number }[] = [];

  const vt: TerrainVT = {
    atlasTex: rt.texture,
    indirTex,
    uEnabled,
    uDebug,
    residentCount: 0,
    bakedThisFrame: 0,
    invalidateAll() {
      fallbackDirty = true;
      for (let i = 0; i < MAX_SLOTS; i++) {
        if (slots[i].gx >= 0) slots[i].dirty = true;
      }
    },
    invalidateWorldRect(minX, minZ, maxX, maxZ) {
      const gx0 = Math.max(0, Math.floor((minX + VT_WORLD_HALF) / VT_PAGE_WORLD));
      const gx1 = Math.min(GRID - 1, Math.floor((maxX + VT_WORLD_HALF) / VT_PAGE_WORLD));
      const gz0 = Math.max(0, Math.floor((minZ + VT_WORLD_HALF) / VT_PAGE_WORLD));
      const gz1 = Math.min(GRID - 1, Math.floor((maxZ + VT_WORLD_HALF) / VT_PAGE_WORLD));
      for (let gz = gz0; gz <= gz1; gz++) {
        for (let gx = gx0; gx <= gx1; gx++) {
          const slotIdx = pageToSlot[gz * GRID + gx];
          if (slotIdx >= 0) slots[slotIdx].dirty = true;
        }
      }
    },
    update(renderer, camera, enabled, debug) {
      uEnabled.value = enabled ? 1 : 0;
      uDebug.value = debug ? 1 : 0;
      vt.bakedThisFrame = 0;
      if (!enabled) return;

      frameTick++;
      const cx = camera.position.x;
      const cz = camera.position.z;

      // Score nearby pages inside a 110 m radius around the camera (nearest 48 stay cached).
      desired.length = 0;
      const cgx = Math.floor((cx + VT_WORLD_HALF) / VT_PAGE_WORLD);
      const cgz = Math.floor((cz + VT_WORLD_HALF) / VT_PAGE_WORLD);
      const rad = 5;
      for (let dz = -rad; dz <= rad; dz++) {
        const gz = cgz + dz;
        if (gz < 0 || gz >= GRID) continue;
        for (let dx = -rad; dx <= rad; dx++) {
          const gx = cgx + dx;
          if (gx < 0 || gx >= GRID) continue;
          const px = -VT_WORLD_HALF + (gx + 0.5) * VT_PAGE_WORLD;
          const pz = -VT_WORLD_HALF + (gz + 0.5) * VT_PAGE_WORLD;
          const d2 = (px - cx) * (px - cx) + (pz - cz) * (pz - cz);
          desired.push({ gx, gz, d2 });
        }
      }
      desired.sort((a, b) => a.d2 - b.d2);
      const topN = Math.min(MAX_SLOTS, desired.length);

      // Touch already-resident pages so LRU only evicts far pages outside the active working set.
      const toBake: { slotIdx: number; gx: number; gz: number }[] = [];
      for (let i = 0; i < topN; i++) {
        const { gx, gz } = desired[i];
        const key = gz * GRID + gx;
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
        const key = gz * GRID + gx;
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
          pageToSlot[old.gz * GRID + old.gx] = -1;
          writeIndir(old.gx, old.gz, -1, 0);
        }
        old.gx = gx;
        old.gz = gz;
        old.dirty = true;
        old.lastUsed = frameTick;
        pageToSlot[key] = bestSlot;
        toBake.push({ slotIdx: bestSlot, gx, gz });
      }

      if (!fallbackDirty && toBake.length === 0) {
        if (indirDirty) {
          indirTex.needsUpdate = true;
          indirDirty = false;
        }
        return;
      }

      // Render fallback + dirty pages directly into their sub-tiles in `rt`!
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

        // Expand each page's world rect by the 4 px border gutter so bilinear taps at page edges are seamless!
        const borderWorld = (BORDER_PX / USABLE_PX) * VT_PAGE_WORLD;
        const fullWorld = VT_PAGE_WORLD + borderWorld * 2;
        uPageMip.value = 0.0;

        for (const item of toBake) {
          const sx = item.slotIdx % COLS;
          const sy = Math.floor(item.slotIdx / COLS);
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
        rt.viewport.set(0, 0, ATLAS, ATLAS);
        rt.scissor.set(0, 0, ATLAS, ATLAS);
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
