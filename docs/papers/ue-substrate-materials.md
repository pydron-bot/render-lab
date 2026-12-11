# Unreal Engine Substrate: Authoring Materials That Matter

**Source:** Sébastien Hillaire and Charles de Rousiers (Epic Games), *Advances in Real-Time Rendering in Games* course, SIGGRAPH 2023. 99-page PDF of the slides with speaker notes added afterwards, plus bonus slides (operator maths, optically-thin LUT, tooling). The document gives no URL. It covers Substrate, UE5's replacement for fixed shading models: one physically parameterised "slab" BSDF, operators that mix, layer and fade slabs into a tree, how the tree is turned into a bounded list of closures, and the adaptive per-pixel GBuffer ("material buffer") that stores them.

## Summary

UE's old model allows one **shading model** per pixel (default lit, clear coat, SSS, cloth…). It cannot blend SSS into metal without a seam, coat skin with sweat, or stack woven anisotropic threads under plastic, and metalness causes a halo where conductor meets dielectric. Each new case would mean a new shading model, more branching and register pressure for all materials, and more GBuffer inputs. Fixed-topology specs (Autodesk/Adobe Standard Surface, OpenPBR) cannot build arbitrary stacks. BSDF "soups" (MaterialX, MDL) cannot be simplified automatically, because "a Specular BSDF and a Diffuse BSDF cannot be combined".

Substrate has three concepts:
- **Slab:** a piece of matter, in physical units. A microfacet **interface** (F0/F90, GGX, anisotropy, second lobe, fuzz, glints, Specular LUT) sits over a volumetric **medium** (MFP, albedo, phase anisotropy, thickness).
- **Operators:** horizontal mix, vertical layer, coverage weight.
- **Tree:** slabs are leaves, operators are nodes. Walking it gives each slab a **closure**: its parameters plus the throughput and transmittance above it. Closures are lit independently and summed.

Coverage and transmittance are aggregated **statistically**, so a slab under many partial layers yields one closure. Trees **collapse by parameter blending** to a per-platform byte budget. Storage is adaptive per pixel: 12 B (Simple) up to 100 B (Special). Tiles are classified by complexity, so simple pixels cost what they did before, and multi-slab cost grows linearly with closure count (PS5 numbers below). Shipped in *Electric Dreams* (GDC 2023).

## Techniques

### Slab interface: reflectivity (F0, F90; F82 mentioned)
- **F0** is the normal-incidence reflectance, chosen over IOR because it is normalised. Metals and dielectrics are both just F0, so the **metalness parameter is gone**. The metal/dielectric halo goes with it.
- **F90** is opt-in, for complex-IOR conductors and artistic control. It changes **only the chromaticity at grazing angles, not the intensity**, and does not reduce energy there. The authors call it "the most unphysical" parameter and "might revisit this later in favor [of] Adobe's F82" (Kutz et al. 2021, *Novel aspects of the Adobe Standard Material*). **The talk does not use F82.** It is listed as a possible future change.
- **Specular LUT** (opt-in, "Special" tier): a tint parameterised by view and light angle, given as ramps or a texture. It acts as a global tint on the Fresnel and is used for pearlescence, opalescence and car paints whose colour depends on view and light together.
- **Thin film:** the only mention is a helper node, "Substrate Thin-Film", in the editor tooling slide. The talk does not describe it.

### Slab interface: roughness, anisotropy, haze
- The NDF is **GGX**. Primary specular roughness is **coupled with diffuse roughness** by default.
- **Anisotropy** is opt-in, in [−1, 1] along the major/minor axes, with Kulla and Conty's (2017) parameterisation. An isotropic surface stores only a normal. An anisotropic one stores a full tangent basis as **two octahedral encodings packed into 32 bits**. Slabs that share a basis store it once.
- **Dual specular / haze** (opt-in): a **second GGX lobe** with its own roughness, mixed with the primary by a free weight. It gives manufactured surfaces' long specular tail: a sharp reflection inside a hazy veil. A helper node (*Haziness-to-Secondary-Roughness*) maps a perceptual "haziness" to the second roughness and weight, after Barla et al. 2017 (*A Composite BRDF Model for Hazy Gloss*). A side effect is that specular and diffuse roughness can then be set separately.

### Slab interface: fuzz (cloth)
Opt-in. A sheen lobe from **Zeltner, Burley and Chiang 2022** (*Practical Multiple-Scattering Sheen Using LTCs*). It is "always on top of the specular lobes" and has its own roughness, colour and amount, which works as a coverage. Its **directional albedo** sets how much energy passes through to the lobes beneath. The fuzz lobe scatters "horizontally", unlike the specular lobes.

