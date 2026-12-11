# MegaLights: Stochastic Direct Lighting in Unreal Engine 5

**Source:** Krzysztof Narkowicz and Tiago Costa (Epic Games), SIGGRAPH 2025 Advances in Real-Time Rendering in Games course. Slides with speaker notes (83 pages); the PDF gives no URL. The talk presents UE5's replacement for per-light direct lighting: about one stochastically chosen light sample and one shadow ray per pixel, then one denoiser for all lights. With it, hundreds of shadowed, dynamic area lights cost roughly the same as a few.

> The PDF's text drops glyphs. "88" is 8×8, "22" is 2×2, "55" is 5×5, "2080 lights per pixel" is 20–80, and "23x" is ~2–3×. I checked these against the rendered slides.

## Summary

The goal is 100+ shadowed, fully dynamic area lights with no baking, as the *baseline* lighting on PS5-class hardware at 60 Hz. Per-light deferred shading does not scale. In their example a pixel lies inside the range of 50 lights, only 15 reach it, and 80% of its energy comes from one light. Shadow-map caching breaks once lights move: in the demo, hundreds of lights fly around on bots, and Virtual Shadow Maps fill their 4 GB cache without fitting every light. ReSTIR needs ~2–3× the traces of 1 spp, and its reused samples are correlated in a way that hurts denoising.

MegaLights uses **light sampling guided by last frame's visibility**. Each 8×8 tile keeps a list of the lights whose shadow rays were unoccluded. Next frame, pixels sample mostly from that list, and up to 20% of samples go to "hidden" lights from the light grid. Selection is weighted reservoir sampling on log-luminance BRDF weights with spatio-temporal blue noise, at half resolution. Visibility comes from screen-space HZB traces, then hardware ray tracing, with an optional Virtual Shadow Map fallback. An SVGF-style denoiser follows. The same machinery lights volumetric fog and translucency. On PS5, at 1080p and 1 spp, with 941 shadowed area lights on screen (20–80 per pixel), all direct shadowing and shading costs **5.51 ms**.

## Techniques

### Why not deferred, BRDF sampling or ReSTIR
- **Per-light lighting:** each light needs a shadow term (a shadow map, or a ray-traced and denoised mask) and its own shading, so the cost grows with the light count. Even unshadowed evaluation of ~15 complex lights per pixel is too slow on consoles.
- **BRDF sampling** (hidden emissive meshes left to GI): effectively free, but it cannot find small or distant lights.
- **ReSTIR:**
  - Its reuse needs extra visibility rays, about 2–3× the traces of 1 spp, and a console affords about 1 ray per pixel.
  - Good candidates need BRDF weighting of roughly 20% of the light list per pixel.
  - BRDF weights ignore shadowing, so strong occluded lights take the samples.
  - Reused samples clump in time ("AABBCC" instead of "ABCABC"), which weakens the denoiser.
  - Their conclusion: design the sampling *for* the denoiser instead.
- **Light hierarchies:** they ignore visibility, are expensive to rebuild every frame on the GPU, and light merging leaked light.

### Sample guiding: visible light lists per 8×8 tile
- **Build:** after tracing, each 8×8 tile writes a small sorted list of the lights that had an unoccluded sample (WaveActiveMin, after idTech 666). A tile can only see as many lights as its ~1 spp samples produce, so a short fixed-size list is enough.
- **Use:** next frame, each pixel reprojects into last frame's lists. It picks one of the 4 nearest tiles' lists stochastically (a "stochastic bilinear" lookup), which hides tile seams and spreads newly visible lights across the screen faster.
- **Binary visibility:** this beat weighting lights by their hit/miss ratio. That weighting sends fewer rays into penumbrae, where the noise is.
- **Lists, not Bloom filters:** they started with a Bloom filter and switched to explicit lists, which can carry a payload per light and can be sampled without walking the whole grid cell.
- **Cost:** building the lists costs 0.05 ms. The slide says "1 trace per pixel → ~0.8 spp". *Inference:* the missing ~20% is the discovery budget below.

### Hidden-light budget
- **Second reservoir:** lights in the pixel's grid cell that are not on the visible list are sampled into their own reservoir. Its weight is clamped to **20%** of the total before the two reservoirs are merged, so even a strong, fully occluded light can take at most 20% of the samples.
- **Relaxed clamp:** the clamp loosens when the visible lights are dim.
- **Reprojection failure:** the nearest tile's list is still used, but the hidden share rises to **50%**.
- **Tuning:** the 20% trades quality once converged against how quickly the image reacts to changes.

