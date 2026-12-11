# Material Advances in Call of Duty: WWII

**Source:** Danny Chan (Sledgehammer Games), SIGGRAPH 2018 Advances in Real-Time Rendering in Games course. Slides with speaker notes (108 pages), including post-course edits and errata and Q&A answers. Three topics: **normal and gloss mipmapping** (with rational-function fitting and combining detail gloss), **material surface occlusion** (cavity maps generated from normal maps, an interreflection AO model, microshadowing and cone-based specular occlusion) and a **multiscattering diffuse BRDF** fitted from Heitz's multiple-scattering microfacet simulation. The goal was a soft "magic hour" look (art direction cited *The Revenant*).

## Summary

**Gloss parameterisation.** `α = √(2 / (1 + 2^(18g)))` (Advanced Warfare used `√(2 / (2 + 2^(16g)))`): sharper highlights and α can reach 1 for the full GGX range, which the new diffuse BRDF needs.

**Normal and gloss mipmapping.** As a normal map recedes, normal variation under the pixel footprint should become gloss (NDF width); standard mipmapping flattens normals and keeps gloss, so a glossy cobblestone turns into a shimmering mirror. Following Toksvig, an **average ("shortened") normal** encodes direction and NDF width by its length. Build a table relating gloss → average length by **importance-sampling GGX** and averaging the samples (length 0.667 at gloss 0 to 0.99996 at gloss 1). Mipmapping: shorten each normal by its gloss, average (any filter), convert the result's length back to gloss, renormalise. Shortened normals filter correctly, but storing them needs ~6 significant digits, so normal (2 channels) and gloss (1 channel) are stored separately and the mip chain is precomputed. Mip 0 gloss is left as authored (normals treated as facets) to respect the artists' maps.

**Rational function fitting** (Schlick 1994): ratios of polynomials (MADs + one divide) fit rendering curves with cliffs and plateaus far better than polynomials. Fix the end points as constraints and fit the rest (FindFit, NLopt, differential evolution).

**Combining detail gloss.** Detail normal maps push their mip-level variation into a detail gloss channel, combined with the base gloss at runtime. With **reoriented normal mapping** (RNM), combining NDFs reduces to **multiplying their average-normal lengths**: `|n_s| = |n_a| · |n_b|`. A 2D LUT from that, then a symmetric rational fit:
`gloss = clamp(P/Q, 0, 1)`, `P = −0.535580 + 1.002204(x+y) − 0.223910(x²+y²) + 13.323150xy`, `Q = 1 + 8.259559(x+y) + 9.896132(x²+y²) − 22.015902xy` (terms as read from the slide; *verify against the PDF before use*).

**Material surface occlusion** (micro-geometry from normal maps; geometric AO comes from other systems):
- **Height from normal map by relaxation:** slopes `dx = −n.x/n.z`, `dy = −n.y/n.z`; Jacobi-iterate `H = ¼ Σ (neighbour height + slope)`, coarse mip first, upsampled as the initial guess for the next.
- **Occlusion from height** with GTAO run on the height map (orthographic variant) in the texture converter. Every normal-mapped surface gets an auto-generated occlusion map.
- **Reformulated AO:** standard AO treats occluded directions as black holes and darkens too much. The **interreflection model** (Stewart & Langer) assumes occluded directions emit the pixel's own outgoing diffuse radiance: `A′ = A / (1 − ρ(1 − A))` (written `A / (1 − ρ + ρA)`). Brighter, and picks up a little colour from albedo.
- **Microshadowing** of direct light: convert visibility V = A′ to an equivalent cone via Nusselt's analog, `cos θ = √(1 − V)`; shipped `vis = clamp(n·l / cos θ, 0, 1)²` ("sharp"); a hard threshold was splotchy, the linear version too soft.
- **Cone-based specular occlusion:** extend the EnvBRDF LUT (Karis 2013) with a third axis, the cone angle: integrate the BRDF rejecting samples outside the cone → 32×32×8 LUT (slice 0 = unoccluded, last = black). Overestimates occlusion for sharp lobes at grazing angles (halos on water, guns going dark), so the cone is opened ad hoc: `cos θ′ = cos θ · (1 − gloss²) · (1 − (1 − n·v)⁴)`.

**Multiscattering diffuse BRDF.** Measurements of bumpy concrete didn't match Lambert. Wanted: **flattening** for rough surfaces (grazing retroreflection, like the Moon / Oren-Nayar) and **rounding** for glossy ones (energy lost to specular darkens silhouettes). Energy-conserving Lambert via the EnvBRDF (punctual-light reciprocity) was tried but not shipped. Instead: simulate Heitz 2016 multiple scattering with GGX microfacets that are 100% Lambertian reflectors, Fresnel with implicit F0 = 0.04, over the gloss range (distributed across machines, MERL-format files viewed in BRDF Explorer), reduce to 2D BRDF slices, and — after a 15-coefficient rational fit for gloss 0 that didn't extend well to all gloss — **hand-fit**:

