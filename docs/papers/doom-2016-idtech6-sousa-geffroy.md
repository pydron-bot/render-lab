# The Devil is in the Details: idTech 666

**Source:** Tiago Sousa & Jean Geffroy (id Software), SIGGRAPH 2016 Advances in Real-Time Rendering in Games course (*Siggraph2016_idTech6*). 58 slides, **no speaker notes**, and the text is in images; this summary was read from rendered slides. Speaker names come from Doom Eternal's and HDRP's references to "[Sousa 2016]"; they are not printed in the deck text (*inferred*). DOOM (2016)'s renderer: **clustered forward** lighting, decals and shading, shadow caching, **decoupled particle lighting**, GCN data-fetch optimisation, dynamic resolution and async compute.

Related: [Doom Eternal](doom-eternal-rendering-geffroy-gneiting-wang.md) is the follow-up; [HDRP](unity-hdrp-unified-rendering-lagarde-golubev.md) the contemporary tiled/clustered alternative; [idTech 8 GI](idtech8-global-illumination-sousa.md) the latest in the line.

## Summary

**Requirements.** 60 Hz at 1080p, fast art workflow, multi-platform scaling, KISS (no shader-permutation insanity: ~100 shaders, ~350 pipeline states), HDR/PBR, dynamic unified lighting/shadows/reflections, good AA and VFX. **Frame** (~16 ms): shadow caching ~3, pre-Z ~0.5, opaque forward ~6.5 (cluster data, texture composite, lighting; outputs L-buffer, thin G-buffer, feedback UAV), deferred passes ~2 (reflections, AO, fog, composite), transparency ~1.5 (particle light caching, VFX, glass), post ~2.5 async.

**Clustered structure** (after Olsson 2012 / Persson 2013): works for transparents, no extra passes, independent of the depth buffer, no false positives across depth discontinuities. Built on the **CPU**, one job per depth slice: a frustum-shaped voxelization/rasterization with **logarithmic depth slices** `Z = near·(far/near)^(slice/num)` (extended near plane), each item (light, environment probe, decal) as an OBB or a frustum (projector), rasterized by screen-space bounds then refined in clip space (cell AABB vs N planes; SIMD). Grid **16 × 8 × 24**; an offset list (64-bit per cell: offset + light/decal/probe counts) and an item list (12-bit light, 12-bit decal, 8-bit probe indices). Hot spots of ~300 lights and ~1.2k decals per frame.

**Detailing the world.** Virtual texturing updates (albedo, specular, smoothness, normals, HDR lightmap; Toksvig baked into smoothness for specular AA; feedback UAV written from the forward pass; async transcoding). **Decals in the clusters**: box-projected (`M_decal` from OBB extents and position), atlas-indexed by scale/bias, sampled with `tex2Dgrad` and analytic UV derivatives, so normal-map blending, linear blending of all channels, mipmaps/anisotropy and transparency "just work" with 0 draw calls; 8k² BC7 atlas; ≤ 4k decals per view frustum, typically ~1k; LOD by artist distance and quality setting; works on dynamic non-deforming geometry by applying the object's transform. Artist-placed, replacing Mega-Texture stamping.

**Lighting.** One unified shader path for opaque forward, deferred bits, transparents and decoupled particles; coherent branching instead of permutations. Diffuse indirect: lightmaps for static, irradiance volumes for dynamic; specular indirect: environment probes, SSR, specular occlusion. Per pixel: read and pack base textures, loop decals in the cell (early-out check, blend), loop lights (BRDF, shadows). Light types: point, projector, directional, area (quad, disk, sphere), IBL probes; lights are **OBBs used as an implicit clip volume** to stop leaks; projector textures in a BC4 atlas. Environment probes: cube-map array indexed by probe ID, 128², BC6H.

**Shadows.** **Cached and packed in an atlas** (PC 8k² 32-bit, consoles 8k×4k 16-bit), resolution by distance, time-sliced, optimised static meshes; lights that don't move keep a cached static shadow map with dynamic geometry composited on top; skipped outside the frustum. One PCF path for all light types (index into the atlas by projection matrix), including the sun cascades (dithered between cascades, single lookup). VSM variants were tried and dropped. First-person arms get their own atlas region for self-shadows.

