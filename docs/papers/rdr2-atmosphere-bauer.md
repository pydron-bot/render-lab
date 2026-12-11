# Creating the Atmospheric World of Red Dead Redemption 2: A Complete and Integrated Solution

**Source:** Fabian Bauer (Sr. Graphics Programmer, Rockstar Games), *Advances in Real-Time Rendering in 3D Graphics and Games*, SIGGRAPH 2019 (79 slides, public release; no speaker notes in the PDF, no talk URL given). RDR2's single volumetric system for clouds, global and local fog, light shafts, sky scattering and how it feeds ambient light, reflections and water.

## Summary

RDR2 treats every participating medium (clouds, height fog, mist, rain fog, artist fog volumes, smoke, even rainbows and lightning) as one material model lit by one shading model: single scattering with wavelength-independent transmittance, a two-lobe "octave" Henyey-Greenstein phase function for fake multiple scattering, a clamp for back scattering, and visibility from shadow maps or a secondary ray. Data comes from a few small world-space maps: a 512² two-layer cloud map over the ~32×32 km world, a 1×128 height-profile LUT for cloud type, a 512² fog map over the ~8×8 km playable area, and up to 32 artist sphere/box fog volumes. Design goals: cover interiors and exteriors seamlessly, physically based, scalable, and **no popping**.

Rendering is split by distance. Near the camera (<160 m) it is a froxel grid (160×88×64) in three volumes: shadow, material, and scattered light + extinction, after Wronski 2014 and Hillaire 2015. Past the grid a half-resolution ray-march takes over, starting where the voxels end, casting 1 of 4 rays per frame with depth-aware ray placement and reprojection, then a blue-noise dithered upscale resolved by TAA. Sky scattering (Bruneton precomputed scattering with Hillaire 2016 improvements and earth shadow) is applied once per pixel at a transmittance-weighted depth, not per sample. The same machinery is reused for a cloud shadow map (ESM), a terrain shadow map, a 32×32 field of SH sky-irradiance probes, a low-res scattering cube map for reflections, and a 512×256 ray-march for water reflections. Total main cost on PS4 is about 2.6 ms (table below) plus ~0.56 ms for probes, reflections and water.

## Techniques

### Shading model (slides 8, 28–32)
- Single scattering. Scattered light at x: `SL(x) = Σ_lights P(g, θ_i) · V(i, x) · L(i, x)`. Transmittance is Beer's law, `T(a,b) = exp(-∫ σ_ext dx)`, with `σ_ext = σ_abs + σ_scat`, and radiance `L(a,b) = L(b)·T(a,b) + ∫ SL(x) σ_scat(x) T(a,x) dx`. Transmittance is grey (not per wavelength); wavelength-dependent transmittance is listed as future work.
- Multiple scattering approximated by "two direct light octaves" (Wrenninge et al., *Oz: The Great and Volumetric*, 2013).
- **Phase function** (artist-tuned, not physical):
  `HG(g,θ) = 1/(4π) · (1−g²) / (1+g²−2g cosθ)^{3/2}`
  `P(g,θ,σ_ext) = w0·HG(g,θ) + (w1·σ_ext / (M−1)) · Σ_{j=1..M} HG((2/3)^j g, θ)`, settled on **M = 2**. The second term grows with extinction, so dense media get a wider, softer lobe. w0, w1 are artist weights.
- **Back-scatter clamp:** HG with high g leaves the side away from the sun nearly black. They clamp the phase from below to a Lambertian 1/π scaled by extinction:
  `v = 1/π · rescale(BACK_SCATTER_MIN, BACK_SCATTER_MAX, extinction); phase = max(phase, v)` where `rescale(a,b,v) = saturate((v−a)/(b−a))`. Explicitly "not physically based", tuned by eye.
- Example g values shown: low-density fog 0.9, high-density fog 0.9, cloud 0.8, smoke 0.1 (slide 31 plots octave 0, octave 1 and the clamp for each).
- **Local lights** in the froxel volume: taken from the clustered light volume, shadowed by their shadow maps, **single** HG octave.
- **Lightning:** strikes push point lights into an array; every march step loops over it with exponential falloff + HG, a simplified local extinction, added to the scattering term.
- **Rainbows:** not physical; treated as an extra light source scaled by a per-material "water droplet density" parameter (Material Volume B alpha).