```
f0 = l·h + (1 − l·h)^5                          // rough foundation
f1 = (1 − 0.75(1 − n·l)^5)(1 − 0.75(1 − n·v)^5) // smooth (Disney-like)
t  = clamp(2.2g − 0.5, 0, 1)
fd = f0 + (f1 − f0)·t
fb = (34.5g² − 59g + 24.5)(l·h) · 2^(−max(73.2g − 21.2, 8.9)·√(n·h))   // retroreflective bump
fr = ρ/π · (fd + fb)
```

Character artists asked for it on skin first (softer silhouettes). Other features mentioned but not covered: residual light (the long tail beyond punctual light radii, baked), Ambient Dice, dynamic lightsets, airlights (Sun 2005 single scattering), HDR output.

## Techniques

- Gloss ↔ average-normal-length table by importance-sampling the NDF; Toksvig-style mip generation that pushes normal variance into gloss.
- Rational function fitting with end-point constraints.
- Detail gloss combination = product of average-normal lengths (RNM), as a LUT or rational fit.
- Height map from normal map by multigrid relaxation; GTAO on the height map → cavity map.
- Interreflection AO `A/(1 − ρ(1−A))`; visibility → cone `cos θ = √(1−V)`; microshadowing `clamp(n·l/cos θ)²`.
- 3D EnvBRDF LUT with a cone-angle axis for specular occlusion, with an ad hoc cone opening.
- Hand-fit multiscattering diffuse: rough/smooth blend by gloss + retroreflective bump.

## For Render Lab

1. **Specular anti-aliasing for the plaza and POM cobbles.** Render Lab's procedural cobbles and normal-mapped stone shimmer at distance like the talk's example. Add **gloss-from-normal-variance**: for the textured normal maps, precompute gloss mips with the average-normal method at load (JS, or a GPU pass); for procedural normals, the cheap runtime version — Toksvig from the length of a filtered normal, or roughness widened by `dFdx/dFdy` of the normal. Toggle **Specular AA: off / Toksvig / normal-variance mips**. Where: D5 (detail normals), A4 (wet cobbles shimmer the most). **Feasibility: direct.**
2. **D5 micro-shadowing done the WWII way.** D5 plans "AO-from-normal-map micro-shadowing"; use the full chain: height from normal map by relaxation (at load, on the GPU in a few ping-pong passes), occlusion from height with the existing GTAO shader run orthographically, **interreflection AO** `A/(1−ρ(1−A))` and **microshadowing** `clamp(n·l/cos θ)²`. **Feasibility: direct.**
3. **F5 specular occlusion: a cone-angle EnvBRDF LUT.** F5 plans specular occlusion from GTAO's cone; WWII's 32×32×8 LUT (integrate GGX rejecting samples outside the cone, generated at startup) plus their grazing/gloss cone-opening fix is a concrete implementation, and the halo-on-water failure case is worth a note for A2's shoreline. **Feasibility: direct.**
4. **Apply the interreflection AO model everywhere AO is used** (GTAO, top-down world occlusion, probe AO): one line, removes the "too dark" look on pale stone. Overlaps F5's self-bounce term (`albedo·Iz·(1 − n·nv)/2`); expose as **AO model: classic / interreflection**. **Feasibility: direct.**
5. **G1 diffuse selector gains "WWII multiscattering diffuse".** G1 plans a Lambert / multiscattering diffuse toggle; add Chan's hand-fit as a third option on the PBR chart (rough row flattens and brightens at grazing, glossy row rounds). Cheap ALU, no LUT. **Feasibility: direct.**
6. **Detail gloss combination** for D5's detail normals: when a detail normal map fades in, combine its mip-gloss with base roughness by the average-length product (`|n_a|·|n_b|`), via a tiny LUT. **Feasibility: direct.**
7. **Residual light** (note): E7's festoon lights and the plaza lamps at night could add a long-tail term beyond their cut-off radius into the F probe grid — the talk only mentions it. Low priority.

## Not applicable

- The offline infrastructure (distributed BRDF simulation, MERL files, BRDF Explorer, HLSL-in-texture-converter wrapper): Render Lab uses the shipped fits directly.
- Ambient Dice, dynamic lightsets, lightmaps: baked-lighting systems Render Lab doesn't have.
- HDR TV output (PQ): browsers expose HDR canvas only experimentally.
