# Multi-Resolution Water Rendering in Crest

**Source:** Huw Bowles and Tom Read Cutting, *Advances in Real-Time Rendering in Games*, SIGGRAPH 2019 (113 slides, public "for web" release; the reel and several videos are removed, there are no speaker notes, and no talk URL is given). Project links on the slides: https://github.com/crest-ocean/crest (MIT) and https://github.com/crest-ocean/water-resources. The talk covers Crest's framework of camera-centred, power-of-two **cascaded world-space data textures**, and what it allows for Gerstner displacement, a multi-resolution wave-equation sim, a light-scattering mask, flow, foam, sea-floor depth and shadow data.

## Summary

Every kind of ocean data in Crest (displacement, dynamic waves, foam, flow, sea-floor depth, shadow) is stored in a **texture array of 8 cascades of 512×512**. The cascades are centred on the viewer's horizontal position, each covers twice the area of the one before, and the whole set scales with the viewer's altitude. At the defaults the outermost cascade spans about **8 km**. Any object can render into any cascade: a mesh with an "input" material that adds a bump, a whirlpool, an FFT, foam or flow. The water mesh samples the cascades that match its own LOD rings. That mesh comes from the 2017 Crest talk and is only shown as a figure here.

The talk then lists what the framework allows:
1. **Gerstner waves split across cascades by wavelength.** Each cascade sums only the 3–12 waves suited to its texel size. A **combine pass** then adds each coarser cascade into the next finer one, so 224 waves cost 0.47 ms.
2. **A wave-equation simulation in every cascade.** Each cascade has its own wave speed, which gives approximate **dispersion**. Substeps are chosen from the CFL condition, and **horizontal displacements are generated from the height gradient**.
3. **A subsurface-scattering mask**: horizontal displacement divided by wavelength.
4. **Flow** that advects waves, foam and the wave sim, with a flow period tied to cascade size.
5. **Shading** whose normal and foam detail scales follow the cascade.

At full settings on a GTX 1070 at 1080p, all ocean simulation costs **1.99 ms** of GPU time and **84 MB**, and drawing the 170k-triangle surface costs **0.98 ms**. At 256² per cascade the simulation drops to **0.53 ms** and **21 MB**.

The deck does **not** cover the following: the meshing and LOD morphing details (see the 2017 talk), reflection or refraction, underwater rendering, the foam simulation's equations, how objects inject into the wave sim beyond "arbitrary user input", or readback latency. Where this summary fills those gaps, it is marked as an inference.

## Techniques

### Cascaded ocean data (LOD data structure) (slides 11, 23–31, 50)
- **Layout.** One texture array per data type, **512×512×8** by default. Cascade *i* covers 2× the extent of cascade *i−1* ("power-of-2 scales"), so the range doubles with each cascade. Slide 25 shows about **8 km** for the outermost cascade.
- **Following the camera.** All cascades are "centred at viewer's horizontal location" and "scaled to match viewer altitude", giving an "unlimited apparent domain". The framework places and scales them. The deck does not describe texel snapping or how the scale changes continuously with altitude. *Inferred:* snapping to whole texels is needed to stop the data swimming, and the 2017 talk did snap.
- **Inspector settings in the demo** (slide 50, video frame): Min Texels Per Wave 15.4, Min Scale 8, Max Scale 256, Lod Data Resolution 256, Geometry Down Sample 2, Lod Count 7. Toggles for Sea Floor Depth, Foam, Dynamic Wave, Flow and Shadow sims. *Inferred:* the min/max scale clamps the altitude-driven scale of cascade 0, and Min Texels Per Wave decides which cascade a wave goes into.
- **Data types** (slide 11 debug view): SeaFloorDepth, Flow, AnimWaves (displacement), Foam, Shadow, plus DynWaves.
- **User inputs** (slides 29–30): any renderer tagged as an input (e.g. `RegisterAnimWavesInput`, with an "Octave Wavelength" field that picks the cascade) is drawn into that cascade's data. The example is an elliptical mesh that raises a large mound of water. Data types can feed each other: depth attenuates waves, flow advects foam, and so on.
- **The mesh** (slides 20–21, from Bowles 2017): concentric square LOD rings whose layout matches the textures. The 2019 deck says nothing about how ring boundaries morph or blend.

