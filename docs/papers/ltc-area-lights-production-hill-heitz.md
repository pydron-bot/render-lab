# Real-Time Area Lighting: a Journey from Research to Production

**Source:** Stephen Hill (Ubisoft) & Eric Heitz (Unity), SIGGRAPH 2016 Advances in Real-Time Rendering in Games course (*s2016_ltc_rnd*). Slides with speaker notes (111 pages). Covers the LTC paper (Heitz, Dupuy, Hill, Neubelt 2016) at a high level, then the **implementation problems** found shipping it: edge-integral precision, LUT parameterisation, horizon clipping, textured lights.

Related: [Multiscattering BRDF & area lights (McAuley)](multiscattering-brdf-area-lights-mcauley.md) builds on this; [Ratio-estimator soft shadows](ratio-estimator-soft-shadows-heitz-hill-mcguire.md) (2018) answers its "area light shadows" open problem.

## Summary

**Problem.** Shading with a polygonal light means integrating the BRDF over a spherical polygon. Closed forms exist only for simple distributions (uniform sphere → solid angle by Girard's theorem; clamped cosine → irradiance/form factor, Lambert 1760). Monte Carlo is too slow or noisy for real time. Required: all roughnesses, anisotropy (stretched grazing highlights).

**Linearly Transformed Cosines.** Apply a 3×3 matrix M to a clamped cosine: uniform x/y scale = roughness, different scales = anisotropy, the bottom-left term = skew; arbitrary M gives many shapes. Fit M per (roughness, view angle) to GGX offline and tabulate (~80 KB). At runtime transform the polygon by **M⁻¹** into "cosine space", where the integral is Lambert's form factor, computed as a **sum of edge integrals** (Stokes): per edge, arc angle × the edge's perpendicular dotted with the normal.

**Implementation fixes.**
1. **Precision of `acos`.** Bright lights on smooth receivers showed ringing: shader `acos` is a sqrt + cubic approximation, not accurate enough for edge integrals. Fix: fit **θ/sin θ** as a cubic **rational** function of cos θ (offline, against accurate acos), only over [0, π/2]; error ~1e-5 and it saves a `sin`. Diffuse can use a cheaper quadratic.
2. **Matrix normalisation.** Dividing M by m22 to fit 4 components in one texture made the remaining terms vary wildly over the (roughness, view) domain and interpolate badly (blobby, banded highlights). Storing the **unnormalised** components is smoother (maybe < 16 bits) and lets the table be indexed by cos θ instead of θ (no `acos`). Lesson: visualise the tabulated data, not only the fitted lobes.
3. **Horizon clipping** (polygon clipped to the upper hemisphere: branchy, 3–5 edges) is replaced by the **vector form factor** F (edge integrals without the dot with n): |F| is the polygon's form factor in direction F. Replace the polygon by a **proxy sphere** with the same form factor (angular extent `asin(√|F|)`, elevation `dot(n, normalize(F))`) and look up a **horizon-clipped sphere form factor** (Snyder 1996) in a 2D LUT — or a crude analytic approximation. Close to exact; no clipping. Credit to Brian Karis.
4. **Textured lights:** look up the prefiltered texture along **F** (always hits the polygon), removing the border padding the paper needed.

Cost: diffuse + specular 0.9 ms on PS4 at 1080p. Open problem: **area light shadows**.

## Techniques

- LTC: tabulated M⁻¹ per roughness/view, edge-integral form factor in cosine space.
- Rational fit of θ/sin θ for edge integrals.
- Unnormalised LTC matrix storage; cos θ parameterisation.
- Vector form factor + horizon-clipped proxy sphere instead of polygon clipping.
- Texture lookup along F.

## For Render Lab

three.js's `RectAreaLight` path already uses this production version (`LTC_EdgeVectorFormFactor` with the θ/sin θ fit and `LTC_ClippedSphereFormFactor`), so E6 starts from it.

- **E6 (direct).** Add the missing pieces: **textured area lights** (the shop window lit by a prefiltered image of its own interior, the D8 interior map), sampling the mip chain along the vector form factor F. **Disk and line lights** (Heitz & Hill 2017) for the neon tube and lamp globes reuse the same edge-integral code. A **Show: LTC lobe** overlay drawing the fitted lobe and the transformed polygon for the pixel under the cursor is a good teaching view.
- **E6 shadows.** This talk leaves shadows open; the ratio estimator (already in E6) is the answer.
- **Lesson for any LUT in the plan** (DFG, cone-angle EnvBRDF in F5, the sphere-clipping LUT): plot the table itself, and store components that vary smoothly.

## Not applicable

- PS4 clipping micro-benchmarks.
