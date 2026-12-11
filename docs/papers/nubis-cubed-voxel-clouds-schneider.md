# Nubis³: Methods (and Madness) to Model and Render Immersive Real-Time Voxel-Based Clouds

**Source:** Andrew Schneider (Atmospherics Lead, Guerrilla), *Advances in Real-Time Rendering in Games* course, SIGGRAPH 2023 (208 slides, public PDF; no speaker notes, so most of the talk is images, code snippets and short bullet slides). The deck links its sample data, the "Nubis Voxel Clouds Pack": http://bit.ly/NubisVoxelCloudPack. It covers how *Horizon Forbidden West: Burning Shores* moved from 2.5D procedural clouds (Nubis 2015–2022) to authored **voxel clouds** the player can fly through: modelling, voxel storage, noise up-res, lighting from voxel light volumes, and an SDF-accelerated ray-march.

## Summary

Earlier Nubis (2015–2022) built clouds procedurally from 2D maps ("Nubis Data Fields", NDFs) and a height profile, eroded by tiling 3D noise. For *Burning Shores* the clouds had to be flown through and modelled freely, so Guerrilla switched to **voxel clouds**. Artists grow clouds with fluid simulations in Houdini, cut and composite them into "Frankencloudscapes", and store the result in a coarse voxel grid: **512×512×64 voxels at 8 m over a 4×4 km, 500 m-tall map**. Each voxel holds three low-frequency fields (BC6, 16.8 MB): **dimensional profile** (a smooth density-like field, the shape), **detail type** (wispy ↔ billowy), and **density scale**. At render time, a **128³ four-channel noise** volume ("Curly-Alligator" and "Alligator" noise at two frequencies) up-rezzes the 8 m profile to about 0.5 m of apparent detail.

Two things make it fast. First, voxel light volumes: summed density toward the sun and upward for ambient, stored in **256×256×32** volumes and recomputed over **8 frames** for **0.1–0.2 ms** amortised. They replace most of the per-sample light march and cut render time about **40%**. Second, a **signed distance field** of the cloudscape (512×512×64, BC1, 8.4 MB) lets the ray skip empty air: `step = max(sdf, adaptive) + jitter`, and density is evaluated only where `sdf < 0`. Together these took cloud cost from **10–12 ms to 2.2–4 ms** in the three scenes shown. The final renderer splits into two passes, **<200 m at 480×270** and **>200 m at 960×540**, which saves about **50%**. Measured cost: **4 ms in the 30 Hz mode** and **2.1 ms in the 40/60 Hz modes**. The memory cost is **25.2 MB per cloudscape**, against 0.54 MB for the old 2.5D method.

## Techniques

### Where Nubis came from (slides 3–51)

- History slides: a film-style cloud solver ("Aero", Houdini 2014: buoyancy → advect density → advect velocity → non-divergence → sourcing per frame), then RGB billboards and a voxel skybox (2014), then "2.5D clouds", established in 2015 and presented in 2015, 2016 (GPU Pro 7), 2017 and 2022.
- **The 2022 ray-march** (slides 12–13): for each pixel, march; for each step, sample density, sample light energy (a secondary march toward the sun per sample), integrate, choose the next step size.
- **Two 2.5D modelling methods** (slides 14–21):
  - *Vertical Profile Method* (tropospheric clouds). NDFs hold min height, max height, coverage, bottom type and top type. A 2D profile texture indexed by height × type gives the shape: `dimensional_profile = vertical_profile * cloud_coverage`.
  - *Envelope Method* (orographic clouds, under a dome between min/max height). NDFs hold min height, max height, type and density: `dimensional_profile = bottom_gradient * top_gradient * edge_gradient`.
  - The NDFs are 2D maps over **16×16 km**.
- **2022 noise** (slide 22): **128×128×128, 4 channels, 2 bytes/texel, 4.194 MB**. Channels: low-frequency "Perlin-Worley", low, medium and high-frequency Worley. These are composited into a "wispy" and a "billowy" noise, blended by type (`lerp(wispy, billowy, type)`).
- **Density by erosion**: `cloud_density = saturate(noise - (1.0 - dimensional_profile))`. The noise eats the profile from the outside in, so the profile's edges, where it is near 0, are where noise shows.
- **Animation**: `noise_sample_pos = sample_pos - wind_direction * scroll_offset`. The noise scrolls; the shapes themselves do not evolve.
- **2022 lighting** (slides 28–38): `Light = Direct + Ambient + Secondary`.
  - `Direct = Transmittance * HG(primary) + MultipleScattering * HG(secondary)`, with Beer–Lambert transmittance and two Henyey-Greenstein lobes.
  - Ambient approximation: `ambient = pow(1 - dimensional_profile, 0.5)`. The outer parts of a cloud get more sky light than the core, with no extra march.
