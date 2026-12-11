# Real-Time Subsurface Scattering via Hybrid ReSTIR-Path-Tracing and Diffusion

**Source:** Tianyi "Tanki" Zhang and Eugene d'Eon (NVIDIA, Omniverse RTX renderer), *SIGGRAPH 2025 Advances in Real-Time Rendering in Games* course; 102 pages of slides with speaker notes. Reference implementation: NVIDIA RTX Character Rendering SDK, https://github.com/NVIDIA-RTX/RTXCR (link given in the talk). The talk covers a real-time SSS method for a hardware-ray-traced path tracer. Zero and single scattering are path-traced, a Burley diffusion profile with the single-scattering part removed adds the higher orders, and a cheap ReSTIR scheme lowers noise in the boundary (unscattered) term.

## Summary

The talk models SSS as a homogeneous volume bounded by the mesh. A transmission BSDF lets light in and out at the surface, and volume transport happens inside. The ground truth is an offline random walk. The usual real-time stand-in is a diffusion profile (Burley/Christensen 2015, as used by Golubev 2018 and Xie et al. 2020). It assumes a **semi-infinite flat slab**, so it fails once geometry is small or thin relative to the mean free path. On a thin slab the glow overshoots, because light that should leave through the back is instead spread across the front. On curved or concave shapes, detail is lost.

The key observation (slide 44): going from 0 to 1 scattering events gives most of the look. Further bounces only soften and saturate it, and assets that depend on many bounces tend to be locally dense, which is where diffusion works. So the method:

1. **Path-traces the zero-scatter (boundary) term and exactly one volume scattering event**, using Beer-Lambert distance sampling that is truncated to the exit distance.
2. **Adds multiple scattering from a diffusion profile with the single-scatter part subtracted**: R_n(r) = R(r) − R_1(r). R_1 is derived in closed form from a first-order Taylor expansion of Burley's profile in the single-scattering albedo. Without this subtraction, single scattering is counted twice and the result looks oversaturated.
3. **Reduces noise in the boundary term with a degenerate ReSTIR**: one candidate per sample, and a target function equal to the integrand itself, so the reservoir weight is the estimate and no extra ray is needed. There is temporal reuse plus 3×3 spatial reuse, for a constant cost of one extra ray.

There is **no per-pixel switch or blend criterion** between path tracing and diffusion. Every SSS vertex always gets both: the traced zero and single scattering plus the multi-scatter profile sample. The split is by **scattering order**, not by region or distance.

Cost: 1080p, DLAA, RTX 5090, 13.74 M triangles (7 M of them hair groom). The main path-trace kernel takes **2.38 ms**. Each SSS vertex costs **4 ray casts, 2 of which are shadow rays**. The result is denoised by DLSS-RR. The method gets closer to offline ground truth than "screen-space diffusion profile" SSS on a lion statue, chess pieces, candles, gummy candies (SSS combined with rough specular transmission) and a digital human (ears, nose and eyelids gain translucency that the diffusion-only version loses). It still mismatches on layered materials and on medium-density materials that rely on high-order scattering.

## Techniques

### Material parameterisation (artist colour + mean free path → σ_t, σ_s)

The renderer needs σ_a, σ_s (σ_t = σ_a + σ_s) and the HG anisotropy g. There is no emission inside the volume; it is folded into the surface. The volume is assumed homogeneous, with properties fixed at the point where the ray enters; the talk calls this a reasonable approximation even for skin. Artists set **colour C**, **scatter distance (mfp)**, a **uniform scale** on mfp, and **g**, all of which can be textured. The mapping, from Kulla & Conty 2017 and given per channel:

- S = 4.09712 + 4.20863·C − sqrt(9.59217 + 41.6808·C + 17.7126·C²)
- single-scattering albedo α = (1 − S²) / (1 − g·S²)
- σ_t = 1 / mfp, σ_s = α / mfp

Smaller mfp means a denser material, which eventually behaves like pure reflection. The lion statue on slide 2 uses one uniform transmission colour and one scatter distance, with no textures.

### Diffusion profile (Burley normalised diffusion)

R(r) = A·s · (e^(−s·r/ℓ) + e^(−s·r/(3ℓ))) / (8π·ℓ·r), where ℓ = 1/σ_t is the mean free path, A is the surface albedo and s = 1.85 − A + 7·|A − 0.8|³. The profile is a 1D radial function. It is fitted to Monte Carlo "search-light" simulations: a beam perpendicular to a semi-infinite flat homogeneous slab, with the light leaving measured against distance from the entry point. It turns a 3D nested volume integral into a 2D surface integral, which is a lookup by r.

