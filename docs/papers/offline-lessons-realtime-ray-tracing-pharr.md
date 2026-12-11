# Adopting Lessons from Offline Ray Tracing to Real-Time Ray Tracing

**Source:** Matt Pharr (NVIDIA), SIGGRAPH 2018 Advances in Real-Time Rendering in Games course (13 August 2018). Slides with speaker notes. A Monte Carlo primer for real-time developers, using AO and area lights as running examples, with measured variance ratios for each improvement. Four themes: **choose your rays wisely**, **choose your (not-)random numbers carefully**, **spend the ray budget where it's useful**, **understand and defend against error**.

Related: [QMC sampling (Turquin)](qmc-sampling-path-tracing-turquin.md) goes deeper into sample sequences; [ratio-estimator soft shadows (Heitz, Hill, McGuire)](ratio-estimator-soft-shadows-heitz-hill-mcguire.md) was in the same 2018 course.

## Summary

**Context.** DXR makes incoherent visibility a first-class tool; rasterisation still wins where visibility is coherent (from a point, regular directions, many at once). Offline rendering went through the same move from rasterisation tricks to path tracing a decade earlier, and most of its speed-ups came from **tracing the right rays**, not faster intersection. Offline cares about average frame time, real-time about the **worst** frame.

**Importance sampling.** Monte Carlo with a pdf: `E = 1/N Σ f(Xᵢ)/p(Xᵢ)`; ideal when every sample contributes equally. For AO, **cosine-weighted** hemisphere sampling makes every ray contribute 0 or 1: at 4 rays/px the error drops 24% (0.302 → 0.229); uniform needs **7 rays** to match 4 cosine rays — and it's barely more code.
- **Variance is squared error** and falls linearly with sample count, so error falls with √N: halving error costs **4× rays**. "Just trace more rays" doesn't scale; better sampling is multiplicative.
- **Sphere lights:** sample the **subtended cone**, not the whole sphere (half or more of which is invisible): 2.90× lower variance.
- **Choosing among lights:** a light BVH clustered by position, emission direction and spread (Conty & Kulla 2018) — 2.46× lower variance even with **just two lights**; with cone sampling, 7.1× in total.

**Sample patterns.** Uniform random clumps (two nearby samples add little). **Low-discrepancy** points (Sobol, Halton, Hammersley; elementary intervals stratified 1×32 … 32×1 at once) gave **2.57×** lower variance on a long thin triangle light, and converge faster (~2.5× rays to halve error rather than 4×). **Blue noise** keeps points apart and looks better, but converges asymptotically no better than random. **Progressive** sequences (prefixes well-distributed; pmj02, Christensen 2018) suit adaptive sampling. **Blue-noise dithered sampling** across pixels (Georgiev & Fajardo 2016) gives the same numeric error but far more pleasant high-frequency noise.

**Ray budget.** Variance-driven sampling: estimate per-pixel variance (running sum and sum of squares), send more samples where variance (better: variance / value, after tonemapping) is high; offline stops at a quality target, real-time distributes a fixed budget. **Sample variance is only an estimate**: pixels that never found the bright wheel think they're converged — pool neighbours' estimates (weighted by feature similarity). SEED widens the bilateral kernel where variance is high.

**Fireflies.** Light transport is not robust: moving a light into a corner raises variance 5.9× (bright indirect from the nearby walls); one sample of 100 among 1s takes many samples to average out; making a sphere a mirror makes 64 spp noisier than 16. Remedies: **clamp** contributions (`c = min(c, 3)`: 19.9× less variance, ~10% darker), density-based outlier rejection, Zirr's brightness-split reweighting, and **path regularisation** (roughen BRDFs seen indirectly; 9.8× less variance without darkening). Fireflies mean something's wrong and need to be chased down. The gains in the talk multiply: about **18×** overall.

Open questions: how far denoisers let renderers be imperfect; the rasteriser's role (conservative structures that answer visible / occluded / "trace a ray"); reuse and reprojection trade-offs.

## Techniques

- Cosine-weighted hemisphere sampling for AO and diffuse.
- Cone sampling of sphere lights; light BVH (Conty-Kulla) for light selection.
- Low-discrepancy, progressive (pmj02) and blue-noise dithered sample patterns.
- Variance-driven adaptive sampling with neighbour-pooled variance.
- Firefly control: clamping, outlier rejection, reweighting, path regularisation.

## For Render Lab

These are principles more than features; most map onto items that already sample.

- **Batch 0 blue noise / A1 / F4 (direct).** Use **cosine-weighted** directions for any diffuse/AO ray (GTAO already integrates analytically; F4's SSGI rays and F1's probe rays should be cosine-weighted, not uniform). Keep blue-noise dithering across pixels (as shipped) but use a **low-discrepancy** sequence (R2 or Sobol, scrambled per pixel by the blue-noise texture) for multi-sample dimensions — Turquin's notes say the same; this is the Batch 0 deviation worth revisiting.
- **E6 / E7 (direct).** Sample **sphere and disk lights by their subtended cone** wherever a stochastic light sample is taken (ratio-estimator shadows, festoon bulbs in the one-light-per-pixel experiment); choose bulbs by a light tree or at least by power/distance² rather than uniformly — even two lights benefit.
- **Batch 0 history (direct).** Adaptive effort: where history variance / mean is high, spend more samples (A1's variable ray count already does this — use variance/value after tonemapping as the criterion, and pool neighbours' variance so under-sampled pixels don't falsely look converged).
- **Firefly clamp (direct).** Clamp per-sample contributions in A1 SSR, F4 SSGI and C cloud lighting, and expose the clamp value in **Show:** debug so its darkening can be judged. A1 already clamps to the neighbourhood; add an absolute clamp option.
- **Path regularisation (adapted).** When F4 / probe rays hit glossy surfaces, use a roughened BRDF (or the diffuse-only probe) for the secondary bounce.
- **A "Show: estimator variance" panel**: same scene, uniform vs cosine, random vs low-discrepancy, and the measured variance ratio — a teaching view that fits the Render Lab theme (Pharr's numbers make good captions).

## Not applicable

- DXR API specifics; offline production renderer survey.
