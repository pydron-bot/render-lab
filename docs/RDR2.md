# RDR2 plan

Features for Render Lab drawn from Red Dead Redemption 2's renderer.

**Source:** [Graphics study: Red Dead Redemption 2](https://imgeself.github.io/posts/2020-06-19-graphics-study-rdr2/) (imgeself, 2020). It is a RenderDoc breakdown of one PC frame at medium settings. It covers the start of the frame in depth (mud map, environment cubemaps, G-buffer, shadows, deferred lighting, forward translucents, bloom). It leaves water, sky/clouds, volumetrics, SSAO/SSR details, TAA, DoF and tone mapping for later posts that never came.

## What RDR2 does, and where Render Lab stands

| RDR2 technique (from the article) | Render Lab | Status |
| --- | --- | --- |
| Mud map: footprints and wheel trails drawn into a 2048² `R16` displacement map, read with parallax occlusion mapping | **Deformable mud**: 1024² deformation map, rolling cart wheel, drag to draw, ruts pool rain | ✅ v0.3.0 |
| Volumetric fog and light shafts (compute, froxels) | **Volumetric light**: 40-step ray-march against a sun-view depth map | ✅ v0.3.0 |
| Most static lights use baked shadow cubemaps; live shadows only near the player | **Point-light shadows**: off / one live / all baked / all live | ✅ v0.3.0 |
| Spot shadow maps in three resolution pools by distance (512 / 1024 / 2048) | **Shadow detail by distance** (1024 / 512 / 256) | ✅ v0.3.0 |
| Sun/moon: 4-cascade CSM (1024² tiles in a 1024×4096 atlas), as in GTA V | Cascaded shadows (4 cascades) + **Stagger far cascades** | ✅ v0.1.0 / v0.3.0 |
| Per-frame environment cubemap from the camera: thin G-buffer, static opaque objects only, low LODs, split-sum prefiltering | **Reflection probe**: sky only / scene baked at the plaza / scene live from the camera, one face a frame | ✅ v0.4.0 |
| Baked large-scale AO (plus a top-down world lightmap) combined with screen-space AO for small scale | **Top-down world occlusion**, combined with GTAO | ✅ v0.4.0 |
| Bloom: no threshold, 7 mips, 13-tap downsample, 3×3 tent upsample (Call of Duty: Advanced Warfare), blended with a bloom-intensity mask | **Bloom: energy-conserving** (vs threshold) | ✅ v0.4.0 |
| G-buffer: albedo, normals, f0/smoothness/metalness, cavity, velocity, baked AO; reversed-Z depth | G-buffer debug views (`albedo`, `normals`, `roughness`, `depth`, `AO`, `velocity`) | ✅ v1.0.0 |
| Screen-space velocity buffer for motion blur (and TAA) | Per-object motion vectors (`Kinetic Brass Orrery`, sailboat, `Show → velocity`) | ✅ v1.0.0 |
| Translucents forward-shaded after the deferred pass, back to front, thick ones drawn back faces then front faces | Transparency sorting & OIT stained-glass gallery (`weighted blended OIT` / `alpha sorted` / `unsorted`) | ✅ v0.18.0 |
| Mirrors: planar reflections (scene re-rendered from the mirrored view) | Planar water reflection | ✅ v0.1.0 |
| Water: SSR combined with the env map | SSR (per-surface reflectivity masks) | ✅ v0.1.0 / v0.2.1 |
| Split-sum IBL (prefiltered cubemap mips + BRDF LUT) | Sky reflections (PMREM of the sky, captured without the sun) | ✅ v0.1.0 / v0.2.2 |

## Batch 1: done (v0.3.0)

1. **Deformable mud.** `src/mud.ts`, a patch west of the plaza. Red channel = press depth, green = pushed-up ridge, both max-blended. The ground shader displaces vertices, rebuilds normals from the map's slope and pools water in deep ruts.
2. **Volumetric light.** In the fog pass (`src/post.ts`): march 60 m of air in 40 jittered steps, look each point up in a dedicated sun-view depth map (layer 0 only), Henyey-Greenstein phase, extinction dims what is behind the haze.
3. **Baked vs live lamp shadows.** Per-light `shadow.autoUpdate`; baked maps draw once.
4. **Shadow detail by distance + staggered far cascades.** Lamp shadow tiers by camera distance; CSM cascades 2–3 refresh every 4th frame on alternating frames.

## Batch 2: done (v0.4.0)

1. **Reflection probe.** `src/probe.ts`. A 128 px cube map of the scene (no grass, particles, sprites or mirror water) prefiltered with PMREM and used as the scene's environment. "Baked" draws it at the plaza centre after the frame (so it sees that frame's shadow maps) and again when the sun moves; "live" follows the camera and draws one face a frame, prefiltering every 6th. Faces are drawn in full float and clamp-copied to half float before the prefilter: the sun's highlight in a mirror-like puddle overflows half float, and the prefilter spreads the infinity into white glare and black NaN holes.
2. **Top-down world occlusion.** `src/topdown.ts`. The scene is drawn once from straight above (520 m square, 2048², every tree as a solid low-poly model on a bake-only layer) and the depth is converted to a filterable half-float height map. Terrain, plaza and grass shaders take 5 "cover" taps (something overhead) and 8 directions × 3 distances of "horizon" taps, and dim their indirect light (ambient and reflections) by the result. Show → world occlusion paints it.
3. **Energy-conserving bloom.** `src/bloom.ts`. Seven half-size levels: 13-tap downsample (Karis-weighted on the first level against fireflies), 3×3 tent upsample added onto each bigger level, the sum mixed into the frame at 6%. Needs real HDR: the HDR clamp before bloom rises from 3 to 60 in this mode, and lamp heads and the neon are brighter (bulbs are far brighter than lit walls). Bloom is now off / threshold / energy-conserving.

## Candidates (not scheduled)

- **G-buffer debug views:** albedo, roughness, metalness, AO and velocity in the Show menu.
- **Per-object motion vectors:** a moving object that blurs with motion blur on, and TAA reprojection using it.
- **Transparency done properly:** a lantern or stained-glass pane with "sorting on/off" and "two-pass thick glass" toggles. Extended with weighted blended and voxel OIT modes in [NATURE.md](NATURE.md) H5 ([AVBOIT](papers/adaptive-voxel-oit-drobot.md)).

## Not worth porting

- Copying spot shadow maps into point-light cube faces (and back): engine memory trick.
- Depth-bounds-test light culling: not exposed in WebGL.
- Tile-based deferred lighting: three.js is a forward renderer.
- Streamed baked interior probes: no interiors in this scene.
