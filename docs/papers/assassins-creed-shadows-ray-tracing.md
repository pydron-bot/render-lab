# Ray tracing the world of Assassin's Creed Shadows

**Source:** Luc Leblanc and Melino Conte (Ubisoft Montréal, Anvil rendering team), "Ray tracing the world of Assassin's Creed Shadows", SIGGRAPH 2025 *Advances in Real-Time Rendering in Games* course (141 slides with speaker notes). No URL is given in the deck. It covers Anvil's ray-traced diffuse and specular GI, which combines screen-space tracing, a coarse BVH and a camera-following probe cache, plus the production problems of foliage, translucency, leaks, occlusion and noise.

## Summary

AC Shadows has dynamic time of day (11 baked key frames), 14 weather states (no effect on the bake) and 4 seasons (no transitions) that change materials. A uniform 1 m probe bake would need ~624 days and ~1.9 TB; the shipped bake uses 0.5–2 m sparse spacing, 33 key frames, 5 days and 10 GB, with spring and summer sharing one. So the team built **fully dynamic ray-traced GI** (RTGI) but still ships the **baked** path; one console can run either depending on its mode:

| Mode | Diffuse GI | Specular GI |
| --- | --- | --- |
| Xbox Series S; Series X / PS5 *Performance* | Baked diffuse | Dynamic global cubemaps + relightable local cubemaps + SSR |
| Series X / PS5 *Quality*; PS5 Pro *Performance* | Ray-traced diffuse | Cubemaps + SSR (raster) |
| PS5 Pro *Quality*; PC | Ray-traced diffuse | Ray-traced specular |

