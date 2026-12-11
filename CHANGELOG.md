# Changelog

Every change to the demo bumps the version in `package.json` (shown in the top bar) and gets an entry here, newest first. Docs-only changes (plans, README) don't bump the version.
Versions follow semver loosely: **minor** for new techniques or features, **patch** for fixes and tuning.
Each released version is also a git tag (`v0.3.0`).

## 0.11.0 — 2026-12-11
Nature plan Batch C complete — volumetric clouds (`src/clouds.ts`):
- **Procedural 3D & 2D cloud volumes (C1):** baked once at startup with zero downloads — a `64³` RGBA8 base shape `Data3DTexture` (Perlin-Worley, medium/fine inverted Worley, and Nubis³ Alligator cellular ridge), a `32³` RGBA8 fine detail erosion volume, and a `256²` tileable Horizon weather map (cumulus coverage, high anvil/cirrus deck, cloud type, and storm density) eroded with `remap` and wind-driven altitude skew.
- **Adaptive spherical-shell ray-marcher & scattering models (C2, C7):** curved-Earth shell (`1.4–3.8 km`), conservative scene-depth and below-horizon culling, cheap coarse empty-space steps switching to detail-eroded steps inside clouds, blue-noise ray start jitter, 5-tap rising-stride sun light cone, transmittance-weighted aerial perspective, occasional storm lightning flashes under heavy rain/coverage, and live selectors for **Cloud scattering phase** (`Horizon (Nubis) / RDR2 / Ghost`) and **Cloud detail noise** (`Alligator (Nubis³) / Perlin-Worley`).
- **Quarter-resolution checkerboard march + temporal reprojection (C3):** marches 1 pixel per `2×2` block (`W/4 × H/4` rays/frame) into a half-resolution (`W/2 × H/2`) ping-pong temporal history with far-plane direction reprojection and `3×3` neighbourhood clamping (`~0.3–0.5 ms` GPU on Quadro P1000). **Cloud layer** upgraded to `off / flat / volumetric` (migrating saved boolean settings automatically; `Phone` uses `flat`, `Low` uses `off`, `Medium/High/Ultra` use `volumetric`).
- **Cloud shadows & reflection integration (C4, C5):** `256²` top-down cloud transmittance shadow map (`±450 m`, refreshed at `~15 Hz`, `0.03 ms` GPU) projected across terrain, plaza, and grass via `shaderfx` (**Cloud shadows on ground**), plus a lightweight 8-step `reflectionDome` revealed strictly during water planar mirror and IBL probe captures so the pond and metallic spheres reflect the same live drifting clouds.
- **Cloud fly-through & debug view (C6):** added **Cloud fly-through** toggle to soar smoothly inside the sunlit `~2 km` cloud deck (and raised manual free-fly altitude ceiling to `3.6 km`), plus **Show → cloud cost** per-pixel ray-march step heat map.
- **Underwater camera view & Snell's window (`src/water.ts`, `src/post.ts`, `src/main.ts`):** diving beneath the live lake wave surface now activates an underwater view shader (zero cost when above water) featuring Beer-Lambert wavelength absorption (red → green → cyan-blue), depth-darkened turquoise-navy underwater fog, animated underwater sun shafts, floating plankton/micro-bubble shimmer, gentle wave-refraction distortion + chromatic lens shift, a rippling waterline meniscus when crossing the surface, and a `DoubleSide` water underside rendering **Snell's window** (bright sky/cloud/sun refraction overhead) surrounded by **Total Internal Reflection** at grazing angles.

