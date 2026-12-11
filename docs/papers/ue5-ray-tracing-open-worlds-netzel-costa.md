# Ray Tracing Open Worlds in Unreal Engine 5

**Source:** Aleksander Netzel & Tiago Costa (Epic Games), *Advances in Real-Time Rendering in Games* course, SIGGRAPH 2022 (Vancouver, 8–11 Aug). Slides only (101 pages, no speaker notes). The slides give no URL. The talk covers how Epic built and traced a hardware ray tracing scene for the 16 km² city of *The Matrix Awakens* demo: near/far-field scene split, instance culling, TLAS/BLAS building and memory, ray tracing Nanite meshes, inline ray tracing for Lumen, and BVH traversal performance and debug tools.

## Summary

This is an engine-plumbing talk, not a shading talk. It explains how UE5 keeps a ray tracing scene for Lumen (GI and reflections), ray-traced shadows and Niagara ray-traced collisions affordable in a city with 8.5M Nanite instances (~1.5M loaded at a time). The main idea is two levels of detail for secondary rays. The **near field** (150 m radius, static and dynamic meshes) is traced first. On a miss, rays fall back to a **far field** (1 km radius, static only) made of the automatically generated **HLOD** proxies, where many objects are merged into one simplified instance. Distance, projected-angle and hierarchical culling, plus "culling groups" so buildings are never half in the scene, cut 1.5M instances to ~100K near-field and ~200 far-field instances. That cut TLAS build time from 13 ms to 2 ms and trace time from 3.47 ms to 2.63 ms while keeping distant buildings in reflections and GI.

The rest covers GPU cost and memory. The TLAS instance buffer is built on the GPU from the GPU-driven rendering buffers (0.02 ms). Runtime BLAS builds are budgeted by triangle count per frame and compacted (1218 → 723 MB). BLAS can also be built offline and streamed. Batched builds cut barriers (0.34 → 0.12 ms). Nanite meshes are traced through auto-generated fallback meshes (431K → 6.5K → 800 triangles). Inline ray tracing (RayQuery) replaces the DXR pipeline for all Lumen passes that use the surface cache (0.3–1.7 ms saved on Xbox Series X). Long-tail BVH traversal is capped at 128 iterations: on reaching the cap the ray is forced to report a hit with zero radiance so it does not leak light. The talk ends with traversal statistics and heat-map visualisations. Lumen's surface cache, radiance cache and final gather appear only as one figure pointing to the separate Lumen talk [Wright22]. **Denoising, temporal accumulation, alpha-tested foliage and reflection shading are not covered.**

## Techniques

### Context: what ray tracing is used for in the demo
- Lumen (surface cache, radiance cache, translucency volume, final gather; details deferred to [Wright22]).
- Ray-traced shadows (a sunglasses-on-face close-up shows contact detail that shadow maps lose).
- Niagara: GPU ray-trace-based particle collisions and vehicle-to-world collisions [Buck22].
- A "Large Scale Global Illumination" comparison: with a limited scene representation a distant tower stays dark and flat. With the full representation it picks up bounced sunlight and reflections from neighbouring buildings. This is the motivation for the far field.

### World scale
16 km² city, 8.5M Nanite mesh instances (~1.5M loaded at any time, via World Partition [Dube21]), 7K procedural buildings of millions of polygons each, built from hundreds of small modular pieces. This means a huge number of small instances: each building is hundreds of instances. The challenges they list: expensive TLAS rebuilds, BLAS memory, tracing performance.

