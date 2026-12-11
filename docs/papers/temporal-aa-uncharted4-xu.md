# Temporal Antialiasing in Uncharted 4

**Source:** Ke Xu (Naughty Dog), SIGGRAPH 2016 Advances in Real-Time Rendering in Games course (*s16_Ke*). Slides with text (99 pages), no notes. An implementation-detail TAA talk: jitter, motion vectors for everything, neighbourhood clamping, adaptive blending, **stencil-based ghosting fixes**, and using TAA to amortise sampling (reflective shadow maps).

Related: [CoD variable rate RT (Olejnik)](cod-variable-rate-ray-tracing-olejnik.md) and Batch 0's history module rely on the same reprojection; [FSR 1](fsr1-upscaling-unity-lottes-garcia.md) needs TAA's output as input.

## Summary

**Why TAA.** PBR (Disney BRDF) made **specular/shader aliasing** much worse than last gen; it shows mostly as temporal shimmer, can't be fixed by FXAA-type edge AA, and super-sampling is too costly. TAA needed only code changes, no art pipeline changes.

**Basics.** Super-sampling spread over frames. Jitter the projection each frame by a **Halton** (2, 3) sample, converted to NDC offsets. Pipeline: depth → G-buffer → deferred lighting (HDR) → **TAA** → post (tonemap, motion blur) in LDR. Output is the history for next frame — **fp16**. Static case: `lerp(history, current, 0.05)`.

**Motion vectors for everything** (RG16F in the G-buffer pass, current and previous clip positions with the jitter removed): last frame's camera, every object's previous transform, skinned meshes skinned twice (previous bone poses), **procedural animation** (vegetation, hair, water vertices) evaluated twice with the previous frame's time (must be deterministic), **scrolling UVs** converted to screen motion by solving `ΔU = ddx(U)Δx + ddy(U)Δy` (and V) for Δx, Δy, and planar reflections (a separate reprojection through the mirror using the stored previous reflection camera and depth). Unsupported: complex texture animation (smoke, water flow, clouds) and transparents (artist-controlled motion-vector opacity). Drawing things after TAA makes them jitter; only rain, tracers and sparks got away with it — "once TAA, go all the way". Precision jitter far from the origin fixed with a camera-relative "alternative world space".

**History.** Sample with a **linear** filter at `uv + motion` (point sampling can land on an unrelated pixel; linear blurs a bit). Mismatches (disocclusion, off-screen, lighting change, across an edge) handled by **clamping** history to the **3×3 neighbourhood min/max** per channel (Dust 514). Blend factor dynamic (UE4-style): higher at low local contrast, lower for sub-pixel motion and when history is near the clamp. A **sharpen** pass after (0.15 ms) counters blur.

**Ghosting** remained where the neighbourhood range is huge (dense grass, bright bumpy surfaces in the dark), making the clamp useless:
1. **Stencil ghosting bits** (2 bits, objects tagged by artists from QA reports): if the previous frame's bits at `uvLast` differ from the current ones, blend factor = 1 (drop history) — except on edges, detected by any differing bit in the 3×3.
2. With no history, newly revealed pixels looked sharp and aliased → output a **3×3 Gaussian-blurred current colour** instead.
3. A 1-pixel ghost remained because colour history is linear-sampled but stencil is point-sampled → **expand tagged objects' stencil by 1 px** (take the stencil of the nearest-depth neighbour; 0.4 ms), compare expanded versions, detect edges with the unexpanded. Avoid tagging grass; motion blur hides the rest.
Off-screen history → blend factor 1 with the blurred current colour.

**Cost:** main TAA < 0.8 ms on PS4 at 1080p, plus motion vectors, sharpen 0.15 ms, stencil expand 0.4 ms.

**Amortising with TAA.** **Reflective shadow maps** for the flashlight bounce: TLOU (PS3) used a 16×16 downsampled VPL buffer at quarter res — blurry and aliased. U4 lights at 1080p from all 64k VPLs of a 256² RSM by having each pixel sample **16 VPLs** from a **low-discrepancy** sequence such that every 64×64 tile covers all 64k, different each frame; TAA converges the noise with no TAA changes. Also used for SSR, shadow blur, SSAO, near-camera transparency, LOD transitions, hair transparency. Unsolved: unsupported motion vectors (some particles/water look better without TAA), downsample-and-blur isn't TAA-friendly (half-res SSR failed), TAA works better at higher frame rates. Debug tip: stop convergence while paused to see artefacts.

## Techniques

- Halton (2,3) projection jitter; fp16 history.
- Motion vectors for skinned, procedural (double-evaluated), scrolling-UV and planar-reflection surfaces; camera-relative world space.
- Linear history fetch, 3×3 min/max clamp, contrast/motion-adaptive blend, post sharpen.
- Stencil ghosting bits with 1-px expansion; blurred current colour on history rejection.
- Spreading many-sample effects (RSM with 16 of 64k VPLs per pixel) across frames for TAA to converge.

## For Render Lab

Render Lab's "TAA" is three's `TAARenderPass` (in `src/post.ts`), which re-renders jittered copies of the frame while the camera is still and has no reprojection, so jittered effects can't converge while moving. Batch 0's history module did reprojection per effect; the main image still lacks it.

- **New I item: real TAA (direct).** A reprojecting TAA pass replacing `TAARenderPass` when moving (**AA: TAA (accumulate when still) / TAA (reprojected)**): Halton jitter on the camera's projection, a velocity target (motion blur already keeps the previous view-projection; add per-object previous matrices and double-evaluated wind/grass/water vertex animation via the Batch 0 feature layer — the B3 wind module must be deterministic in time), linear history fetch, 3×3 clamp (or variance clip), adaptive blend, a cheap sharpen. Ghosting fixes: an **ID/stencil bit** for the boat and other movers with 1-px dilation, blurred current colour on rejection. This becomes the input for I4's upscaler and lets every jittered effect (A1, C3, F4, E2) skip its own accumulation where TAA suffices. **Show: TAA rejection** (history dropped, clamped, kept).
- **Motion vectors for UV scrolling (direct):** the water normal maps and the cloud layer scroll; solve the 2×2 system from `dFdx/dFdy` of the UVs so they don't smear.
- **F4 / E7 (direct).** The RSM trick: for any many-sample effect, pick a different low-discrepancy subset per pixel and frame so a screen tile covers the whole set, and let TAA converge it — e.g. a **flashlight bounce** from a 128² RSM for a night "flashlight" mode, or festoon bulbs (each pixel 4 of 300 per frame).
- **Phone preset:** TAA's "works better at higher frame rate" note argues for keeping FXAA/SMAA on low-fps phones.

## Not applicable

- PS4 timings, artist QA tagging workflow.
