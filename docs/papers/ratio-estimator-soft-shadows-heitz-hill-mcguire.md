# Real-Time Ray Tracing of Correct* Soft Shadows

**Source:** Stephen Hill (Lucasfilm), Morgan McGuire (NVIDIA), Eric Heitz (Unity), SIGGRAPH 2018 (*Advances* / ray tracing session), presenting their I3D 2018 paper *Combining Analytic Direct Illumination and Stochastic Shadows* with implementation and performance details. Slides with speaker notes. Code (DXR, OptiX, Embree) on Heitz's research site.

Related: [Unity DXR (Benyoub)](unity-dxr-benyoub.md) ships this estimator in HDRP; [Multiscattering BRDF & area lights (McAuley)](multiscattering-brdf-area-lights-mcauley.md) covers the LTC side; [MegaLights](megalights-stochastic-lighting-narkowicz-costa.md) is the many-light successor.

## Summary

**Problem.** LTC area lights (Heitz et al. 2016; line, disk; Dupuy's sphere-cap parameterisation) give analytic **unshadowed** illumination U = ∫BRDF·Light, but no shadows. Modulating U by a soft shadow (average visibility of the light — a purely geometric term) is **wrong**: shadow softness depends on the BRDF (a mirror never shows a soft shadow), just as specular occlusion ≠ AO. Going fully stochastic is correct but noisy, and the aggressive denoiser blurs the shading (normal maps) too.

**What is a correct soft shadow?** Define it as **S/U** — shadowed over unshadowed illumination, always in [0, 1], with BRDF-dependent softness — then S = U · (S/U) exactly.

**Ratio estimator.** Compute three images: analytic **U**; stochastic **Uₙ** and **Sₙ** (same N samples, **same random numbers**, Sₙ with visibility). Their noise is correlated and cancels in **Sₙ/Uₙ**; only visibility noise remains. Denoise Uₙ and Sₙ with the **same per-pixel filter** (two targets at once), then output **U · denoise(Sₙ)/denoise(Uₙ)**. Shading stays sharp even with a heavy denoiser. Stachowiak's stochastic SSR (2015) used the same trick unnamed.

**Denoising.** Variance does **not** measure noise (it ignores spatial arrangement); **total variation** (variation of the second derivative along a line) does. Estimate it along random lines through the pixel, blur the estimate a bit, and measure it **on the ratio** so only shadow noise drives the filter; areas with noise only in lighting (which cancels) aren't filtered, saving bandwidth.

**Sampling.** Light sampling alone is slow in sharp highlights; BRDF (LTC) sampling alone misses the light at highlight edges. The analytic **U (LTC part) is exactly the probability that an LTC-distributed sample hits the light**, so: `if rand ≤ U → BRDF sample else light sample; pdf = lerp(pdf_light, pdf_brdf, U)` — a cheap one-sample MIS driven by the analytic result. For dielectrics, use the directional albedos (Eₛ = env BRDF/DFG, E_d = albedo): `P_diff = E_d/(E_d+Eₛ)`, `P_brdf = lerp(Uₛ, U_d, P_diff)`; pick light vs BRDF by P_brdf, then diffuse vs specular by P_diff. Product importance sampling was tried but cost more and lost blue-noise screen stratification.

**Results.** 2 rays/px matches a 256-ray reference closely; point-light shadow maps on area lights lose distance softening and wrap. A scene lit only by a yellow area light and a whole-ceiling grey "bounce" area light looks path-traced with no GI or AO.

**Performance** (1080p, 1 m² light, 1 ray/light/px): GTX 1080 11.0 ms (7.5 lighting + 3.5 denoise); RTX 2080 3.7 ms (1.7 + 2.0), 4.9 ms at 4 lights/tile — inside a hypothetical 8 ms light+shadow budget, since it replaces both shadow maps and tiled shading. Ray tracing behaves like a very expensive texture fetch: keep live registers low at the trace, watch MIS divergence; **wavefront** (one pass per light, state in textures, high bandwidth) vs **inline** (one light-loop shader, register pressure) is the key design choice.

## Techniques

- Correct soft shadow = S/U; ratio estimator U · Sₙ/Uₙ with shared random numbers and shared denoise filter.
- Total-variation noise estimate on the ratio, driving the bilateral filter.
- One-sample MIS between LTC and light sampling with probability U; diffuse/specular split by directional albedo.
- Wavefront vs inline ray-tracing pass design.

## For Render Lab

No hardware rays, so visibility samples have to come from something Render Lab can trace: A1's screen-space marcher, the `topdown.ts` height map, or (WebGPU) a small SDF / BVH of a few hero meshes.

- **E6 (area lights, adapted).** This is the source of E6's "stochastic shadow ratio estimator" experiment. Make it concrete: for the shop-window `RectAreaLight`, compute three's analytic LTC as U, plus 1–2 samples per pixel of Uₙ and Sₙ with shared blue-noise numbers, visibility from a **screen-space ray** (A1's marcher) toward the sample point on the rectangle, fallback to the spot-light shadow map when the ray leaves the screen. Denoise both with the same bilateral (history module), apply `U · Sₙ/Uₙ`. Toggle: **Area shadow: none / spot shadow map / ratio estimator** — the comparison slides (point shadows on area lights "look ridiculous") are the point of the demo. With WebGPU, an SDF of the plaza's columns and benches would give off-screen visibility (🧮).
- **E6 sampling (direct).** Use the MIS rule `rand ≤ U ? LTC sample : light sample` with the diffuse/specular split from DFG and albedo. Needs LTC sampling (inverse M on a cosine sample), which three's LTC tables allow.
- **Batch 0 history / A1 denoise (direct).** Total variation is a better noise estimate than the m1/m2 variance the history module stores. Add it as an option to the variance-guided blur, and for any ratio-style effect measure it on the ratio. A1 already demodulates SSR (traces divided by DFG) — same idea; note in A1 that this *is* a ratio estimator.
- **F (GI) idea.** The "ceiling as a big grey area light" look is a cheap fake for the plaza under the colonnade: an area light for bounce, with ratio-estimated shadows. Optional experiment for F5.

## Not applicable

- DXR/Turing timing specifics, wavefront vs inline on RT cores.