### Gerstner displacement across cascades (slides 33–53)
- Per wave: `y = A cos(k·x0 − ωt + φ)` and `x = x0 + (k/|k|) A sin(k·x0 − ωt + φ)`.
  - **Pitfall (our check, not from the talk):** with `y = A cos θ`, the `+` sign as printed spreads points away from the crest. Peaks then go round and troughs go sharp. GPU Gems uses `−` so that crests pinch. Verify the sign in a test scene, and keep `Σ k_i A_i ≤ 1` so the surface does not loop over itself.
- **Waves go into the cascade that matches their wavelength** (slide 39 figure: short wavelengths in cascade 0, the longest in the last). Each cascade evaluates only its own **3–12 waves**, in batches of 4 at once using SIMD (`float4` maths).
- **Combine pass** (slides 40–45): coarse to fine, each cascade adds the bilinearly sampled, already-combined data of the next coarser cascade over its own footprint. The finest cascade then holds the full sum, and the cost is O(waves per cascade), not O(all waves).
- **"Subdivision behaviour"** (slides 46–51): the finer grid bilinearly upsamples the coarse shape and adds its own detail, like a subdivision curve refining a polyline (figure).
- **Payoff:** aliasing is avoided, because a wave never sits in a cascade too coarse to resolve it, and short waves are not evaluated far away.
- **Numbers:** **224 waves at 512² per cascade = 0.47 ms** (GTX 1070), and that is "enough detail for normals". The combine pass costs **0.36 ms**.
- The framework also accepts FFT or other shape shaders ("should apply for multiscale FFTs [Day2009]").
- **Physics:** displacement textures are **read back asynchronously for CPU queries** (slide 53). The deck gives no latency or format. *Inferred:* one or more frames of lag, the usual cost of async readback.

### Dynamic waves: multi-resolution wave-equation simulation (slides 55–70, 106)
- **State:** two channels, **red = height and green = vertical velocity** (RG16, two copies for ping-pong; slide 93). The sim is an **additive layer**: it runs in each cascade, and the results are summed (superposition) when the combine pass samples them.
- **Dispersion:** "set wave speed per cascade". Long waves travel faster in the coarse cascades and short ripples slower in the fine ones, which approximates real dispersion without the large Laplacian kernels (Canabal 2016, Ottosson), FFT/IFFT (Day 2009) or many full-resolution sims (Jeschke 2018) used before. *Inferred formula:* deep-water phase speed `c = sqrt(g λ / 2π)` with λ a representative wavelength for the cascade.
- **Stability (CFL):** `2 · c · Δt / Δx < C` with **C = 0.6**. C is fixed while c and Δx depend on the cascade, so Δt per substep is derived from them. The cost therefore depends on the view: from high up, the fine cascades are large, so the sim "can be 30 Hz or lower".
- **Scale:** **512²×8 cascades, 16× normal gravity, 8 km range.** Near the surface this is **3 compute dispatches (substeps) = 0.6 ms** on a GTX 1070.
  - The 16× gravity is a tuning choice that makes the waves fast enough.
- **Rotated Laplacian** (slide 106): the 5-tap star (centre, left, right, up, down) gives square-ish ripples. Rotating the kernel by a random angle every frame, with the same axes for all threads passed in as uniforms, makes the ripples round. It "likely diffuses a lot of energy", which has been acceptable for them.
- **Generated horizontal displacement** (slides 60–69): a heightfield sim moves water only vertically, but real water particles also move horizontally. Following Tessendorf, `x = x0 − Σ i (k/k) h̃ e^{ik·x}` and `∇h = Σ i k h̃ e^{ik·x}`, so horizontal displacement is the gradient divided by k. The wavelength is unknown, so they take the **middle wavelength of the cascade** (bounded below by Nyquist on the grid size). The gradient comes from **central differences**, is multiplied by that wavelength and by an artistic factor. Some wavelengths are underestimated, which gives less displacement. They say the result "vastly improves look" (slide 69 before/after).
- **Comparison with Water Surface Wavelets** (Jeschke 2018): 12.7 ms against Crest's 0.6 ms. Wavelets have a capped wavelength range and trouble with round ripples, but give more detail and reflections from ambient waves.
- **Limitation:** for fast-moving cameras the dynamic waves are wiped, because "0 values [are] introduced at boundaries" as the cascades recentre.

### Light scattering mask (slides 74–77)
- This is the Sea of Thieves approach (Ang 2018): the subsurface/scatter colour is driven by the **length of the horizontal displacement**, which is large on the steep, pinched faces of waves.
- Crest **divides the displacement by the wavelength** of each cascade, so the mask works over a much larger range of wavelengths. This is possible because the Gerstner waves are summed per cascade, so each cascade knows its wavelength band.
- Slides 76–77 compare a version where large swells glow strongly with a more even one. *Inferred:* these are the unnormalised and normalised versions.

