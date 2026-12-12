# 03 — Terrain, Foliage, Impostors & Wind

> **Reference files:** [`src/terrain-lod.ts`](../../src/terrain-lod.ts), [`src/terrain-vt.ts`](../../src/terrain-vt.ts), [`src/surface.ts`](../../src/surface.ts), [`src/clusters.ts`](../../src/clusters.ts), [`src/trees.ts`](../../src/trees.ts), [`src/impostor.ts`](../../src/impostor.ts), [`src/grass.ts`](../../src/grass.ts), [`src/wind.ts`](../../src/wind.ts), [`src/world-polish.ts`](../../src/world-polish.ts)
> **Key papers:** [CoD Large-Scale Terrain](../papers/cod-large-scale-terrain-etienne.md) · [Nanite Deep Dive](../papers/nanite-deep-dive-karis.md) · [God of War Wind](../papers/god-of-war-wind-feeley.md) · [Ghost of Tsushima](../papers/ghost-of-tsushima-lighting-patry.md)

Open-world environments live or die on two budgets: **texture bandwidth across huge ground expanses** and **overdraw/draw calls across thousands of trees and grass blades**. Here are the exact patterns Render Lab uses to render a `1.4 km` valley with forests, cliffs, meadows, and wildflowers at 60 fps.

---

## 1. Terrain Geometry: CDLOD Quadtree (`src/terrain-lod.ts`)

- **Shared Startup Maps:** Bake a `512×512` `HalfFloatType` valley height+normal map and a `512×512` `RGBA8` biome map once at startup from `heightAt()`. Both the CDLOD vertex shader and the Virtual Texture page baker read the exact same maps.
- **Quadtree Subdivision + Instanced Leaves:**
  - Recursively split the `1400 m` world into camera-distance-graded leaves (frustum-culled on CPU), rendering all active leaves via a **single instanced `16×16` grid mesh** (`1` draw call!).
- **Continuous Geomorphing & Anti-Crack Skirts:**
  - Each leaf vertex smoothly morphs odd-indexed grid positions onto the coarser parent lattice in the outer transition band (eliminating LOD popping).
  - Four downward-folded edge **skirts** seal any residual T-junction cracks between mismatched neighbor levels.

---

## 2. Terrain Shading: Multi-Layer Blending, Hex-Tiling & Virtual Texturing

### Standard Multi-Layer Shader (`src/surface.ts`)
- **4-Layer Packed `DataArrayTexture`s** (`grass`, `alpine`, `sand`, `rock` — only 3 samplers total!).
- **Height-Modulated Biome Blending:** Instead of soft blurry alpha blends (`mix(A, B, w)`), bias weights by each layer's packed height channel (`w_i + h_i * contrast`) so pebbles poke cleanly through sand and grass tufts grow cleanly between rocks.
- **Tiling Break-Up (`hex-tiling` vs `tile hiding`):**
  - **Hex-Tiling (Heitz & Neyret):** Decomposes UV space into a triangular/hexagonal grid, hashes each vertex to a random offset/rotation, blends 3 taps with contrast-preserving variance normalization (so sand/grass never turns into grey mush at mid-distances), and passes analytic `dFdx/dFdy` via `.grad(dx, dy)` to avoid mip seams at hex borders!
  - **Vista UV Blending:** Mixes a coarse low-frequency UV octave at distance so hillsides never tile visibly from the overlook.
- **World-Space Triplanar Cliffs:** Steep slopes (`normalWorldGeometry.y < 0.72`) cross-fade smoothly into triplanar rock projection so cliff faces never stretch UVs.
- **Zero-Draw Projected Surface Decals:** Moss/lichen/crack discs evaluated analytically inside the terrain/plaza shader using a small uniform list (0 extra meshes, 0 z-fighting, full POM/normal compatibility).
- **POM Self-Shadowing & Close-Up Detail Normals:** Plaza cobblestones march height-map parallax occlusion (`8–12` steps) plus a short light-direction self-shadow march and blend a high-frequency detail normal map within `12 m` of the camera.

### Terrain Virtual Texturing (`src/terrain-vt.ts`, CoD Large-Scale Terrain)
- Streams blended 4-layer albedo + decals + roughness into a `1024×1024` `RGBA8` **page atlas** (`48` dynamic `128×128` pages with `4 px` borders covering `16 m × 16 m` each around the camera, plus a `256×256` whole-valley fallback tile).
- A `32×32` nearest-filtered **indirection texture** maps world `(x, z) ∈ [-256, +256]²` to its resident atlas slot.
- **Result:** Cuts runtime terrain fragment cost from 4-layer hex-tiling (~12+ texture taps) down to **2 texture lookups per pixel** (indirection + atlas), baking only `1–2` dirty pages per frame as the camera moves.

---

## 3. Nanite-Style Cluster LOD (`src/clusters.ts`)

- The hero granite cliff is partitioned into **24 spatial triangle clusters** with prebuilt multi-resolution simplification levels (`LOD0 → LOD2`) sharing a single vertex buffer.
- Each frame, every cluster evaluates its **projected screen-space geometric error** against the camera and selects the coarsest cut below the pixel-error threshold.
- Active cluster index slices are concatenated into **1 dynamic `IndexBuffer`**, rendering the entire adaptive-LOD cliff in **1 single draw call** — plus `Show → clusters` and `Show → LOD error` diagnostic views.
- **Game takeaway:** Even without WebGPU Mesh Shaders, CPU/compute cluster cuts into a single dynamic index buffer deliver smooth, crack-minimal, continuous multi-part LOD for large hero architecture and cliffs in 1 draw call.

---

## 4. Realistic Procedural Forests & 8×8 Octahedral Impostors (`src/trees.ts`, `src/impostor.ts`)

