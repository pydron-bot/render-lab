# Bisection Based Triangulation of Catmull Clark Subdivision

**Source:** Jonathan Dupuy and Thomas Deliot (Unity Technologies), a 2-page talk abstract (2021, SIGGRAPH talk format; the PDF's header is the ACM template's placeholder). No slides; a supplemental video is referenced but not included. It extends the concurrent binary tree (CBT) terrain tessellation to **Catmull-Clark subdivision surfaces**: adaptive, crack-free triangulations of any quad/polygon control cage, computed and cached on the GPU.

Related: [Concurrent Binary Trees for large-scale terrain (Benyoub, Dupuy)](concurrent-binary-trees-large-scale.md) is the terrain/water use of the same data structure; [Adaptive Tessellation (Hable)](adaptive-tessellation-subdivision-hable.md) is the other "tessellation without a tessellator" approach in the plan.

## Summary

Tessellation shaders regenerate triangles every pass (shadow, depth prepass, visibility buffer…) or cache unindexed, redundant vertices. A compute-built adaptive triangulation stored once and drawn many times avoids both. The CBT already did this for square domains (terrain). Here, the triangulation is defined over a **halfedge Catmull-Clark subdivision** (Dupuy & Vanhoey 2021, a parallel halfedge refinement rule):

- **Bisectors:** triangles that split recursively into two. Each bisector references **three halfedges** of the subdivided mesh; its vertices are `Vert(h0), Vert(h1), Vert(h2)`.
- **Initialisation:** one bisector per **control-cage halfedge** h (not two per quad as in Velho & Zorin's 4-8 subdivision): `b⁰_h = (4h, 4h+2, 4·Next(h))`. Two bisection levels correspond to one Catmull-Clark level.
- **Refinement rule:** even levels `(h0,h1,h2) → (h0, h0+1, h0+2), (h2+2, h2+3, h2)`; odd levels `→ (4h0, 4h0+2, 4h1), (4h1, 4h1+2, 4h2)`.
- **Neighbours:** initial `n⁰_h = (Twin(h), Next(h), Prev(h))`, then `(n0,n1,n2) → (2n2+1, 2b+1, 2n0+1), (2n1, 2n0, 2b)` at every level. The first neighbour is always the one to which refinement must propagate.
- **Conforming triangulation (no T-junctions):** when a bisector splits, walk to its first neighbour's parent and split it too, up to ℓ times (Algorithm 1) — longest-edge-bisection style.
- **As integers:** each bisector is a binary-heap index (MSB = level, remaining bits = path); initial bisector h ↦ `2^⌈lg H0⌉ + h`. A CBT of depth `⌈lg H0⌉ + 2D − 1` (D = Catmull-Clark depth) stores every leaf; per frame, decode each leaf's halfedges by replaying the rule over its bits, test a refine/decimate metric, update, and render the leaves.

Cost on production assets: "a few milliseconds", negligible on top of the Catmull-Clark subdivision itself, inside Unity's CBT implementation.

## Techniques

- Halfedge-indexed bisection over a subdivision surface, initialised per cage halfedge.
- Neighbour tracking by closed-form index rules, which is what makes parallel crack-free refinement possible.
- Implicit integer encoding of triangles → CBT sum-reduction tree for allocation/compaction on the GPU.
- Arbitrary refinement metric (screen-space edge length, frustum, displacement error).

## For Render Lab

1. **D3 hero mesh alternative: subdivision surface + adaptive bisection.** D3 plans a displaced hero pillar/rock with Hable's instanced templates. A smoother path for an organic hero rock or the boat hull (A3): a low-poly Catmull-Clark cage, subdivided to depth D on the GPU, triangulated adaptively by screen-space edge length with this paper's rules, displaced by a height texture, and the **same triangle list reused** for the shadow map and depth prepass (the paper's motivation). Toggle **Hero rock: POM / templates / subdivision**. **Feasibility: 🧮** — needs compute + storage buffers for the halfedge arrays and the CBT, so it belongs after the WebGPU port. *WebGL 2 fallback (adapted):* uniform subdivision on the CPU at load and the bisection metric on the CPU per frame for one small mesh.
2. **Shared CBT module with A2/D7.** If A2 or D7 adopts the CBT for water or terrain (already listed as an option citing [CBT]), the same `cbt.ts` (sum-reduction tree, leaf decode, split/merge with neighbour propagation) serves both; only the leaf → triangle mapping differs (square domain vs halfedge triplets). **Feasibility: 🧮.**
3. **Show: bisection levels** — colour triangles by level, like the paper's figure, next to D3's edge-level wireframe. **Feasibility: direct** once item 1 exists.

## Not applicable

- Production-asset timings and the Unity integration specifics; no numbers given beyond "a few milliseconds".
- Creases, semi-sharp edges and boundary rules aren't discussed; Render Lab's hero mesh wouldn't need them.
