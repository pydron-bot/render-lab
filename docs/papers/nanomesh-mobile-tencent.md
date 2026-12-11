# Seamless Rendering on Mobile: The Magic of Adaptive LOD Pipeline

**Source:** Shun Cao (Tencent Games), SIGGRAPH 2024 (Denver), *Advances in Real-Time Rendering in Games* course. The deck has 36 slides with speaker notes. The system is called "NanoMesh" in the profiling tables. The only links are the references on slide 8 (Drobot 2017, Karis's *Journey to Nanite*, Engel's visibility buffer, Hable, Aaltonen 2015). The talk covers a Nanite-like cluster-hierarchy LOD pipeline cut down for mobile GPUs: offline cluster building, GPU culling and LOD choice, a 32-bit visibility buffer with tiled material shading, skinned-mesh culling, and two add-ons (a voxel-brick GI that replaces lightmaps, and coarser clusters for shadows).

## Summary

The aim is to author only LOD0 assets and let the engine pick detail per cluster at runtime, with no visible LOD jumps and no hitches from streaming. Slide 4 names what mobile lacks compared with desktop and console: mesh and task shaders, bindless, 64-bit atomics, wave operations, fast bandwidth and SSDs. Mobile also uses tile-based GPUs. What it does have is vertex and pixel shaders, **compute** and **DrawIndirect**. The design rule is "keep everything simple": hardware rasterization only, no software rasterizer, a 32-bit visibility buffer, and one draw per material.

Offline, meshes are split into clusters of up to 128 triangles, which are merged into coarser parents level by level as in Nanite. Each cluster stores bounds, a normal cone and an LOD error. At runtime a GPU culling pass tests instances (frustum, HZB) and then clusters (frustum, HZB, cone). It keeps a cluster when `parentErr > threshold && clusterErr < threshold`, where the threshold comes from projected area scaled by a device factor and a sigmoid distance curve. Visible cluster IDs are binned and drawn into the visibility buffer with indirect draws. Materials are then shaded in 64×64 tiles using a material-ID depth buffer and an `EQUAL` depth test. Streaming starts with the coarsest clusters and loads finer ones on demand from culling feedback.

The test scene has 80 M source triangles. On an Arm Immortalis-G715 phone it runs at about 60 fps with about 3 ms of GPU time for the whole pipeline (about 20 ms on a "5 years ago" low-end phone), and uses much less power than the same scene without NanoMesh.

## Techniques

