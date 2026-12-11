# Smolder: Real-Time Volumetric Effect Rendering in Glacier and 007 First Light

**Source:** Alexander Mueller (Senior Render Programmer, IO Interactive), SIGGRAPH 2026 Advances in Real-Time Rendering in Games course. Slides with speaker notes (113 pages); the PDF gives no URL for the talk. It covers Smolder, IOI's general renderer for local volumetric effects (smoke, steam, explosions, even clouds): how it ray-marches baked density volumes with full scene lighting, how it shadows them, and how it composites them with froxel fog and transparency.

> Much of the talk is video (in-engine captures, the failed particle prototype, the shipped shots). The PDF has only one still frame per video, so claims about motion quality (ghosting, flicker, how "blurry" the particle version looked) come from the speaker notes, not from anything visible. The slides' text is images; numbers below were read from the rendered slides.

## Summary

Smolder is a **renderer, not a simulator**. It ray-marches **offline-simulated, baked density animations** (made in EmberGen and Houdini, exported as OpenVDB, packed into a custom sparse brick format). A real-time fluid simulation exists at IOI, but they cut it for 007 First Light and list it as future work. The design rule is workflow: an artist drops a volume anywhere and it "just works". That means full lighting (sun with three shadow systems, 150–200 local lights, projector textures, DDGI), volumetric shadows from every light onto the volume itself, onto opaque and transparent surfaces and onto fog, correct overlap of several volumes, depth-correct compositing with OIT transparency and froxel fog, no temporal filtering inside the system, and **one content path from an RTX 5090 down to Series S, Steam Deck and a GTX 1660**.

A first attempt (software-rasterised fluid-sim particles into moment OIT buffers) failed on quality, cost and authoring. The second, prototyped in Unity, is a plain per-pixel ray-march with **moment-based volumetric shadow maps**. It shipped in 007 First Light with **450+ volumes**. Key pieces:

- A one-level sparse grid of 4³ bricks (5³ with an apron), quantised to 4 bits per voxel, with a 1-bit occupancy grid for empty-space skipping and a tiny baked GI occlusion grid.
- Per-wave **ray segments**: each 8×8 or 8×4 pixel group intersects up to 4 volumes, sorts the entry and exit depths and stores a bitmask per segment, so each sample only evaluates the volumes it is inside.
- **Moment shadow maps** (0th moment plus 4 power moments, 16-bit, 80 bits/texel, 64²–1024²) ray-marched in async compute for every light that touches a volume, typically 10–20.
- A pragmatic, self-confessed "hacky" composite with fog and OIT through a single blue-noise-jittered "integration depth".
- **Adaptive sampling groups**: once transmittance drops, 4 or 16 threads share one lighting evaluation through LDS, with a blue-noise lerp so TAA can resolve it. This saves up to ~50%.

Cost (PS5-equivalent settings, shadows excluded): roughly **0.6–1.2 ms at 1080p** on an RTX 3060 / RX 6700 XT class GPU for typical scenes, **3.5 ms** for a heavy cloud fly-through on a 3060. Cost scales linearly with pixel count.

## Techniques

