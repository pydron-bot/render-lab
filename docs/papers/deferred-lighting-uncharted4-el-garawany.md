# Deferred Lighting in Uncharted 4

**Source:** Ramy El Garawany (Naughty Dog), SIGGRAPH 2016 Advances in Real-Time Rendering in Games course (*s16_ramy_final*). Slides with some text (51 pages), no notes. Two topics: a **fully deferred** pipeline with a packed G-buffer and **tile classification** that picks a shader per 16×16 tile from the material mask; and **directional specular occlusion** from intersecting the reflection cone with a baked **bent cone**.

Related: [Uncharted 4 TAA (Xu)](temporal-aa-uncharted4-xu.md) and [volumetric materials](uncharted4-volumetric-materials-jiang.md) are companion talks; [CoD WWII](cod-wwii-materials-chan.md) and [CoD hemispherical lighting](cod-hemispherical-lighting.md) do cone-based specular occlusion too.

## Summary

**Why deferred.** Many screen-space effects need material data (particles, decals, SSR, cubemaps, indirect shadows). A "cheap" G-buffer + forward geometry pass was tried, but geometry passes are expensive with dense meshes, and forward lighting's register pressure slows them further → **fully deferred**.

**G-buffer.** Two 16-bit-per-channel unsigned RGBA buffers with heavy bit packing (GCN packing intrinsics), constantly rebalanced in production: colour, specular, normal (with extra bits), roughness, IBL parent flag; ambient translucency, sun shadow (high/low), specular occlusion, heightmap shadowing, metallic, **dominant indirect direction** (XY), AO, extra material mask, sheen, thin-wall translucency. An **optional third G-buffer** is interpreted per material type (fabric, hair, skin, silk — mutually exclusive per pixel, enforced in authoring), and neither written nor read otherwise.

**Tile classification.** The deferred shader bloats (skin, fabric, plants, metal, hair, every light type). Store a **material mask** (a bitmask of used shader features, 12 bits compressed to 8 using mutual exclusivity). In async compute, per **16×16 tile**, OR-reduce the masks and index a **precomputed table** of the simplest shader supporting all features present; atomically append the tile to that shader's list, whose counter doubles as the `DispatchIndirect` count. A second **branchless** table is used when every pixel in the tile has the same mask (removes the feature branches entirely and enables compiler optimisation). Worst-case cutscene: 4.0 ms uber shader → 3.4 ms (best shader per tile) → 2.7 ms (branchless): −30%. Average gains 20–30% from picking shaders, another 10–20% from branchless. Adding complexity to one material (silk) no longer costs the rest. Could go further by splitting light types too.

**Specular occlusion.** Cubemaps ignore local occlusion; more cubemaps aren't always possible; a scalar AO-based specular occlusion (Frostbite) has no directionality. U4 bakes per-vertex/texel **bent cones** (direction of least occlusion and its angle, from rays shorter than a distance, Klehm 2011) offline. The **reflection cone** angle is a simple fit to 90% of the GGX lobe energy (Drobot's idea for Phong/GGX). Occlusion = **solid angle of the intersection of the two cones ÷ solid angle of the reflection cone**, using the intersecting spherical caps formula (Mazonka 2012) with a LUT for the segment solid angle (code on slide). Very occluded samples fall back to directional-lightmap specular (keeps energy, loses detail). Costly (disabled on some levels), static geometry only (dynamic objects use the scalar method), not physically based, but fixes many leaks.

## Techniques

- Packed 2×RGBA16 G-buffer + optional per-material-type third buffer.
- Material-mask tile classification → per-tile shader permutation via indirect dispatch; branchless table for uniform tiles.
- Directional specular occlusion: baked bent cone ∩ GGX reflection cone, cap-intersection solid angle LUT.

## For Render Lab

- **F5 specular occlusion (direct).** Use the **cone ∩ cone** formulation for specular occlusion: GTAO's bent normal + cone (or a baked bent cone on static props) against a GGX reflection cone at 90% energy, with the cap-intersection solid angle from a small LUT. Sits beside WWII's cone-angle EnvBRDF LUT as **Specular occlusion: scalar / cone intersection / cone EnvBRDF**.
- **H4 VBuffer scene / material complexity (adapted).** Tile classification is the same idea as Nanite's material tiles: in the H4 demo, classify 16×16 tiles by an OR of material feature bits and draw each tile with the simplest shader variant (a full-screen pass per variant with tiles culled in the vertex shader in WebGL; indirect dispatch after the port). **Show: tile shader** colours tiles by chosen variant. In the main forward renderer, the Batch 0 feature layer already does per-material specialisation.
- **Dominant indirect direction (note):** storing a dominant direction alongside ambient is what F1's "highlight + direction" encodings do; no new item.

## Not applicable

- G-buffer bit budgets for PS4, GDS atomics.