## 0.10.3 — 2026-12-11
Integrated/mid-range GPU post-processing & shadow optimizations, zero-copy water ghosting fix, and seamless stream–pond junction:
- **Eliminated remaining pond-water ghosting (`src/water.ts`, `src/stream.ts`):** removed `viewportTexture` mid-pass framebuffer copies from both `crestWater` and `stream` and switched both to hardware premultiplied-alpha blending (`CustomBlending`: `One` / `OneMinusSrcAlpha`) via a single unified `outputNode`. Underwater lakebed, caustics, and submerged rocks now show live directly through shallow water with **zero** `copyFramebufferToTexture` calls, **zero** `scenePass` render-pass splits, **zero** above-water refraction halos, and no `FramebufferTexture` that can ever retain stale rock/grass silhouettes.
- **Seamless stream–pond junction (`src/world.ts`, `src/stream.ts`, `src/water.ts`):** aligned `heightAt` gully carving and `stream.bed` trough elevation (`-0.42 m`) so `bakeDepthTex` reaches `depth = 0` at the exact waterline where the bed crosses `WATER_Y` (removing the hard Z-buffer clip seam across the creek mouth), flared and deepened the mouth smoothly into the lake basin, transitioned the pebbled creek bed to sandy gravel earlier, matched the stream's HDR dusk/day sky reflection, Fresnel curve, and animated shallow caustics to the lake, added subtle outflowing foam streaks, and calmed lake waves and shore swash inside the mouth inlet.
- **Half-resolution separable bilateral AO denoiser (`src/post.ts`):** replaced three.js's inline full-resolution 16-tap Poisson `DenoiseNode` (48 full-res texture fetches + 16 matrix inverses per pixel) with a 2-pass separable 5-tap depth+normal-aware `BilateralAoNode` at `W/2×H/2` (~19× fewer texture fetches, removing the massive GPU spike in `EnergyBloomNode` on High and `RTTNode` on Ultra).
- **Half-resolution jittered god rays (`src/post.ts`):** moved screen-space sun shafts into a dedicated `GodRaysNode` running 24 hash-jittered steps at `W/2×H/2` (~6.7× fewer depth fetches with smoother bilinearly filtered shafts) and skipping GPU execution completely whenever the sun is off-screen or below the horizon.
- **Faster energy-conserving bloom pyramid (`src/bloom.ts`):** trimmed the pyramid from 7 to 6 levels (`W/2` → `W/64`) and switched deeper already-blurred levels (`i >= 2`) from 13-tap Jimenez to a 4-tap bilinear box while preserving 13-tap Karis anti-firefly filtering on levels 0–1.
- **Fixed `High` / `Low` presets & daytime point-shadow skip (`src/features.ts`, `src/main.ts`):** added `'one lamp, baked'` and switched `High` from `'one lamp, live'` (which forced a 6-face point-light cubemap redraw every frame — slower on CPU than Ultra!) to `'one lamp, baked'`, automatically paused live point-light shadow updates whenever lamps are off in daylight, explicitly set `lampShadows: 'off'` on `Medium`, and tuned `Low` (`bloom: 'off'`, `clouds: false`, `lens: false`, `dynRes: true`) so integrated GPUs hold smooth frame rates.

## 0.10.2 — 2026-12-11
WebGPU pond-water ghosting fix, cleaner pre-pass, and unrestricted free-fly camera movement:
- **Fixed WebGPU pond-water ghosting (`src/post.ts`, `src/stream.ts`, `src/water.ts`):** excluded `TRANSMISSIVE` meshes (stream water, glass sphere, soap bubble) and transparent draws from `prePass` (`prePass.transparent = false`), and switched `stream.ts` and `water.ts` refraction from the global singleton `viewportSharedTexture` to per-target `viewportTexture`. Previously, when the stream entered the frustum while looking toward the pond, `prePass` triggered mid-pass full-screen `copyTextureToTexture` copies of `normalView` into the shared framebuffer texture — splitting the render pass, zeroing its GPU timestamp, and causing `prePass` depth/normals to drop or freeze behind `scenePass` (producing dark un-fogged ghost silhouettes). Also set `stream.mesh.renderOrder = 3` so the feathered creek mouth always blends cleanly over lake waves (`renderOrder = 2`).
- **Tighter TRAA rejection & clean window-resize sync (`src/post.ts`, `src/main.ts`):** lowered `TRAANode.maxVelocityLength` (`128 → 24`) and `depthThreshold` (`0.0005 → 0.0002`), reset SSR/volumetric temporal histories immediately on resize, and debounce-rebuilt the post chain (`150 ms`) after browser window resizes (keeping dynamic resolution steps rebuild-free).
- **Unrestricted free-fly movement (`src/main.ts`, `src/boat.ts`, `src/ui.ts`):** unlocked `OrbitControls` (`maxPolarAngle = π − 0.04`, `minDistance = 0.4`, `maxDistance = 1200`, `screenSpacePanning = true`, `zoomToCursor = true`), added smooth 3D free-fly **WASD / Arrow** movement + **E / Space** (up), **Q / C** (down), **Shift** (3× speed boost), and **R** (reset to plaza) across the entire 1.4 km environment, and scoped boat steering keys strictly to `Boat → WASD steer` so camera flight never fights the boat.

