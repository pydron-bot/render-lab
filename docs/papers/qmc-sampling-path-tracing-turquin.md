# From Ray to Path Tracing: Navigating through Dimensions

**Source:** Emmanuel Turquin (Unity Technologies), SIGGRAPH 2020 Advances in Real-Time Rendering in Games course. Slides only (113 pages), **no speaker notes**; most of the argument is in progressive image sequences and 2D-projection plots, so the reasoning between slides is reconstructed and marked *inferred* where it isn't on a slide. Slides at advances.realtimerendering.com. The talk is about **random numbers**: how HDRP's path tracer (DXR, progressive, unidirectional, 1 sample per pixel per frame) feeds its samplers, and why sequences that are excellent in 2D go wrong once an estimator uses 4, 6, 12 or 44 dimensions.

Related: [Unity DXR (Benyoub)](unity-dxr-benyoub.md) is HDRP's hybrid ray tracer that this path tracer sits beside; Render Lab's Batch 0 blue noise was planned from it.

## Summary

Offline rendering moved from REYES and scanline plus tricks to path tracing; real-time ray tracing is borrowing the same lessons (Pharr 2018): choose rays wisely (importance sampling, MIS), choose your numbers carefully (low discrepancy, stratification, warping), spend rays where they help (adaptive sampling) and defend against error (clamping, path regularisation). The talk focuses on the second: the transition from **2D** sampling problems to **high-dimensional** ones.

It builds up one-bounce indirect diffuse from a G-buffer (position, normal, albedo), cosine-weighted, with a 2D Sobol / (0,2) sequence: no need to know the sample count up front, and excellent stratification. Adding **light sampling** makes the estimator 4D (2D for the light, 2D for the BSDF). Building that 4D sequence by **padding** two 2D sequences together is standard, and needs per-pixel decorrelation (without it, "horrible correlation artefacts").

Then the failure case: an area light seen through a thin glass sheet (IOR 1.5, smoothness 0.75) over a diffuse ground. Padded 2D sequences have good 2D projections in dims (0,1) and (2,3), but **cross-projections** like (1,2) can be degenerate (dimension 2 ≡ 0, 3 ≡ 1 at low counts). When the BSDF's choice in one dimension effectively decides which half of the light the other dimension samples (`if dot(H_BTDF, N) < threshold` → first half of the light, else second), the image converges to the wrong answer for a long time. Scrambling doesn't fix it:

| Randomisation | Pros | Cons |
| --- | --- | --- |
| **Cranley-Patterson rotation** `fmod(x + r, 1)` | Simple | Breaks stratification |
| **XOR scrambling** `x ^ r` (integer form) | Even simpler; keeps stratification | Doesn't break the (0,2) structure; HDRP uses it with one random value per pixel to break *screen-space* correlation |
| **Owen scrambling** | Keeps stratification and breaks the (0,2) structure | Involved ("too complex for a two-liner"); some seeds are better than others; still doesn't fix *cross-dimension* correlation, by design |
| Full random **permutation of indices** per padded 2D sequence (Kollig & Keller 2002) | Definitely breaks correlation | Needs the max sample count; hurts prefix/stratification properties |
| Random permutation of specific strata (PBRT) | Keeps properties as far as possible | No guarantees; a weak variant "failed eventually" |

Conclusion on padding: there's no fully satisfying way to remove correlation between padded dimensions. Alternatives: Correlated Multi-Jittered (Kensler 2013), Progressive Multi-Jittered (Christensen 2018; (0,2)-quality but greedy padding to high dimensions gets costly), or a sequence **designed** for many dimensions: **high-dimensional Sobol** (Joe & Kuo 2008 direction numbers via Grünschloß), whose low dimensions have optimised 2D projections at low sample counts. Higher dimensions have much worse 2D slices (slides show dims like 106/107, 232/233) → **put the most important parts of the integrand in the lowest dimensions.** HDRP precomputes **Owen-scrambled Sobol, 256 points × 256 dimensions**.

"Icing on the cake": distribute per-pixel error as **blue noise** in screen space (Heitz et al. 2019) instead of white noise from random XOR seeds: the same error, much less visible, and easier for a denoiser/TAA.

The full unidirectional path tracer's budget: camera ray + DoF (4D), then per scatter event BSDF pick + light pick (4D each, with MIS weights); ten bounces is **44D**, random-walk SSS up to **64D**. Motion blur adds a time dimension; using time *linearly* along the sample index instead of stochastically behaves differently (slides compare). The closing rules: when going high-dimensional, consider **all dimensions at once**, not as recursive lower-dimensional integrals. Sequences of choice for real time (precomputed): Heitz 2019's blue-noise-error sampler and Christensen's PMJ; Jarosz's orthogonal arrays (2019) as notable recent work.

