# Rendering Rapids in Uncharted 4

**Source:** Carlos Gonzalez-Ochoa (Naughty Dog), SIGGRAPH 2016 Advances in Real-Time Rendering in Games course. Slides with sparse text (86 pages), no notes; much is video. River and ocean geometry for U4: **wave particles advected by a flow map**, **CDLOD** meshing for river patches, object and particle deformation, and the Houdini-to-control-map production pipeline.

Related: [Crest 2017](crest-ocean-2017-bowles.md) compares its meshing to this; [Horizon FW water](horizon-fw-water-malan.md) also bakes Houdini sims into control data.

## Summary

**Goals:** PS3 → PS4; oceans and rivers in all conditions from calm to rapids; high-quality shading and geometric detail; interaction with vehicles and FX. Prior river rendering mostly used flow shaders on flat geometry; PBF-style simulation is too expensive.

**Rapids phenomena:** chaotic but rhythmic, roughly repetitive, standing and backward waves, small waves on large ones. Ocean techniques sum many global waves; rivers need the same waves applied **locally**. So: take **wave particles** (Yuksel et al.; used in U3) baked into a **tileable displacement grid** (32×32 in game; also normals and strain), use several grids at different scales (4 grids × 2 sizes for oceans) — fewer frequencies than FFT but easier artist control — and **advect them with a flow map**: the classic flow-shader trick of two phases offset by half a period, each moving the grids along the flow direction, cross-faded with a triangle wave (pseudo-code on slide), plus a height map and **amplitude maps** modulating regions.

**Mesh.** Projected grids alias unless very dense (2–3 px triangles); U3's irregular geometric clipmaps suited PS3 but not PS4 and lacked geomorphing. Requirements: vertex stability across LOD switches regardless of camera rotation (crucial for big waves), GPU-friendly, bounded and unbounded water. **CDLOD** (Strugar 2010): a quadtree of distance bands with geomorphing in the transition area. For rivers: start from fixed base quads from the river geometry, pick their LOD by extent, cull with the height-map bounding box, subdivide by camera xz, displace by height map + waves.

**Deformation.** Vehicles: per intersecting quad, displace vertices by a mask in the object's bounding box. FX particles render into a camera-centred top-down **offset buffer** (RGB) projected onto the water vertices. Pipeline costs for a full-screen ocean: particles 0.1–0.3, offset buffer ~0.2, mesh generation/evaluation < 4 (mixed with async), object queries < 0.3, waves ~0.8, render ~3 ms. TAA needs positions for current and previous frame (see Xu's talk).

**Production.** Maya geometry → Houdini FLIP simulation → artist curves and runtime parameters → control maps: flow (direction + speed, with amplitude encoded), 16-bit 2-channel height map, alpha mask, normal map, wave modulation map.

## Techniques

- Wave particle displacement grids at multiple scales, advected by a flow map with two cross-faded phases.
- Amplitude / wave modulation maps for local control.
- CDLOD meshing of river base quads with geomorphing.
- Top-down particle offset buffer and vehicle masks for deformation.
- Houdini sim → baked control maps (flow, height, mask, normal).

## For Render Lab

- **New water item: a stream (adapted).** Render Lab has a lake; a small **stream or overflow channel** feeding it is where this talk applies: a flow map (painted or derived from the terrain slope in `topdown.ts`) advecting tileable displacement + normal grids with the two-phase cross-fade, amplitude map for rapids near rocks, drawn on a CDLOD-subdivided strip. All vertex/fragment work: **direct**. Fits as an optional A2 extension ("A2b stream"); SSR on sloped water then follows from A1's water-in-depth note.
- **A3 / E3 (direct).** The **top-down offset buffer** for FX deformation is the same camera-centred stamp map as A3's wake and E10's snow; splash particles can write into it.
- **A2 motion vectors.** Water vertices need previous-frame positions for the reprojecting TAA (I5): evaluate the cascades at the previous time.

## Not applicable

- Houdini FLIP pipeline, ocean-scale content.
