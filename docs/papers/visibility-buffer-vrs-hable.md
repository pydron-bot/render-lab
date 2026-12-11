# Variable Rate Shading with Visibility Buffer Rendering

**Source:** John Hable (Visible Threshold, LLC), *Variable Rate Shading with Visibility Buffer Rendering*, SIGGRAPH 2024 Advances in Real-Time Rendering in Games course. Slides only (185 pages); the PDF has **no speaker notes**, so this summary rests on slide text, code and figures. The deck gives no link to itself. It cites the author's two earlier posts, http://filmicworlds.com/blog/visibility-buffer-rendering-with-material-graphs/ and http://filmicworlds.com/blog/software-vrs-with-visibility-buffer-rendering/, and Drobot's *Software-based Variable Rate Shading in Call of Duty: Modern Warfare* (SIGGRAPH 2020). The talk covers how a visibility buffer (triangle IDs per pixel) lets you shade at 1×, ½ or ¼ rate in software at any triangle size, and how the shaded samples are rebuilt into a full image with sharp geometric edges. It ends with a bounded-memory OIT built on the same parts.

Related: [Variable Rate Ray Tracing in CoD (Olejnik)](cod-variable-rate-ray-tracing-olejnik.md) covers variable *ray* rates, history-driven rates and budgets for denoised effects. This talk is about variable *shading* rate for materials and lighting, with spatial (not temporal) reconstruction. The two fit together; see "For Render Lab".

## Summary

The argument starts from perception: "we don't see pixels, we see gradients." Geometric borders matter most, texture detail matters less, and smooth shading is barely noticed. So shading can run at a lower rate as long as **geometric edges stay at full resolution**. Plain upsampling gives up those edges.

Hardware VRS can't deliver this with dense geometry, because pixel shaders run in 2×2 quads and every triangle that touches a quad pays for the whole quad. The talk's table (PS invocations per pixel):

| Triangles | Regular | HW VRS 2×2 | Software VRS (VBuffer) |
| --- | --- | --- | --- |
| Large | 1× | 0.25× | 0.25× |
| ~10 px | 2× | 1× | 0.25× |
| 1 px | 4× | 4× | 0.25× |

A visibility buffer fixes this. Pass 0 rasterises only a 32-bit ID per pixel. Later passes are compute: they fetch the triangle, interpolate attributes, evaluate the material and light the result. These passes cost about the same whatever the triangle size, and they can shade any subset of pixels. A reconstruction pass then fills each unshaded pixel from up to four shaded neighbours on the same surface, never crossing an ID/depth/normal edge.

Results on an RTX 3070 at 1080p (D3D12, "March of the Monkeys" scene, material + lighting only):

| Path | ms |
| --- | --- |
| Forward | 2.47 |
| Deferred | 1.94 |
| VBuffer 1× | 1.67 |
| VBuffer 2× | 1.44 |
| VBuffer 4× | 1.35 |
| VBuffer 4× variable | 1.47 |

The author's conclusion: VBuffer wins with high triangle density, complex material graphs and strong GPUs. Forward or G-buffer wins with low density, simple materials and weak GPUs. VBuffer is the better approach "eventually", and anyone who switches should expect to maintain the legacy path "forever". A side slide on Visible Threshold's stack says WebGPU is "quickly gaining adoption" and WebGL is an "acceptable fallback".

## Techniques

### Quad utilisation (why hardware VRS fails on small triangles)
- Pixel shaders always run as 2×2 quads. Lanes outside the triangle become helper lanes, whose results are discarded but still cost time. Each triangle that touches a quad gets its own quad, so it behaves like overdraw.
- Medium triangles (~10 px): the ideal shape costs 1.2× (10 active lanes, 2 helpers, 83% utilisation). Averaged over grid alignment, a 4×4-ish blob costs 1.9× (53%), an 8×2 L-shape 2.1× (48%) and a thin diagonal 3.1× (32%). Rule of thumb: large 1×, medium 2×, 1-pixel 4×.
- With hardware VRS each quad covers 4×4 pixels, but any triangle that touches it still spawns one. That gives a 4× benefit on large triangles, 2× on medium and none on tiny ones.

