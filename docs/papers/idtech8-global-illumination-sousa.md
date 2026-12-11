# Fast as Hell: idTech 8 Global Illumination

**Source:** Tiago Sousa (id Software), *Fast as Hell: idTech 8 Global Illumination*, Advances in Real-Time Rendering in Games course, SIGGRAPH 2025 (slides with speaker notes, 38 pages; no URL given). How id replaced baked lightmaps and irradiance volumes with a fully runtime, hardware-ray-traced probe + radiance-cache GI that ships at 60 Hz on every platform in DOOM: The Dark Ages (an earlier version shipped in Indiana Jones and the Great Circle).

## Summary

idTech 7 (DOOM Eternal) lit static opaque geometry with path-traced lightmaps (2-band SH, baked on up to 64 cloud machines) and everything else with baked irradiance volumes and hand-placed reflection cube maps. DOOM: The Dark Ages has 4–10x bigger levels and ~1.7x as many of them (22 vs 13; ~5,000 km² of walkable area in total). Sousa estimates that keeping the old pipeline would have meant 16–100 h of baking per level, 44–110 GB on disk, 9.5–24 TB of network storage and a 27–68 day turnaround for a full re-bake. So idTech 8 bakes nothing for diffuse GI.

Every target, including the low end (Xbox Series S), has hardware ray tracing, which id treats as "a visibility tool", but "can't trace many rays". The design therefore traces few rays and leans on caches. Per frame:

1. **Update light grid:** world-space cascaded binning of lights, probes and decals so ray hits can be lit.
2. **Sample world visibility:** probes of one irradiance-volume cascade and one local volume trace 16–64 visibility-only rays each; hits are stored compactly and registered in a spatially hashed world radiance cache.
3. **World radiance cache:** the cache entries touched this frame (~20k) are shaded with the normal raster lighting code; multiple bounces come from reading the previous frame's irradiance volumes.
4. **Irradiance volumes:** the probes' rays look up the cache (sky on miss), get integrated into an octahedral irradiance + visibility atlas (DDGI-style), blended with the previous frame.
5. **Final gather:** 1 ray per pixel at ½ or ¼ resolution, no shading: screen-space hit first, else world radiance cache, else irradiance volumes. Stored per pixel as 2-band SH.
6. **Denoise** (bilateral spatial), **upscale** (bilateral + temporal).
7. A **froxel irradiance volume** (shared with volumetric fog) lights transparencies.

Specular stays mostly as before: SSR, then RT reflections on very smooth surfaces only (disabled on consoles), then reflection probes, now re-fitted to the runtime irradiance. A screen-space directional occlusion pass restores small-scale detail missing from the ray-tracing geometry. Total: ~1.7–2.1 ms serial, ~1.4–1.8 ms with async compute on consoles.

## Techniques

### Cascaded light grid (lighting the ray-traced world)
**What:** clustered binning in world space instead of frustum space, because ray hits land off-screen. Introduced in the DOOM Eternal RT update. **How:** 8 cascades of 16×16×16 cells, exponential distribution; the first cascade spans 32 m with 2 m cells. Up to 64 ids per cell in three types: lights (16-bit), reflection probes (8-bit), decals (16-bit). One async compute dispatch, 4×4×4 thread groups, hierarchical: the CPU marks items whose AABB lies fully in a cascade; a coarse pass culls item OBBs against coarse cells into ordered flat bit arrays in group-shared memory [Drobot2017] (ordering keeps decal/probe sort order); a detailed pass culls against the final cells. **Numbers:** ~0.2 ms consoles, ~0.1 ms PC; 30 MB (mostly from up to 30k decals and double-buffered inputs); limits 4k lights / 30k decals retail. Also used for particles and glass (per-vertex particle lighting with frustum clusters broke for vertices outside the frustum). **Pitfall:** like any clustered scheme, far cascades have big cells and therefore more overdraw; 16³ was the memory/perf sweet spot. Character "light rigs" (art lights keeping characters readable) are skipped in the RT world.