## 0.10.1 — 2026-12-11
Stream, lake-wave cascade seam, and tree LOD dithering fixes (verified in headless Chromium):
- **Fixed rectangular holes in stream water (`src/stream.ts`):** clamped boulder-rapids falloff to `[0, 1]` before `Math.pow(..., 1.45)` — previously, vertices in the annulus `rk.r * 0.5 + 1.9 < d < rk.r + 1.9` around each mid-stream boulder produced `NaN` in `aFlow.y`, causing the vertex shader to drop entire quads of the water ribbon.
- **Natural recessed valley & flush terrain-matched bed (`src/world.ts`, `src/stream.ts`, `src/grass.ts`):** exported `sampleStreamSpline()` so terrain carving, vertex colouring, grass/tree exclusion, and stream geometry share the exact same Catmull-Rom curve; lowered the stream spline into the natural hillside valley, tightened the terrain gully carve, removed the raised clay berms, and matched `stream.bed` to the 5 m terrain triangles (`terrainMeshY`), world-space `detail` map/normal, and grass/sand vertex colours so banks blend seamlessly into the meadow and sandy shore without end-stumps.
- **Smooth weathered granite boulders & seamless lake mouth (`src/stream.ts`):** switched boulders to indexed high-detail displaced icosahedra with smooth vertex normals and rocky `detail` normal maps seated cleanly along the waterline, cleared up the shallow Beer-Lambert creek refraction, matched dusk sky Fresnel reflection to the lake, and feathered the widened mouth smoothly into the shoreline caustics.
- **Eliminated rectangular water cascade seam, far-shore stripes & upgraded wave frothing (`src/water.ts`):** added a circular radial falloff on each cascade's own high-frequency wave band before coarse-to-fine composition so `cascade[c] === cascade[c+1]` seamlessly along its perimeter, switched cascade lookup and finite-difference `eps` to continuous radial distance, expanded cascade extents (`24 / 48 / 96 / 220 m`), replaced ring-stepped detail normals with continuous rotated multi-scale detail normals, and added a baked `256²` tileable cellular seafoam texture (warped Voronoi lace filaments + micro-bubble froth + breakup cloud) driving two staggered lapping swash wavelets, rock-wrapping froth around the lakeside cliff outcrop, pinched wave-crest whitecaps, and bubbly boat-wake trails.
- **Fixed tree LOD Bayer dithering holes & disappearing distant impostors on WebGPU (`src/trees.ts`, `src/impostor.ts`, `src/main.ts`):** repaired `bayer4()` to emit all 16 uniform threshold levels, fixed the LOD cross-fade comparison to be strictly complementary (`+f` keeps `thr < f`, `-f` keeps `thr >= f`), pushed `LOD0 → LOD1` out to ~68 m with a tighter blend band; switched all impostor albedo/normal atlas lookups to explicit `.level(0)` (`textureSampleLevel`) so `normalNode` passes WGSL uniform control-flow validation after `colorNode`'s `Discard`, switched per-frame dynamic tree/impostor instance buffers from `instancedBufferAttribute(...)` to `attribute(...)` so `.needsUpdate = true` re-uploads cleanly when moving the camera, aligned top-down atlas `vpY` across both backends, and excluded impostor render-target textures from anisotropy `needsUpdate`.