### Flow (slides 79–87)
- Flow is a cascaded data type (RG16, slide 93) using the established flow-map technique (Max & Becker 1995, Vlachos 2010). It **transports animated waves, the foam sim and the dynamic wave sim**, and offsets the normal and foam texture lookups.
- **The flow period is proportional to the cascade grid size.** Large-scale detail cycles slowly and small detail quickly, which avoids the noise-offset texture sample Vlachos used to hide pulsing. Slides 84–86 point at the pulsing artefact.

### Foam (slides 11, 93, 95)
- Foam is a cascaded **R16** sim with two copies (ping-pong) and **one dispatch, 0.16 ms**. The deck gives no equations. *Inferred:* from the debug views and the other data types, foam comes from wave and shore sources, decays, and is advected by flow, as in Crest 2017.

### Sea-floor depth / shoreline (slides 11, 93, 95, 110)
- Depth is a cascaded **R16** texture, "populate depths – 0.1 ms", rendered every frame from the scene geometry into each cascade.
- An improvement they list is a **single baked water-depth texture** instead of re-rendering it into every cascade. That is the caching idea; it was not implemented in this version.
- The Pirate Cove shots show turquoise shallows over sand.
- The deck shows no formula for using depth in shading or for damping waves.

### Shadow data (slides 107–113)
- Shadow is another cascaded type (**RG16** ×2). It samples the engine's shadow maps and **fills progressively**: each frame it takes one sample at a jittered position and accumulates.
  - A **small jitter radius** gives shadows for specular.
  - A **larger radius** gives shadows for the in-volume light scattering. *Inferred:* the two channels hold these two terms.
- It approximates low-frequency environment occlusion. In the cave shot the water under the arch goes dark.
- **Limitation:** the frustum-bound shadow map leaves unshadowed areas exposed when the camera moves.

### Shading (slides 89–90)
- The **cascade scale sets the scale of shading inputs**: normal maps, foam texture, underwater bubbles. Each sample is taken at the two scales of the current and next cascade, so detail follows the viewpoint.
- This breaks up tiling, keeps detail out to a much greater distance instead of letting mips blur it, and costs **double the texture samples**.
- Nothing in the deck covers Fresnel, reflection, refraction or the underwater pass. The demo material is called "Ocean-Underwater".

### Performance (slides 92–96, 100)
**Full settings:** GTX 1070, 1080p, 512²×8, all sims on, 224 Gerstner waves. Frame time is **6.6 ms**, of which ocean simulation GPU time is **1.99 ms**:

| Ocean pass | GPU time |
| --- | --- |
| Depth | 0.1 ms |
| Flow | <0.1 ms |
| Dynamic waves (1 dispatch × 3 substeps) | 0.6 ms |
| Gerstner waves | 0.47 ms |
| Combine pass | 0.36 ms |
| Foam | 0.16 ms |

Drawing the surface (**170k triangles**) adds **0.98 ms** on top of the simulation time.

**Memory (84 MB):**

| Data | Format | Memory |
| --- | --- | --- |
| Depth, Foam ×2 | R16 | 12 MB |
| Shadow ×2, Flow, Dynamic waves ×2 | RG16 | 40 MB |
| Displacement ×2 | RGBA16 | 32 MB |

**At 256²×8:** 21 MB, 0.53 ms of simulation, and 0.86 ms for the surface.

**Directions they list:**
- Per-type resolution and cascade count.
- Reusing render targets.
- Lower precision.
- Updating only cascade texels inside the frustum.
- Async compute.

**Limitations:**
- **242 batches** for Pirate Cove with all features from a raised viewpoint.
- It is aimed at PC and console.
- It is a global ocean effect, **not targeted at local water bodies**. Culling tiles and running local-domain sims is an unexplored idea.
- Future work: shallow-water sim, shoreline wetness, 2D light transport, combining with wavelets.

## For Render Lab

The lake is small and shallow. In `src/world.ts`, `LAKE = {x: 0, z: 78, r: 58}`, so it is about 116 m across. Water sits at `WATER_Y = −0.8` over a basin that bottoms out at −4.4, so it is **at most ~3.6 m deep**. That changes how Crest applies here:
- 8 cascades × 512² over 8 km is far more than needed. **4 cascades × 256²** cover the lake.
- Waves are fetch-limited wind chop (wavelengths ~0.2–8 m, amplitudes of centimetres), not ocean swell.
- What we take from Crest is the structure: waves sorted by wavelength into cascades with a combine pass, a multi-scale wave sim with per-cascade speed, the wavelength-normalised scatter mask, and cascade-scaled detail normals.

