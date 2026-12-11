# Shipping Dynamic GI (Global Illumination Based on Surfels, 2024 update)

**Source:** Diede Apers (Frostbite, EA), *Shipping Dynamic GI*, Advances in Real-Time Rendering in Games course, SIGGRAPH 2024 (slides with speaker notes, 48 slides / 67 pages; no URL given). An update on GIBS three years after the 2021 Advances talk (Halén & Hayward, *Global Illumination Based on Surfels*): what changed in the probe and surfel systems, the compute and ray-tracing optimisations that took it from ~6–7 ms to ~2.5 ms, and how it shipped in College Football 25 and is used in Skate.

## Summary

Frostbite has several diffuse GI systems: Flux (fully precomputed), Enlighten (partially dynamic) and GiGrid (streamed irradiance volumes for both). They are costly to author and cannot handle large open worlds, destruction, or procedural / user-generated content. GIBS, started as research at EA SEED, is the fully dynamic option: meshes, materials and lights can all change at runtime and nothing needs authoring to get a result.

The talk explicitly does **not** re-describe the 2021 system and adds no new subsystems. The architecture is still:

- **Inputs:** the G-buffer (depth, vertex normal, instance ID) to spawn surfels; a TLAS of opaque meshes (vertex normal, material ID) for hardware ray tracing.
- **Surfels:** persistent surface elements spawned from the G-buffer. They decouple the ray-tracing rate from the shading rate. Persistent and newly spawned surfels are ray traced every frame.
- **Probes:** a camera clipmap of irradiance probes, ray traced in an amortised way. They light everything that does not go through the deferred path (transparents, the CFB crowd and players).
- **Outputs:** an indirect-irradiance buffer plugged into Frostbite's deferred tiled lighting, plus the probe clipmap for all other lighting.

What is new since 2021: probes rebuilt DDGI-style (octahedral irradiance + variance depth) under a tight memory/ray budget; three surfel production bugs fixed (normals, ray-origin bias, missing coverage); and a set of RT optimisations, the most interesting being **short rays (20 m) that fall back to the probe clipmap**, which cut cost *and* converge faster. Results: Skate on Xbox Series X at native 1440p averages 2.5 ms (max under 3 ms) with ~100k surfels, ~25k probes and at most 200k rays a frame; CFB25 runs GIBS fully dynamic at 30 Hz and freezes it (apply only, under 2 ms) during 60 Hz gameplay.

**How it differs from the other GI talks summarised here.** idTech 8 (Sousa) is probe-first: DDGI-style cascades, a hashed world radiance cache, and a per-pixel final gather of 1 ray per pixel at ½–¼ res. GIBS instead caches irradiance **on the surfaces themselves** (surfels) and has no per-pixel rays: pixels just interpolate nearby surfels, and probes are a secondary cache for off-pipeline objects, short-ray fallback and missing coverage. CoD (Roughton) is a baked pipeline whose contributions are encodings and occlusion of probe/lightmap lighting; GIBS bakes nothing.

## Techniques

### Clipmap probe system (rebuilt, DDGI-style)
**What:** replaces hardware-trilinear SH probes with octahedral irradiance plus variance depth and software interpolation, "very similar to DDGI" (Majercik et al. 2019). **Why:** without the variance-depth (Chebyshev) attenuation, dark probes under the CFB stands leaked through onto the crowd.
**Numbers:** up to 3 clip levels of 32×32×32 (target maximum ~100k probes); Skate uses 32×8×32 × 3 ≈ 25k (reduced height density). Memory is matched to the surfel system: ~100 MB, so ~1 KB per probe at 4 bytes per texel. One 16×16 atlas (with the 2-texel border bilinear needs) would fit, but two atlases are needed; 12×12 + 10×10 was considered, but depth resolution mattered more, so: **depth 14×14 (incl. border) = 784 B, irradiance 6×6 = 144 B (4×4 interior = 16 directions), 96 B filter/misc data.**
**Ray budget:** also matched to surfels, 100k rays: 1 ray per probe per frame at most, but the inline convolution into the 4×4 irradiance needs ≥16 rays per probe. So only **~6k probes are traced per frame** (16 rays each). Per frame, one clipmap level is considered; probes are prioritised (+ newly placed probes, e.g. after the clipmap scrolls with the player; − probes with no nearby geometry) and the top ~6k updated.
**Responsiveness:** amortisation adds latency, so probe hysteresis (blend with history) is driven by the same **Multi-Scale Mean Estimator (MSME)** used for surfels (Stachowiak 2018). One set of statistics per probe, no directional information; "works out fine".
**Tried and dropped:** 1 ray per probe per frame accumulated into a back-buffer atlas then convolved into a front-buffer atlas: double-buffering the depth atlas and copying probe data each frame cost too much.

