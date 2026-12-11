# The Rendering of The Callisto Protocol

**Source:** Jorge Jimenez and Miguel Petersen (Striking Distance Studios), *Advances in Real-Time Rendering in Games* course, SIGGRAPH 2023. 335 slides with speaker notes, including some "hidden" slides. The PDF's metadata title is "The Character Rendering Art of 'The Callisto Protocol'", but the slides cover the game's rendering in general. Jimenez notes that material iteration was covered in the studio's earlier GDC 2023 "Character Rendering Art" talk. The document gives no URL. The talk covers how the studio worked toward photoreal characters and how it made ray-traced shadows and reflections fast enough to ship in a modified UE4: the Callisto BRDF, the Proxima diffuse BRDF, filtering normal and roughness maps over distance, Realis (a residual measured from photographs), lighting consistency, and the ray-tracing optimisations.

## Summary

Jimenez's half is mostly philosophy and materials. The studio worked from three principles: **ground truth** (few shortcuts, ray tracing, long light attenuation radii), **consistency** (materials that hold up under any light or view, shadows on nearly every light, reflections on nearly every surface) and **observation** (photo reference, digital doubles, OLAT, i.e. "one light at a time" captures). Following them put the game **125+ ms over its performance budget** at the start. The material work is built on one argument: physical models used rigidly are dangerous when they are incomplete. For example, a tear-film IOR predicts 2% eye reflectance, but real eyes measure 2.5–5.5% (4%+ when emotional) because of thin-film interference. The studio therefore built an *explicit*, artist-driven extension of Lambert + GGX, the **Callisto BRDF**. It adds diffuse Fresnel, retroreflection, a smooth terminator and a variable Schlick exponent, and with default parameters it reduces exactly to Lambert + GGX. They fitted it against the MERL database and their own digital doubles. Other items in this half: **dual normals** (separate diffuse and specular normals, used for sweat), a late R&D section on **material consistency over distance** that did not ship ([Chan18]-style specular AA plus a new GGX-based microfacet diffuse fit called **Proxima**), **Realis** (a per-texel, light-direction-dependent diffuse error term, photo minus render, stored as spherical Gaussians), screen-space and texture-space **glossy refraction**, **hull-based light culling**, the **GT tonemapper with a 17-zone exposure overlay**, and studies of blood colour and spatter.