### Ray-marching model (slides 9–11)
Textbook single scattering. Step the primary ray; at each step sample density, accumulate optical depth and transmittance (Beer's law, density assumed constant within a step), get the light's transmittance at the sample, add `scattering × phase × light × T_light × T_primary`, and stop at the end of the volume or when T ≈ 0. Smolder replaces the secondary shadow ray with a lookup into a precomputed shadow map (below). The **phase function is "a single generic one"**; the talk does not give it. Per-volume phase functions, colour and **emission are listed as missing** (slide 111), so the shipped renderer is grey density only. *Inferred:* fire glow in the shipped shots (perf table row 1 is an explosion/fire scene) comes from other systems such as particles and lights. No multiple-scattering approximation is mentioned, and the notes say the generic lighting model is not ideal for clouds.

### Lighting requirements (slides 12–14)
- Sun: **3 CSM cascades covering 25 m**, a **scrolling static-only cascade covering 200 m**, and a very low-res **global shadow map over the whole map** (largest map 4×4 km).
- Local lights: **150–200** in heavy views, up to 60 per tile in the old Hitman 2016 tiled culling. One hotel area has 1,500+ lights, 1,000+ with projector textures, which turned out to be a must-have.
- GI: DDGI-style probes, irradiance/radiance/depth in 8×8 octahedral textures, **3 cascades of 64×64×16 probes, 60 cm apart** at the finest level. A volume needs radiance integrated over the whole sphere (not a cosine-convolved hemisphere), which is expensive for anisotropic phase.

### Attempt 1: volumetric particles into MBOIT (slides 24–33), failed
- **MBOIT** (Münstermann et al. 2018): the transmittance function stored as power moments of optical depth in log space, so blending is additive and filterable. They use 6 moments + 0th at 32 bits = **224 bits/pixel**; 16-bit moments showed artefacts.
- Idea: generate volume moments, add them to the transparent moments, resolve both. Particles (spheres with a density falloff, from a GPU fluid sim) were software-rasterised in compute, one pixel per thread, with analytic transmittance per particle. Large particles cover thousands of pixels and effects have hundreds of thousands of particles, so each particle went to one mip by size, mips flattened by summing moments, with a cubic filter (linear showed artefacts).
- **Pitfalls:** dotty (small particles) or blurry (large), depth artefacts at edges from the multi-scale rendering, shadows too expensive, authoring "almost impossible".

### Volumetric shadow choice (slides 37–39)
Rejected **volumetric shadow cascades** (Hillaire 2015: a 3D grid, precision vs memory) and **adaptive volumetric shadow maps** (Salvi 2010: memory, sorting cost). Tried **Beer shadow maps** (Hillaire 2020: very cheap, but they assume uniform density, so self-shadowing quality was not good enough). Chose **MBOIT-style moments**. Shadows tolerate low resolution and large steps because they are blurry anyway. Prototype numbers: **20–30 µs per shadow texture and 0.7 ms at 1080p on a laptop RTX 3050 Ti; 10 µs per shadow texture and 90 µs at 1080p on an RX 7900 XTX**.

### Moment shadow maps (slides 44–49)
- Format: **0th moment + 4 power moments, 16 bits each = one R16 + one RGBA16 texture, 80 bits/texel**, resolution **64×64 to 1024×1024** per light (128² in the demo).
- Ray-marched from the light, so there is no rasterisation projection limit: **omni lights render into one octahedral texture in a single pass**.
- Sampling: read the **0th moment first**. It holds the total optical depth, so if it is ~0 the point is not shadowed and the other moments and the reconstruction are skipped. No depth is stored and no PCF is needed: **one bilinear sample**. In 007 the cost is **~30% of the regular shadow lookup** for lights that have both.
- Consumers: the Smolder ray-march (self-shadowing), opaque and transparent surface lighting, and the froxel fog (smoke casts shafts into fog).
- **Culling:** volumetric shadows are on for every light by default (artists can opt out). Frustum-culled lights are filtered by properties and by **overlap with any Smolder volume's bounds**, leaving **10–20** shadows in most areas.
- **Async compute:** shadow rendering depends only on the volume data, not on frame data, so it runs on the async queue wherever the GPU has gaps. It is throttled on consoles so it does not stall graphics: "basically free". The perf table excludes it.

### Data: OpenVDB to a custom sparse brick format (slides 52–64)
- Authoring in **EmberGen and Houdini** to OpenVDB. **NanoVDB** was tried at runtime and dropped because of register pressure.
- Layout: resource header → Smolder header (**frame count, voxel size, animation bounding box** for the editor only) → per-frame headers (offsets and sizes of each grid, brick count, **tight per-frame bounding box** used for culling) → frame data.
- **Indirection grid:** one-level sparse grid, **16-bit brick index per 4×4×4 brick**, 0xFFFF = empty, so at most 65,535 bricks per frame. Artists hit that limit; 32-bit is planned.
- **Bitmask grid:** 1 bit per brick, **one uint32 = 4×4×2 bricks**; traversed with **Amanatides–Woo DDA**, skipping whole groups when the word is 0. Noticeably faster than walking the indirection indices.
- **GI occlusion grid:** **1 byte per 8×8×8 bricks** (*as printed on the slide*), baked offline from uniform random samples around the block. Without it, GI made volumes look flat; with it, interiors darken at almost no cost.
- **Brick metadata:** 2-byte min/max per brick (simple block compression, like NanoVDB fp4); **4 bits per voxel**, "basically no quality loss"; 2 bits lost shadow detail (a possible scaling option).
- **Brick data:** 4³ voxels stored as **5³** (one duplicated border voxel on the positive side), so trilinear filtering stays inside one brick, at a cost in memory.
- **Mips for low memory:** whole animations are resident (no per-frame streaming), so some effects used a few hundred MB. A **half-res copy** made by downsampling with OpenVDB in the baker cut each animation by **~80–85%**. It is used on Series S and on PC lowest settings (6 GB VRAM min spec), with both mips on disc.
- Future: BCn-compressed volume data (Malan, GPC 2025), SDF-based empty-space skipping, streaming individual frames.

### Overlapping volumes: per-wave segments (slides 69–75)
- Thread groups are **8×8 (wave64) or 8×4 (wave32)** pixels, with a shader permutation per wave size and heavy use of wave intrinsics.
- Each of up to **4 volumes per wave** adds an entry and an exit distance. They are sorted with **"cutesort"** (rank sort via `WaveActiveBallot`), giving up to 7 useful segments (the last never overlaps anything), each with a **4-bit mask** of active volumes. Stored per wave: one uint32 of 8×4-bit segment masks, **8 float16 segment depths**, one uint32 mask of which scene volumes are this wave's 4.
- Bounds are tightened with the occupancy bitmask, so segments hug the density. There is no skipping of holes *inside* a volume.
- During the march a sample only evaluates the volumes in its current segment's mask. Overlaps blend naturally (colour mixing in the demo).

### Fog and transparency integration (slides 22–26, 76–83)
- Fog is a standard froxel grid: **8×8, 12×12 or 16×16 px per froxel, 64/96/128 depth slices, RGBA16F scattering + transmittance, cubic-filtered lookup** (Wronski 2014, Hillaire 2015, Bauer 2019).
- The ideal: express fog, OIT and Smolder as transmittance functions, run fog and OIT as two-pass (transmittance, then scattering) with Smolder as a single pass between them, with moments mipped to froxel resolution (as Remedy did for Alan Wake 2). **Not shipped**: too much pipeline risk late in production, Glacier's complex blur and refraction pipeline, and evaluating moments per march step added ~20% per sample.
- Shipped order: 1) froxel fog integration; 2) apply fog to opaque; 3) blur/refraction; 4) generate OIT moments; 5) Smolder: (a) keep primary-ray moments in registers, (b) store a **blue-noise-jittered "integration depth" where Smolder becomes fairly opaque**, (c) **remove fog from the background up to that depth** (subtract partial scattering, divide by partial transmittance), (d) apply Smolder transmittance to the background, (e) add the removed fog back, (f) attenuate Smolder scattering by fog and transparent transmittance at the integration depth, then add it, (g) **add Smolder moments to the OIT moments**; 6) OIT resolve. The approximation error is "good enough"; the speaker "hates it with a passion".