**Failure modes** (slides 36–42):
- Quality drops as the object's scale grows relative to mfp (shown at scale 0.1/0.2/0.4 and 0.4/0.7/1). Screen-space samples spread out and break the flat-surface assumption.
- On a thin slab under a contact light, the diffusion spot is larger and brighter than ground truth. Light should leave through the back, but diffusion "keeps scattering as if it were still deep".
- Thickness, concavity and sharp curvature are not part of the model at all.

### Combined approach: split by scattering order

The volume rendering equation is written in the "split the beam" form (Fong et al. 2017) rather than with Russian roulette:

L(x,ω) = ∫₀^d T(t)σ_a L_e dt + ∫₀^d T(t)σ_s L_s(x_t,ω) dt + T(d)·L_d(x_d,ω)

With no emission, two terms remain:
- a **scattering term**, for exactly one volume event, estimated by Monte Carlo;
- a **boundary term**, T(d)·L_d, which is zero scattering: light that goes straight through to the far interface. It is analytic once d is known.

Everything beyond the first scatter comes from the multi-scatter-only diffusion profile.

### Distance sampling for the single-scatter term

Since the volume is homogeneous, T(t) = exp(−σ_t·t).
- Basic: p(t) = σ_t·e^(−σ_t t) on (0, ∞), sampled by t' = −ln(1−ξ)/σ_t. Samples past the boundary are wasted.
- Better (truncated to the known exit distance d): p(t) = σ_t·e^(−σ_t t) / (1 − e^(−σ_t d)), sampled by t' = −ln(1 − ξ·(1 − e^(−σ_t d))) / σ_t.

Phase function: **Henyey-Greenstein**, importance-sampled analytically. The entry and exit interfaces both weight the path with the transmission BSDF. This is often simplified to diffuse transmission, but the method accepts any BSDF, including smooth refraction.

### Path-traced routine per SSS vertex

1. The path reaches a surface and samples a transmission event. The SSS routine runs only if σ_s ≠ 0. The refracted direction comes from the transmission lobe.
2. **Boundary term:** trace the refracted ray to the far interface (distance d), sample the transmission BSDF to leave, and do light sampling there. Result: e^(−σ_t d)·f·L.
3. **Single scatter:** sample t₀ on (0, d) with the truncated pdf p1, then sample HG for a new direction and cast from x_{t₀} to find the exit distance d₁. Two variants:
   - *Variance-first* (TMax = ∞): use the exact d₁. Result: σ_s·e^(−σ_t d₁)·f₁·L₁ / p1(t₀). One more step: the slide's transmittance shows only the second segment, but the first segment's T(t₀) is presumably cancelled by p1 (inference).
   - *Performance-first*: sample t₁ from the untruncated p2 first and use it as TMax. If the ray misses (t₁ < d₁), the photon stays inside and the contribution is dropped, since that energy belongs to multiple scattering. If it hits (t₁ ≥ d₁), the result is σ_s·e^(−σ_t d₁)·f₁·L₁ / (p1(t₀)·p2(t₁)). The rays are short, but variance is higher.
4. The path ends after SSS, while reflection GI continues up to 8 bounces (used for hair).

The traced single scatter matches ground truth closely. An irradiance-cache version shows small differences.

### Multiple-scattering-only profile (the key new piece)

Adding Burley's full R(r) to traced single scattering came out oversaturated, because R already contains single scattering. The fix:

- The n-th scattering order is the α^n coefficient in a Taylor expansion of the profile in α (d'Eon, *A Hitchhiker's Guide to Multiple Scattering*, 2022).
- Express the surface albedo A in terms of α with their own MC fit: semi-infinite slab, diffuse transmission, IOR 1.4:
  **A(α) = (1 − sqrt(1 − α)) / (1.554·sqrt(1 − α) + 1)**
- Substitute into R, take the first-order coefficient at α = 0 (the slides include a Mathematica snippet), and get:
  **R_1(r) = 0.0423281·(e^(−5.434·r/ℓ) + e^(−1.8113·r/ℓ)) / (ℓ·r)**
  Here 5.434 = s(0) and 1.8113 = s(0)/3, and 0.0423 = A'(0)·s(0)/(8π) with A'(0) = 1/(2·2.554).
- **R_n(r) = R(r) − R_1(r).**

*Inference:* this is the α¹ coefficient, so the single-scatter profile should be α·R_1(r). The slide prints R_1 without the α factor. Check against the RTXCR source before implementing.

On the lion head, "new profile + single scattering" matches the path-traced reference much better than "Burley + single scattering".

### Sampling entry/exit points for the diffusion part

Each SSS vertex samples a radius from the diffusion profile, casts a probe ray toward the geometry to find an exit point on the surface, and does one explicit light sample there. That costs 1 probe ray and 1 shadow ray, which together with the 2 + 1 single-scatter rays and their shadow rays gives "4 ray casts, 2 shadow". Radius-sampling details defer to Golubev 2018/2019 and Xie et al. 2020. The talk does not say how the probe axis is chosen.