### Geometry & Materials (`src/trees.ts`)
- **Conifers:** Never use stacked green cones — they look unmistakably synthetic up close and at silhouette edges. Render Lab builds tall tapered bark trunks, woody lower limbs, and **11 golden-angle whorls of 3D arched drooping pine bough fronds** with feathered procedural pine-needle alpha cutouts (`coniferFrondAlpha`).
- **Broadleafs:** L-system branching trunks + edge-dilated RGBA foliage cards (`Nano Banana` birch/maple leaf clusters) so alpha-cutout mipmaps never develop dark fringing.
- **Backlit Foliage & Seasons:** Subsurface view-aligned sun wrap (`pow(saturate(dot(V, -L)), 3)`) makes sunlit leaves glow warm green/amber; a live `Season` palette shifts Summer → Autumn → Winter (shedding deciduous cards and wildflowers naturally).
- **Spatial Culling & Smooth Dithered LOD:**
  - Group trees into **`32 m` spatial cells** for cheap frustum culling.
  - Select LOD by **projected screen area** (`radius / dist`), not fixed radii, and cross-fade `LOD0 ↔ LOD1 ↔ Impostor` with a `4×4` Bayer screen-space dither (`bayer4`) so transitions never pop.
  - **Pitfall:** Make sure the cross-fade overlap band is tight and only active during the actual transition — leaving Bayer dither active at full distance makes trees look screen-door noisy!

### 8×8 Hemi-Octahedral Impostors (`src/impostor.ts`)
- At startup, bake each tree species from **64 directions** on the upper hemisphere (hemi-octahedral mapping) into two `1024²` atlases: **sRGB Albedo** (with baked vertical + skylight crown AO so distant silhouettes have believable internal volume!) and **World-Space Normal**.
- **Critical sRGB / Colour-Matching Rule:** Bake impostor albedo using the **exact same needle/leaf texture and alpha mask** as the 3D LOD0 mesh, and match sRGB encoding + crown AO carefully — otherwise the switch from 3D mesh to billboard shows an obvious brightness/hue pop.
- At runtime, each distant tree is **1 quad** (`InstancedMesh`) blending the **3 nearest octahedral views via barycentric weights**, relit dynamically by the live sun + sky + fog using its baked world normals!
- **Skyline Cloud Pitfall:** Impostors sit on `NO_DEPTH` to keep pre-pass lean, which originally let volumetric clouds overwrite skyline trees (`depth == 1.0`). Fix: sample `scenePass` depth alongside `prePass` depth when compositing clouds (skipping when MSAA 4× is active).

---

## 5. Curved Grass & Unified Curl-Noise Wind (`src/grass.ts`, `src/wind.ts`)

### Grass (`src/grass.ts`)
- **Curved Rounded-Normal Blades:** Each blade is a curved strip whose vertex normals tilt outward across the blade width (`rounded normal`), giving lush specular sheen from any angle instead of flat cardboard strips.
- **Terrain-Matched Roots:** Sample the terrain colour/slope at the blade root and blend the bottom `25%` of the blade into the ground albedo — grass instantly looks planted in the soil rather than stuck on top!
- **Width-Compensated Shuffled LOD:** Shuffle blade order inside each `24 m` chunk so shrinking `instanceCount` with distance thins blades uniformly; widen surviving far blades proportionally so meadow coverage stays dense without sub-pixel aliasing, and skip middle segments on distant blades.
- **Coarse Chunking Rule (`WebGPU`):** Chunk grass into **`24 m` tiles (~18–20 `InstancedMesh`es)**, NOT `8 m` tiles (~150 meshes). In `WebGPURenderer`, cutting 150 chunks to 20 saved over `3 ms/frame` of CPU draw encoding!

### Unified Curl-Noise Wind Field (`src/wind.ts`, God of War)
- One shared 2D curl-noise wind field (`sampleWind(worldXZ, time)`) + dynamic **local wind motors** (moving boat wake, camera displacement, meadow vortex, `G`-key gust burst).
- Grass blades, hierarchical tree branches/leaves, wildflowers/reeds (`src/world-polish.ts`), billowing sailboat canvas, and compute/CPU particles all sample the **same wind field**, making gusts visibly sweep across meadow → forest → lake → sails in unison.

---

## 7. 3-Tier Clipmap Terrain VT + C0 Bilinear Residency Feather (`src/terrain-vt.ts`, `src/surface.ts`)

- **Trap Solved:** A single-tier dynamic VT page cache drops to a blurry whole-valley fallback along sharp tile boundaries whenever pages evict across shorelines or hills.
- **3-Tier `2048×1024` Atlas:**
  1. **Near (`96` dynamic `16 m` pages):** Forward-biased around the camera frustum while deprioritizing deep underwater lakebed tiles.
  2. **Mid (`512×512` rolling `320 m` clipmap):** Covers medium-range shores and hillsides seamlessly with zero eviction gaps.
  3. **Far (`512×512` `1400 m` whole-valley fallback):** Covers distant alpine ridges.
- **C0 Bilinear Residency Feather:** Sample all 4 surrounding indirection texels' residency flags (`a`) bilinearly and blend `Near → Mid` across `smoothstep(0.76, 0.99, bilerpA)`, guaranteeing C0 continuity across every tile edge and corner with zero rectangular seams!

## 8. GPU Compute Forest Impostor Frustum Culling (`src/trees.ts`, `src/compute-gpu.ts`)

- Moves distant forest octahedral-impostor frustum & distance culling off the CPU into a lightweight WebGPU compute pass updating instance visibility/transforms directly in VRAM (cutting `cpuLogic` from `~1.6 ms` to `0.26 ms` on Blackwell desktops).