## Techniques

- **Cosine-weighted hemisphere sampling** for indirect diffuse from a G-buffer pixel; irradiance caching (Tabellion 2004) was the offline equivalent.
- **Sobol (0,2)** for 2D: progressive (any prefix is well stratified), elementary-interval stratification at powers of two.
- **Padding:** concatenate independent 2D sequences to make 4D/6D/…; decorrelate pixels with per-pixel XOR; watch the cross-dimension projections.
- **Diagnose with 2D projection plots** (Jarosz 2019 style grid of every dimension pair) — the talk's main debugging tool.
- **Owen-scrambled high-dimensional Sobol**, precomputed into a table (256 × 256D in HDRP).
- **Dimension allocation:** most important decisions (camera/DoF, first-bounce BSDF and light) in the lowest dimensions.
- **Blue-noise error distribution** (Heitz 2019): ranking/scrambling tables optimised so per-pixel error is blue across the screen, for a given sample count.
- **Time dimension** for motion blur: stochastic vs stratified-linear in the sample index.

## For Render Lab

Render Lab has no path tracer, but every stochastic effect in the plan is a small multi-dimensional Monte Carlo estimator fed by Batch 0's blue noise. Batch 0 shipped a **64×64 void-and-cluster** texture with a golden-ratio offset per frame instead of Heitz's scrambled Sobol (see NATURE.md). That is fine for 1D jitter, and this talk is the warning for everything later that needs 2D, 3D or 4D per pixel.

1. **Dimension budget per effect.** For each stochastic effect, write down its dimensions and give them **independent** decorrelated sources: SSR (A1) jitter 1D + GGX lobe 2D; SSGI (F4) direction 2D + step jitter 1D; DoF (new camera item) lens 2D; SSS disk rotation 1D (G4); stochastic light pick (E7) 1D + light position 2D; cloud ray start (C2) 1D. Reusing the same blue-noise channel for two dimensions recreates the talk's cross-projection failure. Where: Batch 0 follow-up, documented in `bluenoise.ts`. **Feasibility: direct.**
2. **Upgrade the sampler where an effect needs ≥ 2D:** either a vector-valued blue-noise texture (RG/RGBA channels generated jointly, or "spatiotemporal blue noise" style per-channel independent sets), or Heitz 2019's scrambled-Sobol + ranking tables (the CC0 data is small) for 2D–4D estimators, as Batch 0 originally planned. Keep void-and-cluster for 1D jitter. **Toggle: Sampler: white / blue 1D / Sobol + blue-noise scramble** on A1 and F4, so the convergence difference is visible. Where: Batch 0 → A1, F4. **Feasibility: direct.**
3. **Per-pixel XOR (integer) scrambling** when a shader uses a shared low-discrepancy table (e.g. a 16-sample Sobol set for SSGI rays) — cheap, keeps stratification, removes screen-space correlation; `uint` ops exist in WebGL 2 and WGSL. **Feasibility: direct.**
4. **Show: sample projections** debug panel — a small canvas plotting any two dimensions of the sampler an effect uses (current pixel or a region), like the talk's 2D-projection grids. Cheap, and it makes the "why" of item 1 visible. Where: Batch 0 debug views. **Feasibility: direct** (read back a few texels, plot in a 2D canvas).
5. **Reference mode for G1** (brute-force reference for the PBR chart) and any future progressive "ground truth" view: a progressive accumulator with Owen-scrambled Sobol in a precomputed table, lowest dimensions for light and BSDF. The WebGPU port's compute makes a tiny analytic-scene path tracer (spheres + planes on the chart) feasible as a reference, without hardware ray tracing. Where: G1. **Feasibility: adapted** (fragment accumulation in WebGL 2; easier as compute after the port).
6. **Stratified time for motion blur** — Render Lab's motion blur is a post velocity blur, so this only matters if a stochastic/accumulated motion blur reference is ever added. Note only.

## Not applicable

- DXR path tracing itself, MIS across many lights in a BVH, random-walk SSS at 64D: no hardware ray tracing in WebGL or WebGPU (see NATURE.md "Not planned").
- Choosing between PMJ, CMJ and orthogonal arrays for production path tracing: beyond Render Lab's needs; item 2 covers the practical choice.
