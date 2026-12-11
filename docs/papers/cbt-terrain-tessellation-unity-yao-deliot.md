# Large-Scale Terrain Rendering with Concurrent Binary Trees (Unity)

**Source:** Xiaoling Yao (Unity terrain team) & Thomas Deliot (Unity Labs Grenoble), SIGGRAPH 2021 (*Siggraph21_Terrain_Tessellation*). Slides with speaker notes; work in progress, not a product. First half: longest-edge bisection (LEB) and the **concurrent binary tree** (CBT) from Dupuy's HPG 2020 paper, as implemented in Unity for the paper's demo. Second half: productising it for a 2×2 km terrain, mainly **meshlets** and a **14.5× faster sum reduction**.

Related: [CBTs for large-scale components (Benyoub & Dupuy 2024)](concurrent-binary-trees-large-scale.md) is the CBT-V2 follow-up that replaces this bitfield design; [CBT Catmull-Clark (Dupuy & Deliot)](cbt-catmull-clark-dupuy-deliot.md) is the subdivision-surface extension teased at the end; [CoD terrain](cod-large-scale-terrain-etienne.md) is the quadtree alternative.

## Summary

**LEB.** Split a triangle along its longest edge, recursively; adaptive subdivision is **free of T-junctions by construction** (quadtrees need stitching), and with a moving target it becomes LOD. Every state is a binary tree whose leaves are the drawn triangles: enumerate leaves = loop triangles, split = add two leaves, merge = remove two sibling leaves.

**CBT.** A pointer-free flat integer array: a **bitfield** at the bottom (1 marks a leaf, followed by zeros for how far above max depth it sits) and a **sum-reduction tree** above it counting set bits up to the root (= number of triangles). Walking down the sum tree maps thread index → leaf, so one thread per triangle; splits and merges use bitwise atomics. Packed layout: 32 leaves per uint, the lowest sum level 2 bits per node, and so on. Libraries: single-file CBT + LEB, CPU and GPU versions.

**Per frame** (three compute kernels): (1) **dispatcher** — one thread reads the root count into an indirect-dispatch buffer; (2) **subdivision** — one thread per triangle decides split/merge by the LOD criterion, LEB library keeps it crack-free, CBT library updates bits atomically (one level per frame); (3) **sum reduction** level by level. **Render** with the dispatcher writing an indirect draw: 3 vertex invocations per leaf, each decodes its triangle from the LEB library, uses the unit-square 2D position as UV, samples the height map, projects. (Mesh shaders could fuse update and render.)

**LOD criteria.** Longest edge of the displaced triangle in **screen pixels** vs a target; **frustum culling** of the triangle's AABB (no split outside view). Paper demo: Kauai at 51×51 km, depth 27, **64 MB** (2^(depth−1) bits, doubling per level), ~6 m ground resolution; sum reduction is the bottleneck, subdivision negligible.

**Production.** Depth 28 over 2×2 km = ¼ m leaves. Each leaf draws a **meshlet** of 256 triangles pre-subdivided by the same LEB rule (seamless with neighbours; built on the CPU, passed as the mesh of the indirect draw) — resolution for free but not adaptive. Height map in a **virtual texture** at ⅛ m plus material micro-displacement → triangles down to **1.5 cm**. Usually < 10k leaves.

**Sum-reduction optimisation** (5.78 ms for the first four passes on mid-range PC → < 0.5 ms, **14.5×**): profiled as L2 / long-scoreboard bound with 16 threads atomically writing the same uint. (1) Treat 32 leaf bits as one uint and `countbits` it, jumping straight to the 6th level from the bottom (levels 2–5 aren't stored; traversal reads the 32-bit word directly). (2) Each thread writes its packed value into **groupshared memory**, then a few threads pack them into whole uints and write without atomics (16 × 6-bit → 3 uints). Caching reads didn't help. Also: `GetDimensions` on the buffer was slow — a uniform for the depth gave 1.6×.

**Future work.** More depth (less reliance on meshlets), curvature and projected area in the LOD metric so flat areas don't subdivide, hierarchy-based frustum culling for shadow cascades, silhouette-preserving LOD for shadows, faster response than one level per frame. CBT Catmull-Clark surfaces in progress.

## Techniques

- LEB adaptive triangulation (crack-free) stored in a CBT (bitfield + sum-reduction tree).
- Dispatcher → subdivision → sum-reduction compute chain with indirect dispatch/draw.
- Vertex shader decodes LEB triangle from leaf index; unit-square UV → height map.
- Screen-space edge-length LOD + frustum-cull criterion.
- Fixed LEB meshlets per leaf.
- `countbits` + groupshared packing to remove atomics in the reduction.

## For Render Lab

D7 already lists "CPU longest-edge bisection as an alternative mode" and A2 a bisection mesh for water, both citing [CBT]; this talk is the GPU version and the practical numbers.

- **D7 (🧮 needs WebGPU).** GPU LEB terrain: CBT in a storage buffer, dispatcher/subdivision/reduction compute passes, `drawIndirect` with a vertex shader that decodes triangles from `vertex_index / 3`. WebGPU has storage-buffer atomics (`atomicOr`/`atomicAnd`) and `countOneBits`, so the HPG design ports directly; workgroup memory for the packed writes. Render Lab's terrain is small, so depth ~20 (½ MB) plus **LEB meshlets** (level 2–4, 4–16 triangles) is plenty. **Show: terrain LOD** colours by depth. Pick CBT-V2 (2024 talk) if it lands later; this one is simpler to start with.
- **D7 on WebGL 2 (adapted).** Keep the CPU LEB mode as planned, but reuse the idea of **fixed LEB meshlets per leaf**: the CPU tree stays small (hundreds of leaves) and each leaf draws an instanced pre-subdivided patch, so CPU cost stays low while triangle density is high.
- **Shared `cbt.ts`.** The CPU LEB code (split/merge with neighbour forcing, triangle decode) should be one module used by D7, A2 water and D3's Catmull-Clark hero mesh, matching the libraries' CPU/GPU pairing — CPU path in WebGL, WGSL port for WebGPU.
- **LOD metric.** Screen-space edge length of the *displaced* triangle, no split outside the frustum; add curvature (the talk's future work) so the flat plaza edges don't refine. Fits B5's "one LOD metric everywhere".
- **Lesson for any WebGPU compute port:** avoid atomics in reductions by packing in workgroup memory; read buffer sizes from uniforms, not `arrayLength`, if profiling shows it.

## Not applicable

- Unity virtual-texture height map, 2 km world, NSight-specific profiling details.