**RGB σ_t:** distance is a scalar but σ_t is float3. Picking a channel uniformly at random works. Better is a channel CDF built from σ_t·α, normalised: `sigmaTNormd = sigmaT*ssAlbedo/dot(sigmaT,ssAlbedo)`, with pdf `dot(sigmaTNormd, sigmaT*exp(-sigmaT*t))`. Hero-wavelength-style tracking is mentioned as an alternative, and it adds a pdf term.

### Irradiance estimation

The method reuses whatever lighting the renderer already has:
- **LTC** irradiance for area lights (Heitz 2016) with a **ratio shadow estimator** (Heitz 2018);
- or sampled lighting with a 1-sample MC estimate, `sampledRadiance * cosWeight / lightSamplePdf`;
- optionally improved by ReSTIR, or cached in screen space, probes or a hash grid.

They use a **back-face irradiance screen-space cache** for the irradiance on the far side of geometry. Each diffusion sample needs 1 irradiance sample, and each single-scatter sample needs 2 radiance samples. In practice 1 sample is enough because DLSS denoises it.

### ReSTIR for the boundary term

The open question is which refraction direction to trace. Two factors dominate: radiance L and travel distance t. The target function is the boundary integrand itself, **p̂ = f = exp(−σ_t·t)·L**, with **M = 1** candidate. The RIS weight is w = p̂(X)/p(X) = f(X)/p(X), which is already the IS estimate. The selection step is a no-op and ⟨I⟩ = w, so the direction never has to be re-traced to re-evaluate t; otherwise that would cost an extra ray.

- **Temporal reuse:** every sample goes through the reservoir, and each additional transmission-BSDF sample within the frame counts as one temporal reuse (for example 5 samples per setting).
- **Spatial reuse:** standard screen-space reuse over a 3×3 neighbourhood, with simple culling.

Cost is a constant 1 extra ray. The test scene, lit by a rectangular light plus a textured dome, shows a large noise reduction at 1 spp. No MIS between strategies is described, and no bias correction or details of how reservoirs are stored are given.

### Denoising

DLSS-RR (DLAA at 1080p) handles the final signal. Before DLSS-RR they used per-signal denoisers and **demodulated by single-scattering albedo**: divide by it, denoise, multiply back. This preserves texture detail, and the talk says it is not needed with DLSS-RR.

### Thin geometry and transmission

Thin geometry is the main reason the method exists. The traced boundary and single-scatter terms see the real exit distance d, so light that should leave through the back does. Diffusion only carries the multi-scatter remainder. Being a path tracer, the method also handles SSS seen through refraction: the face behind glasses, and eyes whose cornea is a glass layer over choroids with an SSS material. It also combines SSS with rough specular transmission (the candies).

### Limitations and pitfalls (as stated)

- **Layered materials:** adding a specular lobe (roughness 0.25) makes the diffuse-transmission weight depend on the incoming direction, so irradiance can no longer be sampled trivially. Colours drift from ground truth, because the profile was fitted for one specific configuration.
- **Medium-density materials:** these rely on high-order scattering. With R_n they lose colour bleed at mid scales, while the small and large scales match.
- Burley's profile already contains single scattering, so it must be subtracted.
- Untruncated distance sampling wastes samples beyond the boundary.
- Quality is bounded by how well the renderer samples lights and geometry. The talk asks openly whether screen-space ray tracing could stand in when there is no budget for hardware RT, and leaves it unanswered.

## For Render Lab

Render Lab has no SSS today. MeshPhysicalMaterial's `transmission`/`thickness` (glass, bubble) is specular refraction, not scattering. The talk's own pipeline needs hardware ray tracing, but three parts carry over: its **profile maths** (the Kulla parameterisation, Burley R(r), and the R_n = R − R_1 split), its **decomposition** (a thickness-aware zero/single-scatter term plus a blurred multi-scatter term), and its **failure cases**, which make good demo content. The raster techniques below come from other sources (Jimenez, Penner, Golubev, Barré-Brisebois), not from this talk; they are marked where the talk's ideas plug in.

**Proposed placement:** a new **Batch F: translucent materials** next to the material samples in `src/world.ts`. It would add a wax candle, a marble bust or chess piece, a jade figure, and a skin-like head or ear-shaped sample if a licensed head is available; otherwise abstract shapes and a hand-like slab. Foliage parts feed **B2** and grass **B6**, and the water crest glow feeds **A2**.

