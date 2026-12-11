# Mesh Shading: Towards Greater Efficiency in Geometry Processing

**Source:** Yury Uralsky (NVIDIA; the deck names him only by the contact address yuralsky@nvidia.com on its last slide), SIGGRAPH 2019 (Los Angeles), presented in the *Advances in Real-Time Rendering* course; the deck carries only SIGGRAPH 2019 branding (23 slides, no speaker notes). Links given in the deck: https://github.com/nvpro-samples/gl_vk_meshlet_cadscene and https://github.com/jdupuy/opengl-framework/tree/master/demo-isubd-terrain. A short, high-level introduction to the task/mesh shader pipeline: why it was needed, the programming model, and four early applications by NVIDIA and Unity colleagues.

## Summary

The talk retells the history of geometry processing to explain why the classic pipeline stopped scaling. Fixed-function vertex fetch and index de-duplication sit in a serial block at the top of the pipe, and vertex, hull, domain and geometry shaders run as single threads in fixed roles. Meanwhile compute shaders gave the GPU co-operating thread groups with shared memory, but compute and graphics were separate "personalities" that only meet through global memory.

Mesh shading puts compute-style thread groups in front of the rasteriser. A **mesh shader** workgroup co-operatively writes a small indexed mesh, a **meshlet** (vertex attributes, a primitive count, triangle indices and optional per-primitive attributes), straight into the rasteriser. An optional **task shader** runs first and decides how many mesh shader workgroups to launch, passing them a payload. This is the general form of tessellation's amplification, with no fixed-function topology generator. The input format is up to the application: there is no index fetch or attribute pull, so the application has to pre-build clusters that exploit vertex reuse, but it also gets to compress and cull them as it likes.

The deck then shows four applications: per-cluster culling in task shaders (CAD scene, about 3x faster than the standard pipeline on the same GPU), task-shader LOD selection in the Asteroids demo (50M+ triangles per frame, no CPU), single-pass adaptive terrain subdivision, and an in-progress emulation of DX11 tessellation. It was shipping at the time as `NV_mesh_shader` for Vulkan, OpenGL, SPIR-V and GLSL, and through NVAPI.

**What the deck does not contain:** meshlet size limits (the meshlet slide uses symbolic M vertices and N primitives), a meshlet-building algorithm, the maths of the cone test, occlusion culling, a compression format, or numbers for subgroup width. Those are in the linked cadscene sample and the follow-up "Applications of mesh shading" talk (30 July 2019), not in this document. Statements below that go beyond the slides are marked *(inference)*.

## Techniques

### History and the bottleneck (slides 4–9)
- Vertex shading fetched index/vertex arrays by DMA with a post-transform cache at the top of the pipe that is "a serial process"; the pipe was built for about 1 vertex or triangle per clock.
- Once distributed raster allowed more than 1 triangle per clock, **serial index-buffer scanning became the bottleneck**. Geometry/tessellation shaders allowed only "limited programmable culling", still ran as singleton threads, and tessellation's fixed topology patterns were "too limiting for some apps".
- Compute brought co-operating thread groups with shared memory (e.g. tiled lighting: tile frustum, sync, cull lights, sync, shade) but launched wide grids one at a time with no backpressure, separate from the raster pipe.

### Meshlet: the output interface (slide 12)
- A struct holding M vertices (any attributes: UV, colour, position xyzw), a primitive count N, N index triples into the local vertex list (the example triangles are 0 1 2, 1 2 3, 3 2 0, …, 3 7 8), and optional **per-primitive attributes**.
- The indices are local to the meshlet. Each meshlet is a small self-contained indexed mesh. *(Inference: small local indices are where the memory saving in slide 18 comes from.)*

### Mesh shader programming model (slides 11, 13, 14)
- Thread roles are defined by the application, as in compute. The workgroup co-operatively generates one output meshlet. The model drawn on the slide is **vertex-parallel transform → sync → primitive-parallel cull → sync → vertex-parallel shade**.
- It replaces both vertex and geometry shading, with "limited dynamic expansion": it assumes the ratio of faces to vertices is roughly fixed.
- Sizing rule from Euler's formula: V + F − E = 2(1 − g). For triangle meshes 2E = 3F, so V − F/2 ≈ 0, giving **F ≈ 2V**. A meshlet with V vertices should allow about 2V triangles. This is the only sizing guidance in the deck.
- Input: "application-defined", meaning custom compression or non-B-rep schemes, "directly addressable using mesh shader id". The fixed-function front end goes away: **no index dedup and no vertex-attribute pull**. That removes a serialisation point and so scales better.
- **Pitfall / responsibility:** the application must exploit vertex reuse itself. "Can pre-compute optimized primitive clustering", so nothing is repeated at runtime ("power savings"). The deck gives no clustering algorithm.