## 0.10.0 — 2026-12-11
Nature plan Batch B complete: mixed-species foliage, seasons, backlit lighting, unified wind, octahedral impostors, smooth LOD cross-fade, upgraded grass, and hero cluster-LOD cliff.
- **B1 — Two procedural tree species & Seasons (`src/trees.ts`):** upgraded conifers with scalloped drooping needle boughs alongside recursive L-system broadleaf birch/maple trees with mip-flooded `256²` alpha-tested leaf cluster cards around the lake & stream. Added **Season** (`Summer / Autumn / Winter / Spring`) driving foliage colour LUTs and winter leaf drop (shedding broadleaf leaves to reveal bare branches without new meshes).
- **B2 — Foliage & grass lighting (`src/trees.ts`, `src/grass.ts`):** bent crown-sphere normals, baked per-vertex crown-depth AO, thin-slab backlit translucency toward the dusk sun on leaves/needles, and Marschner-like back-lit transmission + tilted cuticle specular sheen on curved grass blades (`shaderfx`: `foliage-lit`, `grass-lit`).
- **B3 — Unified wind field & local motors (`src/wind.ts`):** shared `128²` scrolling 2D curl-vector wind noise + 4 local motors (boat wake, 2-frame-averaged camera wake, meadow vortex, and interactive `G`-key radial gust wave) driving grass, hierarchical tree sway (trunk + branch + leaf tip flutter via `tree-wind`), octahedral impostors, and drifting particles.
- **B4 — 8×8 Hemi-Octahedral Impostors (`src/impostor.ts`):** bakes 64 upper-hemisphere views per species at startup into `1024²` albedo + world-normal atlases; distant trees render as single `InstancedBufferGeometry` quads with 3-view barycentric blending, real dynamic sun lighting from baked normals, wind sway, and seasons.
- **B5 — Smooth LOD transitions & spatial cells (`src/trees.ts`, `src/post.ts`):** per-frame 32 m spatial-cell frustum culling, unified projected-area LOD metric scaled by `deviceFactor`, **Smooth LOD cross-fade** toggle with complementary 4×4 Bayer dither blending (shown in cyan under **Show LOD colours**), and **Show → quad utilisation** debug view.
- **B6 — Grass upgrade (`src/grass.ts`):** curved blades with rounded ±32° normals, terrain-matched root colour blending, Fisher-Yates shuffled blades with `1 / √keptFraction` width compensation + minimum screen-width floor, and automatic 1-segment (`5 → 1` tri) index-buffer swapping beyond 30 m.
- **B8 — Hero cluster-LOD granite cliff (`src/clusters.ts`):** sculpted lakeside outcrop split into 24 spatial clusters (128 / 32 / 8 tris) with per-frame Nanite-style screen-space pixel error cuts in 1 dynamic index-buffer draw call, plus **Show → clusters** and **Show → LOD error** debug views.

## 0.9.1 — 2026-12-11
Water, boat, and stream visual polish (verified in headless Chromium):
- **Lake water & caustics (`src/water.ts`):** tuned Gerstner wave amplitudes for realistic sheltered-lake wind chop (`0.22–0.32 m`), extended cascade 3 to `192 m` so waves cover the full lake, added broad `16 / 27 m` swell normals + mip-biased detail normals so grazing distant water shimmers all the way to the far shore, offset the planar mirror clip plane (`+0.18 m`) to stop horizon sky leaking under coarse shore terrain, replaced the uniform shore stripe with distance-faded lacy `fxNoise` shore foam, and focused geometric caustics on cascade 1 (`48 m`, `128×128`, bounded refraction shift) blended with a subtle shallow-sand caustic web so coarse folded ribbons never appear at dusk.
- **Mountain stream (`src/stream.ts`, `src/world.ts`):** reshaped into an organic S-curve matched to the eastern hillside's `heightAt` elevations, carved a wider valley gully, added a sculpted pebbled creek bed & mossy bank mesh ending cleanly at the beach, switched the stream water ribbon to `depthWrite: false` with isotropic UVs and lake-matched emerald-teal Beer-Lambert shading + boulder-focused whitewater foam, and fixed `toNonIndexed()` warnings on `IcosahedronGeometry`.
- **Boat & wake (`src/boat.ts`):** raised hull draft and flush gunwale depth mask so waves never clip into the bow, and toned the ping-pong wake wave-equation stamp into a natural Kelvin wake & foam trail.

