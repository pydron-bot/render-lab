# Nature plan

Water, foliage, clouds and surface detail for Render Lab: the things that make an outdoor scene read as real, and fixes to what is already there. Unlike the [RDR2 plan](RDR2.md), this one has no single source; each item names the talks and papers it draws on.

Render Lab runs on three.js's `WebGLRenderer` (WebGL 2). Everything here is planned for WebGL 2; the items that WebGPU would make much easier are marked 🧮 (see [WebGPU](#webgpu) at the end).

## Where Render Lab stands

| Area | Render Lab today | Gap |
| --- | --- | --- |
| Water | three's `Water`: planar reflection, two scrolling normal maps, flat plane, constant colour | No wave geometry, no depth colour or refraction, no shore foam, nothing floats or leaves a wake |
| Trees | ~4,000 vertex-coloured cone conifers; full / low-poly / 2-card impostor picked by hard distance (45 m, 120 m) | No leaves or bark, cards from one view, hard swaps pop, distances re-picked only after the camera moves 2 m |
| Grass | Instanced 5-triangle blades in 8 m chunks, thinned by distance, sway in the vertex shader | Hard edge at 60 m, thinning visible as density steps, flat lighting, does not react to anything |
| SSR | three's `SSRPass` with a per-surface reflectivity mask | **Banding at grazing angles** (below) |
| Clouds | The `Sky` shader's 2D noise layer | Flat; no volume, no self-shadowing, no shadows on the ground |
| Surface detail | Procedural cobbles with POM; terrain detail map tiled every 5 m | Visible tiling, POM without self-shadow, no decals, terrain one material |

### Why SSR bands

`SSRPass` (`three/examples/jsm/shaders/SSRShader.js`) marches the reflected ray **one screen pixel per step**, with no jitter, and accepts the **first** sample whose depth is behind the ray within a thickness of 3 pixel-widths. It never refines the hit. At grazing angles (looking across the wet plaza) the reflected ray is nearly parallel to the surfaces it hits, so many consecutive pixels pass the test and the hit snaps to whole-pixel steps along the ray: reflections come out as stair-stepped bands that slide as the camera moves. The coarse 3-pixel thickness also lets the ray hit its own surface near the start. The depth it reads is the composer's depth, so precision falls off with distance and makes it worse farther out.

The fix is a ray-march of our own: hierarchical or stride-plus-jitter steps, a binary-search refinement once the ray crosses the depth, view-space thickness that grows with distance, a start offset along the normal, and blue-noise jitter that TAA (or a small temporal accumulation of its own) resolves. Roughness-driven blur from a mip chain of the frame replaces the pass's fixed blur.

## Batch A: water and SSR

1. **SSR rewrite.** A `ShaderPass` of our own replacing `SSRPass`: view-space ray with a pixel stride (4–8 px) and per-pixel jitter, binary search (5–6 steps) on the hit, thickness from linear depth, edge and backface fades, hit confidence in alpha. Keep the existing per-surface reflectivity mask. A "Show: SSR hits" debug view (hit UV as colour, misses black) makes the banding fix visible. Toggle **SSR quality: three.js / refined** so the difference can be compared. Sources: McGuire & Mara, *Efficient GPU Screen-Space Ray Tracing* (JCGT 2014); Stachowiak, *Stochastic Screen-Space Reflections* (SIGGRAPH 2015).
2. **Water shader.** A new water material for the lake:
   - Geometry: a camera-centred projected grid (or a few rings of LOD tiles) displaced by a sum of 4–8 **Gerstner waves**, so the surface moves and silhouettes against the shore.
   - Colour: depth from the depth pre-pass → **Beer-Lambert absorption** (shallow is clear and green, deep is dark blue), refraction of the scene behind by the wave normal, fading to no distortion at the shore.
   - **Shore foam** where water depth is small, **Fresnel** between refraction and reflection, sun **specular** from the wave normal, a **subsurface glow** on wave crests facing the sun.
   - Reflections: planar (existing), SSR (from item 1), sky probe for misses.
   - Optional 🧮 **FFT ocean** (Tessendorf) as a "large lake" mode: spectrum → height/choppiness via ping-pong render targets. Doable in WebGL 2, much nicer with compute.
   Sources: GPU Gems ch. 1 (Gerstner), Tessendorf, *Simulating Ocean Water*; Sea of Thieves (GDC 2018 / SIGGRAPH 2018 talks); RDR2's water combines SSR and the environment map.
3. **The boat.** A small rowing boat that sails a loop through the lake (or you steer it with WASD):
   - **Buoyancy:** the same Gerstner sum evaluated on the CPU at 4 points of the hull gives height, pitch and roll.
   - **Wake and ripples:** a 256² **wave-equation height map** in a render target centred on the boat (ping-pong, damped). The boat stamps a disturbance each frame; the water shader adds the map's height and normals. Kelvin-wedge wake shape falls out of the simulation.
   - **Foam trail:** a second channel of the same map, decaying slowly, drawn as foam.
   - **Hull masking:** the water is not drawn inside the hull (a depth-only "water mask" mesh drawn first).
   Sources: Hugo Elias / Bridson-style height-field water; *Crest* ocean system (Unity) for the wake approach.