### Task shader: amplification (slides 15–17)
- The tessellation model, generalised: hull shader → task shader, LOD factors → an **expansion factor N** (the number of mesh workgroups to launch), patch constants → a **task-to-mesh payload**. Fixed-function topology generation is removed.
- The pipeline is: thread-group launch → task shader → thread-group launch → mesh shader → rasterisation, with global memory readable at both stages. Slide 17 says task + mesh "subsume" index fetch, vertex, hull, topology generation, domain and geometry.

### Cluster culling in the task shader (slide 18; Christoph Kubisch, NVIDIA)
- Task shaders cull **clusters** of primitives: **frustum, backface, subpixel**. This is said to be far better ("≫") than the fixed-function per-primitive culling.
- It relies on pre-computation: spatially localised clusters and a **precomputed normal spread** per cluster (the backface-cone test; the deck names the input but gives no formula). *(Inference, standard practice: a cluster is culled when its normal cone, apex and spread show every triangle faces away from the eye.)*
- Memory: the meshlet data is "**25–50% less memory than index buffer**".
- Chart, "worldcar, high frustum culling [ms]", values read off the bars (approximate):

| Case | P6000 standard | RTX 6000 standard | RTX 6000 mesh, meshlet cull | RTX 6000 mesh, meshlet + primitive cull |
| --- | --- | --- | --- | --- |
| 8 attributes | ~3.7 | ~2.2 | ~1.2 | ~1.3 |
| 8 attributes + clip | ~4.65 | ~4.05 | ~1.35 | ~1.05 |
| 24 attributes | ~6.45 | ~4.45 | ~1.6 | ~1.45 |
| 24 attributes + clip | ~6.4 | ~4.5 | ~1.45 | ~1.1 |

  On the same RTX 6000, mesh shading with cluster culling is about **1.8–3.4x faster** than the standard pipeline, with the biggest gap when there are more attributes or clip planes. Adding per-primitive culling inside the mesh shader helps in three cases but is **slightly slower in the simplest one** (8 attributes, ~1.2 → ~1.3 ms). Pitfall *(inference)*: culling triangles one at a time only pays when vertex work or attribute output is heavy.
- No occlusion (Hi-Z) culling is mentioned in this deck.