### Cluster hierarchy (slides 9–11)
- **Clusters:** up to **128 triangles**, so the local triangle and vertex indices fit in **8 bits**. Per cluster: bounding box, normal cone, LOD error, vertex data and triangle data. Clusters are organised into **cluster groups** with a **group BVH** (slide 9/11 diagram).
- **Hierarchy:** "split meshes into many clusters and continuously recombine them into new, coarser-level clusters, iterating similarly. It's like UE5's Nanite." Non-leaf nodes record the error introduced by the merge.
- **Merge coefficient:** slide 10 shows each level reduced by `1 / f(level)` with `f(level) = floor(pow(base, level))`, `base = 2..max_base`. This is meant to keep the result controllable and close to hand-made LOD ratios. *(Inference: `base` sets how strongly each level is decimated, so a larger base gives a shallower hierarchy and smaller data. The deck does not say whether the reduction applies to triangles or to cluster count.)*
- **Crack-free boundaries:** the talk calls the LODs "seamless" but **does not explain how cracks are avoided**. *(Inference: because it says "like Nanite" and uses Nanite's parent/child error test, it most likely locks group borders while simplifying and builds a DAG, as Nanite does. The figure shows a single tree-like chain, so this is not confirmed.)*

### LOD selection (slide 12)
- Done on the GPU, in the culling pass:
  - `device_factor = device_power * device_level`
  - `decay_factor = 1 + 1/(1 + exp(distance_to_view / decay_distance))` (as printed; the slide's text is garbled at "1 + /")
  - `threshold = projected_area * device_factor * decay_factor`
  - draw the cluster if `parentErr > threshold && clusterErr < threshold`.
- The distance curve is a sigmoid. It mimics hand-tuned LOD factors: enough precision near the camera, coarse far away. The device factor scales quality per hardware tier.
- *(Inference: the test needs error values that only increase from child to parent, as in Nanite. Otherwise a parent and its child could both be drawn, or neither, and that would produce holes or overlaps.)*

### Culling (slides 11–12)
- **GPU-driven.** The GPU scene holds an InstanceBuffer, a ClusterBuffer (filled dynamically by streaming) and OutVisibleClusters.
- Order: instance culling (frustum, then HZB), then cluster culling (frustum, HZB, normal-cone backface), then adaptive LOD selection, then a list of visible cluster IDs.
- Cost on the G715: instance culling **0.11 ms**, cluster culling **0.07 ms**. On the low-end phone: **1.08** and **1.79 ms**. Culling is "not significant" next to raster and shading.

### Rasterization into a visibility buffer (slides 7, 13)
- **Binning pass:** splits visible clusters into regular, deformed (skinned) and special-material (masked) geometry.
- **Raster:** "simplest indirect draw", hardware rasterization only, "no extra depth buffer rewrite".
  - Regular geometry writes cluster and triangle ID from the **vertex shader** (no pixel shader work).
  - Skinned geometry skins in the vertex shader.
  - Masked vegetation alpha-tests in the pixel shader.
- **Visibility buffer layout:** 32 bits, **25-bit cluster index + 7-bit triangle index**, compared with Nanite-style 22-bit triangle + 10-bit instance on slide 7. This works because draws are per cluster, not per instance.
- Slide 25 captures show `vkCmdDrawIndirect(1) => <384, 205>` and `<384, 117>`. *(Inference: one non-indexed draw of 384 vertices (128 triangles × 3) per instance, one instance per visible cluster, with vertices pulled by cluster ID. In other words, a cluster is an instance of a fixed 384-vertex draw.)*
- **Rejected:** a software rasterizer. Reasons: it needs an extra scene depth pass, mobile has no `atomic64`, and a 64-bit visibility buffer costs more bandwidth.

### Material shading without bindless (slide 14)
- A **material depth pass** (vertex shader only) writes each pixel's material ID as depth.
- The screen is split into **64×64-pixel tiles**, and each material keeps a list of the tiles it covers. Each material is drawn as one draw over its tiles with depth test **EQUAL**, so only matching pixels are shaded.
- Cost: classify **0.92 ms** and shading **0.87 ms** on the G715. On the low-end phone, shading is the biggest item at **7.31 ms**.

### Skinned meshes (slides 15–16)
- Offline, each cluster gets:
  - a **main bone**: the bone with the highest vertex weight in the cluster;
  - a normal cone over all its triangles;
  - a **conservative box in main-bone space** that covers the cluster in every animation.
- At runtime the box is transformed by the bone matrix and then the instance matrix, and culled like any other cluster. Raster does normal skinning.
- Pitfall named: bounds computed from vertices every frame are too slow, and precomputed rest-pose bounds are wrong once the mesh animates.

### Streaming and memory (slides 11–12, 31)
- Each instance starts with its coarsest clusters. Culling output is fed back to the CPU, which loads finer clusters "by frames".
- On the G715, streaming costs **1.55 ms** and **+36.56 MB** (623.66 → 660.22 MB). The talk calls 1.5 ms "still a bit heavy" and plans DirectStorage-style I/O.

### Shadows with coarser clusters (slides 25–26)
- The shadow depth pass uses an LOD error bias. `BiasLODError = 2` drops the shadow clusters from **205 to 117** (the notes say "200 vs 100 drawcalls"), with almost no visible difference. **Shadow caching** is called "one of the most effective methods".

### BrickGI (slides 17–24)
- Lightmaps do not suit pixel-sized triangles: resolution, UV unwrapping and memory are all problems (100 instances at 512²–2048² atlases take 100–1600 MB). BrickGI replaces them with a hierarchical voxel GI:
  - 0.5 m voxels;
  - 8³-voxel bricks (4 m);
  - 4×4×4 brick groups (16 m), whose occupancy fits **one uint64 mask**;
  - a 32×32×8 group bitmask covering 512×512×128 m.
- Rays first march over brick groups with the bitmask, then bricks, then voxels. Lighting comes from per-face atlases (albedo, normal, lighting, emissive).
- Cost: about **28–30 MB** and **< 3 ms**, against lightmaps at **400 MB** (slide) or "at least 160 MB" (notes; they disagree) and **< 1 ms**.
- Coarse clusters are good enough for voxelization.

### Results (slides 28–33)
- **Scene:** 40 rocks × 2 M triangles (80 M), 4,096 landscape tiles × 1,024 (4 M), 10,000+ grass meshes × 20 triangles (2 M).
- **Frame rate on the G715 (10 minutes):** off **3.9 fps**, on **57.9**, adaptive **59.6**.
- **Power:** off **2051.5 mW**, on **141.8**, adaptive **128.5**. The slide's summary line prints the inequality backwards.
- **Other claims:** package size 1/4 of manual LOD chains, "4× productivity".
- **Profiling caveats:** draw calls rise from 89 to 190 across the passes. The "Primitives" column stays at 116.7k throughout, which is unexplained.
- **Future work:** lower memory, software VRS on the visibility buffer, faster I/O, ray tracing, mesh shaders and bindless where available.

## For Render Lab

Render Lab is a forward `WebGLRenderer` with no compute and no indirect draw. NanoMesh's GPU culling and visibility buffer do not carry over directly. Its cluster data model, its LOD metric and its "one fixed-size draw per cluster" trick do. The mesh-shading summary (`mesh-shading-2019.md`) overlaps: its items 1–4 (per-frame CPU tree LOD, instance cells, meshlet splitting with cone culling, transform-feedback culling) apply here unchanged. NanoMesh adds the **LOD hierarchy and error test** that the 2019 deck did not have.

**On the forest and grass pop-in.** NanoMesh does not fix it, and the talk does not claim to. Its seamless LOD works *inside* one dense mesh (the 2 M-triangle rocks). The grass is 20-triangle meshes (smaller than one cluster), and the talk says nothing about grass or tree transitions beyond alpha-testing them into the visibility buffer. Render Lab's trees are about 100-triangle instanced cones and cards. A cluster DAG would not help them, and simplifying alpha-tested foliage by mesh error is known to thin crowns *(general knowledge, not from the talk)*. The pop-in fix stays in **B5**: dither cross-fade, hysteresis and per-frame screen-size selection. The ideas below that do help B5 are 2 and 3.

1. **Hero mesh with cluster LOD.** A new showcase object: a dense rock outcrop or cliff (0.5–2 M triangles, procedural or a scanned asset). How to build it:
   - Build clusters of at most 128 triangles and a group-locked simplification DAG, at startup or in a build script. meshoptimizer's JS/WASM package provides the clusteriser and a simplifier with border locking *(check the current version's API)*.
   - Each frame on the CPU, walk the hierarchy with NanoMesh's `parentErr > t && clusterErr < t` test, plus frustum and normal-cone culling.
   - Draw the survivors. Either use contiguous index ranges via `WEBGL_multi_draw`, or follow the slide 25 pattern: `drawArraysInstanced(384, visibleCount)` with a per-instance cluster ID, pulling positions from a data texture, which gives one draw for the whole mesh.
   - Add a "Show clusters / LOD level" debug colour and a triangle-count readout.
   - Where it fits: **new** (a B8 "virtual-geometry-lite" item, or a hero item in E). Contrast it with NATURE.md's "Not planned: Nanite-style virtual geometry": this version has no streaming, no compute, no software rasterizer and only one mesh. **Adapted** (CPU selection instead of a GPU culling pass; multi-draw or instanced vertex pulling instead of DrawIndirect).

2. **NanoMesh's LOD metric for all LOD choices.** Use `threshold = projected_area × device_factor × decay(distance)` with the sigmoid distance curve, and derive `device_factor` from the quality preset. For example, the **Phone** preset lowers it, so the same scene drops detail sooner on mobile instead of needing separate distance tables. This replaces the hard 45 m / 120 m tree distances and the grass cut-off with one screen-space rule. Fits **B5** (per-frame, screen-size thresholds). **Direct.**

3. **Coarser LOD for shadow casters.** Draw trees (and the hero mesh) into the shadow map one LOD coarser than the main view (the `BiasLODError` idea). In three.js: a separate shadow-only instanced mesh using `lod1` or cards, or `customDepthMaterial` plus a layer split. Also cache the static shadows (the cascades of distant static geometry rarely need re-rendering). Fits **B5/B7**, with a link to the existing CSM. **Direct.**

4. **Conservative bounds for animated geometry.** NanoMesh grows each skinned cluster's box over all animations. The equivalent for Render Lab: grow tree and grass-chunk bounds by the maximum wind displacement (B3), so per-frame culling (B5/B7) never culls a swaying crown that is still visible. **Direct.**

5. **Cluster-level culling of static meshes.** Bounds, normal cone and frustum/cone tests on 128-triangle clusters of the terrain and plaza. This is the same as mesh-shading item 3: **new**, **adapted** (CPU, index ranges).

6. **Start coarse, refine later.** NanoMesh's streaming order, reduced to Render Lab's scale: show the coarsest DAG level of the hero mesh at load time and upload finer levels over the next frames. The page becomes interactive sooner on phones. Goes with idea 1. **Direct** (all in memory, no disk streaming).

7. **GPU cluster culling and selection, no CPU round-trip.** Belongs to **B7 / WebGPU track**. **Needs WebGPU** (compute, storage buffers, `drawIndirect`). Transform feedback could do the culling, but the instance count would have to come back a frame late from a query (see the mesh-shading summary, item 4).

## Not applicable

- **Visibility buffer plus tiled material shading.** In WebGL 2, R32UI render targets would allow it. It would replace three.js's forward materials, shadows and post inputs, a renderer rewrite for little gain at Render Lab's triangle counts. **Not feasible** in any useful sense. Its argument (better quad use with tiny triangles) only matters at NanoMesh-like density.
- **Software rasterization and 64-bit visibility buffers.** NanoMesh itself rejected them on mobile, and WebGL 2 has no storage buffers or atomics. **Not feasible.**
- **BrickGI.** Interesting as voxel GI, but it relies on uint64 masks and a GPU voxelizer. WebGL 2 would need two uint32 masks and render-target voxelization, a project of its own unrelated to LOD. If wanted, it would go in Batch E next to SSGI. **Adapted at best.**
- **Disk I/O streaming and package-size gains.** Render Lab generates or loads everything at startup.
- **Skinned-mesh cluster culling.** Render Lab has no skinned characters. Only the conservative-bounds idea carries over (idea 4).
