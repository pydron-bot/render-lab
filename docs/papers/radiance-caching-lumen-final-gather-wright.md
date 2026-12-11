# Radiance Caching for Real-Time Global Illumination

**Source:** Daniel Wright (Epic Games), SIGGRAPH 2021 Advances in Real-Time Rendering in Games course. Slides only, no notes. Covers **only the opaque final gather** of Lumen (UE5): how ½ ray per pixel becomes stable GI by tracing from a sparse set of **screen-space probes**, importance sampling and filtering in probe space, and handing distant lighting to a **world-space radiance cache**. Surface cache, software/hardware tracing and reflections are other talks.

Related: [Lumen (Wright et al. 2022)](lumen-real-time-gi-wright.md) is the full system; [idTech 8 GI](idtech8-global-illumination-sousa.md) and [Frostbite surfel GI](frostbite-surfel-gi-apers.md) are the other final-gather designs in this collection.

## Summary

**Problem.** Good GI needs ~100 rays/pixel outdoors and 500+ indoors; consoles afford ½. **Irradiance fields** (probe grids, Tatarchuk/McGuire) leak, over-occlude, need placement, update slowly and look flat, because irradiance near occluders is higher-frequency than the grid. **Screen-space denoisers** (SVGF, ReBLUR) start from a fixed rate that is too noisy, and get noisier as the bright feature (a window) gets smaller.

**Approach.** Incoming light is coherent where geometry normals are not, so **downsample the incoming radiance, integrate against the BRDF at full resolution**, filter in radiance-cache space rather than screen space, importance sample better in the first place, and use a world-space cache for distant light.

**Screen probes.** Placed on the G-buffer every 16 px (1/16 res), each an **8×8 octahedral** radiance + hit-distance tile in an atlas with borders, directions uniform in world space so neighbours' texels match. **Adaptive placement**: hierarchical refinement places extra probes where interpolation from the coarse grid would fail (depth/normal discontinuities), packed at the bottom of the atlas with a hard cap. Probe grid and directions are **jittered** each frame and placed directly on pixels (no leaking); interpolation uses **plane-distance weighting** so foreground misses don't leak onto background, and the jitter offset goes into interpolation (spreading probe differences spatially, effectively widening TAA's 3×3 neighbourhood).

**Importance sampling.** Product of two PDFs per octahedral texel: **lighting** = last frame's probe radiance reprojected (rays are already indexed by position and direction; world-cache fallback on disocclusion), **BRDF** = accumulated from the pixels that will use the probe. **Structured importance sampling** maps onto the octahedral mip quadtree: start uniform, sort by PDF, and for every 3 rays below the cull threshold, **supersample** a high-PDF ray at the next mip (keeps a fixed ray count so trace lanes stay full; rays store coord + mip, then composite back into the uniform layout). The lighting PDF is not allowed to cull (it's approximate), and culled rays are down-weighted in the spatial filter (fixes darkening in corners).

**Spatial filter in probe space.** 3×3 probes ≈ a 48×48 screen filter, depth weighting only. Neighbours' matching octahedral texels are gathered with an **angle-error weight** from reprojecting their hit points — filters distant light, keeps local shadows. Since distant hits never get rejected, **clamp neighbour hit distance to your own** before reprojection to keep contact shadows.

**World-space radiance cache.** Distant lighting changes slowly and its noise grows with distance; long traces are slow. A **3D clipmap** of probe indices around the camera, **32×32 octahedral** radiance + distance probes, placed only where screen probes will interpolate. Screen probe rays trace a short distance (covering the world probe footprint plus skipped distance); world probe rays **skip** their interpolation footprint (no self-lighting). **Sphere parallax** reprojects the screen ray's endpoint onto the world probe sphere to stop leaking. Probes persist across frames, a subset re-traced to pick up changes; a **fixed budget** of full-res probes, extra cache misses at lower res, updates skipped when over budget; BRDF-importance resolution up to 64×64 near the camera. Neighbour filtering uses a single occlusion test against probe depths. Also feeds hair, translucency, multi-bounce.

**Full resolution.** Convert each screen probe to **3rd-order SH** for diffuse (coherent loads, Ramamoorthi integration; direct BRDF sampling with mips caused self-lighting). **Rough specular** reuses probes (GGX directions sampling probe radiance), handing off to ray-traced reflections at low roughness. Contact shadows lost by downsampled tracing come back via a **full-res screen bent normal** from short screen traces (~16 px, the probe spacing), combined Mayaux-style: probe GI is far-field, bent normal gives near-field occlusion + a multi-bounce approximation. **Temporal filter** with depth rejection, plus **hit velocity** stored per trace: when traces hit fast-moving objects, switch to a fast mode (less temporal, more spatial).

**Cost (PS5, 1080p→4K TSR):** place 0.13, rays 0.35, trace 1.07, filter 0.24, interpolate+integrate 0.62, temporal 0.32, bent normal 0.39 → **3.74 ms**; scaled down (1/32, 1/128 res, ⅛ ray/px) 2.15 ms.

## Techniques

- Screen-space probes (8×8 octahedral, every 16 px) with adaptive refinement and jitter.
- Product importance sampling (reprojected radiance × accumulated BRDF) via structured sampling on the octahedral mip quadtree, fixed ray count.
- Probe-space spatial filter with angle-error weighting and hit-distance clamping.
- World-space clipmap radiance cache, sphere parallax, footprint skipping, fixed trace budget.
- Probe → SH3 for diffuse; GGX reuse of probes for rough specular.
- Full-res screen bent normal for near-field occlusion.
- Hit-velocity-driven temporal response.

## For Render Lab

Render Lab has no ray tracing (WebGL or WebGPU), so "trace" here means A1's screen-space marcher, the `topdown.ts` height map and the F1 grid. The structure still carries over:

- **F4 (screen-space GI, adapted → 🧮).** Restructure F4 as **screen probes** rather than per-pixel rays: one probe per 16×16 px tile, 8×8 octahedral texels, rays marched in screen space with the F1 grid as the world-space cache on a miss (Lumen's two-level split, with the grid standing in for the world cache), probe-space 3×3 filter with depth weighting, then SH3 per probe and full-res integration. Jittered placement on pixels, plane-distance interpolation. In WebGL 2 this is a few full-screen passes into an atlas render target; in WebGPU, compute with storage buffers (🧮, much simpler, and enables the fixed-count ray compaction).
- **F4 importance sampling (🧮).** Reprojected last-frame probe radiance as the lighting PDF and a cosine/BRDF PDF; the "cull 3, supersample 1" trick on the octahedral mips. Needs compute to do cleanly.
- **F4 hit-distance clamp + angle weighting.** Directly useful even with screen rays; it's what keeps the contact darkening under colonnade arches.
- **F5 (hemispherical occlusion).** The full-res bent normal from ~16 px screen traces as Lumen's near-field term matches F5's GTAO bent normal: make F5's bent normal the near-field pair of F4's probe GI.
- **F1 cascade.** World cache details worth taking: clipmap of probe indices, probes only where something will interpolate, **fixed update budget** with lower-res fallback on cache misses (F3's priority updates), footprint skipping and sphere parallax when a screen ray hands off to the grid.
- **G rough specular (direct).** Rough reflections from the screen probes / F1 grid via GGX-sampled directions instead of the single PMREM probe, handing off to A1's SSR at low roughness.
- **Show: screen probes** (probe positions, adaptive probes in another colour, octahedral atlas view) and **Show: GI rays per probe** under F7.

## Not applicable

- Hardware/software ray tracing against SDFs and triangles; Lumen's surface cache (covered in the 2022 talk).
- TSR upscaling specifics.
