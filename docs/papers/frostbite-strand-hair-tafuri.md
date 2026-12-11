# Strand-based Hair Rendering in Frostbite

**Source:** Sebastian Tafuri (Frostbite, EA), *Advances in Real-Time Rendering in Games* course, SIGGRAPH 2019 (42-page PDF of 41 slides with speaker notes; the only link given is www.ea.com/frostbite/news). Frostbite's work-in-progress strand hair: a Marschner-based fibre BSDF with new real-time approximations for the TT and TRT lobes, dual scattering with deep opacity maps, and a visibility-buffer + MSAA pipeline with sample deduplication for sub-pixel strands.

## Summary

Hair is authored as curves (Maya + xGen, ZBrush, Houdini), exported as NURBS, converted offline into points and constraints, simulated on the GPU every frame and rendered as triangle strips. The talk splits rendering into three problems: **single scattering** (light in one fibre), **multiple scattering** (light through many fibres) and **thin visibility** (strands narrower than a pixel, aliasing and overdraw).

Single scattering is a far-field Marschner 2003 model, `M_p(θ) · N_p(φ)` summed over R, TT and TRT. R follows Karis 2016 (Unreal). The contribution is in TT and TRT: Karis's approximations hold for smooth fibres (β_N = 0.3) but lose saturation and brightness at high azimuthal roughness (β_N = 0.9) compared with the Chiang/Disney 2016 path-traced reference. Frostbite evaluates attenuation at a single fixed offset h, stores the TT azimuthal distribution as a Gaussian per (θ_o, β_N) in a 2-channel 2D LUT, and adds a roughness scale factor to Karis's TRT lobe.

Multiple scattering is Zinke 2008 **dual scattering**, with **deep opacity maps** (Yuksel 2008, 4 layers) estimating how much hair lies toward the light. The same maps give hair self-shadowing. Rendering is shadow map + deep opacity map, then an MSAA **visibility buffer**, a **sample deduplication** pass (~2× faster), and a screen-space shading pass. On a base PS4 at 900p (no MSAA) a 10k-strand / 240k-point long hairstyle costs 4.7 ms physics + 4.5 ms render; a 15k-strand / 75k-point short one 0.4 ms + 1.9 ms. The speaker stresses that this is research, GPU utilisation is low, and every strand is simulated and drawn.

## Techniques

### System overview and simulation (slides 6–7)
- Pipeline: artist tool → NURBS → Frostbite offline import and tessellation into points + constraints → runtime simulation of point positions → render point list as triangle strips.
- Simulation: strands are chains of points with constraints. It combines **Eulerian** (grid) and **Lagrangian** (per-point) simulation. Strand–strand interactions (friction, volume preservation, aerodynamics) are computed on a grid. Each point is integrated on its own, then the constraints and colliders are solved iteratively. Details were deferred to later talks.
- Scaling note (slide 34 notes): other systems simulate only about 1% of strands. Early experiments with simulating **1/10 of the strands and interpolating the rest gave a 5× speed-up**.

### Single scattering: longitudinal term M_p (slide 12)
One Gaussian lobe per path, with longitudinal roughness β_M and cuticle tilt α, and θ_h the longitudinal half angle:
- `M_R(θ_h) = g(β_M; θ_h − α)`
- `M_TT(θ_h) = g(β_M/2; θ_h + α/2)`
- `M_TRT(θ_h) = g(2β_M; θ_h + 3α/2)`

`g(β; x)` is a normalised Gaussian of width β (as in Marschner; the slide does not define it). TT is narrower and TRT wider than R, and they shift in opposite directions along the strand. This is why R gives a white highlight and TRT a coloured one shifted along the strand.

### Single scattering: azimuthal term N_p (slides 13–21)
The full term integrates over the fibre offset h:
`N_p(φ) = ½ ∫_{-1}^{1} A_p(p,h) · D_p(φ(p,h) − Φ(p,h)) dh`
where A is attenuation (Fresnel + absorption σ_a) and D the roughness lobe. Integrating this per pixel per path is too expensive, so each path is approximated:

