# A Journey Through Implementing Multiscattering BRDFs & Area Lights

**Source:** Stephen McAuley, *A Journey Through Implementing Multiscattering BRDFs & Area Lights*, SIGGRAPH 2019, Advances in Real-Time Rendering in Games course. The year comes from the slide footer ("© 2019 SIGGRAPH", SIGGRAPH 2019, Los Angeles, 28 July – 1 August). The PDF is the 161-slide deck without speaker notes. The only URLs it gives are for references: https://github.com/selfshadow/ltc_code, Hill's LTC Fresnel note (https://blog.selfshadow.com/publications/s2016-advances/s2016_ltc_fresnel.pdf) and Turquin's report (http://blog.selfshadow.com/publications/turquin/ms_comp_final.pdf). The talk is a production account of adding energy-compensated (multiscattering) GGX specular, a multiscattering diffuse BRDF and LTC area lights to an engine with several material types (skin, hair, car paint, cloth, translucent, default). For each step it says where the published methods fell short and what was done instead.

## Summary

The talk is organised as a to-do list that keeps growing. **Step 1: multiscattering specular for analytic lights.** This is Kulla & Conty 2017: an extra lobe `f_ms` built from the directional albedo `E(μ)` of single-scattering GGX, its cosine-weighted average `E_avg`, and the average Schlick Fresnel `F_avg`. `1 − E(μ)` is a 2D LUT over (μ, smoothness). `E_avg` is a cubic fit in smoothness, and `F_avg` is analytic. Turning it on brightens rough metals noticeably and changes dielectrics only a little. **Step 2: multiscattering diffuse.** This is the Call of Duty: WWII diffuse BRDF [Chan18]. It responds to roughness and differs from Lambert mostly at grazing angles on smooth surfaces.

The engine's surface-type and light-type tables then show the gaps: no multiscattering on indirect specular, hair, indirect diffuse, skin or wrapped diffuse. **Indirect specular** goes through three versions:
- a first-order Taylor expansion in F0 that folds Kulla-Conty into the split-sum environment BRDF LUT;
- Fdez-Agüera 2019, which needs no extra LUT. Its first JCGT version had a factor-of-π error in `F_avg`;
- Turquin 2019's scale `1 + F0(1 − E)/E` on the single-scattering lobe.

All of these are compared against the full Kulla-Conty lobe.

**Area lights** use Heitz et al. 2016 LTCs: an inverse-matrix LUT plus a magnitude/Fresnel LUT (Hill 2016). The talk shows point, quad and disk lights. The rest of the talk carries LTCs to the other BRDFs:
- fitted LTCs for the multiscattering diffuse and for Ashikhmin cloth;
- Disney sheen approximated with the MS-diffuse magnitude LUT;
- multiscattering specular under LTCs through Fdez-Agüera / Turquin style per-pixel scales that need only `E(μ_o)`. This value is already in the LTC magnitude LUT;
- wrapped diffuse done by rotating the normal toward the light, plus a `1/(1+w)` energy normalisation;
- LTCs applied to **SH indirect diffuse**: rotate the cosine lobe by the LTC inverse matrix.

What remains open is hair, and skin under area lights and multiscattering diffuse. An epilogue covers performance controls for area lights: a radius window, a cone falloff, and falling back to a spot light with a "projector" apex behind the quad. The four takeaways: source code is invaluable; separate insight from implementation; build on successful existing work; never underestimate implementation time.

## Techniques

### Kulla-Conty multiscattering specular (analytic lights)