### Weights, random numbers, cost control
- **Selection:** weighted reservoir sampling. The weight is **log2(Luminance(BRDF)) + 1**, a perceptual weight that also stops very bright lights from taking all the samples. Some BRDF terms are evaluated in grayscale to save registers. Making all of them grayscale added noise.
- **Exposure-relative cut-off:** candidates below a low exposure-relative threshold are dropped. Their rays go to other lights, and dim, unlikely lights stop producing fireflies.
- **Blue noise:** STBN gives one random value per pixel. **Sample warping** (Ogaki 2021) re-maps it after each selection step, and **dithered sampling**, (index + STBN) / N, handles several samples per pixel. Both keep the blue-noise properties. Each remap costs one bit of precision.
- **Cost control:** all lights on the visible list are evaluated, but only every N-th light of the grid cell, with a different stochastic subset per pixel. N rises on disocclusion.
- **Downsampled sampling:** 4 samples for every 4th pixel, on a checkerboard or 4-rooks pattern jittered in space and time, then a depth/normal-weighted stochastic upsample. When no neighbour is valid, history is used. This is ~4× faster, with slightly softer shadows.

### Directional light and area lights
- **Sun clamp:** the sun is often thousands of times brighter than local lights. It is clamped to **50%** of samples while the local lights' weight sum is significant (a "soft ray budget"). A separate ray-traced sun pass was judged too expensive.
- **Area lights:** each light on the visible list carries a **2×2 visibility bitmask** over the 2D random variable that maps onto its surface. Hidden quadrants are down-weighted (slide: 70/10/10/10%), sampled with 2D STBN and 2D warping. A fixed 2×2 grid is not ideal for line lights; adaptive masks are in progress.
- **Duplicate rays:** identical rays (point lights, sub-pixel penumbrae) are traced once. A global **penumbra-size multiplier** shrinks lights for low-end platforms such as Steam Deck, so more rays become duplicates.
- **Ray reuse:** neighbouring pixels' rays are reused below 1 spp (a rotated kernel, reweighted for the neighbours' sampling probabilities). This softens contact shadows.
- **Culling and occupancy:** culling rect lights by their barn doors greatly reduces how many grid cells they touch. Tile classification by material and light type gives about **+20% occupancy**.

### Shading
Visible sample weights are accumulated per light, then multiplied by the analytic **pre-integrated irradiance × IES × light function**. Separating shadowing from shading like this is an approximation (Heitz 2018), but it is less noisy and matches non-stochastic UE lights exactly.

### Visibility: screen traces → HW RT → VSM
- **Ray-tracing scene:** near field (~150 m) uses low-poly proxies; far field uses a merged scene in its own TLAS; inline RT by default. Proxies do not match the rasterised surfaces, which causes false self-shadowing. Back- or front-face culling does not fix it and costs ~10% in traversal.
- **Screen traces first:**
  - The ray is traced through the depth buffer with **HZB** steps, so it stays pixel-accurate over a world-space length (e.g. **20 cm**).
  - Surfaces are assumed **thin**, so a ray that passes behind something falls through to hardware RT instead of counting as a hit.
  - It reads **min(point, bilinear) depth** to avoid self-shadowing (Stachowiak 2024).
  - A stencil bit marks instances missing from the BVH, and behind those the assumed thickness is raised.
  - The world-space ray starts where the screen ray stopped. The result is contact shadows plus a fix for proxy mismatch. A debug slide compares fixed-step and hierarchical traces at 50 steps.
- **Alpha masks:** an inline trace first, then a continuation ray with any-hit evaluation when the trace hits a masked instance.
- **VSM fallback:** tagged per light and per mesh, used mainly for the sun and foliage. It does not fix the per-light cost of shadow maps.
- **Thin-surface transmission:** the ray is traced from the back side, with no screen trace and the bias flipped toward the light. The hit distance gives the thickness.
- **Compaction** runs between trace stages, on 16×16 tiles.

### Light grid
A froxel grid, culled in two passes (coarse, then main), with lists packed in LDS (spilling into a linked list) and HZB culling of occluded cells. Build time fell from **>0.6 ms to <0.2 ms** in the demo.

