# Nature plan

Water, foliage, clouds, surface detail and lighting for Render Lab: the things that make an outdoor scene read as real, and fixes to what is already there. Unlike the [RDR2 plan](RDR2.md), this one has no single source. Each item names the talks it draws on. Most are SIGGRAPH *Advances in Real-Time Rendering* talks summarised in [docs/papers](papers/README.md), linked like this: [Crest].

Render Lab runs on three.js's `WebGLRenderer` (WebGL 2). Everything here is planned for WebGL 2. Feasibility follows the paper summaries: items not marked are **direct** ports, *adapted* means a WebGL 2 workaround (render-target ping-pong, CPU work, transform feedback), and 🧮 means WebGPU would make the item much easier or is needed for the full version (see [WebGPU](#webgpu)).

## Where Render Lab stands

| Area | Render Lab today | Gap |
| --- | --- | --- |
| Water | three's `Water`: planar reflection, two scrolling normal maps, flat plane, constant colour | No wave geometry, no depth colour or refraction, no shore foam, nothing floats or leaves a wake |
| Trees | ~4,000 vertex-coloured cone conifers; full / low-poly / 2-card impostor picked by hard distance (45 m, 120 m) | No leaves or bark, cards from one view, hard swaps pop, distances re-picked only after the camera moves 2 m |
| Grass | Instanced 5-triangle blades in 8 m chunks, thinned by distance, sway in the vertex shader | Hard edge at 60 m, thinning visible as density steps, flat lighting, does not react to anything |
| SSR | three's `SSRPass` with a per-surface reflectivity mask | **Banding at grazing angles** (below) |
| Clouds | The `Sky` shader's 2D noise layer | Flat; no volume, no self-shadowing, no shadows on the ground |
| Surface detail | Procedural cobbles with POM; terrain detail map tiled every 5 m | Visible tiling, POM without self-shadow, no decals, terrain one material |
| Indirect light | Sky or plaza reflection probe (PMREM) for the whole world, GTAO, top-down world occlusion | One probe for everything: no bounce light, no local variation, no occlusion of the probe's specular |
| Infrastructure | Shader features patched in by chained `onBeforeCompile` string replaces; fps and frame-to-frame ms in the top bar | A missing anchor silently drops a feature; no CPU/GPU timing; no shared temporal history for jittered effects |

### Why SSR bands

`SSRPass` (`three/examples/jsm/shaders/SSRShader.js`) marches the reflected ray **one screen pixel per step**, with no jitter, and accepts the **first** sample whose depth is behind the ray within a thickness of 3 pixel-widths. It never refines the hit. At grazing angles (looking across the wet plaza) the reflected ray is nearly parallel to the surfaces it hits, so many consecutive pixels pass the test and the hit snaps to whole-pixel steps along the ray: reflections come out as stair-stepped bands that slide as the camera moves. The coarse 3-pixel thickness also lets the ray hit its own surface near the start. The depth it reads is the composer's depth, so precision falls off with distance and makes it worse farther out.

The fix (A1) is a ray-march of our own with jittered strides, a refined hit, view-space thickness and a fallback chain for misses.

## Batch 0: foundations ✅ v0.5.0

Small infrastructure that several batches rely on, each with its own debug view. Shipped in v0.5.0, with these differences from the plan:
- The blue noise is a 64×64 void-and-cluster texture with a golden-ratio offset per frame, not Heitz's scrambled Sobol tables (no data files to fetch; good enough for ray-march jitter).
- The history module stores luminance moments, but the variance-guided spatial blur is left for A1, the first effect noisy enough to need it. Its first user is the volumetric light, now at half resolution.
- The feature layer can't yet build depth materials with a material's vertex features: nothing animated casts shadows today. It lands with B3 (swaying trees).

