# The Challenges of Rendering an Open World in Far Cry 5

**Source:** Stephen McAuley (Technical Lead, Ubisoft Montreal), SIGGRAPH 2018 Advances in Real-Time Rendering in Games course. Slides with speaker notes (195 pages); the slide text is in images, so it was read from rendered slides, and many slides are screenshots. (The deck was uploaded twice; both copies are identical in content.) The talk is about **challenges** rather than features, in four areas: **water**, a **physically based time-of-day cycle** (including night), **local tonemapping**, and **art production** (mask blending, material descriptors).

Related: [Multiscattering BRDFs & area lights (McAuley 2019)](multiscattering-brdf-area-lights-mcauley.md) is the same author's next talk; [Ghost of Tsushima (Patry)](ghost-of-tsushima-lighting-patry.md) solves the same night and local-tonemapping problems differently.

## Summary

**Water.** Water must sort with other transparents, refract and support underwater light, and Far Cry 5 wanted **sloped rivers** — so planar reflections (one water height, a separate forward pipeline that didn't match the main view) were dropped in favour of the world's **SSLR**. Water is rendered in a **pre-pass that writes depth and G-buffer data before deferred lighting**, so SSLR can trace it. Two depth buffers are kept: with water (SSLR) and without (shadows, SSAO, lighting); water itself skips SSAO and screen-space shadows and gets shadows, lighting, fog and atmosphere in forward. A **depth multi-res processing** pass in async compute (alongside shadows) turns the depth buffer into everything else needs: a **16-bit linear depth pyramid with min filter** packed tightly in one texture (for hierarchical SSLR tracing; ESRAM pressure), half-res depth for low-res particles, min/max depth, CoC. Water also needed care with objects entering it (car windscreens shouldn't vanish).

**Time of day.** Spectral sun and moon data (Preetham sun radiance, moon albedo, moon phases from the moon's BRDF via sun direction) fed into a Bruneton sky, evaluated twice (sun and moon). Local lights in candela/lumens/EV. Baked GI: 11 time-of-day key frames for sun/moon light, 1 for local lights, 1 for sky occlusion, blended as time changes; only the brighter of sun or moon is ever used. Problems:
1. **Every day is different** (sun and moon cycles, moon phases, sometimes no moon) which breaks key frames: "If dawn and dusk are different times each day, how would this work?" Some effects use **sun elevation** (0 lowest below horizon, 0.25 rising, 0.5 highest, 0.75 setting) instead of time. The fix: **pick one day and loop it** (sun or moon always present), blending today's and yesterday's positions so midnight matches. Artist-facing options keep seasonal progression restorable.
2. **Night looks like day** at physical values, because auto-exposure normalises both. An **exposure retarget curve** (EV in → EV out, an idea from AC Unity via Watch Dogs 2) underexposes night and overexposes day. Purkinje/mesopic vision was considered but cost performance and fought warm local lights; instead (as in film) the **moon light is tinted blue** and brightened, with a minimum ambient term for fill.
3. **Physical values give too much contrast.** Interiors next to bright exteriors are unplayable; "darken the sun" doesn't work (it darkens the sky light and bounce too). Lighting artists placed local lights too dark and outside fixtures because night contrast (no real-time GI) exaggerated them, and **clamped light radii** clip the long tail: full moonlight ≈ a 500 lm bulb at 100 m; a 5000 lm streetlight at 1 km outshines the sky light. Histograms show night needs more than the ~13 usable stops of SDR (HDR output helped visibly). VFX artists calibrated emissives at day (~16 EV), so emissive EV gets an **exposure-dependent bias** that fades linearly as exposure drops.

**Local tonemapping.** Post-process (Wronski's shadows/highlights method: log luminance, very large bilateral blur, local exposure) was fast at low resolution but **haloed** (door and window frames darkened), and the bilateral version was unaffordable. **Exposure portals** (two-sided geometry with multiplicative blending, depth-based fade, placed by artists at windows) worked but had enter/exit and sorting problems and per-portal cost. Shipped: **GI-based local tonemapping** (from AC Origins): the lighting pass already has an average of lighting in 3D — ambient + sky visibility + indirect (no direct lights, no directional component) — and turns its luminance into a per-pixel **local tonemapping scale** applied to diffuse and specular. Outside ends up slightly darker than inside: "not a huge difference, but it doesn't need to be."

**Art production.** Blending two materials (painted vs bare wood) with a **low-res unique mask** plus a **detail mask** (wood structure, so paint flakes in the cracks first) and a **sharpness** s: the detail mask is scaled to [0, s] and slid by the unique mask so that unique 0 → [−s, 0], 1 → [1, 1+s], 0.5 → [½−½s, ½+½s]:
`blend = saturate(s · detail + (1 + s) · unique − s)` (+ an animatable `MaskOffset` to bias toward one material, e.g. weathering over time). Artists had shown how badly multiply/overlay combinations behave. **Lua material descriptors** map artist-facing UI (light units, radius, cone → EmissiveEV; "matte/semi-gloss" car paint presets; which render passes a hair material uses; decal shader variant choice) onto shader parameters without code changes. Last lesson: chase the real problem behind an artist's proposed fix.

## Techniques

- Water G-buffer pre-pass before deferred lighting → SSLR on water, sloped rivers; dual depth buffers.
- Depth multi-res processing: one compute pass producing a 16-bit linear min-depth pyramid (tightly packed), half-res depth, min/max, CoC.
- Looping a single day with today/yesterday blending; sun-elevation parameterisation.
- Exposure retarget curve; blue-tinted moon; emissive EV bias by exposure.
- Local tonemapping variants: post-process bilateral (rejected: halos/cost), exposure portals (rejected: authoring/sorting), **GI-average-based** (shipped).
- Unique + detail mask blending with sharpness: `s·d + (1+s)·u − s`.
- Data-driven material descriptors (Lua) mapping UI to parameters and passes.

## For Render Lab

1. **E8 auto exposure: a retarget curve.** Render Lab's continuous time of day hits the same "night looks like day" problem. Add an **EV-in → EV-out curve** (default: underexpose night by ~1–2 EV, slightly overexpose day) after E8's histogram exposure. Pairs with Ghost's illuminance-based metering and Purkinje shift (offer both night approaches: **Night look: exposure curve + blue moon / Purkinje**). **Feasibility: direct.**
2. **New local tonemapping item: compare three methods.** Ghost's bilateral grid, Far Cry's **GI-average scale** (once F1 exists, the per-pixel indirect + sky-visibility average is free in the forward pass) and a plain post-process version, as a **Local tonemap: off / post / bilateral grid / GI-based** select, with the colonnade looking out to the bright plaza as the test view. **Feasibility: direct** (GI-based needs F1).
3. **A1 hierarchical SSR: a min-depth pyramid.** A1's ray march can use a 16-bit linear-depth **min pyramid** in one packed texture for hierarchical tracing (big steps through empty space), built once per frame and also giving half-res depth for H3 and min/max tiles for the DoF item. One "depth multi-res" pass feeding all of them. **Feasibility: direct** (fragment passes into mips of an R16F target).
4. **A2 water in SSR.** Render Lab's water is its own planar-reflection material; if A1's SSR is to reflect on the lake and work on a future sloped stream, write the water's depth/normal/roughness into the depth pre-pass targets (a "with water" depth) and keep a "without water" depth for GTAO and fog. Far Cry's reasoning (planar reflections don't match the main view, single height only) applies to the plaza puddles too. **Feasibility: direct.**
5. **D2 mask blending formula** for terrain layers, moss and wet patches: unique (painted/low-res) mask + detail (texture) mask + sharpness, `saturate(s·detail + (1+s)·unique − s)`. A good fit with TLOU2's border blend and Doom's height-modulated vertex paint. **Feasibility: direct.**
6. **Physical light units sanity panel.** Far Cry's numbers (moonlight ≈ 500 lm at 100 m; a 5000 lm streetlight at 1 km brighter than the sky) make a nice ⓘ note for E7's festoon lights and the night preset, and argue for **not clamping** light radii in the froxel/cluster culling (use a luminance cut-off instead). **Feasibility: direct.**
7. **Emissive EV bias** for the festoon bulbs, lamps and the campfire so they don't vanish at noon or glare at night. **Feasibility: direct.**
8. **Sun elevation as the time parameter** for anything keyed to dawn/dusk (fog map in E2, cloud coverage in E10's weather) rather than clock time. **Feasibility: direct.**

## Not applicable

- Baked GI key frames, ESRAM packing, async compute scheduling.
- Lua material descriptors and the art-tool side.
- HDR TV output (browser HDR canvas is experimental).