**VGPR pressure:** pack long-lived data (float4 HDR → uint RGBE), minimise nested loops and branches; 56 VGPRs on PS4.

**Transparents.** Rough glass: a half-res 4-mip blur chain (Gaussian ≈ GGX lobe), blending mips by smoothness, refraction transfers limited to 2 per frame; decals vary the glass surface. **Decoupled particle lighting:** particles are low-frequency, so per-vertex lighting loses detail, tessellation is costly, per-pixel is costly. Instead each particle gets a quad in a **4k² R11G11B10 light atlas** at an adaptive resolution (32², 16², 8²… by screen size and distance), lit with the same lighting code (shadows included), and the particle's pixel shader becomes `lighting = tex2D(atlas, uv) · albedo` with bicubic filtering. ~0.1 ms typical, ~1 ms worst; much faster than per-pixel; candidate for async.

**GCN data fetching.** Per-pixel cluster lists diverge, but neighbouring cells share most items: iterate the **sorted** item lists in a scalar loop — each step takes the wave-wide minimum item index (`min3`/readfirstlane) and lanes whose list contains it process it — turning divergent vector loads into **scalar loads**. Fast path when the whole wave touches one cell. Opaque pass 8.5 → 6.2 ms with scalarisation + fast path.

**Dynamic resolution** by GPU load (mostly 100% on PS4), rendering into the same target with a smaller viewport; TAA accumulates across resolutions; upsample in async. **Async post**: shadows and depth passes underuse compute, so post (TAA, bloom, tonemap, UI) of frame N overlaps shadows/depth of frame N+1. Wave limits and register budgets tuned per queue (saved up to 1.5 ms).

**Deferred passes** for SSR, probes, AO/specular occlusion and fog: forward opaque writes two extra targets (specular + smoothness RGBA8, normals R16G16F). Next: decouple cost frequencies further; GI, texture quality, workflows.

## Techniques

- CPU-built clustered lists (log slices, 16×8×24) for lights, probes and decals; packed offset/item lists.
- Clustered box-projected decals with analytic derivatives in a BC7 atlas.
- Shadow atlas with cached static maps and time slicing; single PCF path.
- Decoupled particle lighting into an adaptive-resolution light atlas.
- Scalarised iteration of sorted per-pixel item lists.
- Rough glass by smoothness-blended blur mips.
- Async post overlapping next frame's shadow/depth passes.

## For Render Lab

Render Lab is a forward renderer with three.js's light loop, so this is the most directly comparable architecture in the collection.

- **E7 (direct / adapted).** idTech 6's cluster build is **CPU-side**, which is exactly E7's WebGL plan: log depth slices, 16×8×24 (or 32×18×24) cells, bounds-then-planes refinement, items = lights + probes + decals, packed into a data texture (offset list + 12/12/8-bit item list). **Show: lights per cell** with the 300-light hotspot as the stress case. After the port, sorted lists allow WGSL subgroup-uniform iteration (`subgroupMin`) where available.
- **D4 (direct).** Clustered decals in a single atlas with `textureGrad` and box projection: the reference implementation for D4's clustered decal choice. Decals on moving props by applying the object transform.
- **E5 / shadows (adapted).** **Shadow atlas with caching**: the plaza lamps' shadows rendered once into an atlas region and only re-rendered when something moves inside their volume (dynamic geometry composited on a cached static map), resolution by distance, time-sliced updates. Fixes three's per-light shadow-map cost at night. **Show: shadow atlas**.
- **New I item / E3 (direct).** **Decoupled particle lighting**: light each fog particle / smoke card into a small region of a light atlas (8²–32² by screen size) with the full light loop and shadows, then the particle shader is one texture fetch. Lets particles receive the festoon lights and lamp shadows cheaply. Fits under H (performance) next to H3's low-res particles.
- **D8 / glass (direct).** Rough glass by blending a blurred mip chain of the scene behind by smoothness (the lantern panes, the shop window), with decals for smudges.
- **Lights as clip volumes.** Use each light's OBB as an implicit clip volume (artists' leak fix), useful for the colonnade's interior lamps.

## Not applicable

- Virtual texturing (Mega-Texture successor), GCN register/wave tuning, console async compute scheduling, first-person arms shadows.