1. **Shader feature layer.** One `onBeforeCompile` per material, features added and removed by id instead of wrapped around each other, named injection points that **throw** when an anchor is missing, the cache key built from the sorted feature ids, and one shared world-position varying written after the last vertex displacement. Vertex features (wind, displacement, alpha test) are applied to the auto-built depth and distance materials too, so swaying trees cast swaying shadows. Name the injection points after node-material slots (`positionNode`, `normalNode`, `colorNode`, `roughnessNode`, `aoNode`, `outputNode`) so each feature is one unit of porting if the WebGPU track happens. Fixes today's fragile spots: CSM toggling off drops hooks added after it, grass and plaza consume anchors others need, noise is copied three times, `uWet` is declared twice. Plus **Show: shader features** listing each material's features, key and final GLSL. [Serac]
2. **Shared GLSL library.** Noise, puddle mask, blue-noise lookup, phase functions, wind sampling, declared as requirements by features. [Serac], [RDR2 atmosphere]
3. **Temporal history module.** Reproject with depth and the previous view-projection matrix (already kept for motion blur), per-texel bilateral rejection, a sample count and luminance moments (m1, m2) in ping-pong half-float targets. Used by SSR, clouds, GTAO, volumetric light, smoke and GI. Includes a variance-guided (SVGF-style) separable bilateral blur and a **Show: history length** view. The existing TAA only accumulates while the camera is still, so this is the piece that lets jittered effects converge while moving. [CoD VRRT], [Unity DXR], [MegaLights]
4. **Blue-noise sampler.** Heitz-style scrambled Sobol data textures, cycled in step with TAA, replacing per-pixel hash jitter in fog, SSR and GTAO. [Unity DXR], [RDR2 atmosphere]
5. **CPU and GPU ms in the top bar.** Today's `ms` is frame-to-frame time. Add CPU time of `frame()` and GPU time from `EXT_disjoint_timer_query_webgl2` ("n/a" where missing, usual on mobile and Safari), per pass where possible. Every later item reports its cost here. [HypeHype]

## Batch A: water and SSR

Next after the [WebGPU port](WEBGPU.md), and written in TSL. Check three's `SSRNode` before writing A1's trace from scratch.