### Slab interface: glints
Opt-in. Uses **Chermain et al., i3D 2021** (*Real-Time Geometric Glint Anti-Aliasing with Normal Map Filtering*). It is controlled by a **glint density** over the surface UVs and uses precomputed LUTs that describe the glints at each LOD. As the pixel footprint covers more facets, the result converges to a single GGX lobe. Used for car paint, snow and glitter.

### Slab interface: rough refraction
Opt-in. The blur here comes from a rough interface, not from scattering in the medium. The IOR is derived from the interface reflectivity (F0) or set by the user. In the raster path, a **LUT indexed by roughness and thickness** gives a "light spread", and a post-process pass blurs by that amount. RT/PT trace it. For layers, the bottom slab is written to a separate buffer and blurred by a Gaussian approximating the top layer's refracted-lobe PSF (hard-coded air-to-water refraction), then recomposed.

### Slab interface: energy
- **Energy conservation** (microfacet multiple scattering) follows **Turquin 2019**. The loss is most visible on rough conductors.
- **Energy preservation into the medium**: whatever the interface neither reflects nor absorbs must enter the medium. They compute this from a **precomputed directional-albedo table**, also from Turquin, so the diffuse/medium term is weighted by `1 − E_spec(μ)`. *(The talk shows this as before/after sphere rows; the exact weighting formula is not on the slides. The form given is the usual Turquin/Kulla–Conty one: an inference.)*

### Slab medium: one parameterisation, four regimes
The medium is parameterised by **mean free path (MFP)**, **albedo** (after multiple scattering; MFP and albedo are the dual of the scattering and absorption coefficients), **phase anisotropy** and **thickness**. In the authors' words, albedo sets how "milky" the medium is and MFP sets how far you can see into it. The renderer chooses an implementation by comparing **MFP with the pixel footprint**, both in world units ("units are important"):

| Regime | When | Raster implementation | RT/PT |
| --- | --- | --- | --- |
| Opaque diffuse | MFP small vs footprint | **Chan 2018** retro-reflective diffuse (CoD:WWII), roughness coupled to specular, so rough surfaces back-scatter at grazing angles | – |
| Optically thick | Footprint smaller than MFP | Screen-space diffusion after **Xie et al. 2020**; **wrap lighting** fallback on low-end/legacy | Random walk |
| Optically thin | See-through but scattering, only as a layer over another slab | **4D LUT** (single-scattering albedo, MFP rescaled to a 1 m slab, N·L, N·V) for back-scatter; **Beer–Lambert** for transmission | – |
| Translucent | DiffuseAlbedo = 0, no scattering | Beer–Lambert, **dual-source blending** for colour transmission; refraction from material IOR or a user offset | – |

Details:
- SSS applies only to the **bottom-most visible slab**.
- Optically-thin LUT: DiffuseAlbedo is "post multiple scattering assuming infinitely thick slab"; single-scattering albedo is recovered from it (Kulla & Conty 2017). It gives energy only, not the spatial spreading that looks hazy (future work). N·V matters for directional features (bonus slide). An analytic fit should replace the 4D LUT, costly to sample per RGB channel.
- **Coverage is decoupled from transmittance.** UE's old "opacity" is split into two explicit quantities.

### Thickness
- **Bottom slab of a thick object:** thickness comes from the geometry. Raster **hard-codes 0.1 cm**; the notes say a constant, an SDF or a shadow map could estimate it. RT and PT use the ray distance.
- **Thin geometry** (foliage, cloth): thickness is a **Surface Thickness** input on the root node.
- **Upper slabs:** thickness comes from the **Vertical Layer** node's *Top Thickness* input. These slabs use the translucent (Beer–Lambert) medium model.

### Operators
- **Coverage** is the probability that a slab is present in the pixel. **Transmittance** is `1 − attenuation` through the slab. **Throughput** combines the two.
- **Horizontal mix(A, B, w):** evaluates both slabs and blends their results. The coverages are `1−w` and `w`.
- **Vertical layer(Top, Bottom, thickness):** the top slab's transmittance (from MFP and thickness) tints and attenuates the bottom. Layers chain, for example aniso fibre, then a red dielectric coat, then dust.
- **Coverage weight(A, w):** scales A's presence. The key teaching contrast: **thinning a coat** changes its transmittance and throughput, but its specular reflection stays visible. **Lowering coverage** keeps its transmittance, and at 0 its specular is gone too.

