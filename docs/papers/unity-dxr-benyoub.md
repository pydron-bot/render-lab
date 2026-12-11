# Leveraging Real-Time Ray Tracing To Build A Hybrid Game Engine

**Source:** Anis Benyoub (Unity), *Leveraging Real-Time Ray Tracing To Build A Hybrid Game Engine*, SIGGRAPH 2019 Advances in Real-Time Rendering in Games course. Slides with speaker notes (182 pages). The deck itself links only the HDRP source (https://github.com/Unity-Technologies/ScriptableRenderPipeline), the 2018 Advances page with the previous HDRP talk (http://advances.realtimerendering.com/s2018/index.htm), the DXR spec and Eric Heitz's blue-noise sampler page (https://eheitzresearch.wordpress.com/762-2/). Lessons from adding DXR ray-traced effects to Unity's High Definition Render Pipeline (HDRP), with worked optimisation of ray-traced reflections and stochastic area shadows.

> **Caveat.** The slide text is mostly images; the notes carry the argument. The demo videos (the "Reality vs Illusion" BMW car piece made with Light & Shadow) are stills in the PDF. The talk lists six effects but only goes deep on two (reflections and area shadows). It gives **no denoiser details for AO, directional shadows, GI or reflections** and **no kernel sizes** for any filter. Where this summary says more than the deck, it is marked *(inference)*.

## Summary

HDRP is a hybrid deferred/forward rasteriser (a G-buffer "Lit" model for most opaque objects; forward-only hair, fabric and eye shaders that do not fit the G-buffer). Unity added six DXR effects on top: **ray-traced AO** (replaces SSAO), **soft directional shadows** (penumbra of an infinite disk light), **indirect diffuse / GI** (replaces or combines with SSGI and probes/lightmaps), **recursive tracing** (complex transparent light paths such as car head and tail lights), **indirect specular / reflections**, and **stochastic area shadows**. The pipeline stays raster-first: emissive + direct lighting comes from rasterisation "(almost)", indirect lighting from rasterisation *or* ray tracing.

The first half is plumbing: everything the raster lighting uses at a pixel (tiled/clustered light lists, decal buffer, SSAO/SSR/contact shadows, shadow maps) is screen-space, so shading a ray hit with the same shader code needs a world-space substitute. Unity builds a camera-centred fixed-resolution **ray-tracing light cluster** (lights and decal projectors), and at indirect hits it settles for **approximations** (shadow maps, reflection/light probes) rather than multi-bounce tracing, which multiplies the sample space and cost. Then come acceleration-structure management (per-frame BLAS rebuild budget with a priority queue; one TLAS with instance masks vs several TLASes sharing BLASes: "measure, it's content-dependent") and four shader types generated from the shader graph: *Indirect*, *Visibility* (no closest-hit, much cheaper), *Forward* (recursive tracing) and *GBuffer*.

The second half shows two effects going from naive to usable on an RTX 2080 Ti at 1080p: rough reflections from **38 ms to 6.8 ms** (worst case, smoothness forced to 0) and **2.7 ms** with a 0.6 smoothness cut-off; area shadows from **12.8 ms to 5 ms** at 4 spp on a 60M-polygon scene. The general lessons: reduce variance first (split-sum, ratio estimators, blue-noise sequences), keep work out of hit shaders, avoid any-hit, budget about 1 spp per effect or less, and "ray tracing is not the answer to everything".

## Techniques

### Hybrid lighting decomposition
L_o = L_e + L_direct (raster) + L_indirect (raster or RT). L_indirect = L_specular + L_diffuse. Since only normal, smoothness, depth, motion vector and stencil are guaranteed per pixel (the buffers shared between prepass and G-buffer), indirect specular is approximated as an **isotropic GGX lobe** and indirect diffuse as a **Lambert lobe**, whatever the real material. AO multiplies indirect diffuse only (slide 77).

### Sampling: blue-noise-distributed Sobol (Heitz et al. 2019)
Budget assumed: 1 sample per pixel per effect per frame at 16 ms, "in reality lower". Each single sample has no coverage, so they want (a) coverage over time and (b) neighbours covering different parts of the sample space so a spatial filter gets enough information. They use Heitz et al., *A Low-Discrepancy Sampler that Distributes Monte Carlo Errors as a Blue Noise in Screen Space*: an Owen-scrambled Sobol sequence with per-pixel ranking and scrambling tiles (128×128). **The 8 spp version**, sample index = frame index mod 8, to match TAA's ~8-frame convergence; dimensions (0,1) for the direction, more for extra dimensions. Used for all effects.

### Indirect specular (reflections)
- **Split-sum (Karis 2013)** as variance reduction: `specularFGD` (precomputed texture) × ∫ (h·n)D/(4(h·n)) L (ω·n) dω, the latter traced (or rasterised). Biased, "already what we do for rasterization".
- **Naive version:** ray-gen loops samples, closest-hit runs the full light loop over the RT light cluster. No next-event estimation ("would add variance"). Rays that miss take the sky from the miss shader. **38 ms for 1 spp** at smoothness 0.
- **Step 1, closest-hit writes a compressed G-buffer to the payload**, light loop in ray-gen: **17 ms**. Multiple lighting models: a *performance* mode auto-fits all models into Lit; a *quality* mode lights non-Lit models in the closest hit and returns the result as one G-buffer channel.
- **Step 2, offload to compute:** a compute pass generates directions into a UAV; ray-gen only traces and stores the hit G-buffer to UAVs; a deferred-lighting compute pass shades. **8.74 ms** (7.3 trace + 1.44 shading).
- **Step 3, ray binning** (after DICE's Battlefield V talk): per tile, map each ray direction to **octahedral space**, assign a bin (16 bins, ordered), use `atomic_add` to count per bin and get each pixel's offset, then write pixel coordinates sorted by bin plus the tile's valid-ray count. Rays in a tile share origin region; binning by direction adds coherence. Appendix table, smoothness 0: tile 16 → 7.378 ms (binning 0.141, trace 5.8, shading 1.437); tile 32 → **6.866 ms** (0.126 / 5.3 / 1.44). The notes call it "almost 2 ms" better and "viable for real-time, not quite for games".
- **Smoothness cut-off:** below smoothness **0.6** fall back to "another indirect specular technique" (probes, *inference* from the pipeline). Appendix: naive 8.6 ms, deferred 2.594, binned tile 32 **2.4355 ms** (slide says 2.7 ms).
- **Further compromises listed:** LOD/ray-tracing nodes in shader graphs for cheaper hit shaders, a simplified lighting model for the deferred pass, **half resolution + upscale** (more filtering), and from DICE: **variable-rate tracing** and **mixing with screen-space ray marching**.
- Denoising of reflections is not described.

### Stochastic area shadows (ratio estimator)
- Reference: Monte Carlo on the light's area with visibility. Too noisy.
- Raster HDRP already lights area lights with **LTC**. Use it as the analytic term in the ratio estimator of Heitz, Hill & McGuire, *Combining Analytic Direct Illumination and Stochastic Shadows* (2018): L_o ≈ (∫BSDF·L·V / ∫BSDF·L) × ∫BSDF·L_analytic.
- The alternative of multiplying by a separate visibility "occlusion" ∫L·V (light-only, no BSDF) "looks fine" for diffuse but **does not capture visibility for specular lobes** (slides 145–146, car in front of a large light panel: the floor reflection is wrong).
- Algorithm: evaluate LTC; trace samples on the light (spherical-quad sampling, `InitSphericalQuad`) producing **Sn** (BSDF·L·V, shadowed) and **Un** (BSDF·L, unshadowed), each divided by sample count; **denoise Un and Sn independently with the same kernels**; shadow = S/U; multiply by LTC.
- Visibility shader only: no closest-hit, no any-hit ("drastically impacts the cost"). Miss shader reports visibility.
- **Denoiser: a separable bilateral filter** (horizontal compute pass then vertical, on both buffers). "Separable bilateral filters are not really a thing, but it happens to work well enough." No kernel radius, weights or temporal accumulation are given.
- Costs (2080 Ti, 1080p, 60M polygons, 4 spp, filtering included): naive **12.8 ms** → simpler shader variant for U/Un (less register pressure) **9.9 ms** → compute prepass that generates directions and evaluates unshadowed lighting, ray-gen traces and stores only the shadowed term, then denoise: **5 ms**. "Still quite expensive."

### Other effects (named, not detailed)
- **RTAO:** "always an improvement" over screen-space AO "at a non-negligible cost"; uses the Visibility shader.
- **Directional shadows:** penumbra of an infinite **disk** light (sun as a cone), avoids shadow-map filtering artefacts.
- **Indirect diffuse:** Lambert lobe; hits shaded with shadow maps and the RT light cluster.
- **Recursive tracing:** replaces the transparent pipeline for objects that use it (headlights); same multi-dimensional/performance problems as multi-bounce, "solutions that do not scale for games".
- **Path tracer:** not in the talk; listed as future work "for reference".
- SSS and volumetrics in RT: still exploring.

### Hybrid fallbacks
- At hits: shadow maps, probes, light cluster instead of further rays ("having shadow maps is a huge advantage").
- Reflections: ray trace above smoothness 0.6, other technique below.
- Future work: mix each RT effect with its raster variant: **SSR with RT reflections, SSGI with RT GI, contact shadows with RT shadows**.

### Pitfalls and lessons (closing slides)
Measure everything; the intuitive implementation is not shippable. Reduce variance (importance sampling, consistent or biased estimators checked against a reference). Forward-only materials are a struggle. Offload to compute (LDS, no interference with traversal scheduling). Incoherent rays are "a game changer" and unsolved. Any-hit runs per potential hit but is needed for cutouts/particles. 1 spp per effect is an overestimate. RT makes images more accurate, "not necessarily prettier".

## For Render Lab

**1. Ratio-estimator area-light shadows (LTC × stochastic visibility ratio).** Extend batch E's area lights: `RectAreaLight` with three's LTC gives the unshadowed analytic term. For visibility, take N points on the rectangle (blue-noise/Sobol per pixel, rotated per frame) and test each against a shadow source: a few **shadow maps rendered from points on the light** (rotated per frame), or a **screen-space ray march** toward each sample point (contact-shadow style) for near occluders. Write S = Σ BSDF·L·V and U = Σ BSDF·L into two channels of one half-float target, denoise both with identical weights, then light = LTC × S/U. This gives specular-correct penumbrae, which is the talk's point (slide 146). Fits **batch E "Area lights"** as a "shadowed" sub-item. Feasibility: **adapted** (shadow-map or screen-space visibility instead of rays; MRT/two channels in one RGBA target is fine in WebGL 2).

**2. Disk-light sun penumbra.** Unity's RT directional shadow models the sun as an infinite disk light. The raster analogue is PCSS on the existing cascades: blocker search, then penumbra width from the sun's angular radius, with blue-noise disk taps rotated per frame and resolved by TAA (or item 4's filter). For a single directional light the full S/U ratio is unnecessary (*inference*: the lighting is constant across the disk, so visibility alone is enough). Fits **new**, as a "soft (PCSS, disk light)" option next to "Shadow maps". Feasibility: **direct**.

**3. Shared temporal sampler: Heitz blue-noise Sobol, 8 spp cycle aligned with TAA.** One utility (three small data textures: Owen-scrambled sequence, scrambling tile, ranking tile, 128×128) used by SSR jitter, GTAO slice rotation, area-light samples and soft-shadow taps, with sample index = frame mod 8 to match TAA's convergence. Directly serves **A1**'s "blue-noise jitter that TAA resolves". Fits **A1** (first user) and then **new** shared infrastructure. Feasibility: **direct** (`DataTexture` + integer math in GLSL ES 3.0).

**4. Separable joint-bilateral denoiser pass.** Horizontal then vertical, depth/normal edge-stopping, applied to any noisy half-float buffer (SSR hit radiance, GTAO, the S/U pair from item 1). Unity admits it is not mathematically separable but "works well enough". Kernel sizes are not given; *(inference)* start with 7–9 taps at half res, radius scaled by roughness for SSR. Fits **A1** (rough-reflection resolve, alongside the mip-chain blur) and **new** shared post utility. Feasibility: **direct** (two `ShaderPass`es).

**5. Split-sum demodulation for SSR.** Trace/march only the "L" part and multiply by the pre-integrated `specularFGD` (three's `DFGApprox`/BRDF LUT) afterwards, so the denoiser blurs lighting, not albedo/Fresnel. Fits **A1**. Feasibility: **direct**.

**6. Fallback ordering by smoothness.** SSR only above a smoothness threshold (Unity used 0.6 for RT), blended by hit confidence into the PMREM reflection probe, then sky. Matches A1's "hit confidence in alpha"; add a "min smoothness" slider and a "Show: reflection source" debug view (SSR / probe / sky). Fits **A1** and **A2** (water: planar → SSR → probe). Feasibility: **direct**.

**7. Reduced-resolution trace + upsample.** Run the refined SSR (and the area-shadow visibility) at half resolution with a depth-aware upsample, as Unity's "half resolution and upscale" compromise. Fits **A1** quality options. Feasibility: **direct**.

**8. Ray binning by octahedral direction.** Sorting rays per tile for coherence needs atomics and scatter writes. Feasibility: **needs WebGPU**; and of little benefit for screen-space marching anyway. Not planned.

## Not applicable

- Everything DXR-specific: TLAS/BLAS builds and update budgets, instance masks, shader tables, any-hit/closest-hit/miss stages, payload G-buffers, async-queue builds (**not feasible**; NATURE.md already lists hardware RT as not planned).
- RT GI, RTAO, recursive transparency and multi-bounce: no world-space ray queries. Render Lab's equivalents are GTAO, the "Screen-space GI" idea in batch E and the PMREM probe.
- The world-space RT light cluster and decal cluster: Render Lab is a forward renderer with a handful of lights; three's per-object light uniforms suffice.
- G-buffer material compression and the performance/quality lighting-model modes: Render Lab is forward, with no ray-hit shading.
- Ray binning (above): needs compute and atomics.