- **2022 step size** (slide 40): `step = 3.0 + 60.0 * distance_from_camera / 16384.0` (3 m near, about 63 m at 16 km).
- **Empty-space skipping in 2022** (slides 43–47): "Cone Step Mapping + Distance Step Mapping" over the envelope. Shown taking a valley-fog scene from **4.2 ms to 1.3 ms**.
- **2022 resolution split** (slide 50, repeated in 2023): near (<200 m) at 480×270, far at 960×540. The illustrations are checkerboard-patterned, which suggests temporal reconstruction. The 2023 deck does not describe it; the HZD 2015 talk did (1 of 16 pixels per frame, reprojected). *Inference.*
- **Verdict table** (slide 51):
  - Vertical profile: evolution yes, time of day yes, lightning yes, high frame rate yes; not flight-capable; no free-form modelling.
  - Envelope: pseudo-motion only, no lightning, flight-capable, no free-form modelling.
  - So neither fit the DLC's flight gameplay with authored cloud set pieces.

### The decision: voxels, all or nothing (slides 52–65)

A 2022 multi-voxel prototype rendered several authored voxel clouds. For the *Burning Shores* trailer the team committed to voxels for the whole DLC ("The Plan: All or Nothing"). The new march (slide 65) is the same loop, but each sample now gathers density, direct light (still with "a second ray-march"), ambient light and secondary light.

### Modelling: from simulation to a voxel grid (slides 66–79)

- **Pipeline** (slide 67): Voxel Cloud Modeler → Voxel Cloud Storage → Density Sampler. The density sampler runs five steps: (1) sample voxel cloud data, (2) build the dimensional profile, (3) build the noise composite, (4) up-rez the dimensional profile with the noise, (5) post-process.
- **Modelling methods considered** (slide 68): metaballs, voxelised meshes, particles, fluid simulation. Production used fluid simulation.
- **Atlas tools in Houdini** (slide 70):
  - voxel compositing tools;
  - cloud simulation;
  - sourcing from voxels, point clouds, meshes and the old 2.5D authoring data;
  - editing by cutouts, erosion and squashing.
- **Workflow** (slide 79): "Grow clouds using fluid simulations. Edit and composite them into 'Frankencloudscapes.' Store them in a voxel grid to be sampled at render time."
- **Sizing the grid** (slides 73–78). The DLC map is **4×4 km, 500 m high**. At 1 m voxels that is 4096×4096×512; the memory table:

| Resolution | Uncompressed (2 B/texel) | BC4 (0.5 B/texel) |
| --- | --- | --- |
| 4096×4096×512 | 17.178 GB | 4.294 GB |
| 2048×2048×256 | 2.146 GB | 536.870 MB |
| 1024×1024×128 | 268.434 MB | 67.108 MB |
| **512×512×64** | 33.554 MB | **8.388 MB** (chosen) |

  "Sparse?" is a column header with question marks: sparse storage was considered but not used.
- **Explicit density vs. dimensional profile** (slides 82–86). Storing explicit density at 8 m looks blobby. Instead the grid stores a smooth **dimensional profile**, a blurred, solid version of the cloud whose cross-section is white inside and ramps at the edge, and noise supplies the detail.
- **The modelling NVDFs** ("Nubis Voxel Data Fields"): **512×512×64, BC6 (1 B/texel), 16.777 MB**, three channels:
  - dimensional profile;
  - detail type;
  - density scale.
- **Early-out per sample**: `if (dimensional_profile > 0) density = GetUprezzedVoxelCloudDensity(); else density = 0;`. The expensive noise work only runs inside the profile.

### Noise: Curly-Alligator and Alligator (slides 87–119)

