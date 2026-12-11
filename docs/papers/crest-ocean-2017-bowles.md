# Crest: Novel Ocean Rendering Techniques in an Open Source Framework (2017)

**Source:** Huw Bowles, Daniel Zimmermann, Chino Noris, Beibei Wang, SIGGRAPH 2017 Advances in Real-Time Rendering in Games course. Slides with sparse text (100 pages, appendices included), no notes. The original Crest talk: **CDClipmap** meshing, a **GPU shape pipeline** of nested displacement render targets, foam from the displacement Jacobian, and **depth peeling** for water volumes.

Related: [Crest multi-resolution water (2019)](crest-multires-water-bowles.md) is the follow-up that A2 is based on; [Uncharted 4 rapids](rapids-uncharted4-gonzalez-ochoa.md) is the CDLOD comparison it cites.

## Summary

**Meshing goals:** few vertices, detail near the viewer, stable (no swimming, no pops), any viewpoint. **Geometry clipmaps** (Losasso & Hoppe) place rings around the viewer with vertices snapped to a world grid, but need stitching (or overlaps à la McGuire, which waste geometry, z-fight and break transparency). **CDClipmaps** combine clipmap rings with **continuous-detail** transitions: each ring's outer vertices geomorph toward the next LOD so no stitching or overlap is needed; ring layout uses **taxicab** distance (vs CDLOD's Euclidean quadtree), with a sphere offset for placement; horizontal scale chosen so LODs line up. Compared with CDLOD (quadtree, skirts, no shape link, minimal CPU), CDClipmaps tie geometry LODs to shape textures 1:1.

**Shape pipeline.** Nested **displacement render targets** whose position, size and resolution match the geometry LOD rings 1:1; geometry LOD transitions also interpolate between shape textures. Anything can render into them as quads with shape shaders: Gerstner waves (each drawn and blended individually), FFT, wave particles, baked flipbooks, a **2D wave equation** or shallow-water sim (Müller GDC 2008), an animated character (Surf's Up-style wave rig driven from Maya), procedural shapes, droplets. Multi-scale normal maps match the LODs.

**Foam** from the displacement's **Jacobian determinant** (> 1 stretch, < 1 squash, < 0 overlap = breaking), optionally a **persistent foam buffer** with exponential fade in the same nested layout; shading thresholds the amount into underwater (bluish additive) and surface white-water foam with a black-point fade.

**Depth peeling** for correct paths through the water volume (looking through several wave surfaces, underwater lens): a cheap pre-pass initialises depth and a front-facing (inside/outside) flag; each peel renders the next layer's colour, the absorption between layers and the inside flag, merged by a full-screen pass; stencil marks occluded pixels; the scene is combined using the rear-most depth with absorption/scattering and underwater post (caustics); the front-most layer is drawn last with refraction. 5 layers at 720p on a GTX 980M ≈ 3.7 ms (0.45 ms per layer). Shape + meshing < 1 ms (6 LODs, 128² verts/texels). Appendices: projected grids need 1–3 px triangles to avoid aliasing; local water (rivers) by culling volumes and pushing verts down outside the shape.

## Techniques

- CDClipmaps: camera-centred rings with continuous geomorphed transitions and world-snapped vertices.
- Nested shape render targets matched to geometry LODs; pluggable shape sources incl. wave-equation sims.
- Jacobian-determinant foam, optional persistent buffer.
- Depth-peeled water volume rendering with absorption between layers.

## For Render Lab

- **A2 geometry (direct).** CDClipmaps are the precise form of A2's "camera-centred LOD rings with morphed seams": geomorph each ring's outer band toward the next level and match ring scale to the cascade textures, so mesh LOD and wave cascade LOD transition together. 
- **A2 foam (direct).** Foam from the **Jacobian determinant** of the cascade displacement (where crests pinch), plus an optional persistent foam target with exponential fade — complements shallow-water shore foam.
- **A3 (direct).** Confirms the wave-equation sim as one more shape source rendered into the same cascade targets.
- **Depth peeling (adapted, not planned for the lake).** Only needed for looking through several water surfaces or an underwater camera; the lake view rarely does. Note as an option if an underwater mode is ever added.

## Not applicable

- Unity-specific implementation, ocean-scale spectra.