### Visibility buffer layout and passes
- **Per pixel:** one `U32 = (drawCallId << NUM_TRIANGLE_BITS) | triangleId` (code on slide 53). No depth, barycentrics or attributes are stored besides the depth buffer, and no MSAA samples are discussed. The bit split isn't given. Clusters are 64 triangles, which suggests 6 triangle bits per cluster ID (*inferred*).
- **Pass 1 (compute):** decode the ID → `FetchInterpolators(drawCallId, triangleId)` → `MaterialEval` → write BRDF data (a G-buffer).
- **Pass 2 (compute):** read the BRDF data → `LightingEval`. The "1×" row of the results table also includes a reconstruction pass (0.38 ms).
- Deferred keeps the 4× quad cost in its G-buffer write, and forward pays it on everything. In VBuffer only the thin ID pass pays it. The cost is extra overhead (vertex fetch, more passes) and a lot more engineering: "theoretically simple … vastly more complicated in practice".

### Getting the primitive ID
- Options compared: `SV_PrimitiveID`, non-indexed drawing (3 vertices per triangle, ID as colour, 3× VS work), leading/provoking vertex with flat interpolation, mesh shaders, software raster (needs 64-bit atomics), and geometry shaders (inconsistent). The author wants "one solution for all platforms, no major performance cliffs", so mesh shaders and software raster count only as optimisations.
- Aaltonen's numbers (relative to baseline): leading vertex 1× / 1× / 1× (NVIDIA / AMD RDNA1 / Intel Gen12). `SV_PrimitiveID` 1.5× / 1.8× / 1×. Non-indexed 2.0× / 2.6× / 1.6×. **Leading vertex wins.**
- **Leading vertex algorithm:** reorder each triangle's indices so its provoking vertex is unique to it. That vertex then carries the triangle ID as a flat attribute and vertices are still reused. Steps: compute each vertex's valence. For each triangle, take the free vertex with the lowest valence. For triangles with none left, depth-first search for a free vertex and "rotate" assignments along the path. The provoking vertex is the first vertex on most APIs and **the last on OpenGL**.
- Clusters have 64 triangles and 64 vertices, made with a fork of meshoptimizer that reorders before emitting each cluster and pushes leftover triangles into the next one. If there are more triangles than vertices, some vertices are duplicated. The usual failure is a triangle with several valence-1 vertices.
- Packed cluster format: 64 reorder indices plus 2 × 6-bit local indices per triangle. That is 5.5 bytes per triangle against 12 for 32-bit indices, and 3.5 against 6 for 16-bit. Store the compressed form on disk and convert to leading-vertex or regular index lists at load time.

### Mesh pool and vertex animation
- Given a triangle ID you must fetch its three vertices, so all geometry lives in one big buffer. The author says this pays off even on mobile (HypeHype).
- Vertex animation such as wind runs three times per pixel in the material pass. Expensive animation is "a non-starter", so it gets **precalculated**, at a cost in memory and time.

### Derivatives without quads
- In compute shaders there are no implicit derivatives, so every `Sample` becomes `SampleGrad`. Barycentric derivatives come from the triangle's clip-space positions and the pixel's NDC (Schied & Dachsbacher 2015; code by McLaren and Hill). Then `InterpolateWithDeriv` returns the value, d/dx and d/dy as three dot products.
- A `Derived_float2 {val, dx, dy}` type, with derivative versions of every op (multiply, divide, cos …), carries derivatives from interpolators to texture coordinates. This needs "lots of maintenance", so the author generates material code from USD → MaterialX → MDL → HLSL, since MDL computes derivatives itself.

### Shading-rate patterns (how rate is decided)
- Four **global patterns**: **1×** (all pixels), **2× diagonal** (checkerboard), **4× grid** (one pixel per 2×2) and **25% noise-based** (a stochastic quarter of pixels; the "4× variable" row in the results).
- The slides describe **no content-adaptive rate selection**: no per-tile signal, thresholds or rate texture. The rate is set per frame/scene, and edge quality comes from reconstruction rather than from shading more at edges. The intro's priorities (borders > texture detail > smooth areas) motivate the approach but aren't turned into a classifier.