### Cloud data: cloud map, height LUT, detail (slides 14–18)
- **Cloud map:** 512×512 **R16G16**, covers the ~32×32 km world (~62 m per texel). R and G are two cloud layers. Built in a composition pass from an authored map (a coloured region mask in the figure) + a tiling noise texture + weather and time-of-day parameters. In the example, R is a localised cumulus mass and G a broken layer everywhere.
- **Height LUT:** the cloud map gives 2D placement; a LUT gives the altitude profile ((alto)cumulus, stratus). An atlas of profiles is authored and the slice for the current weather is copied into a **1×128 RGBA8** texture each update.
- **Density:**
  ```
  float2 c = SampleCloudMap(ray.p);
  float3 cloudLut = SampleCloudLUT(altitude);
  float density = smoothstep(g_CloudShape.xz + cloudLut.xy, g_CloudShape.yw + cloudLut.xy, c.xy);
  density = rescale(noise, cloudLut.z, density);
  ```
  So the LUT shifts the smoothstep thresholds of the coverage per altitude (xy) and sets how far the noise erodes the shape (z). This is the Schneider 2015 "carve detail out of a low-frequency shape" remap.
- **Detail:** **two 2D displacement samples** (one at the sample's xy, one at its xz) + wind offset distort the lookup of **one 3D Perlin-Worley** sample. Slide 18 compares no noise / 1×3D / 1×3D + 2×2D displacement; the displaced one gives the wispy, sheared edges. Sizes of the noise textures are not given.
- **Cirrus:** a separate layer at ~8 km, one 2D texture lookup for density (an RGB texture of streaky cirrus patterns in the figure), shaded with the same model.

### Fog data: fog map, global fog, rain fog, fog volumes (slides 19–23, 44–46)
- **Global height fog** + **fog map**: 512×512 **R11G11B10** over the ~8×8 km playable map (~16 m per texel). R = fog start height, G = falloff distance, B = density. Generated in the composition pass from weather and time of day (morning mist in valleys). The figure shows fog hugging valleys and rivers.
- **Rain fog:** derived from the cloud map under rain clouds, with height falloff. Gives rain shafts under a storm cloud.
- **Fog volumes:** artist-placed, or attached to particles and vehicles. Sphere or box. Additive blending outside (steam over a hot spring) or alpha blending (interiors). Up to **32** in the cluster grid, with Z-binning (Drobot 2017). Blended into the material volume in order additive → alpha → particles. Each samples its own tiling noise.

### Frustum voxel grid (slides 42–48)
- **160×88×64** froxels, exponential slice distribution, dynamic depth range up to **<160 m**. Three clip-space volumes:
  - **Shadow volume**, **R16F**: the sun/moon shadow term, combining cascades, cloud shadow map and terrain shadow map. Temporally filtered.
  - **Material volume**, 2× **RGBA8**: A = RGB σ_scat, A σ_abs; B = R phase g, G global emissive intensity, B ambient intensity, A water droplet density. Only volume A is temporally filtered, using **wind velocity as the motion vector**. An **R8 "reprojection velocity magnitude" volume** scales that motion vector, so fog does not drift through walls in interiors (leaking).
  - **Scattered light volume**, **RGBA16F**: RGB in-scattered light, A extinction. Direct light + ambient from irradiance probes. Then a **slice march** front to back accumulates in-scattering and transmittance.
- **Pitfall: no temporal blending on the scattered light volume.** It ghosts with moving lights and trails behind the camera when forward scattering is strong. They stabilise with **dithered lookups + TAA** instead.
- Ambient in the grid: an irradiance probe field (sky light + indirect bounce × AO). Slide 37 compares none / average sky / probes + AO in a misty forest.

### Far ray-march and its reconstruction (slides 27, 49–56)
- Why: froxels undersample at distance (fixed resolution, exponential slices) and stay unstable even with temporal integration. A ray-march "takes over" past the grid and can ignore fog volumes, probes and local lights.
- **Ray extent:** from the end of the voxel grid to the nearest of screen depth, ground plane and cloud dome.
- **Step refinement:** base step `t_base`, refined as `t = t_base · 0.5^i` with `i_max = 3`, so steps near and inside cloud are up to 8× shorter (the figure shows samples bunching toward the cloud surface; *inferred:* on entering density, step back and halve). Can jump over thin clouds; fix by tuning base step and data.
- **Ray origin jittered with blue noise.**
- **Half-resolution** target, **1 ray in 4 pixels per frame** (so the full half-res image is refreshed over 4 frames). Skipped pixels reproject the previous frame with a **3×3 colour AABB clamp**, excluding neighbours whose depth differs a lot; with no valid history, take the nearest-depth neighbour.
- **Ray placement:** the 1-in-4 pixel within each 2×2 tile is chosen so depth is covered coherently. Attempt 1: same position per frame index (0–3), fails when a frame's samples all land on far depth (no fresh data for the near surface). Attempt 2: frame index + 1 in a checkerboard pattern. Attempt 3 (shipped): checkerboard offset + compare the tile's depth min/max with its 8 neighbour tiles, and place the ray at the **under-represented depth**. Uses a checkerboard min/max depth downsample. High depth variance (vegetation, hair, stochastic transparency) remains hard.
- **Upscale to full res:** dithered with blue-noise offsets (Stachowiak 2015, Gjøl 2016): four taps, pick the one with the closest depth, kernel width from the weighted ray depth. TAA then smooths it. Froxel lookups also use a single dithered tap + TAA. Bilinear upscale looks blurry by comparison (slide 56).

### Visibility: terrain and cloud shadow maps (slides 33–35)
- **Terrain shadow map:** ray-march across the terrain height map toward the sun into a **128×128 RG16F**: R = intersection height, G = ray length. The ray length drives the falloff for soft shadows (*inferred:* longer occluder distance = softer penumbra, like a PCSS-style blocker distance). Covers mountains far beyond the cascades.
- **Cloud shadow map:** 768×768 **R16F, 6 mips**, an **exponential shadow map** (Annen 2008). Ray-march the cloud density from the light and store a transmittance-weighted depth:
  ```
  transmittance = 1; depth = maxDepth;
  while (ray.t < maxDepth && transmittance > 0.001) {
    density = SampleCloudDensity(ray.p + ray.d * ray.t);
    transmittance *= exp(-density * stepLength);
    depth = lerp(depth, ray.t, pow(transmittance, 4));
    ray.t += stepLength;
  }
  ```
  Blur + mip chain to stop aliasing and crawling. The scene's directional light samples it (slide 69: moving cloud shadows across hills).
- On cloud samples, a **single secondary transmittance lookup toward the sun/moon** over a variable distance (not a 6-step light march). Ambient visibility on clouds reuses that same sample.
- Both shadow maps are **time-sliced** across frames.

### Ambient for the ray-march (slide 36)
- Sky scattering (no clouds) rendered to a **low-resolution paraboloid** texture, reduced in parallel to an average, with samples weighted toward the sun/moon direction. That average is the ambient term for ray-marched clouds and fog.

### Sky scattering and composition (slides 61–65)
- Bruneton precomputed atmospheric scattering with Hillaire 2016 improvements, **earth shadow** supported, **time-sliced** updates.
- **32×16×32 frustum volume** of sky scattering/transmittance used as an aerial-perspective LUT by both forward and deferred lighting.
- Applying sky scattering at every march sample is too expensive, so it is applied **once at a weighted depth** (Hillaire 2016). Visibility is separated from integration: the march accumulates the shadowed fraction ("shadowed area"), attenuated by transmittance, and that dims the sky in-scattering (slide 63 shows the weighted depth and shadow area buffers; the result is crepuscular shadowing of the aerial haze under clouds).
- Final deferred application: froxel volume lookup, merged with the ray-march result, merged with sky scattering and transmittance, plus cirrus.

### Sky irradiance probes (slides 66–68)
- **32×32 probe map, 256×256 m per probe**, 3rd-order SH (9 coefficients). Positions and occlusion are prebaked. Each probe ray-marches the clouds + sky (paraboloid) so overcast skies darken and tint the ground. Basis for a higher-resolution probe grid.
- Optimisation: big steps, reduced detail, a classification pre-pass, **32 rays if the probe is visible, 16 otherwise**, one ray per thread, shared-memory reduction. **~0.22 ms on PS4.**

### Reflections and water (slides 70–72)
- A camera-position cube map handles most reflections. A separate **low-res cube map** of scattering/transmittance via a simplified ray-march; it **must match the sky irradiance probes** or diffuse and specular disagree. **~0.15 ms on PS4.**
- **Water reflections:** mix of SSR, reflection probe, planar reflections and height-map tracing. SSR is taken **without alpha/volumetrics**, and a dedicated simplified ray-march at **512×256** with heavy temporal blending adds clouds and fog. **~0.19 ms on PS4.** Without it: missing cloud reflections and edge discrepancies.

### Performance (slide 57, PS4)
| Cloud/fog map | Cloud ESM | Shadow volume | Material volume | Scattering volume | Ray-march | Reconstruction |
|---|---|---|---|---|---|---|
| 0.04 ms | 0.156 ms | 0.204 ms | 0.33 ms | 0.34 ms | 1.31 ms | 0.232 ms |

All compute, async compute, overlapping dispatches. Cost depends heavily on cloud cover and fog composition ("artists responsible too"). Worst offender: **long rays** (the heatmap shows the horizon band). Future work: more materials, wavelength-dependent transmittance, volumetric shadows, localised weather, better denoising.

## For Render Lab

Render Lab today: `Sky` (Preetham) with a 2D cloud noise layer; a per-pixel fog pass in `src/post.ts` (analytic exponential height fog + a 40-step jittered sun-shaft march against a sun-view depth map, single HG); a 520 m top-down height map (`src/topdown.ts`); camera reflection probe; TAA. NATURE.md batch C plans HZD-style clouds at quarter res with 1-in-16 reprojection, and batch E plans a froxel fog grid and Hillaire LUTs.

1. **Shared phase function: two octaves + back-scatter clamp.** Replace the fog pass's `HG*0.25 + 0.15` hack with Bauer's `P(g,θ,σ_ext)` (M=2) and the `max(phase, 1/π·rescale(σ_ext))` clamp, as one GLSL include used by fog, shafts and clouds. Fits C2 (replaces "dual-lobe HG") and the existing volumetric pass. **Direct.** A g preset per medium (fog 0.9, cloud 0.8, smoke 0.1) makes a nice ⓘ demo.
2. **Cloud map + height LUT density model.** Instead of (or in addition to) a 3D base Perlin-Worley shape, drive coverage from a 2D cloud map (two layers in RG) and a 1×128 height-profile LUT per cloud type, eroded by one 3D Perlin-Worley sample whose lookup is displaced by two 2D noise samples (xy, xz) + wind. Cheaper than HZD's two 3D textures and art-directable. Fits C1/C2, changes C1: the 2D weather map becomes RG two-layer coverage + LUT row index; keep only a 3D detail volume (e.g. 64³–128³ `Data3DTexture`). "Cloud type" control = LUT row. **Direct.**
3. **Cloud shadow ESM.** A ray-march from the sun into a 512²–768² `R16F` (half float) target storing transmittance-weighted depth, blurred and mip-mapped, sampled by terrain/plaza lighting and the volumetric fog. Gives moving cloud shadows on the hills. Fits C3 (it is the "top-down cloud transmittance map", upgraded to ESM so it stays soft). **Adapted:** fragment-shader pass into a render target, time-sliced (half the map per frame); mip via `generateMipmaps` on a `HalfFloatType` target (check `OES_texture_half_float_linear`/`EXT_color_buffer_half_float`).
4. **Half-res far march with 1-in-4 reconstruction and depth-aware ray placement.** Render clouds (and far fog) at half res, one pixel of each 2×2 per frame chosen by the checkerboard + min/max-depth rule, reproject the rest with 3×3 AABB clamp and depth rejection, then a 4-tap closest-depth dithered upscale resolved by TAA. NATURE C2 plans quarter res with 1-in-16; Bauer's 1-in-4 at half res handles terrain/tree silhouettes cutting into the sky, which matters here because trees and hills overlap clouds. **Adapted:** fragment passes with MRT/ping-pong history targets; the min/max depth downsample is one more pass. Make the reconstruction a toggle (bilinear vs dithered + TAA) — slide 56 is a ready-made comparison.
5. **Iterative step refinement + blue-noise ray origin.** `t = t_base·0.5^i`, `i_max = 3` on entering cloud; blue-noise start offset (also replace the existing fog march's per-pixel hash jitter with a blue-noise texture). Fits C2 and current fog. **Direct.**
6. **Froxel grid split into shadow / material / scattering volumes.** When batch E's froxel fog is built, follow this layout: shadow term volume (R16F), material volume (scattering RGB + absorption; g/emissive/ambient), scattered-light volume (RGBA16F) and a front-to-back slice accumulation. Use 160×88×64 to <160 m (the plaza and lake fit), and **do not temporally blend the scattered light** — temporally filter only material/shadow and rely on dithered lookup + TAA. That avoids lamp ghosting at night. Fits E "froxel volumetric fog" (refines it: E says 160×90×64 with temporal reprojection; Bauer warns against reprojecting the lit result). **Adapted:** no compute in WebGL 2, so fill the volumes with fragment passes: a `WebGL3DRenderTarget` written one slice per draw (64 draws per volume), or a 2D atlas (160×64 by 88 tiles) for the volumes and a ping-pong slice-march pass. Light the lamps (forward, few lights) by looping a uniform array. Compute would make it **much** simpler (🧮).
7. **Fog map + fog volumes.** A small 2D texture over the terrain (RGB = start height, falloff, density) so mist sits in the lake basin at dawn, and a handful of sphere/box fog volumes (steam over the lake, smoke from a chimney, a fog bank in the forest) with additive vs alpha blending. Fits E (new sub-item under froxel fog, or the existing fog pass as a first step: sample the fog map per pixel in the analytic height fog). **Direct** for the fog map in the existing pass; volumes are **direct** as a per-pixel loop over ≤8 analytic ray-sphere/box intersections in the fog pass, **adapted** inside a froxel grid.
8. **Terrain shadow map from the height map.** March the existing top-down height map toward the sun into a 128²–256² RG16F (hit height, ray length) for soft hill shadows beyond the CSM range and as a cheap shadow term for far fog/god rays. Fits new (pairs with `src/topdown.ts`; could also feed C3). **Direct.** Only re-run when the sun moves.
9. **Sky scattering applied once at weighted depth, with shadowed-area accumulation.** In the cloud/fog march, accumulate a transmittance-weighted depth and a shadowed fraction, then apply aerial perspective once at that depth, dimmed by the shadowed fraction. Gives crepuscular darkening under clouds cheaply. Fits E "physically based atmosphere" (Hillaire 2020 LUTs already plan a 32×32×32-ish aerial-perspective volume; RDR2's is 32×16×32). **Adapted:** aerial-perspective volume as `Data3DTexture` updated time-sliced, or as a 2D atlas.
10. **Ambient for clouds = average of the clear sky, weighted to the sun.** Downsample the existing sky PMREM/env capture to one colour (sun-weighted) and use it as the cloud/fog ambient term; optionally a coarse grid of SH sky-irradiance probes darkened by cloud cover to tint the ground under overcast. Fits C3 / E weather. **Direct** for the average (mip-chain reduction of a small target); the probe grid is **adapted** (a tiny 4×4 or 8×8 grid over the 520 m map, 16–32 rays each in a fragment pass, written into a 9-texel-wide SH texture).
11. **Clouds in reflections and water.** Match the env probe's scattering to the irradiance path, and give the lake a low-res (512×256) simplified cloud march with heavy temporal blending, mixed with planar/SSR. Fits A2 (reflections) and C3 ("clouds in the water's reflection"). **Adapted:** extra low-res pass; three's `Water` would need its reflection replaced or augmented.
12. **Lightning and rainbow as volumetric light sources.** Lightning: a temporary point-light array looped in the fog/cloud march with exponential falloff + HG. Rainbow: an extra scattering term keyed to a "droplet density" parameter at ~42° from the anti-solar point (*inferred:* the slides give no formula). Fits E "weather state machine". **Direct.**

## Not applicable

- **Async compute, overlapping dispatches, shared-memory reductions, one ray per thread:** no compute in WebGL 2; replaced by fragment passes and mip-chain reductions (or a WebGPU port).
- **Clustered light volume and Z-binning for 32 fog volumes:** three.js is forward with few lights; a uniform loop over a handful of lights/volumes is enough.
- **World-scale extents (32 km cloud dome, 8 km fog map, 32×32 probes at 256 m):** the scene is ~520 m; scale everything down, keep the ideas.
- **Interior leak handling (R8 reprojection velocity volume, alpha fog volumes for interiors):** no interiors in Render Lab.
- **Prebaked probe positions/occlusion and the authored cloud LUT atlas pipeline:** tooling for a large production; a few hand-made LUT rows and procedural maps suffice.
- **Stochastic transparency / hair edge cases in reconstruction:** not present here (though tree canopies have the same depth-variance problem; expect artefacts at foliage edges).