### Near field / far field split
- **Near field:** 150 m radius around the camera, static and dynamic meshes, full instance granularity.
- **Far field:** 1 km radius, static meshes only. It reuses the **HLOD** (Hierarchical Level of Detail) meshes built for rasterising World Partition: many objects merged into one instance, simplified geometry, generated automatically. The visualisations show whole city blocks as one instance with baked-down, blurrier textures.
- **Tracing order matters.** Putting both fields in one TLAS and tracing once is wrong. A ray can hit far-field proxy geometry first, because the HLOD proxies overlap and enclose the near-field meshes. The "Naive" image shows the near street replaced by pink HLOD blobs. The simple correct scheme is to **trace the near field, and only on a miss trace the far field.** The more advanced, divergence-aware schemes are in the HWRT section of [Wright22].
- **How to separate them in the acceleration structure:**
  - Option 1: a single TLAS with an instance-mask "far field" bit. Near and far nodes are mixed in the hierarchy, which costs traversal time. The fix is to apply a large offset to one representation so their bounds no longer overlap (avoids most of the overhead).
  - Option 2: separate TLASes. No traversal overhead, cleaner code, and the far-field TLAS can be **rebuilt at a lower rate**. The visualisations compare the two (heat maps of traversal cost).
- **Numbers** (same view):

| Scene | Trace | TLAS build |
| --- | --- | --- |
| 1.5M instances, no far field | 3.47 ms | 13 ms |
| 100K instances, near field only | 2.43 ms | 2 ms |
| 100K instances + far field | 2.63 ms | 2 ms |

  The far field adds 0.2 ms of tracing and restores the distant skyline, which the near-field-only image is missing (black sky where towers should be).