- **Observation from photographs** (slides 87–92): where density decreases you get curly, layered wisps; where it increases you get layered billows.
- **Noise change**: Nubis used Perlin-Worley for wisps and Worley for billows. Nubis³ uses **"Curly-Alligator"** (wisps) and **Alligator** (billows). Alligator noise is a cellular noise; the slide points at SideFX's HDK example code (https://www.sidefx.com/docs/hdk/alligator_2alligator_8_c-example.html). "Curly" presumably means the alligator noise is domain-warped by curl noise (*inference from the name and images*).
- **Voxel cloud noise** (slide 94): **4 channels, 128×128×128, uncompressed, 2 bytes/texel, 4.194 MB** (so roughly 4 bits per channel; the format is not named). Channels:

| Channel | Content |
| --- | --- |
| R | low-frequency Curly-Alligator |
| G | high-frequency Curly-Alligator |
| B | low-frequency Alligator |
| A | high-frequency Alligator |

  The pack ships the noise as TGA + VDB plus a generator.
- **Wind** (slide 95): `pos -= float3(windOffset.xy, 0) * voxel_cloud_animation_speed`. Horizontal only; the noise moves and the voxel shapes stay put ("pseudo-motion").
- **Mip selection by distance** (slide 96):
  ```hlsl
  float mip = log2(1.0 + abs(rayDistance * cVoxelFineDetailMipMapDistanceScale));
  float4 noise = Noise3D.SampleLOD(s, samplePos * 0.01, mip);   // the noise tiles every 100 m
  ```
- **Wispy noise** (slide 99): `wispy = lerp(noise.r, noise.g, dimensional_profile)`. Low-frequency wisps at the thin edges, high-frequency toward the inside.
- **Billowy noise** (slide 104): `billowy = lerp(noise.b * 0.3, noise.a * 0.3, pow(dimensional_profile, 0.25))`.
- **Composite** (slide 108): `noise_composite = lerp(wispy, billowy, detail_type)`. Detail type is authored per voxel.
- **"High-high-frequency" near the camera** (slides 113–114). The two high-frequency channels are folded twice to make a finer, ridged signal:
  ```hlsl
  float hhf_wisps   = 1.0 - pow(abs(abs(noise.g * 2.0 - 1.0) * 2.0 - 1.0), 4.0);
  float hhf_billows =       pow(abs(abs(noise.a * 2.0 - 1.0) * 2.0 - 1.0), 2.0);
  ```
  These are blended in over the first **150 m** from the camera, from "high-high-freq noise composite" up close to the normal composite at 150 m. This is the near-camera detail for flying through clouds.
- **Up-rez** (slide 118):
  ```hlsl
  float d = ValueErosion(dimensional_profile, noise_composite);
  d *= density_scale;
  // sharpen, and lower density close to camera to add detail and reduce undersampling noise
  d = pow(d, lerp(0.3, 0.6, max(EPSILON, pow(saturate(density_scale), 4.0))));
  ```
  The body of `ValueErosion` is not shown. It is presumably the 2022 form `saturate(noise - (1 - profile))` or a remap of the profile by the noise (*inference*).
- **Results** (slide 119):
  - "seamless high detail over distance";
  - up-rez "avoids a memory bottleneck";
  - **0.5 m precision** from 8 m voxels;
  - density sampler cost **10 ms @ 960×540** before the march optimisations below; dense-grid sampling (explicit high-res density) **30+ ms**.

### Lighting with voxel light volumes (slides 120–151)

- **Model**: `Light = Direct + Ambient + Secondary` (multiple scattering), with Beer–Lambert transmittance and dual HG lobes as in 2022. HG `g` values are not given in this deck.
- **Direct light**: a secondary march toward the sun per sample (slides 65, 133). With voxels, the slide 135 diagram shows the light ray marched a few steps near the sample, then a lookup into a coarse volume (a green sample) for the rest of the path. *Reading of the diagram.*
- **Sun light volume** (slide 124): **256×256×32 voxels** over the cloudscape. Each voxel stores the density summed along a march toward the sun, so long-distance self-shadowing (one cloud shadowing another far away) is a single fetch.
- **Multiple-scattering term** (slide 136). It uses that summed density with a reduced extinction:
  ```hlsl
  ms_volume  = dimensional_profile;
  cloud_distance = GetVoxelCloudDistance(pos);        // the SDF, negative inside
  ms_volume *= exp(-sunSummedDensity *
      Remap(sun_dot, 0.0, 0.9, 0.25, ValueRemap(cloud_distance, -128.0, 0.0, 0.05, 0.25)));
  ```
  The extinction coefficient for secondary light is 0.25 when looking away from the sun. Looking toward the sun (cos up to 0.9) it falls to 0.05 deep inside a cloud (128 m below the surface) or stays 0.25 at the surface. So light "leaks" through thick cloud more in the forward direction: a cheap multiple-scattering / forward-scatter look.