The algorithm builds on DDGI (McGuire 2019; Majercik et al. 2021's per-pixel resampling), like Metro Exodus and Snowdrop. Each pixel takes one BRDF-sampled ray per lobe (diffuse, specular), **ray-marched in screen space first** and cast into a **coarse BVH** only if that fails. Hits get direct light (sun, local lights) plus indirect from a **probe irradiance volume**; misses read the **probe radiance cache**, then a sky approximation (diffuse) or far cubemap (specular). Probes are updated with the same pieces, reading last frame's probes (multi-bounce). The result is SH-encoded, denoised (NRD-like Snowdrop denoiser), bilaterally upsampled, then layered with AO.

Base PS5 at 1440p: diffuse RTGI 7.12 ms single-queue (4.58 ms with async) plus ~1.24 ms of probe updates. **Shadows are not ray traced** as a feature: CSM plus a secondary shadow map, with shadow rays only inside the GI/specular passes on high-end modes.

Versus the [UE5 open-world RT talk](ue5-ray-tracing-open-worlds-netzel-costa.md): UE5 puts distant geometry in the BVH as an HLOD far field and is about acceleration-structure management; AC keeps the BVH small and coarse and covers its gaps with screen tracing in front and probes / a far cubemap behind. AC also covers what UE5 omitted: alpha-tested foliage, denoising, leaks and the non-RT fallback.

## Techniques

### Ray-tracing scene description (BVH content and LOD)
- **Speed over precision.** Uses low LODs where they cause no visible artefacts. There is no vertex animation, so no characters, no skinned objects and no wind-moved vegetation. Small geometry (small plants, clutter) is culled aggressively.
- Instances stream in and out; beyond a fixed distance they are culled by **solid angle**, time-sliced (whole scene in <1 s); TLAS rebuilt every frame on async. Per-triangle data (face normal + three 16:16 UVs) is one 4×32-bit fetch.
- **Materials:** one unified representation (enables inline RT): constant PBR values averaged from the last mip; complex shaders (triplanar) baked to atlases first; bindless albedo and alpha.
- **Seasons in the BVH material:** a global "material variation index" equal to the season (8 values: start and end of each season) selects a **season colour LUT** for vegetation. A **two-channel alpha texture** stores R = leaves fallen (winter) and G = leaves present.
- Numbers for a typical urban scene on Series X: 2k+ BLAS, 30k+ instances, 300 MB BLAS and 20 MB TLAS.
- Pitfalls: BVH quality is fixed per platform (no runtime LOD); raster vs BVH geometry differ by up to **50 cm**, causing self-intersection and occlusion mismatches no offset fixes; RT materials stayed manual work.

### Probe volume (the radiance cache)
- **5 cascades of 16×16×8** (~10k probes), spaced 2 m to 32 m, so the largest covers 512 m. The volume follows the camera with a forward offset and uses **toroidal addressing**, so each probe has a fixed atlas slot (`index = (position/probeSize) % numGridElements`).
- Octahedral atlases per probe: **G-buffer** 20×20 (14 B/texel: material, normal + sun shadow, depth; 55 MB), **visibility** 10×10 (mean depth, mean depth², 2×8 bit), **radiance** 10×10 and **irradiance** 5×5 (RGBA16), each +1 border. 73 MB total.
- Per-probe metadata: relocation offset, average sun/sky and local-light luminance, lighting scale, flags (indoor, disabled, half res).
- **Update budget:** 1,024 probes a frame (512 on Series S and in 60 fps modes). Probes are chosen greedily in three steps:
  1. Probes newly entering the moving grid: full update at **quarter resolution** (usually <12.5%).
  2. ~16% of the rest: full re-trace, round-robin per cascade from the largest.
  3. The rest (80–84%): **relight and convolve only** from the cached G-buffer.

  Each probe is relit ~3×/s and re-traced every ~2 s; a cascade can be disabled when the camera moves too fast.
- Probes under the terrain move up or are disabled, unless inside an interior volume (cave, basement).
- **G-buffer trace:** one ray per texel centre, no jitter or accumulation (the cache must be stable); length per cascade; back-face hits counted. **Sun shadow is stored in the probe G-buffer** (the sun moves little in 2 s), from the secondary shadow map or a shadow ray, times cloud shadows.
- **Lighting:** probes *not* selected are first **rescaled**: a new sun/sky estimate from metadata (sky visibility, average sun/sky/local light) is compared to the old one and only the probe's scale changes, keeping time-of-day changes balanced at no texel cost. Texels are then split into hit and miss lists (~20% saved). Hits: sun + local lights + last frame's irradiance probes (multi-bounce). Misses: radiance probe if inside the volume, else an 8×8 per-frame sky texture.
- **Convolution:** VSM visibility with depth divided by `probeSpacing*3` and clamped to [0, 1] *before* averaging (fewer corner leaks); cosine lobe for irradiance; radiance lobe `pow(saturate((cos-0.75)/0.25), 4)`. Each probe has its own **lighting scale** (1/avg luminance) for precision across ~±16 EV; borders are duplicated for bilinear filtering; bilinear pre-fetch into LDS gives 4×.
- **Relocation:** a probe with too many back-face hits is moved toward its maximum depth, and disabled if that fails.

### Per-pixel diffuse: screen first, then world, then cache
- One cosine ray per pixel at **quarter resolution** (full res not worth 4×); max length grows with distance from the camera (2× the cascade's probe range).
- **Screen-space march first:** cheaper than tracing on consoles, recovers objects missing from the BVH, avoids self-intersection with it. Valid hit if `ray z − z-buffer < threshold`; full length with no hit = miss. Goes to the BVH only if the ray leaves the screen early, passes too far behind the depth buffer (then **backtracks to the last visible position** and starts there), or goes behind a translucent surface. Example frame: 38% resolved on screen, 49% sent to the BVH, 13% skipped. World rays start at t = 0.05 m; only hit distance is stored.
- **Hit lighting** (simplified): CSM shadow *only if the hit is visible on screen* (the CSM omits on-screen-occluded casters), else the secondary shadow map, else **fully shadowed** ("better full shadow than full light"); indirect from 8 irradiance probes. **Misses:** radiance probe, then sky.
- **Output:** exposure-prescaled radiance as **YCoCg SH** (L1 Y, L0 CoCg; 6×8 bit + 16-bit magnitude = 64 bits) plus 16-bit hit distance (for RTAO and denoising).
- **Denoise:** Modular Snowdrop Denoiser, NRD-like (pre-filter, temporal accumulation, history fix, disocclusion filter, spatial passes, temporal stabilisation); almost half the GI cost.
- **Upsample:** bilateral, depth weight `1/(0.1+|d_low − d_full|)` squared plus normal/material; SH **evaluated per pixel with the full-res normal**, keeping normal-map detail.

### Per-pixel specular (RT reflections)
- Built in 3 months with no data changes allowed; ships at **half resolution** (half width); quarter looked too poor.
- GGX VNDF sampling; ray length `maxDist·(1 − roughness² + 0.1)`. **Ray skipping:** for high roughness or rays far from the mirror direction, the diffuse pass's **SH is evaluated in the ray direction instead** (20–30% saved).
- Screen march: **linear steps + binary search + secant**, shorter than for diffuse (smaller steps); on **water**, rays near the BVH's edge get a *longer* march to recover distant geometry; water roughness and normals widened by pixel footprint.
- BVH hits are **reprojected to the screen** to use the G-buffer material (not the lighting, which differs too much frame to frame).
- Misses: **nearest radiance probe only** when its weight is high (halves interpolation cost), then a **dynamic far cubemap** (128², one face updated per frame, containing terrain, sky, clouds and far entities), reprojected with `normalize(rayOrigin + rayDir·fakeHitDistance − cubemapPosition)`.
- One-step fog along the reflected ray (near fog skipped) softens the horizon.
- **Denoising aids:**
  - **BRDF demodulation:** shade with the full BRDF/pdf, divide by the pre-integrated BRDF before denoising, multiply after. Plain split-sum demodulation (denoise radiance, multiply by the pre-integrated BRDF) was too bright at grazing angles.
  - **Luminance compression:** `radiance·pow(maxc, 0.625−1)`, inverted afterwards. Reinhard dulled reflections too much.
  - A specular-specific temporal reprojection.
  - **Firefly clamp** against the neighbourhood's average luminance.
- Extra cost of shadow rays for hits outside the shadow maps: 0.1 ms on PC and 0.3–0.4 ms on PS5 Pro (high modes only).

### Alpha-tested foliage in rays
Costs are relative to full any-hit alpha testing, measured on NVIDIA:
- Capping any-hit calls and then forcing opaque: 85% at n = 2, 90% at n = 4. This biases toward extra occlusion.
- Dithered stochastic opacity from the average opacity (blue noise per ray): no gain, sometimes slower. With a cap of n = 2 it reaches 82%.
- **The shipped choice is the opaque approximation.** Offline, each mesh's triangles are rasterised onto its alpha texture to get a **per-mesh average opacity**, and albedo is averaged weighted by alpha. Triangles are then **scaled down by that opacity** and traced as fully opaque. This costs **60%** and looks close to n = 2. They did not analyse the bias.
- Pitfall: in sharp reflections the shrunken opaque leaves are plainly visible. Specular therefore uses real alpha tests capped at 4 any-hits. Because the BVH is shared, enabling specular also switched the diffuse rays to that representation.

### Thin translucency (paper screens, leaves)
At a secondary hit, both faces are lit (thin model, back normal = −N) and the 8 probes are split into front and back sets for irradiance. At a translucent primary surface, the back side is chosen with probability `t/(1+t)`, and screen tracing is skipped for back rays. The result is divided by the pdf, and back rays are flipped to the front for SH encoding. Without this, interiors lit through shoji screens came out nearly black.

### Light leaks and occlusion
- **Secondary shadow map:** 1k × 1k covering 128 m (64 m around the camera), containing all occluders (the CSM culls occluders hidden on screen). It is split into 4×4 tiles and **time-sliced over 16 frames**. It is filtered conservatively (min of gather4) for probes, with a filtering bias for hit lighting.
- **Probe sampling offsets:** view direction, normal and the inverse ray direction (from the DDGI resampling paper). The last is limited to half the traced distance and fails for rays running parallel to walls.
- **Probe weights:** wrap-shading directional weight (a pure dot product can reject every probe), then VSM visibility, then weights below 0.2 crushed to zero, then trilinear.
- **Indoor volumes** (planes reused from the baked GI): hits and probes are classified indoor/outdoor and only same-class probes are used; outdoor probes are "many factors" brighter, so weighting alone never removes the leak. **GI blocker** meshes kill rays, caves only. Volumes were removed from basements because of noise.
- **The occlusion stack, in order:** denoised SH GI, then **probe AO** (`irradiance *= saturate(hitDist/gridSpacing·scale + bias)`, standing in for occlusion inside a probe cell), then **RTAO** from the denoised hit distance, then **GTAO** (Jimenez 2016) tuned to bring back micro detail and objects missing from the BVH.

### Noise and temporal
- **Unbounded rays are too noisy** in interiors with small openings. The fix is *shorter rays that fall back to the radiance cache*, which trades some precision and some leak for stability and speed.
- A material-ID mask (translucent, character, vegetation, …) keeps spatial filters from bleeding light across material types.
- Disocclusion: probe GI for disoccluded pixels gave artefacts; an extra 8/16-tap Poisson spatial pass is used instead. 2D motion vectors make validation hard (3D planned).
- **Grass in wind:** the normal term is dropped from the weights, reprojection criteria are relaxed, and the reprojection search widens from 4 to 16 pixels.

### Budgets (GPU ms)

| Pass | PS5 | PS5 Pro | XSX | XSS | RTX 4070 |
| --- | --- | --- | --- | --- | --- |
| Probe update (1024 probes; 512 on XSS and PC) | 1.24 (0.91 async) | 0.66 | 0.92 | 1.12 | 0.97 |
| Diffuse GI, ¼ res, 1440p (XSS 900p) | 7.12 (4.58 async) | 3.25 | 4.98 | 5.22 | 2.65 |
| — of which lighting / denoise | 3.34 / 2.04 | 1.23 / 1.24 | 2.03 / 1.58 | 2.52 / 1.28 | 0.97 / 0.86 |
| Specular, ½ res, 1440p | — | 3.77 | — | — | 3.22 |

Consoles measured in 30 fps quality mode; PC updates 512 probes because it runs at a higher frame rate, Series S at half frequency. Series S timings are given although the speakers say RTGI was not possible there for AC Shadows (memory), so that column is presumably an internal measurement (our inference).

### Limitations and future work
Two GI looks double content review; uniform cascades limit detail; probe interpolation always leaks; BVH/raster mismatch; complex cases stay noisy. Next: automated BVH/materials, RTGI on low-end (drop the bake), importance sampling, surface-placed probes, cheaper denoising.

## For Render Lab

With no BVH, everything becomes "screen first, then a raster-built cache": AC already treats the BVH as a middle tier, so removing it leaves a coherent design.

1. **SSR ordering and fallback for A1.** Linear stride + **binary search + secant**; length scaled by `1 − r² + 0.1`; when the ray passes too far behind the depth, **backtrack to the last visible sample** and treat it as a miss rather than a false hit; misses go to the live scene probe (`src/probe.ts` already draws one face a frame, like AC's 128² far cubemap) via the **warped direction** `normalize(origin + dir·fakeHitDist − probePos)`, then the sky; blend by hit confidence. On water: longer march, footprint-widened roughness/normals, one-step fog along the ray. Fits **A1** (and A2's reflection line). **Direct.**
2. **Specular denoise recipe for A1's temporal pass.** Demodulate by the pre-integrated BRDF (we already have the split-sum LUT via PMREM/IBL) before temporal and spatial filtering. Compress luminance with `x·pow(max, −0.375)` and invert after. Clamp fireflies against the neighbourhood mean. Fits **A1**. **Direct** (one RGBA16F history target).
3. **Probe-grid GI as the non-RT path (new, batch E, beside "Screen-space GI").** AC's probe pipeline with raster capture in place of rays (our adaptation): per probe, a low-res cube/octahedral render (16²–20²) of the **static, low-LOD, opaque** scene into MRT (albedo, normal, depth) in a toroidally addressed 2D atlas; each frame a few probes are re-captured and many **relit only** by a fragment pass over the atlas (sun shadow map + last frame's irradiance = multi-bounce); convolve to 5×5+border irradiance and mean/mean² visibility; meshes sample 8 probes in `onBeforeCompile` with wrap-shading weight, Chebyshev visibility, weights <0.2 crushed, trilinear. Start with 1–2 cascades (16×8×16 at 4 m and 16 m), 16–32 captures and a few hundred relights a frame. Replaces the flat `HemisphereLight` fill and makes bounce light follow day/night. **Adapted** (render targets and fragment passes instead of compute; WebGPU would be faster but is not needed).
4. **Time of day without key frames (item 3 and the existing probe).** **Relight a cached G-buffer** when the sun moves instead of re-rendering, and **rescale not-yet-updated probes** by a per-probe scale from a sun/sky estimate (sky visibility × sky luminance + sun term). `probe.ts`'s "baked" mode re-renders when the sun moves; storing an albedo/normal/depth cube once and relighting it gives AC's "relightable local cubemap" (the talk names but does not detail these). Fits **new** (probe upgrade). **Adapted** (six faces into 2D MRT targets; three's cube targets are not MRT).
5. **Foliage proxy for secondary views (B1 and B4).** In off-screen captures (reflection probe, item 3's probes), draw leaf cards as **opaque triangles shrunk by average coverage** with alpha-weighted average albedo; the B1 generator computes per-mesh coverage by rasterising cards onto the alpha texture. AC says "scale by opacity"; scaling each card by √coverage so area matches is our reading. Cheaper (no discard, early-Z works). Keep **real alpha test in sharp reflections** (planar water), where blobs show. **Direct.**
6. **Screen-space diffuse GI with probe fallback (E "Screen-space GI / bent normals").**
Quarter-res, one cosine ray per pixel, **short** screen march (AC: unbounded rays too noisy); hits shaded from last frame's lit colour, misses from item 3's radiance cache or the IBL; store **YCoCg SH (L1 Y, L0 CoCg)** in two RGBA8 MRT targets, bilateral upsample with AC's depth weight, evaluate with the full-res normal; temporal via a small history plus TAA. **Adapted** (no compute; a much simpler denoiser than MSD).
7. **AO stacking order (post, GTAO).** If GI arrives: GI, then probe AO from hit distance / grid spacing, then GTAO tuned for micro detail and for objects excluded from the GI capture (grass, small props). Our GTAO exists. Only the composition order and tuning change. **Direct.**
8. **Secondary low-res shadow map** for anything that shades points off screen (probe relighting, SSR fallback hits, item 6). Make it 1k², ~128 m around the camera, containing all casters, updated in 4×4 scissor tiles over 16 frames. Treat points outside every shadow map as shadowed. Fits **new** (support for items 3 and 6). **Direct.**
9. **Seasons (new, alongside E "Snow mode" / "Weather state machine").** A global season value with 8 key points (start and end of each season) indexes a **colour LUT** for foliage. A **two-channel alpha texture** (leaves present / fallen) lets broadleaf trees near the lake go bare in winter without new meshes. AC has no transitions between seasons; we could cross-fade the LUT and dissolve leaves with the alpha threshold. **Direct.**
10. **Temporal rules for moving vegetation (B3 and B6, TAA, and any GI/SSR history).** A vegetation/material-ID mask; for flagged pixels drop the normal weight, relax history rejection, widen the reprojection search (AC: 16 px instead of 4), and never filter across IDs. **Adapted** (needs an extra MRT output or a mask pass).
11. **Thin translucency in GI (B2, only if items 3 or 6 exist).** For leaves and lamp shades, pick a back-face sample with probability `t/(1+t)`, weight by the pdf, and use split front/back probe sets. **Adapted.**

## Not applicable

- **Hardware BVH, TLAS rebuilds, inline RT, bindless RT materials, per-triangle data packing, any-hit caps, async compute queues, LDS convolution tricks:** no ray tracing or compute in WebGL 2. **Not feasible.** Only the bilinear pre-fetch survives: bilinear taps quarter the convolution samples in a fragment shader.
- **RT scene LOD and solid-angle BVH culling:** no BVH; the lesson "secondary views use far coarser, unanimated LODs" is folded into item 3.
- **Shadow rays for off-map hits, RTAO from traced hit distances:** need world-space rays; replaced by the secondary shadow map and screen-space hit distance.
- **Indoor/outdoor classification planes and GI blocker meshes:** Render Lab has no enclosed interiors; revisit only if a building interior is added.
- **Baked multi-keyframe GI (33 key frames, 10 GB):** the talk's own numbers argue against it; dynamic relighting (item 4) suits a demo better.
- **The full NRD-class denoiser:** only sketched in the talk and too heavy; we take the specular tricks (item 2).
