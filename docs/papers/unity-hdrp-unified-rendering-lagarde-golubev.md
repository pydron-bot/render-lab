# The Road Toward Unified Rendering with Unity's HDRP

**Source:** Unity HDRP team, SIGGRAPH 2018 Advances in Real-Time Rendering in Games course (*Siggraph_2018_HDRP_talk_with_notes*). The notes name Sébastien as the first speaker and the volumetrics part is presented by someone else; from the 2018 course programme these are Sébastien Lagarde and Evgenii Golubev (*inferred*, the deck doesn't print names in text). Many slides are images with no notes, so parts below are from the notes only. Two halves: **HDRP architecture** (unified light loop, tile/cluster light lists, G-buffer layout, decals, materials, surface gradients, physical light units) and **froxel volumetric lighting**.

Related: [Burley SSS (Golubev)](burley-sss-screen-space-golubev.md) is HDRP's SSS from the same course; [Unity DXR (Benyoub)](unity-dxr-benyoub.md) is HDRP's later ray tracing; [Doom Eternal](doom-eternal-rendering-geffroy-gneiting-wang.md) and [RDR2 atmosphere](rdr2-atmosphere-bauer.md) are other froxel designs.

## Summary

**Unified light loop.** One loop over all light types (sun, punctual, area, IBL, sky) shared by deferred, forward-opaque and transparent materials; only the source of material data differs (G-buffer vs uniforms/textures). Materials follow a guideline: **artist-friendly data** (smoothness) → conversion → **engine-friendly data** (roughness); the G-buffer is just compressible intermediate storage. Volumetrics use the same idea with a **V-buffer** (absorption, scattering) evaluated per froxel, applied in a separate pass. HDRP can run deferred, forward, or both, and switch dynamically.

**Light lists** (built in async compute; false positives are cheaper to remove early than in the lighting shader with its register pressure):
- Screen AABB per light → **64×64 big-tile prepass** (2D AABB, then tile vs **convex hull** — an OBB with two scale factors squeezing the top vertices into a pyramid or wedge — plus a **bounding-sphere silhouette vs tile** test for points and sphere-capped spots).
- **FPTL** (fine-pruned tiled lighting) for opaques: 16×16 tiles, 3D AABB with tile min/max depth, sphere test, then **fine pruning**: drop lights that contain no opaque pixel of the tile. One list per tile → light data in scalar registers, no divergence.
- **Clustered** for transparents/volumes: 32×32 tiles × 64 clusters spaced by a **geometric series** whose ratio is chosen per tile so half the clusters (32) are used between the near plane and the tile's max opaque depth; the rest cover what lies behind (particles, volumetrics, transmission).
- Lists ordered by type to cut divergence. Entry cost ~1 ms whether 1 or 10 lights, then scales well.

**G-buffer.** Target 4 × 32-bit RTs on Xbox One (baked diffuse sampled during the G-buffer pass); optional RT4 for **light layers** (light linking) allocated per camera, e.g. only in cinematics. SSS materials pack diffusion profile + SSS mask in RT0 (duplicated where needed so lighting doesn't read RT0 early) and move specular occlusion to RT2. Forward opaques always get a depth prepass that also writes normals for SSR/SSAO.

**Decals.** **DBuffer** (UE4-style, decals into a buffer before the G-buffer) vs **clustered decals** (decals in the cluster lists, applied in the material; correct mip needs derivatives of position in decal space + atlas care). No silver bullet: DBuffer can't do normal-orientation fading for forward (normals come from the prepass); each attribute needs its own opacity (lerp only, no multiply). Cost: a measurable overhead at 0 decals vs no decal code, then scales well; decal classification helps the DBuffer path.

**Materials.** Anisotropy by a purely empirical **stretched reflection-vector hack** (with a calibration cube map) rather than anisotropic filtering. Multiple scattering for GGX: `ρ = ρ_ss + F_ms·k_ms·ρ_ss` with `k_ms = (1−E_ss)/E_ss` and `F_ms ≈ (1+20F0)/21 ≈ F0`. FGD (pre-integrated DFG) split as `(1−F0)·x + F0·y`. Iridescence (Belcour) and LTC Fresnel (Hill 2016). Area lights cost ~2× a punctual light.

**Surface gradients** (Mikkelsen 2010). Blinn's perturbed normal is `n' = n − SurfGrad(H)`; the surface gradient is linear, so any weighted combination of bump sources (tangent-space maps, object-space maps, triplanar/volume bumps, detail maps, decals) is **added as gradients and normalised once**. A tangent-space normal converts to a derivative `(−nx/nz, −ny/nz)`; a gradient can be built on the fly from UV, position and normal without vertex tangents (not MikkTSpace-exact).

**Physical units.** Inverse-square attenuation implies **candela**; directional lights in **lux**; clear-sky HDRI without sun ~20,000 lux, measurable with a lux meter.

**Volumetrics (froxels).** Global fog plus local **density volumes** (OBB + grayscale 3D texture), parametrised by artists as **single-scattering albedo + mean free path** (monochrome extinction, so attenuation never tints). **Cornette-Shanks** phase function (closer to Mie than HG). 3D textures because the low-rate lighting would alias procedural detail; mips help. Slice distribution: Kemen's log depth with a **tweak parameter blending linear↔log**. Three passes: (1) **voxelize** density volumes in async compute with a clustered prepass and **partial coverage** (overlap of the voxel diagonal most aligned with the nearest box face's normal), for AA and stability; (2) per-voxel **single scattering by Monte Carlo** — homogeneous within a voxel, analytic distance sampling for directional lights, **equiangular sampling** for point/spot, transmittance accumulated multiplicatively, then a prefix sum; (3) **temporal integration**: one sample per voxel per frame blended with an exponential history reprojected in world space (trilinear from 8 voxels). Reprojection must **normalise by voxel length** (optical depth is linear in length; radiance/length is nearly so) or brightness pumps with camera motion; anisotropic phase breaks reprojection, so **store the isotropic estimate in history and rescale** by (estimate with phase / estimate without) each frame — a ratio estimator. Jitter: a deterministic **hexagonal sphere-packed lattice** rotated 15°, ordered to keep the running mean centred, uniform in Z. Upsample with **biquadratic** filtering in XY + linear in Z (4 bilinear taps), bilateral on depth, in **perceptual** (tonemapped) space. Open problems: no anisotropic 3D filtering, frustum-shaped froxels darken corners (→ **spherical buffers** parametrised by distance), area lights, variance clipping for dynamic lights, scalarising cluster loops.

## Techniques

- Unified light loop for deferred/forward/transparent; artist → engine data conversion.
- Big-tile prepass → FPTL with fine pruning (opaque) + geometric-series clustered lists (transparent/volume); convex hull + sphere silhouette tests.
- Light layers, SSS packing in the G-buffer.
- DBuffer vs clustered decals.
- Surface-gradient bump framework.
- Monte Carlo froxel lighting: voxelized density with partial coverage, equiangular sampling, length-normalised and isotropic-history reprojection, hex sphere-packed jitter, biquadratic bilateral upsample in perceptual space.

## For Render Lab

- **D2/D4/D5 (direct).** Adopt the **surface-gradient** framework in the shared GLSL library (Batch 0 item 2): every bump source (cobble POM normal, D1 hex-tiled detail, D4 decal normals, A4 rain ripples, D5 detail normals) contributes a gradient; one `normalize(n − Σ grad)` at the end. Removes the TBN-per-layer juggling and makes decal normal blending correct. Ports one-to-one to TSL's `normalNode`.
- **E2 (froxel fog).** Several concrete upgrades:
  - **Slice distribution** with a linear↔log tweak parameter, and **Show: froxel slices**.
  - **Equiangular sampling** for the plaza lamps (point/spot) in the scattering pass; analytic distance sampling for the sun.
  - **Isotropic history + phase ratio rescale** so forward-scattering fog doesn't smear when the camera turns; **normalise by voxel length** before reprojection.
  - **Partial-coverage voxelization** of the box fog volumes (anti-aliased edges).
  - **Biquadratic bilateral upsample** (4 taps) in perceptual space.
  - Fog material as albedo + mean free path in the UI, Cornette-Shanks as a phase option next to the two-lobe HG.
  - Spherical froxels as a later experiment. All work in WebGL 2 as 2D-atlas passes; compute (🧮) makes voxelization and the scattering pass simpler.
- **E7 festoon lights.** The light list design: big-tile prepass + fine-pruned per-tile lists for opaques, geometric-series clusters (half spent before max opaque depth) for fog and transparents. *Adapted* on the CPU in WebGL; 🧮 compute in WebGPU. Sphere-silhouette and wedge/pyramid hull tests for spot lights. Add **Show: lights per tile** with FPTL vs clustered.
- **D4 decals.** Pick **clustered decals** (no extra buffers, works in forward, which Render Lab is) with analytic derivatives in decal space — matches D4's existing `textureGrad` plan; note DBuffer as the deferred alternative.
- **G1 (direct).** HDRP's multiscattering form `1 + F_ms·k_ms` is another variant to put beside McAuley's on the furnace test; cheap anisotropy stretch hack is not worth adding.
- **E8 / lights (direct).** Light intensities in physical units (candela, lux; ~20,000 lux sky) align with Ghost of Tsushima's and Far Cry 5's units — useful when the E8 histogram exposure lands.

## Not applicable

- Xbox One G-buffer budget specifics, light layers (no use-case in the demo), the anisotropy hack.
