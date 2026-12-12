# Render Lab Graphics Knowledge Base

A reusable engineering reference distilled from Render Lab (`v1.8.1`) — capturing the real-time rendering, GPU compute, physics, and animation techniques we built, tested, profiled, and hardened across **WebGPU (`WebGPURenderer` + TSL)** and **WebGL 2** so they can be lifted straight into future games and engines.

Every guide follows the same practical structure: **what the technique solves**, **how it works (architecture, data layouts, key equations)**, **where to inspect the reference implementation**, **measured costs & tiering**, and **porting pitfalls / gotchas**.

---

## Knowledge Base Index

| # | Playbook | Covers | Key Source Modules |
| --- | --- | --- | --- |
| 01 | [WebGPU, TSL & Engine Architecture](01-webgpu-tsl-architecture.md) | Dual WebGPU/WebGL 2 design, Serac shader feature slots, 16-sampler hardware limit & `DataArrayTexture`s, KTX2 BC7/ASTC `CompressedArrayTexture`, WebGPU compute shaders & **Stackless SAH Triangle BVH RT**, iPadOS Safari & Three r186 traps (`loadOp: 'clear'`, `LensflareMesh` TAAU bounds, TSL lazy `.toVar()`), GPU leak fixes | `shaderfx.ts`, `compute-gpu.ts`, `bvh-rt.ts`, `gpu-leaks.ts`, `main.ts` |
| 02 | [Water, Fluids & Underwater Optics](02-water-and-fluids.md) | Crest 4-cascade Gerstner waves & CDClipmap, geometric caustics, 4-point buoyancy & ping-pong wake, Uncharted 4 stream/rapids, **3D Compute Stam Navier-Stokes Fluid Smoke**, Lagarde rain ripples, RDR2 deformable mud, Snell's Window & underwater | `water.ts`, `boat.ts`, `stream.ts`, `fluid3d.ts`, `ripples.ts`, `mud.ts`, `water-mesh.ts` |
| 03 | [Terrain, Foliage, Impostors & Wind](03-terrain-foliage-and-world.md) | CDLOD quadtree terrain, **3-Tier Clipmap Terrain VT + C0 Bilinear Feather**, hex-tiling & POM, Nanite-style cluster LOD, procedural forests, **GPU Compute Impostor Culling**, 8×8 hemi-octahedral impostors, curved grass, unified curl-noise wind | `terrain-lod.ts`, `terrain-vt.ts`, `surface.ts`, `clusters.ts`, `trees.ts`, `impostor.ts`, `grass.ts`, `wind.ts`, `world-polish.ts` |
| 04 | [Sky, Clouds, Volumetrics & Weather](04-sky-clouds-and-atmosphere.md) | Hillaire physical atmosphere LUTs, Nubis/Hillaire 3-octave volumetric clouds + cirrus, tiled-atlas Froxel fog, volumetric shafts, moment-shadowed campfire smoke, weather machine & spatial audio | `atmosphere.ts`, `clouds.ts`, `froxels.ts`, `volumetric.ts`, `audio.ts` |
| 05 | [Lighting, Shadows, Reflections & GI](05-lighting-shadows-and-gi.md) | Staggered CSM, **Virtual Shadow Maps (4-tier cached paged clipmap atlas)**, **ReSTIR DI (spatiotemporal reservoir resampling)**, shadow LOD pools, LTC area lights, live 1-face/frame probes, Hi-Z Refined SSR, 192-probe SH GI + Global SDF + SSGI, top-down world AO | `vsm-pages.ts`, `lights-e.ts`, `probe.ts`, `hiz.ts`, `ssr.ts`, `gi.ts`, `topdown.ts` |
| 06 | [Materials, Characters, Physics & Showcase](06-materials-and-characters.md) | Multiscattering GGX & white furnace, Substrate layered slabs, **GPU Compute Verlet Cloth**, **Reactive 2-Bone IK Character & Verlet Ragdoll**, **Simple-Model Procedural Texturing Gallery**, **Metamaterial Chameleon Paint & Optical Retroreflection (Sports Car)**, 3D-scanned skin & 21-tap Burley SSS, macro eyes, cloth BRDFs, Marschner fur, Specular AA, KTX2/WebP PBR baking | `cloth.ts`, `character-ik.ts`, `car-showcase.ts`, `materials-g.ts`, `interior.ts`, `pbr-textures.ts`, `perf-h.ts`, `tex.ts` |
| 07 | [Post-Processing, Camera Optics & AA](07-post-camera-and-anti-aliasing.md) | `RenderPipeline` topology & RTT budgeting, temporal history & blue noise, CoD:AW energy-conserving bloom, physical Bokeh DoF, local tonemapping, colour spaces & WB, **TAAU temporal upscaling**, FXAA/SMAA/MSAA/TAA, FSR 1, Software VRS | `post.ts`, `history.ts`, `bluenoise.ts`, `bloom.ts`, `camera-i.ts`, `perf-h.ts` |
| 08 | [Performance, Profiling, QA & UX](08-performance-profiling-and-ux.md) | Real-GPU optimization case studies (Blackwell `52.9 → 105.8 fps` 2× jump, Intel Xe, iPad M1/iPhone 15 Pro), draw-call stress benchmarks, GPU timestamps, **360° Pre-warmed Benchmark Suite**, automated Vulkan visual QA, raycast orbit, 22-stop guided tour & mobile touch | `timing.ts`, `diagnostics.ts`, `benchmark.ts`, `tour.ts`, `touch-controls.ts`, `ui.ts` |

