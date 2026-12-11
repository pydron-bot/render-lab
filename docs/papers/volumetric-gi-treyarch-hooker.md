# Volumetric Global Illumination at Treyarch

**Source:** JT Hooker (Treyarch), SIGGRAPH 2016 Advances in Real-Time Rendering in Games course (Call of Duty: Black Ops III). Slides only (81 pages), little text and no notes; formulas and code were on slides with text. GI stored in **volume textures** baked by **reprojecting reflection probes**, encoded as an **ambient cube**, clipped by artist-authored **convex volumes**, plus reflection-probe tricks.

Related: [CoD MW precomputed lighting (Sloan)](precomputed-lighting-cod-mw-sloan-silvennoinen.md) and [CoD hemispherical lighting](cod-hemispherical-lighting.md) are later Activision work on the same problem; [Ghost of Tsushima](ghost-of-tsushima-lighting-patry.md) uses a similar interior/exterior idea.

## Summary

**Why not lightmaps:** poor on detailed or intersecting geometry, nothing for dynamic objects, slow software bakes, results not visible in the editor. The deferred renderer already had reflection probes, whose **lowest mip is diffuse irradiance** — real-time IBL — but a probe only sees from one point: occlusion is wrong, and surfaces it can't see look shadowed.

**Irradiance volume baked from probes.** Rendering a probe per voxel would take ~10 days (138 volumes × 40 voxels × 6 faces at 60 fps). Instead each voxel **reprojects existing reflection probes** (Unstructured Lumigraph-style): 4096 rays per voxel, the 15 nearest probes considered (sorted by distance), each ray's hit validated against the probe's depth pyramid; the solid angle of the voxel's sample as seen from the probe picks the **mip** (formula on slide: compensate for cube-map shape, solid angle per sample `4π/numSamples`, probe-side solid angle, resolution → `mip = mipCount − log2(cubeRes)`). Missed rays are in-painted. Hardware rendering, re-render to get bounces; ray-trace and reproject only once.

**Encoding.** Flat colour, ambient/highlight/direction and L2 SH were considered; shipped the **ambient cube** (Half-Life 2, 6 colours), BC6H, as three volume textures (±X, ±Y, ±Z packed). Evaluation is 3 trilinear fetches weighted by normal²: `c = X·n.x² + Y·n.y² + Z·n.z²` (sign selecting the face per axis).

**Leaking.** Normal-biased trilinear (Quantum Break) wasn't reliable enough; per-voxel planes or SDFs gave bad artefacts. **Solve with shaping:** artists click-to-size boxes that auto-parent, **multiface convex volumes** (add/remove faces, drag/cut/slice/rotate), **CSG subtract**, and a two-level override priority. Runtime: cull volumes per tile by AABB, per pixel compute attenuation of each volume from **groups of six planes** with the feather width pre-divided into the plane (`saturate(dot(plane.xyz, pos) + plane.w)` multiplied over the group; groups combined, subtractive groups `max`'d), sample its ambient cube, blend volumes. (Why not k-DOPs: slab pairs, considered.) Other fixes: **smart voxel centres** moved out of geometry, invalidating voxels near geometry, empty-space skipping, volume smoothing for seams; debug views for volume blending and overdraw per tile.

**Reflections.** Parallax-corrected **reflection planes** (Lagarde 2012), with parallax correction **faded out with roughness** by pushing the intersection plane out: `minDist = saturate((mip − 2.5)/(numMips − 2.5))·100; dist = max(|dist|, minDist)`. **Reflection brightness correction** (Lazarov 2013): estimate the maximum specular brightness that diffuse GI at this point could have produced (an empirical fit in mip and N·V times diffuse GI luminance) and compress the probe sample against it: `refl = sample · adj/(adj + lum(sample))` — darkens probes in dim places.

**Results.** As good or better than lightmaps, < 2 ms for reflections + GI, works on all geometry, incremental in-editor bakes, moving/changing GI, loose coupling of light and geometry. Cons: setup time, training, resolution vs memory, beefy dev machines (48 GB RAM).

## Techniques

- Irradiance volumes baked by reprojecting reflection probes with depth validation and solid-angle mip selection.
- Ambient cube in 3 BC6H volume textures, normal²-weighted evaluation.
- Artist convex/CSG GI volumes with plane-group attenuation and feathering.
- Smart voxel centres, invalidation near geometry, volume smoothing.
- Roughness-faded parallax correction; diffuse-driven reflection brightness correction.

## For Render Lab

- **F1 cheap mode / F2 (direct).** Two ideas for the probe grid: (1) **bake the grid from the existing probe(s) by reprojection** instead of capturing at every probe — Render Lab already captures a plaza reflection probe in `probe.ts`; a few more probes plus depth-validated reprojection fill a voxel grid quickly. (2) An **ambient cube** encoding mode (6 colours, 3 fetches, normal²-weighted) beside L2 SH: cheap and robust, a good Phone-preset option. **GI encoding: SH L2 / ambient cube**.
- **F2 leak control (direct).** Add Treyarch's **artist convex volumes**: a couple of hand-placed boxes (colonnade interior, under the bandstand) as plane groups with feathering, attenuating the exterior grid and blending to an interior grid — the most reliable leak fix for a small authored scene, alongside Ghost's interior mask and Chebyshev depth. **Show: GI volumes**.
- **F6 (direct).** **Roughness-faded parallax correction** for the plaza probe, and **reflection brightness correction** from diffuse GI as a third normalisation option next to Sloan's irradiance ratio. Both are a few lines.
- **F7.** Debug: volume blending / overdraw per tile.

## Not applicable

- Bake farm scale, editor tooling details beyond the volume shapes.
