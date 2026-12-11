# WebGPU plan

Move Render Lab from `WebGLRenderer` + GLSL to three.js's `WebGPURenderer` + TSL (three's node shading language) **before** the rest of the [Nature plan](NATURE.md). Decided after Batch 0 (v0.5.0), with Batch A not yet started: every Nature batch adds GLSL (Batch A alone would have added ~1,500 lines), and all of it would have to be rewritten later.

Why now, in brief (the longer case is in [NATURE.md § WebGPU](NATURE.md#webgpu)):
- **One codebase for every browser.** `WebGPURenderer` runs on WebGPU where it exists and falls back by itself to its WebGL 2 backend elsewhere (Safari without WebGPU, older phones). TSL compiles to WGSL or GLSL, so no separate WebGL build is needed.
- **Compute.** Wave cascades, the boat's wake, wind fields, cloud noise, froxel grids and GPU culling become compute passes instead of render-target ping-pong.
- **three already ships much of our post chain as TSL nodes** (r186, `three/examples/jsm/tsl/display/`): `GTAONode`, `SSRNode`, `BloomNode`, `TRAANode`, `SMAANode`, `FXAANode`, `DepthOfFieldNode`, `MotionBlur`, `GodraysNode`, `LensflareNode`, `ChromaticAberrationNode`, `FilmNode`, `DenoiseNode`, `TemporalReprojectNode`, `BilateralBlurNode`, `SSGINode`. Scene objects have node versions too: `SkyMesh`, `WaterMesh`, `LensflareMesh`, `CSMShadowNode`, `reflector()`.

## Rules for the port

- **Same picture.** Each stage ends with v0.5.0 and the port side by side, from the same camera at three times of day (noon, 17.6, night) with the Ultra and Phone presets. Any difference has to be explained (and is usually a bug).
- **Every control keeps working**, or its ⓘ text says what changed. Where three's node replaces our own pass (three's SSR for `SSRPass`, three's TRAA for `TAARenderPass`), that goes in the changelog.
- **Test both backends.** `?backend=webgl` forces the WebGL 2 fallback (`new WebGPURenderer({ forceWebGL: true })`) so it can be checked on a WebGPU machine. Headless Chromium here (SwiftShader) may only give the WebGL 2 backend; screenshot that and note it.
- **No version bump per stage:** one minor version (0.6.0) when the port is complete, with stage commits along the way. The demo stays runnable at every commit.

## What has to move

| File | GLSL / WebGL-specific today | TSL / WebGPU version |
| --- | --- | --- |
| `main.ts` | `WebGLRenderer`, CSM addon (with its patched lighting chunk), `renderer.info`, shadow-map scheduling | `WebGPURenderer` (`await renderer.init()`), `CSMShadowNode` (the chunk patch goes away), shadow scheduling checked against the node shadow API |
| `shaderfx.ts`, `fxpanel.ts` | One `onBeforeCompile` per material, features injected at anchors | Features set node slots on `*NodeMaterial`s (`positionNode`, `colorNode`, `roughnessNode`, `normalNode`, `aoNode`, `outputNode`, …). The registry and Show → shader features stay, listing each material's features and the node slots they fill |
| `world.ts` | `Sky`, `Water`, `Lensflare`, flat-sky and particle `ShaderMaterial`s, plaza parallax + wetness feature, SSR mask material | `SkyMesh`, `WaterMesh` (until Batch A replaces it), `LensflareMesh` or `LensflareNode`, TSL particles and plaza |
| `grass.ts`, `trees.ts` | Wind feature replacing `project_vertex`, impostor lighting feature | `positionNode` wind; impostors as node materials |
| `mud.ts` | Deformation-map stamp shader (max blending), ground feature | Stamping as a compute pass or a TSL render, ground via `positionNode` / `normalNode` |
| `topdown.ts` | Depth bake + height conversion shader, world-occlusion feature | Same bake, TSL conversion, `aoNode` feature |
| `probe.ts` | `CubeCamera` into a float cube, clamp copy, `PMREMGenerator` | Same steps on the WebGPU renderer (PMREM has a node version); keep the NaN/inf clamp |
| `post.ts` | `EffectComposer`: RenderPass / TAA, `GTAOPass`, `SSRPass` (patched mask), fog + volumetric, god rays, motion blur, `BokehPass`, bloom ×2, grade, SMAA/FXAA, depth view, depth pre-pass | `RenderPipeline` from a `pass(scene, camera)` with MRT (colour, depth, normals, velocity, per-surface reflectivity), three's nodes where they exist, our own passes as TSL functions |
| `bloom.ts` | Energy-conserving bloom (CoD:AW mip chain) | TSL, or `BloomNode` if it can be made threshold-free with the same 7 levels and 13-tap/tent filters |
| `history.ts` | MRT ping-pong resolve | TSL resolve; compare with `TemporalReprojectNode` and keep ours only if it does more (moments for the later variance-guided blur) |
| `bluenoise.ts` | `texelFetch` helper | TSL function, same texture |
| `timing.ts` | `EXT_disjoint_timer_query_webgl2` | `WebGPURenderer({ trackTimestamp: true })` + `resolveTimestampsAsync()`. Per-section (pre / main / env) timing needs checking; fall back to frame total |

## Stages

1. **Renderer and scene.** `WebGPURenderer` with the WebGL 2 fallback, `?backend=` switch, every built-in material on its node version, sky, sun, CSM, lamps, probe, plain post (render, tone mapping, output). Custom effects may be off for now; the panel greys out the ones not yet ported. Top bar shows which backend is running.
2. **Feature layer as node materials.** Rewrite `shaderfx.ts` around node slots; port grass wind, impostor lighting, plaza parallax and wetness, world occlusion and mud. Show → shader features works again.
3. **Post chain.** `RenderPipeline` with MRT. three's nodes for GTAO, SSR (with our reflectivity mask), TRAA, SMAA/FXAA, DoF, motion blur, god rays; our own fog, grade, lens and depth view in TSL; energy-conserving and threshold bloom; the NaN/inf clamp. Debug views (wireframe, normals, depth, AO only).
4. **Our own effects.** Volumetric light (both qualities) with the history module, Show → history length, blue noise, GPU timing per section.
5. **Clean-up and release (0.6.0).** Delete the GLSL paths, update the README layout table, changelog, and the ⓘ texts that mention WebGL. Measure both backends on one machine and note the numbers here.

Then the Nature plan resumes at **Batch A, written in TSL from the start**: wave cascades and the boat's wake as compute passes, and A1 judged against three's `SSRNode` (which may already cover the jittered, refined trace; the fallback chain and fail-dark are ours to add).

## Risks to check early (stage 1)

- **WebGL 2 fallback limits:** multi-render-target history, render-target arrays, float render targets and timer queries on the WebGL backend of `WebGPURenderer`.
- **CSM** with `CSMShadowNode`: cascade fade, the staggered far-cascade updates, and the shadow-type switch (hard / PCF / VSM).
- **Point-light shadows:** baked versus live (`autoUpdate` / `needsUpdate`) and the per-distance map sizes.
- **Async start-up:** `renderer.init()` is async, and the first frame compiles every pipeline. A loading state and `compileAsync` may be needed so the first seconds don't stutter.
- **Transmission and the planar mirror** (glass sphere, water) on the node renderer.
- **Bundle size** of three's WebGPU build compared with today's ~885 kB.