### Edge-aware reconstruction
- **Edge detection:** horizontal and vertical edge bits between neighbouring pixels, set when instance ID, depth or geometric normal differ. They are stored as bitmasks. Edge detection plus search costs about 0.11 ms (≈100 µs) at 1080p on a 3070.
- **Neighbour choice:** for each pixel, look in **4 regions** (quadrants, with diagonals assigned clockwise) for the nearest shaded pixel, prioritised by distance, within **radius 4**. Flood fill is too expensive. Instead the search follows **one hard-coded path** to each candidate. The path is valid only if no other shaded sample lies on it and it crosses no horizontal or vertical edge. Each path compiles to one Boolean expression, e.g. `valid_3_1 = !valid_1_0 && !valid_1_1 && !valid_2_1 && !edgeH_0_0 && !edgeH_1_1 && !edgeH_2_1 && !edgeV_1_0`. The talk calls this "similar in spirit to EQAA".
- **Bitmask form:** rows are evaluated 24 pixels at a time (4 padding pixels each side) with shifts and ANDs on `u32` masks.
- **Output:** for each direction an offset in [−4, 4] per axis (4 bits). All four (x, y) pairs pack into one `u32`, and the final colour blends those samples.
- **Pitfall:** some pixels have no valid neighbour; they show as red in the debug image. TAA "must handle invalid pixels".
- Reconstruction cost rises as the rate drops: 0.38 ms at 1×, 0.68 at 2×, 0.84 at 4× and 0.94 for 4× variable. At 4× it is most of the frame cost. The author says there is "significant room for optimization".

### Interaction with TAA and anti-aliasing
- Geometry (the ID buffer) is always at full rate, so silhouettes stay sharp. AA beyond that is left to TAA.
- The 1×, 2× and 4× patterns "work fine" with TAA. **The stochastic pattern ghosts when lighting changes:** the colour-clamp neighbourhood changes every frame, so the clamp becomes unreliable and "will require constant tweaking". The suggested fix is Drobot's history sample selection (CoD MW 2020).
- MSAA is not discussed.

### Measured results
- **Synthetic 2021 tests** (ms, material / lighting / other / total):
  - Large triangles: forward 1.60/—/0.59/2.19, deferred 1.07/0.75/0.59/2.41, VBuffer 1.12/0.79/1.04/2.95. VBuffer loses here because of its overhead.
  - 1-pixel triangles: forward 10.55, deferred 7.01, VBuffer 4.72 total. Going from big to tiny triangles multiplies material cost by 5.60× for forward, 4.35× for deferred and 1.52× for VBuffer. VBuffer's increase comes from vertex-fetch bandwidth and cache misses.
  - With 2×2 VRS on tiny triangles (hardware VRS for forward/deferred, software for VBuffer): forward is unchanged (1.00×), deferred material gets *slower* (1.09×), and VBuffer drops to 0.42× material and 0.32× lighting (ideal 0.25×). VBuffer adds about 1.14 ms of "other" for the VRS work, for a 3.72 ms total.
- **March of the Monkeys** (dense with LODs, flat areas, trivial material, depth prepass always on for DBuffer decals, sun with 4 cascades plus a spot light): times as in the Summary table. Per-pass at 1× / 2× / 4× / variable:
  - Material: 0.45 / 0.29 / 0.20 / 0.21 ms
  - Lighting: 0.70 (0.84 on the marker; adjusted for a gap seen in NSIGHT) / 0.36 / 0.20 / 0.21 ms
  - Other: 0.38 / 0.79 / 0.95 / 1.05 ms

  Lower rates "scale well for more complex materials". VBuffer 1× already beats forward (1.67 vs 2.47 ms) "and looks the same".

