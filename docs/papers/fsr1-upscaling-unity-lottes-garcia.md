# AMD FidelityFX Super Resolution 1.0 in Unity HDRP

**Source:** Timothy Lottes (Unity, formerly AMD, FSR 1.0 author) & Kleber Garcia (Unity HDRP), SIGGRAPH 2021. Slides with speaker notes. Part 1 is the **EASU** spatial upscaler (and RCAS sharpener); part 2 is HDRP integration: where in the pipeline to upscale, dynamic-resolution aliasing of render targets, colour space, mip bias, and low-res transparency.

Related: [Software VRS in CoD (Drobot)](software-vrs-cod-drobot.md) argues for shading rate over resolution; [HypeHype mobile renderer](hypehype-mobile-renderer-aaltonen.md) covers the same mobile budget pressures.

## Summary

**Goals.** Fit into **dynamic resolution scaling** (scale may change every frame), easy to port, and **add no temporal artifacts**: purely spatial upscale + sharpen, so whatever AA feeds it, no flicker or ghosting is introduced. It should make existing edges look native without inventing new ones. Source on GPUOpen: a portability header plus an algorithm header (~5 algorithms).

**EASU** (Edge Adaptive Spatial Upsampling) — "a locally adaptive elliptical Lanczos-like filter", meant to beat CAS + hardware (separable Lanczos-looking) scaling. **Requires good AA input**; it is not AA.
- **12-tap** circular kernel (not 16): 36 registers in fp32, all taps kept in registers through analysis and filtering (target ≤ 64 VGPRs). Tap layout is a plus-pattern so `gather4` (SoA, packed fp16) lands exactly the needed texels.
- **Analysis** on the 4 inner texels of the 2×2 quad (luma ≈ R + 2G + B), each with a **central-difference direction** and a **feature length** from 3 texels horizontally and vertically: a luma reversal (black→white→black) means a thin feature → small kernel; no reversal → long edge → long kernel. Results bilinearly interpolated to the output position — a merged analysis pass instead of a memory round trip.
- **Kernel shaping:** rotate by direction; stretch X from 1 (axis-aligned) to √2 (diagonal) and Y from 1 (thin features: small symmetric kernel that stays inside the feature) to 2 (long edges).
- **Kernel:** polynomial approximation of Lanczos-2 split into base × window (no sin/rcp/sqrt); window length adapts: ±√2 truncates the negative lobe (less sharpening, no ringing), ±2 has a strong negative lobe that restores edges.
- **Deringing:** clamp output to the min/max RGB of the local 2×2 — removes ringing and limited-window artifacts.
- **Colour space:** run in **perceptual** space (sRGB, gamma 2.0/2.2), because AA produces perceptually even edge gradients. Convert in the *previous* pass, not 12 times per pixel; filtering in perceptual space is acceptable.

**RCAS** (robust contrast-adaptive sharpening) follows EASU to restore detail.

**HDRP integration.**
- Two scaling points: **before post** (TAA upsample, checkerboard — post runs at full res and DoF becomes the bottleneck) or **after post** (post at low res, upscale at the very end). FSR goes after post: uber post (after bloom and tonemap) writes **√colour** (gamma 2.0 "perceptual"), EASU upsamples, convert back to linear, RCAS.
- Dynamic res via **software aliasing** (one max-size target, viewport subset, UVs scaled and **clamped half a texel** from the edge so bilinear never reads outside) or **hardware aliasing** (placed resources in a heap, faster but descriptors per resolution must be recycled).
- **Mip bias** = log2(render width / output width) (negative), applied with `SampleLodBias` to **material** textures only, not system textures (G-buffer, LUTs).
- **Low-res transparency** (half-res particles with downsampled depth) gets an artist-set **minimum resolution**, otherwise DRS shrinks an already-half-res buffer too far.
- Cost at 2160p on PS4 Pro, unoptimised fp32: EASU 0.43 ms, RCAS 0.16 ms.

## Techniques

- EASU: 12-tap, direction + feature-length analysis on a 2×2 quad, rotated/stretched Lanczos-2 approximation with adaptive window, 2×2 min/max deringing.
- Upscale in gamma-2.0 space after tonemapping; RCAS in linear after.
- After-post upscaling point for dynamic resolution.
- Viewport-subset dynamic resolution with clamped UVs.
- Negative mip bias = log2(render/output) on material textures only.
- Minimum resolution clamp for low-res transparency under DRS.

## For Render Lab

Render Lab today scales resolution through `renderer.setPixelRatio(devicePixelRatio × renderScale)`, so the browser upscales the canvas bilinearly; the Phone preset uses render scale 0.7 with dynamic resolution.

- **New H item: upscaler (direct).** An **Upscaler: browser bilinear / EASU + RCAS** select. Render at `renderScale` into the composer, run post at low res, tonemap, write √colour, EASU to the canvas size, RCAS. A single full-screen pass each; EASU's 12-tap + polynomial kernel ports to GLSL or TSL unchanged (FSR 1 is MIT-licensed; fp16 packing is optional). The biggest win is on the Phone preset. **Show: upscale analysis** (direction and feature length as colour).
- **Mip bias (direct).** Apply `log2(renderScale)` as a texture LOD bias on material textures (cobbles, terrain detail, bark) when render scale < 1, via the Batch 0 feature layer; leave LUTs and render targets alone. In WebGL there's no sampler-level bias, so it's a `texture(…, bias)` argument in the feature.
- **AA ordering.** EASU needs AA input: FXAA/SMAA/TAA must run before it, at render resolution. Document that MSAA 4× + EASU is the cheapest clean phone combo to test.
- **Dynamic resolution (direct).** If dynRes changes the composer size every frame, use Unity's software path instead: allocate at max size, set a viewport, scale and clamp UVs (half texel) in every post pass — avoids reallocating targets. Under WebGPU the same applies; render bundles make the per-frame viewport change free.
- **Low-res particles.** When H3 / Drobot's half-res VFX lands, clamp its minimum resolution so render scale doesn't compound it.
- Later comparison: TAA-upsample (before post) vs FSR (after post) — the talk's trade-off, measurable with the Batch 0 GPU timers.

## Not applicable

- Packed-fp16 / A16/D16 instruction specifics, console descriptor heaps.