## 0.9.0 — 2026-12-11
Nature plan Batch A complete (A3 rowing boat + wake, A4 wet material layer + ripples + droplet caustics, A5 mountain stream + rapids).
- **A3 — Rowing boat, 4-point buoyancy, hull masking & wake (`src/boat.ts`):**
  - Procedural wooden rowing boat (curved hollow oak/cedar planking, thwarts, oars, ironwork — merged into 2 draw calls) with **Rowing boat & wake** control (`auto sail / WASD steer / off`; W/A/S/D or arrow keys steer anytime with soft shore repulsion).
  - 4-point CPU buoyancy evaluates the exact same 28-wave Gerstner sum (`evalWaterHeight`) at bow, stern, port and starboard for smooth heave, pitch and roll; a curved depth-only hull mask (`renderOrder: 1`) keeps water out of the boat interior; acts as a grass wind motor near the shore (`src/grass.ts`).
  - `256×256` RGBA16F ping-pong wave-equation wake simulation (`48 m` world-snapped grid with Doom Eternal UV reprojection when moving) drives Kelvin-wedge displacement, normals, caustics and decaying whitewater foam trails in `src/water.ts`.
- **A4 — Rain, puddles & wet stone as a material layer (`src/ripples.ts`, `src/world.ts`, `src/water.ts`):**
  - Shared analytic Lagarde rain-impact ripple normals (two staggered octaves of expanding circular wavelets, guarded when dry) perturb both the lake surface and the plaza's puddle film.
  - Plaza wetness upgraded to a Substrate-style vertical water layer on `MeshPhysicalNodeMaterial` (exposed via new `clearcoat` / `clearcoatRoughness` / `clearcoatNormal` slots in `src/shaderfx.ts`): separate porous-stone darkening + Beer-Lambert pool absorption, dual normals (cobble POM diffuse normal underneath, rippled glossy water-film clearcoat normal on top), `coverage × waterFresnel` SSR reflectivity mask, and **Wet droplet caustics** toggle implementing TLOU2's in-BRDF refractive brightening & micro-shadowing term.
- **A5 — Mountain stream & rapids (`src/stream.ts`, `src/world.ts`):**
  - Carved downhill creek channel from the eastern hillside spring into the lake (automatically avoided by grass and trees), framed by 14 mossy granite boulders (1 merged draw call).
  - Uncharted 4-style `128×128` tileable Yuksel wave-particle displacement/normal/strain texture advected along the stream via two half-period cross-faded flow phases on a single subdivided ribbon (`1` draw call), with boulder-driven rapids amplitude, bed refraction, whitewater foam, and sloped-surface SSR via `SurfaceSsrNode`.

## 0.8.0 — 2026-12-11
Nature plan Batch A2 complete: Crest-style multi-resolution lake water and geometric refracted caustics (`src/water.ts`).
- **4-cascade Gerstner wave simulation:** 28 fetch-limited Gerstner waves across four camera-focused `256×256` RGBA16F displacement cascades (`16 / 32 / 64 / 128 m`), snapped to whole texels with shallow-water dispersion, crest-pinching horizontal sign, shore damping and a wavelength-normalised scatter mask in `.w`, combined coarse-to-fine in 4 tiny fullscreen passes. Also exports `evalWaterHeight()` using the exact same 28-wave table for A3 boat buoyancy.
- **Unified CDClipmap mesh:** 5 concentric power-of-two LOD rings merged into a single `BufferGeometry` (`1` draw call, ~32k triangles), snapped to the coarsest 4 m grid so vertices never swim, geomorphing smoothly in each ring's outer 25% band across both vertex spacing and cascade textures.
- **Baked lake-depth texture, refraction & shading:** one-time `256×256` RGBA8 lake-depth map drives Beer-Lambert depth absorption over `viewportSharedTexture` scene refraction, shore refraction fade, wave damping and animated shore lapping foam. Central-difference wave normals + 2D Jacobian determinant crest whitecaps, cascade-scaled dual-layer detail normals, backlit subsurface scatter glow, half-res planar reflection (`reflector` with `holdShadows` & mirror-target pruning), Schlick Fresnel and GGX sun specular.
- **Geometric refracted caustics (`Water caustics` toggle):** Doom Eternal-style `96×96` grid refracted along `refract(-sunDir, N)` by water depth into a `512×512` HalfFloat target (`oldArea / newArea`, additive), projected onto the submerged lake bed via `shaderfx` (`water-caustics`).
- **Controls & debug view:** **Water** is now `waves (Crest) / flat planar / cheap` (saved `planar reflection` migrates to `waves (Crest)`; Medium/High/Ultra default to `waves (Crest)` + caustics, Phone/Low stay `cheap`), plus **Show → water cascades** painting the clipmap rings, morph bands, texel grid and wave crests.