### GI and clustered lights (slides 84–85)
- **GI sampled once per volume per wave**, before the march, stored in LDS. Wave64: 16 threads per volume, 2 threads per probe, 8 probes, **2 directions** per probe; weighted by trilinear weight, then `WaveActiveSum`. The baked occlusion grid adds the interior darkening.
- New **clustered lighting** built with Smolder in mind: per-2D-tile light lists plus per-cluster **context-specific bitmasks** (Smolder masks out character-only lights and box reflections). Masks are OR'd across a wave when threads land in different Z clusters, and clusters outside the segments are discarded, leaving ~**7–8 lights per cluster** in the example.

### TAA, noise and upsampling (slides 90–98)
- **No temporal filtering inside Smolder.** Per-pixel **blue-noise depth jitter**, resolved by the frame's TAA/upscaler, removed the structural (banding) artefacts.
- Volumes have no motion vectors, so they ghost. FSR 3 needs Smolder in the **reactive mask**. DLSS (early transformer model) needs the noise to stay **strictly per pixel**; a half-res lighting test path caused most of its issues. PSSR worked as is.
- **Pitfall:** rendering half/quarter res near the camera plus spatial upsampling looked bad, broke the per-pixel noise rule and gave **large blocky noise and heavy ghosting**.
- **Adaptive sampling groups:** density lookups are cheap; lighting is the cost. Lighting rate is tracked per wave in 4×4 pixel groups (full → half → quarter). When **transmittance for the whole wave** drops below a threshold, threads each light one sample at a different depth on their own ray, write it to LDS, and every pixel continues its own march using the shared samples (4 shared at half, 16 at quarter). Plain reuse caused noise and ghosting under TAA, so each pixel **lerps between two cached samples with a blue-noise weight**, which mimics the depth jitter. Result: **up to ~50% saving** on the dense smoke gadget, near-identical quality; less gain on thin volumes. The starting rate and thresholds double as quality settings.
- Other optimisations: step size from voxel size (the smaller where volumes overlap), early out at T ≈ 0, wave-vectorised loads. Remaining problem: **sample density close to the camera**.