### Surfel spawning and the normal problem
Surfels are spawned from the G-buffer by a **coverage heuristic**, amortised over several frames (so newly revealed surfaces fill in progressively), and recycled constantly (Skate: ~100k alive at once). The talk gives no spawn thresholds, density targets, radii or lifetimes (those are in the 2021 talk, not this document).
**Pitfall:** surfaces with noisy depth and shading normals (a tree in the example) made the coverage heuristic over-spawn, causing visual inconsistencies and random performance spikes from very dense cells in the acceleration grid. Reconstructing the geometric normal from depth either gave bogus normals or refused to spawn where the depth plane was not reconstructible. **Fix:** export the **vertex-interpolated normal** during G-buffer laydown and spawn with it. Same coverage with fewer surfels and fewer high-density grid entries.

### Surfel ray-origin bias
Rays start at the surfel and need an offset to avoid self-hits. Surfel positions are reconstructed from the depth buffer and view matrix of the frame they were spawned in; depth is non-linear, so the **reconstruction error is unique per surfel**. A global conservative bias skipped too much space and let rays escape through the ceiling of an underground garage (light leaking). **Fix:** compute the error bound from depth-buffer precision at spawn and **store a bias per surfel**.

### Missing coverage: probe fallback
On disocclusion surfels have not spawned yet, so pixels go dark and then pop. The 2021 system used a per-grid-cell average as fallback, which fails in cells with no surfel. Now pixels **sample the probes when surfel coverage is below a threshold**: probes exist everywhere, so this costs no extra storage or GPU time.

### Surfel storage, acceleration grid and apply
Surfels live in a 3D acceleration grid, **binned twice per frame**: once for the transformed persistent surfels (persistent surfels are transformed each frame, presumably with their instance, inferred) and once more to include new spawns. Surfel iteration loops are **scalarised** (data loaded through the scalar memory path), which cuts bandwidth across several dispatches. **Screen tiles are classified** into surfel-lit and probe-lit so each tile only runs its own shader path. The apply pass evaluates surfels at **half resolution (quarter rate) with a cheap spatial upscale**: 0.56 ms at 1440p. A stochastic apply (ReSTIR selecting n surfels per texel) was tried and lost to the naive loop. Hashing, per-cell counts, surfel struct layout and the per-pixel weighting function are not described in this talk.

### Ray tracing: scene simplification
Only **opaque, non-alpha-tested** geometry goes into the acceleration structures (so all vegetation is missing from the GI view), and hits use a **simplified diffuse albedo: one colour per mesh-material subset**, not the full material graph. The radiosity material is authored by hand for now; an automatic system exists for future use. An offline mesh pipeline splits large and merges small geometry and rotates meshes to align with their local axes for better BLASes; **offline BLAS build** (on platforms that allow it) gave −15% traversal on static geometry, selective **rebraiding** (per-mesh heuristics, adjustable threshold) another −5%. Debug views: traversal cost per pixel, per triangle and per mesh (the stadium roof stood out).

### Ray tracing: pipeline and ray types
Ray tracing runs as inline tracing in compute (DXR 1.1 style), with indirect dispatch arguments so work is compacted; async queue when the frame allows; BLAS/TLAS builds always overlap the G-buffer pass so surfels can spawn and trace right after it. Over 50 compute dispatches per frame, 6 of which issue rays. RDNA-specific tuning.
- **Primary rays** start at a surfel or probe centre. Miss → sample the sky/environment. Hit → closest hit's distance, geometric normal (a console intrinsic) and material ID (for the simplified albedo).
- **Secondary (shadow) rays** from the primary hit estimate direct light: reservoir sampling over N candidate lights picks one, and a single shadow ray is traced, **or the light's shadow map is sampled instead** when it has one, which removes many rays.
The talk does not say how many rays each surfel gets (inference from the budget: ~200k rays total with ~100k for probes leaves on the order of 1 ray per surfel per frame in Skate), nor whether hit points read surfel/probe irradiance for further bounces (multi-bounce is not discussed beyond the probe fallback below).

