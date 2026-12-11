# Precomputed Lighting in Call of Duty: Infinite Warfare

**Source:** Michał Iwanicki & Peter-Pike Sloan (Activision), SIGGRAPH 2017 Advances in Real-Time Rendering in Games course. Slides with full speaker notes (112 pages). Indirect lighting at 60 Hz as **lightmaps** (AHD) on large structural geometry and **probe lighting** for everything else, with **decoupled per-vertex visibility** (scaled cones) and **multi-probe interpolation** per object; a tetrahedral **light grid** for dynamic objects; the **AHD** fit and an SH **de-ringing** algorithm.

Related: [CoD MW precomputed lighting (2020)](precomputed-lighting-cod-mw-sloan-silvennoinen.md) is the follow-up; [Neural light grid](neural-light-grid.md) (Iwanicki et al. 2024) continues the probe-weighting line; [Treyarch volumetric GI](volumetric-gi-treyarch-hooker.md) is the sibling studio's approach.

## Summary

**Lightmaps** only on big structural geometry: simple, fast, memory ∝ area. **AHD** (ambient + highlight colour + direction) per texel, direction in tangent space with hemi-octahedral encoding, colours BC6H (artists could disable compression per map). Small, bushy, volumetric geometry lightmaps poorly; per-vertex lighting looked good but cost a second vertex stream per instance; one probe per object was cheap but flat.

**Decoupled visibility and lighting.** In the distant-light rendering equation, lighting is smooth spatially and directionally; **visibility** changes fast. Separate them: **visibility per vertex, shared by all instances** (baked once at import), **lighting** unique per instance but at a low spatial rate.
- **Visibility as a scaled cone** per vertex: axis (least-occluded direction), angle (width of the unoccluded hemisphere part), scale 0–1 (for scattered occlusion, a wide cone scaled down rather than a narrow one). Baked as order-4 SH from uniform surface samples (validated, inpainted, smoothed), then fitted: axis = optimal linear direction, angle by a 1D non-linear solve, scale = ratio of visibility integrated over the cone to the cone over itself. Shorter rays for enterable interiors; movable parts baked separately; skinned meshes in bind pose with shorter rays (armpits).
- **Lighting at multiple points per object** rather than one probe or irradiance gradients: count by object size, positions by **k-means** over surface samples; the covariance eigenvalues choose 1D (line, 2 nearest), 2D (planar Delaunay triangles) or 3D (tetrahedra) interpolation; per vertex, probe indices + weights in 2×4 bytes (shared by instances). Skinned objects can attach sample points to bones.
- **Runtime:** gather sample points of visible objects (baked for static, light grid for dynamic), the **vertex shader** interpolates lighting, multiplies by self-visibility, converts to **AHD** for the pixel shader (`a + h·n·l`). SH × SH isn't component-wise; first done by rotating lighting into the cone frame (cone = ZH), then cheaper **mixed-order products** (order-3 DC dot product, order-2 × order-3 for the rest). VS latency matters on GCN (stalls the rasteriser); scalar loads for probe data instead of 3D textures.

**Light grid** for dynamic objects, volumetrics, VFX and decals (tens of thousands of lookups per frame, not per pixel). Random probes + Delaunay gave long skinny tets and temporal artefacts, so: voxelize artist volumes coarsely into regular cells, **subdivide** (Schaefer: tet → 4 tets + octahedron; octahedron → 6 octahedra + 8 tets), neighbours at most one level apart, refined near geometry, navmesh and regions of interest; compute lighting at the finest level, then re-subdivide top-down by **interpolation error** and importance; re-mesh into tets. Per probe a **triangular depth map** toward the opposite face (15 values × 8 bits in 4 dwords, barycentric-indexed) limits leaks. Runtime: async, start from last frame's tet, walk by barycentrics, interpolate with visibility; slight temporal filtering; ~100k probes, ~60 MB, 0.2–0.4 ms async.

**Lightmap bases.** Compared SH3, linear SH (rings, flat), H-basis (flatter, rings; de-ringed loses contrast), and a new **eigenbasis** family (eigenvectors of the hemisphere Gram matrix: 3 or 4 functions beat H-basis). Chose **AHD**: cheap, high-contrast with normal maps (lighters liked it), but one direction struggles with multi-coloured bounce. **AHD fit:** preserve scalar irradiance along the normal (no normal map case), force non-negative colours; the constraint's null space (SVD, pseudo-inverse minimum-norm point) leaves a 1D family; minimise hemisphere squared error along it (closed form); with non-negativity, the answer is the unconstrained minimum or one of the two boundary points (ambient 0 or highlight 0). Optional filtering of the direction where direct lights make it change quickly.

**SH de-ringing** (visibility multiplies make ringing worse): window as little as possible so the cosine-convolved function stays **strictly positive**, same window for all colour channels (most conservative). Fast conservative minimum of quadratic SH: rotate so the linear part is a ZH (minimum of a 1D quadratic), treat each |m| pair as a rotation of one shape with magnitude `√(b0² + b1²)` (|m| = 2 worst case at x = y; |m| = 1 by Newton), binary search over a window family from none to a windowed-Lanczos delta that's positive everywhere. Extra windowing on direct lights before adding them (positive rings). Preserves directionality better than the old global window.

**Baking** static models: importance-sample candidate points by self-visibility, invalidate buried ones per instance with feeler rays, solve least-squares for probe coefficients that, interpolated and multiplied by self-vis, match the samples; **angular regularisation** (squared spherical Laplacian) found by exponential search against an oracle: DC ≥ 0 and linear/DC energy below a delta function's. Light grid solved similarly with a fixed spatial regulariser. Lessons: split visibility from incident radiance; heavy sparse representations + light dense ones; least squares needs regularisation.

## Techniques

- AHD lightmaps with constrained, non-negative least-squares fit.
- Per-vertex scaled-cone visibility shared across instances.
- Multi-probe per-object lighting with k-means points and eigenvalue-chosen 1D/2D/3D interpolation.
- Mixed-order SH products for visibility × lighting.
- Tetrahedral light grid from regular subdivision + error-driven refinement; per-probe triangular depth maps; tet walking.
- Conservative SH minimum and minimal windowing for de-ringing.
- Regularised least-squares bakes with a DC/linear-ratio oracle.

## For Render Lab

- **F1 / F5 (direct).** **Per-vertex scaled-cone visibility** for the static props (columns, benches, rocks, the boat), baked at startup in a worker (a few hundred rays per vertex against the scene's simple shapes, or F8's SDF later) and **shared by instances**. Multiply the F1 probe SH by the cone (ZH in the cone frame) in the vertex shader → per-vertex AHD → pixel `a + h·n·l`. Gives spatially varying, occluded ambient on instanced props without per-instance bakes, and pairs with GTAO for fine detail. **Probe lighting: per-object / per-vertex cone visibility**.
- **F1 multi-probe objects (direct).** For large objects (the bandstand, the boat) sample the F1 grid at a few k-means points and interpolate per vertex instead of per pixel 8-probe trilinear — cheaper on the Phone preset.
- **F2 (adapted).** The **triangular depth map** per probe is the tet-mesh version of Chebyshev depth; note it if F1 ever moves to a tetrahedral layout (not planned: the regular grid is simpler).
- **F1 storage (direct).** Use the **de-ringing algorithm** (minimal positive window, same for all channels) for probe SH — more precise than global windowing; and AHD as the per-vertex/per-pixel transport format.
- **D (lightmaps not planned):** AHD with the constrained fit would be the format if the plaza ever got baked lighting; note only.

## Not applicable

- GCN vertex-shader latency details, 60 MB light grids, ship interiors.