## 0.7.1 — 2026-12-11
Nature plan Batch A1 complete: full hierarchical SSR, fallback chain, roughness & VRRT.
- **Hierarchical min-depth march (`src/hiz.ts`):** builds a 5-level half-float linear `(minZ, maxZ)` depth pyramid (`1/2 → 1/32` of screen, zero texture-feedback hazards) and walks it with a stackless closest-HZB traversal — leaping empty space in large strides while descending to mip 0 so thin occluders (lamp poles, pillars, bench legs) aren't skipped, followed by 5 binary-search + 1 secant refinement step on full-res depth.
- **Per-pixel roughness, cone jitter & variable ray count:** packs `(reflectivity, effectiveRoughness)` into the pre-pass MRT (`SurfaceSsrNode`, zero extra targets). Surfaces rougher than `0.55` skip tracing; glossy surfaces shrink ray length with roughness, jitter inside a GGX roughness cone, and trace 2 rays when disoccluded (`historyCount < 3`) dropping to 1 ray once converged (CoD VRRT). Added reflectivity on the PBR chart's metallic spheres so the roughness progression is directly visible.
- **Top-down height-map fallback (`src/topdown.ts`):** keeps a compact `512×512` baked `(litColor.rgb, worldHeight)` map (refreshed only when lighting changes, 0 per-frame cost). Unoccluded screen-space misses resume in world space from their last visible sample to reflect off-screen hills, trees and colonnade; hidden rays still fail dark.
- **DFG demodulation, luminance compression & firefly clamp:** clamps per-sample fireflies, compresses HDR luminance (`L^0.625`) before temporal accumulation and decompresses (`L^1.6`) after depth-aware upsampling, then modulates at full resolution by analytic `DFGApprox`.
- **Show → SSR hits** now colour-codes every source: hit UV = screen hit, cyan = top-down height-map fallback, deep blue = probe/sky miss, purple = roughness early-out, black = non-reflective.

## 0.7.0 — 2026-12-11
Nature plan Batch A, part 1: the SSR banding fix (A1, core).
- **SSR quality: refined / three.js** (Camera & post-processing). "Refined", the new default, is Render Lab's own trace (`src/ssr.ts`) in place of three's `SSRNode`, which marches one pixel per step and takes the first sample behind the depth buffer, so reflections across the wet plaza broke into sliding stair-step bands. The refined trace:
  - steps 3 half-res pixels at a time (stretched to fit 40 steps) from a blue-noise offset, along a view-space ray nudged off the surface and clipped to the near plane, with perspective-correct depth;
  - accepts a crossing behind the depth buffer within a thickness that grows with distance, then refines it with 6 binary-search steps and a secant step, so hits land between pixels;
  - keeps marching behind thin occluders, but a ray still hidden when the steps or the screen run out is a miss ("fail dark"), not a false hit; misses keep the surface's own probe or sky reflection;
  - fades hits at screen edges and on back faces, and with distance off the reflecting plane as three's does, so the two qualities are weighted alike;
  - runs at half resolution, accumulates in the shared temporal history (8 frames, variance-clipped) and is upsampled by depth.
- New debug views: **Show → SSR hits** (hit UV as colour, blue = miss, black = not reflective) and **Show → SSR steps** (march length heat map).
- Under the hood: the depth-aware 4-tap upsample moved from the volumetric light to `history.ts` (`upsampleByDepth`) and is shared.
- Not in this part (still planned in A1): the top-down height-map fallback, per-pixel roughness and ray length, DFG demodulation and firefly clamp, variable ray count, and the hierarchical min-depth march.

