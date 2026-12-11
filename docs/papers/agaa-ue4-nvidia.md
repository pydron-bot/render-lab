# Aggregate G-Buffer Anti-Aliasing in UE4

**Source:** NVIDIA research, SIGGRAPH 2016 (*AGAA_UE4_SG2016*), presenting an Unreal Engine 4 implementation of AGAA (Crassin, McGuire, Fatahalian, Lefohn, I3D 2015 / TVCG). The deck carries no author names in its text, so the speakers aren't recorded here. Slides with speaker notes (45 pages). **Shade a few pre-filtered "aggregates" per pixel instead of every super-sample** of a deferred G-buffer.

Related: [Visibility buffer & VRS (Hable)](visibility-buffer-vrs-hable.md) and [Software VRS (Drobot)](software-vrs-cod-drobot.md) are other ways to decouple shading rate from visibility; [CoD WWII](cod-wwii-materials-chan.md) covers specular AA.

## Summary

**Motivation.** The best UE4 AA was TAA on a 4× super-sampled colour buffer; TAA without SS ghosts, flickers or over-blurs, and SS is expensive. AGAA decouples **shading rate** from **geometry/material sampling rate**: 4× SSAA quality with lighting 1.7× faster; 8× AGAA without TAA lights 2.6× faster than 8× SSAA (≈ 8× SSAA quality at about 4× SSAA cost).

**AA toolbox.** Super-/multi-sampled rasterisation (≤ 8 samples), pre-filtering (mipmaps), post-filtering (FXAA/MLAA, temporal). AGAA adds **screen-space pre-filtering** of shading attributes computed on the fly in deferred shading.

**Pipeline.** A super-sampled G-buffer (same layout as UE4's) → a **clustering** pass assigns each sample to one of **2 aggregates** per pixel (separate shading models; a distance metric favouring spatial locality and avoiding very different normals; 1 bit per sample in an R16_UINT with the aggregates' shading model IDs) → per aggregate, **average** shading parameters and combine normals/roughness into an **NDF** (Toksvig for isotropic variance, or SGGX for anisotropic), position reconstructed from average view depth at the pixel centre; shadowing from the attenuation buffer is pre-filtered too → **light each aggregate once** in the tiled-deferred compute shader (aggregation at the start, reused for all lights in the tile; 2 R11G11B10F results) → merge per-sample **emissive** with per-aggregate lit colour into the super-sampled colour buffer (keep HDR emissive per sample) → translucency and post at SS rate → **resolve on tonemapped colours** (avoids fireflies).

**Sample-level pre-filtering was still needed:** flat doors with bumpy normal maps and chrome pipes aliased. Added **Toksvig** per G-buffer sample (assuming one normal map feeds the normal) and **Kaplanyan's** geometric-curvature filtering during G-buffer fill: average the geometric normal over the 2×2 quad with ddx/ddy, estimate curvature variance from it, convert to an isotropic roughness bias (max footprint 0.3, boost 2.0).

**Limits.** Arbitrary material graphs (discards, pow, clamps, masks) break pre-filtering → the shading function itself needs super-sampling; selectively super-sample attributes by static analysis of the graph. The paper's Maxwell-specific G-buffer fill speed-up wasn't used; only tiled deferred lighting is optimised.

## Techniques

- Two aggregates per pixel from clustering super-samples by shading model, position and normal.
- Linear pre-filtering of shading attributes + NDF (Toksvig/SGGX) per aggregate; lighting once per aggregate.
- Per-sample emissive; resolve after tonemapping.
- Kaplanyan geometric-curvature roughness bias from quad derivatives of the normal.

## For Render Lab

Render Lab is forward, so aggregate deferred shading itself doesn't apply, but two pieces do:

- **G6 specular AA (direct).** Add **Kaplanyan's curvature filtering**: in the forward shader, `dFdx/dFdy` of the geometric normal gives curvature variance → isotropic roughness bias (max footprint ~0.3, boost ~2). Catches aliasing on curved geometry (lamp posts, railings, the boat) that normal-map Toksvig misses. Option in **Specular AA: … / + curvature**.
- **I4 / AA (direct).** **Resolve and downsample in tonemapped space** wherever Render Lab averages HDR samples (MSAA resolve, render scale > 1 downsample, SSAA), to avoid firefly-dominated edges.
- **H4 (note).** In the VBuffer demo, AGAA's aggregate idea is a possible "shade 2 per pixel at 4× visibility" mode; low priority.

## Not applicable

- UE4 tiled-deferred internals, Maxwell G-buffer tricks.