### Performance (slides 107–109), PS5-equivalent settings, shadows excluded

| Scene | RTX 3060 1080p | RX 6700 XT 1080p | RTX 5060 Ti DLSS Q (720p→1080p) | RTX 5060 Ti 1080p | RTX 5060 Ti 4K |
| --- | --- | --- | --- | --- | --- |
| Explosion/fire | 1.230 ms | 0.775 ms | 0.367 ms | 0.637 ms | 2.410 ms |
| Cliff/forest smoke | 1.080 ms | 0.642 ms | 0.299 ms | 0.630 ms | 2.010 ms |
| Cloud skydive | 3.462 ms | 1.970 ms | 1.020 ms | 1.820 ms | 7.160 ms |

AMD (wave64) outperforms its class because of the cooperative code. The ~linear scaling with pixel count shows that decoupling primary rays from shadow rays worked, and it makes dynamic resolution scaling effective.

## For Render Lab

Render Lab has no local volumes today. It has a 40-step jittered sun-shaft march in `fogShader` (`src/post.ts`): exponential ground haze, a sun-view depth map for visibility, and HG g = 0.55 plus a constant. It also has six plaza lamps (`PointLight`), additive pollen/firefly `Points`, and three's `TAARenderPass` (jittered accumulation, no motion vectors). Smolder's main lesson for us is *architecture at small scale*: march real density per pixel, precompute light transmittance once per light into a moment map, and keep the noise per pixel. Overlaps: [RDR2 (Bauer)](rdr2-atmosphere-bauer.md) item 7 already proposes sphere/box fog volumes and a shared two-octave phase; NATURE C4 proposes a voxel "hero cumulus". Smolder shows one volume renderer can serve both.