- **Energy:** `E(μ_o) = ∫₀^{2π} ∫₀^1 f(μ_o, μ_i, φ) μ_i dμ_i dφ`. Find `f_ms` such that `∫∫ (f + f_ms) μ_i dμ_i dφ = 1`.
- **Lobe (white microfacets):** `f_ms(μ_o, μ_i) = (1 − E(μ_o))(1 − E(μ_i)) / (π (1 − E_avg))`, with `E_avg = 2 ∫₀^1 E(μ) μ dμ`.
- **Coloured Fresnel:** energy is lost at each bounce, so `f_ms` is scaled by `F_avg² E_avg / (1 − F_avg (1 − E_avg))`, with `F_avg = 2 ∫₀^1 F(μ) μ dμ`.
- **Data needed, per roughness:** `1 − E(μ)`, `E_avg` and `F_avg`, computed in C++ (Visual Studio) and fitted in Mathematica:
  - **`1 − E(μ)` LUT:** a 2D table over μ (x) × smoothness (y), from `IsotropicReflectedEnergy(mu, GGXAlphaFromSmoothness(s))` written to CSV and then converted to a texture. The talk does not give the resolution or texel format (`NumSmoothnessSamples`, `NumDirectionSamples`). The `E_avg` spreadsheet has 32 rows, so the smoothness axis probably has 32 samples (inference).
  - **`E_avg`:** 16,384 quasi-random hemisphere samples per alpha: `2/N Σ E(h.z) h.z`. Tabulated values run from 0.4998 at smoothness 0 to 0.99999 at smoothness 1. The fitted cubic in smoothness s is `E_avg = min(0.999, 0.409255 + s(1.04997 + s(−0.0761947 − 0.383026 s)))`.
  - **`F_avg` for Schlick:** `F0 + (1 − F0)/21`.
- **Shading cost:** two LUT taps (`E(μ_o)`, `E(μ_i)`) and some ALU per light. The talk quotes no timings.
- **Results** (sphere rows, roughness increasing to the left): dielectrics barely change. Metals get visibly brighter and more saturated at high roughness.

### Multiscattering diffuse [Chan18]

- **Goals:** account for multiscattering, respond to roughness, depend on the normal distribution, and keep diffuse + specular energy-conserving.
- **Code, verbatim apart from the `pow5` helper:**
  ```
  g  = saturate(0.18455 * log(2 / pow(1 - smoothness, 4) - 1));   // Burley α² = (1-s)^4 → CoD gloss, α² = 2/(1+2^(18g))
  f0 = LdotH + pow5(1 - LdotH);
  f1 = (1 - 0.75 pow5(1 - NdotL)) * (1 - 0.75 pow5(1 - NdotV));
  t  = saturate(2.2 g - 0.5);
  fd = f0 + (f1 - f0) t;
  fb = ((34.5 g - 59) g + 24.5) * LdotH * exp2(-max(73.2 g - 21.2, 8.9) * sqrt(NdotH));
  return fd + fb;
  ```
  The talk does not show how this is combined with albedo/π (presumably `albedo/π · (fd + fb)`; inference).
- **Visual difference:** Lambert vs. multiscattering diffuse, with an ×8 difference image. The change is largest as a rim/terminator band on the smoother spheres.

### Indirect specular: split-sum + multiscattering, three variants

**Starting point:** split sum [Karis13], `f_EnvBRDF(ω_o) = ∫ FDG/(4 cosθ_i cosθ_o) dΩ`. With Schlick this splits into a term multiplied by F0 and a constant term, which go into the two channels of the 2D env BRDF LUT.

1. **Kulla-Conty folded into the env LUT.**
   - Integrate `f_ms` over the hemisphere (see the slide) and substitute `F_avg = 1/21 + 20/21 F0`.
   - Taylor-expand the Fresnel factor to first order: `(1/21 + 20/21 F0)² E_avg / (1 − (1/21 + 20/21 F0)(1 − E_avg)) ≈ E_avg / (21(20 + E_avg)) + 20 E_avg / (21 (20 + E_avg)²) · F0 + O(F0²)`.
   - The result is linear in F0, so it is baked into the existing two-channel LUT ("Environment Map BRDF" → "Multiscattering Environment Map BRDF", same size). Runtime cost: zero.
   - The before/after sphere renders differ little. This is why IBL compensation looked weak (inference from the images).