### Denoising
- **Inputs:** one pass for all lights. Diffuse and specular are kept separate and demodulated (albedo and EnvBRDF removed). The design follows SVGF's temporal variance.
- **Temporal filter:**
  - Lighting is stored in 2× R11G11B10F with stochastic float quantization, pre-exposed. Luminance moments go in an RGBA16F.
  - History is rectified with **5×5 variance clipping in YCoCg**.
  - The further the history lies outside the neighbourhood box, the shorter it becomes: `confidence = saturate(1 − |clamped − history| / max(extent, 0.1))` lowers the maximum number of accumulated frames, but never to zero.
  - The clamp is relaxed for upsampled pixels.
- **Spatial filter:** a **single sparse kernel rotated per pixel**, run only where *relative* variance is high, with depth, normal and variance edge-stopping. It runs after accumulation, so blur does not feed back into history. TSR fills the remaining holes.
- **Disocclusion (first 4 frames):** a constant variance is assumed, more spatial taps are used, and samples are **accumulated in tonemapped space** to kill fireflies. All of this fades out by frame 4.
- **Pitfall (denoiser vs. upscaler):** the denoiser's history is at render resolution and TSR's at display resolution, so lighting goes blurry, which is visible on faces. A display-resolution history would cost ~4×. Their mitigation is **shading confidence**: when the lights sampled this frame cover most of the pixel's energy (the visible list tells them), denoising is reduced.

### Volumetric fog and translucency
- **Two structures:** a camera froxel grid for fog and a world-space grid of 2-band SH for translucency. Both run the same sample/trace/shade/visible-list loop at half resolution.
- **Shared work:** sampling and tracing are done once at froxel positions (denser, so better guiding), followed by two shading passes. This saves **~25%**. Storing SH in the froxel grid instead showed the grid's structure and was unstable when the camera moved.
- **More samples:** translucency breaks the "80% of energy from one light" assumption (no normal during sampling, near-uniform max(phase, BRDF) weights), so it needs more samples per voxel or gathering from neighbouring voxels, plus filtering.
- **Glass specular:** a single highlight taken from the SH's dominant direction. This is still being worked on.

### Performance (PS5, 1080p render, 1 spp, async compute off; 941 area lights, 20–80 per pixel, all shadowed)

| Pass | Opaque | Translucency + fog |
| --- | --- | --- |
| Sampling | 0.70 ms | 0.11 ms |
| Screen-space tracing | 0.47 ms | – |
| HW ray tracing | 1.35 ms | 0.48 ms |
| Sample shading | 0.55 ms | 0.52 ms (0.1 + 0.42, unlabelled) |
| Visible light list | 0.05 ms | 0.10 ms |
| Denoising | 0.96 ms | 0.22 ms |
| **Total** | | **5.51 ms** |

Sampling costs more than shading because its cost grows with the light count (rect lights especially). Shading has a fixed bound per pixel.

### Practice and pitfalls
- **How artists used it:** rect lights everywhere, spline-based light spawners, and light shaping with fixture meshes, which had to be kept in the BVH or the light leaked. The system tolerates this, but attenuation range, cone angles and barn doors still matter: every light adds either sampling cost or noise.
- **Limits:** the BVH representation and samples per pixel. Fast motion with large lights shows temporal artifacts.
- **Future work:** mixing in BRDF (Lumen) rays, adaptive sampling, mobile scaling, and joint denoise and upscale.

## For Render Lab

**The constraints in Render Lab today:**
- three.js puts every `PointLight` into a uniform array that each lit fragment loops over, and changing the light count recompiles the shaders.
- There are no motion vectors. `TAARenderPass` re-renders the scene with jitter and accumulates only while the camera is still; it does not reproject.
- There is no ray tracing.

So the tracing stage does not transfer, but the sampling and budgeting ideas do. All items below would go in a **new plan, "Many lights"**, linked from NATURE.md E (froxel fog, contact shadows, area lights).

1. **Festoon strings with clustered culling (baseline).**
   - **What we would build:** 100–300 bulbs on catenary curves round the plaza, placed along splines as the demo's artists did. The lights live in a data texture (position + radius, colour), not as `PointLight`s.
   - **Culling:** a CPU pass assigns lights to a 16×9×24 froxel grid and writes offsets, counts and an index list into a second texture. An `onBeforeCompile` patch on the plaza and terrain materials loops over only the current cell's lights.
   - **Visuals and debug:** bulbs are instanced emissive spheres, and bloom does the glow. A "Show: lights per cell" heat map shows the culling.
   - **Feasibility: adapted.** There is no compute shader, so culling runs on the CPU, which is fine for a few hundred spheres. Lights are unshadowed. The cost still grows with lights per pixel, and the next items address that.
