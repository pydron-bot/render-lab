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

1. ✅ **Renderer and scene** (done; see [Stage 1 results](#stage-1-results-renderer-and-scene)). `WebGPURenderer` with the WebGL 2 fallback, `?backend=` switch, every built-in material on its node version, sky, sun, CSM, lamps, probe, plain post (render, tone mapping, output). Custom effects may be off for now; the panel greys out the ones not yet ported. Top bar shows which backend is running.
2. ✅ **Feature layer as node materials** (done; see [Stage 2 results](#stage-2-results-feature-layer)). Rewrite `shaderfx.ts` around node slots; port grass wind, impostor lighting, plaza parallax and wetness, world occlusion and mud. Show → shader features works again.
3. ✅ **Post chain** (done; see [Stage 3 results](#stage-3-results-post-chain)). `RenderPipeline` with MRT. three's nodes for GTAO, SSR (with our reflectivity mask), TRAA, SMAA/FXAA, DoF, motion blur, god rays; our own fog, grade, lens and depth view in TSL; energy-conserving and threshold bloom; the NaN/inf clamp. Debug views (wireframe, normals, depth, AO only).
4. ✅ **Our own effects** (done; see [Stage 4 results](#stage-4-results-our-own-effects)). Volumetric light (both qualities) with the history module, Show → history length, blue noise, GPU timing per section.
5. ✅ **Clean-up and release (0.6.0)** (done; see [Stage 5 results](#stage-5-results-clean-up-performance-and-release-060)). Delete the GLSL paths, update the README layout table, changelog, and the ⓘ texts that mention WebGL. Measure on real hardware and note the numbers here.

Then the Nature plan resumes at **Batch A, written in TSL from the start**: wave cascades and the boat's wake as compute passes, and A1 judged against three's `SSRNode` (which may already cover the jittered, refined trace; the fallback chain and fail-dark are ours to add).

## Risks to check early (stage 1)

- **WebGL 2 fallback limits:** multi-render-target history, render-target arrays, float render targets and timer queries on the WebGL backend of `WebGPURenderer`.
- **CSM** with `CSMShadowNode`: cascade fade, the staggered far-cascade updates, and the shadow-type switch (hard / PCF / VSM).
- **Point-light shadows:** baked versus live (`autoUpdate` / `needsUpdate`) and the per-distance map sizes.
- **Async start-up:** `renderer.init()` is async, and the first frame compiles every pipeline. A loading state and `compileAsync` may be needed so the first seconds don't stutter.
- **Transmission and the planar mirror** (glass sphere, water) on the node renderer.
- **Bundle size** of three's WebGPU build compared with today's ~885 kB.

## Stage 1 results (renderer and scene)

Done: `WebGPURenderer` with `?backend=webgl`, every material on its node version, the sky, sun, CSM, lamps, probe, and the plain post (render, NaN/inf guard, tone mapping, output). The panel greys out what is not ported yet (`PORT_PENDING` in `features.ts`, with the stage that brings each control back), and the ⓘ of the controls that changed says how (`PORT_NOTES`). The top bar shows the backend. The WebGL post chain of v0.5.0 is kept, unused, in `post-webgl.ts` as the reference for stages 3 and 4.

**Same picture.** Compared v0.5.0 with the port on both backends, from the start camera at 12, 17.6 and 23, with Phone and Ultra. v0.5.0 was also shot with the not-yet-ported effects off (fog, bloom, grade, lens, wetness, AO, god rays, SSR, volumetric, AA, mud, parallax, world occlusion), as the like-for-like reference. Against that reference, the remaining differences and their causes:
- Clouds and the water's waves run on the renderer's clock (three's `SkyMesh` and `WaterMesh` use TSL `time`), so pausing time no longer freezes them. Noted in the ⓘ of Time flows, Cloud layer and Water.
- The water's mirror image is half the screen's resolution (`WaterMesh`'s default) rather than 512 × 512. Noted in Water's ⓘ.
- The water's mirror image now shows the sky. v0.5.0's mirror camera saw layer 0 only, so the lake reflected the hills on black, while `WaterMesh`'s mirror camera is a clone of the view camera. The glass sphere and the bubble are no longer in the mirror or the probe (see *Transmission* below), and neither are the lens flare or the point sprites (stars, distant lights, particles), whose screen-pixel size doubles in the half-size mirror.
- No grass wind, mud, parallax or wetness until stage 2. The impostor lighting tweak is ported now (a `normalNode`), as the cards were badly wrong without it.

**Found on the way** (each fixed, with a comment where the fix is):
- *Instanced matrices updated after the first upload never reached the GPU.* Large instance counts take an interleaved-buffer path in r186, and updates after the first upload were lost, so every tree stood at the origin. Fix: `DynamicDrawUsage` on the forest's instance matrices (`trees.ts`).
- *Lambert and Phong node materials ignore `scene.environment`*, and treat an environment map as a reflection rather than as irradiance, unlike `WebGLRenderer`'s versions. The grass went black and every "PBR off" surface went dark. Fix: `skylight.ts`, a small environment node that adds the prefiltered sky's diffuse light.
- *A render-target texture is addressed top-down* (v = 0 at the top) on both backends, so the impostor cards showed upside-down trees (and, from afar, a dark, blocky forest band). Fix: flip v on the cards (three's own `LensflareMesh` does `uv().flipY()` for the same reason).
- *The impostor bake drawn during start-up came out empty* (the env capture drawn at the same point did not); it is now drawn on the forest's first update, inside the frame loop.
- *The scene pass's alpha reached the canvas*: on the WebGL backend the page showed through. The output is now forced opaque.
- *`CSMShadowNode` has no camera until its first frame*, so `updateFrustums()` from a resize at start-up threw, and the Ultra preset never started.
- *Transmission and other targets.* The node renderer keeps one screen copy per render target for transmissive materials. Drawing the glass and the bubble into the probe's cube and the water's mirror as well left destroyed copies bound ("Destroyed texture used in a submit", or "bindTexture: attempt to use a deleted object" on WebGL 2), which blacked out the water. The water's mirror camera is a clone of the view camera, layers included, so a layer alone does not keep them out. They now sit on their own layer (`TRANSMISSIVE`), which the probe's cameras don't see, and are hidden while the water draws its mirror image.
- *`LensflareMesh` inside the water's mirror* copied a 16 × 16 block at view coordinates from the half-size mirror target, outside it (a validation error, at 17.6 with the sun in front). The flare is hidden while the water draws its mirror image.
- *`LensflareMesh` breaks `compileAsync()`*: its `onBeforeRender` copies the framebuffer, which ends the render pass the compile is recording ("RenderPassEncoder was already ended"). The flare is hidden while start-up compiles.

**Risks, as checked:**
- *WebGL 2 fallback limits:* in headless Chromium (ANGLE on SwiftShader Vulkan), the WebGL 2 backend has 8 draw buffers, float colour buffers with linear filtering, 2,048 array-texture layers, 4× MSAA and `EXT_disjoint_timer_query_webgl2`. The WebGPU adapter (SwiftShader) has 8 colour attachments, 256 array layers, `timestamp-query` and `float32-filterable`. Multi-render-target history (stage 4) is not blocked by either.
- *CSM:* `CSMShadowNode` (4 cascades, practical split, fade) on its own directional light while CSM is on. The cascades are lights that appear on the first frame drawn with it; their bias is set then, and the stagger schedules them through each shadow's `needsUpdate`. Changing the shadow type rebuilds the materials by itself (the type is part of the material cache key).
- *Point-light shadows:* per-shadow `autoUpdate` and `needsUpdate` work as the WebGL renderer's did, so off / one live / all baked / all live are unchanged. A new map size takes effect on the next draw of that shadow. The node renderer redraws a live shadow map for every camera that renders in a frame, so the probe holds them (`autoUpdate` off) while it draws its six faces.
- *Async start-up:* `await renderer.init()` at the top level, then `compileAsync()` before the first frame, behind a "Starting the renderer… / Compiling shaders…" message.
- *Transmission and the planar mirror:* both work, with the change above.
- *Bundle size:* 1,014 kB (gzip 285 kB) against v0.5.0's 885 kB (gzip 257 kB), about 15% more for three's WebGPU build with both backends. The kept WebGL post chain (`post-webgl.ts`) is not imported, so it is not in the bundle. Stage 3 adds three's TSL post nodes; see [Stage 3 results](#stage-3-results-post-chain).
- *GPU timing:* the frame total from `resolveTimestampsAsync(TimestampQuery.RENDER)` works on both backends; the per-section breakdown returns in stage 4. SwiftShader's timestamps are meaningless (tens of seconds per frame), so check the figure on real hardware.

**Testing headless.** WebGPU in headless Chromium needs full Chromium (not the headless shell) with `--enable-unsafe-webgpu --enable-features=Vulkan --use-vulkan=swiftshader --use-webgpu-adapter=swiftshader --use-angle=vulkan` and `VK_DRIVER_FILES` pointing at Chromium's `vk_swiftshader_icd.json`. `--use-angle=swiftshader` loses the device, and `--disable-vulkan-surface` captures blank canvases. SwiftShader presents WebGPU frames many seconds late, so put settings in localStorage before load, wait long, and screenshot without stopping the frame loop.

## Stage 2 results (feature layer)

Done: `shaderfx.ts` is now a layer over node-material slots. A feature fills one or more slots (`position`, `color`, `roughness`, `metalness`, `normal`, `ao`, `emissive`, `output`). Each slot function receives the node before it (the material's own node, or three's default such as `materialColor`) and returns the new one. Features chain in the order they were added, and the layer rebuilds the material's nodes whenever a feature is added or removed. `fxHash` and `fxNoise` are shared TSL functions. Ported onto it:
- **Grass wind** (`position`). Each blade's root is now a per-instance attribute (`grassRoot`), as the node position slot runs after instancing.
- **Impostor lighting** (`normal`). A plain `normalNode` in stage 1; now a feature, so it shows in the panel.
- **Plaza parallax** (`color`, `normal`): a 32-step march in a TSL `Loop`. Three's own texture lookups (map, normal map) are moved onto the shifted UV with a `getUV` context.
- **Plaza wetness** (`color`, `roughness`, `normal`). The SSR reflectivity mask is now a node in `plaza.userData.reflectivity`, for stage 3.
- **World occlusion** (`ao`, `output` for its debug view). The bake is a depth-only override pass plus a node quad that turns depth into heights. `ao` dims all indirect light (three applies `ambientOcclusion` to every lighting model), as the GLSL did.
- **Mud**: the stamp pass is a node material with a `vertexNode`. The ground fills `position`, `color` (with `Discard` on the ragged edge), `roughness` and `normal`.

The `rain`, `wind`, `windAnim`, `worldAo`, `mud` and `pom` controls and the *world occlusion* and *shader features* views work again on both backends. Show → shader features lists each material, its features and the slots they fill, with a link that logs the WGSL or GLSL three built (`renderer.debug.getShaderAsync`). The program cache key it showed in v0.5.0 has no node-material equivalent.

**Same picture.** Compared v0.5.0 with the port on both backends at noon with Ultra, at the plaza in full rain (parallax, wetness and puddles), at the mud patch after a minute of wheel, and from above with Show → world occlusion. Differences:
- The puddles are lighter and show only the probe and the sky, because v0.5.0's SSR put the knot and the colonnade in them. SSR returns in stage 3.
- The mud looks greyer than in v0.5.0 with all effects on. Against v0.5.0 with the stage 3 and 4 effects off (fog, grade, bloom and the rest), it matches: the brown came largely from the warm fog and grade.
- In headless testing the WebGPU mud sometimes came out warmer than the WebGL 2 mud with Ultra's live probe. With the probe on "sky only" the two match exactly. The live probe captures one cube face a frame, and SwiftShader shows WebGPU frames late, so a capture can catch the probe part-way through.
- The world occlusion map and the shader features panel match. The panel lists 6 materials rather than 46: v0.5.0 also listed every material that had only the CSM feature, and CSM is now three's `CSMShadowNode`, which needs no feature.

**Found on the way:**
- *A uniform read inside a TSL function with `setLayout` is left out of the fragment shader's uniform struct* ("struct member nodeUniform0 not found"), whether it is in the object group or the render group. The world occlusion lookups are therefore inlined (29 texture reads), and `setLayout` is kept only for the uniform-free noise functions.
- *`forceUVContext` reaches every texture in the context*, including the height lookups inside the parallax march, which then depend on their own result ("Recursion detected"). The context's `getUV` leaves the height map's lookups on their own UV.
- *The mud's stamps were never drawn*: writing clip y as `1 - 2v` (top-down addressing) reverses the quad's winding, so it was back-face culled. It is now `DoubleSide`. The clear also restores the renderer's clear colour.
- *Bundle:* 1,017 kB (gzip 287 kB), up 3 kB on stage 1.
- *Drawing into a target during start-up can come out empty* on WebGPU (as the impostor bake did in stage 1). The world occlusion bake and the mud's first clear now happen on the first frame.



## Stage 3 results (post chain)

Done: `post.ts` is a `RenderPipeline` on both backends. Order: scene pass (with an MRT velocity target when TAA or motion blur is on, 4× samples for MSAA) → SSR → GTAO → NaN/inf clamp → fog → god rays → TRAA → motion blur → DoF → bloom → tone mapping and output → grade → lens → SMAA / FXAA. three's nodes do GTAO (`ao` + `denoise`), SSR, TRAA, DoF, threshold bloom, SMAA and FXAA. Ours, in TSL, are the clamp, fog, god rays, motion blur (along the velocity buffer), grade, lens, the depth view and the energy-conserving bloom (`bloom-node.ts`: copy, 7 levels down with a 13-tap filter and a Karis average on the first, a 3×3 tent back up, mixed in at 6%). The debug views wireframe, normals, depth and AO only are back. Only volumetric light, its quality and Show → history length wait for stage 4.

A **pre-pass** draws normals (and the reflectivity mask, when SSR is on) for GTAO, SSR, fog, god rays, DoF and the depth view. It skips the `NO_DEPTH` layer, as v0.5.0's depth pre-pass did. With the normals in the scene pass's MRT instead, the dust and stars wrote depth and normals (MRT targets other than the colour get no blending), and GTAO drew black specks and blocks around them.

The **reflectivity mask** is a node on each material (`material.userData.reflectivity`: wet stone, puddles, the knot). A small `ReflectivityNode` reads it into the pre-pass's MRT, and SSR's weight is multiplied by it. This replaces v0.5.0's `ssrSelects` list. `material.mrtNode` was the obvious way, but with no renderer MRT and a render target set, it replaces the material's output altogether.

**Same picture.** Compared v0.5.0 with the port on both backends at 12, 17.6 and 23 with Ultra and Phone. v0.5.0 was also shot with volumetric light off (it is most of v0.5.0's haze, and comes back in stage 4), and each effect was compared on its own: AO only, depth, normals, wireframe, DoF, the cinematic grade, threshold and energy-conserving bloom. Phone at 17.6 matches closely on both backends (fog, grade, lens, energy bloom, FXAA). WebGPU and WebGL 2 match each other at every hour. The differences:
- *SSR follows the reflectivity mask.* With rain at 0, v0.5.0 still reflected the knot and the ring on dry stone, so its mask never took effect. The port does what the mask says: puddles mirror, wet stone reflects a little, dry stone hardly at all. Noted in SSR's ⓘ.
- *Threshold bloom* runs at a quarter of the screen's resolution. At half (v0.5.0's size, and three's default), the lamps' glow was clearly smaller than v0.5.0's. At a quarter the lamps match, but the thin neon ring's halo is narrower: at that size the ring averages below the 1.8 threshold over most of its width. Noted in Bloom's ⓘ. Turning TAA off doesn't change this.
- *Normals view* shows the normals the lighting uses (normal maps, each grass blade) rather than a `MeshNormalMaterial` override, and no particle dots.
- *Wireframe and normals with SSR on* were broken in v0.5.0 (`SSRPass` replaced the render pass that carried the override material). Both work now. Wireframe is a clean wire on black where v0.5.0's looked grey and filled.
- *TAA* is three's TRAA. It keeps accumulating while the camera moves, where v0.5.0 re-rendered a still frame. *Motion blur* reads the velocity buffer, so moving objects blur too, not only the camera. Both are noted in the ⓘ.

**Checked:** no errors or warnings on either backend with Ultra, over runs of 1.5 to 4.5 minutes that cycle through every AA mode, both blooms, DoF, motion blur, lens, the cinematic grade and every debug view. SMAA and motion blur were checked for errors only, not by eye.

**Bundle size:** 1,139 kB (gzip 344 kB), up from 1,014 kB (gzip 285 kB) after stage 2, for three's TSL post nodes. That is about 29% more than v0.5.0's 885 kB (gzip 257 kB). Stage 5 deletes the unused GLSL chain, but that chain is not in the bundle now.

## Stage 4 results (our own effects)

Done: volumetric light in TSL (`volumetric.ts`), at both qualities, with the history module on node materials (`history-node.ts`), blue noise in TSL (`blueNoiseNode()` in `bluenoise.ts`), Show → history length, and GPU time per section. Nothing in the panel is greyed out any more (`PORT_PENDING` is empty until stage 5 removes it).
- **The air's shadow map** is a depth-only render of the default layer from the sun, as before, drawn in `post.update()` before the frame. Its matrix maps straight to texture coordinates and stored depth for the backend in use: render-target textures run down from the top on both backends, and depth is [0, 1] on WebGPU and [−1, 1] on WebGL 2.
- **Full res, every frame:** the 40-step march runs in the fog's node for every pixel.
- **Half res + history:** `VolumetricLightNode` (a `TempNode`, like the energy bloom) marches a quarter of the pixels with 16 steps in `updateBefore()`, the history blends them, and the node's value is the light upsampled by depth (4 nearest texels, weighted by depth agreement). The GLSL history wrote colour and meta from one pass with two outputs; here they are two passes over the same graph (half resolution, so cheap). Reprojection, the disocclusion test and variance clipping are unchanged.
- **Show → history length** is drawn at the very end, so its colours are exact. v0.5.0 drew it in the fog pass, and bloom, tone mapping and the grade then tinted it.
- **GPU time per section:** three times every render pass under an id. `GpuTimer` notes which ids each section (pre / main / env) recorded, and adds up their times after each resolve. Clicking the stats in the top bar shows them.

**Same picture.** Compared v0.5.0 with the port on both backends with Ultra at 17.6 (shafts from the colonnade, lamp posts and trees, and the ground haze). WebGPU and WebGL 2 match each other, and both match v0.5.0. Checked by eye: High (shadows, after the pre-pass fix below), Show → history length (white where full, red where the grass, the knot and the ring reset it), and full res.

**Found on the way:**
- *Every shadow map was drawn twice per frame.* three redraws a live shadow map once per frame for each camera that renders, and the normals pre-pass renders through its own copy of the camera (its layers differ). The pre-pass only writes normals, so it now holds every shadow while it draws (`holdShadows` in `post.ts`). In headless WebGPU with High, this took the frame's JavaScript time from 91 ms to 49 ms. The draw counts and pass counts behind that are the same on any machine.
- *The water's waves ran 1.7× too fast.* three's `WaterMesh` moves them by TSL `time` (the renderer's clock), while v0.5.0 gave its GLSL water 0.6 × the demo's clock. `water-mesh.ts` is three's file with the waves on a uniform the demo sets. Neither the waves nor the clouds stopped when time was paused in v0.5.0 either (the demo's clock never pauses), so the ⓘ notes that said the port changed this were wrong, and are gone.
- *The tab ran out of memory after a few setting changes* (both backends; on WebGL first as "bindFramebuffer: attempt to use a deleted object"). Each rebuild of the post chain leaked, and the start itself was far too big: 1.5 GB of JavaScript heap at Ultra against v0.5.0's 41 MB. Found with heap snapshots and the renderer's texture and pipeline counts. Five causes, patched in `gpu-leaks.ts`, `water-mesh.ts` and `post.ts`. After them, Ultra on WebGL 2: 141 MB at start and ~3 MB more per rebuild (was ~400 MB), with the pipeline count flat:
  - *Every material lit by a shadowed lamp kept its whole shader builder alive* (about 2 MB each, ~500 of them at Ultra). three's point-light shadow filter makes its near/far uniforms with callbacks that share a closure scope with code that reads `builder`, and the material keeps those uniforms. The filter is now three's with the uniforms made outside that scope. The heap at Ultra start: 1.49 GB → 156 MB.
  - *CSM gave every material its own shader program.* `CSMShadowNode.setup()` made a new cascade buffer, named by node id, for every material it was built into, so no two programs matched: 259 fragment programs at Ultra, plus ~95 new ones per rebuild that were never freed. Its graph is now made once per CSM: 81 programs at Ultra, and 2 new per rebuild (the post shader that really changed). Fewer programs also means less to compile at start and fewer pipeline switches per frame.
  - *GPU textures:* 18 per rebuild. Every node the post chain makes is now disposed with it, including the texture copies three's helpers (TRAA, SMAA, FXAA, DoF) make of their input, which they never dispose; the screen copy glass refracts (one per render target, kept in a WeakMap) is freed with its target; and the water mirror's per-camera targets are pruned once unused (`water-mesh.ts`).
  - *Render objects outlived their targets.* three keeps a render object (bindings, pipeline, compiled node state) for every object drawn into every render target until the object or its material is disposed, so each rebuild left a full scene's worth behind (~30 MB of node graphs). `post.ts` now disposes the render objects drawn into the old chain's targets along with it. Not on a target's own dispose event, which three's `setSize` also fires.
  - *Quads kept builders too.* `NodeBuilder.getSharedContext()`, which passes a material's context on to the quads its nodes draw with (three's render-to-texture and VSM blur, our bloom and volumetric), includes the builder's setup closures, so each quad kept a whole builder: a few per rebuild. They are now left out.

**Bundle:** 1,171 kB (gzip 359 kB), up 154 kB on stage 2 (the post chain's node effects from stage 3, and stage 4's volumetric, history and diagnostics).

**Not yet checked:** the landscape phone panel after its last change (portrait was checked in an iPhone 13 emulation).

**Diagnostics** (Settings → Diagnostics, or `?diag`), added for the performance gap reported on desktop and phone (35–50 fps on High where v0.5.0 held 60 on Ultra). It is an inspector on the renderer (three's `renderer.inspector` hook), told about every render pass with the id its GPU time is stored under. Per pass it records who asked for it (the innermost node running `updateBefore()`: the scene pass, the pre-pass, a shadow map and the pass it was for, the water mirror, bloom, GTAO…), the CPU time spent issuing it, its draws and triangles (nested passes subtracted) and its GPU time. These are rolled up over 2 s windows with the frame-time spread, pipeline compiles, the adapter and the feature level. "Run sweep" turns each costly setting off in turn (2.5 s warm-up, 3 s measured) and ranks what each saves. "Copy report" puts it all on the clipboard as text plus JSON. This is how the double shadows were found. The rest of the gap needs a report from a real GPU, since SwiftShader's timings say nothing about one.

**Phones:** the top bar no longer runs off the screen. The presets and the settings button share the first row, the backend and a short line of stats (fps, ms, cpu, gpu) the second; tapping the stats shows the rest. The page covers the notch area (`viewport-fit=cover`) with the bar and panel inset from it. In landscape the panel opens at the side rather than as a short sheet.

## Stage 5 results (clean-up, performance and release 0.6.0)

Done: deleted the unused WebGL/GLSL files (`post-webgl.ts`, old `bloom.ts` and `history.ts`, `BLUE_NOISE_GLSL`), renamed `bloom-node.ts` → `bloom.ts` and `history-node.ts` → `history.ts`, removed `PORT_PENDING` / `PORT_NOTES` UI scaffolding, folded the updated descriptions into `features.ts`, updated `README.md`, `CHANGELOG.md`, `docs/PLAN.md`, and bumped `package.json` to `0.6.0`.

**Performance tuning (from real-GPU Diagnostics on NVIDIA Blackwell, WebGPU `core`, Ultra @ `2090×1415`):**
Before tuning, Ultra ran at 39 fps (`24.3 ms`, `p95 28.7 ms`, `max 77.0 ms`), heavily CPU-bound (`23.5 ms` CPU vs `10.9 ms` GPU) across ~903 actual draw calls/frame. Root causes found and fixed:
- *CSM cascades 0 & 1 rendered 3× per frame*: `VolShadow`'s `MeshBasicNodeMaterial` had `lights = true` (three r186 default), triggering live shadow passes in `pre`, and `water.onBeforeRender` did not hold shadows for `WaterMesh`'s `virtualCamera`. Setting `depthOnly.lights = false` and sharing `holdShadows()` across `prePass`, `water`, `volumetric`, and `probe` eliminated both duplicate shadow passes.
- *Draw calls*: raised grass chunk size `8 m → 24 m`, hid grass in the water mirror and volumetric sun depth map, and merged static stonework (41 → 1), lamp poles (6 → 1), lamp heads (6 → 1) and wooden wheel parts (8 → 1).
- *GPU passes*: pre-baked 29-tap top-down world occlusion once into a 2D map (1 tap/pixel, skipped when off); set `SSRNode` and `GTAONode` to `resolutionScale = 0.5`; removed the `0.004` dry-plaza SSR floor; added a 25–35 m distance fade on plaza POM; switched `prePass` to unlit depth-only when normals/SSR are off; skipped `EnergyBloomNode`'s full-res copy pass when the input is already texture-backed; stopped rebuilding the post pipeline on `resize()` and collapsed `applyAll()` to a single rebuild.

| Metric (Ultra @ `2090×1415`, Blackwell WebGPU) | Before | After |
| --- | ---: | ---: |
| Frame time / FPS | `24.3 ms` (39 fps, 4/83 slow) | **`16.7 ms` (60 fps locked, 0/120 slow)** |
| CPU (render) | `23.5 ms` (`23.4 ms`) | **`10.4 ms` (`10.2 ms`)** |
| GPU | `10.9 ms` | **`6.6 ms`** |
| Total draws (incl. `VolShadow`) | ~903 | **`219`** |
| `SSRNode` / `GTAONode` GPU | `3.9 ms` / `1.7 ms` | **`0.8–1.2 ms` / `0.4–0.5 ms`** |

**Benchmark mode** (`src/benchmark.ts`, `?bench` or Diagnostics → Run benchmark): 7 deterministic preset/camera/time scenarios with frame-count warm-up (so preset-switch shader compiles don't pollute measurements), isolated per-capture GPU timestamps, Copy report (text + JSON), and localStorage baseline comparison.

**Release bundle size:** 1,181 kB (gzip 362 kB) for v0.6.0 (including Diagnostics and Benchmark mode).

