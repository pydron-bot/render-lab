# Render Lab

**Live:** https://deeek.org/render-lab/ (every push to `main` deploys via GitHub Actions).

An interactive three.js (`WebGPURenderer` + TSL, with automatic WebGL 2 fallback) showcase of the real-time rendering techniques games use (shadows, AO, reflections, fog, volumetrics, LOD, instancing, anti-aliasing, post-processing and more). Every technique can be toggled in the settings panel, and each comes with an ⓘ explaining what it is, where games use it and what it costs.

Useful URL switches: `?backend=webgl` (force the WebGL 2 fallback backend), `?preset=Ultra` (or `Phone`, `Low`, `Medium`, `High`), `?diag` (open per-pass diagnostics), `?bench` (run the scripted benchmark suite).

## Run

```sh
npm install
npm run dev        # http://localhost:5179
npm run build      # static build in dist/ (relative paths, runs from any folder)
npm run typecheck
```

## Knowledge Base

Looking to reuse Render Lab's techniques in other games? Start at the **[Render Lab Graphics Knowledge Base](docs/kb/README.md)** — 8 self-contained engineering playbooks covering WebGPU/TSL architecture & traps, water/underwater, terrain/foliage/impostors, physical sky/clouds/froxels, lighting/GI, materials/characters, post-processing/camera optics, and real-GPU performance/visual QA.

## Layout

