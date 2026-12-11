# Software-Based Variable Rate Shading in Call of Duty: Modern Warfare

**Source:** Michal Drobot (Infinity Ward / Activision), SIGGRAPH 2020 Advances in Real-Time Rendering in Games course. Slides only (128 pages), **no speaker notes**; many slides are in-game captures with a one-line label, and the argument between them is reconstructed (*inferred* where marked). HLSL snippets are on the slides. The talk describes "IW8 VRS 2.0" (shipped in a July 2020 update): variable rate shading done in software on every platform by rendering into a **4× MSAA "swizzled" target** at half resolution and using **stencil** to switch off sample planes per 2×2 quad, with an image-based rate classifier, temporal history, deblocking and compacted compute passes.

Related: [Hable's VRS with a visibility buffer](visibility-buffer-vrs-hable.md) cites this talk; Hable does the reconstruction with a VBuffer and an edge search, Drobot with MSAA planes and codebooks. [CoD VRRT (Olejnik)](cod-variable-rate-ray-tracing-olejnik.md) is the same team's later variable *ray* rate work.

## Summary

Hardware VRS (DX12 Ultimate: Tier 1 per draw, Tier 2 per ≥ 8×8 screen tile) arrived on Turing, RDNA2, Gen11 and the new consoles. CoD already had a **multi-res** pipeline for VFX (Drobot 2017): particles tagged low-res rendered into a 4× MSAA target that aliases a half-res buffer, giving 3–3.8× speed-ups on tagged materials (VFX 5 ms full res → 2.4 low res → 2.8 multi-res) for a 0.3–0.4 ms resolve.

**Experiment 1** applied the same trick to opaque geometry with per-draw rates (Tier 1 equivalent) and failed: manual tagging was a lot of work and IQ "doesn't hold up at all distances"; all-2-sample lost visible quality for too little gain; all-1-sample gained 2.7 ms with "unacceptable IQ". The reason is **quad occupancy**: 132k triangles over 886k pixels (6.7 px per triangle). Rendering at fewer samples raises time per megapixel (1.0 → 1.54 ms/MPix) because each small triangle still launches whole 2×2 quads. Occupancy = `pixels rendered / (4 × quads formed)`: 25 px in 9 quads = 69%; at lower resolution 6/12 = 50%; MSAA generates quads per colour plane, lowering it to 48%; stencil can kill single samples but only killing all of a quad saves work.

**Software VRS 2.0** therefore works at **quad (2×2 pixel) granularity**, much finer than hardware's 8×8/16×16 tiles:
- Render the frame as 4× MSAA at half resolution ("swizzled": the 4 sample planes are the 4 pixels of each 2×2 quad, a square pattern with a **rotating provoking pixel** so the always-shaded sample moves around the quad).
- A **PrimID / depth / stencil prepass** at 4× MSAA (with FMask compression, PS iteration count 1): cheaper than the plain prepass (2.4 → 1.7 ms in one shot), and its FMask tells which quads contain geometric edges.
- An **image-based gradient classifier** picks, per quad, one of 4 modes: **1 sample**, **ΔH** (2 samples, horizontal), **ΔV** (2 samples, vertical), **all 4**. A 4-frame history keeps it stable.
- Forward+ opaque draws run at per-sample rate with a **stippled stencil** generated from the mask, so killed sample planes are skipped.
- **Resolve and deblock** fills the missing samples by interpolation codebooks, not plain duplication.
- Compute passes (lighting jobs, post) iterate only live sample planes and **compact waves**.

Results: −1 ms and −2 ms at 1080p on PS4 in two scenes (16.55 → 15.46, 15.65 → 13.61 ms); at 4K with dynamic-resolution steps 100% → 50%, VRS saves 20% → 13% of the frame (5.1 → 2.2 ms); at 900p 9% → 4%. **Larger tiles hurt**: forcing 4×4 tiles costs 8% more and 8×8 tiles 19% more than 2×2. Conclusion: pick and choose parts of the pipeline (table below); prefer shading-rate scaling over resolution scaling; great for high resolutions and high-PPI screens.

## Techniques

### Image-based gradient classifier (per quad)
- Threshold from **Weber-Fechner just noticeable difference**: `threshold = vrsQualityThreshold · max(min luma of the 3×3 neighbourhood, deviceBlack)`. Dark areas get a lower absolute threshold, bright areas a higher one.
- Horizontal measure: `dh = max(|W − M|, |E − M|, |NW − NE|, |SW − SE|)` (first and second-derivative-like terms); same for vertical.
- Codes: `0` none, `DH` 1, `DV` 2, `ALL` 3 (`DH | DV`). OR across the quad with `ddx`/`ddy` so the quad takes the union.
- Run on the previous frame's image (rate prediction relies on temporal coherence); also used to detect edges for SMAA.

### Gradient history
- Motion, disocclusion and TAA jitter all corrupt a one-frame estimate. Lei Yang et al. (2019) propose spatial smoothing and motion compensation; CoD instead uses **conservative temporal accumulation**: a FIFO of the last **4** frames of 2-bit codes packed in one 8-bit texel, rolled each frame, **reprojected with velocity** and disocclusion rejection (Jimenez 2017), and **OR'd** to get the rate. A quad drops its rate only after 4 calm frames.

### Render mask
- Per quad: the 8-bit reordered **FMask** (geometric edges: which samples belong to different triangles) or the 2-bit image mask. If both ask for ≥ 3 samples, prefer the geometric mask — cheaper and better for heavy geometric discontinuity like alpha-tested grass. Code on the bonus slide.
- Written straight into the 4× MSAA stencil (aliased as a `uint` texture) as a stippled pattern, plus a wave-packing buffer.

### Prepass with manual coverage
- Alpha test in the prepass writes `SV_Coverage` manually: evaluate opacity at the 4 sample UVs from `uv ± 0.5·ddx/ddy` and set the coverage bits. Per-sample interpolation; mip bias −1 and derivative scale 0.5 to match non-swizzled rendering.
- Depth/stencil decompression and Hi-Z pyramid 44% faster, PrimID processing 43%, velocity resolve 15% thanks to MSAA compression; low-res passes can just read plane 0 (−75% bandwidth).

### Opaque draws
- 4× MSAA swizzled, per-sample execution, FMask compression off on colour, **depth-equal** test (no alpha test in opaque), stencil test against the stippled VRS stencil.

### Resolve and deblocking
- Read the quad's mask, then per mode: geometric → resolve via FMask; image → **interpolate** missing samples from available samples in the quad and its neighbours (checking each neighbour's own mask; fall back to the first available sample). 1-sample quads interpolate from 4 neighbouring quads, ΔH/ΔV along the shaded direction.
- More complex schemes (diagonals, long edges, all 1/2/3/4 combinations) are expressed as **codebooks**: a LUT indexed by the 3×3 neighbourhood's codes (9 × 2 bits = 18-bit space, 8-bit reconstruct code), as in Drobot's CRAA (2014). Hardware VRS (raw, blocky) vs software (deblocked) comparisons show the difference.