### Bounded sparse OIT
- Pass 1 rasterises transparent geometry with `InterlockedAdd` into a per-pixel `u32`: 8 bits count, 16 bits hash (a PCG hash of the mesh ID, made order-independent by summing), 8 bits overflow. At most 255 layers.
- Then choose sparse pixels within a fixed budget (**0.25× screen resolution**), prefix-sum and bump-allocate. Pass 2 writes visibility ID, depth and source XY per sample into one big buffer. Samples are sorted by material, shaded with ExecuteIndirect per material (G-buffer data plus coverage), lit like opaque, and sorted and blended per sparse pixel. The rest are reconstructed with the same search, using the **hash** instead of depth/normal/ID for edges, and finished with TAA.
- Cost: 2.00 ms against 1.91 ms for plain forward. Breakdown: count 0.22, choose 0.23, prefix sum 0.08, write vis 0.25, material 0.24, lighting 0.30, sort 0.12, merge 0.15, find 0.13, blend 0.15, other 0.14.
- Pros: fixed memory, scales with material complexity. Cons: many passes, and trouble with detailed geometry, though transparent materials are usually low-frequency. The target is a USD viewer for film-quality enterprise assets that must "just work".

## For Render Lab

Render Lab is forward, with no VRS, no compute and no `sampler2DMS`, and its scene has moderate triangle density and simple materials. By the author's own conclusion, a VBuffer is *not* a performance win for the main scene. What carries over is (a) reduced-rate shading with edge-aware reconstruction for the **expensive full-screen passes**, and (b) the debug views that show *why* quads and rates matter.

1. **Reduced-rate post passes with Hable-style reconstruction.** Run volumetric light (40 steps/pixel), god rays, GTAO and SSR (A1) at "2× checkerboard" or "4× grid" rate, then rebuild at full resolution with the 4-quadrant, radius-4, edge-respecting search. Do not use bilinear or bilateral upsampling.
   - In a fragment shader, skipping pixels with `discard` saves little because quads still run (*inferred* from the quad slides). So render the sparse samples into a **packed smaller target**: quarter-size for 4×, or half-width with a per-row offset for checkerboard. The reconstruction pass knows the pattern and maps back.
   - Replace the bitmask tricks with a small unrolled loop over 4 quadrants × hard-coded paths reading an edge texture.
   - Optionally alternate the pattern phase each frame so accumulation TAA fills in the gaps (*inferred*). Keep the pattern structured, not stochastic: Hable reports ghosting with noise patterns.
   - Where: the existing `volumetric`/`godrays`/`ao` passes in `post.ts`, A1 (SSR), E (froxel fog), C2 (clouds already plan quarter-res + reprojection).
   - Toggle: **"Effect shading rate: full / ½ checker / ¼ grid"**.
   - **Feasibility: adapted.**