- **Ambient** (slides 141–144):
  ```hlsl
  ambient = pow(1.0 - dimensional_profile, 0.5) * exp(-summed_ambient_density);
  ```
  `summed_ambient_density` is density summed **upward** (toward the sky) in a second 256×256×32 volume. Clouds under clouds go dark (the overcast-underside look of slide 140), which the profile-only 2022 term could not do.
- **Lightning glow** (slide 147), a point light inside the cloud:
  ```hlsl
  potential_energy   = pow(1.0 - d1 / radius, 12.0);       // d1 = distance to light
  pseudo_attenuation = 1.0 - saturate(density * 5.0);
  glow = potential_energy * pseudo_attenuation;
  ```
- **Results** (slide 151):
  - summed density is calculated and stored for some samples; amortised cost **0.1–0.2 ms every 8 frames**;
  - render time cut by **40%**;
  - better long-distance shadows and improved ambient;
  - "many other approximations were simplified".

  The Beer–powder term from 2015/2017 is not mentioned in this deck.

### SDF ray-marching (slides 152–169)

- **Problem** (slide 153): with free-form voxel clouds, a ray does not know where clouds are. The 2022 cone/distance step mapping relied on the 2.5D envelope.
- **Solution: sphere tracing** (Hart 1995) on an SDF of the cloudscape. Built from the top-down "Frankencloudscape" as a **512×512×64** field with range **−256 m to 4096 m**, so it matches the NVDF grid.
- **Compression** (slides 158–160):
  - uncompressed at 2 B/texel (16.8 MB);
  - stored as **BC1 (0.5 B/texel, 8.4 MB)**, packing the distance across RGB so one fetch decodes it as `dot(rgb, float3(1.0, 0.03529415, 0.00069204))`;
  - on the BCn format choice, too low precision means "extra steps"; too high (sic) means "rendering artifacts".
- **Memory per cloudscape** (slide 161):

| Method | Memory |
| --- | --- |
| Vertical Profile | 0.541 MB |
| Envelope | 9.437 MB |
| Voxel | 25.166 MB (= 16.777 NVDF + 8.388 SDF) |

- **Step rule** (slide 163):
  ```hlsl
  sdf = GetVoxelCloudDistance(pos);
  adaptive_step = max(1.0, max(sqrt(distance_from_camera), EPSILON) * 0.08);
  jitter = distance_from_camera < 250.0 ? animated_hash : static_hash;
  step = max(sdf, adaptive_step) + jitter;
  ```
  - Outside clouds the SDF gives big safe jumps ("SDF sample placement").
  - Inside, the adaptive step takes over: 1 m minimum, 0.08·√d (≈ 1.3 m at 250 m, 2.5 m at 1 km, 8 m at 10 km).
  - Jitter is animated within 250 m (temporal resolve hides it) and static beyond it (no shimmer in the distance).
- **Sample only inside** (slide 164): `if (sdf < 0) { data = GetVoxelCloudSampleData(); Integrate(data, pixel); }`.
- **Costs** (slides 166–168), three *Burning Shores* scenes, ms, with the frame's geometry cost for scale:

| | Scene 1 | Scene 2 | Scene 3 |
| --- | --- | --- | --- |
| Base | 10 | 12 | 10 |
| + voxel-based lighting | 6.1 | 8.2 | 8.0 |
| + adaptive & SDF march | **2.2** | **4.0** | **4.0** |
| Geometry (for comparison) | 7 | 5 | 4 |

  Summary (slide 169): "uses compressed SDF to avoid memory bottlenecks; hybrid SDF, adaptive and jittered samples; 2.2 to 4 ms; performance scales".
- **Early exit on opacity** is not stated in this deck. Like transmittance thresholds in earlier Nubis talks, it is presumably still there (*inference*).

### Rendering resolution and budget (slides 170–174)