2. **Fdez-Agüera 2019 (JCGT 8(1)).**
   - Two observations: the single-scattering energy `E(μ_o)` is just **red + green** of the env BRDF LUT, and `E_avg ≈ E(μ)`.
   - Since multiply-scattered light is diffuse:
     ```
     FssEss = envBRDF.x + F0 * envBRDF.y;   Ess = envBRDF.x + envBRDF.y;   Ems = 1 - Ess;
     Favg   = F0 + (1/21)(1 - F0);           Fms = FssEss * Favg / (1 - Favg * (1 - Ess));
     Lss = FssEss * radiance;                Lms = Fms * Ems * irradiance;   return Lss + Lms;
     ```
   - The next slide changes `irradiance` to **`radiance`** (highlighted red) and gives no reason. Possible reason (inference): it keeps the term in the prefiltered-cubemap specular path, because that engine's indirect diffuse is SH and separate.
3. **The same thing as a scale on f_ss, usable for direct lights too ("Approximation to Fdez-Agüera").** `f_ms = F_avg (1 − E(μ)) / (1 − F_avg (1 − E(μ))) · f_ss`.
4. **Turquin 2019.** `f_ms = F0 (1 − E(μ_o)) / E(μ_o) · f_ss`, so `f_total = f_ss (1 + F0 (1/E − 1))`.

**Validation:** side by side on gold and white metal rows: single scattering, Fdez-Agüera, the approximation, Turquin, and the full Kulla-Conty lobe as reference. On the white metal row the approximation and Turquin are visually indistinguishable from Kulla-Conty. The talk shows no error numbers.

**Pitfall:** the first JCGT version of Fdez-Agüera had `F_avg = 2π ∫ … = F0 + π/21 (1 − F0)`. A 1 February 2019 update fixed "factor-of-π errors". The correct value is `1/21`. This gets its own "train wreck" slide.

### LTC area lights [Heitz16b, Hill16]

- **Why LTCs:** fast to implement, full source and demos (ltc_code), flexible in performance and light types, performant and robust.
- **Principle:** a clamped cosine can be integrated analytically over a polygon. A linear transform of it approximates a BRDF lobe, so integrating a polygon against the LTC equals integrating the inverse-transformed polygon against the cosine.
- **Magnitude:** LTCs integrate to 1, so the BRDF magnitude `∫ F ρ cosθ_i dω_i` is stored in a LUT. Using Schlick: `F0 ∫ ρ cosθ_i dω_i + (1 − F0) ∫ (1 − h·v)⁵ ρ cosθ_i dω_i` gives two channels (red, green).
- **Implementation:**
  - Offline: an inverse-matrix LUT and a magnitude/Fresnel LUT.
  - Shader: area-light coordinates → apply the inverse transform → integrate the polygon against the clamped cosine → scale by magnitude and Fresnel.
  - LUT sizes and formats are not stated. The ltc_code reference uses 64×64, and three.js ships 64×64 RGBA float/half (inference: they reused it).
- **Light shapes shown:** point vs. **quad** vs. **disk** on a green dielectric row. Highlights become broader and the shape of the light is visible on smooth spheres.
  - Sphere, tube and textured lights and horizon clipping are **not covered**.
  - Goals were "softer light falloffs" for cinematics, "broader, more visible highlights", and letting artists author smoother materials.
- **After:** the light-type table gains an "Area" row: analytic diffuse and specular with a pre-integrated BRDF.

### LTCs for the other BRDFs

- **Multiscattering diffuse:** fit a dedicated LTC: an inverse-matrix LUT plus a magnitude/Fresnel LUT, shown as nearly flat red textures. Lambert vs. MS diffuse under a quad light is shown.
- **Ashikhmin cloth [Ashikhmin00]:** a fitted LTC pair. Point vs. area renders are shown.
- **Disney sheen** `f_sheen(θ) = (1 − cosθ)⁵`: approximated as Lambert diffuse (LTC) × `LTC_MagFresnel,MSDiffuse(θ, 0.5)`, the MS-diffuse magnitude/Fresnel LUT read at roughness 0.5. No new fit is needed. Which channel is used is not stated (inference: the Fresnel-weighted one).
- **Multiscattering specular under LTCs:**
  - The LTC magnitude/Fresnel split needs the lobe to be linear in F0, and Kulla-Conty is not.
  - Use the per-pixel scale from Fdez-Agüera or Turquin instead. It needs only `E(μ_o)`, and that is **the red channel of the LTC magnitude/Fresnel LUT**.
  - Single scattering vs. approximation vs. Turquin is shown on a copper row under an area light. The talk does not say which one shipped.