4. **Rain on water and puddles.** Ties into the existing Wetness slider: animated ripple normal maps (rings from a flipbook or analytic ripples) on the lake and in the plaza's puddles. Source: Sébastien Lagarde, *Water drop* series (2012–2013).

## Batch B: foliage and LOD transitions

1. **Better trees.** Replace cones with generated trees that read as trees up close: a branching trunk (a small L-system or space-colonisation generator), bark with a normal map, leaf/needle clusters as alpha-tested cards with **alpha-to-coverage** under MSAA and a cutout that stays dense in the mips (rescaled alpha per mip so far trees do not go bald). Two species: the existing conifers plus broadleaf trees near the lake.
2. **Foliage lighting.** Translucency (light through leaves from behind, thickness from vertex colour), normals bent toward the crown's sphere (generalise the existing "tilted up" trick), specular occlusion inside the crown, AO baked per vertex by height in the crown.
3. **Hierarchical wind.** SpeedTree / Crytek-style: the whole tree bends at the trunk, branches sway on their own phase, leaves flutter; weights in vertex colours, all in the vertex shader. Grass and trees share one wind field (a scrolling noise texture) so gusts visibly cross the field and then the forest. Source: GPU Gems 3 ch. 16 (Crytek vegetation).
4. **Octahedral impostors.** Bake each tree from ~8×8 views on a hemi-octahedron into an atlas (albedo + normal + depth). At runtime pick the three nearest views and blend them, using the depth to parallax-correct each, and light them with the baked normals so they match the sun at any hour. Replaces the two crossed cards, which only look right from the side. Source: Ryan Brucks, *Octahedral Impostors* (Epic, 2018); Fortnite's trees.
5. **Smooth LOD transitions.** The pop-in fix, with a toggle per technique so you can compare:
   - **Dithered cross-fade:** during a transition band both LODs are drawn, each discarding a complementary screen-door dither pattern; TAA turns the dither into a blend. Unity's `LODGroup` cross-fade and UE's dithered LOD transitions.
   - **Hysteresis:** switch out at a farther distance than you switch in, so standing on a boundary does not flicker.
   - **Per-frame LOD choice** on the GPU or in a cheap per-frame pass instead of only after 2 m of movement, plus screen-size (not distance) thresholds so FOV and resolution are respected.
   - **Geomorphing for grass:** blades scale down toward zero before a chunk drops them, rather than vanishing.
   - Debug: "Show LOD colours" extended to show the blend band.
6. **Grass upgrade.** More blades near the camera (up to ~500k with cheaper per-blade data), procedural curved blades with rounded normals (Ghost of Tsushima), colour from the terrain underneath at the root, translucency, a **far-grass layer** (a cheap shell or card ring to 150 m) so the field does not end at a line, and **interaction**: the boat's wake map and the camera trample a bending map (same render-target technique as the mud). Source: Eric Wohllaib, *Procedural Grass in Ghost of Tsushima* (GDC 2021).
7. 🧮 **GPU-driven foliage.** Culling and LOD choice for every instance in a shader that writes compacted instance lists (transform feedback in WebGL 2, compute in WebGPU), so the CPU never touches 4,000 trees a frame. Add **Hi-Z occlusion culling** so trees behind the hills are skipped.

## Batch C: volumetric clouds