### Short rays with probe fallback
Primary rays were capped at 1000 m but their intersection count is unbounded and unpredictable, so single long rays kept wavefronts alive with idle lanes. Options: cap traversal iterations, shorten rays to **20 m**, or both. A terminated ray needs a fallback: when a surfel ray reaches 20 m without a hit, it **samples the nearest clipmap probe's irradiance in the ray's direction**. Biased (finite probe resolution, and it stores irradiance, not radiance), but it **converges faster**: inside a building lit from outside, probes already cover the interior long before surfels have converged. Slide figures: 1000 m = 3.1 M intersections, 20 m = 2.1 M.

### Performance
Skate flythrough, Xbox Series X, 1440p native, 60 fps target, ≤200k rays/frame, ~100k surfels, ~25k probes:

| Scope | Baseline (ms) | Optimised (ms) |
| --- | --- | --- |
| Misc compute | 0.42 | 0.42 |
| Apply (½ res + upscale) | 0.56 | 0.56 |
| Probes (incl. RT) | 0.67 | 0.44 |
| Surfels (spawn + RT) | 1.64 | 0.96 |
| Total | 3.20 (peak ~4) | 2.50 (peak < 3) |

Cumulative: baseline 3.18 → offline BLAS 2.93 → rebraiding 2.83 → 20 m cutoff 2.62 → shadow-map sampling 2.50. The notes say probes trace 34% faster (shadow maps) and surfels "about 60% less" (the table's 1.64 → 0.96 is ~41%); surfel time also varies far less frame to frame. 2021 was ~6 ms average (on PS5, different game).
**CFB25:** "teapot in a stadium": heavily overlapping instances, few LODs, every ray expensive. 30 Hz (menus, pre-game): fully dynamic. 60 Hz gameplay has 2 ms, so geometry and lighting are fixed at level load, extra surfel/ray budget is spent during the 30 Hz preload, and then **irradiance integration halts**; only surfel and probe apply run (< 2 ms).
**Memory:** surfels and probes each ~100 MB; all of GIBS including RT resources under 500 MB on Xbox Series S, with 100k rays/frame there.

### Dynamic objects, large worlds, fallbacks
Dynamic objects: the CFB crowd and players are lit by the probe clipmap, not surfels; static stadium geometry by surfels. Skinned meshes in the acceleration structure are not discussed. Large worlds: the probe clipmap follows the camera (3 levels); Skate is an open world. Non-RT fallback: Skate uses Enlighten + GiGrid on low-end devices (mobile) and GIBS on Xbox Series X|S, PS5 and PC; CFB has no fallback (current-gen RT consoles only).

## For Render Lab

Render Lab has no ray tracing, no compute, no atomics and a forward renderer. GIBS's value is that its irradiance comes from **world-space rays that see off-screen geometry**; surfels are only the cache that makes those rays affordable. Without rays, a surfel's irradiance would have to come from the PMREM, a probe grid or a screen-space trace, so it would be a lower-resolution copy of something we already have. **The probe grid already proposed in the idTech 8 summary (its item 1) is the better WebGL 2 fit;** this talk mainly adds ways to make that grid cheaper and cleaner. Proposed home: a **new batch "F: indirect lighting"** (or under NATURE.md batch E "Screen-space GI / bent normals").

1. **Probe-grid budget and layout from GIBS.** Use GIBS's numbers as a sanity check for the idTech 8 grid: octahedral irradiance at 6×6 (4×4 + border) and variance depth at 14×14 per probe in two RGBA16F/RG16F atlases, depth resolution prioritised over irradiance. For ~1–2k probes that is a few MB. **Adapted** (atlas texels written by fragment shaders from small cube captures instead of 16 RT rays; Chebyshev test in the sampling shader is plain GLSL).
2. **Priority-driven probe updates.** Each frame recapture only the top-K probes by priority: newly placed (grid scrolled), near geometry or the camera, sun moved; skip probes with no nearby geometry (from the top-down height map). Update one cascade per frame. **Direct** (CPU-side priority list; K cube captures a frame).
3. **MSME-driven hysteresis.** Per-probe mean/variance statistics at two time scales decide the history blend, so a probe reacts quickly when the sun or lamps change and stays stable otherwise. **Direct** (a few extra texels in the "misc" region; fragment shader update).
4. **Short screen-space rays with probe fallback.** For the batch E SSGI / idTech 8 final gather: march a short distance (a few metres or N steps) with the batch A1 SSR marcher; on miss, read the probe grid **in the ray direction** instead of continuing or reading the sky. GIBS shows this both bounds cost and converges faster indoors (here: under the colonnade). **Adapted** (screen-space instead of RT; same fallback logic).
5. **Simplified "GI proxy" scene for captures.** Probe/GI cube captures draw a layer with opaque, non-alpha-tested, low-LOD geometry and **one flat albedo per material** (trees as solid low-poly, as `topdown.ts` layer 3 already does), lit by the sun's existing shadow map rather than anything fancier. Mirrors GIBS's "radiosity material" and shadow-map-instead-of-shadow-ray. Cuts capture cost a lot. **Direct** (three layers + `overrideMaterial`-style simple materials; `probe.ts` already excludes grass and particles).
6. **"Frozen GI" mode (CFB's trick).** A toggle: compute the grid at load or when the sun stops, then only apply; show the GPU-time difference in the panel. Good teaching point about how a shipped game hit 2 ms. **Direct.**
7. **Coverage fallback and tile classification.** Wherever the grid is invalid (probe not yet captured, outside the grid), fall back to PMREM × GTAO × top-down occlusion, and blend in over a few frames to avoid pops. **Direct.**
8. **Surfel visualiser (optional, educational).** Spawn surfels from the depth buffer in a low-res pass: each 16×16 tile whose splatted coverage is below a threshold writes one candidate (position, **interpolated vertex normal** from a normal target, radius from depth, per-surfel bias from depth precision) into a ring-buffer texture (slot = frame × tiles + tile, since WebGL 2 has no atomic append); irradiance per surfel gathered from the probe grid or PMREM at its normal; applied as instanced screen-space discs read via vertex texture fetch, weighted and normalised in a half-res target, bilateral-upscaled. Shows *how* surfel GI caches and covers the screen ("Show: surfels" coloured discs, like the talk's debug view), but would not light the scene better than the grid. **Adapted**, low priority; a proper version with a spatial grid, recycling by age/coverage and per-surfel tracing **needs WebGPU** (storage buffers, atomics), and real off-screen gathering is **not feasible** without RT.
9. **Normal export lesson for GTAO/SSGI.** GIBS reconstructing normals from depth failed on foliage; Render Lab's GTAO and any SSGI should read an exported (vertex or shading) normal target rather than depth-derived normals on trees and grass. **Direct** (the normal pre-pass GTAO already has).

## Not applicable

- **Hardware ray tracing** of surfels and probes, BLAS/TLAS building, offline BLAS, rebraiding, mesh splitting/axis alignment for BVH quality, BVH cost heat maps: **not feasible** in WebGL 2 (or browser WebGPU today).
- **Inline tracing in compute, indirect dispatch, ray compaction/binning, async-queue overlap, scalarised loads, RDNA tuning:** no compute, indirect dispatch, async queues or wave intrinsics in WebGL 2.
- **ReSTIR light selection for secondary rays:** Render Lab has a handful of lights; the shadow-map tap (item 5) is all that is needed.
- **Persistent surfel population with a hashed/binned 3D grid, 100k surfels, per-frame rebinning:** needs storage buffers and atomics (**needs WebGPU**), and without RT it buys nothing over a probe grid.
- **Enlighten/GiGrid/Flux** fallbacks and authoring workflows: engine-specific; Render Lab bakes nothing.
- **Memory budgets (100 MB / 500 MB) and console ray budgets:** reference numbers only.