- **Wrapped diffuse** `(1/π)(cosθ + w)/(1 + w)`:
  - For LTCs, **rotate the normal toward the light** instead. Axis `n × l`; `sinφ = lerp(w, 0, (cosθ + w)/(1 + w))`:
    ```
    float wrappedCosTheta = saturate((dot(N, L) + w) / (1 + w));
    float sinPhi = lerp(w, 0, wrappedCosTheta);  float cosPhi = sqrt(1 - sinPhi*sinPhi);
    return normalize(cosPhi * N + sinPhi * cross(cross(N, L), N));
    ```
  - Wrapping adds energy. The lit cap covers `2π(1 + w)` against a hemisphere of `2π`, so normalise by `1/(1 + w)`. The slide writes this as A/H, which is actually H/A.
  - Shown for MS diffuse and for area lights at w = 0, 0.5 and 1. For an area light, the talk does not say which L is used (inference: the light centre).
- **Skin:**
  - Pre-integrated scattering [Penner11] is a 2D LUT over (cosθ, curvature). With MS diffuse it would need a **4D LUT** (adding view angle and roughness).
  - The talk then shows separable screen-space SSS [Jimenez12] (inference: that is the way forward).
  - Skin diffuse area lighting is still listed as open.
- **SH indirect diffuse with LTCs:**
  - "Treat SH bands as an area light", rotate the **cosine lobe** by the LTC inverse matrix (the slide is corrected from "rotate SH bands"), evaluate the SH3 cosine lobe, dot it with the lighting SH, and scale by the BRDF magnitude:
    ```
    uv = LTCTextureCoordinates(NdotV, smoothness);  Minv = LTCInverseMatrix(tex1(uv));  mag = tex2(uv).r;
    T1 = normalize(V - N*dot(V,N));  T2 = normalize(cross(N,T1));  R = float3x3(T1,T2,N);
    lobeN = mul(float3(0,0,1), mul(Minv, R));
    return SH3DotClamped(shR, shG, shB, SH3EvalCosineLobe(lobeN)) * mag;
    ```
  - **Validation:** Lambert vs. MS-BRDF indirect vs. "Ground truth*" vs. "scaling by BRDF magnitude only". All MS variants are close to the reference, and magnitude-only scaling is already close.

### Status at the end

- **Solved:** MS diffuse (direct, indirect, wrapped); MS specular (direct, indirect); area lights with MS diffuse and specular, cloth and wrapped lighting.
- **Remaining:** hair (area lighting, MS diffuse/specular; the Marschner "+ ???" entry in the table); skin (diffuse area lighting, MS diffuse).
- **Final material table:** "GGX + Multiscattering Lobe" on skin, translucent and default; two GGX + MS lobes for car paint; MS diffuse everywhere except skin and translucent.

### Epilogue: area-light performance controls

- **Radius window** [Karis13]: `saturate(1 − d⁴/r⁴)²`.
- **Cone falloff:** `saturate((cos ½α − cos ½φ) / (cos ½θ − cos ½φ))`, with θ the inner angle, φ the outer angle, and α the angle of the shaded point (inference: full angle to the axis).
- **No `1/r²` for area lights:** the hemisphere integral already accounts for it.
- **Fallback to point/spot:**
  - A quad light falls back to a spot light. Move the projector apex *behind* the light by `p = (½ d) / tan(½ φ)`, with d the light's diagonal. Use that apex for the cone falloff of both spot and quad.
  - The cone fits a square light well and non-square lights worse.
  - Comparisons at 100°/90°, 120°/110° and 140°/130° (outer/inner) look close.

## For Render Lab

