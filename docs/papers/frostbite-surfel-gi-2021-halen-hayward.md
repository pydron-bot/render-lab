# Global Illumination Based on Surfels (2021)

**Source:** Henrik Halén (EA SEED) & Kyle Hayward (Frostbite), with Andreas Brinck and Xiangshun Bei (Ripple Effect), SIGGRAPH 2021 Advances in Real-Time Rendering in Games course. Slides with speaker notes. The original GIBS talk: surfel spawning and recycling, a non-linear acceleration grid, radial depth for leak prevention, the adaptive integrator, **ray guiding**, irradiance sharing, ray binning, **many-light sampling** (stochastic lightcuts vs reservoir sampling), and **clipmap probes** for transparents. Based on Tomasz Stachowiak's 2018 PICA PICA version.

Related: [Shipping Dynamic GI (Apers 2024)](frostbite-surfel-gi-apers.md) is the shipped update; [Lumen radiance caching](radiance-caching-lumen-final-gather-wright.md) and [idTech 8 GI](idtech8-global-illumination-sousa.md) are alternative final gathers; [MegaLights](megalights-stochastic-lighting-narkowicz-costa.md) is the many-light follow-on.

## Summary

**Why surfels.** Unlike probe grids, ray tracing and caching happen **exactly where surfaces are**; unlike screen-space denoisers the cache **persists** off screen; it's resolution-independent and fully dynamic, with no bakes, special meshes or UVs.

**Spawning.** Surfels (position, radius, normal) spawn from the G-buffer: per 16×16 tile, find the least-covered texel; if its coverage passes a **randomised threshold**, spawn there; stop at a target coverage. They store a **local position in a transform** (ID written to the G-buffer; skinned meshes write the highest-weight bone → one-bone skinning) and follow it each frame. Radius scales to keep a roughly **constant screen size**: approaching spawns more, backing off recycles. Fixed pool with a GPU **free-list stack** (atomic counter); **recycling** probability from live count, frames since last contributing, and distance vs a random number.

**Acceleration structure.** A uniform grid fails at game scale (distant surfels are huge). Instead: a uniform grid near the camera plus **trapezoidal grids along each principal axis** whose slices thicken with distance — like a projection, cells stay roughly constant in screen space; still regular-grid lookups. Surfels insert into their cell and overlapped neighbours. Shading: reconstruct pixel world position, fetch the first N surfels in its cell, weight by orientation and distance; if total weight < 1, add the cell's average irradiance.