### Compute jobs on sparse samples
- **Plane iteration:** per 16×16 tile, OR the live planes and run one pass per lit plane (indirect dispatch).
- **Wave compaction:** per tile, order live samples by plane and pack them into 64-thread waves (4-bit x/y offsets, 2-bit roll count); the first plane is always live so it isn't compacted. Sun-visibility job: 0.77 ms all samples → 0.70 plane iteration → **0.57 ms** compacted (74%).

### Future work
- Transparent VFX: they reuse the opaque mask, so smoke over a quiet area still shades at a high rate. Plan: a separate VFX rate from a "trans mask" (luma difference between the opaque and after-transparent images, already used by TAA).
- Dynamic VRS instead of dynamic resolution (keeps silhouettes); more post passes VRS-aware with one final deblock; a VRS-aware TAA that reads subsamples directly; route low-occupancy draws to deferred or visibility-buffer shading per tile.

| Pipeline | MSAA prepass | Wave compaction | VRS draws | VRS-masked post |
| --- | --- | --- | --- | --- |
| Forward+ | +++ | +++ | ++ (+++ transparent) | +++ |
| Deferred | + | +++ | n/a (+++ transparent) | +++ |
| Visibility buffer | +++ | +++ | +++ | +++ |
| Ray tracing | ++ | +++ | n/a | +++ |