**What three r186 already does** (checked in `node_modules/three/src/renderers/shaders/ShaderChunk/`):
- **IBL:** `computeMultiscattering` is Fdez-Agüera, the irradiance variant: `Fms = FssEss·Favg/(1 − Ems·Favg)`, with `F_avg = F0 + 0.047619(1 − F0)`, so the π bug is fixed. `RE_IndirectSpecular_Physical` adds `multiScattering × irradiance/π`, separately for the dielectric and metallic F0 and mixed by metalness. Indirect diffuse is scaled by `1 − Ess − Ems`.
- **The LUT:** `dfgLUT` is **16×16 RG half-float**, indexed by (roughness, N·V).
- **Direct lights:** sun, directional, point and spot **already get Turquin compensation**. `lights_fragment_begin` computes `multiScatteringCompensation = 1 + F0_blended (1/Ess − 1)`, and `RE_Direct_Physical` multiplies the GGX lobe by it. This is only defined when `NUM_SUN/DIR/POINT/SPOT_LIGHTS > 0`.
- **Not covered:**
  - **`RE_Direct_RectArea_Physical` has no compensation**, and it has no sheen.
  - The clearcoat lobe has no compensation.
  - Diffuse is plain Lambert: direct diffuse is `(1 − F_Schlick(VH))` rather than `1 − E`, and rect-area diffuse has no Fresnel term at all.
  - There is no multiscattering diffuse.
- **LTC:** `RectAreaLight` uses Heitz LTC + Hill Fresnel. The LUTs are 64×64 RGBA (`RectAreaLightTexturesLib`, needs `RectAreaLightUniformsLib.init()`), with the clipped-sphere form factor for horizon clipping. There are no shadows and no disk, sphere or tube shapes.
- **Already matching the epilogue:** three's `getDistanceAttenuation` already uses Karis's window.

The PBR chart in `src/world.ts` is gold metal + red dielectric across six roughness values (0.05–0.95). That is the same layout as McAuley's slides, so it is the natural test bed.

1. **"Multiscattering specular: on / off" toggle + white furnace view.**
   - **Off:** an `onBeforeCompile` patch on the chart materials (with a `customProgramCacheKey`) that sets `multiScatteringCompensation = vec3(1.0)` and zeroes `multiScatter` in `computeMultiscattering`.
   - **"Show: white furnace":** swap `scene.environment` for a PMREM of a constant-white environment, hide the sky and add a third row of **white metal** (F0 = 1) spheres. With compensation on, the spheres should disappear into the background. Off, the rough ones darken. The chart's `E_avg` fit suggests the roughest can lose up to about half its energy.
   - **Feasibility: direct.**
   - **Fits:** new. It could sit next to the existing "PBR" feature in `features.ts`, and the ⓘ can cite Kulla-Conty, Fdez-Agüera and Turquin.
2. **"Show: energy loss" debug view.** Output `1 − (dfg.x + dfg.y)` as a heat map on the chart. This shows that the loss is at high roughness and grazing angles. **Feasibility: direct** (shader patch). **Fits:** new, with item 1.
3. **Area-light demo (lit shop window / neon tube).**
   - **Shop window:** a `RectAreaLight` (about 2×1.2 m) behind a glass pane on a plaza façade, plus a second one placed along the existing neon torus, or a new straight neon bar.
   - **Tube:** approximate it with a long thin rect, 1–2 cm × 1 m (adapted: no true tube LTC in three).
   - **What it shows:** wet cobbles and the PBR chart show elongated, rough-dependent highlights. Point vs. quad vs. disk is the slides' comparison; disk would need a custom shader (adapted, from Heitz & Hill's later disk LTCs).
   - **Feasibility: direct** for rect. RectArea lights cast no shadows; fake it with a spot-light shadow from the apex in item 5.
   - **Fits:** NATURE.md batch E "Area lights".