### The tree, closures and the tree walk
Each slab becomes a closure. Closures can be lit in any order or in parallel, and their results are summed. Per closure, the tree walk computes:
- **ToViewThroughput:** horizontal mix weight × the throughput of the layers above (coverage, specular transmittance, medium transmittance) × coverage weight.
- **TopTransmittance:** transmittance at normal incidence through all the layers above, `exp(−σ·T)`. Each light then remaps it to its own direction: `TopTransmittance_L = exp(−σ·T / N·L) = pow(TopTransmittance, 1/N·L)`.
- **Rough-refraction data** (roughness and thickness).
- **Energy-preserving transfer** between layers.
- **Roughness tracking:** a rough top layer makes the layers below look rougher.

The walk runs in three passes:
1. Each slab gets its own coverage and transmittance. Opaque slabs have C = 1, T = 0. A coat's T comes from its MFP along the normal.
2. Operators are processed **deepest first**, each gathering a representative C and T from its children. The root's C and T are the material's total, used for alpha-blending in translucent mode. The isolated top layer's C and T are also kept.
3. Each slab walks **up** to the root and accumulates ToViewThroughput and TopTransmittance at each node. Arriving from the bottom side of a vertical node multiplies in that node's top coverage and transmittance.

Implementation notes:
- Materials are compiled for the **worst-case topology** with the tree walk **unrolled**. Shader compilers misbehaved, even crashed, on dynamic tree loops.
- Slabs that share a tangent basis store it once.
- Enabled features are tracked per slab to compute the worst-case bytes per pixel.

### Statistical aggregation (avoiding closure explosion)
Example: four BSDFs in three layers with partial coverages. Light can reach slab 3 by six paths ({0,2,3}, {0,air,3}, {air,2,3}, {air,air,3}, {1,2,3}, {1,air,3}), which would mean 6 closures. Instead, everything above slab 3 is merged into **one virtual slab** described by {transmittance, coverage, roughness, refraction lobe}. This assumes **no correlation between the coverages of different slabs**. The bonus slides give the update rules:
- **Coverage weight:** `C = w·Cl`, `T = Tl`.
- **Horizontal mix:** `C = (1−w)·Cl + w·Cr`, `T = ((1−w)·Cl·Tl + w·Cr·Tr) / max(ε, C)`. This is a coverage-weighted average, rescaled by coverage so it gives the medium's own transmittance. The slide prints `Cb` where it means `Cr`.
- **Vertical layer** (built from a probability tree): `C = Ct + Cb·(1−Ct)`, `T = Tt·Ct·(1−Cb) + Tb·Cb·(1−Ct) + Tt·Tb·Ct·Cb`. As printed, this T is not divided by C, unlike the horizontal rule. *(Inference: it is probably renormalised in the same way; the slide does not say.)*

### Scalability: collapsing the tree
The tree is simplified progressively, starting from the **deepest subtrees**, by **parameter blending** with empirical rules. A horizontal mix becomes `lerp(diffuse)`, `lerp(F0)`, `lerp(F90)` and `normalize(lerp(N))`. A vertical layer is also parameter-blended (its rules are not given). If that is not enough, features are switched off. Example: a coat over a horizontal mix is **3 closures / 72 B**, then 2 closures / 48 B after the horizontal blend, then **1 closure / 12 B** after the vertical blend. Separately, roughness tracking and rough refraction can be toggled per platform, and mobile forward rendering can be limited to one closure. The same machinery serves ray tracing:
- **Lumen** always fully simplifies to one closure, which fits the **64-byte payload**.
- The **path tracer** stochastically picks one closure per hit in proportion to its **directional albedo** and reweights its pdf. This trades extra variance for speed.

### Runtime representation (adaptive GBuffer, "material buffer")
- **Life of a material:** compile-time static culling of slabs whose weight is always 0; base-pass dynamic culling of weight-0 closures (a horizontal mix costs two closures only in its transition band); lighting passes read closures back.
- **Per-pixel layout:** material header (encoding type, closure and basis counts, AO), per-closure header + feature-sized data, shared tangent bases, and optional **TopLayer** (normal/roughness for SSR, SSAO, DFAO) and **SSS** data so post-processes need not parse closures.
- **Examples:** **Simple** 12 B = header 2 + closure 6 + top layer 4. **Single** (haze) 20 B = 2 + 2 + 12 + 4. **Complex** (the *Electric Dreams* opal: two ray-marched height-field slabs under a clear coat) 76 B = 4 + 2 bases × 4 + 64 B for 3 closures. **Special** (glints / Specular LUT car paint) 100 B = 4 + 4 + 92 B for 4 closures.
- **Feature costs (1080p table):**