| Mode | Cloud cost |
| --- | --- |
| 30 Hz, clouds at 960×540 | 4 ms |
| 40 Hz and 60 Hz, 960×540 far + 480×270 near | 2.1 ms |

- The split is **<200 m at 480×270, >200 m at 960×540**. It "saves around 50%".
- Near clouds fill the screen and are soft, so they tolerate lower resolution.
- The platform is not named on the slides. *Burning Shores* shipped on PS5 only, so these are PS5 numbers (*context, not from the deck*).
- Output resolution and the upsampling/temporal filter are not described.

### Production and the Stormbird (slides 175–203)

- Artists start from a "chickenscratch" layout, even a phone sketch over a photo, then build it in Houdini.
- Conclusions (slide 185):
  - "Frankenclouding works";
  - a paradigm shift in workflow;
  - usable for cinematics;
  - memory benefits from re-use;
  - bespoke cloudscapes for boss fights are easy.
- The Stormbird boss fight uses one authored cloud with an exterior with lightning and an interior ("not just a cave") that dissipates after the fight, built on existing lightning tech and the *Forbidden West* superstorm local-weather system.

Final verdict table (slides 187, 204):

| Method | Evolution | Time of day | Lightning | Terrain-cast shadows | Flight | Free-form modelling |
| --- | --- | --- | --- | --- | --- | --- |
| Vertical profile | Yes | Yes | Yes | No | No | No |
| Envelope | Pseudo-motion only | Yes | No | Yes | Yes | No |
| Voxel | Pseudo-motion only | Yes | Yes | **Yes** | **Yes** | **Yes** |

All three handle high frame rates. The voxel method adds "support quests: yes" and "potential for growth: very yes". How terrain-cast shadows are produced is not described; presumably from the sun light volume (*inference*).

### Pitfalls the talk names or shows

- Explicit density in a coarse grid looks blobby. Store a smooth profile and let noise erode it.
- Full-resolution grids are out of reach (17 GB at 1 m). Detail must come from tiling noise.
- A dense grid sampled everywhere cost 30+ ms. Sample the profile first and do noise only where `profile > 0`.
- Free-form clouds break analytic empty-space skipping. An SDF is needed.
- SDF compression precision is a trade-off: too coarse costs extra steps, too lossy causes artefacts.
- Animated jitter far away shimmers. Use static jitter past 250 m.
- Voxel clouds only "pseudo-move" (noise scroll): no growth or evolution without re-simulating.

## For Render Lab

Render Lab context:

- The world is ~1.4 km of terrain, the camera's far plane is 6 km, and the camera is an OrbitControls camera.
- `Sky` paints 2D noise clouds.
- `post.ts` has a 40-step volumetric-light march in `fogShader`.
- `TAARenderPass` only accumulates while the camera is still, so it cannot hide per-frame cloud noise in motion. The clouds need their own reprojection.
- The motion-blur pass already tracks `uPrevViewProj`.

All numbers below are proposals sized for WebGL 2 on a mid-range laptop GPU. Costs are estimates, to be measured.

### 1. Cloud domain and voxel "NVDF" volume. **Adapted**

- **What:** one authored "Frankencloudscape" over the scene.
- **Domain:** a 6×6 km × 600 m box with its base at ~400–600 m, which puts clouds within reach of the mountains and of a "fly up" camera.
- **Grid:** a `Data3DTexture` of **256×256×32 RGBA8** (≈23 m × 23 m × 19 m voxels, **8.4 MB**). For finer voxels, use 4×4 km (16 m) or 384×384×48 (28 MB).
- **Channels, one fetch for all:**

| Channel | Content |
| --- | --- |
| R | dimensional profile |
| G | detail type |
| B | density scale |
| A | **signed distance** |

  The talk's own split (BC6 plus BC1) exists because consoles have block compression for 3D textures. WebGL 2 has no portable BC/ASTC for 3D textures, so use uncompressed RGBA8, linear filtering, no mips.
- **Feasibility:** direct `Data3DTexture`. Adapted in format and resolution: about 2× coarser voxels than Guerrilla's 8 m, which the noise up-res must cover.

### 2. Authoring the cloudscape at startup. **Adapted**

We have no Houdini fluid sims. Build the profile procedurally in a GPU bake pass, rendering each layer of a `WebGL3DRenderTarget` with `renderer.setRenderTarget(rt, layer)`:

- **Shapes:** clusters of metaballs, the talk's first listed modelling method. Cumulus clusters are stacked spheres with flattened bases.
- **Profile:** a smooth falloff blurred across ~2 voxels.
- **Cutouts and squash:** height-dependent ("squashing", "cutouts" as in the Atlas tools).
- **Detail type:** from height and from a 2D type map (billowy tops, wispy bases and edges).
- **Hero cloud:** add one for the "fly-through" demo.

Optional: load the **Nubis Voxel Clouds Pack** NVDFs (Parkouring/Stormbird clouds, TGA slices) as a "Guerrilla cloud" preset. Check the pack's licence before shipping it in the deploy; the deck does not state one.

### 3. SDF volume. **Adapted**

- Compute the signed distance from the profile threshold (`profile > 0` = inside) **once at startup on the CPU**: a separable 3D Euclidean distance transform (Felzenszwalb–Huttenlocher), run once for the outside and once for the inside.
- It runs on 2 M voxels: ~100–300 ms in JS, or a worker so startup is not blocked. Alternatively, jump-flooding in 3D on the GPU (log₂256 = 8 passes × 32 layers).
- **Store** in the A channel as 8-bit with an offset range, e.g. −64 m … +960 m: 4 m per step, 0 at code 16.
- **Conservative quantisation:** round *down* outside, so a step never overshoots. This is the "too low precision = extra steps" side of the talk's trade-off, which is the safe side.
- Store the SDF at *the same* resolution as the profile so one texel fetch serves both. A 2× lower SDF (128×128×16) would save little.
- **Feasibility:** direct.

### 4. Noise volume. **Direct**

- **Format:** a **128³ RGBA8 `Data3DTexture` (8.4 MB) with mipmaps** (WebGL 2 supports trilinear mips on 3D textures; `generateMipmaps` works).
- **Channels:** Guerrilla's layout.

| Channel | Content |
| --- | --- |
| R | low-frequency curl-warped Alligator ("Curly-Alligator") |
| G | high-frequency Curly-Alligator |
| B | low-frequency Alligator |
| A | high-frequency Alligator |

- Port the HDK alligator example to GLSL and **bake it on the GPU at startup** into a `WebGL3DRenderTarget`, 128 layer draws of a few ms total; copy to mips.
- **Tiling:** make the noise tileable (periodic cell lookup), sampled at `pos * 0.01` (100 m tile) as in the talk. Distance mip: `log2(1 + d * k)`.
- Keep a "Nubis 2017 noise" toggle (Perlin-Worley + Worley) for comparison. It is the same texture slot, different bake.
- **Feasibility:** direct.

### 5. Density sampler. **Direct**

Port slides 96–118 nearly verbatim:

- the profile fetch with early-out `if (profile <= 0) return 0`;
- wispy and billowy lerps;
- the detail-type blend;
- the "high-high-frequency" fold within 150 m;
- value erosion, density scale, and the `pow(d, lerp(0.3, 0.6, …))` sharpen.

The wind offset scrolls the noise only (pseudo-motion). Add a slow sub-voxel advection of the profile texture coordinates for drift. This is pure fragment-shader work.

### 6. Light volumes baked over frames. **Adapted**

- **Volume:** a **128×128×16 RG8** (or RGBA8) `WebGL3DRenderTarget` over the cloud domain (~47 m voxels; Guerrilla used 256×256×32 over 4 km).
  - R = density summed toward the sun (march the profile, ~16–24 steps to the domain edge).
  - G = density summed upward for ambient.
  - Store scaled optical depth, or store `exp(-k·sum)` directly to stay within 8 bits.
