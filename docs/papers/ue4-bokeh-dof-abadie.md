# A Life of a Bokeh

**Source:** Guillaume Abadie (Epic Games), *A Life of a Bokeh*, SIGGRAPH 2018 Advances in Real-Time Rendering in Games course. Slides only (125 pages), **no speaker notes**; many slides are full-frame images (the *Reflections* Star Wars demo and Mike Seymour's digital head), so this summary rests on slide text and diagrams, with gaps marked *inferred*. The talk is the UE4.20 rewrite of Unreal's cinematic depth of field: a gather-based DoF made to behave like a scatter, with a hybrid sprite scatter for bright highlights, hole filling, full-resolution handling of slightly out-of-focus pixels and a procedural aperture.

## Summary

The old UE4 DoF had noise, blur discontinuities, hard foreground edges, and cost **12 ms** on a GTX 1080 at 1080p ("the absolute embarrassment"). The goals: high-end quality, scalability, real time. The new one costs **1.59 ms** on the same GPU at its fast settings, **5.5 ms** fully on at 1080p on PS4 Pro, and **3.38 ms** at 4K on a Titan V with everything on.

DoF runs **before TAA**, on scene colour, depth and velocity that match 1:1, and uses TAA as its final filter. Circle of confusion follows Potmesil: `CoC(z) = (1 − P/z) · MaxBgdCoC`, `MaxBgdCoC = A·F / (P − F)` (A aperture diameter, F focal length, P focus distance), negative in front of focus and positive behind.

Pipeline (foreground and background convolved separately at half resolution, recombined at full):

1. **Setup:** CoC-aware bilateral downsample to half resolution (no fore/background leaking), output RGB + CoC.
2. **Half-res TAA** on that output, with CoC-based history rejection, to stabilise colour.
3. **CoC flatten:** 8×8 tiles with min/max CoC for foreground and background.
4. **CoC dilate:** spread the tile min/max by the maximum kernel size (itself scatter-as-gather).
5. **Reduce:** a mip chain with CoC-bilateral reduction and HDR-weighted samples (Karis 2013); the kernel size picks the mip (cache coherence, fewer rings).
6. **Gather** per layer with **descending ring bucketing** (below), then a small **post-filter** to remove undersampling noise.
7. **Hybrid scatter:** pixels much brighter than their neighbours (quarter-res comparison) are removed from the gather (written black) and drawn instead as **sprites** via an indirect draw, with **scatter occlusion**.
8. **Hole filling** behind out-of-focus foreground, then **recombine** at full resolution with a brute-force full-res gather for slight out of focus, and the main TAA.

## Techniques

### Scatter-as-gather with an Octaweb kernel
- Each output pixel asks which input pixels would scatter onto it. Samples sit on fixed **rings** (the "Octaweb" layout: concentric rings, more samples on outer rings), the kernel radius varies per pixel (Scheuermann 2004), and the pattern gets a per-pixel random rotation from interleaved gradient noise (Jimenez 2014).
- **Fast gathering tiles:** tiles whose CoC range is narrow use a cheap path (shown green in the debug view).

### Descending ring bucketing (background occlusion)
- A gathered sample contributes only if its CoC reaches the kernel centre. Smaller CoC = closer to the camera, so closer out-of-focus layers should occlude farther ones.
- Gather **one ring at a time from the largest inward**. Two buckets accumulate colour, CoC and weight: **previous** (rings already done) and **current**. A sample goes into current if its CoC is about the ring's distance (compared against the "bordering radius"), and current also counts its samples.
- After each ring, either **add** current into previous or let current **occlude** previous (premultiplied RGBA "over"), with current's opacity from its average CoC and sample count. Clear current and do the next ring.
- **Density changes:** the sample density changes between rings (and between mips). Since there's no per-sample weight, amend the previous bucket's weight as a whole when density changes. Uses a dilated "minimum **intersectable** CoC" so a near background with small CoC next to a large blurred object isn't missed by a too-spread pattern (without it, only some pixels hit it, depending on the random offset).

### Hybrid scattering for highlights
- Gather undersamples small bright highlights (flicker, missing bokeh shapes). The reduce pass compares each pixel with its neighbours on a quarter-res buffer; outliers are written **black** in the gather input and appended to a list.
- An **indirect draw** scatters one sprite per listed pixel, additively, foreground and background separately. Limits for scalability: maximum sprite count and the neighbour threshold.
- **Scatter occlusion** (so far-background sprites don't draw over closer background): VSM's idea with CoC instead of depth. The gather already accumulates CoC; also accumulate **CoC²** per bucket → an occlusion buffer of E(CoC) and Var(CoC), no mip chain. The sprite shader reads it and fades its colour with Chebyshev's `Var / (Var + (d − E)²)`. Works because that buffer only holds a low-frequency signal (Tatarchuk 2013/2015 did similar).

### Hole filling
- **Foreground mirroring** (Jimenez 2014): for each ring sample, also take the opposite sample and use the min CoC of the pair before the intersection test, which fills the background seen through blurred foreground edges at no extra fetch cost.
- A **dedicated hole-filling gather** for in-focus areas behind foreground blur, only in tiles where foreground opacity is strictly between 0 and 1. Opacity falls with distance from the nearest foreground found; outputs **unpremultiplied** RGBA so recombine can adjust opacity.
- **Layer tightness:** sample opacity per layer is a function of CoC with a narrow ramp at ±t (slide 98), so foreground, in-focus and background layers cross-fade instead of switching.

### Slight out of focus
- Half-resolution gathering blurs pixels whose CoC is under a pixel or two, and upsampling blurs more. Recombine therefore gathers **at full resolution** for small CoC, one bucket.
- Full-res input isn't temporally stable (it's before TAA), and dilating flickering highlights by one pixel made the main TAA's neighbourhood clamp flicker. Fix (credited to Timothy Lottes): a **brute-force half-res gather** of all samples in a 3-pixel radius, then clamp the full-res stochastic gather's RGBA to the nearest 2×2 of that output (RGB for highlight stability, opacity for dithered materials like hair). The full-res samples come from a Sobol sequence mapped square-to-disk, sub-pixel accurate.

### Procedural diaphragm
- Bokeh shape computed, not a texture: aperture, maximum aperture and blade count as parameters, animated as the aperture changes, usable for gather and scatter.
- **Blade curvature:** max aperture = barrel diameter = blade curvature, so wide open the bokeh is a **circle**, and as f-stop rises it becomes a polygon of N blades (slides show a 5-blade aperture from round at f/1.4 toward a pentagon). Bokeh rotation = blade rotation / 2.
- Cost: only 0.12 ms when applied to the scatter only.

### Performance and scalability (PS4 Pro, 1080p)
| Configuration | ms |
| --- | --- |
| 4 rings, ≤3 density changes, fg+bg scatter, scatter occlusion, slight out of focus, separate hole fill, diaphragm on scatter | 5.50 |
| … without slight out of focus and hole-fill pass | 4.29 (−1.31) |
| … without diaphragm | 4.17 (−0.12) |
| … without scatter occlusion | 4.06 (−0.11) |
| 3 rings, no density changes | 2.67 (−1.39) |
| no scattering | 2.34 (−0.33) |
| (config not stated on slide, *inferred* minor change) | 1.86 |
| 3 rings or 2 on fast tiles | 1.59 (−0.27) |

Everything is opt-out at runtime or by shader permutation, and the maximum blur radius can be clamped. Ring count and density changes are the big costs; the visible features (diaphragm, occlusion) are cheap. With dynamic resolution, half-res TAA history resampling lost detail, so UE 4.19's temporal upsample lets DoF reduce at a **fixed** resolution. Future work: blade thickness and bending, temporal post-filtering of the gather, hair stability, foreground scatter occlusion, foreground ring bucketing, rings from smallest first with early out. A 4K close-up of Mike Seymour still costs 7.47 ms on a 1080 (3.78 ms the background gather) because of very large blur radii.

## For Render Lab

Render Lab's DoF is three's `BokehPass` (a single full-res gather with one focus distance, no CoC tiles, no layers, no highlights), with nothing in the Nature plan. This talk is a complete recipe for a proper camera DoF, and most of it is plain fragment-shader work; the sprite scatter wants WebGPU.

1. **New item: cinematic DoF** (under E, next to auto exposure, or its own "camera" item). Physical CoC from aperture (f-stop), focal length and focus distance; half-res CoC-bilateral setup; 8×8 min/max CoC tiles plus dilate; foreground and background gathered separately with an Octaweb ring kernel and blue-noise rotation (Batch 0); mirrored foreground for hole filling; layer-tightness opacity ramps; recombine at full res before TAA. Toggle **DoF: three.js / layered**. **Feasibility: direct** (all fragment passes on `RenderTarget`s; on the WebGPU port, three's `DepthOfFieldNode` is the drop-in baseline to compare against).
2. **Descending ring bucketing** as the background gather, with **Show: CoC tiles** (min/max, fast tiles in green). Ring count 2–5 as the quality control, mirroring the talk's biggest cost lever. **Feasibility: direct.**
3. **Highlight scatter.** The festoon lights (E7), lamps and the sun on wet stone are exactly the highlights gather loses. *WebGL 2:* draw one point/quad per quarter-res texel and collapse non-highlights in the vertex shader (reads the neighbour-comparison texture via `texelFetch`), with Chebyshev scatter occlusion from E(CoC)/Var(CoC). *WebGPU:* compute-built list + indirect draw, as in the talk. **Feasibility: adapted** (WebGL 2), direct after the WebGPU port.
4. **Procedural aperture.** Blade count, blade curvature from max aperture (round wide open, polygonal stopped down), rotation = blade rotation / 2, used by the gather kernel's weights and the sprite shape. An **f-stop slider** that changes both blur and shape is a strong demo control. **Feasibility: direct.**
5. **Slight-out-of-focus path:** full-res gather for CoC < ~2 px, clamped to a brute-force half-res neighbourhood, so focus pulls don't blur in-focus edges. Ties into the Batch 0 history module only through TAA. **Feasibility: direct.**
6. **Focus pull UI:** click-to-focus (read the depth under the cursor) and a focus-distance animation, so the DoF demo has something to show; links with the A3 boat (track focus on it). **Feasibility: direct.**
7. **Costs into the top bar** by stage (setup / tiles / gather / scatter / recombine), mirroring the talk's scalability table. **Feasibility: direct** once the Batch 0 timers are per-pass.

## Not applicable

- RectList topology and console-specific indirect-draw tricks.
- UE's dynamic-resolution temporal upsample: Render Lab's `dynRes` should just keep DoF at a fixed internal resolution if it ever conflicts.
- Mike Seymour / *Reflections* content and the specific timings (PS4 Pro, GTX 1080, Titan V) don't transfer to a browser.