---

## Quick-Pick Recipe by Target Game Budget

Use this matrix when starting a new game to choose the right subset of techniques without blowing your frame budget:

| Target Platform / Genre | Core Techniques to Adopt Immediately | Skip or Gate Behind High/Ultra |
| --- | --- | --- |
| **Mobile / iPad / Low-End iGPU (60 fps)** | Single directional PCF shadow, Hillaire LUT sky (tiny!), `DataArrayTexture` terrain + 2D height blend, coarse-chunked grass (`24 m`), 8×8 octahedral tree impostors, single-pass `cheap` water with depth absorption, baked top-down world AO (`1` tap), **Mobile Bandwidth Mode** (no redundant depth pre-pass), FXAA + `AgX` tone map, `0.75–0.85×` render scale + FSR 1 | 4-cascade CSM, live point-light cubemap shadows, planar water mirror, full SSR, SSGI, dual volumetric light + froxel fog, MSAA 4×, `renderScale > 1.0`, WebGPU compute swarms on iOS/iPadOS Safari |
| **Stylized / Indie Desktop (60–120 fps)** | Hillaire sky + 2D/low-step clouds, Froxel volumetric fog (cheap & unified!), Crest water (2–4 cascades) or Uncharted 4 stream, hex-tiling + world-triplanar cliffs, unified curl-noise wind field (`wind.ts`) driving grass + trees + particles, CoD:AW energy-conserving bloom, SMAA or TAA, Local Tonemapping | Virtual texturing (unless > 2 km world), 21-tap Burley SSS (use pre-integrated/wrap SSS), Software VRS, 96-light festoon clustering (unless night city) |
| **Photorealistic Open World / AAA Desktop** | Full stack: staggered 4-cascade CSM + `256²` long-range terrain shadows, Hillaire sky + 3-octave volumetric clouds + cirrus, Froxel fog, Crest waves + ping-pong wake + Snell underwater, CDLOD + VT terrain, Nanite-style cluster LOD, 192-probe SH GI + Global SDF + half-res SSGI, Hi-Z Refined SSR + live 1-face/frame reflection probe, multiscattering GGX + Substrate + Specular AA, Burley SSS + Marschner fur, Bokeh DoF + TAA | Never stack `VolumetricLightNode` at full weight on top of `FroxelFogNode`, never run `> 2` live point-light cubemap shadows per frame, never allow uncapped `dpr × renderScale` supersampling |

---

## Related Documentation in This Repo

- **[docs/papers/README.md](../papers/README.md)** — Detailed technical summaries of the 50+ SIGGRAPH, GDC, and studio papers behind these implementations.
- **[docs/NATURE.md](../NATURE.md)** — Original multi-batch architectural roadmap (Batches 0 through I).
- **[docs/RETROSPECTIVE.md](../RETROSPECTIVE.md)** — Candid post-mortem of what went right, what broke, and the 5-preset pre-ship quality gate.
- **[docs/WEBGPU.md](../WEBGPU.md)** — Step-by-step migration history from `WebGLRenderer`/GLSL to `WebGPURenderer`/TSL.
- **[docs/PLAN.md](../PLAN.md)** — Active guardrail checklist for WebGPU/TSL development.