## For Render Lab

H3 already plans reduced-rate expensive passes with Hable's reconstruction and an "optional content-adaptive rate per 8×8 tile", and the Hable summary's item 3 invented that classifier ("our extension, not in the talk"). This talk is the real classifier, and its numbers argue for **2×2** granularity rather than 8×8.

1. **H3's rate classifier = Drobot's.** Per 2×2 quad from last frame's output: Weber-Fechner threshold on the neighbourhood min luma, horizontal/vertical gradient measures, 4 modes (1 / ΔH / ΔV / all) instead of only ½ checker and ¼ grid. **4-frame history** packed in one `R8UI` texel, reprojected with the existing velocity (motion blur already keeps the previous view-projection) and OR'd, so rates drop only after 4 calm frames. One **quality threshold** slider. **Show: shading rate** colours the 4 modes. **Feasibility: direct** (integer textures in WebGL 2; `ddx`/`ddy` OR-merge becomes a small 2×2 gather in a fragment pass).
2. **Directional modes in reconstruction.** Extend H3's packed sparse targets to the ΔH/ΔV patterns (2 samples per quad on a row or column) and reconstruct by **interpolating along the shaded direction** (deblocking), falling back to Hable's edge-respecting search across geometric edges. Toggle **Reconstruction: duplicate / deblock / edge search** to show HW-VRS-style blockiness against the fixes. **Feasibility: adapted.**
3. **Low-res particles with depth-aware composite (multi-res VFX).** Render the fog particles, smoke cards (H5) and later E3 smoke at half resolution into their own target and composite with a depth-aware upsample. CoD's 3–3.8× on tagged VFX is the motivation; a per-particle-system **"low res"** flag mirrors their tagging. The MSAA-aliasing trick itself isn't possible in WebGL 2 (no multisample texel reads, no sample-mask output); after the WebGPU port, multisampled `textureLoad(…, sampleIndex)` and `@builtin(sample_mask)` make an experiment possible. Where: H (new item), E3. **Feasibility: direct** (plain half-res), 🧮 for the MSAA-aliased version.
4. **Manual alpha-test coverage for MSAA.** Grass, leaf cards (B1) and impostor edges under MSAA: compute coverage per sample from `uv ± 0.5·dFdx/dFdy` and output it — in WebGL 2 only as alpha-to-coverage (B1 already plans it); in WebGPU via `sample_mask`. Note for B1/B6. **Feasibility: adapted** / 🧮.
5. **Prefer rate over resolution.** When `dynRes` would drop resolution, lower the H3 rate first (silhouettes stay sharp). A **Dynamic: resolution / shading rate** toggle for the frame-time governor. Where: H3, existing `dynRes`. **Feasibility: direct** once item 1 exists.
6. **Quad occupancy numbers for the ⓘ text** of B5's "Show: quad utilisation": 25 px / 9 quads = 69%, at lower resolution 50%, under MSAA 48%; small triangles make lower-rate shading *more* expensive per pixel. **Feasibility: direct.**

## Not applicable

- MSAA swizzle, FMask compression and stencil-aliased-as-uint tricks: console/D3D12 memory layouts. WebGPU exposes multisampled textures and sample masks but no FMask or control over sample positions; the software-VRS draw path as shipped is out of reach.
- Wave compaction with ballots and indirect dispatch: needs subgroup operations (only an optional WebGPU feature today) and compute. The plain idea — skip whole tiles with no live samples — survives as tile classification in H3.
- The timings (PS4, 4K/900p dynamic resolution) don't carry over.