4. **Multiscattering compensation for `RectAreaLight`.**
   - Patch `RE_Direct_RectArea_Physical` to multiply `fresnel` by `1 + F0·(1/t2.x − 1)` (Turquin). Here `t2.x` is the LTC magnitude for F0 = F90 = 1, i.e. `E(μ_o)`, exactly as the talk describes. Or use the Fdez-Agüera form `1/(1 − F_avg(1 − E))`.
   - **Pitfall:** three's `multiScatteringCompensation` is not initialised when only rect lights exist, so compute it locally.
   - Optionally add a sheen term: Lambert LTC × `IBLSheenBRDF` as albedo, in the spirit of the talk's sheen trick.
   - **Feasibility: direct** (shader-chunk patch). **Fits:** NATURE.md E "Area lights", sub-item.
5. **Spot-light fallback / LOD for area lights.**
   - Beyond a distance, or as a "quality: low" option, swap the `RectAreaLight` for a `SpotLight` placed at `p = (d/2)/tan(φ/2)` behind the quad. Its cone matches the outer angle, and its shadow map gives the window light shadows.
   - Add the cone falloff (three's spot `smoothstep` is close).
   - **Feasibility: adapted.** Changing the light count recompiles shaders, so toggle intensity instead of adding or removing lights.
   - **Fits:** NATURE.md E "Area lights"; links to the MegaLights note's culling.
6. **Multiscattering diffuse (CoD WWII) toggle: "Diffuse: Lambert / multiscattering".**
   - Patch `RE_Direct_Physical` to replace `BRDF_Lambert` with `albedo/π · (fd + fb)`, using `smoothness = 1 − roughness`. three's α = roughness², so α² = (1 − s)⁴, matching the slide's Burley mapping.
   - Show an ×8 difference view on the red dielectric row, as the slides do.
   - **Indirect diffuse:** scale by a 2D "MS-diffuse magnitude" LUT (32×32, generated in a Node script by integrating the BRDF). The talk shows that magnitude-only scaling is close to ground truth. The full SH-LTC rotation is not worth it, because three's diffuse IBL comes from PMREM, not SH.
   - **Feasibility: adapted.**
   - **Fits:** new (materials), or batch D as a material-quality item.
7. **Normalised wrapped diffuse for foliage.** Use `(1/π)(cosθ + w)/(1 + w)` times the talk's normalisation `1/(1 + w)`, so wrapping does not add energy. For area or IBL light, use the rotated-normal trick. **Feasibility: direct.** **Fits:** NATURE.md B2 "Foliage lighting" (translucency / soft terminator).
8. **Reference check for the chart.**
   - An optional "ground truth" mode that importance-samples GGX against the env map in the fragment shader (256–1024 samples, chart only), with the full Kulla-Conty lobe for a constant environment.
   - Toggle it against three's split-sum + Fdez-Agüera, like the slides' reference comparisons.
   - **Feasibility: adapted** (slow but fine on 18 spheres, accumulate while still). **Fits:** new, with item 1.
9. **ⓘ text.** The ⓘ for PBR / area lights could include: "rough metals lose up to ~50% of their light without multiscattering; three.js compensates IBL (Fdez-Agüera 2019) and point/spot/sun (Turquin 2019), but not RectAreaLight". **Feasibility: direct.**

## Not applicable

- **Hair:** Marschner + multiscattering, and area lights on hair. Unsolved in the talk, and Render Lab has no hair shading.
- **Pre-integrated skin with MS diffuse:** a 4D LUT, and Render Lab has no skin. The screen-space SSS alternative belongs with the separate SSS paper notes.
- **SH-LTC rotation for indirect diffuse:** this assumes baked SH probes, but Render Lab's diffuse IBL is PMREM irradiance. Magnitude-only scaling (item 6) gets most of the benefit.
- **Fitting new LTC tables for cloth / MS diffuse:** needs an offline fitter (ltc_code). It is possible but not worth it for one velvet cushion. three's sheen (Charlie) already exists for point lights.
- **Baking Kulla-Conty into the env LUT by Taylor expansion:** three already does the better Fdez-Agüera version at runtime.
- **Two-lobe car paint with MS lobes:** three's clearcoat covers the look, and adding compensation to the clearcoat lobe is a minor extra.
