# Achieving Scalable Performances for Large Scale Game Components with CBTs

**Source:** Anis Benyoub and Jonathan Dupuy (Intel Corporation, France; names and affiliation from the paper's title page shown on the last slide; the speaker notes only say "Anis"), *Advances in Real-Time Rendering in Games*, SIGGRAPH 2024 (159 slides with speaker notes). Follow-up to their HPG 2024 paper *Concurrent Binary Trees for Large-Scale Game Components*. Demo source code: https://github.com/AnisB/large_cbt (given on the last slide). Covers "CBT-V2": an adaptive triangulation built by longest-edge bisection, with a concurrent binary tree as a GPU memory pool. The talk shows the new compute pipeline pass by pass, with timings, on an Earth-sized ocean planet and the Moon.

## Summary

A "large-scale game component" is a system that draws a huge part of the frame: a terrain, an ocean or a whole planet ("one component, lots of pixels"). The authors split the problem into data generation (textures, displacement) and triangulation/rendering, and only address the second. The goal is a single mesh representation that stays adaptive from orbit down to centimetres. A full-resolution Earth would be "exabytes" of data, so a Nanite-style system that needs the full-resolution mesh as input will not work. They also argue against hybrid near/far representations such as UE 5.3's water, because with a free-flying camera it is hard to decide where to place the switch between them.

The method takes a **halfedge mesh** as input and makes one triangle per halfedge. It refines every triangle by **longest-edge bisection (LEB)**. Each triangle ("bisector") is stored as a compact **heapID** (its path of bisections from the root) plus three neighbour pointers in a fixed-size **memory pool**. A **concurrent binary tree (CBT)** tracks which pool slots are used: a bitfield with a sum-reduction tree on top. Every frame a chain of about 12 compute passes, mostly indirect dispatches over subsets of bisectors, classifies, splits (with crack-free propagation to neighbours), merges, rebuilds the CBT and recomputes vertex positions for the bisectors that changed. A deformation pass then displaces them: FFT ocean for the Earth, NASA displacement maps plus noise for the Moon. The demo renders through a visibility buffer and a material pass, and also works with hardware ray tracing.

Headline numbers: 250+ FPS at 1080p on PS5-class hardware (AMD 6650 XT). The whole update costs **0.19–0.20 ms** on the 6650 XT with a 128K pool (~64K–95K active triangles). The pool is 7 MB. The talk says the implementation in the HPG paper is "more or less deprecated already", replaced by the one presented here.

## Techniques

### Concurrent binary tree: data layout (slides 33–52, 54–77)
- **What:** a full binary tree in two parts. The leaves are a **bitfield** (one bit per memory-pool slot). Every inner node is a **sum-reduction**: the number of set bits in its subtree. The root gives the total allocated count. A descent from the root finds the i-th set (or i-th unset) bit in O(depth), so the GPU can iterate over sparse allocated slots and find free ones without a sequential scan.
- **Use as a memory pool:** pool capacity = bitfield size. Green (1) = allocated, red (0) = free. API: `available_memory()`, `allocated_memory()`, `atomic_allocation()`, `atomic_deallocation()`. Allocation sets a bit; freeing clears it. Both need a re-reduction of the tree.
- **Compact layout for groupshared memory (128K example):** a naive layout is 2 × 131072 uint32 nodes = 1 MB, but DX12 groupshared memory is limited to 32 KB. Each level is sized for its value range:
  - Levels 0–6 (ranges 0–131072 down to 0–2048): 12–18 bits needed, stored as **uint32** for alignment and atomics ("atomic-friendly sub-tree", any thread can write any node).
  - Levels 7–10 (0–1024 … 0–128, 128 to 1024 nodes): 8–11 bits needed, stored in 16 or 8 bits. These are "thread sub-trees", each modified by only one thread at a time.
  - Levels 11–16: **virtual**, not stored; derived from the bitfield.
  - Level 17: the raw bitfield as **uint64** in a separate structured buffer (for 64-bit bit intrinsics).
  - The result: the explicit tree is **~3 KB** of groupshared memory (`tree_num_slots = (1·32 + 2·32 + … + 1024·8)/32`).
- **Buffers:** `_TreeBufferRW` (uint32, red and green levels), `_BitfieldBufferRW` (uint64), `_AllocationBufferRW` (uint32).
- **Per-frame use as an allocator:** *book* the worst-case memory → *allocate* → *cancel* the unused booking → *decode* the allocated bits (`decode_bit_complement`: find the i-th zero bit, after `load_buffer_to_shared_memory`) → `set_bit_atomic` → `reduce`. Repeats every frame.

### The bisector memory pool (slides 37–52, 78–89)
- Per bisector: `_HeapIDBufferRW` (uint64), `_NeighborsBufferRW` (uint3), `_PositionRWSBufferRW` (float3 × **4**: the three vertices plus a fourth that rebuilds the parent triangle, needed for the merge test). Positions are camera-relative.
- `UpdateData` (temporary): `subdivPattern` (uint32, so it can be atomically OR-ed), `allocations` (uint3, initialised to UINT32_MAX), `flags` (visibility, modification) and `propagation` (uint2, for patching neighbours afterwards).
- **Five split states per update**, encoded in 3 bits: unchanged `0x0`, single split `0x1` (1 allocation), two double-split cases `0x3` / `0x5` (2 allocations), triple split `0x7` (3 allocations). The current bisector's slot is always reused for one child ("performance and compactness").
- **Consistent index assignment** (which child goes in the reused slot and which in the 1st/2nd/3rd allocation) lets each thread work out its neighbours' new pointers from its own and its neighbours' update data alone. The talk calls this "the cornerstone of the sync-free parallel implementation".
- Demo pool: **128K** bisectors, **7 MB** in total. Larger and smaller CBTs (256K, 512K, 1M) ship in the code.

### Subdivision scheme: longest-edge bisection
- Each triangle splits across its longest edge into two. Bisecting one triangle alone leaves a T-junction (a crack), so the split **propagates** through the twin (the neighbour across the longest edge) until the edges match. The neighbour pointers make that possible.
- **Vertex positions from heapID:** each bit of the heapID selects one of two 3×3 matrices, and the chain of products maps the root triangle to the leaf (slide 140):
  `M0 = [[0,1,0],[0.5,0,0.5],[1,0,0]]` (bit 0), `M1 = [[0,0,1],[0.5,0,0.5],[0,1,0]]` (bit 1).
- The input is any halfedge mesh, one triangle per halfedge, so a quad (4 triangles) or a polyhedron for a planet (inference: the demo appears to use a closed mesh mapped to a sphere by `to_rws_planet_coord`) are both valid roots. The talk does not discuss triangle versus quad roots beyond this.

### Split/merge decision: Classify (slides 97–102)
One thread per active bisector (indirect dispatch), giving Keep / Merge / Split:
1. `NdotV < 0` (back-facing) → **Merge**.
2. Outside every camera frustum (it supports several) → **Merge**.
3. Project the 4 vertices. If the projected **area of the triangle > TRIANGLE_SIZE** → **Split**; if the projected **area of the parent < TRIANGLE_SIZE** → **Merge**; else **Keep**.
`TRIANGLE_SIZE` is set by the application. The metric is screen-space area, not a geometric error. Testing the parent's area against the same threshold gives built-in hysteresis, so a triangle does not flip between split and merge from one frame to the next (inference from the code shown). The criteria "can change depending on what we're trying to achieve".

### Split pass with memory booking (slides 103–110)
- For each bisector flagged Split, estimate the **worst-case allocation** its propagation could need and try to **book** it from the CBT. If booking fails, the split is skipped this frame. A split may not partially succeed, because a half-done split "would break the LEB scheme".
- The naive bound **2·depth − 1** over-books. When the camera moves fast, splits are refused and you get **under-tessellation**. A tighter "smart" estimate is in the source code, not the talk.
- The propagation is written as a loop rather than recursion: if the twin is at the same depth or already split, OR `0x1` into the twin's pattern (1 allocation) and stop. Otherwise OR `0x3` or `0x5` (2 allocations) and move to the twin. Unused booking is returned with `cancel_memory_booking`.

### Decode, Bisect, Propagate Bisect (slides 111–118)
- **Decode** (on the bisectors to be subdivided): load the CBT into groupshared memory. `countbits(subdivPattern)` gives how many slots to take. Each slot is found with `decode_bit_complement`.
- **Bisect:** write the new heapIDs and partial neighbour pointers for patterns 0x1/0x3/0x5/0x7, then `set_bit_atomic(..., true)`. Some interfaces are left inconsistent.
- **Propagate Bisect:** for the bisectors at inconsistent interfaces, check whether the neighbour split (once, twice or three times) and patch the pointers.

### Merge: Prepare Simplify, Simplify, Propagate Simplify (slides 119–129)
- A merge needs **all four bisectors** (the pair and the twin's pair) to ask for Merge **at the same depth**. To avoid races, only the one with the **smallest heapID** checks and enqueues. Odd heapIDs are never put in the merge queue.
- **Simplify** keeps the smaller-heapID bisector of each pair, frees the others (`set_bit_atomic(..., false)`) and partially patches neighbours. **Propagate Simplify** fixes the neighbours of merged or deleted bisectors. Merging is simpler than splitting because nothing needs to propagate.

### Reduction (slides 130–135)
Three dispatches for 128K: prepass `dispatch(1024/4/64)` from the bitfield to level 10; first pass `dispatch(512/64)` over the thread sub-trees (levels 10→7); second pass `dispatch(1)`, one workgroup over the atomic sub-tree (levels 6→0). Reduction cost:

| CBT size | Intel Arc 770 | AMD 6650 XT | RTX 4090 |
| --- | --- | --- | --- |
| 128K | 0.055 ms | 0.010 ms | 0.008 ms |
| 256K | 0.055 | 0.012 | 0.010 |
| 512K | 0.062 | 0.013 | 0.010 |
| 1M | 0.065 | 0.017 | 0.011 |

### Evaluate LEB: positions (slides 136–147)
- Runs only on **modified** bisectors (a fraction of the total). It writes 4 positions per bisector.
- **Precision:** the matrix chain has to be computed in **double**, or planet-scale tessellation breaks (slide 140 compares fp64 and fp32). Output is float, camera-relative.
- **Cost:** up to 64 double 3×3 matmuls per bisector. First reduction: 2 × 32 float matmuls + 1 double. Then a **matrix cache**: all products over 5 bits (32 matrices) precomputed and held in groupshared memory. That brings it to 2 × 6 float matmuls + 1 double. Depth 5 was measured as the best speed/size trade-off.
- After that, `to_rws_planet_coord` maps the result onto the sphere and makes it camera-relative.

### Deformation and shading (slides 148–151, 156)
- A separate pass displaces every position. **Earth:** "a bunch of FFTs" (an ocean planet). **Moon:** NASA displacement maps plus noise for high-frequency detail. The positions are used for rendering (raster or ray tracing) and as input to **next frame's Classify**, so the split test sees the displaced surface.
- **Materials:** a **visibility buffer**, then a material pass. The talk does not cover terrain material layers, and does not mention **geomorphing or any LOD transition smoothing**. Changes are discrete splits and merges of sub-pixel-sized triangles; the screen-space area threshold keeps the popping small (inference: the talk does not discuss popping).

### Performance (slides 152–158), 1920×1080, CBT 128K

| Pass (ms) | Earth: Arc 770 | Earth: 6650 XT | Earth: 4090 | Moon: Arc 770 | Moon: 6650 XT | Moon: 4090 |
| --- | --- | --- | --- | --- | --- | --- |
| Active primitives | ~64K | ~64K | ~64K | ~95K | ~95K | ~95K |
| Update proportion | high | high | high | low | low | low |
| Reset | 0.014 | 0.003 | 0.004 | 0.013 | 0.003 | 0.005 |
| Classify | 0.078 | 0.058 | 0.012 | 0.070 | 0.072 | 0.013 |
| Split | 0.042 | 0.019 | 0.014 | 0.023 | 0.017 | 0.012 |
| Allocate | 0.024 | 0.026 | 0.013 | 0.031 | 0.021 | 0.011 |
| Copy | 0.011 | 0.017 | 0.006 | 0.012 | 0.017 | 0.006 |
| Bisect | 0.016 | 0.005 | 0.007 | 0.012 | 0.006 | 0.005 |
| Propagate Bisect | 0.016 | 0.007 | 0.009 | 0.020 | 0.010 | 0.010 |
| Prepare Simplify | 0.020 | 0.008 | 0.007 | 0.025 | 0.008 | 0.007 |
| Simplify | 0.020 | 0.009 | 0.011 | 0.012 | 0.006 | 0.012 |
| Propagate Simplify | 0.017 | 0.006 | 0.011 | 0.017 | 0.006 | 0.010 |
| Reduce | 0.058 | 0.010 | 0.008 | 0.058 | 0.010 | 0.008 |
| Indexation | 0.030 | 0.014 | 0.013 | 0.030 | 0.014 | 0.013 |
| Evaluate LEB | 0.025 | 0.008 | 0.010 | 0.019 | 0.008 | 0.010 |
| **Update total** | **0.371** | **0.190** | **0.125** | **0.342** | **0.198** | **0.122** |

Full frame on the 6650 XT: Earth: deformation 0.43, visibility buffer 0.25, material 3.5, **total 4.18 ms**. Moon: deformation 1.0, visibility buffer 0.27, material 3.2, **total 4.47 ms**. Ray tracing with a full TLAS/BLAS rebuild every frame: build 3.5 / 3.6 ms, trace 3.6 / 2.9 ms ("decent" because the triangle count stays low). Classify is the most expensive single pass. Allocate, Copy and Indexation appear in the table but are not described separately (inference: Allocate ≈ Decode; Copy and Indexation build the indirect arguments and draw lists).

### Pitfalls the talk names
- Groupshared memory limit (32 KB on DX12) → bit-packed, partly virtual tree.
- Worst-case booking: too conservative (2·depth−1) → under-tessellation at speed. Too little memory → splits refused (the surface stays crack-free but coarser).
- fp32 is not enough for heapID-to-position at planet scale → double, plus a matrix cache for speed.
- Merges need four-way agreement at equal depth. A single owner (smallest heapID) avoids races.
- Hybrid near/far representations make the transition distance hard to place with free cameras.

## For Render Lab

Context: the terrain is a uniform 1400 m plane, 280×280 segments (5 m quads, ~157K triangles, all drawn). Heights come from the analytic CPU function `heightAt(x, z)` in `src/world.ts`. The lake is a flat 420×360 m `Water` plane. At this scale none of the planet-scale machinery (doubles, a GPU allocator, 1M pools) is needed. What carries over is the **longest-edge bisection with a screen-space area test**, which is easy to show and to toggle.

1. **CPU longest-edge bisection terrain ("Terrain LOD: uniform grid / adaptive LEB").** Root: the 1400 m square as 2 triangles (or 4 around the centre). Each frame (or every N frames, or after the camera moves), walk the bisection tree in JS: split when the projected area of the triangle (the same test as the talk's Classify, plus `NdotV`/frustum → merge) exceeds a threshold in px², merge when the parent's area is below it. Propagate splits through the twin to stay crack-free. That is the same rule as the talk, but with recursion on one thread instead of booking and atomics. Store leaves as heapIDs. Upload either the positions (dynamic `BufferAttribute`, with `heightAt` evaluated on the CPU) or only a **uint32 heapID per triangle as an instanced attribute**. In the second case a vertex shader decodes the heapID with the M0/M1 matrices (GLSL ES 3.0 has integer and bit operations; at 1.4 km a 32-bit heapID gives ~30 levels, far below a centimetre, and fp32 is enough) and samples a height texture baked from `heightAt`. Budget: 20K–60K triangles instead of 157K, with more detail near the camera than the 5 m grid has today. Debug: wireframe coloured by depth, and a "freeze LOD" toggle to fly out and look at the triangulation. Fits **Batch D** (terrain) or a new LOD item next to B5. **Adapted:** the GPU CBT and its passes become a JS tree; the vertex decode is direct.
2. **The same LEB mesh for the lake (Batch A2 geometry).** Use the bisection mesh, cut to the lake's bounds, instead of a projected grid. Classify on the *displaced* Gerstner surface (the talk feeds displaced positions back into Classify), and do the Gerstner displacement in the vertex shader. It is a nice tie-in, since the talk's main demo is an FFT ocean. A projected grid or LOD rings are still simpler for a 420 m lake (below). **Adapted** (CPU tree, GPU displacement).
3. **Geomorphing on top of LEB.** Not in the talk. The talk relies on sub-pixel triangle sizes, but Render Lab's thresholds will be coarser, so pops would show. A new LEB vertex is the midpoint of its parent's longest edge, so blend its height from the edge midpoint's interpolated height to the true height over a morph factor taken from how far the projected area is past the split threshold. Pass it as a per-triangle attribute, or compute it in the vertex shader from the parent vertex (the talk's 4th position). **Direct** in WebGL 2.
4. **CDLOD / clipmap rings as the simpler terrain alternative.** Not in the talk. A quadtree of fixed N×N grid patches drawn instanced, picked by distance, with vertex morphing toward the coarser level at the boundaries (CDLOD), or nested camera-centred rings (geometry clipmaps). Heights come from a texture baked from `heightAt`. This is the standard answer for one heightfield and is cheaper to build than LEB. It is a good "Terrain LOD: CDLOD" comparison option. **Direct.**
5. **Projected grid or LOD rings for the lake (already in A2).** For a bounded lake seen from shore height, a camera-centred ring mesh (2–3 rings, morphed seams) or a projected grid is the pragmatic choice. The talk's point about hybrid near/far representations being fragile with free cameras argues for one continuous mesh (rings or a projected grid) over separate near and far water systems. **Direct.**
6. **Screen-space area as the LOD metric everywhere.** The Classify rule (split if projected area > threshold, merge if the parent's projected area < threshold) is the "screen size, not distance" LOD rule and hysteresis that B5 already asks for. Reuse it for trees and grass chunks: switch on projected bounding-sphere area, and switch back using the coarser level's area. **Direct.**
7. **Visibility buffer + material pass.** The demo shades this way: one cheap geometry pass, then materials per pixel. In three.js / WebGL 2 you could write triangle IDs to an integer render target and shade in a full-screen pass. But that does not fit `MeshStandardMaterial`, CSM or the existing post chain. **Not worth it** for Render Lab (a forward renderer with three.js materials); listed for completeness.
8. **Full GPU CBT (WebGPU track).** Compute, storage-buffer atomics, workgroup memory and `dispatchWorkgroupsIndirect` all exist in WebGPU, so the pipeline could be ported. WGSL has no 64-bit integers and no f64, so you would use 32-bit heapIDs (fine at Render Lab's scale) and emulated doubles for planet scale. **Needs WebGPU.** Only worth it after a WebGPU port, as a showcase.
9. **Transform-feedback variants (WebGL 2).** Transform feedback can do the *Evaluate LEB* step: heapID in → 4 positions out, per bisector. With a readback it can also output Keep/Split/Merge flags per triangle. But it cannot scatter, so there are no atomics, no allocation and no split propagation. Topology changes must happen on the CPU, which then needs the classification flags back. That is a GPU→CPU readback with latency or stalls. The CPU can compute the projected area of ~50K triangles itself in well under a millisecond (inference), so a TF classify step gains nothing. **Not recommended.** Use option 1 (CPU tree, GPU vertex decode) instead.

## Not applicable
- **Planet-scale precision work** (double matmul chain, matrix cache to cut 64 matmuls to 12, camera-relative planet coordinates): Render Lab is 1.4 km, so fp32 and a 32-bit heapID are enough.
- **The GPU memory manager itself** (groupshared bit-packed tree, the 32 KB DX12 limit, book/cancel, atomic bit sets, three-pass reduction, indirect-dispatch queues): needs compute and atomics. WebGL 2 has neither; it belongs to a WebGPU track (item 8).
- **Hardware ray tracing of the CBT mesh** (TLAS/BLAS rebuilt every frame): there is no RT in WebGL or WebGPU.
- **Nanite comparison**: already in NATURE.md's "Not planned".
- **Data generation** (the FFT spectra and NASA maps themselves): the talk leaves this out. The FFT ocean option in NATURE.md A2 covers the Render Lab side.