2. **Stochastic one-light-per-pixel shading + temporal denoise (experiment).**
   - **Selection:** per pixel, weighted reservoir sampling over the cell list with weight log2(lum) + 1 and warped blue noise.
   - **Shading:** only the chosen light is shaded, divided by its probability, into a demodulated half-float target written through MRT.
   - **Denoise:** reprojection from depth and the previous view-projection matrix (the scene is mostly static), luminance moments, YCoCg variance clipping with the talk's confidence formula, one rotated sparse spatial pass where relative variance is high, and tonemapped accumulation for 4 frames after disocclusion.
   - **Debug view:** raw vs. denoised.
   - **Feasibility: adapted.** Everything is fragment passes and ping-pong render targets. The main work is getting normals and albedo out of three's forward materials (MRT or a normal pre-pass) and adding reprojection, which `TAARenderPass` cannot do. Without shadows, this only teaches the idea. It pays off together with item 3.
3. **A screen-space shadow ray per sample.** For the one sampled light per pixel, march the depth buffer toward the light, 20–50 cm in world space, assuming thin surfaces, with min(point, bilinear) depth and a jittered start.
   - **Result:** every bulb gets contact shadows (chairs, bunting and pillars on the cobbles) for one ray per pixel, which is MegaLights' scaling argument in miniature.
   - **Feasibility: adapted.** Use fixed steps, or a min-depth mip chain built with downsample passes as a stand-in for the HZB. There is no BVH fallback, so the shadows are short-range only.
   - **Shared code:** NATURE.md E "Contact shadows" and the A1 SSR march.
4. **Visible-light masks per 8×8 tile + 20% hidden budget.**
   - **Build:** a reduction pass ORs a 32-bit mask of the unoccluded lights in each tile's cell into an RGBA32UI target.
   - **Use:** next frame, sampling reprojects, picks a neighbouring tile stochastically, and draws ≥80% of its samples from that tile's visible lights and ≤20% from the rest, rising to 50% on disocclusion.
   - **Debug:** a visible-lights-per-tile view.
   - **Feasibility: adapted.** There are no wave intrinsics or atomics, but WebGL 2 has integer render targets. A bitmask works in place of sorted lists, close to the Bloom filter the authors tried first. It depends on item 3.
5. **Sun clamp and exposure-relative cut-off.** In dusk scenes, cap the sun at 50% of samples and drop candidates below the cut-off. A few lines in item 2. **Feasibility: direct.**
6. **Quarter-resolution sampling.** A "full / quarter" select: a jittered checkerboard and a depth/normal-weighted stochastic upsample. **Feasibility: adapted** (one more pass, and it needs normals).
7. **Bulbs in froxel fog.** When NATURE.md E's froxel fog is built, inject one or two sampled festoon lights per froxel per frame, unshadowed and accumulated over time in a 3D texture written layer by layer. **Feasibility: adapted.**
8. **Barn-door culling for rect lights.** Do this when NATURE.md E's LTC area lights arrive: cull them into the grid by their barn-door frustum. **Feasibility: direct** (CPU).
9. **ⓘ text.** The `lamps` explanation could add: "UE5's MegaLights (2025) picks about one light per pixel at random and denoises: 941 shadowed area lights in 5.5 ms on PS5." **Feasibility: direct.**

## Not applicable

- **Hardware ray tracing:** the TLAS setup, inline RT, any-hit continuation rays, trace compaction, proxy mismatch fixes and back-side transmission rays. WebGL 2 and WebGPU have no ray tracing.
- **Virtual Shadow Maps with page marking:** these need sparse textures and GPU-driven allocation. The baked and live cube shadows of `lampShadows` stay.
- **GPU light-grid build** with LDS lists, linked-list spill-over, HZB-culled cells and WaveActiveMin sorting: **needs WebGPU** (compute, shared memory, wave operations). CPU culling is enough for hundreds of lights.
- **Tile classification for occupancy:** it targets deferred compute shading, not forward three.js materials.
- **Stochastic float quantization into R11G11B10F:** it saves bandwidth at console scale; half float is simpler here.
- **World-space SH translucency grid, hybrid froxel/world shading, SH specular for glass:** too much machinery for a few transparent objects.
- **Denoiser/TSR resolution mismatch and shading confidence:** Render Lab has no temporal upscaler.
- **Penumbra scaling and duplicate-ray skipping:** these only matter when rays are expensive hardware traces.
- **A ReSTIR mode:** larger than the whole batch. It could be a 💡 candidate after item 4.