Petersen's half is about engineering ray tracing on consoles. **Ray-traced shadows** rest on six pillars: caching (stationary lights' baked lightmap shadows as the cache, plus separate TLASes), variable-rate tracing (1:4, 1:2 or 1:1 per 2×2 quad, driven by the previous frame's shadow variance and weighted by perceptual importance), tiled culling (depth bounds, static-shadow rejection, normal/light cone tests), specialisation by shading model (default, SSS, eye, branching), tile-limited denoising, and single-ray transmission. Together these saved **36.74 ms (−85% tracing, −89% denoising, ~10× per pass)**. **Ray-traced reflections** add shadow-trace splitting, a T-buffer for "free" reflections on the front translucent layer, reuse of last frame's screen lighting, froxel volumetrics on ray hits, variance-driven variable-rate tracing, inline summarisation of any-hits, emissive accumulation for holograms, and IGN noise. The talk does **not** cover a subsurface-scattering kernel, hair shading, eye refraction or anti-aliasing. Skin SSS is only mentioned as a shading-model bucket, and transmission is cited from Jimenez 2010.

## Techniques

### Eye reflectance and thin-film interference
- Using a tear-film IOR in a PBR model gives about **2%** specular reflectance, which is "too low in practice".
- Reflection depends only on F0 (from IOR) and roughness, and the tear film is mirror-smooth, so neither can explain why eyes "sparkle" more with emotion. The explanation is **thin-film interference** in the precorneal tear film. The medical field has measured this since the 1980s and inverts reflectance to estimate the film's thickness.
- Values they settled on: **2.5–5.5%** for ordinary reflectance, **4%+** to portray emotion.
- The lesson they draw: "incomplete physical models used rigidly are dangerous". Validate against measured data (OLAT, MERL) and prefer *explicit* controls over behaviour driven implicitly by roughness. They also cite Hoffman 2019 (*Fresnel Equations Considered Harmful*): full Fresnel equations only beat Schlick if every other step is also correct.

### OLAT tool
An in-engine tool for comparing renders with OLAT captures. One click or hotkey switches the light or camera, and the comparison is done in **linear space before tonemapping**, so that it is like for like with the linear reference photos.

### Callisto BRDF (with Jose Naranjo and Miguel Rodriguez)
Design goals: universal and expressive, simple arithmetic, orthogonal parameters, no magic constants beyond range remaps, friendly to artists and to machine learning, **defaults equal Lambert + GGX**, and good fits to both MERL and their digital doubles. The full form:

`Lo = ( c1(θd, θh) · f_lambert + f_ggx ) · c2(θi) · Li · cos θi`

Here `θh` is the angle between the normal and the half vector, and `θd` is the angle between the light and the half vector (Burley's convention).

Helpers: `x̄ = max(x, 0)`, `r(x) = 2(1 − x)` (so 0.5 → 1), `l = lerp`, `s = smoothstep`, `t(x) = clamp(x, 0, 1)`, and `h(θ, n, φ, m) = (1 − cos̄θ)^(5n) · (cos̄φ)^(5m)`.

- **Diffuse Fresnel × retroreflection:** `c1 = lerp(1, ρf, αf) · lerp(1, ρr, αr)`.
  - `αf = h(θd, r(nf), θh, r(mf))`: peaks when θd is large and θh is small, i.e. backlit grazing light.
  - `αr = h(θh, r(nr), θd, r(mr))`: peaks when θh is large and θd is small, i.e. a front-lit silhouette.
  - Parameters (range, default): ρf diffuse Fresnel [0, 256] 1; nf falloff [0, 1] 0.75; mf tangent falloff [0, 1] 0.75; ρr retroreflection [0, 256] 1; nr [0, 1] 0.75; mr [0, 1] 0.75.
  - ρf and ρr are exposed as an intensity times an RGB tint. Coloured tints matter: retroreflection reproduces the **green hues at the silhouette of skin**.
  - Diffuse Fresnel fixed teeth and eyes going too dark under side light once albedo had been matched under front light.
- **Smooth terminator:** `c2 = lerp(1, smoothstep(0, αs·p, cos θi), αs·o)`, with `αs = (1 − (1 − θd)³)(1 − (1 − θh)³)` as written on the slide (*inferred:* θd and θh probably stand for their cosines there).
  - o is smooth terminator [−1, 1], default 0. p is length [0, 1], default 0.5.
  - The αs mask keeps the terminator control from touching the Fresnel and retroreflection regions, which keeps the parameters orthogonal.
  - The control applies to both diffuse and specular. It is motivated by MERL materials with transitions much softer than Lambert's.
- **Specular Fresnel falloff:** `F = f0 + t(2 − r(ns)) · (1 − f0) · (1 − cos θ)^(5·r(ns))`, with ns in [0, 1], default 0.5, which is plain Schlick.
  - The exponent becomes a parameter, and ns = 0 removes the Fresnel term entirely, which some MERL fits needed.
  - They checked that Hoffman's F82 also worked, but chose the simpler form.
  - The use case is backlit portraits, where standard models have no control over the specular Fresnel peak.
- **Dual specular:** two GGX lobes, with roughness scale (2 to 14 in the fits) and opacity parameters. The talk gives no formula.
- **Parameter tiers:**
  - *Base* (5): diffuse Fresnel, retroreflection, their falloffs, smooth terminator.
  - *Advanced* adds the tints, specular Fresnel falloff and dual-spec roughness scale/opacity.
  - *Full* adds the tangent falloffs and terminator length (meant for ML fitting).
- **Workflow:**
  1. Base colour, roughness, metallic and dual spec at 0° light.
  2. Retroreflection at 0°.
  3. Smooth terminator at 90°.
  4. Diffuse and specular Fresnel at 120–140°.
- **MERL fits** (two materials per class A–E), error for Burley → Callisto:
  | Material | Burley | Callisto |
  | --- | --- | --- |
  | Black soft plastic | 14.75% | 3.84% |
  | Blue fabric | 11.63% | 2.79% |
  | Yellow phenolic | 9.48% | 7.02% |
  | Yellow plastic | 6.75% | 4.08% |
  | Gold metallic paint 2 | 19.68% | 6.39% |
  | Light red paint | 9.22% | 6.62% |
  | Red fabric 2 | 6.52% | 5.39% |
  | Specular red phenolic | 7.23% | 5.52% |
  | Two-layer silver | 13.26% | 7.08% |
  | Yellow matte plastic | 8.17% | 4.63% |

  The slides list full parameter sets. For example, black soft plastic uses diffuse Fresnel 175, falloff 0.7, retroreflection 3, roughness 0.6 and specular Fresnel falloff 0.
- In the game it was used on skin, teeth, eyes and the prisoner-suit cloth (compared against a photo under the light rig). The math has changed slightly since the GDC 2023 version.

### Dual normal (Hampus Siversson, Miguel Rodriguez)
Separate normals for diffuse and specular. Specular uses the normal of the top layer (sweat), and diffuse uses the skin underneath. With a single normal, sweat bumps wrongly shaped the diffuse shading on the forehead (comparison on slide 115).

### Material consistency over distance (R&D, **did not ship**)
- **The problem:** `Lighting(Downsample(maps)) ≠ Downsample(Lighting(maps))`. Mip-mapped normal and roughness maps lose detail and light incorrectly. Texture-space lighting is the ground truth, but they cannot afford it.
- **Specular AA, [Chan18] (Call of Duty: WWII):**
  1. Offline, convert roughness to normal length and fold it into the normal map.
  2. Downsample to build the mips.
  3. Convert the shortened normal's length back to roughness per mip.

  Both the "micro" and "macro" variants were compared against ground truth over a grid of L and V angles (0°, 45°, 63.5°, 76°, 83°, 89.5°; mips 0–4, F0 = 50% for visibility) and show a "drastic improvement" over the naive mips.
- **Diffuse AA:** for the same trick to apply to diffuse, diffuse needs a GGX-microsurface model that shares the roughness map. [Heitz14] defines one, the integral of `(1/π) ⟨ωi·ωm⟩ G2 D` over microfacets, but it has no closed form.
  - They made a **3D LUT** by assuming L and V coplanar (φ fixed) and **G2 = 1**, since normal maps carry no visibility. This reduces the problem from 4D.
- **Proxima BRDF:** a closed-form fit to that LUT.
  - It was fitted on the most characteristic slice (N ≈ V, L near 90°) over 9 roughness values, and falls back to Lambert elsewhere:

    `f_proxima = (ρ/π) · ( α · (−0.55 + 0.19 / cos θi) · (1 − cos θk^(1/2)) + 1 )`, with `cos θk = −V·L` and α the GGX alpha.

  - The slide notes recommend pre-multiplying by cos θi to avoid the division.
- **Callisto + Proxima:** replace `f_lambert` with `f_proxima` inside the Callisto BRDF. This matched supersampled Callisto + Proxima well (tested with the Light Red Paint fit).

### Realis: data-driven residual (diffuse)
- **Concept:** get as close as possible with PBR, then add a measured error term `e(ωi)` so that `fr + e ≈ reference`. Like polynomial texture maps, but only the *error* is projected into a basis, so interpolation errors are less visible.
- **Reducing dimensions:**
  - Diffuse only, view-independent, demodulated from lighting parameters, so only the incident direction remains.
  - Luminance only, not RGB: a "close match", at 1/3 the memory.
- **Basis:** windowed **spherical Gaussians in model (skinning) space**.
  - The SG distribution is non-uniform, optimised offline from sparse data.
  - For the protagonist it is hemispherical, since Realis was only wanted on the face.
- **Bake:** `E_D = Reference_D − Render_D` in linear space; the render is captured before tonemapping and the photos are colour-calibrated. Then invert the lighting function, project into texture space and fit the coefficients. Data problems and their fixes:
  - Camera noise, foreign objects, geometric and shadow mismatch, specular removal, UV stretching.
  - **Projection-gradient weight:** `f = (dP_TS / dP_CLIP)^a`, `w = f · b · (1 − V_camera·V_lobe)` (a = gradient strength, b = fade speed).
  - **Shadow-contour detection:** average of neighbour minus centre texel, separate lit and shadowed averages, a weighted threshold. The contours of reference and render are both found, and texels whose spherical line trace falls between them get less weight; the larger the gap, the less weight.
- **Runtime:**
  - Coefficients are exported during the G-buffer pass (no bindless at the time), highly compressed with an offline precision multiplier, temporally jittered, and reduced with a per-texel **dominant-light mask**.
  - Per light: project L into model space, evaluate the SGs, re-apply the lighting function and add. This is the functional inverse of the bake.
  - A thin copy of the bake-time material properties is compared with runtime properties (dirt, grime, blood). Where they differ, Realis fades out.
- **Main drawback:** geometric and texture alignment, which their character pipeline largely solved. They see ML as the future here.

### Glossy refraction (Siversson, Edu Sanchez, Rodriguez)
- **Screen-space glossy refraction:** rays follow the GGX distribution and the IOR, and were checked against Arnold renders. Tracing in screen space forced workarounds, which the talk does not detail. Used for visors and curved glass.
- **Texture-space refraction inside tissue:** the same ray march as the screen-space version, but through a **height map of an inner layer** beneath the surface, like POM.
  - The ray is set up from GGX and IOR, stepped (t = 1…4) until it falls below the inner height, and reveals the inner layer.
  - It supports flipbook and reveal-mask animation. Used for translucent creature tissue.

### Lighting consistency
- **Light classes:**
  - Stationary lights are the base; UE4's limit of 4 overlapping stationary lights was raised to **16**.
  - All lights are "full class": shadowed, no aggressive attenuation, and identical in ray tracing, volumetrics and translucency (IES profiles and light functions included).
- **Hull-based light culling** (Andy Yelland, Jay Ryness, Naranjo):
  - UE4's occlusion queries use the light's full shape and ignore shadowing, so lights bleed through walls into other corridors.
  - Instead, during the light bake they gather a point cloud around the shadow edge and fit a set of bounding planes (a hull).
  - The hull drives CPU light rejection, deferred bounds and forward-grid tile culling. Result: **~2 ms** saved, and up to **45 shadowed lights** in one scene.
- **Tonemapping:**
  - The **Gran Turismo (GT) tonemapper** was chosen for its linear middle section.
  - A **Zone System** debug overlay shows **17 zones** (vs. Ansel Adams' 11, to cover HDR), each one stop apart.
  - A second mode colour-codes pixels by tonemapper region: toe, linear, shoulder.
- **Observation work:**
  - A simple light rig for reference photos (suit, glass); bloom fitted to photos (radial blur); a "digital double" of the Ebro river for the pipe-slide water.
  - **Blood colour study:** drops of several thicknesses filmed over 3 hours, giving a material function of colour vs. opacity and time.
  - **Spatter decals** built from forensics: low, medium and high speed × distance × angle; procedurally combined core, border, outer border, mist and drip decals; captures of artificial blood and almond paste for drips.

### Ray-traced shadows (Petersen)
- **Scope:** pure ray tracing, no hybrid raster. Up to **16 large lights around the player**, hundreds visible. Own implementation on top of UE's ray-tracing plumbing.
- **Caching:**
  - Stationary lights' baked (Lightmass) static-on-static shadows serve as the cache, with lightmap space as the shared sampling space.
  - Dynamic-on-static tracing only happens inside the light-space projection of each caster's AABB (a retrofit of UE4 shadow projection masks; cf. FFXVI 2023).
  - **Two TLASes:** static + dynamic for dynamic receivers, dynamic-only for static receivers.
  - Future work: a runtime cache seeded by the offline one.
- **Variable rate:**
  - Per 2×2 quad: quarter (1 ray), half (2) or full (4). Most shadowing needs only one ray per quad.
  - The rate comes from the shadow-occlusion variance *after* tracing and is fed to the next frame.
  - It is weighted by perceptual importance: tile luminance vs. average scene luminance, measured after lighting.
  - Reconstruction: quarter traces top-left and averages neighbours; half on borders traces the two most significant samples (MinMax Z) and copies to nearest; half on flat areas traces the diagonal and averages.
  - More than half of samples can drop to 1 per quad.
- **Culling:**
  - Each light gets conservative tiles from a CPU estimate.
  - Rejection tests: depth bounds (min/max per tile); the tile is statically shadowed in the offline cache; a cone of tile normals vs. a cone from the tile to the light (N·L).
  - Lights are collapsed from the forward light grid, with an LDS mask to de-duplicate.
  - Tiles must exactly match the workgroup (**8×4**); 32 tiles per workgroup and two tiles per wave64 recovered a 10× classification slowdown.
- **Specialisation:**
  - Compile-time shading-model variants per queue: default, SSS, eye, branching.
  - The **iris needs separate diffuse and specular shadowing**, which means two traces.
  - A pre-sum pass compacts the per-feature sub-queues.
- **Denoising:** only shadow tiles with enough variance are denoised.
- **Transmission:**
  - Based on Jimenez 2010 (*Real-Time Realistic Skin Translucency*).
  - Instead of UE4's 3 rays plus an optional rejection ray, one combined shadow + transmission ray is cast from light to surface. It does not stop at the first hit, so it also gives thickness.
- **Results:**
  - −36.74 ms in the example scene: −85% tracing, −89% denoising, ~10× per pass.
  - Cost relative to raster shadows was **45–100%** across 10 scenes (e.g. Europa 01: 5.35 ms raster vs. +2.5 ms RT).

### Ray-traced reflections (Petersen)
- **Shadows in reflections:**
  - Static receivers read the Lightmass cache; dynamic receivers are traced. Movable-on-static shadowing is a "known sin" and is left out.
  - Pipeline: gather → sort by material → separate packed shadow pass → shade.
- **T-buffer for translucents:**
  - Front-most translucent depth and data are rendered first, and the reflection ray starts from the T-buffer if it is closer than the G-buffer.
  - Only the top layer is ray-traced; deeper layers use probes or SSR.
  - Heuristics based on roughness or EnvBRDF were "a mess"; simple won.
- **Screen-lighting reuse:**
  - Hits reuse last frame's lit screen colour when it is available. This also recovers particles and decals missing from the BVH.
  - Otherwise the hit samples the **froxel volumetric** grid. Blend inversely with the screen weight to avoid counting fog twice.
- **Variable rate and resolution:**
  - Rates come from reflection variance, not roughness as in Battlefield V, with a one-frame delay and reprojection, weighted perceptually against final scene values.
  - Resolution is **25–50% per axis**, scaled exponentially from performance headroom (2K target → 4K native).
- **Inline summarisation:**
  - The gather pass does a cheap inline trace that records the final opaque hit and the any-hit ranges.
  - A "gather complex" pass runs only where a real any-hit lies before the opaque hit.
  - Up to 3 ms saved; disabled on PC because of uneven drivers.
- **Holograms:** emissive radiance is accumulated along any-hits, unordered.
- **Temporal:**
  - **IGN** (interleaved gradient noise, Jimenez 2014) everywhere.
  - After disocclusion, a hierarchical blur shrinks with time, and accumulation is a moving average with `α = 1 − 1/(t+1)` instead of an exponential average.
- **Max ray distance per area:** prototyped (volumetric, surfel and spatial-hash caches) but not shipped.

### Platform optimisations
- VGPR caps at the "known-good" material range; worse materials spill to scratch memory.
- Separate hit-shader tables for shadows and reflections.
- Batching up to 32 lights' shadow traces so that their long tails overlap: 2.47 → 1.66 ms (−32%, XSX).
- Reflections on async compute with a 50% wave limit, kick-off and sync half a frame apart: −2.35 ms.
- BLAS/TLAS builds on async compute: −0.9 ms (−80%).
- Main takeaway: content-specific assumptions are what got them into budget.

## For Render Lab

Render Lab is a forward three.js renderer. Most of the material ideas are per-pixel BRDF changes that can be patched into `MeshStandardMaterial` / `MeshPhysicalMaterial` with `onBeforeCompile` (in `RE_Direct`), so they are cheap to demo with a side-by-side toggle.

1. **"Character corner" with the Callisto BRDF (new).**
   - **What to build:** a plinth in the plaza with a head scan (a CC0/CC-BY scan, or a sculpted bust if none is available), a teeth/eyeball set and a cloth swatch, lit by a rotatable key light (OLAT-style 0°/90°/130° presets taken from the workflow).
   - **Toggle:** BRDF Lambert + GGX vs. Callisto, with Base-tier sliders (diffuse Fresnel, retroreflection, falloffs, smooth terminator) plus specular Fresnel falloff.
   - **How:** all terms are closed-form functions of N·L, N·H and L·H, so they drop into three's direct-light loop. The IBL part needs an approximation (*inferred:* apply c1 to the irradiance term with θd ≈ θh ≈ θv). A "BRDF slice" debug view (θh × θd image of the current material) would explain it well.
   - **Feasibility: direct.**
2. **Variable Schlick exponent and smooth terminator for every material (batch D, item 5 neighbour; or E).** These are the most general ideas: a backlit-rim control and a softer terminator for stone, cloth and foliage cards. Smooth terminator also helps the faceted low-poly trees. **Direct.**
3. **Eye shader with a thin-film tear layer (new, character corner).**
   - Expose eye specular F0 at 2%, 4% and 5.5% ("calm / emotional"). Optionally add a real thin-film interference term (Belcour & Barla 2017 style, *not from this talk*), driven by film thickness.
   - Add diffuse Fresnel on the sclera, and decoupled specular vs. diffuse shadowing on the iris, approximated with a shadow-map lookup at the cornea vs. the iris plane.
   - The talk gives no iris refraction model. Use standard parallax or refraction for that (*our choice*).
   - **Direct / adapted.**
4. **Dual normals (batch D item 5, or the character corner).** Diffuse uses the base normal map, specular uses a second "wet layer" normal. Ties straight into the existing **Wetness** slider: rain beads on the cobbles and pillars and sweat on the bust, with a "single / dual normal" toggle. **Direct:** sample two normal maps and feed the specular normal separately in the patched lighting chunk.
5. **Specular AA from normal-length mips ([Chan18] / Toksvig family) (batch D item 5).**
   - Precompute at load time: build normal-map mips on the CPU or with render targets, store the per-mip normal length (or the derived roughness) in a roughness mip chain, and read it in the shader.
   - A cheaper alternative is runtime Toksvig from the length of a mipped normal (needs an unnormalised RGB normal map with filtering).
   - Demo: the POM cobbles and the wet plaza at grazing angles, with "naive / filtered" and TAA off, to show sparkle and shimmer.
   - **Adapted:** three.js has no hook for custom mip generation, so upload hand-built mips as a `DataTexture` with a `mipmaps` array.
6. **Proxima diffuse (batch D item 5, small add-on).** Replace Lambert with `ρ/π · (α(−0.55 + 0.19/NoL)(1 − sqrt(−V·L)) + 1)` using the GGX alpha from the (filtered) roughness, so distant rough ground darkens and brightens the way it should under grazing sun. Fits the terrain and cobbles at sunset. **Direct**, with the NoL premultiply to avoid division blow-ups.
7. **Texture-space inner-layer refraction (batch D item 3 neighbour).**
   - The existing POM march, refracted by IOR: an "inner layer" height map under a glossy top surface (ice over pebbles, resin, a gem, or the bust's eye cornea → iris).
   - **Direct:** a variant of the plaza POM shader, ray bent with `refract()` and optionally GGX-jittered with TAA.
8. **Screen-space glossy refraction for glass (E, with the RDR2 transparency candidate).** A shop-window pane or visor that samples the opaque frame's colour along a refracted ray, with roughness from a mip chain of the frame. **Adapted:** three's transmission pass already renders an opaque copy with mips for `MeshPhysicalMaterial.transmission`; extend it with a short screen-space march instead of a single offset tap.
9. **Zone System exposure overlay and GT tonemapper (E, next to "Auto exposure").**
   - Add **"GT (Uchimura)"** as a tonemapper option. The curve is public; it is a custom `ShaderPass` or the `CustomToneMapping` hook.
   - Add a **Show → Exposure zones** view: 17 one-stop grey bands, plus a toe/linear/shoulder colour-code.
   - Very cheap, and a good teaching tool next to the exposure slider. **Direct.**
10. **Perceptually weighted, variance-driven rates for screen-space effects (batch A item 1 SSR, batch E contact shadows).**
    - The shadow and reflection scheduling ideas map onto screen-space passes: run the SSR or contact-shadow march at quarter rate per 2×2 quad where last frame's variance was low and the tile is dim relative to average luminance, and at full rate elsewhere.
    - Reconstruct with the talk's three rules, show a "Show: rates" debug view, and use IGN noise with `α = 1 − 1/(t+1)` accumulation after disocclusion.
    - **Adapted:** no compute or indirect dispatch, so use a full-screen pass that reads a rate texture and early-outs per fragment, then a reconstruction pass. Gains will be smaller than on a console.
11. **Single-ray transmission / thickness (character corner, foliage in B2).**
    - Jimenez 2010: thickness = distance between the shaded point and the shadow-map depth, fed into a transmittance profile. Gives the red glow on ears and nostrils, and leaves against the sun.
    - **Direct** with three's shadow maps: read the light-space depth in a patched shader. This is the shadow-map version, not the RT version from the talk.
12. **Hull-based light culling (E).** Precomputed planes per lamp to reject lamps from objects on the far side of walls. With few lamps and no interiors there is little to show; it could pair with the point-light shadow feature as "light bleeds through wall: on/off". **Direct** (CPU), but low value.
13. **Realis-style residual (new, stretch).** No photo data, but the *mechanism* can be shown: an offline bake of "path-traced (or supersampled) minus real-time" diffuse error for one object, stored as a few SG luminance coefficients per texel in model space and added per light at runtime. **Adapted:** WebGL 2 can store coefficients in RGBA16F textures. The bake would be an offline script. Probably too heavy for the value.
14. **Blood-colour / spatter decals (batch D item 4).** The forensic speed × distance × angle classification and the core, border, mist and drip decal stack are a good recipe for procedural decals in general, e.g. mud splashes from the cart wheel. **Direct.**

## Not applicable

- **Hardware ray-traced shadows and reflections** (TLAS/BLAS, any-hit summarisation, hit-shader tables, VGPR caps, async compute, tail batching): no ray tracing in WebGL 2, or in WebGPU today. Only the scheduling ideas carry over (item 10).
- **Stationary-light lightmap shadow cache:** an UE4 Lightmass concept. Render Lab's closest equivalent is the existing baked lamp shadows.
- **T-buffer for reflections on translucents:** depends on RT reflections. Screen-space reflections on glass could use a front-translucent depth pre-pass, but there is no RT ray to save.
- **Realis with real captures, the OLAT tool and digital doubles:** need capture rigs and scan data.
- **Hull-fitting via Lightmass shadow point clouds** at scale: no light bake pipeline. A hand-placed version is possible but low value in an open scene.
- **Subsurface-scattering kernels, hair shading, eye refraction, AA:** not covered by this talk. Use Jimenez's separable SSS (2015) and other sources for the character corner's skin pass.