### Cascaded and local irradiance volumes (the probe grid)
**What:** a DDGI-like probe grid [Majercik2019]. **How:** 6 camera cascades of 16×16×16 probes (12³ on lower specs) plus hand-placed local volumes of 10×10×10 (up to 100). Probes sit at cell centres. **Interleaved updates:** each frame updates exactly one cascade and one local volume. Each probe traces 64 / 32 / 16 visibility rays per frame by platform/setting (ray from probe centre to a max distance). Probe data lives in one atlas: octahedral mapping [Dachsbacher2008], 8×8 texels per probe (10×10 with borders), RGB9E5 irradiance + RG16F visibility (the DDGI distance/distance² pair, by inference from "similar storage to DDGI"), 2560×1585 texels, 64 MB (30 MB low spec). The update is one compute dispatch over the current frame's volumes: 8×8 threads = up to 64 ray ids; each ray's hit point (probe centre + dir × hit distance) is hashed to fetch radiance from the world radiance cache, sky on miss; irradiance per texel [Greger1998] is accumulated with the previous frame. **Cost:** 0.035–0.08 ms.

### Visibility sampling and packed hits
Rays trace visibility only. A hit stores 128 bits: shader-binding-table index (23 bits) + 9 bits of primitive id; instance index (24 bits) + 8 more bits of primitive id; barycentrics; hit distance. Shading is deferred to the cache step, so material evaluation runs once per cache cell, not once per ray (a "ray-traced visibility buffer"). **Cost (world sampling):** 0.08–0.45 ms.

### World radiance cache (spatial hash)
**What:** a sparse world-space cache of shaded radiance, after Gautron 2020. **How:** a 1D array indexed by a hash of quantised position plus LOD; 25 cm cells, with cell size doubling in LOD steps with camera distance (`lod = exp2(floor(log2(1 + dist / LOD_DIST)))`); collisions resolved by linear probing over the next N slots ("fingers crossed we fit, else we have to drop some results"). Each ray hit atomically appends its cell to a per-shader active list and stores its ray/probe id there. Then one async indirect dispatch per material shader (fewer than 10) shades the active cells with the same lighting code as raster; the previous frame's irradiance volumes provide further bounces. **Numbers:** 14 MB; ~20k entries shaded per frame, each reused for N frames; 0.11–0.21 ms.

### Final gather (per-pixel)
1 cosine-weighted ray per pixel around the pixel normal, blue-noise directions, at ½×½ or ¼×¼ resolution by quality setting. No shading at all; three caches in order: (1) **screen space**, if the hit is inside the frustum and unoccluded; (2) **world radiance cache**, if the hit cell is valid; (3) **irradiance volumes**. The result is stored as 2-band (L1) SH in 3 × RGBA16F targets (R = L0, GBA = L1 per colour channel): "each pixel is an irradiance probe", so normal maps keep directional detail at full resolution after upscaling, as lightmaps did. **Cost:** 0.39–0.6 ms (the biggest single item). Low vs high quality: a bit softer, loses some directional detail.

### Denoise and upscale
Spatial: separable "bilateral" Gaussian at gather resolution (admittedly not truly separable, but fast), group-shared FP16, weighted by normal, depth [Sloan2007][Yang2008] and hit-distance deltas. Upscale: 4-tap Poisson bilateral (normal/depth), then a temporal filter [Mattausch2010] with a per-fragment valid-frame counter: `New = (n·Prev(reprojected) + Curr) / (n + 1)`, `n = min(n + 1, n_max)`. TAA later acts as one more temporal filter. **Cost:** denoise 0.18–0.52 ms, upscale 0.45–0.72 ms. **Pitfall:** history stored as RGB9E5 where supported, else RGBA16F; never R11G11B10F, which shifts colour toward green/yellow, bands, and cannot represent pure white (slide 25).

