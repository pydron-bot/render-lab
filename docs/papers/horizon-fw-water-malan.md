# Rendering Water in Horizon Forbidden West

**Source:** Hugh Malan (Guerrilla), SIGGRAPH 2022 Advances in Real-Time Rendering in Games course. Slides with speaker notes. Despite the title, the talk is almost entirely about **wave shape**: **overhanging breaking waves** made by sweeping a baked **animated cross-section** along artist-authored wavefronts, plus **animated 2D deformation volumes** for river effects (standing waves, eddies, waterfall impacts). Shading, waterfalls and underwater are not covered.

Related: [Crest (Bowles)](crest-multires-water-bowles.md) is the wave-cascade water A2 is based on; [Doom Eternal](doom-eternal-rendering-geffroy-gneiting-wang.md) and [Far Cry 5](far-cry-5-open-world-mcauley.md) cover water's place in the frame.

## Summary

**Idea.** Real-time sims can't make the art-directed breaking waves, so **bake a local Houdini sim and instance it** (inspired by Yuksel's wave particles), bending it to any coastline. The curling part of a breaking wave is roughly a **constant cross-section translating along the wavefront**, so one animated 2D cross-section is enough.

**Cross-section bake.** Each frame's cross-section is stored as an **XYZ offset from a flat surface** (one row of RGB pixels); stacking frames makes a single 2D **deformation texture** (U = back-to-front across the wave, V = animation time). The animation was finally hand-animated (sim extraction needed too much cleanup) and must **end flat** so the deformation can fade out cleanly. The inner loop of the tube is kept, which stretches the curve and the triangles a lot, because players can see inside it. Companion textures: **partial derivatives** of the offset (for tangent/binormal → normal mapping), a **UV correction** map (vertices bunch at sharp edges), and artist data (foam, relative height, deformation strength) passed in vertex colour. **One** breaking-wave deformation serves the whole game.

**Runtime.** A **compute shader generates the water vertex buffer**. Inputs are rows of quads along each wavefront (four corners plus the animation parameter on each side). Each vertex finds the quads containing it; the across-quad coordinate is U, the along-quad interpolated animation parameter is V; the sampled offset is rotated into the quad's frame; overlapping displacements are blended. Stretching ×2–3 needs very fine tessellation near wavefronts (raised late in the project, lowered elsewhere to pay for it).

**Wavefront tools.** All artist-driven (art direction and gameplay changes), baked to tile data and streamed. **Shape curves** (red) are wavefronts at one moment; **guide curves** give the wavefront ends and connectivity; these map to an axis-aligned (time × transverse distance) domain where a numeric relaxation solves each shape curve's time and each guide curve's distance. Position at any (s, t) is a **Coons patch** of the four enclosing curves, `C = Lc + Ld − B` (two ruled surfaces minus the bilinear corner blend); non-rectangular cells are cut with dummy edges. **Animation curves** (rainbow-coloured, green where breaking starts) set the animation parameter where paths cross them, so artists place exactly where each wave breaks; a diagonal curve makes the break peel along the wave. Everything is baked to a grid of (time, distance) → position + animation parameter. Several wavefronts share the data at different times; a **variation texture** (one row per wavefront) scales deformation strength to cut **gaps** where the wave doesn't break (lowering the animation parameter instead would show every intermediate shape).

**Animated 2D regions.** For rivers, a 3D **deformation volume** (XYZ offset per texel, 128 layers in time) baked from Houdini. Arbitrary sim topology (droplets, separate pieces) is mapped onto a single sheet by **shrinkwrap**: implicit surface + potential field, a hemisphere's vertices moved in along field lines; closest-point fields leave concavities unreachable, so a **Coulomb (electric-field) potential** was used, whose field lines never cross. A Houdini-scattered library of these drives all waterfall impacts.

**Future work.** Not enough triangles: splashes toned down to hide polygon edges, river deformations kept flat, foam (vertex colour) pops because features can't be smaller than triangles; ideally one vertex per pixel (splats?). Better surface foam, perhaps baking Weta's guided bubbles/wet foam approach.

## Techniques

- Baked animated cross-section (2D offset texture) swept along wavefronts.
- Derivative and UV-correction companion textures for normals and UVs on heavily deformed meshes.
- Compute-generated vertex buffer: per-vertex quad lookup, rotate and blend offsets.
- Artist wave tools: shape/guide curves on a (time × distance) domain, Coons-patch interpolation, animation curves for break position, per-wavefront variation texture for gaps.
- Flipbook 3D deformation volumes for local animated effects, Coulomb-field shrinkwrap to a single sheet.

## For Render Lab

The lake in Render Lab is wind chop with no beach, so breaking surf isn't a fit as a whole. The pieces that are:

- **A2 shore (adapted).** A small **shoreline swash** effect at the lake's beach: one hand-animated cross-section texture (a gentle spilling ripple that ends flat, no curl), swept along a few wavefront curves that follow the shoreline, each wavefront a row of quads. Displace in the water vertex shader (WebGL 2) or a compute pass writing the vertex buffer (🧮 cleaner under WebGPU). Variation texture for gaps. Ties foam to the animation parameter. Optional; lower priority than the cascades.
- **A2 normals.** If the water mesh is displaced by any baked offset, bake the offset's derivatives alongside it and build the tangent frame from them rather than finite differences in the shader — same as Malan's derivative texture.
- **A3 wake / D4 decals (adapted).** The **flipbook deformation volume** idea for local animated water features: a stamped, looping 3D texture (e.g. 64×64×32 frames) for the boat's bow wave or a ripple ring under a waterfall/fountain in the plaza. Cheaper than more wave-equation sim area; procedural content instead of Houdini.
- **Coons patch** is a handy tool for any artist-curve-driven surface (wavefronts, river ribbons, the D4 highway spline decal) — no action now.

## Not applicable

- Houdini bake pipeline, Coulomb shrinkwrap tool, world-streamed wave tiles, the scale of tessellation needed for overhangs.
