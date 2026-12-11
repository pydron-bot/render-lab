# Large Scale Terrain Rendering in Call of Duty

**Source:** Stephane Etienne (High Moon Studios, Activision). SIGGRAPH 2023, *Advances in Real-Time Rendering in Games* course; 72-page slide deck with speaker notes (41 minutes). The technology ("super terrain") was first built by JT Hooker and Treyarch and presented at GDC 2021 as *Boots on the Ground: The Terrain of Call of Duty*; this talk covers what came after. The document gives no URL. It covers the terrain geometry quadtree, the One-Material-Per-Vertex layer system and its fixes, Adaptive Virtual Texturing (AVT) with decals, and the virtualised height, index/colour and cutout maps.

## Summary

Call of Duty's terrain is a collection of square, axis-aligned **terrain surfaces**, each with its own height map and **quadtree** of mesh patches. Leaves are regular grids; higher nodes are offline-simplified meshes whose vertices morph toward their low-resolution counterpart before the switch. Areas without terrain (other terrain, caves, buildings) are cut out with a 1-bit **cutout map**.

Materials went from one alpha mask per layer (32 layers, unpredictable cost, lots of memory) to **One Material Per Vertex (OMPV)**: a 1-byte **index map** (dominant layer per texel, up to 256 layers) plus a BC1 **colour (tint) map**. The shader gathers the 4 surrounding texels, merges duplicate layers, and blends them using the layers' authored **reveal maps**. OMPV's fixes: a global noise map that **distorts UVs** (hides the texel grid), **tile hiding** (a random rotation per cell, 16 values), **Vista UVs** (a scaled-down second sample faded in with distance), and **Multi-Layered Terrain Materials** (runtime transitions between two layers instead of hand-authored transition textures).