## 0.6.0 — 2026-12-11
Complete port from `WebGLRenderer` + GLSL to three.js's `WebGPURenderer` + TSL (with automatic WebGL 2 fallback; see [docs/WEBGPU.md](docs/WEBGPU.md)).

**Highlights & stage 5 (performance, benchmark mode, clean-up):**
- **WebGPU everywhere with WebGL 2 fallback:** single TSL codebase compiling to WGSL on WebGPU and GLSL on WebGL 2 (`?backend=webgl` forces the fallback; top bar badge shows the active backend).
- **Major CPU & GPU performance optimizations** (on desktop Blackwell WebGPU Ultra @ `2090×1415`: **39 → 60 fps locked**, CPU **23.5 → 10.4 ms**, GPU **10.9 → 6.6 ms**, draws **~903 → 219**):
  - Fixed triple-rendered CSM cascades (`VolShadow` unlit `depthOnly` no longer triggers live shadow maps; `WaterMesh` holds live shadows while drawing its mirror; `probe.ts` uses the cached shadow holder).
  - Consolidated grass chunks (`8 m → 24 m`) and skipped grass in the water mirror and volumetric sun depth map; merged 41 static stone meshes, 6 lamp poles, 6 lamp heads, and 8 wooden wheel parts by material.
  - Pre-baked 29-tap top-down world occlusion once at startup into a 2D texture (1 lookup per ground pixel, skipped when toggled off); ran GTAO and SSR at half resolution (`0.5×`) and removed the dry-plaza SSR reflectivity floor; added distance fade to plaza POM; skipped full-res bloom copy when input is already texture-backed; stopped tearing down the post chain on `resize()` / dynamic resolution and collapsed preset changes to a single post-chain rebuild.
- **Deterministic benchmark mode** (`src/benchmark.ts`): Settings → Benchmark, Diagnostics → Run benchmark, `?bench` in the URL, or `td.bench()`. Runs 7 fixed preset/camera/time scenarios with frame-based warm-up and isolated GPU timestamps, reports avg FPS, 1% low, p95, max, CPU/GPU/draws and top passes, and supports saving/diffing a localStorage baseline.
- **Clean-up:** removed the unused WebGL/GLSL post, bloom, history and blue-noise code (`post-webgl.ts`, old `bloom.ts` and `history.ts`), renamed `bloom-node.ts` → `bloom.ts` and `history-node.ts` → `history.ts`, removed port-pending UI scaffolding, and updated all ⓘ texts and README layout.

**Stages 1–4 summary:**
- **Stage 1 (renderer & scene):** `WebGPURenderer`, node materials, `SkyMesh`, `WaterMesh`, `LensflareMesh`, `CSMShadowNode`, `skylight.ts` irradiance for Lambert/Phong, async start-up shader compilation.
- **Stage 2 (feature layer):** `shaderfx.ts` on node-material slots (`position`, `color`, `normal`, `roughness`, `ao`, `output`) with grass wind, impostor lighting, plaza parallax & wetness, world occlusion, deformable mud, and Show → shader features.
- **Stage 3 (post chain):** `RenderPipeline` with MRT, pre-pass normals + reflectivity mask, three's GTAO (denoised), SSR, TRAA, DoF, threshold bloom, SMAA/FXAA, and TSL fog, god rays, motion blur, grade, lens, NaN/inf clamp and energy-conserving bloom.
- **Stage 4 (our own effects, diagnostics & memory):** TSL volumetric light (full-res and half-res + `TemporalHistory`), blue noise, per-section GPU timing, per-pass Diagnostics (`?diag`) + setting sweep, phone top-bar/panel layout, and fixes for three r186 shader-builder / CSM / texture leaks (`gpu-leaks.ts`).