### Instance culling
- Criteria: **distance to camera**; **projected angle** (an instance's angular size from the camera, after Battlefield V [Deligiannis19]: small far objects are dropped); **hierarchical culling** (inferred: cull at a coarser level before testing individual instances).
- **Culling groups:** instances can be culled as a group, because "we don't want partial buildings in the ray tracing scene". A building missing some of its modular wall pieces would leak light and show holes in reflections.
- Result: 1.5M → 100K instances (near field 100K, far field 200).

### TLAS building
- Rebuilt every frame because the culled instance list changes a lot between frames.
- Building a 100K-instance buffer on the CPU was expensive (gathering from many sources, uploading). It moved to a **compute shader that reads the buffers already used for GPU-driven rendering**: no duplicate uploads, no readback for GPU-simulated things such as particles, and culling can run on the GPU.
- GPU cost: instance buffer 0.02 ms; TLAS rebuild 2 ms; "on async queue – 0.3 ms" (likely the cost left on the graphics timeline once the rebuild overlaps on async compute; the slide does not say).

### Geometry: static vs dynamic BLAS
- Static meshes: one BLAS per LOD, built once.
- Dynamic meshes: skinned characters (through UE's skin cache) and materials that move vertices (world-position offset, water) need a compute shader to write vertices and then a BLAS update or rebuild. That means **one BLAS per instance** (GPU time and memory). Mitigations: async compute, **limit the number of BLAS updated per frame**, **aggressive LOD** for the ray tracing copy.

### BLAS build, compaction and offline BLAS
- Runtime builds are a significant GPU cost: limit the BLAS built per frame, with the **budget defined in triangles**.
- Compaction: 1218 MB → 723 MB. It needs extra memory while running (limit compaction commands in flight) and a GPU readback of the compacted size (latency). Meanwhile they render with the non-compacted BLAS.
- Offline build: BLAS streamed from disk as a buffer copy, with no runtime build or compaction. Better BVH quality (faster tracing and smaller): BLAS memory 587.68 MB (runtime, MINIMIZE_MEMORY) vs 509.43 MB (offline, split factor 1). The split factor trades memory for speed:

| Split factor | Avg GPU time | Δ | Memory Δ |
| --- | --- | --- | --- |
| 1 | 29.16 ms | 0 | 0 |
| 1.2 | 29.10 ms | −0.21% | +20 MB |
| 2 | 28.51 ms | −2.23% | +80 MB |
| 3 | 28.38 ms | −2.67% | +112 MB |

- **Batched BLAS build:** a BVH build is four dependent steps (compute Morton keys → sort → build hierarchy → compute AABBs) with a barrier after each. Three separate builds need 12 barriers; batching them puts each step of all builds under one barrier (4 barriers): 0.34 ms → 0.12 ms.

### Ray tracing Nanite meshes
- Still an "open problem" [Karis21]: huge vertex counts (BLAS memory, trace speed), compressed vertex data that is only decompressed while rasterising (incompatible with BLAS build APIs), and streaming that would force frequent BLAS rebuilds.
- Solution: **auto-generated fallback meshes**, two LODs. Example traffic light: Nanite 431K triangles → LOD0 6.5K → LOD1 800. Memory is paid three times (compressed Nanite data, BLAS, fallback vertex/index buffers), so LOD0 is **only streamed in when the TLAS references it**.
- Note: the image pairs show these fallbacks look nearly identical to the Nanite mesh at normal viewing size, so secondary rays tolerate ~1.5% of the triangle count. That is our reading of the images; the slides do not say it.

### Inline ray tracing (RayQuery)
- Lumen evaluates materials through its surface cache rather than through hit shaders, so it needs only one hit group with one closest-hit shader and no any-hit shader.
- A DXR 1.0 pipeline still costs: registers are allocated for the worst shader in the pipeline (one slow stage penalises all, and traversal is part of the pipeline). "Specialized state objects" split the pipeline into buckets by ray-generation-shader register use (>128, >85, >64 VGPRs) and pick one at runtime.
- Ray state saved and restored around shader calls can dominate bandwidth: at 500 GB/s and only 50 bytes per ray, the ceiling is 10 Grays/s.
- Inline tracing in a compute shader (TraceRayInline / Proceed / CommittedStatus) has no separate shaders and explicit ray state, so the compiler can optimise. Used in all Lumen passes that use the surface cache: **0.3–1.7 ms faster on Xbox Series X**, both versions at 50% occupancy (the PIX capture shows the ray-state save/restore code is gone).
- Details: geometry normals are rebuilt through console intrinsics / bindless on PC DXR / a SPIR-V intrinsic on Vulkan. Any-hit and intersection are supported through templated callbacks run during traversal. **Lumen translucency** uses this path (it needs any-hit; inferred from the slide pairing).

### Traversal: long tails and the iteration cap
- Traversal runs as a compute-shader loop with hardware box/triangle tests but no hardware ray reordering. Each ray stays on its thread, so a wave stays alive until its slowest ray finishes. A PIX occupancy capture shows long low-occupancy tails in RadianceCache and LumenReflections dispatches.
- Options considered: (1) sort rays (constant overhead, no guarantee); (2) sort groups of rays by last frame's max iteration count (breaks when directions or BVH change); (3) **limit iteration count** (chosen).
- **Pitfall:** BVH hits are not found in depth order, so stopping early can leave the ray with a far hit or no hit, and light leaks (a sunlit car interior, a bright underpass ceiling). **Fix: when the limit is reached, force a hit and give it zero radiance.**
- Tuning: too low loses geometry (reflections of lights vanish: −0.7 ms); too high saves nothing (0.0 ms). The images show −0.3 ms in between. **128 iterations in all Lumen passes, ~0.5 ms average saving**, "still has issues but good enough". It is very scene-specific.
- Ray sorting, binning or compaction is "not a silver bullet". It depends on the technique (primary vs secondary rays), so measure. Example: Lumen direct lighting, where few threads per wave launch rays, went from 0.93 ms to 0.81 ms after compacting the threads that launch rays.

### Traversal statistics and visualisation
- On-screen statistics averaged over all waves. Example: 563,112 rays, 17,600 wavefronts, 1.83 triangles/ray, 16.04 nodes/ray, 30.85 iterations/wave vs 17.87 iterations/ray (divergence 1.73), occupancy 57.9%.
- Per-iteration occupancy (example: 100% active at iteration 1, 76% at 17, 43% at 35; 73% overall). Low occupancy comes from long tails or conditional TraceRay.
- View modes: triangle IDs, instance IDs, a "performance" heat map, and traversal heat maps split into internal BVH nodes, triangles and total. In the triangle heat map, **bare tree branches, hair and railings are the hot spots**, not the big building surfaces (our reading of the images).
- A runtime heat map found a real bug: a huge red region under a bridge, traced in PIX to vehicle-part instances with oversized bounds.
- A traversal-limit visualisation (∞ vs 128) shows the cap removes the red hot spots along a silhouette.

## For Render Lab

Render Lab has no BVH and no hardware ray tracing. What transfers is the structure of the solution: a cheap near representation traced first, a coarse far representation as fallback, culling and LOD rules for secondary passes, budgeted updates, step caps that fail dark, and heat-map debugging.

1. **SSR with a far-field fallback chain.** The SSR rewrite marches the depth buffer (near field). On a clean miss it continues the same ray through the **top-down height map** that `src/topdown.ts` already bakes (520 m, 2048², trees as solid low-poly), our equivalent of the HLOD far field. Only after that does it fall back to the reflection probe and then the sky. Follow the talk's ordering rule: start the height-field march **where the screen-space ray left the screen or depth range**, not from the surface. The height map's solid tree blobs would otherwise occlude near detail, like the pink HLOD street in the "Naive" image. Fits **A1** (plus A2 water reflections). WebGL 2: **direct**: a 2D height-map march in the same fragment shader, 16–32 steps with binary refinement. Colour at the hit: sample the probe in the hit direction, or a low-res top-down albedo bake (new, small).
2. **Fail dark when the step budget runs out.** The talk's iteration-cap fix maps straight onto SSR. When the march runs out of steps while the ray is still below the depth surface (hidden), do not return "miss → sky probe": that is exactly the light leak they show. Return an occluded result: probe colour scaled by the top-down occlusion term, or zero with low confidence. Make the cap a debug slider and show the leak versus the fix. Fits **A1**. **Direct.**
3. **SSR cost heat map and statistics.** "Show: SSR steps" (steps per pixel as a heat map) next to the planned "Show: SSR hits", plus an optional averaged readout (mean steps per reflective pixel, % hits / height-field hits / probe fallbacks) via a tiny reduced render target read back every N frames. It makes the cost of grazing angles and the effect of the step cap visible, as their traversal views do. Fits **A1** (debug). **Direct** (readback **adapted**: `readPixels` on a 1×1 mip, asynchronously every few frames).
4. **Skip non-reflective pixels.** Their "compaction" result (0.93 → 0.81 ms when few threads launch rays) translates to not running SSR on pixels with zero reflectivity. In WebGL, write the existing reflectivity mask into the stencil buffer (or a depth-test trick) so the SSR pass never shades those pixels, instead of an early `return` that still costs divergent waves. Fits **A1**. **Adapted** (stencil with the composer's depth/stencil attachment; fall back to early-out if three's post chain makes stencil awkward).
5. **HLOD tier for the forest.** Beyond the impostor distance, merge every tree in a terrain chunk (e.g. 64 m) into **one** low-poly mesh (`BufferGeometryUtils.mergeGeometries`) or one chunk-impostor card set. That gives one draw call per chunk, as the far field collapses blocks to one instance (1.5M → 200 far-field instances). Use the same merged chunks as the geometry for the top-down bake, the reflection probe and the planar water reflection. Fits **B4/B5** (new sub-item "HLOD chunks") and **B7**. **Direct.**
6. **A reflection-LOD bias for secondary views.** As with Nanite fallbacks (431K → 6.5K → 800 triangles), secondary views tolerate far less geometry. The planar water reflection, the live probe and the top-down bake should draw trees one LOD lower than the main view (impostor/HLOD sooner, no grass, no particles). The probe already skips grass and particles; extend this to a per-pass LOD bias. Fits **A2** (water reflection) and the **probe** (`src/probe.ts`). **Direct** (choose LOD per camera in `onBeforeRender`, or swap layers).
7. **Projected-angle (screen-size) culling and culling groups.** Cull or LOD by `radius / distance` against an angle threshold rather than by raw distance (already planned in **B5**; the talk confirms this is what shipping engines use for secondary scenes). Add **culling groups**: decide LOD and visibility per tree cluster or chunk, not per tree, so a reflection or probe never shows half a cluster. Fits **B5**, probe. **Direct.**
8. **Budgeted, staggered updates for secondary structures.** The far-field TLAS is rebuilt at a lower rate, BLAS builds are budgeted in triangles per frame, and only a few dynamic BLAS update per frame. Render Lab already does this for the probe (one face a frame) and CSM (stagger far cascades). Apply the same rule to new structures: re-bake the top-down height map only when the sun or scene changes; re-bake impostor or HLOD chunks with a per-frame triangle budget; re-pick foliage LODs a slice of chunks per frame instead of all after 2 m of movement. Fits **B5** (per-frame LOD choice) and **B7**. **Direct.**
9. **Static-only far field; dynamic objects only near.** The far field holds static meshes only; dynamic and wind-animated geometry stays in the near field. For the boat (A3) and wind-swayed trees: keep the top-down height map and HLOD chunks static (no wind, no boat), and let screen-space passes handle moving things. Document the small mismatch (a reflection of a swaying tree from the height field does not sway). Fits **A3/B3** (design rule). **Direct.**
10. **Reuse the GPU-driven instance list for secondary passes.** Their TLAS instance buffer is built from the same buffers as GPU-driven rasterisation, with no duplicate upload. If B7 lands (transform-feedback culling), feed the same compacted instance buffer to the probe and reflection passes rather than culling again on the CPU. Fits **B7**. **Adapted** in WebGL 2 (transform feedback output bound as an instanced attribute buffer; no indirect draw, so the instance count needs a readback or a fixed max count with degenerate instances). Cleaner with **needs WebGPU** (compute + indirect draws).
11. **Far-field GI (idea only).** The "Large Scale GI" slide shows distant buildings receiving bounce light only when the far field exists. In Render Lab terms, a screen-space GI pass (E: "Screen-space GI / bent normals") could take its off-screen and long-range bounce from the top-down height map and a low-res top-down albedo/irradiance bake: a crude far-field "surface cache" in 2.5D. Fits **E**. **Adapted** (2D textures and fragment passes; true surface cache / radiance cache as in Lumen would **need WebGPU** and more).

## Not applicable

- **TLAS/BLAS building, compaction, offline BLAS streaming, split factor, batched builds:** hardware acceleration-structure management; WebGL 2 has no ray tracing API (WebGPU does not either today). **Not feasible.**
- **Inline ray tracing, RTPSO "specialized state objects", ray-state bandwidth:** DXR/console pipeline details. **Not feasible.**
- **Instance mask + large offset trick:** specific to mixing two fields in one BVH. Our analogue is simply keeping the height map and depth buffer as separate structures.
- **Nanite fallback meshes as such:** we have no Nanite. Only the "secondary views get much coarser LODs" lesson transfers (item 6).
- **Ray sorting/binning by previous-frame iteration count:** needs compute and wave-level control; fragment shaders in WebGL 2 cannot reorder work.
- **Niagara ray-traced particle and vehicle collisions:** needs ray queries; a depth-buffer or height-map collision for particles would be a different technique.
- **Skin cache / compute vertex updates for dynamic BLAS:** no BLAS to update; vertex animation in Render Lab lives in vertex shaders.
- **Denoising, temporal accumulation, alpha-tested foliage in secondary rays, surface/radiance cache internals:** not covered by this talk (see [Wright22] for Lumen; the SSR temporal and denoise plan in A1 must draw on other sources).