2. **Edge buffer from ID, depth and normal.** Write a per-object ID with MRT from the forward pass (an `R16UI`/`R32UI` attachment; three's `WebGLRenderTarget` with `count: 2` and `RedIntegerFormat`). A post pass then writes 2 edge bits per pixel (right and down neighbour) into an `R8` texture, using the talk's criteria: instance ID differs, or depth/normal differ beyond a threshold. Reconstruction (item 1) uses it, and so can a later SMAA/edge-AA experiment.
   - Under MSAA 4×, integer attachments can't be resolved meaningfully and WebGL 2 can't read samples. Render the ID in a separate non-MSAA depth/ID prepass (*inferred*).
   - Where: new, a prerequisite of item 1. **Feasibility: direct** (integer MRT is core WebGL 2).
3. **Content-adaptive rate texture (our extension, not in the talk).** Hable's "borders > texture detail > smooth" ranking becomes a per-tile rate: 8×8 tiles from a downsampled pass.
   - Signals: luminance gradient of last frame's output, edge-bit count from item 2, DoF CoC and fog density (detail hidden anyway), and distance.
   - Thresholds pick 1×, ½ or ¼. Item 1's passes read it to choose their pattern per tile, with reconstruction that works across tile boundaries.
   - Add hysteresis per tile so rates don't flicker (*inferred*; the Olejnik note warns about the same thing with history).
   - Where: new, after item 1. **Feasibility: adapted** (fragment-pass reduction; no atomics needed).
4. **"Show: shading rate" debug view.** Overlay the rate per tile (green 1×, yellow ½, red ¼), plus edge bits, plus pixels with no valid neighbour (red, as in the talk). Add `shading rate` to the existing `view` select in `features.ts`. Where: with item 1/3. **Feasibility: direct.**
5. **"Show: quad utilisation" debug view.** The best teaching idea in the talk.
   - Write a flat triangle ID from the forward pass. In WebGL 2 there is no `gl_PrimitiveID`. Use `gl_VertexID / 3` on non-indexed geometry for a debug-only path, or `flat` varyings with an index list reordered so each triangle has a unique **provoking vertex** (last vertex by default in GL; `WEBGL_provoking_vertex` can switch it to first).
   - A post pass counts the distinct IDs in each aligned 2×2 block: quads launched ≈ that count, so cost per pixel ≈ 4 × count / covered pixels. This ignores hidden overdraw (*inferred* approximation).
   - Show it as a heat map. It makes the 4× cost of far trees and grass blades visible, which justifies impostors and LOD.
   - Where: B5 (LOD transitions) and B4 (impostors), next to "Show LOD colours". **Feasibility: adapted** (debug-only geometry path or a JS leading-vertex reorder).
6. **A VBuffer experiment as its own demo scene.** WebGL 2 can do it:
   - **Pass 0:** `RG32UI` or `R32UI` target with (draw ID, triangle ID) from flat varyings.
   - **Mesh pool:** all positions/UVs/normals packed in `RGBA32F` data textures, read with `texelFetch`.
   - **Material pass:** one full-screen pass decodes the ID, fetches 3 vertices, computes barycentrics and their analytic derivatives (the McLaren/Hill function ports to GLSL), and samples with `textureGrad`. Then it lights, and optionally shades only at ½ or ¼ rate with item 1's reconstruction.
   - **Scene:** a "dense field" (Hable's monkeys, or the forest at full LOD) with **Renderer path: forward / VBuffer 1× / ½ / ¼** and the quad view from item 5, reproducing the talk's tables in a browser.
   - **Costs:** three's materials can't be reused, so shaders are hand-written. Vertex animation (grass/tree wind) has to be precomputed per frame into a texture, and the talk warns this is costly. Per-material dispatch has no ExecuteIndirect: use one uber-shader or one full-screen pass per material with a stencil/depth-equal test (*inferred*).
   - Where: **new** (a "Geometry pipelines" batch), not the main scene. **Feasibility: adapted**; much simpler with compute → **needs WebGPU** to match the talk's structure.
7. **Analytic UV derivatives for screen-space texturing.** The `Derived_float2` / `textureGrad` approach fixes the mip seams that deferred decals (D4) and any full-screen pass sampling textures by reconstructed UV get at depth edges. There, `dFdx` on reconstructed UVs spikes and picks the smallest mip, causing 2×2 seams (*inferred*; a known decal issue). Where: D4, D1 (hex-tiling also needs explicit gradients). **Feasibility: direct.**
8. **ⓘ text.** The `renderScale`/`dynRes` explanations can add Hable's point that resolution scaling also loses edge sharpness, while variable rate keeps geometry at full resolution and drops only shading. The quad table is a good "why LOD matters" note for the tree LOD control. **Feasibility: direct.**

## Not applicable

- **Hardware VRS** (Tier 1/2 rate images, 4×4 quads): not exposed in WebGL 2 or WebGPU. Item 1 is the software replacement.
- **Mesh shaders, software rasterisation with 64-bit atomics, geometry shaders:** none exist in WebGL 2; WebGPU has no mesh shaders or 64-bit atomics either.
- **Bounded sparse OIT:** it needs `InterlockedAdd`, prefix sums, bump allocation and ExecuteIndirect. **Needs WebGPU** (compute + storage buffers). Render Lab's transparency (particles, water, glass-free scene) doesn't call for it today.
- **The 64-tri cluster format, meshoptimizer fork and multi-path serialisation:** only matter at shipping-asset scale. Item 5 needs a plain JS reorder at most.
- **USD → MaterialX → MDL → HLSL material pipeline:** Render Lab writes GLSL by hand and has no material graphs.
- **The ms numbers** are D3D12 compute on an RTX 3070 with dense geometry. None of them carry over to fragment-shader WebGL 2; any gain has to be measured in Render Lab.
