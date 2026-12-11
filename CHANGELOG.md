# Changelog

Every change to the demo bumps the version in `package.json` (shown in the top bar) and gets an entry here, newest first. Docs-only changes (plans, README) don't bump the version.
Versions follow semver loosely: **minor** for new techniques or features, **patch** for fixes and tuning.
Each released version is also a git tag (`v0.3.0`).

## Unreleased: WebGPU port (ships as 0.6.0)
The [WebGPU plan](docs/WEBGPU.md), stage by stage. The version stays at 0.5.0 until the port is complete.

**Stage 1: renderer and scene.**
- **`WebGPURenderer`**, on WebGPU where the browser has it and on its built-in WebGL 2 backend elsewhere. `?backend=webgl` forces the WebGL 2 backend for comparison. The top bar shows which one is running (blue WebGPU, yellow WebGL 2).
- Every material is its node version. The sky, water and lens flare are three's node versions of the same objects (`SkyMesh`, `WaterMesh`, `LensflareMesh`), and CSM is `CSMShadowNode`. The probe, lamp shadows (off / one live / all baked / all live, with sizes by distance) and the staggered cascades work as before.
- A short "Starting the renderer… / Compiling shaders…" message while start-up compiles every pipeline ahead of the first frame.
- **Not ported yet, greyed out in the panel** with the stage that brings them back (your settings are kept): wetness, wind, mud, parallax and world occlusion (stage 2, now back); AO, fog, god rays, bloom, SSR, DoF, motion blur, grade, lens, FXAA / SMAA / TAA and the debug views (stage 3, now back); volumetric light (stage 4, now back). GPU time shows the frame total only; the per-section breakdown returns in stage 4.
- Differences from v0.5.0, noted in the ⓘ texts: the clouds and the water's waves move on the renderer's clock, so pausing time no longer stops them, and the water's mirror image is half the screen's resolution rather than 512 × 512. The water's mirror image now shows the sky (v0.5.0's lake reflected the hills on black). The glass sphere and the bubble are left out of it and out of the reflection probe (on the node renderer, drawing them into those as well broke the screen copy they refract and blacked out the water).
- Lambert and Phong materials (grass, and every surface with PBR off) take the sky's light as before through a small environment node (`skylight.ts`). Their node versions treat the sky only as a reflection, which left the grass black.

**Stage 2: the shader feature layer on node materials.**
- `shaderfx.ts` composes features from node-material slots (colour, normal, roughness, position, AO, output) instead of GLSL hooks.
- Back on both backends: grass wind, plaza parallax and wetness, top-down world occlusion (and Show → world occlusion), deformable mud, and the impostors' lighting. Wetness, Wind, Vertex animation, Top-down world occlusion, Deformable mud and Parallax occlusion are no longer greyed out.
- **Show → shader features** works again. It lists each extended material, its features and the slots they fill, with a link that logs the WGSL or GLSL three built for it.
- The puddles show only the probe and the sky until SSR returns in stage 3.

**Stage 3: the post chain.**
- `post.ts` is a `RenderPipeline` on both backends. three's nodes do GTAO (denoised), SSR, TRAA, depth of field, threshold bloom, SMAA and FXAA. Fog, god rays, motion blur, grade, lens, the depth view, the NaN/inf clamp and the energy-conserving bloom are written in TSL.
- Back on both backends: every effect but volumetric light, and the wireframe, normals, depth and AO only views. Only volumetric light, its quality and Show → history length are still greyed out (stage 4).
- **SSR follows the reflectivity mask** (puddles, wet stone, the knot), now a node on each material. v0.5.0 ignored it and reflected on dry stone too.
- GTAO no longer draws dark specks around the dust and stars: normals come from a pre-pass that skips them.
- Wireframe and normals views work with SSR on (broken in v0.5.0). Normals shows the lighting's own normals (normal maps, grass blades).
- Motion blur follows the velocity buffer, so moving objects blur too. TAA keeps accumulating while the camera moves.
- Threshold bloom runs at quarter resolution so the lamps glow as before. The neon ring's halo is narrower than in v0.5.0.

**Stage 4: our own effects.**
- **Volumetric light** is back on both backends, at both qualities: full res every frame, or half res with history (the history module, now on node materials). Show → history length works again. Nothing in the panel is greyed out any more.
- **GPU time per section** (pre / main / env): click or tap the stats in the top bar.
- **Diagnostics** (Settings → Diagnostics, or `?diag`): GPU time, CPU time, draws and triangles for every render pass, named by what drew it. Also frame-time spread, pipeline compiles and the GPU adapter. A sweep turns each costly setting off in turn and measures what it saves on your machine. "Copy report" gives text to paste into an issue.
- **Faster:** every shadow map was drawn twice a frame (once more for the normals pre-pass). Now once.
- **Fix:** the water's waves moved 1.7× too fast (back to v0.5.0's speed).
- **Fix:** memory. The node renderer kept a whole shader builder for every lamp-lit material (1.5 GB of heap at Ultra, now ~160 MB), compiled a separate shader for every material under CSM (259 programs at Ultra, now 81), and leaked textures and shaders on every setting change, so the tab crashed after a few. All three are fixed.
- **Phones:** the top bar fits. The presets and settings button are on one row; the backend and a short line of stats are on the next (tap for more). The page fills the notch area with the controls inset from it. In landscape the settings open at the side.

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