1. **Noise.** Precompute at startup (or bake to files): a 128³ **Perlin-Worley** base volume and a 32³ **Worley** detail volume (`Data3DTexture`, WebGL 2), a 2D curl-noise texture for wisps, and a 2D **weather map** (coverage, type, precipitation) that drifts with the wind.
2. **Ray-march.** Between two spheres (cloud layer ~1.5–4 km): cheap base-shape steps until a cloud is hit, then detail steps; **Beer's law** extinction with the **powder** term, dual-lobe **Henyey-Greenstein** phase, a 6-step light march toward the sun per sample, ambient from a sky gradient. Rendered at quarter resolution with **temporal reprojection** (1 of 16 pixels re-traced per frame, the rest reprojected), as in Horizon Zero Dawn.
3. **Integration:** cloud shadows on the ground (a top-down cloud transmittance map read by the terrain and the sun's light), clouds in the IBL capture, clouds in the water's reflection, the volumetric-light pass shadowed by them, sunset colours from the existing sky model.
4. **Voxel option.** An alternative cloud source for one "hero" cumulus: a voxelised density field (an SDF of a few metaballs eroded by the same noise) in a 3D texture, to show the authored-voxel approach (Frostbite, Flight Simulator, Nubis 3 "voxel clouds").
5. **Controls:** coverage, cloud type, wind, quality (steps, resolution), and "Cloud layer" becomes **flat / volumetric**.
Sources: Schneider & Vos, *The Real-Time Volumetric Cloudscapes of Horizon Zero Dawn* (SIGGRAPH 2015) and *Nubis* (2017, 2022, 2023); Hillaire, *Physically Based Sky, Atmosphere and Cloud Rendering in Frostbite* (SIGGRAPH 2016).

## Batch D: detailed texturing on simple geometry

1. **Texture bombing / stochastic tiling.** Hex-tile the terrain detail and cobbles with random rotation and histogram-preserving blending, so no repetition shows on the hills. Source: Heitz & Neyret, *High-Performance By-Example Noise using a Histogram-Preserving Blending Operator* (2018); Mikkelsen, *Practical Real-Time Hex-Tiling* (2022).
2. **Terrain material layers.** Grass / dirt / rock / sand blended by height maps (height-blend, not linear), **triplanar** rock on steep slopes, a macro variation texture so the hills are not one colour at distance, and distance-based detail fade.
3. **POM upgrades.** Self-shadowing (march toward the light in the height field), a silhouette-correct variant on the kerb, and depth written so shadows and SSR see the displaced surface (pixel depth offset).
4. **Decals.** Projected box decals that write into the surface's material (moss on the pillars, cracks, tyre marks on the road, wet patches): albedo, normal and roughness blended with the surface. Source: Doom (2016) and Frostbite's deferred decals.
5. **Detail normal and micro-shadowing.** A second high-frequency normal map faded in close up, and AO-from-normal-map micro-shadowing (Naughty Dog, *The Technical Art of Uncharted 4*).
6. 🧮 **Runtime virtual texture for the terrain.** Bake the blended terrain layers (plus decals, mud, roads) into a page cache around the camera; the terrain then does one lookup instead of many. Source: UE5 Runtime Virtual Texturing, Far Cry 4's terrain.

## Batch E: other ideas worth exploring

- **Physically based atmosphere** (Hillaire 2020 LUTs: transmittance, multi-scattering, sky-view) with **aerial perspective** applied to everything, replacing the Preetham `Sky`. Pairs with the clouds.
- **Froxel volumetric fog**: upgrade the current per-pixel march to a 160×90×64 froxel grid with temporal reprojection, lit by the sun *and* the lamps (point lights through fog at night).
- **Auto exposure** from a luminance histogram (eye adaptation), replacing the fixed exposure slider.
- **Contact shadows**: a short screen-space ray toward the light, for small-scale shadows the shadow map misses (grass on stone, cobble edges).
- **Screen-space GI / bent normals**: one bounce of indirect light from the screen, e.g. sunlit plaza warming the pillars.
- **Area lights** (`RectAreaLight`, LTC) for a lit shop window or neon sign with correct glossy reflections.
- **Snow mode**: accumulation on upward faces, footprints in the mud map's snow variant.
- **Weather state machine**: clear → overcast → rain, driving clouds, wetness, fog, wind and lighting together.

## Not planned

- Hardware ray tracing (not in WebGL or WebGPU today).
- Tessellation-based displacement (no tessellation stage in WebGL or WebGPU).
- Nanite-style virtual geometry (needs compute and 64-bit atomics at a scale past a demo).

## WebGPU

Render Lab uses `WebGLRenderer`. three.js r186 also ships `WebGPURenderer`, which runs on WebGPU and falls back to WebGL 2. Moving would make the 🧮 items above simpler and faster (compute shaders for FFT water, cloud noise baking, GPU-driven culling with indirect draws, froxel grids), and storage buffers remove many render-target workarounds.

It is not a drop-in switch. `WebGPURenderer` does not run GLSL `ShaderMaterial`s or `onBeforeCompile` patches, and the post chain is a different system (node-based `RenderPipeline` instead of `EffectComposer`). Nearly every custom shader in Render Lab (plaza POM, mud, grass wind, impostor lighting, fog, volumetric light, god rays, motion blur, grade, the SSR mask, the CSM fix) would have to be rewritten in TSL, three's node shading language. WebGPU is also not yet available in every browser the demo targets (it falls back to WebGL 2, but then the compute-only items would be off).

Options:
- **Stay on WebGL 2** and do the 🧮 items with render-target ping-pong and transform feedback. Fine for everything in batches A–D.
- **A WebGPU track:** port the scene to `WebGPURenderer` + TSL as its own batch before the compute-heavy items, and keep a WebGL build for unsupported browsers.
- **A side-by-side toggle:** a "Renderer: WebGL / WebGPU" switch would be a technique of its own to show, but doubles every shader. Not recommended.

## Order

A (the SSR bug and the water/boat demo, the most visible) → B (foliage and pop-in) → C (clouds) → D (texturing) → E as wanted. A WebGPU port, if chosen, goes before B7 and C.