The blended result is composited into an **Adaptive Virtual Texture** (Ka Chen's AVT, GDC 2015): 64 m sectors, each a distance-sized virtual image; a 240×136 **feedback buffer** drives page requests; 4–20 pages a frame are composited (layers, spline road decals, terrain and volume decals), GPU-compressed to BC1/BC3, and stored in a page atlas. Terrain writes depth + stencil + normal in the prepass and is then **deferred-shaded by a full-screen quad** sampling the VT. The top 6 VT mip levels are **baked offline**.

Newer work merges height maps into a **virtualised unified height map** (32 MB → ~1.2 MB, losslessly predictor-compressed), which enables **skirts** (meshes and grass snap to and colour-blend with the ground) and **VT tinting** of clutter and cliffs; a **Unified Terrain Surface** removes cracks; dirty-page recomposition supports large map events.

The talk says nothing about terrain lighting or shadows beyond the G-buffer content (albedo, normal, metalness, occlusion, gloss, one extra feature channel). It does not describe frustum/occlusion culling of terrain patches either.

## Techniques

### Terrain surfaces and the geometry quadtree

- A map is many **terrain surfaces** (purple rectangles in the slide; red ones are points of interest with their own denser surface). Reasons: concurrent editing by several artists and varying detail. Surfaces **must be square and cannot be scaled or rotated** ("allows the code to be simpler and faster"); rotated/non-square shapes come from cutouts.
- Each surface has a **height map and a quadtree**. Each node holds a terrain patch with its own vertex and index buffers, **streamed**: nodes that do not need rendering have no geometry loaded (slide: "27 MB in bigmap").
- **Leaves** use procedural vertices on a regular grid. **Branches** are run through a mesh simplifier with a **constant vertex count per branch**; the simplifier stores only **X, Y as two floats (8 bytes per vertex)**; Z is read from the height map. The large, irregular triangles keep silhouettes with far fewer vertices ("GPUs much prefer large triangles over small ones").
- **Morphing:** each patch references its lower-resolution mesh; vertices are lerped toward their low-res counterparts as the camera moves away, and once all have collapsed the patch switches to the low-res mesh. This is geomorphing in the CDLOD sense, though with simplified (irregular) meshes rather than regular grids (the CDLOD comparison is my inference).
- **Pitfall:** adjacent surfaces of different density **crack** (fixed later by UTS).

### Cutout map

- Cutout volumes (make room for a denser terrain, cave entrances, building footprints) are baked to **one 1-bit-per-vertex map per terrain**; one byte holds 8 vertices (4 in X × 2 in Y).
- Virtualised later (below): pages that are all-in or all-out use a special index; only mixed pages occupy cache (max 254 such pages, **worst case 150 KB**, 4 KB indirection table on large maps); no downsampling, no streaming.

### Old system: one alpha mask per layer

- Up to 32 layers, one mask each: lots of memory, and **unbounded per-pixel cost** (nothing stopped all 32 layers on one pixel), and 32 was too few.

### One Material Per Vertex (OMPV)

- Introduced in Black Ops Cold War. Per terrain: an **index map, 1 byte per texel** (the most prominent layer) and a **colour map, BC1**, a per-texel RGB tint applied to that layer. Up to **256 layers**; **bounded GPU cost**.
- Shading texel `t`: gather index and colour at the **4 surrounding vertices** (texels); compute an alpha per vertex from proximity (bilinear-style weights); build a **unique list of layers**, summing alphas and colours of duplicates (common case: all four are the same layer → one material sample instead of four). Alphas are **multiplied by 2 and clamped to 0–1** (to avoid problems with reveal maps; details are in Hooker's GDC talk). Layers are then blended using **artist-authored reveal maps** (height-like masks that control how one layer reveals over another). Layers are sorted by index; the lowest index is the **primary layer, never blended, alpha 1**.
- **Pitfall: pixelation.** Nearest-texel layer choice shows the texel grid. **Fix: UV distortion** before sampling the index/colour maps, from a global **256×256 noise map**; per-level amplitude and frequency. Slide code: `distortionOffset = 2 * distortMap.Sample(wldPos.xy * distortScale).xy * distortAmplitude - distortAmplitude`. It is map-wide because the distortion is applied before the index lookup.
- **Pitfall: sharp transitions** between layers (dirt next to sand). Workaround so far: artists author **transition materials** (a new index, its own textures) — labour-intensive and costs streaming bandwidth and memory.

### Tile hiding

- A random **rotation per vertex/texel from its world position**, an integer **0–15 interpreted as radians** (not 16 even steps of 2π; the integer itself is the angle). Slide code comments: it is based on world position so it matches across terrain surfaces; any number varying per texel will do, repeats are hidden by the distortion; coordinates are scaled by 1/4 so rotation is uniform over **sections of 4×4 texels**, "better for both visuals and performance".
- Cost: duplicate layers can no longer be merged unless their rotations agree, so a grass-only pixel goes from 1 to up to **4 material samples**. "The visual quality improvements are well worth it."

### Vista UVs (macro detail)

- At distance the layer's mips collapse to one colour. A second UV set, the original **scaled down** (texture magnified), samples albedo and normal again for a **macro contribution**, lerped in by **camera distance**. Works well on rock.
- **Pitfall with VT:** a VT page has no camera. They map mip level to a distance (mip 0 ≈ 5 ft max, doubling per mip), which makes **adjacent VT mips contain slightly different data** (a discontinuity). "Made it work in a lot of places", still being explored.

### Multi-Layered Terrain Materials (MLTM)

- In progress. An MLTM takes **two terrain materials and a threshold**; the **target's reveal map** completes the blend, like a Photoshop-authored transition without new textures. Runtime cost is higher but only on transition texels. Less memory, less artistic control.

### Adaptive Virtual Texture (AVT)

- Up to **24 mips**; **25 px/inch (≈10 px/cm)**; max terrain **16.8 × 16.8 km**. A plain 512K² VT covers only ~0.3 mi at that density.
- World sliced into **64 × 64 m sectors** (210 ft), each a **virtual image** of at most **16 mips** whose size follows camera distance. Up to **255 active sectors** near the camera, plus a **default sector** covering the whole world with a 16-mip image. Virtual images allocate sub-rectangles from the **indirection texture (512² in the demo)**; when the camera approaches, a bigger sub-rectangle is allocated and filled (mip added); moving away removes mips.
- **Virtual image quadtree** (CPU): child nodes without their own page point at the parent's page. New pages are not exposed until the **next frame** (never sample a page being composited). Unrequested pages age; removed from the tree but **not recycled for ≥3 frames**.
- **Indirection texture:** each frame the CPU diffs old/new quadtrees into commands; a **compute shader** applies them. Texel = 32 bits: **phys page X (8), phys page Y (8), mip (8), quadtree width (8)**. Lookup (slide code): `c = sectorUVs * quadTreeWidth; pageUVs = c - floor(c)`.

### Terrain draw: prepass + full-screen deferred

- **Prepass:** depth, a **stencil bit** reserved for terrain, geometric normal into a G-buffer. **Opaque pass:** one full-screen quad shades every stenciled pixel from the VT. So the per-pixel cost of terrain is a VT lookup, independent of layer count.

### Feedback buffer

- **240×136**, 32-bit per value: **mip (8), sector ID (8), quadtree Y (8), X (8)**, written by terrain pixels in the opaque pass with **no synchronisation** (noisy by design). Read back by the CPU **3 frames later** (~32,000 values). Mip from UV gradients (slide code): `tc = sectorUVs * virtualImageWidth; px = dot(ddx(tc), ddx(tc)); py = dot(ddy(tc), ddy(tc)); maxLod = 0.5*log2(max(px,py)); minLod = 0.5*log2(min(px,py)); mip = floor(lerp(maxLod, minLod, mipBias))`; quadtree XY = `floor(sectorUVs*256) >> mip`.
- **Processing:** count unique values; **add child counts to parents**; sort by popularity; bias sector root pages (every visible sector gets ≥1 page); **bias against high-res pages with camera velocity**; a **threshold** rejects noise; pages already visible near the threshold are **rescued** (no flicker); **never request more than 1/3 of the cache** in a frame.
- **Fighting low-res VT:** after a fast 180° turn, inject the closest **medium-resolution page of each sector** (at least 1/16 of the virtual image) as fake requests; on **camera teleports** (the game knows the destination) pre-create pages. On slow storage, **composite immediately and mark low-res** rather than wait for mips; recomposite after **15 frames**, then 30 (doubling) until ready. Otherwise "the entire terrain looks like a PS1 game".

### Composition manager

- Budget per frame: **4 pages** on low-end mobile, up to **20** on high-end PC. Order: popular missing pages → missing parent pages → recomposite low-res pages (priority sorted) → recycle inactive pages → oldest first. Request resets a page's age; ≥3 frames unrequested → recyclable.
- **Composition:** three uncompressed scratch targets written together: **albedo; normal; metalness + occlusion + gloss**. Order: **terrain layers (compute) → splined decals (VS/PS) → terrain decals (VS/PS) → volume decals (compute)**; decals sort among themselves but not across these types.
- **Decals:** terrain decals are top-down orthographic rectangles; **splined decals** follow a Bezier curve (roads); volume decals project in any direction onto any geometry. Decals live in a streamed quadtree.
- **Streamer link:** mips for layers and decals pre-streamed by camera distance; before compositing a page, check its world bounds' mips: all present → ready; some missing → **low-res** (and bump priority); critical data missing (decal tree nodes) → **not ready** (compositing without primitives would pop).
- **Compression** by in-house compute shaders: BC1/BC3 everywhere but mobile (ASTC). This is "where we see the greatest loss in visual quality". Two layouts: **2× BC3** (albedo+metalness; normal X in G, Y in A + occlusion + gloss) or **3× BC1** (albedo; gloss+normal X+occlusion; metalness+normal Y+feature) — normals go in green (6 bits in BC1). 3×BC1 uses a third less memory, gives a 9th channel, and the speaker "never could tell the difference".
- **Physical textures:** 2 mips (for bilinear), **4-pixel borders** for **8× anisotropic** filtering → usable page **248×248** of 256.
- **Extra channel:** one map-wide feature: **scattering** (snow), **thermal** (thermal vision), **emissive** (embers), **glint** (sand/snow sparkle). A 4th BC1 is being added for 3 more channels (scattering + glint + parallax for ice).
- **Displacement** (platforms with tessellation): separate VT, **32×32 BC4 pages, 1 mip, 1 px border**; no effect on collision, so must stay small.

### Scalability (physical pages / scratch pages / indirection)

| Setting | Physical texture | Scratch pages | Indirection |
| --- | --- | --- | --- |
| Very low | 13×13 pages | 4 | 512² |
| Low | 16×16 | 8 | 512² |
| Mid | 22×22 | 12 | 512² |
| High | 30×30 | 16 | 1024² |
| Ultra | 42×42 | 20 | 1024² |

### Offline baked VT

- The **top 6 mip levels** of pages are baked offline: those pages cover huge areas and are expensive to composite. Saves GPU, allows higher quality, and means far terrain needs no layer/decal textures streamed. Root page is persistent. Also used for lighting bakes and proxy LOD generation.

### Unified and virtual height map

- **UHM:** all surface height maps merged into one, making "height at any point" trivial and enabling skirts. Typical UHM is **32 MB** (artists want 128 MB+).
- **VHM:** quadtree pages of **64×64 + 2 px border**, **144 pages** (cache just under 1.3 MB), indirection is a plain buffer (**8 KB** on the largest map). Pages prioritised by camera distance, cache always full, **hysteresis** against eviction. Debug view colours tiles by resolution.
- **Lossless compression by prediction:** predict 4 children from parent P, store only the (sparse, small) error. C0 (`A=B=C=P`, `D = 4P − (A+B+C+2)`): 60% of source; C0+: 59%; **C1** (neighbour averaging, e.g. `A = (P₋₁,₀ + P₀,₋₁ + P₋₁,₋₁ + 9P₀,₀)/12`): 43%; C2 predictors on USGS data 33–39% (tangent, Bezier, Neville, Neville incremental) but ~40–42% on game data; a small neural net beat them but was too slow; a gradient-descent 5×5 kernel was barely better than **Neville incremental**, which ships. Cost **~1 ms per 68×68 page on PS4**; likely moving to C1.

### Skirts and tinting

- **Skirts:** mesh vertices within an artist-set range above/below the terrain are **moved to the terrain height**, and mesh pixels **blend toward the VT colour** by distance to the ground. Rocks merge into the ground; grass blades snap down instead of floating.
- **Clutter tinting:** grass samples a **lower-res VT mip** for an average colour, per instance, per vertex or per pixel. **Mesh tinting:** cliffs tinted by very low-res VT so repeated meshes look unique.

### Unified Terrain Surface and virtual index/colour map

- **UTS:** one surface for the whole world; no density seams, no cracks. Unified index and colour maps are then virtualised: index **16 bits** (plan: 10), colour **BC1**, pages likely 256², both kept in sync (same resolution), **point-sampled** mips (indices cannot be filtered), compositing gated on availability. Not in sync with the VHM.

### Future and dynamic

- **Procedural decals** (zero memory), **dynamic decals** (footsteps, treads) via the existing dirty-region recompute, and **large map events** (a crash site): mark an area dirty and only affected pages update. Terrain parallax is planned for ice.

## For Render Lab

Render Lab's terrain is a single 1400 m `PlaneGeometry`, 280×280 segments (5 m spacing), vertex colours from height/slope/noise, one detail map tiled every 5 m, `MeshStandardMaterial`, forward-rendered with CSM. The talk is about a different scale (16 km, streaming), but most pieces shrink well.

1. **Quadtree terrain with geomorphing (new item, Batch D "D0", or with B5 smooth LOD).** One shared N×N grid (e.g. 33×33) drawn per quadtree node (instanced: per-instance offset, scale, LOD), heights from `heightAt` baked once into a float `DataTexture` (e.g. 2048² over 1400 m ≈ 0.7 m) and fetched in the vertex shader; normals from the height texture's central differences in the fragment shader. CDLOD-style morph: odd vertices slide toward even neighbours across a distance band so LOD switches never pop and neighbours never crack (the regular-grid version of CoD's "lerp toward low-res vertex"). Per-node frustum culling on the CPU, plus "Show LOD colours" tiles like the VHM debug view. The near ring gets far finer than 5 m (e.g. 0.5 m), enough to show real micro-relief. **direct** (vertex texture fetch and instancing are WebGL 2 core; `onBeforeCompile` on `MeshStandardMaterial` keeps CSM/fog working). CoD's offline mesh simplification at branches is not needed.

2. **Index map + 4-texel gather blending, i.e. OMPV (D2, terrain material layers).** An `R8UI` index texture (dominant layer per ~1 m texel, from the same rules as today's vertex colours) and an RGB tint texture; layer albedo/normal/roughness in `DataArrayTexture`s (one layer per material, e.g. 8 layers at 512²–1024²). Fragment shader: `texelFetch` the 4 neighbours, bilinear weights, merge duplicates, then **height-blend** with each layer's height/reveal channel (the planned height-blend is exactly CoD's reveal-map role); primary layer alpha 1. Cost bounded at 4 layer samples per pixel whatever the layer count. **direct.**

3. **UV distortion before the index lookup (D2).** A 256² noise texture offsetting world XZ before the index/tint fetch removes the blocky texel look for one extra fetch; amplitude and frequency sliders. **direct.**

4. **Tile hiding as a cheap alternative to hex-tiling (D1).** A per-4×4-cell rotation (16 integer "radian" values) from world position, applied per gathered texel; compare in the panel with Mikkelsen hex-tiling. Shows the trade-off the talk names: rotation breaks duplicate-layer merging, so cost rises up to 4×. **direct.**

5. **Vista UVs / macro variation (D2).** Second sample of the same layer at e.g. 1/8 the UV scale, lerped in by distance, plus the tint map acting as the macro colour so the hills are not one colour at range. **direct.**

6. **MLTM-style automatic transitions (D2).** A "transition" layer defined as layer A + layer B + threshold, blended through B's height/reveal map, so sand→dirt edges get an organic boundary without new textures. Folds into the height-blend item. **direct.**

7. **Cached terrain "virtual texture" (D6).** **adapted**:
   - Physical cache: two `WebGLRenderTarget`s (or one with MRT via `WebGLRenderTarget` `count: 2`): albedo+roughness and normal+AO, RGBA8, e.g. 4096² of 128² pages (120 usable + 4 px border, as CoD) = 1,024 pages; mipmapped at least one level for bilinear/aniso.
   - Indirection: an RGBA8 `DataTexture` (page X, page Y, mip, width — the same 4×8-bit packing) updated with `texSubImage` instead of a compute shader.
   - Page choice: **CPU-side by camera distance and frustum** (a clipmap-like quadtree, as CoD does for the VHM) instead of a GPU feedback buffer; optionally a later **feedback pass** into a 240×136-ish target read back with three's `readRenderTargetPixelsAsync` (PBO + fence, a few frames late, matching CoD's 3-frame latency).
   - Composition: render a quad per page into the atlas with the layer shader (items 2–6) then decals; budget 4–20 pages a frame with a slider; age/recycle rules (no reuse for 3 frames; expose new pages next frame).
   - Default sector: one 2048² texture of the whole 1400 m baked at startup (≈0.7 m/texel) as the always-present fallback, like CoD's offline top mips.
   - Differences: no runtime BC compression (WebGL 2 cannot render into compressed formats; a WASM BC1 encoder plus `compressedTexSubImage2D` is possible but not worth it), so memory is ~4× CoD's per page; Vista-UV/mip discontinuity applies here too.
   - Panel: "Terrain shading: direct layers / virtual texture", "Show: VT pages" and "Show: indirection" debug views, pages-per-frame budget. The payoff to show is that per-pixel cost becomes one or two lookups regardless of layers and decals.

8. **Decals and splined road decals composited into terrain (D4).** With item 7, top-down box decals and a **Bezier-spline road decal** (the highway ring) are drawn once into the pages instead of every frame; without VT, the same decals render as projected boxes in the forward pass. **direct** (with VT) / **direct** (projected).

9. **Dirty-region recomposition (D6, ties to mud.ts).** When the mud deformation map or a "crater" event changes an area, invalidate the pages it overlaps; footprints/tyre tracks become cheap. **direct** once item 7 exists.

10. **Skirts and terrain tinting of meshes and grass (B6 and new).** Grass already plans "colour from the terrain underneath at the root": sample the default-sector texture (item 7) or tint map per blade. Rocks/pillar bases: snap vertices within a band to `heightAt` (or the height texture) and blend albedo toward the terrain colour by height above ground, hiding the hard intersection line. Cliff/rock meshes tinted by low-res terrain colour for variety. **direct.**

11. **Extra-channel features (E, snow mode).** A per-material "glint" (sparkle on sand/snow from a hashed micro-normal) and wrap "scattering" on snow. **direct.**

12. **Cutout holes (new, low priority).** A 1-bit-style `R8` mask discarding terrain fragments (e.g. a cave mouth or a tunnel under the highway). **direct**, but there is no content that needs it yet.

## Not applicable

- **Height streaming and predictor compression (VHM, C0–C2, Neville):** heights are procedural (`heightAt`) and fit in one texture.
- **Multiple surfaces, UTS crack fixes:** one procedural surface; item 1's morph avoids cracks.
- **Offline simplification of quadtree branches:** regular geomorphed grids suffice.
- **Deferred full-screen terrain shading via stencil:** Render Lab is forward.
- **Compute-shader indirection updates and composition:** replaced by CPU uploads and quad draws (item 7); compute **needs WebGPU** and is unnecessary here.
- **Runtime BC1/BC3/ASTC encoding of pages:** not possible as a render target in WebGL 2; pages stay RGBA8.
- **Tessellation displacement VT:** no tessellation stage in WebGL 2 or WebGPU (**not feasible**); the dense near ring in item 1 plus POM covers it.
- **AVT sectors (24 mips, 16.8 km, 255 sectors):** one quadtree covers 1400 m.
- **Thermal channel, teleport pre-warming, slow-storage low-res recomposition:** gameplay/platform concerns with no counterpart here.
- **Lighting and shadows:** the talk gives no terrain lighting or shadow technique to adopt.
