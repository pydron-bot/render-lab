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
| Per-frame environment cubemap from the camera: thin G-buffer, static opaque objects only, low LODs, split-sum prefiltering | Local reflection probe (see batch 2) | ⏳ planned |
| Baked large-scale AO (plus a top-down world lightmap) combined with screen-space AO for small scale | Top-down world occlusion (see batch 2) | ⏳ planned |
| Bloom: no threshold, 7 mips, 13-tap downsample, 3×3 tent upsample (Call of Duty: Advanced Warfare), blended with a bloom-intensity mask | Energy-conserving bloom (see batch 2) | ⏳ planned |
| G-buffer: albedo, normals, f0/smoothness/metalness, cavity, velocity, baked AO; reversed-Z depth | G-buffer debug views | 💡 candidate |
| Screen-space velocity buffer for motion blur (and TAA) | Per-object motion vectors | 💡 candidate |
| Translucents forward-shaded after the deferred pass, back to front, thick ones drawn back faces then front faces | Transparency sorting demo | 💡 candidate |
| Mirrors: planar reflections (scene re-rendered from the mirrored view) | Planar water reflection | ✅ v0.1.0 |
| Water: SSR combined with the env map | SSR (per-surface reflectivity masks) | ✅ v0.1.0 / v0.2.1 |
| Split-sum IBL (prefiltered cubemap mips + BRDF LUT) | Sky reflections (PMREM of the sky, captured without the sun) | ✅ v0.1.0 / v0.2.2 |

## Batch 1: done (v0.3.0)

1. **Deformable mud.** `src/mud.ts`, a patch west of the plaza. Red channel = press depth, green = pushed-up ridge, both max-blended. The ground shader displaces vertices, rebuilds normals from the map's slope and pools water in deep ruts.
2. **Volumetric light.** In the fog pass (`src/post.ts`): march 60 m of air in 40 jittered steps, look each point up in a dedicated sun-view depth map (layer 0 only), Henyey-Greenstein phase, extinction dims what is behind the haze.
3. **Baked vs live lamp shadows.** Per-light `shadow.autoUpdate`; baked maps draw once.
4. **Shadow detail by distance + staggered far cascades.** Lamp shadow tiers by camera distance; CSM cascades 2–3 refresh every 4th frame on alternating frames.

## Batch 2: planned

1. **Local reflection probe.** A `CubeCamera` near the plaza renders the surroundings (static, opaque, low detail), filtered with PMREM, so reflections show the real scene instead of only sky. Options: sky only / probe baked once / probe updated one face per frame, which shows RDR2's amortisation.
2. **Top-down world occlusion.** Render the scene once from above into a height map. Ground shaders darken where something is overhead (forest floor, under the colonnade), the large-scale occlusion screen-space AO cannot see. Combine with GTAO.
3. **Energy-conserving bloom.** CoD:AW-style mip chain: 13-tap downsample, tent upsample, no threshold, small mix. A toggle compares it with threshold bloom; this replaces the day/night threshold juggling.

## Candidates (not scheduled)

- **G-buffer debug views:** albedo, roughness, metalness, AO and velocity in the Show menu.
- **Per-object motion vectors:** a moving object that blurs with motion blur on, and TAA reprojection using it.
- **Transparency done properly:** a lantern or stained-glass pane with "sorting on/off" and "two-pass thick glass" toggles.

## Not worth porting

- Copying spot shadow maps into point-light cube faces (and back): engine memory trick.
- Depth-bounds-test light culling: not exposed in WebGL.
- Tile-based deferred lighting: three.js is a forward renderer.
- Streamed baked interior probes: no interiors in this scene.