1. **SSR rewrite.** A `ShaderPass` of our own replacing `SSRPass`, toggle **SSR quality: three.js / refined**:
   - View-space ray with a 4–8 px stride and blue-noise jitter, binary-search and secant refinement of the hit, thickness from linear depth, start offset along the normal, ray length from roughness, edge and backface fades, hit confidence in alpha. [AC Shadows], McGuire & Mara (JCGT 2014), Stachowiak (SIGGRAPH 2015)
   - **Fail dark:** when the ray passes far behind the depth buffer, or the step budget runs out while it is still hidden, step back to the last visible sample and count it as a miss instead of a false hit or the sky. [UE5 RT], [AC Shadows]
   - **Fallback chain for misses:** continue the ray through the top-down height map from `topdown.ts` (hills and trees off screen), then the scene probe with a parallax-corrected lookup, then the sky. [UE5 RT], [AC Shadows], [Unity DXR]
   - Skip pixels with zero reflectivity (stencil or early-out), and only trace above a smoothness threshold. [UE5 RT], [Unity DXR]
   - Trace the demodulated signal (divide out three's `DFGApprox`, multiply back after), compress luminance with power 0.625, clamp fireflies to the neighbourhood, accumulate with the Batch 0 history module. [AC Shadows], [Unity DXR]
   - *Adapted:* variable ray count per pixel from history and roughness (2–4 rays on disocclusion, fewer where converged), at half resolution with a depth-aware upsample. [CoD VRRT]
   - Debug: **Show: SSR hits** (hit UV as colour, source of each pixel: screen / height map / probe / sky) and **Show: SSR steps** heat map.
2. **Water shader.** A new water material for the lake:
   - *Adapted:* **wave cascades**: 4 cascades of 256² RGBA16F displacement (16, 32, 64, 128 m), centred on the camera and snapped to texels. About 24–32 Gerstner waves from a simple wind spectrum, each in the cascade where it spans at least 8–16 texels, combined coarse to fine. Fetch-limited wind chop for a lake, not ocean swell, so no FFT. **Show: water cascades** overlay. [Crest]
   - Geometry: camera-centred LOD rings with morphed seams (simplest) or a CPU longest-edge-bisection mesh refined on the displaced surface. [Crest], [CBT]
   - Colour: depth from the depth pre-pass → **Beer-Lambert absorption** (shallow clear and green, deep dark blue), refraction of the scene behind by the wave normal, fading to none at the shore; a wavelength-normalised **scatter mask** so crests facing the sun glow. [Crest]
   - **Shore foam** where water is shallow, **Fresnel** between refraction and reflection, sun specular from the wave normal, detail normals scaled per cascade.
   - Reflections: planar (existing) with a reflection-LOD bias (fewer trees and grass in secondary views), SSR from A1, sky probe for misses; clouds via a low-res cloud march once C lands. [UE5 RT], [RDR2 atmosphere]
3. **The boat.** A small rowing boat that sails a loop through the lake, or you steer it with WASD:
   - **Buoyancy:** the wave cascades evaluated on the CPU (the same Gerstner sum) at 4 hull points give height, pitch and roll.
   - **Wake:** a 256² **wave-equation height map** in ping-pong render targets centred on the boat, stepped at its own speed per cascade scale. The boat stamps a disturbance each frame; the Kelvin-wedge shape falls out of the sim. A second channel, decaying slowly, is the foam trail. [Crest]
   - **Hull masking:** water is not drawn inside the hull (a depth-only mask mesh drawn first).
   - The boat is a wind motor too (B3), and pushes grass at the shore. [God of War wind]
4. **Rain, puddles and wet stone as a material layer.** Ripple normals (analytic rings or a flipbook) on the lake and in puddles, driven by the Wetness slider. The plaza's wetness becomes a real water layer over stone: puddle mask = coverage, wetness × height field = thickness, Beer-Lambert tint, ripples moving only the water's normal, and the SSR mask = coverage × water Fresnel. Dual normals: diffuse uses the stone normal, specular the wet-layer normal, so rain beads read on the cobbles. Darkening of porous stone stays a separate term. [Substrate], [Callisto], Lagarde, *Water drop* (2012–2013)

## Batch B: foliage and LOD transitions

1. **Better trees.** Generated trees (small L-system or space colonisation) with a bark normal map and leaf or needle cards: alpha-tested with **alpha-to-coverage** under MSAA and alpha rescaled per mip so far trees do not go bald. Two species: the existing conifers plus broadleaf trees by the lake. **Seasons:** a season value drives a foliage colour LUT and a leaves-present / leaves-fallen alpha channel, so the broadleaf trees go bare in winter without new meshes, with a cross-fade. In reflection, probe and GI captures, draw leaf cards as opaque triangles shrunk by their average alpha and coloured by their average colour; keep real alpha testing in sharp reflections such as the water. [AC Shadows]
2. **Foliage lighting.** Translucency with thickness from vertex colour, or from the sun's shadow map (`e^(−σ·d)` with d the distance behind the first caster) plus a forward-scatter lobe for back-lit leaves and grass. **Normalised** wrapped diffuse so wrapping adds no energy. Normals bent toward the crown's sphere, specular occlusion inside the crown, baked per-vertex AO by crown depth. Grass gets Marschner-like lobes: a narrow tilted white specular and a broad coloured back-lit transmission. [SSS ReSTIR], [Multiscatter BRDF], [Frostbite hair]
3. **Wind.** A `wind.ts` module, one field for everything:
   - A tileable 2D vector-noise texture scrolled along the wind, read by grass, trees, particles and later clouds, so gusts visibly cross the field and then the forest.
   - *Adapted:* a 32×16×32 wind volume at 1 m around the camera (flattened into a 2D atlas), simulated each frame: inject motors, advect, divergence, ~10–20 pressure iterations, subtract gradient, shifted by whole cells as the camera moves.
   - Motors: the camera's wake, the boat, a "gust" button, a vortex. Grass and saplings bend away from them; trampled grass recovers over seconds.
   - Hierarchical response: trunk bend, branch sway on its own phase, leaf flutter, weights in vertex colours.
   - Culling bounds grown by the maximum sway, so swaying crowns are never culled while visible. [God of War wind], [NanoMesh], GPU Gems 3 ch. 16
4. **Octahedral impostors.** Bake each tree from ~8×8 views on a hemi-octahedron into an atlas (albedo, normal, depth). At runtime blend the three nearest views, parallax-corrected by depth, lit with the baked normals so they match the sun at any hour. Fit their ambient over the upper hemisphere only. Replaces the two crossed cards. Brucks, *Octahedral Impostors* (2018); [CoD hemispherical]
5. **Smooth LOD transitions.** The pop-in fix, each with a toggle:
   - **One LOD metric everywhere:** projected area × device factor × a sigmoid of distance, replacing the fixed 45 m / 120 m / 60 m distances. The Phone preset lowers the device factor. [NanoMesh], [CBT], [UE5 RT]
   - **Per-frame CPU culling and LOD** with trees grouped into 32 m cells (cull the cell, then its trees), instead of re-picking after 2 m of movement. [Mesh shading]
   - **Hysteresis**, and a **dithered cross-fade** band where both LODs draw complementary dither patterns that TAA blends.
   - **Grass thinning with width compensation:** shuffle each chunk's blades at build time, draw a fraction by projected area, and widen survivors by `1/√(kept fraction)` so the field's coverage stays constant. Blades are clamped to at least ~1 px wide with coverage faded by `true width / drawn width`, so far grass does not shimmer. [Indiana Jones hair], [Frostbite hair]
   - **HLOD:** beyond impostor range, merge each 64 m chunk of trees into one mesh or card set. Coarser LODs for shadow casters. [UE5 RT], [NanoMesh]
   - Debug: LOD colours with the blend band, and **Show: quad utilisation** (triangles per 2×2 block) to show why tiny triangles cost up to 4×. [VRS]
6. **Grass upgrade.** More blades near the camera, curved blades with rounded normals, segment skipping for far blades (3 segments near, 1 far), root colour from the terrain, a far-grass card ring to 150 m, per-vertex hemispherical lighting from the sky SH, culling volumes (no grass under rocks, the boat, plaza edges), and trampling from the wind motors. Optional **Grass AA: post / MSAA + alpha-to-coverage**. [Indiana Jones hair], [Frostbite hair], [CoD hemispherical], Wohllaib, *Procedural Grass in Ghost of Tsushima* (GDC 2021)
7. 🧮 **GPU-driven foliage.** Culling and LOD per instance in a shader writing compacted instance lists (transform feedback in WebGL 2, compute plus indirect draws in WebGPU), Hi-Z occlusion so trees behind hills are skipped, sub-pixel culling, the same lists reused for shadow and reflection passes. Desktop and WebGPU only: on phones, CPU culling plus instancing stays the faster path. [Mesh shading], [HypeHype], [UE5 RT]
8. *Adapted:* **Hero mesh with cluster LOD.** A dense rock or cliff split at startup into 128-triangle clusters with a simplification hierarchy and locked group borders. Each frame the CPU picks clusters with the parent-error / own-error test and draws them with `WEBGL_multi_draw`; coarsest level shown first and refined over frames. **Show: clusters** colours each cluster. A small-scale answer to "Nanite: not planned". [NanoMesh], [Mesh shading]

## Batch C: volumetric clouds

Order follows Nubis³: build the volumes, march simply, add reprojection, then the lighting and speed-ups.

1. **Volumes.** Built at startup, nothing downloaded:
   - A 256×256×32 RGBA8 `Data3DTexture` cloud volume (~23 m voxels, 8.4 MB): shape, type (wispy / billowy), density scale and a **signed distance field** computed by a CPU distance transform in a Web Worker. Shapes from a few metaballs eroded by noise, or a fluid-sim-like growth.
   - A 128³ RGBA8 detail noise volume baked on the GPU with Nubis's four "Alligator" channels, tiling every ~100 m; keep the classic Perlin-Worley noise as a toggle.
   - Alternative density model as a toggle: a 2D cloud map (two layers in RG) plus a 1×128 height-profile LUT per cloud type, eroded by one 3D noise. This is the only model that lets the sky change over time.
   [Nubis³], [RDR2 atmosphere]
2. **Ray-march.** Signed-distance steps outside clouds (`max(sdf, max(1, 0.08·√d))` plus jitter), density only inside, iterative step refinement on entering a cloud, blue-noise ray start, early exit when nearly opaque. Two-lobe phase with RDR2's back-scatter clamp, shared with fog; ambient from the sun-weighted average of the clear sky. [Nubis³], [RDR2 atmosphere]
3. **Reprojection.** Quarter-resolution march (one pixel of each 2×2, chosen by checkerboard and min/max depth) with the Batch 0 history module; trace probability raised to 1 where history is missing. "Cloud layer: flat / volumetric" ships here. [RDR2 atmosphere], [CoD VRRT], [Nubis³]
4. **Light volumes.** *Adapted:* a 128×128×16 volume of density summed toward the sun and upward, refreshed a few slices per frame when the sun or wind moves. Replaces per-sample light marches and feeds Nubis's multiple-scattering and ambient terms. [Nubis³]
5. **Integration.** A 512² top-down **cloud shadow map** (transmittance or exponential shadow map) read by terrain, grass, plaza and the volumetric light; the sun dimmed under cloud; clouds in the probe and the water reflection (low-res march with heavy temporal blend); aerial perspective applied once at a transmittance-weighted depth. [RDR2 atmosphere], [Nubis³]
6. **Fly-through preset.** A camera path into a hero cloud with finer noise within 150 m, 1 m minimum step and a near-plane fade. [Nubis³]
7. **Distant deck and weather.** The 2D cloud map beyond the voxel box, and lightning as a temporary light in the march. [Nubis³], [RDR2 atmosphere]

Controls: coverage, type, wind, quality (steps, resolution, trace rate). Budget estimate: ~25 MB and 2–3.5 ms at 1080p on a mid-range GPU; a Phone preset traces 1 pixel in 16 or keeps the flat layer.

## Batch D: detailed texturing on simple geometry

1. **Breaking up tiling.** Hex-tiling with histogram-preserving blending, and the cheaper **tile hiding** (random rotation per cell) as a second option, with a toggle showing the cost difference (up to 4× the samples for hex-tiling). Heitz & Neyret (2018), Mikkelsen (2022), [CoD terrain]
2. **Terrain material layers.** An integer **index map** (one layer per texel) plus a tint map, layer textures in `DataArrayTexture`s, each pixel blending the 4 surrounding texels by height ("reveal") maps, so the cost stays at 4 samples however many layers exist. Noise UV distortion before the index lookup hides the texel grid; automatic transitions between two layers; triplanar rock on slopes; a distance-faded second sample at a larger scale ("vista UVs") with the tint map as macro colour so the hills don't turn one flat colour. [CoD terrain]
3. **POM and real displacement.** POM self-shadowing and pixel depth offset so shadows and SSR see the displaced surface. Beside it, a **displaced hero pillar or rock**: per-triangle templates drawn instanced, each edge with its own fractional level from a Phong-midpoint error, displaced in the vertex shader, edge vertices computed in a fixed order so neighbours match, displacement fading in from flat at low levels. Toggle POM / displaced, with a wireframe coloured by edge level. [Adaptive tessellation]
4. **Decals.** Projected box decals writing into the surface's material (moss on pillars, cracks, tyre marks, wet patches), with analytic UV derivatives and `textureGrad` so no mip seams at depth edges. A wet-patch decal adds the A4 water layer rather than repainting colour. The highway ring as a spline decal. [Substrate], [VRS], [CoD terrain]
5. **Detail normals and micro-shadowing.** A high-frequency normal faded in close up, AO-from-normal-map micro-shadowing, and a smooth-terminator and variable-Fresnel-exponent option for stone, cloth and foliage. Naughty Dog (Uncharted 4), [Callisto]
6. *Adapted:* **Terrain virtual texture.** Blended layers, decals and the mud map drawn into a page atlas (RGBA8, 4 px borders) around the camera; a lookup table updated by upload; pages chosen on the CPU by distance and frustum (optional feedback pass with async readback); 4–20 pages a frame; a 2048² whole-terrain fallback baked at startup; only changed pages redrawn (footprints, craters). The panel shows per-pixel cost dropping to one or two lookups. [CoD terrain]
7. **Quadtree terrain.** One shared grid drawn per node, heights from a texture in the vertex shader, per-node frustum culling, vertices morphed toward the coarser level before a swap; **Show: terrain LOD**. CPU longest-edge bisection as an alternative mode. Skirts so pillars, rocks and grass meet the ground cleanly. [CoD terrain], [CBT]

## Batch E: atmosphere, volumes and lights

1. **Physically based atmosphere** (Hillaire 2020 LUTs) with aerial perspective on everything, replacing the Preetham `Sky`. Pairs with C.
2. **Froxel volumetric fog.** A 160×90×64 grid split into shadow, material and scattering volumes (RDR2's layout), the shared two-lobe phase function, temporal reprojection, lit by the sun and the lamps. A **fog map** (start height, falloff, density over the terrain) puts mist in the lake basin at dawn, and a few box or sphere **fog volumes** add local mist. Stores L1 SH irradiance per froxel from the F grid so particles near the warm plaza tint. [RDR2 atmosphere], [idTech 8 GI]
3. **Smoke volumes.** A chimney plume or campfire as a 3D texture (procedural eroded cone, or a baked looping flipbook), marched inside the fog pass so fog and smoke combine exactly per step: up to 4 boxes, per-pixel segment masks, coarse occupancy with 3D-DDA to skip empty space, a baked occlusion grid for ambient, fewer lighting evaluations as transmittance drops, blackbody glow for the campfire with a flickering light. Kept at full resolution with per-pixel noise (half resolution ghosted under TAA in the talk). Fireflies and pollen multiplied by smoke transmittance. [Smolder]
4. **Moment shadow maps** for the sun (128–256²) and, at night, 64² octahedral maps for lamps that reach a volume: smoke self-shadowing, shafts through smoke, smoke shadows on the ground. Toggle against plain Beer shadow maps. [Smolder]
5. **Terrain shadow map** from the top-down height map marched toward the sun, for soft hill shadows beyond the cascades. A second 1k² low-resolution shadow map of every caster within ~128 m, refreshed in tiles over 16 frames. [RDR2 atmosphere], [AC Shadows]
6. **Area lights.** A `RectAreaLight` shop window and a neon tube (thin rect), with multiscattering compensation patched into three's LTC path (`1 + F0(1/E − 1)` with E from the LTC table), a spot-light fallback at the projector apex for a shadow, PCSS for the sun as a disk light, and a stochastic shadow ratio estimator as an experiment. [Multiscatter BRDF], [Unity DXR]
7. *Adapted:* **Festoon lights.** 100–300 bulbs on catenary strings round the plaza, lights in a data texture culled into a froxel grid on the CPU, with **Show: lights per cell**. Then an experiment: one stochastically chosen light per pixel with the history module denoising it. [MegaLights]
8. **Auto exposure** from a luminance histogram.
9. **Contact shadows**: a short screen-space ray toward the light for what the shadow map misses.
10. **Snow mode, weather state machine and rainbow.** Accumulation on upward faces, clear → overcast → rain driving clouds, wetness, fog, wind and lighting together, and a rainbow as a scattering term keyed to droplet density. [RDR2 atmosphere]

## Batch F: indirect lighting

Render Lab has one probe for the whole world. The talks agree on what replaces it without ray tracing: a probe grid relit over frames, with screen-space rays in front of it.

1. **SH probe grid.** *Adapted:* a coarse grid over the plaza (e.g. 8×4×8 at 4–6 m) plus a camera-following cascade with wrapping addressing for the hills and lake. Each probe a tiny cube capture (16² per face) of a **simplified scene**: opaque, low LOD, flat albedo per material, lit by the existing shadow map, no grass or particles. Projected to quadratic SH (RGBA16F). Meshes sample 8 probes. Probes store their capture (albedo, normal, depth) so most frames **relight** rather than re-render, which also gives multiple bounces and follows the time of day. [idTech 8 GI], [AC Shadows], [CoD hemispherical], [Surfel GI]
2. **Leak control.** Per probe 6×6 octahedral irradiance and 14×14 depth moments with a Chebyshev test. Alternative: a generated weighting function per probe (visibility to the centre plus two diffusion passes, using `topdown.ts` for terrain), stored as a product field; toggle trilinear vs weighted. [Surfel GI], [Neural light grid]
3. **Priority updates and adaptive history.** Recapture only the top few probes a frame (new, near geometry, sun moved), skip probes with nothing nearby, per-probe statistics choosing how much history to keep. A **Frozen GI** toggle computes once and only applies, showing the saving. [Surfel GI], [idTech 8 GI]
4. **Screen-space GI with probe fallback.** Quarter resolution, 1 cosine-weighted blue-noise ray per pixel using A1's marcher, short rays that read the grid on a miss, stored as compact SH and upsampled with depth weights, history from Batch 0. The sunlit plaza warms the pillars. [idTech 8 GI], [AC Shadows], [Surfel GI]
5. **Hemispherical occlusion.** GTAO outputs a bent normal and cone; top-down occlusion accumulates an open-sky direction; both scale **indirect light only** (SH evaluated over the visible cone), give specular occlusion from cone and lobe overlap, and add a self-bounce term (`albedo · Iz · (1 − n·nv)/2`) on pale stone. Probe AO from capture depth, then GTAO for fine detail. [CoD hemispherical], [AC Shadows]
6. **Reflection probe re-fit** by local irradiance / probe irradiance, so the plaza probe darkens correctly under the colonnade; a relightable probe that follows the sun without re-rendering. [idTech 8 GI], [AC Shadows]
7. **Debug views:** GI probes as SH-shaded spheres, GI source per pixel (screen hit / probe / sky), SH channels, probe weights.

## Batch G: materials and characters

1. **Multiscattering on the PBR chart.** A toggle and a **white furnace** view (constant-white environment, white-metal row): with compensation on, the spheres vanish into the background; off, the rough ones darken. **Show: energy loss** as a heat map. Plus a Lambert / multiscattering diffuse toggle, and a brute-force reference mode for the chart. [Multiscatter BRDF]
2. **Layered material sample.** A metal base under water, dust and moss layers, each with coverage and thickness. Side-by-side sliders show the key point: thinner coats keep their reflection, lower coverage loses it. "Collapse to one slab" toggle, **Show: material complexity**, F90 / F82-tinted metals, a hazy second specular lobe, a pearlescent view/light colour table on the knot. [Substrate]
3. **Character corner.** A plinth with a CC0 head scan or bust, eyes and a cloth swatch under a rotatable key light. The Callisto BRDF (diffuse Fresnel, retroreflection, smooth terminator, specular Fresnel falloff) against Lambert + GGX; eye specular at 2–5.5% with a tear layer. [Callisto]
4. **Subsurface scattering selector: off / wrap / pre-integrated / screen-space.** Separable Burley-profile SSS on irradiance (not albedo), a full-profile vs multi-scatter-only toggle with a single-scatter transmission term, and a thin-slab sample showing where diffusion fails. [SSS ReSTIR], [Callisto]
5. *Adapted:* **Fur ball.** A few thousand strands as vertex-expanded ribbons with Marschner R / TT / TRT, additive coverage composited with Frostbite's opacity curve, deep opacity maps or a 48³ density volume for self-shadowing, PBD follow-the-leader simulation. Shells for distance. [Frostbite hair], [Indiana Jones hair]

## Batch H: performance and geometry pipelines

What it costs, and the techniques shipping engines use to cut it, made visible.

1. **Draw-call stress demo.** 1k or 10k props drawn four ways: unique mesh and material, shared material, `BatchedMesh`, `InstancedMesh`, timed with the Batch 0 counters. Repeats HypeHype's 10,000-draw test in the browser. [HypeHype]
2. **Phone-preset bandwidth.** Fold clamp into fog and bloom mix, tone mapping and grade into one final pass (6 full-screen passes to 3), drop the separate depth pre-pass by reading the main pass's depth, clear targets before drawing, drop depth buffers from post targets. [HypeHype]
3. *Adapted:* **Reduced-rate expensive passes.** Volumetric light, god rays, GTAO and SSR at ½ checkerboard or ¼ grid rate into a packed target, rebuilt with Hable's edge-aware quadrant search using an object-ID / depth / normal edge buffer; optional content-adaptive rate per 8×8 tile. **Show: shading rate**. [VRS], [CoD VRRT]
4. *Adapted:* **Visibility buffer demo scene.** Integer triangle-ID target, vertex data in data textures, one full-screen material pass with analytic derivatives; forward vs VBuffer 1× / ½ / ¼. Separate scene, since at our triangle counts forward wins. [VRS], [CBT]
5. *Adapted:* **Order-independent transparency** (extends the RDR2 candidate "Transparency done properly"): stained glass, a lantern and smoke cards with unsorted / sorted / weighted blended OIT, a smoke-grenade test, an RGB vs monochrome toggle, and a "lite" voxel OIT extinction volume (32–64 slices via additive float blending). Longer term, glass and smoke write into E2's froxel grid. [AVBOIT]

## Not planned

- Hardware ray tracing, ReSTIR path tracing and surfel GI that gathers off-screen light (no ray tracing in WebGL or WebGPU today). F's probe grid is the substitute. [UE5 RT], [Unity DXR], [Surfel GI], [SSS ReSTIR]
- A hardware tessellation stage (none in WebGL or WebGPU). D3's instanced templates do the job for a hero mesh.
- Full Nanite-style virtual geometry and a visibility-buffer main renderer (compute, 64-bit atomics, a renderer rewrite). B8 and H4 show the ideas at demo scale.
- FFT ocean: the lake is wind chop, handled by A2's cascades. [Crest]
- Trained networks (Neural Light Grid's hypernetwork needs terabytes of training data). F2 takes its weighting idea without the network. [Neural light grid]
- A real-time smoke fluid sim (Smolder itself cut it). E3 uses procedural or baked volumes.

## WebGPU

Render Lab uses `WebGLRenderer`. three.js r186 also ships `WebGPURenderer`, which runs on WebGPU and falls back to WebGL 2. Moving would make the 🧮 items simpler and faster (compute for cloud noise and SDF baking, wind and wake sims, GPU-driven culling with indirect draws, froxel grids, cluster LOD selection, OIT atomics), and storage buffers remove many render-target workarounds. HypeHype's numbers also argue for it on the CPU side: precreated bind groups and render bundles cut draw-call cost, which H1 can measure. Hable's adaptive tessellation ships as MIT-licensed WebGPU compute code.

It is not a drop-in switch. `WebGPURenderer` does not run GLSL `ShaderMaterial`s or `onBeforeCompile` patches, and the post chain is a different system (node-based `RenderPipeline` instead of `EffectComposer`). Nearly every custom shader in Render Lab would have to be rewritten in TSL. Batch 0's feature layer, with injection points named after node slots, makes that port one feature at a time instead of all at once. WebGPU is also not in every browser the demo targets.

Options:
- **Stay on WebGL 2** and do the 🧮 items with render-target ping-pong and transform feedback. Fine for everything above.
- **A WebGPU track:** port to `WebGPURenderer` + TSL as its own batch after Batch 0, keeping a WebGL build for unsupported browsers.
- **A side-by-side toggle:** doubles every shader. Not recommended.

**Chosen (after Batch 0): the WebGPU track, now.** `WebGPURenderer`'s own WebGL 2 fallback covers browsers without WebGPU, so no separate WebGL build is kept. The port has its own plan: [WEBGPU.md](WEBGPU.md). The batches below are then written in TSL, and the *adapted* WebGL 2 workarounds above become compute passes where that is simpler.

## Order

0 (foundations) → **[WebGPU port](WEBGPU.md)** → A (SSR fix, water and the boat: the most visible) → B (foliage and pop-in) → C (clouds) → F (indirect light) → D (texturing) → E, G, H as wanted.

[AC Shadows]: papers/assassins-creed-shadows-ray-tracing.md
[Adaptive tessellation]: papers/adaptive-tessellation-subdivision-hable.md
[AVBOIT]: papers/adaptive-voxel-oit-drobot.md
[Callisto]: papers/callisto-protocol-characters-jimenez.md
[CBT]: papers/concurrent-binary-trees-large-scale.md
[CoD hemispherical]: papers/cod-hemispherical-lighting.md
[CoD terrain]: papers/cod-large-scale-terrain-etienne.md
[CoD VRRT]: papers/cod-variable-rate-ray-tracing-olejnik.md
[Crest]: papers/crest-multires-water-bowles.md
[Frostbite hair]: papers/frostbite-strand-hair-tafuri.md
[God of War wind]: papers/god-of-war-wind-feeley.md
[HypeHype]: papers/hypehype-mobile-renderer-aaltonen.md
[idTech 8 GI]: papers/idtech8-global-illumination-sousa.md
[Indiana Jones hair]: papers/strand-hair-indiana-jones-kulikov.md
[MegaLights]: papers/megalights-stochastic-lighting-narkowicz-costa.md
[Mesh shading]: papers/mesh-shading-2019.md
[Multiscatter BRDF]: papers/multiscattering-brdf-area-lights-mcauley.md
[NanoMesh]: papers/nanomesh-mobile-tencent.md
[Neural light grid]: papers/neural-light-grid.md
[Nubis³]: papers/nubis-cubed-voxel-clouds-schneider.md
[RDR2 atmosphere]: papers/rdr2-atmosphere-bauer.md
[Serac]: papers/frostbite-serac-shader-authoring-taylor.md
[Smolder]: papers/smolder-volumetrics-mueller.md
[SSS ReSTIR]: papers/realtime-sss-restir-diffusion-zhang-deon.md
[Substrate]: papers/ue-substrate-materials.md
[Surfel GI]: papers/frostbite-surfel-gi-apers.md
[UE5 RT]: papers/ue5-ray-tracing-open-worlds-netzel-costa.md
[Unity DXR]: papers/unity-dxr-benyoub.md
[VRS]: papers/visibility-buffer-vrs-hable.md