### Dynamic LOD in the task shader (slide 19; Manuel Kraemer, Alexey Panteleev et al., NVIDIA)
- The "Asteroids" demo: **50M+ triangles per frame**. The task shader picks one of a set of **precomputed discrete LODs** per object and spawns mesh shaders to draw it, with "no CPU intervention".
- The figure shows an asteroid LOD chain going up by 4x per level: LOD 0 = 20, 1 = 80, 3 = 1,280, 5 = 20,480, 7 = 327,680, 9 = 5,242,880 triangles.
- The LOD metric and transition handling are not given (deferred to the next day's talk).

### Adaptive tessellation (slide 20; Jonathan Dupuy et al., Unity, and Cyril Crassin, NVIDIA)
- Dynamic triangle bisection encoded as **binary keys** (each key is a path in the subdivision tree), refined **incrementally over several frames**.
- Mesh shaders make it single-pass: the task shader updates the implicit subdivision and the mesh shader decodes triangles from the keys. The demo is a subdivided terrain.

### Emulating DX11 tessellation (slide 21; Rahul Sathe, NVIDIA)
- "Because we can", but also to get higher tessellation factors and better culling. Look-up tables of partial tessellations are stored in memory, using symmetry to save space. The task shader computes auxiliary data and spawns mesh shaders, which load from the tables and compute U,V per thread. Marked "work in progress".

## For Render Lab

WebGL 2 and WebGPU have no task or mesh stage. What carries over is the **data model** (cluster the geometry, store per-cluster bounds and normal cones, cull and pick LOD per cluster before the rasteriser sees it). The **execution model** (a GPU stage that decides what to draw and then feeds the rasteriser) does not. In WebGL 2 it becomes CPU work or transform-feedback compaction, and in WebGPU compute plus indirect draws.

1. **Per-tree culling and LOD every frame, on the CPU (the "task shader" role).** Today `trees.ts` picks LOD by distance only after the camera moves 2 m, turns off `frustumCulled` on the instanced meshes, and fills instance buffers from all ~4,200 trees. Instead: test each tree's bounding sphere against the frustum, pick LOD from projected screen size (like slide 19, choosing from precomputed LODs), and only write survivors into the instance buffers. That is cheap at 4k trees in JS. **Fits B5** (per-frame LOD, screen-size thresholds). **Direct.**
2. **Spatial instance clusters for the forest.** Group trees into cells (e.g. 32 m tiles, about 100–300 trees each) with a bounding box per cell. Cull cells first, then trees in surviving cells. This is the meshlet idea applied one level up (to instances) and cuts the per-frame loop. **New (precursor to B7).** **Direct.**
3. **Meshlet-split geometry with normal-cone culling for big meshes.** Split large static meshes (terrain chunks, the plaza, future B1 trees with dense leaf cards) into clusters of about 64 vertices / 128 triangles. That ratio follows the deck's F ≈ 2V; the exact limits are an *inference*, not from the deck. Store bounds and a normal cone per cluster, and on the CPU skip clusters that are out of the frustum or fully back-facing by drawing index sub-ranges (`drawRangeElements` via geometry groups, or `WEBGL_multi_draw`). The deck's cone culling only pays for closed, single-sided geometry. Foliage is `DoubleSide`, so cone culling does nothing for tree crowns, but it works for terrain on the far side of hills. **New.** **Adapted:** CPU culling of index ranges instead of a task shader, and more draw calls (multi-draw helps).
4. **GPU instance culling with transform feedback.** A vertex-only pass over the 4k instance points tests frustum, screen size and Hi-Z, and writes surviving matrices into separate LOD streams. WebGL 2 has no indirect draw, so the instance count has to come back from a query (`TRANSFORM_FEEDBACK_PRIMITIVES_WRITTEN`) a frame late, or every LOD is drawn at max count with culled instances collapsed to zero-area. **B7.** **Adapted** (one-frame-late counts or degenerate instances; three.js needs raw GL for transform feedback).
5. **Hi-Z occlusion for trees behind hills.** Build a max-depth mip chain from the depth pre-pass (or from the existing top-down occluder / terrain-only depth) and test each tree's or cell's screen box against it, with last frame's Hi-Z reprojected. This is not in this deck (it lists frustum, backface and subpixel only), but it is the natural next test in the same cull stage. **B7.** **Adapted** (render-target mip chain in fragment shaders, read back by transform feedback or CPU readback one frame late); **needs WebGPU** to do it in the same frame without readback.
6. **Small-object / sub-pixel culling.** Drop instances (or grass blades / clusters) whose projected bounds are under about a pixel, matching the deck's "subpixel" cull. Far trees are cards anyway, so mostly useful for the far-grass layer and B6 density. **B5/B6.** **Direct** (CPU) or in the grass vertex shader.
7. **True task/mesh-style GPU-driven pipeline.** Per-cluster cull and LOD in compute writing a compacted cluster list plus `drawIndexedIndirect` arguments, with no CPU round-trip, the closest available match to slides 18–19. **B7 / WebGPU track.** **Needs WebGPU** (compute + indirect draws; no multi-draw-indirect in core WebGPU, so one indirect draw per LOD/material bucket).
8. **Debug views as teaching aids.** "Show clusters" (each cluster a random colour), and a counter of culled clusters by reason (frustum / cone / occlusion / small). It fits the showcase's ⓘ style and makes item 3's gains visible. **New** (with B5's "Show LOD colours"). **Direct.**

## Not applicable

- **The mesh and task shader stages themselves** (`NV_mesh_shader`, later `EXT_mesh_shader` / D3D12 amplification shaders): not in WebGL 2 or WebGPU. **Not feasible.**
- **Meshlet compression replacing index buffers (25–50% saving):** WebGL 2 needs ordinary index buffers. A custom format could only be decoded with vertex pulling from textures, which costs more than it saves at our scale. **Not feasible** in any useful sense.
- **Per-primitive culling inside the workgroup:** the fixed-function rasteriser already backface-culls triangles, and the chart shows little gain. Skip it.
- **Adaptive tessellation via binary keys and DX11 tessellation emulation:** these need GPU-side geometry generation. Dupuy's subdivision could be done on the CPU for terrain, but NATURE.md lists tessellation as not planned. **Not feasible / out of scope** (a WebGPU compute version would be possible but is not planned).
- **Asteroids-scale (50M+ tri) geometry:** past what a browser demo targets, in the same spirit as the "Nanite-style virtual geometry" entry in NATURE.md's Not planned list.