The current plan has a 256² boat-centred sim and "4–8 Gerstner waves" in a projected grid. Batch A item 2 should be revised to the following.

1. **Water cascades (new A2 foundation).** 4 cascades of **256² RGBA16F** displacement (xyz + a spare channel for the scatter mask), centred on the camera's horizontal position and snapped to whole texels.
   - Extents: cascade 0 covers 16 m (6.25 cm texels), then 32, 64 and 128 m (0.5 m texels, the whole lake).
   - Scale cascade 0's extent with camera height above the water, clamped (Crest's Min/Max Scale, e.g. 8–64 m).
   - Pass the cascades' centres and scales as a uniform array, and add a "Show: water cascades" debug overlay like Crest's colour bands.
   - **Adapted:** one `WebGLRenderTarget` per cascade, or a `WebGLArrayRenderTarget` rendered layer by layer with `setRenderTarget(rt, layer)`. The combine pass reads cascade i+1 while writing cascade i. Sampling the same array texture you render into risks a WebGL feedback-loop error, so use separate targets or two arrays. Needs `EXT_color_buffer_float` or `EXT_color_buffer_half_float`, which every WebGL 2 desktop browser has.
2. **Gerstner sorted by wavelength, with the combine pass (replaces "sum of 4–8 Gerstner waves" in A2).**
   - Generate about 24–32 waves from a simple wind spectrum. Phillips-like amplitude falloff and a directional spread around the wind are our choice; the talk gives no spectrum.
   - Put each wave in the cascade where its wavelength is at least ~8–16 texels (Crest's "min texels per wave").
   - Each cascade is a fullscreen pass evaluating its 4–8 waves in `vec4` batches. Then combine coarse to fine with bilinear upsampling.
   - Fix the crest-pinching sign (see the Techniques section above) and add a steepness slider capped at Σ kA ≤ 1.
   - For a 3.6 m deep lake, damp waves by depth and use shallow-water dispersion, `ω² = g k tanh(k h)`. *Inference, not in the talk.*
   - Cost: about 262k texels × 8 waves, which is trivial. **Direct.**
3. **Water mesh as camera-centred LOD rings (replaces "projected grid or a few rings").**
   - Nested square rings (Crest 2017 style), each sampling the cascade that matches its size, built as a few `BufferGeometry` meshes moved with the camera in texel-snapped steps.
   - In the outer quarter of each ring, blend geometry toward the next coarser ring's vertex spacing and data, so ring edges do not pop. *Not described in the 2019 deck; standard clipmap geomorphing.*
   - Keep the mesh under the terrain at the shore and let depth testing clip it.
   - Toward the far shore, reach 128 m and beyond with the last ring and flat data.
   - **Direct.** About 50–100k triangles is enough at this scale, compared with Crest's 170k.
4. **Multi-cascade wave-equation sim for wakes (replaces the single 256² sim in A3).**
   - Run the height/velocity sim (RG16F, ping-pong) in **2–3 cascades**, e.g. 256² over 16, 32 and 64 m, centred on the **boat**, not the camera. That sidesteps Crest's "wiped when the camera moves fast" problem, and the boat is where ripples matter. When recentring, shift the state by the whole-texel offset, which is a copy pass.
   - Per cascade, set wave speed c from the cascade's mid wavelength (dispersion). Compute substeps from `2cΔt/Δx < 0.6`, and cap them at e.g. 4 per frame by clamping c.
   - Use the **5-tap Laplacian rotated by a random angle each frame** (axes as a uniform), plus a small damping term.
   - The boat injects by drawing a few additive quads into the velocity channel at the hull points, scaled by the hull's vertical velocity and submerged depth. *Inference: Crest only says inputs are rendered geometry.*
   - **Generate horizontal displacement** in the combine pass: `d_xz = −s · λ_mid · ∇h` from central differences, so the wake has sharp crests too.
   - **Adapted:** fragment-shader ping-pong, one draw per substep per cascade. The Kelvin wedge should still emerge from the simulation, and dispersion improves it.
5. **Buoyancy queries (A3).** Evaluate the **same Gerstner set on the CPU**. It is analytic, stateless and costs zero latency, matching the talk's point that animated waves are predictable.
   - Height at a world point needs the displaced surface, so invert the horizontal displacement with 2–3 fixed-point iterations: `x0 ← x − D_xz(x0)`. *Our addition.*
   - Add the wake height from an **async readback**: a tiny 4×1 or 8×1 **RGBA32F** "query" target that samples the sim at the hull points, read with `renderer.readRenderTargetPixelsAsync` (PBO + fence in three r186), giving 1–2 frames of lag, which is fine for a rowing boat.
   - **Adapted.** Float readback needs `EXT_color_buffer_float`. Use a float, not half-float, target for the readback.
6. **Wavelength-normalised scatter mask (refines "subsurface glow on crests" in A2).** In each cascade, write `|D_xz| / λ_cascade` into the spare alpha channel and take the max (or sum) in the combine pass. The shader then adds a sun-facing scatter colour weighted by the mask, Sea of Thieves-style, and it looks equally good on ripples and on wind waves. **Direct.**
7. **Cascade-scaled detail normals (replaces three's `Water` scrolling normal maps).** Sample the detail normal map, and the foam texture, at the two scales of the cascade under each pixel, blended by the position within the cascade. Scroll them by the wind and by the flow period proportional to cascade size. This removes tiling and mip blur across the lake at the cost of 2× samples. **Direct.**
8. **Baked lake-depth texture (refines "depth colour" and "shore foam" in A2).**
   - The world is static, so do what Crest lists as an improvement: **bake once** a 256² R16F lake-depth texture over the lake's bounding box, from `groundHeight(x, z)` in `src/world.ts` or from the `src/topdown.ts` height map.
   - It drives Beer-Lambert colour where the depth pre-pass misses (it is in the depth pre-pass's `NO_DEPTH` layer anyway), wave damping in the shallows, shore foam and turquoise-over-sand.
   - Keep the screen-space depth difference for refraction fade near objects.
   - **Direct.**
9. **Foam sim (refines A3's "second channel, decaying slowly").** A separate R16F foam map that persists between frames (ping-pong) over the same 2–3 cascades as the wake.
   - **Sources:** the wave sim's vertical velocity or height (the wake), shallow depth from the baked texture (shore), and crest pinching (the scatter mask above a threshold, or the Jacobian of the displacement; *inference*).
   - Exponential decay, and an optional slow drift.
   - **Adapted:** fragment ping-pong, one pass a frame.
10. **Progressive water shadow term (optional, new).** Accumulate a soft sun-shadow term in a 128² texture over the lake, re-projected as the camera moves, by sampling three's directional shadow map at one jittered point per texel per frame. Use it to darken the scatter colour under the plaza and the trees, which is Crest's "low-frequency environment occlusion". **Adapted:** the shadow map is three's `light.shadow.map.texture`, sampled in a custom pass with the shadow matrix. Low priority, because the water material can simply use three's shadow chunks for specular.

**Batch A cost estimate (ours):** Crest's 256²×8 setup costs 0.53 ms on a GTX 1070, and ours is about half the texels (4 displacement and 2–3 sim/foam cascades). Expect roughly **0.3–0.6 ms** on a desktop GPU for all water data. The extra cost in WebGL comes from per-pass state changes, about 15–25 draws a frame. Memory is a few MB.

## Not applicable

- **8 km range, 512²×8, 16× gravity tuning:** tuned for an open ocean. Our 116 m lake needs 4 small cascades and real gravity with short wavelengths.
- **Compute dispatches, SIMD `float4` waves in a CS, async compute, frustum-only texel updates:** no compute in WebGL 2. Fragment passes do the same job at our sizes (🧮 WebGPU would tidy it).
- **Flow data type:** the lake has no current or river. At most, add a constant wind drift for normals and foam. Keep the "period proportional to scale" trick in case a stream is added later.
- **FFT "large lake" mode** (NATURE A2 optional): the framework supports it, but a 3.6 m deep, 116 m lake has no fetch for an FFT ocean. Gerstner per cascade gives the same look for far less code. Drop it or keep it as a low-priority demo.
- **Underwater rendering, "underwater bubbles":** the camera does not go under the lake. The deck covers neither.
- **Water Surface Wavelets** comparison and **shallow-water / wetness sims** (future work): out of scope; Render Lab's existing Wetness slider already handles shore wetness.
- **The input-registration framework** (arbitrary user meshes rendered into any cascade): useful in an engine plugin. We have one boat and a fixed shore, so hard-code the inputs.