| File | What |
| --- | --- |
| `src/features.ts` | Every control: label, explanation, "seen in", cost; defaults and presets |
| `src/world.ts` | The scene: sky, terrain, water, plaza (parallax + wetness), stonework, materials, lamps, particles, day/night |
| `src/world-polish.ts` | Distant snow-capped alpine mountain ring, lakeside reeds/wildflowers, sailboat rigging/sails & kinetic brass orrery |
| `src/water.ts` | Crest-style 4-cascade Gerstner lake water, CDClipmap mesh, Beer-Lambert refraction, Jacobian/shore foam, rain ripples, boat wake, underwater Snell's Window and geometric caustics |
| `src/boat.ts` | Procedural rowing boat, 4-point Gerstner buoyancy, WASD/auto steering, depth hull masking and 256² ping-pong wave-equation wake |
| `src/ripples.ts` | Shared analytic raindrop-ripple TSL normals (Lagarde) for the lake and wet plaza puddles |
| `src/stream.ts` | Uncharted 4-style mountain stream & rapids: flow-advected Yuksel wave particles, boulders, bed refraction and sloped-water SSR |
| `src/water-mesh.ts` | Legacy flat planar-reflection water (`WaterMesh`) driven by the demo clock, with mirror-target pruning |
| `src/atmosphere.ts` | Physical Hillaire 2020 atmosphere LUTs (LMS/Rec.709 Rayleigh), EV auto-exposure, weather state machine, snow cover & double rainbow |
| `src/clouds.ts` | Procedural 64³/32³ volumetric clouds + 7.5 km cirrus deck, 3-octave multi-scattering, quarter-res checkerboard + temporal reprojection & cloud shadows |
| `src/froxels.ts` | 64×36×32 tiled-atlas Froxel volumetric fog, tight-AABB campfire smoke (Moment vs Beer shadows) & 256² long-range terrain horizon shadows |
| `src/skylight.ts` | Sky irradiance environment node for Lambert and Phong node materials |
| `src/trees.ts` | Mixed forest (whorled drooping-bough conifers + L-system broadleafs), seasons, backlit foliage lighting, hierarchical wind, 32 m spatial cells & smooth dithered LOD |
| `src/impostor.ts` | 8×8 hemi-octahedral impostor baker (`1024²` albedo + world-normal atlases with crown AO) and 3-view barycentric runtime billboard shader |
| `src/wind.ts` | Unified 2D curl-noise wind field & local motors (boat, camera wake, meadow vortex, `G`-key gust burst) shared by grass, trees & particles |
| `src/grass.ts` | Curved rounded-normal grass with terrain-matched roots, Marschner backlighting, width-compensated shuffled LOD & far segment skipping |
| `src/terrain-lod.ts` | CDLOD quadtree terrain with continuous vertex geomorphing, frustum culling, anti-crack skirts & baked height/biome maps |
| `src/terrain-vt.ts` | CoD-style 3-tier clipmap Terrain Virtual Texture (`2048×1024` Near/Mid/Far atlas + `32×32` indirection + C0 bilinear feather) |
| `src/surface.ts` | Hex-tiling & tile hiding, 4-layer height-blended terrain (`CompressedArrayTexture`/`DataArrayTexture`), POM self-shadows, zero-draw decals, detail normals & Specular AA |
| `src/pbr-textures.ts` | Async KTX2 BC7/ASTC/ETC2 `CompressedArrayTexture` + WebP loader with automatic Scharr normal, height, cavity micro-AO & roughness derivation |
| `src/interior.ts` | Classical lakeside study pavilion with ray-box cubemap interior mapping & animated rain-on-glass droplets |
| `src/clusters.ts` | Hero granite cliff with 24-cluster Nanite-style screen-error LOD cuts (`1` dynamic index-buffer draw) & `clusters` / `LOD error` views |
| `src/mud.ts` | Deformable mud (deformation map, cart wheel, pointer drawing) |
| `src/lights-e.ts` | Screen-space analytic LTC area lights (pavilion window + neon ring), Decima N·H sphere specular & 96-bulb ReSTIR DI / clustered / stochastic festoons |
| `src/vsm-pages.ts` | UE5-style Virtual Shadow Maps: 4-tier × 2×2 cached `512²` paged clipmap shadow atlas (`2048²`) with scissor-safe far-plane clear & rotated Poisson PCF |
| `src/fluid3d.ts` | 24×28×24 WebGPU Compute 3D Stam Navier-Stokes fluid solver (buoyancy, 3D curl vorticity confinement, Jacobi pressure projection + CPU fallback) |
| `src/cloth.ts` | GPU Compute Verlet cloth solver simulating 3 ceremonial colonnade banners (858 particles, 10 Jacobi passes, pillar collision, 1 merged draw call) |
| `src/bvh-rt.ts` | Binned 8-bin SAH Stackless Preorder DFS Triangle BVH builder (~2,600 plaza triangles) for WebGPU Compute & WebGL 2 ray tracing |
| `src/character-ik.ts` | Articulated 17-joint explorer with analytic 2-bone leg/arm IK, camera look-at, wave/flinch/wind reactions & interactive Velocity-Verlet ragdoll physics (`F` / click) |
| `src/car-showcase.ts` | 5-model procedural PBR texturing gallery + sculpted GT sports coupe with photonic metamaterial chameleon paint, 3D metallic flakes & optical corner-cube retroreflection |
| `src/gi.ts` | 192-probe SH L2 / Ambient Cube GI grid, analytic Global SDF, Chebyshev + convex-volume leak control, half-res SSGI, interreflection AO & probe re-fit |
| `src/materials-g.ts` | Multiscattering GGX & white furnace, Substrate layered slabs, 3D-scanned bust (Lee Perry-Smith) + macro Eye Study, cloth BRDFs & 2,200-strand Marschner fur |
| `src/perf-h.ts` | 1,000-mesh draw-call stress test, Mobile Bandwidth Mode, Drobot Software VRS, tile/HW-SW raster views, OIT stained glass & 64² DOOM particle light atlas |
| `src/camera-i.ts` | Physical polygonal Bokeh DoF, Ghost of Tsushima Local Tonemapping, Rec.709/ACEScg/Ghost colour spaces + Bradford WB, FSR 1 (EASU+RCAS) & TAA diagnostics |
| `src/compute-gpu.ts` | WebGPU compute passes: Stackless SAH Triangle BVH progressive path tracer + traversal heatmap, 4,096-particle wind/frustum-cull swarm & 192-probe SDF pass |
| `src/probe.ts` | Scene reflection probe (baked / live one face a frame, full-float clamp-copy against half-float sun blowup) |
| `src/topdown.ts` | Top-down world occlusion (height map from above, pre-baked into a 2D occlusion texture) |
| `src/shaderfx.ts` | Shader feature layer: features composed across node-material slots (`position`, `color`, `normal`, `roughness`, `ao`, `output`) with shared TSL noise |
| `src/fxpanel.ts` | Show → shader features panel (lists features, slots and logs generated WGSL/GLSL) |
| `src/bloom.ts` | Energy-conserving bloom (`EnergyBloomNode`, CoD:AW 7-level mip chain with Karis downsample in TSL) |
| `src/history.ts` | Temporal history (`TemporalHistory`): reprojected accumulation + variance clipping in TSL, and the depth-aware upsample shared by half-res effects |
| `src/volumetric.ts` | Volumetric light (`VolShadow`, `VolumetricLightNode`): full-res or half-res + temporal history in TSL |
| `src/bluenoise.ts` | 64×64 blue noise TSL helper (generated by `scripts/bluenoise.mjs`) |
| `src/hiz.ts` | 5-level half-float linear `(minZ, maxZ)` depth pyramid (Hi-Z / closest-HZB) for hierarchical tracing |
| `src/ssr.ts` | Refined screen-space reflections (`RefinedSSRNode`): Hi-Z trace, roughness-driven length/early-out & VRRT, top-down height-map fallback, DFG demodulation |
| `src/post.ts` | `RenderPipeline` post chain: pre-pass, SSR, GTAO, SSGI, fog, clouds, volumetric light, god rays, Burley SSS, TRAA, DoF, bloom, local tone, grade, lens, SMAA/FXAA |
| `src/timing.ts` | GPU timestamp queries (`trackTimestamp`) with per-section breakdown (pre / main / env) |
| `src/diagnostics.ts` | Per-pass CPU/GPU/draw profiler (`renderer.inspector`) and single-setting sweep |
| `src/benchmark.ts` | Deterministic preset & feature benchmark suite with 360° pipeline pre-warm & localStorage baseline diffing |
| `src/gpu-leaks.ts` | Workarounds for three r186 node-renderer GPU texture and shader-builder retention |
| `src/tex.ts` | Procedural textures (cobblestones, terrain detail, water normals, glow, lens ring, tileable FBM) |
| `src/audio.ts` | Procedural Web Audio ambient soundscape (wind, rain, lake waves, campfire crackle) |
| `src/tour.ts` | 22-stop Guided Camera Showcase Tour (dynamic sailboat & IK character tracking) with distance-scaled glides & Before/After Split-Screen Wipe |
| `src/touch-controls.ts` | Multi-touch isolated mobile virtual movement joystick & vertical flight controls |
| `src/ui.ts` | Top bar, version & backend badge, presets and settings panel |
| `src/main.ts` | `WebGPURenderer` setup, settings → scene wiring, shadow scheduling, raycast click-to-orbit, frame loop |

## Plans & Docs

- **[docs/kb/README.md](docs/kb/README.md)** — Reusable Graphics Knowledge Base for future games.
- **[docs/PLAN.md](docs/PLAN.md)** — Feature plans index & WebGPU/TSL performance guardrails.
- **[docs/RETROSPECTIVE.md](docs/RETROSPECTIVE.md)** — Engineering lessons learned & pre-ship quality gate.
- **[docs/papers/README.md](docs/papers/README.md)** — Notes on 50+ SIGGRAPH & studio papers behind the renderer.

## Versions

See [CHANGELOG.md](CHANGELOG.md). The version in `package.json` shows in the top bar.