### Indirect specular
Reflection probes stay (BC6H cube array, tile/cluster/light-grid binning) but no longer wait for a lightmap bake; AMD CubeMapGen was replaced by an in-house, multithreaded, tile-based GGX prefilter. **Re-fit** [Lazarov2013][Hobson2019]: `reflection = (probe reflection / probe irradiance) × frame irradiance`, using the runtime GI as the frame irradiance; this removes glowing corners and picks up local bounce colour. Order: SSR, then RT reflections, then probes by smoothness. RT reflections run at ½ or ¼ res with their own temporal upscale, only above a minimum smoothness, simple BRDF only; "usually fairly fast (~2 ms)" but **disabled on consoles** for performance. "SSR + probes was always the fallback plan."

### Transparencies: froxel irradiance volume
The volumetric fog's froxel pass [Wronski2014] already samples the irradiance volumes, so it also writes 2-band SH irradiance per froxel; particles, glass etc. read it instead of repeating lookups. 50 MB (25 MB low spec). Blended surfaces re-fit reflection probes against it.

### Directional occlusion (compositing)
Screen-space directional occlusion [Landis2002][Ritschel2009]: ray-march the hemisphere, store the average unoccluded direction (a bent normal), denoise + temporal filter. It restores detail absent from the BLASes (lower LODs, POM surfaces), and is used for contact shadows for every light and for specular occlusion.

### Performance (shipped, mission-4 hotspot)
| | Series S 900p | Series X 1440p | PS5 1440p | PS5 Pro 1800p | PC (RTX 4080) 4K |
| --- | --- | --- | --- | --- | --- |
| World sampling | 0.38 | 0.27 | 0.45 | 0.083 | 0.091 |
| Radiance cache | 0.2 | 0.21 | 0.109 | 0.11 | 0.109 |
| Irradiance volumes | 0.08 | 0.08 | 0.046 | 0.035 | 0.07 |
| Final gather | 0.6 | 0.535 | 0.489 | 0.385 | 0.5 |
| Denoise | 0.208 | 0.18 | 0.266 | 0.22 | 0.52 |
| Upscale | 0.65 | 0.59 | 0.69 | 0.72 | 0.445 |
| **Serial** | ~2.11 | ~1.9 | ~2.05 | ~1.92 | ~1.7 |
| **Async** | ~1.71 | ~1.4 | ~1.55 | ~1.82 | n/a |

Async compute saves ~0.4–0.5 ms on consoles; Sousa doubts the target would have been met without it. Note that denoise + upscale cost more than the tracing.

### What the talk does not cover
No non-RT fallback: the minimum spec is RT-capable. Dynamic objects are not discussed explicitly; the claim is "consistent lighting for static/dynamic/transparencies", which (inference) follows from everything being traced at runtime against the current TLAS and from dynamic surfaces reading the same per-pixel gather. Light leaking is not discussed beyond the DDGI-style visibility term.

## For Render Lab

Render Lab has no ray tracing and no compute, but its sky/probe PMREM, GTAO and top-down occlusion already give it the "last cache" layer. The idTech 8 structure (cheap per-pixel gather that falls back through progressively coarser caches, probes refreshed a slice per frame) maps well onto a rasteriser if the "rays" for probes become cube captures.