| Material | Bytes | Slices |
| --- | --- | --- |
| Simple (legacy Disney diffuse/specular/roughness) | 12 | 2 + TopLayer |
| Single, legacy shading models | 16 | 3 |
| Single, + second roughness + F90 | 20 | 4 |
| Single, + cloth | 24 | 5 |
| Complex, + anisotropic specular | 28 | 6 |
| Complex, + one coating slab | 40 | 9 |
| Special, + Specular LUT | 44 | 10 |
| Special, + glints | 60 | 14 |

- **Quantisation, dithered to hide banding:**
  - F0: RGB in 20 bits (7/7/6).
  - DiffuseAlbedo: sRGB in 20 bits (7/7/6).
  - FuzzAmount: 6 bits.
  - The closures are written as a stream of UINTs.
- **Storage:** a 2D **UINT texture array**. Layers 0–2 are bound as render targets, because ROP caching is faster on some hardware, and layers 3+ as a single **UAV**. Low-end platforms pack legacy materials into ≤3 UINTs to avoid UAV writes. The array **grows** to fit the most demanding visible material (up to a project maximum) and **never shrinks**, to avoid reallocation hitches.
- **Lighting:** a loop over closures, with dynamic branches per feature (haze, fuzz, SSS type). Tiles are **classified by complexity** (Simple / Single / Complex) and each class gets its own lighting permutation, to limit register pressure (VGPRs: 40 / 56 / 128). Complex tiles are dispatched first to avoid a long tail.

### Cost (PS5, 1080p, full-screen material; ms material / lighting)

| Case | Legacy | Substrate |
| --- | --- | --- |
| Simple: metal | 0.08 / 0.20 | 0.10 / 0.20 |
| Single: cloth | 0.09 / 0.21 | 0.12 / 0.25 (cloth model differs) |
| Single: SSS | 0.09 / 0.22 | 0.15 / 0.24 (extra SSS data) |
| Complex: 2 layers | – | 0.23 / 0.58 |
| Complex: 3 layers | – | 0.31 / 0.79 |

- Tile classification costs **0.03 ms (0.18 ms async)**. The complex column carries "+0.02/+0.06" and "+0.02/+0.04", unexplained on the slide.
- Cost grows **linearly with closure count**.
- **Memory at 1080p:** the legacy GBuffer is 4 × RGBA8 = **32 MB**. Substrate allocates **58 MB**: a 50 MB material buffer (4 UINTs for a Single closure + 2 SSS = 6 slices) plus an 8 MB TopLayer texture. The slide labels this "Legacy + 24 MB". Not all of it is written: bandwidth follows per-pixel complexity.

### Authoring lessons and tooling
- Simple wrapper nodes (*Coated Layer*, *Standard Surface*, *UE4 Default Shading*) and helpers (*Haziness-to-Secondary-Roughness*, *IOR-to-F0*, *Metalness-to-DiffuseColorF0*, *Transmittance-to-MeanFreePath*, *Thin-Film*, *View-Dependent-Coverage*).
- Debug: per-node topology/complexity badges; a simplification preview with a bytes-per-pixel override; compile details ("48 / budget 80 bytes, COMPLEX, 2 BSDFs"); view modes for **tile complexity**, **per-pixel slab/closure count** and memory; a per-pixel inspector drawing the tree with each node's C/T.
- Lessons: units matter; keep coverage and thickness separate; "be aware of the complexity and cost". The slab parameterisation has a **steep learning curve**; they plan to wrap it in the old shading models.

### Pitfalls and limitations (as stated)
- A **depth prepass + early depth test** is mandatory, because materials write through UAVs.
- A **separate decal pass (DBuffer)** is mandatory because the GBuffer is no longer blendable.
- Shaders are bigger and slower to compile (unrolled trees, many packing paths).
- The extra TopLayer and SSS buffers cost memory and time.
- No multiple refraction/reflection bounces between layers: relative IOR between layers is future work.
- The optically-thin layer lacks spatial spreading.
- Correlated coverages are not modelled.

Future work: better energy transfer between layers, spectral rendering (metamerism, fluorescence, dispersion), and optically-thin volumetric materials with internal structure such as bones.

## For Render Lab

Render Lab is forward-shaded, so the GBuffer half does not apply: every slab is evaluated in the surface shader. The slab model, operators and tree maths carry over and teach well.

