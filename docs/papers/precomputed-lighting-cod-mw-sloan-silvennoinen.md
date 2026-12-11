# Precomputed Lighting Advances in Call of Duty: Modern Warfare

**Source:** Peter-Pike Sloan & Ari Silvennoinen (Activision), SIGGRAPH 2020 Advances in Real-Time Rendering in Games course. Slides only (no speaker notes); many formulas and code are images and were read from rendered slides. The talk is a grab bag of improvements to MW's baked lighting: **SH storage**, **SH interpolation near empty voxels**, **reconstruction from linear SH**, **lightmap encoding**, **dynamic light sets** and **reflection probe normalization**.

Related: [Ghost of Tsushima (Patry)](ghost-of-tsushima-lighting-patry.md) covers SH deringing and probe relighting from another angle; [Material advances in CoD WWII (Chan)](cod-wwii-materials-chan.md) is the same engine family's material side.

## Summary

**SH encoding.** Store the DC coefficient in a float format (R11G11B10F, FP16, BC6H). Every higher band, **divided by DC**, is bounded by √(2L+1), so linear/DC ≤ √3 and quadratic/DC ≤ √5 for radiance (smaller after cosine convolution: 2√3/3 and √5/4). Scale by the reciprocal of the bound to get [−1, 1] and store in SNORM or LDR (÷127, +127). Besides compression, the bound is an **oracle for "this SH is not a valid non-negative signal"**, useful for regularization and deringing during the bake.

**Interpolation near empty voxels.** Volumes of SH probes have invalid (inside-geometry, zero) voxels; trilinear filtering against zeros darkens. Because the normalized bands are scale-free, invalid voxels can store the **average of their neighbours' band/DC ratios** with DC 0, so the direction is preserved while intensity fades correctly. A variant augments each band with its L2 norm so the interpolation is non-linear in the right way.

**Reconstruction from linear SH.** Plain linear SH (L1) evaluation rings and can go negative. The Geomerics reconstruction (Graham Hazel's blog posts) treats linear SH as a lerp between a directional light and a constant using the ratio |L1|/DC, with a kernel `(½(dot(N,L)+1))^p`; it **preserves energy, approximates a directional light and is never negative**. MW goes further: interpret the signal as a **spherical (cone) light** whose ZH projection is DC ∝ (1−cos a), linear ∝ sin²a; then **linear/DC = √3(1+cos a)/2**, which solves for the cone angle a directly (the Mathematica answer was ugly, the closed form simple). The fitted ZH lobe is then evaluated with the quadratic ZH coefficients. Because most of the dot-product terms don't depend on the normal flip, evaluating front and back faces (foliage) costs almost nothing extra. Shadertoys: 3ljyRt (delta functions), WlBcWy (reconstruction).

**Lightmaps.** Encoded as ambient + "highlight" intensity + direction (a dominant-direction lightmap), with helper functions for blending two such samples by luminance weight.

**Dynamic light sets.** Switchable groups of lights (doors, breakable lamps, power cuts) are baked as **separate basis lightmaps/probes** and recombined at runtime with per-set weights by a blend shader; 132 sets updated in 1.47 ms. Door opening is handled as a light set too.

**Reflection probe normalization.** Bake reflection probes **divided by their own irradiance**, and at runtime multiply by the **local irradiance** at the shaded point (from lightmap or probe). A probe captured in a bright spot no longer glows in a dark corner, and the same probe works across varying lighting.

## Techniques

- DC as float + higher bands normalized by DC and bound √(2L+1), stored as SNORM.
- Band/DC bound as a non-negativity / validity check for SH.
- Fill invalid probe voxels with neighbours' normalized bands so trilinear doesn't darken.
- Geomerics linear-SH reconstruction (energy-preserving, non-negative).
- Linear SH → cone-light ZH fit: linear/DC = √3(1+cos a)/2; cheap two-sided evaluation.
- Ambient/highlight/direction lightmap encoding.
- Dynamic light sets as recombined baked bases.
- Irradiance-normalized reflection probes.

## For Render Lab

- **F1 / F2 (SH probes, direct).** Store probe SH as an FP16 DC plus RGBA8-SNORM normalized bands; halves the probe texture memory and makes the validity check free. Use the band/DC bound as the deringing/clamp test in the probe bake. Fill probes inside geometry with neighbour-averaged normalized bands so the probe volume doesn't darken at walls (complements Patry's interior mask).
- **F1 cheap mode (direct).** If an L1-only probe mode is kept for low-end, evaluate it with the Geomerics or the cone-light ZH reconstruction instead of raw L1; the two-sided variant suits B2 foliage translucency.
- **F6 (reflection probes, direct).** Irradiance normalization: divide the baked cube map by its irradiance, multiply by the local SH irradiance at the pixel. Cheap, fixes probe leaking in the street scene's shadowed areas, and pairs with Patry's relightable probes.
- **E7 festoon lights (adapted).** Light sets: bake each switchable string of festoon lights into its own SH/probe basis and blend weights at runtime, so turning lights on and off updates the bounce without a rebake. In WebGPU the recombination is a small compute pass (🧮 nicer, but a full-screen WebGL pass works for 2D/3D textures too).
- **Show: overlay (direct).** A debug view of the SH validity oracle (pixels whose probe fails the band/DC bound).

## Not applicable

- MW-specific lightmap atlas packing and bake-farm details; console texture-format choices beyond the FP16/SNORM split.