## 0.5.0 — 2026-12-11
Nature plan Batch 0: foundations for the batches after it.
- **CPU and GPU time in the top bar.** GPU time comes from timer queries (hover for pre / main / env), "n/a" where the browser has none (usual on phones and Safari). fps and ms now use the real frame time; before, frames slower than 100 ms were reported as 100 ms.
- **Volumetric light quality** (Effects): new default "half res + history" marches a quarter of the pixels with 16 steps instead of 40 and blends each frame with the previous ones, reprojected through the depth buffer, then upsamples by depth. The old full-res march is still there to compare. New debug view: Show → history length.
- **Blue noise** jitters the volumetric march instead of a hash.
- **Show → shader features** lists every material whose three.js shader Render Lab extends, its features and its program cache key.
- Under the hood: a shader feature layer replaces the chained `onBeforeCompile` patches (grass wind, mud, plaza parallax and wetness, impostor lighting, world occlusion, CSM), with a shared noise function and world-position varying; a reusable temporal history module. Rendering is unchanged.

## 0.4.1 — 2026-12-11
- **Fix: black screen on some GPUs.** A single NaN or infinite pixel (the sun's highlight in a puddle overflowing half float) could pass the HDR clamp, the reflection-probe copy and the new bloom, then spread through every bloom level until the whole frame was black. The guards used `isnan()`, which ANGLE/Direct3D can compile away. They now clamp first and reject bad values with plain comparisons, and the bloom mix never lets a bad bloom texel replace the image.
- The reflection probe's float cube uses nearest filtering, so it no longer needs float linear filtering (missing on some GPUs).

## 0.4.0 — 2026-12-11
RDR2 batch 2, and a new plan.
- **Reflection probe** (Lighting): sky only / scene, baked / scene, live (1 face/frame). Metal, the knot and wet stone reflect the plaza, trees and hills instead of only the sky. Medium and High bake it, Ultra runs it live.
- **Top-down world occlusion** (Lighting): a height map of the world from above darkens the forest floor, the strip under the colonnade and valleys, the large-scale AO that GTAO cannot see. New debug view: Show → world occlusion.
- **Bloom** is now off / threshold / energy-conserving. Energy-conserving (CoD:AW and RDR2: no threshold, 7 levels) is the default; lamp heads and neon are brighter to match. Saved on/off settings carry over.
- New plan: [docs/NATURE.md](docs/NATURE.md): water and a boat, the SSR banding fix, foliage and smooth LOD transitions, volumetric clouds, surface detail, and notes on WebGPU.

## 0.3.0 — 2026-12-10
RDR2 batch 1, from the [RDR2 frame study](https://imgeself.github.io/posts/2020-06-19-graphics-study-rdr2/).
- **Deformable mud**: a deformation-map patch west of the plaza; a rolling cart wheel leaves ruts with pushed-up ridges, drag on the mud to draw your own, rain pools in deep ruts.
- **Volumetric light**: the fog pass ray-marches the air against its own sun-view depth map, so light shafts work with the sun off screen. On in Ultra.
- **Point-light shadows** is now off / one lamp live / all lamps baked / all lamps live (baked = drawn once, RDR2-style).
- **Shadow detail by distance** (lamp shadow maps 1024 → 512 → 256 px) and **Stagger far cascades** (far CSM cascades every 4th frame).
- High and Ultra presets use the new shadow savers.

## 0.2.2 — 2026-12-10
Lighting fixes from real-GPU screenshots.
- Sky lighting (IBL) is captured without the sun disc and halo, which had been washing out every shadow.
- Sun path peaks at 46° so midday shadows land beside their casters.
- Stone albedo is realistic, daytime bloom only on truly hot pixels, fog thinner.
- Distant impostor trees lit as a viewer-facing tree side (no noon glare, no dark back faces).

## 0.2.1 — 2026-12-10
- SSR uses per-surface reflectivity (strong in puddles, faint on wet stone) instead of turning the plaza into a mirror.
- GTAO and SSR no longer treat impostor cards as solid rectangles.
- Switching shadow type rebuilds every light's shadow map (fixes blotchy VSM after cascaded shadows).
- Impostor trees a little lighter.

## 0.2.0 — 2026-12-10
- "Reset everything to defaults" button in the settings panel.
- Dev server accepts the `hive1` / tailnet host names.

## 0.1.0 — 2026-12-10
First version: a three.js lakeside plaza with ~45 toggleable real-time rendering techniques, each with an explanation, where games use it and what it costs. Presets Phone → Ultra.