1. **"Layered material" sample.** A new pedestal (knot or shader ball) with an `onBeforeCompile` patch of `MeshPhysicalMaterial`: a bottom metal slab (F0 + F90) under up to three vertical layers (**water film, dust, moss**), each with coverage (mask × slider), thickness and MFP/albedo. Per pixel: `T_top = exp(−σ·t)`, remapped per light with `pow(T_top, 1/N·L)` and to the eye with `1/N·V`; the bottom scaled by the coat's `1 − E_spec(N·V)` (three's DFG term); the coat's own GGX lobe added; bottom roughness widened by the coat's (roughness tracking). Thickness and coverage sliders side by side show the talk's key contrast; a "collapse to 1 slab" toggle shows the parameter-blend fallback. Partial overlaps use the statistical C/T rules. Fits: new **D7 "layered materials"**. **Direct** (forward, 2–4 GGX evaluations per light).

2. **Wet plaza as a vertical water layer.** Replace the ad-hoc roughness/albedo/normal mix in `src/world.ts`: puddle mask → **coverage**, wetness × height field → **thickness**, a water GGX lobe (F0 ≈ 0.02) gives the mirror, Beer–Lambert transmittance tints the stone, and stone roughness is tracked toward smooth as the film thickens. The SSR mask becomes `coverage × F(water)`, and A4's rain ripples perturb only the top slab's normal. Porous-stone darkening is not in Substrate; keep a separate albedo term (Lagarde; inference). Fits **A4 / D**, feeds E's weather state machine. **Direct.**

3. **F0/F90 or F82-tint metals on the PBR chart.** A conductor row (gold, copper, aluminium, chrome) whose grazing colour departs from Schlick, with a "Fresnel: Schlick / F82" toggle. three's `specularF90` is scalar and metal F0 is `color`, so patch the Fresnel in the direct and DFG/environment terms. F82 is the successor the talk names, not what it ships (formula from Hoffman/Kutz). Add a metal-to-dielectric gradient sphere with a "metalness / F0 blend" toggle to show the halo. Fits material samples / D. **Adapted.**

4. **Material-complexity debug view.** "Show: material complexity" colours pixels by slab/closure count after dynamic culling (blue 1, green 2, red 3+), with an 8×8 tile-max reduction mimicking UE's tile classification. Fits: new, beside "Show LOD colours" and SSR hits. **Direct** (debug `#define` in the patched materials + one reduction pass).

5. **Hazy gloss (dual specular).** A chart sphere with a second GGX lobe and a "haziness" slider (Barla mapping); environment term takes a second PMREM sample at the second roughness. Fits PBR chart / knot. **Adapted** (patch three's indirect specular chunk).

6. **Chan retro-reflective diffuse.** "Diffuse: Lambert / Chan" toggle on the dielectric row; pairs with the Callisto doc's retroreflection terms. Fits PBR chart. **Adapted.**

7. **Dust as an optically-thin layer.** Upward-facing dust/pollen: vertical layer with Beer–Lambert transmission and back-scatter from a small baked LUT (or analytic single-scattering fit); thickness = N·up × accumulation. Same path as snow mode. Fits D / E snow. **Adapted** (offline-baked `Data3DTexture`).

8. **Decals as coverage-weighted slabs.** Substrate needed a DBuffer because its GBuffer is not blendable; in a forward renderer D4's decals can be slabs mixed/layered in the receiving shader (projector matrices + atlas, clustered-forward style), so a wet-patch decal adds a water layer instead of repainting albedo. Fits **D4**. **Adapted** (decal count bounded by uniforms/texture).

9. **Specular LUT pearlescence.** A 2D (N·V, N·L) tint texture on the knot's base for a two-tone pearl paint. **Direct.**

10. **Glints** (Chermain 2021) for car-paint flakes and snow. **Adapted**: needs the paper's LUTs and footprint filtering; sizeable. A stochastic flake normal map is the cheap fallback.

Already in three (mention in ⓘ text only): microfacet multiple scattering (Fdez-Agüera 2019, in the talk's bibliography), sheen with energy compensation, roughness-blurred transmission (akin to Substrate's raster LUT + blur), iridescence (Substrate only lists a Thin-Film helper).

## Not applicable

- **Adaptive GBuffer / material buffer** (UINT texture array, RT + UAV overflow, grow-never-shrink), **closure quantisation**, **tile-classified lighting permutations**: Render Lab is forward and WebGL 2 has no fragment UAV writes. Only the debug visualisation (item 4) carries over.
- **Lumen 64-byte payload simplification and path-tracer stochastic closure selection**: no hardware ray tracing.
- **Screen-space diffusion / random-walk SSS**: see `realtime-sss-restir-diffusion-zhang-deon.md`; wrap lighting is the fitting fallback.
- **DBuffer and mandatory depth prepass**: consequences of the non-blendable GBuffer.
- **Unrolled worst-case tree compilation**: only matters with an authoring graph; hand-written shaders here.
- **Future work** (spectral, inter-layer multi-bounce, volumetric interiors).