1. **Runtime irradiance probe grid relit over frames.** A grid around the plaza (e.g. 8×4×8 at 4–6 m spacing; sizes are our guess) where each probe is a tiny cube capture (16² per face, low LODs, no grass/particles, reusing `probe.ts`'s capture path), projected to L1 SH by a downsample/reduction shader and written into three RGBA16F `Data3DTexture`s (L0+L1 per colour, as id's per-pixel layout). Update 2–4 probes a frame, i.e. id's "one cascade per frame" interleaving; recapture when the sun moves. Captures read the previous grid for ambient, giving multi-bounce over time like id's radiance cache reading last frame's volumes. Shaders sample the 3D texture trilinearly with the surface normal: the colonnade picks up warm plaza bounce, the forest floor goes green. Fits **new batch (GI)**, or as the substance of batch E "Screen-space GI / bent normals". **Feasibility: adapted** (rasterised cubes instead of RT rays; rendering into 3D texture layers works in WebGL 2 via `WebGL3DRenderTarget`; SH projection by a fragment-shader reduction instead of a compute dispatch).
2. **Leak control.** DDGI-style visibility (mean distance and distance² per octahedral texel, Chebyshev test) needs a per-probe octahedral atlas; cheaper alternatives are offsetting the sample position along the normal and weighting probes by the top-down height map from `topdown.ts` (probes under the canopy or below terrain get weight 0). **Adapted** (atlas version is a 2D texture of 8×8 octahedral tiles, rendered by fragment shaders: feasible but more work).
3. **Camera cascades.** A second, coarser cascade that scrolls with the camera (toroidal addressing) for the hills and lake, updated on alternating frames with the near grid, like the existing staggered CSM cascades. **Adapted.**
4. **Screen-space final gather with cache fallback.** Batch E's SSGI item, built id's way: at ½ or ¼ res, 1 cosine-weighted blue-noise ray per pixel marched in screen space against the depth buffer (reusing the SSR rewrite's marcher from batch A1); on hit read the previous frame's lit colour (reprojected), on miss/offscreen fall back to the probe grid (item 1), then to the PMREM/sky. Store per-pixel L1 SH in 3 MRT targets so normal maps survive the upscale. **Adapted** (no world radiance cache tier; MRT and float targets are fine in WebGL 2; costly on weak GPUs, so ¼ res default).
5. **GI denoise + upscale chain.** Bilateral separable blur weighted by normal, depth and hit distance; 4-tap bilateral upscale; temporal accumulation with a per-pixel frame counter, `n_max` ~16–32, reset on disocclusion. Also a teaching point: in id's numbers, denoise + upscale cost more than tracing. **Direct** (ordinary `ShaderPass`es; needs normals, which the forward renderer must output via an extra target or normal pre-pass, as GTAO already needs).
6. **Reflection probe re-fit.** In `probe.ts` users: `reflection × (local irradiance / probe irradiance)`, with the probe irradiance taken from the cube's SH (or the PMREM's roughest mip) and local irradiance from the grid (item 1), or, before that exists, from sky irradiance × GTAO × top-down occlusion. Fixes the baked plaza probe glowing in the forest and under the colonnade. A toggle "Probe re-fit: off/on" shows it well. Fits **batch 2 follow-up / new**. **Direct.**
7. **Bent normals / directional occlusion.** Extend GTAO to output the average unoccluded direction; use it to sample irradiance (grid or SH) and for specular occlusion. Fits **batch E "bent normals"**. **Direct/adapted** (GTAO already computes horizons; bent normal comes almost free; needs one more channel).
8. **Froxel irradiance for particles and fog.** When batch E's froxel fog lands, have it store L1 SH from the probe grid per froxel and let particles/rain sprites read it, so particles near the warm plaza tint. **Adapted** (3D textures written slice by slice; or simply sample the probe grid per particle vertex, which is cheaper here).
9. **Storage format note.** WebGL 2 cannot render to RGB9E5 and R11G11B10F float rendering is patchy; use RGBA16F for SH and history, which avoids the colour shift id warns about. **Direct.**
10. **Debug views.** "Show → GI probes" (spheres shaded by each probe's SH, as in id's slide 20), "Show → GI source" (screen hit / probe / sky per pixel), and "Show → SH L1" channels. **Direct.**

## Not applicable

- **Hardware ray tracing** for probe rays, final gather and RT reflections: **not feasible** in WebGL 2 (or WebGPU today).
- **Spatially hashed world radiance cache** with atomic append lists and indirect dispatch per material: **needs WebGPU** at minimum (atomics, storage buffers, indirect dispatch), and its value comes from RT hit points; without ray tracing there is nothing to feed it.
- **Packed RT visibility hits** (SBT index, instance, barycentrics): RT-only.
- **Cascaded world-space light grid** with thousands of lights/decals: three.js forward shading with a handful of lamps does not need it; only worth it if the GI captures ever needed many lights.
- **Async compute** overlap: no async queues in WebGL.
- **Baked lightmap pipeline** of idTech 7 (cloud baking, BC6H/BC1 SH lightmaps): the talk's point is to leave it; Render Lab already avoids baking.
- **RGB9E5 render targets:** not colour-renderable in WebGL 2.