- **R (p = 0), from Karis16:** `D_R(φ) = ¼ cos(φ/2)`; `A_R = F(η, √(½(1 + ω_i·ω_r)))`, Schlick Fresnel. The speaker points out that ω_i and ω_r are the **3D** incident and reflected directions, not the projected ones.
- **TT (p = 1):**
  - Attenuation: `A_TT = A_p(1, h_TT)` with **h_TT = 0**. Straight-through transmission dominates. Plots for σ_a = 0.5 / 1.5 / 1.5 (as labelled) track the reference integral closely across θ_o. Karis's fit overestimates at grazing angles, especially for light, translucent hair.
  - Distribution: `∫D_TT` depends on β_N, φ_o and θ_o, which would be a 3D LUT. They fit a Gaussian `g(φ_o) = a·e^{−(φ_o − b)²}` to each φ_o slice and store **(a, b) in a two-channel 2D LUT indexed by (θ_o, β_N)**. At runtime: `D_TT = g(LUT[θ_o, β_N], φ_o)`. LUT resolution and format are not given.
- **TRT (p = 2):**
  - Distribution: Karis's lobe with a hand-fitted roughness scale: `D_TRT = s_r · e^{s_r(17 cos φ − 16.78)}`, `s_r = clamp(1.5(1 − β_N))` (clamp presumably to [0,1]; the slide does not say). The speaker calls this "still quite coarse".
  - Attenuation: `A_TRT = A_p(2, h_TRT)`, **h_TRT = √3/2** (Karis's constant).
- `A_p(p, h)` is the standard Marschner/Chiang attenuation (Fresnel at entry and exit, internal reflections, absorption over the internal path length). The slides do not write it out.
- **3D cylinder correction (bonus slide 41):** treating the fibre as a 3D cylinder instead of a 2D disc needs Bravais indices: `σ_a' = σ_a / cos θ_t`, `η'(θ) = √(η² − sin²θ)/cos θ` for the perpendicular Fresnel component and `η''(θ) = η² cos θ / √(η² − sin²θ)` for the parallel one. The slide's conclusion is "We REALLY need to approximate!". The talk does not say how much of this Frostbite evaluates.
- Results (slides 22–23, 40): side by side with Karis16 and the Chiang16 reference at (β_M, β_N) = (0.3, 0.3), (0.3, 0.9), (0.1, 0.9), (0.9, 0.9). The Frostbite version keeps the saturation of rough hair and the highlights of shiny hair that Karis's version loses.
- Parameters exposed: β_M, β_N, α, σ_a (melanin-driven colour; slide 3 animates melanin concentration), η.

### Multiple scattering: dual scattering + deep opacity maps (slides 24–27)
- **Dual scattering** (Zinke 2008) splits multiple scattering into **local** scattering (near the shading point; much of the visible colour) and **global** scattering (light that has passed forward through the hair volume). It works because hair scatters mostly forward (TT is larger than TRT).
- Global scattering looks only along the shadow path, so it needs the amount of hair between the light and the point. This comes from **deep opacity maps**: a shadow-map depth gives the start of the hair per texel, and opacity is accumulated in a few layers that follow that surface. Compared with opacity shadow maps, this needs far fewer layers and does not band. Frostbite uses **4 layers** ("4 deep opacity map layers and 4 layers to accumulate the hair transmittance"; slide 27 shows four layer images).
- "The attenuation due to the scattering is then calculated, averaged and stored into a LUT." The precomputed dual-scattering tables (average forward/backward attenuation and spread) are presumably the ones in Zinke's paper; the talk does not list the dimensions.
- The deep opacity maps also give **shadows** (self-shadowing).
- Low-quality fallback: a **constant hair density + Beer–Lambert** instead of the DOM. It does not adapt as the hair moves.
- Visual result (slide 24): more saturation and smoother, more volumetric lighting, especially in light hair.

### Thin-strand rasterisation (slides 28–30)
- Strands are tessellated into **triangle strips** (camera-facing ribbons, by inference). Real fibres are 17–181 µm, below a pixel at normal distances.
- **Pitfall 1:** without care, strands drop out or break up. The tessellation must take pixel size into account and **widen strands to about a pixel**.
- **Pitfall 2:** widening makes hair look **thick, like "spaghetti or straw"** (slide 29 compares thick and thin), and it causes heavy overdraw.
- **MSAA** keeps the thin look and reduces aliasing (diagram: 4 samples per pixel) but makes overdraw worse.
- The talk describes no compute rasterisation. "Faster rasterization to improve GPU utilisation" is listed as future work.

### Visibility buffer + sample deduplication (slides 31–33)
- Pass 1: a "quick" rasterisation of all strands into an **MSAA visibility buffer** (Burns 2013: IDs only, no shading).
- Pass 2: **sample deduplication**: within a pixel, samples judged "similar" (same strand, by inference) are shaded only once. The heat map shows shaded samples per pixel dropping from mostly 4 to mostly 1–2. The gain is **~2×** over the visibility buffer alone.
- Pass 3: a **screen-space shading** pass shades the unique samples and resolves them into an anti-aliased result.
- In parallel, the strand segments are rasterised into a regular **shadow map**, then the **deep opacity map**. Both feed the shading pass.
- The sample count is not stated. The diagrams show 4 per pixel and the dedup legend runs 1–4, so 4× MSAA is likely. The performance table, however, says "no MSAA".

### Performance (slide 34)
Base PS4, 900p, no MSAA, every strand simulated and rendered, hair covering a large part of the screen:

| Asset | Strands | Points | Physics | Render |
| --- | --- | --- | --- | --- |
| Long hair | 10,000 | 240,000 | 4.7 ms | 4.5 ms |
| Short hair | 15,000 | 75,000 | 0.4 ms | 1.9 ms |

Render time is high mainly because **GPU utilisation is very low**, which they were still investigating.

### LOD and future work (slides 5, 35)
LOD is **not implemented**. "Automatic LODs via decimation" is future work, as are faster shading and rasterisation, better approximations, faster physics (simulating a fraction of strands) and **area lights** in the hair shading model. Strands make culling and automatic LOD easier than cards (slide 5). The talk says nothing about how to compensate width or density when strands are removed.

## For Render Lab

Render Lab draws grass as instanced 5-triangle blades (`src/grass.ts`), 0.055 m wide at the base, thinned per chunk by distance (down to 12% by ~59 m), lit by `MeshLambertMaterial` with a single fixed tilted normal, and `antialias: false`. These ideas carry over, roughly in order of value:

1. **Pixel-width clamp for thin geometry, with coverage fade.** In the grass vertex shader, compute the blade's projected width and widen it to at least ~1 px. Multiply the blade's alpha (or its dithered coverage) by `trueWidth / widenedWidth`, so far blades do not turn into "straw" (the slide 29 pitfall) or shimmer. The fade is our addition: the talk widens strands and then relies on MSAA to get the thin look back. Fits **B6 (grass upgrade)** and the far-grass edge. **Direct** in WebGL 2: vertex shader only. The fade needs alpha-to-coverage under MSAA, or a dithered discard resolved by TAA.
2. **Distance thinning with width compensation.** When B6/B5 drop blades with distance, widen the survivors by `1/√(kept fraction)`, or raise their coverage, so the field's total coverage stays constant and density no longer drops in visible steps. This is our extrapolation: the talk only lists decimation LOD as future work and says nothing about compensation. Fits **B5 / B6**. **Direct**: one uniform per chunk, plus a per-instance random rank so the same blades always drop first.
3. **Marschner-lite blade shading.** A grass blade is not a cylinder, but the lobe structure carries over: a narrow white specular lobe (R, shifted by a tilt angle), a broad coloured back-lit transmission lobe (TT) and a coloured, shifted secondary highlight (TRT). The terms are a `g(β; θ_h − α)` Gaussian along the blade tangent and a `cos(φ/2)`-style azimuthal term. For grass we would use the R and TT lobes with tangent-based longitudinal Gaussians, replacing the flat Lambert. This gives the sun-behind glow that B6 asks for as "translucency". Fits **B6, B2** (needle and leaf translucency). **Direct**: per-pixel ALU in an `onBeforeCompile` patch.
4. **2D Gaussian-fit LUT for an expensive lobe.** Fitting (a, b) per slice to collapse a 3D integral into a 2-channel 2D texture is a reusable trick. We could bake a blade transmission/diffusion lobe over (view angle, roughness) once at startup into a small `DataTexture`. **Direct**, but only worth it if item 3's analytic lobe looks wrong.
5. **Strand hair or fur as a new showcase item.** A small "fur ball" or hair-on-a-bust demo: a few thousand guide curves, expanded to ribbon strips in the vertex shader from a point texture, with the full R/TT/TRT shading above (Frostbite approximations, 2D TT LUT), Beer–Lambert density self-shadowing as the cheap path, and toggles for Karis vs. Frostbite TT/TRT and single vs. dual scattering. **New** item. **Adapted**: rendering and shading work in WebGL 2. Simulation would be a simple verlet chain with length constraints in ping-pong float render targets, with no grid-based Eulerian interactions. A full Frostbite-style simulation **needs WebGPU** (grid scatter needs compute and atomics).
6. **Deep opacity maps for dense foliage self-shadowing.** Render a light-space depth of the first surface, then accumulate opacity into 4 layers at fixed depth offsets behind it, 4 layers packed in one RGBA target with additive blending. Use it for the grass canopy's self-shadowing (blades darker near the root under a dense canopy) and for B1/B2 tree-crown shadowing; it can also drive a dual-scattering-like "light through the volume" tint. Fits **B6, B2** or the hair item. **Adapted**: two passes (depth map, then additive RGBA accumulation reading it) over a small region around the camera, since a full-world DOM is too costly. The constant-density Beer–Lambert fallback (attenuation from height within the canopy) is **direct** and probably enough for grass.
7. **MSAA for thin geometry instead of post AA.** The talk's main point is that only multi-sampling keeps sub-pixel strands thin. Render Lab runs with `antialias: false` and post AA. A "Grass AA: post / MSAA + alpha-to-coverage" comparison would show why. **Adapted**: three.js supports MSAA render targets (`samples: 4`) in WebGL 2, but the post chain would need a multisampled scene target. Cost is moderate.
8. **Visibility buffer + sample deduplication.** **Not feasible** in practice on WebGL 2: WebGL 2 has multisampled renderbuffers but no multisample textures (GLSL ES 3.00 has no `sampler2DMS`), so a shader cannot read the individual samples of an MSAA ID buffer to deduplicate and shade them, and three.js has no deferred pipeline. **Needs WebGPU** (or a custom raw-WebGL path). Low priority for a forward renderer whose grass shading is cheap.

## Not applicable

- **Eulerian/Lagrangian hair simulation with grid friction, volume preservation and aerodynamics**: needs compute and atomics. Out of scope for grass, which uses procedural wind (B3).
- **Bravais-index 3D-cylinder Fresnel** (σ_a', η', η''): fibre-specific and expensive. Even Frostbite approximates it.
- **The exact attenuation constants** (h_TT = 0, h_TRT = √3/2, Schlick with 3D vectors) and melanin-based absorption: specific to hair as a dielectric cylinder. Use them only in the hair item, not for grass.
- **The PS4 timings**: console figures for 10–15k strands with all strands simulated. Not a useful budget for a browser demo, except as a warning that a few hundred thousand segments with deep shadowing are expensive even on a console.
- **Authoring pipeline** (xGen → NURBS → offline tessellation): Render Lab generates its geometry procedurally.