**Leaks.** Big surfels light through walls. Each surfel keeps a **radial depth function**, a 4×4 hemisphere map of the moving average of hit depth and depth² (within the surfel's diameter only), initialised to the diameter; **Chebyshev** test as in VSM/DDGI. Tiny, and it removes nearly all leaks.

**Integration.** Rays from surfels hit any geometry, evaluate direct light (with shadow rays) and the **existing surfel cache at the hit → infinite bounces over time**. A **multi-scale mean estimator** (MSME): long-term moving average whose blend factor is driven by a short-term mean and variance — reactive to changes, converges to noise-free. **Variance also drives ray count**: high variance or newly spawned → more rays; converged → near-dormant, just enough rays to notice change. Rays requested per surfel from variance, recency of contribution and age; a global **ray budget** enforced in two passes (count requests, then allocate proportionally while binning).

**Ray guiding.** Cosine sampling wastes rays when light comes from one bright wall. Per surfel, a **6×6 hemisphere radiance map** (8-bit + 16-bit scale, renormalised each update) is filled as rays return, then sampled by walking its CDF (multiply a uniform random by the total, walk until the running sum exceeds it) → direction and PDF. Works best where light comes from directions cosine sampling rarely picks (light through windows along the horizon). A 3×3 mip could make the walk hierarchical.

**Irradiance sharing.** Neighbouring surfels in the same cell share irradiance when variance is high: far less blotchy after 64 samples.

**Ray binning.** As in Battlefield V, bin rays by surfel cell (spatial hash, dominant) and ray direction; two passes for counts/offsets, one to reorder — coherent BVH traversal.

**Many lights** (1400-light stress scene). Random N-light sampling fails beyond tens of lights. **Stochastic lightcuts** (Yuksel 2019): lights in view space, sorted by **Morton code**, tree built bottom-up with combined bounds and intensity; choose a cut of 2–8 nodes minimising error at the shading point, then descend each stochastically by child importance — converges fastest, costly on console. **Reservoir sampling** (ReSTIR without reuse yet): evaluate 4–8 random lights, keep one by weight (distance, intensity), pdf normalised by total weight — one shadow ray per sample, cheaper. Spatiotemporal reuse needs storage per surfel/cell (in progress).

**Transparents: clipmap probes.** Surfels need a G-buffer, so transparents use the same integrator on **probes in volume clipmaps** (4 nested levels): a couple of rays per probe per frame projected to SH, MSME accumulation with variance-driven ray counts, **Sloan's deringing window**. When the camera leaves a level's centre cell, the level **shifts**, copying still-valid probes and initialising new ones from the coarser level. Sample the finest level containing the pixel; at borders **blend** two levels, or cheaper, **blue-noise dither** between them and let TAA blend. Levels updated round-robin; sampling 0.2 ms at 900p.

**Cost (PS5, 4K output, 1080p screen passes, 8-sample reservoirs).** ~7 ms worst case from an empty cache in a big outdoor map; the 1400-light scene needs a 1M-ray budget and still ~11 ms; constrained interior views far cheaper; filtering ~0.2 ms. Future: procedural geometry over-spawning, combine with **SSGI** to spawn fewer surfels, shared guiding, light visibility per cell.

## Techniques

- G-buffer-driven surfel spawning with coverage threshold; transform-ID attachment; screen-constant radius; GPU free-list recycling.
- Uniform + trapezoidal grids acceleration structure.
- Per-surfel 4×4 radial depth moments with Chebyshev test.
- Multi-scale mean estimator; variance-driven ray counts under a global budget.
- 6×6 hemispherical ray-guiding map sampled by CDF walk.
- Irradiance sharing between neighbours; ray binning.
- Stochastic lightcuts (Morton-sorted light tree) and weighted reservoir light selection.
- Probe clipmaps with shift-and-copy, coarse-level priming, blue-noise level dithering, SH deringing.

## For Render Lab

Surfel GI needs off-screen ray tracing, which stays in "Not planned". The 2021 talk's supporting pieces fit F's probe grid well:

- **F1 cascade (direct).** The F1 camera-following cascade is a **probe clipmap**: copy valid probes when a level shifts (wrapping addressing already planned), **prime new probes from the coarser level**, update levels round-robin, and **blue-noise dither** between levels at borders instead of double-sampling (TAA blends). Add Sloan's SH deringing to the projection.
- **F3 (direct).** The **MSME integrator** is the "per-probe statistics choosing how much history to keep": long average + short mean/variance per probe. Its variance also sets each probe's **update priority / recapture rate** under a global per-frame budget (count requests, then allocate proportionally) — the "dormant when converged" behaviour is what makes Frozen GI vs live GI comparable.
- **F2 (direct).** A 4×4 (or 6×6) per-probe depth-moments map is enough for most leaks; start F2 there and only go to 14×14 if needed.
- **F4 (🧮).** **Ray guiding** for screen-space GI rays or Lumen-style screen probes: a tiny per-probe radiance map from last frame's results, sampled by CDF walk; needs per-probe storage, easiest with WebGPU storage buffers. Pairs with the plaza case (sunlit wall lighting a shaded colonnade).
- **E7 festoon lights (adapted → 🧮).** Light selection for hundreds of bulbs: **weighted reservoir selection** (pick 1 of 4–8 random bulbs by intensity/distance², pdf = weight/total) for the stochastic one-light-per-pixel experiment; **lightcuts** (Morton-sorted light tree, a 2–8 node cut) as the higher-quality option. The tree can be built on the CPU each frame (static strings) and uploaded as a data texture.
- **Show: probe variance** (blue → red) and **Show: probe clipmap level** under F7.

## Not applicable

- Surfel spawning/recycling, hardware ray tracing and ray binning (no RT in the browser); transform-ID G-buffer channel.