1. **Screen-space separable SSS driven by Burley profiles** (Jimenez 2015 separable SSS; Golubev 2018 for Burley). SSS meshes write diffuse irradiance (lighting without albedo) and a profile ID/mask to a separate target, via MRT or a second pass of the SSS objects only, since three's forward path has no G-buffer. Two 1D blurs follow (horizontal, then vertical) with kernel radius = profile radius × world-to-pixel scale from depth, and a depth-difference rejection. Then multiply by albedo and composite before bloom/TAA. Kernel taps are importance-sampled from the profile CDF; Golubev 2019 inverts Burley's CDF. Expose colour, mfp, scale and g, using the talk's Kulla mapping for σ (slide 29) so the UI matches offline renderers. **Feasibility: adapted.** three.js `WebGLRenderer` has MRT (`WebGLRenderTarget` with `count`), or a separate irradiance pass can be used. The cost is an extra full-screen blur pair at roughly 11–25 taps (planning estimate, not measured).
2. **"Profile: full Burley / multi-scatter only (R − R₁)" toggle** combined with item 3's explicit single-scatter term. This is the talk's core idea. The demo would show that full R plus a single-scatter term double-counts (oversaturated), and that R_n fixes it. **Feasibility: direct** (it is only a change of kernel weights). Verify the α factor on R_1 against RTXCR first.
3. **Thickness-aware transmission (zero/single-scatter stand-in).**
   - Light that passes through a thin object is approximated by e^(−σ_t·d) with d taken from the **sun's shadow map**: the distance between the shadow-map depth and the receiving fragment along the light direction (translucent shadow maps; Jimenez 2010, "Real-Time Realistic Skin Translucency"). For lamps, use a **baked thickness/AO-inverted map** in vertex colour or a texture (Barré-Brisebois & Bouchard, GDC 2011).
   - Add an HG-lobe term in the view direction for the single-scatter look: back-lit ears, wax rims, leaves.
   - This is exactly the part the talk says diffusion gets wrong on thin slabs.
   - **Feasibility: adapted** (shadow-map depth is already available; CSM needs the cascade's depth). Also feeds **B2** (leaf translucency, thickness from vertex colour, already planned) and **B6** grass.
4. **Pre-integrated skin / wax LUT** (Penner 2011). A 2D LUT indexed by N·L and curvature (1/r from `fwidth(N)/fwidth(P)` or baked), generated at startup by integrating the same Burley R or R_n over a ring of radius 1/curvature. Cheap and forward-only, with no extra pass; good for far LODs and as a baseline next to item 1. **Feasibility: direct** (a `DataTexture` LUT and an `onBeforeCompile` patch).
5. **Wrap lighting baseline.** (N·L + w)/(1 + w) per channel, with a wider wrap for red, as the "cheapest" mode in a **SSS: off / wrap / pre-integrated / screen-space** selector, in the same spirit as the "SSR quality: three.js / refined" toggle in A1. **Feasibility: direct.**
6. **Thin-slab failure demo.** A slab sample whose thickness can be dragged, plus a contact light, showing screen-space diffusion overshooting as it thins and the transmission term recovering the back-lit glow. It mirrors slides 39–42 and makes the hybrid argument visible. **Feasibility: direct** (it reuses items 1 and 3).
7. **Albedo demodulation for the SSS blur.** Blur irradiance, not albedo × irradiance, so pores and veins in marble stay sharp. This is the raster analogue of the talk's demodulation trick. **Feasibility: direct** (part of item 1).
8. **Stochastic screen-space SSS with temporal accumulation** (Golubev 2018, Xie et al. 2020). Instead of a separable blur, take a few profile-importance-sampled disk taps per pixel with blue-noise rotation and let TAA resolve them; a reservoir-style 3×3 reuse is optional. This is the closest raster relative of the talk's "sample radius, find surface point" step. **Feasibility: adapted** (TAA already exists in `src/post.ts`; disk taps replace the probe rays).
9. **Path-traced single scattering / ReSTIR boundary term.** **Needs hardware ray tracing: not feasible** in WebGL 2 or WebGPU today. A screen-space ray-march for the exit distance, through back-face depth, is possible in principle (**adapted**, low value, with artefacts at silhouettes). The talk itself raises SS ray tracing as an open question.

## Not applicable

- The real-time path tracer itself, including hardware ray casts for exit distances, probe rays, shadow rays and ACCEPT_FIRST_HIT shadow queries (no RT in WebGL/WebGPU).
- ReSTIR reservoirs over refraction directions (there are no traced rays to resample). Screen-space reservoir reuse of light samples is possible but is a large separate project for one feature.
- DLSS-RR / DLAA denoising (NVIDIA-only; Render Lab has its own TAA).
- SSS seen through refraction (face behind glasses, cornea over choroid), the 8-bounce GI for hair, and the 13.74 M-triangle character with groom.
- The back-face irradiance screen-space cache and the hash-grid or probe irradiance caches; they only make sense with traced samples. A back-face depth pass for thickness (item 3/9) is the only raster echo of them.
- Random-walk ground truth; there is no offline reference in the demo. Its pictures in the talk could be cited in the ⓘ text instead.