- **Schedule:** re-bake **2 layers per frame**, a full refresh every 8 frames (the talk's cadence). Re-bake only when the sun has moved more than ~0.5° or the wind offset has moved more than half a voxel. Otherwise the bake is free.
- **Per sample in the main march:** one fetch replaces the 6-step light march planned in batch C2. Add 2–3 short noise-aware light steps near the sample for crisp edges (the slide 135 diagram).
- **Multiple scattering** from the slide-136 formula: reduced extinction 0.25 → 0.05 by sun angle and SDF depth.
- **Ambient:** `pow(1 - profile, 0.5) * exp(-ambientSum)`, times a sky colour from the `Sky` uniforms (zenith and horizon).
- Keep the dual-lobe HG; pick g ≈ 0.8 / −0.3, which this deck does not give. Add the Beer–powder term from 2015/2017 as a toggle.
- **Feasibility:** adapted. Rendering into 3D texture layers is supported by three's `WebGL3DRenderTarget`. RGBA8 render targets are universal; half-float needs `EXT_color_buffer_half_float`/`_float` (widely available, but keep an 8-bit path).

### 7. SDF + adaptive ray-march. **Direct**

- **Domain:** intersect the ray with the cloud box. Stop at the scene depth (so mountains occlude clouds and the camera can be inside them).
- **Step:** `step = max(sdf, max(1.0, sqrt(t) * 0.08 * kStepScale)) + jitter`.
  - Animated blue-noise or interleaved-gradient jitter within 250 m, static beyond.
  - Integrate only where `sdf < 0`.
  - `kStepScale` ≈ 3–4 to suit 23 m voxels and a web budget.
- **Limits:** a step cap of ~64–96 (quality setting), and exit when transmittance < 0.01. The early exit is our addition; the deck does not show one.
- **Output:** premultiplied scattered light in RGB, transmittance in A, plus a transmittance-weighted cloud depth for reprojection. Use two MRT attachments (WebGL 2 `drawBuffers`; three's `WebGLRenderTarget({ count: 2 })` in r186).
- This turns the talk's 3–4× speed-up into the difference between "playable" and "slideshow" in a browser.
- **Feasibility:** direct.

### 8. Low-resolution march with temporal reprojection. **Adapted**

- **Resolution:** march at **quarter resolution** (w/2 × h/2, about 960×540 at 1080p, the talk's far-pass size). Each frame traces **1 of 4 pixels** in a 2×2 Bayer order, so the effective trace is 480×270 rays per frame.
- **History:** ping-pong two full-quarter-res history targets (RGBA16F).
- **Reprojection:**
  - For untraced pixels, reproject with the previous `viewProj` applied to the world position at the stored cloud depth. Reuse the motion-blur pass's `uPrevViewProj` bookkeeping.
  - Clamp to the neighbourhood of freshly traced pixels.
  - Fall back to the nearest fresh sample when the reprojected UV is off-screen or the depth disagrees.
- **Near/far split:** the talk's version (<200 m at a quarter of that size) can be a second quality step later.
- **Composite:** a depth-aware upsample into the fog pass, so clouds sit behind terrain correctly. Then the existing height fog and volumetric light apply on top.
- **Feasibility:** adapted (render-target ping-pong in place of compute).

### 9. Integration. **Adapted**

- **Sky:** set three's `Sky` cloud coverage to 0 when volumetric clouds are on; the clouds composite over the sky.
- **Atmosphere:** fade cloud radiance toward the sky colour with distance (cheap aerial perspective) until batch E's Hillaire atmosphere exists.
- **Cloud shadows on the ground:**
  - Render a **512² top-down transmittance map** from the sun light volume: one fetch per texel at terrain height, re-rendered when the light volume is.
  - The terrain, grass and plaza materials, and the `fogShader` volumetric march (`sunVis` × cloud transmittance), read it. This produces the talk's "terrain-cast shadows" and moving shadow patches.
  - The shadow map must also dim the `DirectionalLight` intensity when the camera is under cloud, or the shadows only darken unlit air.
- **IBL / env capture:** render a low-step (16–24) version of the clouds into the env cube capture on sky re-capture, so reflections and the water show the clouds.
- **Lightning (optional):** the slide-147 glow term, for a storm preset.
- **Feasibility:** adapted; all of it is render targets and uniforms.

### 10. Flying through clouds. **Adapted**

- Add a "Cloud fly-through" camera preset, or a free-fly mode, with a smoothly animated path through the hero cloud.
- **Near-camera handling from the talk:**
  - the 150 m high-high-frequency noise;
  - the 1 m minimum step;
  - animated jitter <250 m;
  - the density/sharpen curve that "lowers density close to camera to reduce undersampling noise".
- **Our additions:**
  - fade density inside the first ~2 m of the near plane so the camera never "pops" through a wall of cloud;
  - when the camera is inside a cloud (`sdf < 0` at the camera), increase the history weight less (more fresh rays) because everything moves on screen.
- **Feasibility:** adapted. OrbitControls needs a target placed inside the cloud, or a separate fly controller.

### 11. Debug views. **Direct**

"Show: cloud SDF steps" (step count as a heat map, before/after SDF), "Show: dimensional profile", "Show: light volume", and the talk's three cost rows as toggles (base / + voxel lighting / + SDF march) so users can watch the frame time drop.

### Costs (estimates)

**Memory:** about 25 MB of GPU memory. That is close to Guerrilla's 25.2 MB per cloudscape, and well within budget.

| Resource | Size |
| --- | --- |
| NVDF + SDF volume | 8.4 MB |
| Noise volume | 8.4 MB + mips ≈ 9.6 MB |
| Light volume | 0.5 MB |
| Shadow map | 1 MB |
| History targets at 1080p | ~8 MB |

**Time:** on a mid-range discrete GPU at 1080p, expect ~1.5–3 ms for the march (130k rays × ~30–60 samples, most of them SDF skips), ~0.2 ms for the light-volume bake slice and ~0.3 ms for reprojection and composite. On integrated GPUs, expect ~2–3× that: provide a "Low" preset with 48 steps and 1/16 rays per frame (HZD's original ratio). Phones get the flat clouds.

**Startup:** <1 s for the noise and profile GPU bakes, plus the CPU SDF in a worker.

### Proposed batch C outline (replaces the current C1–C5)

1. **C1 Volumes.** Bake on the GPU at startup:
   - the 128³ RGBA8 Curly-Alligator/Alligator noise with mips;
   - the 256×256×32 RGBA8 cloudscape: metaball "Frankencloudscape" profile, detail type and density scale, plus a hero cumulus;
   - the CPU/worker EDT into the SDF channel.

   Debug slices viewer.
2. **C2 March v1.** Box-bounded march at quarter resolution with **fixed** steps, the density sampler (slides 96–118), Beer + dual HG, the per-sample light march (6 steps) and `pow(1-profile, 0.5)` ambient. This is the "Base" row. Composite under the fog pass with depth.
3. **C3 Temporal.** 2×2 Bayer ray scheduling, reprojection with ping-pong history and neighbourhood clamp, depth-aware upsample. Ship the "Cloud layer: flat / volumetric" toggle here.
4. **C4 Voxel lighting.** The 128×128×16 sun and ambient summed-density volumes baked 2 layers a frame, the multiple-scattering formula (slide 136), and the light-march replacement. This is the "+ voxel lighting" row.
5. **C5 SDF march.** `max(sdf, adaptive) + jitter`, integration only inside, step cap and transmittance early-out. This is the "+ SDF march" row; the step-count heat map shows the gain.
6. **C6 Integration.** Top-down cloud shadow map into terrain, materials and the volumetric-light pass; sun dimming; clouds in the env capture and water reflections; sky-gradient ambient; distance fade.
7. **C7 Fly-through.** Camera preset into the hero cloud, near-camera high-high-frequency noise, near-plane fade.
8. **C8 Weather (optional).** The 2.5D "vertical profile" layer from Nubis 2017 for a distant cloud deck beyond the voxel domain (cheap, 2D NDFs), so the horizon is not empty past 3 km. Add coverage, type and wind controls and a lightning storm preset.

Order: C1 → C2 → C3 gets a visible result. C4 and C5 are the talk's two optimisations, each measurable. C6 and C7 are the payoff. Nothing needs WebGPU. A WebGPU port would mainly make C1/C4 compute passes and allow 512×512×64 grids, but it is not required.

## Not applicable

- **Houdini fluid-simulation authoring and the Atlas toolset.** There is no offline DCC pipeline in Render Lab; replaced by procedural metaballs (or the shipped pack data).
- **BC1/BC4/BC6 compression of 3D textures.** WebGL 2 has no portable block-compressed 3D formats; we use RGBA8 and smaller grids instead.
- **Platform frame-rate modes (30/40/60 Hz) and their per-mode budgets.** Render Lab has quality presets instead; the near/far resolution split is kept as an idea.
- **Quest design, audio and Stormbird gameplay integration.** Sparse voxel storage is only raised as a question in the talk.
- **Cloud evolution.** The voxel method is pseudo-motion only, and the talk offers no solution; the 2.5D vertical-profile method remains the one that evolves, which is why C8 keeps it for distant weather.