1. **Smoke volume asset (chimney / campfire / steam vent).** A density animation in a `Data3DTexture` (R8, 64³–96³, linear filtering), placed with a box transform. Three sources, in order of effort:
   - (a) *Procedural:* a plume SDF (cone widening with height, bent by wind) eroded by scrolling curl/Worley noise, evaluated in the shader or baked once. **Direct.**
   - (b) *Baked flipbook:* a short looping sim exported offline (EmberGen/Blender → raw R8 slices, ~16–32 frames, cross-faded). This is what Smolder actually shipped. **Direct**; mind download size (64³ × 32 frames ≈ 8 MB uncompressed).
   - (c) *Live sim:* a small Stam stable-fluids solver (advect, buoyancy, a few Jacobi pressure iterations) in a `WebGL3DRenderTarget`, ping-ponged slice by slice (one draw per slice per step, or a 2D-atlas layout so one draw covers the volume). This goes beyond the talk (IOI's real-time sim is future work). **Adapted**; 🧮 compute would be much faster.
   Fits: **new** NATURE batch E item "Smoke volumes", which also covers the RDR2 summary's item 7 fog volumes. A chimney on a plaza building and a campfire by the lake give day (sun shadows) and night (lamp-lit, emissive) demos.

2. **March volumes inside the existing fog pass.** Add up to 4 volume boxes to `fogShader`: ray–box entry/exit per box, a per-pixel **segment list with active-volume bitmasks** (Smolder's segments, per pixel instead of per wave), step size from voxel size, stop at scene depth, early out at T < 0.01, the existing IGN jitter (blue noise better). Because fog and smoke integrate in the same loop, **fog–smoke compositing is exact per step**, cleaner than Smolder's integration-depth hack. Use the same phase function as the fog (Bauer's two-octave HG; smoke g ≈ 0.1 per RDR2). Fits: new E item, built in the current fog pass, later inside E's froxel fog. **Direct.**

3. **Moment shadow map for the sun.** Each frame (or when the volume or sun changes), a fullscreen pass over a 128²–256² sun-aligned target ray-marches the volume along the light and writes the 0th moment (R16F) and 4 power moments of depth weighted by optical depth (RGBA16F) via MRT. Consumers:
   - (i) the smoke's own march: self-shadowing, replacing a per-sample secondary march;
   - (ii) the fog shafts' `sunVis`: smoke casts shafts into the haze;
   - (iii) terrain/plaza materials through `onBeforeCompile`: smoke shadows on the ground.
   Use the 0th-moment early out and one bilinear tap. Reconstruction is the 4-moment Hamburger code from Peters & Klein / MBOIT. Add a **toggle: Beer shadow map vs moment shadow map** to show the self-shadowing difference the talk describes. Fits: new E item (also usable by C3 cloud shadows on the ground). **Direct** (WebGL 2 + `EXT_color_buffer_float`, which three already relies on for half-float targets).

4. **Lamp shadows through smoke at night (octahedral omni).** For plaza lamps whose range overlaps a volume, which is the talk's culling rule, march into a small octahedral moment map (64²) in one pass. The smoke march and the lamp-lit fog then get volumetric point-light shadows, which rasterised cube shadows make awkward. Fits: E, with froxel fog's "lit by the lamps". **Direct** (≤6 lamps, uniform arrays; cull to lamps overlapping a volume).

5. **Baked ambient occlusion grid.** An 8³–16³ occlusion texture per volume (or per flipbook frame), baked by averaging transmittance along a few random directions, multiplying sky/probe ambient. It fixes "flat" volumes cheaply, as it did for Smolder's GI. Render Lab ambient = hemisphere sky colour or the PMREM probe sampled once per volume (Smolder's "1 GI sample per volume"). **Direct.**

6. **Empty-space skipping with an occupancy mip.** A coarse 3D texture (e.g. 8³ or 16³ of max density) walked with a 3D-DDA (Amanatides–Woo) before stepping the fine volume, plus tight per-frame bounds for the box test. Matters for thin, tall plumes. **Direct.** The sparse brick/indirection format, 4-bit quantisation and 5³ aprons solve memory at game scale; a dense R8 texture is fine at our size (not needed).

7. **Lighting-rate reduction as transmittance drops.** Smolder's LDS sharing has no fragment-shader equivalent (no LDS, no wave intrinsics). A per-pixel analogue: once T falls below thresholds, evaluate lighting (shadow + lamp loop) every 2nd, then 4th step and **lerp between the last two lit samples with a blue-noise weight**. Cheap density steps continue every step. *Inferred* to give part of the benefit. **Adapted.** A debug view colouring full/half/quarter rate, as on slide 99, would make a good ⓘ demo.

8. **Emission for the campfire.** Smolder lacks colour and emission (future work). We would add a second channel (temperature) to the volume: blackbody colour × emission added per step, unaffected by light transmittance but attenuated by primary transmittance. Optionally feed a `PointLight` with flicker from the same data. **Direct**; new, beyond the talk.

9. **Additive particles behind smoke.** Store the smoke's primary-ray moments (or just transmittance at a few depths) in a screen target. Pollen/fireflies are additive, so `T_smoke(z) × particle` is exactly correct in any order, a small-scale version of Smolder's "add moments to OIT". The water (alpha-blended) is the only problem case; treat it as opaque for smoke. **Adapted** (needs the smoke pass before the particles' contribution is added, or the particle shader reading the moment texture).

10. **Keep it full-res with per-pixel noise.** Follow the talk's pitfall: do not ship a half-res smoke target with spatial upsampling (blocky noise, ghosting). If cost forces lower res, use RDR2-style depth-aware blue-noise upsampling and accept softness. Note that `TAARenderPass` only accumulates jitter, so moving smoke will show the noise directly. Fits: guidance for items 2–3. **Direct.**

## Not applicable

- **Async compute, wave64/wave32 permutations, LDS, `WaveActiveBallot` cutesort, `WaveActiveSum` GI gathering, cluster-mask OR-ing across waves:** WebGL 2 has no compute or subgroup ops. The per-pixel versions above stand in; a WebGPU port would make the per-tile segment build possible (🧮).
- **Sparse brick format, 16-bit indirection, 4-bit block compression, half-res mips for Series S, streaming:** memory problems for hundreds of production volumes; one or two dense small textures do not need them.
- **OpenVDB/NanoVDB runtime:** no browser loader worth the weight; bake to raw R8 slices offline instead.
- **Full MBOIT for scene transparency and the fog/OIT "integration depth" composite:** Render Lab has no OIT pipeline and few transparents. Marching smoke inside the fog pass avoids the problem.
- **Clustered lighting with context bitmasks, DDGI probe sampling, projector-textured lights:** six lamps, no probes grid. A plain uniform loop suffices.
- **Upscaler-specific fixes (FSR 3 reactive mask, DLSS, PSSR)** and **the failed particle-rasterisation attempt.**
