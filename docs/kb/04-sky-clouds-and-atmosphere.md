# 04 — Sky, Clouds, Volumetrics & Weather

> **Reference files:** [`src/atmosphere.ts`](../../src/atmosphere.ts), [`src/clouds.ts`](../../src/clouds.ts), [`src/froxels.ts`](../../src/froxels.ts), [`src/volumetric.ts`](../../src/volumetric.ts), [`src/audio.ts`](../../src/audio.ts)
> **Key papers:** [RDR2 Atmosphere](../papers/rdr2-atmosphere-bauer.md) · [Nubis 2017](../papers/nubis-2017-cloudscapes-schneider.md) · [Nubis³ Voxels](../papers/nubis-cubed-voxel-clouds-schneider.md) · [Smolder Volumetrics](../papers/smolder-volumetrics-mueller.md) · [Ghost of Tsushima](../papers/ghost-of-tsushima-lighting-patry.md)

Atmosphere ties an entire 3D world together — when sky, aerial perspective, clouds, fog, and sun lighting share the same physical model, sunrise, noon, storm, and twilight all look cohesive automatically.

---

## 1. Hillaire 2020 Physical Atmosphere (`src/atmosphere.ts`)

### Two-LUT Architecture
Instead of ray-marching Rayleigh + Mie + Ozone scattering per sky pixel every frame, Render Lab pre-integrates two tiny LUTs whenever the sun moves (or once on static time):

1. **Transmittance LUT (`256×64` `RGBA16F`):**
   - Parameterized by `(altitude, cos(zenith))`, integrating optical depth through Rayleigh (`H = 8 km`), Mie (`H = 1.2 km`), and Ozone (`25 km` tent layer — crucial for rich deep-blue twilight zeniths instead of muddy grey!).
2. **Multi-Scattered Sky-View LUT (`192×96` `RGBA16F`):**
   - Non-linear latitude mapping concentrating texels tightly around the horizon where sunset gradients are sharpest.
   - Includes isotropic multi-scattering approximation (`1 / (1 - f_ms)`) so shadowed twilight skies stay luminous instead of collapsing to black.
3. **Rayleigh Colour Space (`LMS` vs `Rec.709`):**
   - Computing Rayleigh scattering in human-cone **LMS** space (Ghost of Tsushima) produces noticeably purer zenith blues and warmer sunset golds than naive RGB/Rec.709 scattering.
4. **Aerial Perspective & Fog Coupling:**
   - Distant mountains and height fog sample the atmosphere's horizon scattering colour (tone-compressed before feeding fog so raw HDR sun horizons never bleach out dusk haze!).
   - **MRT Rule:** Render the sky dome with `MeshBasicNodeMaterial` (`lights = false`, `colorNode = ...`) so Three.js automatically outputs valid zero/reprojected `velocity` under TAA MRT.

---

## 2. Volumetric Clouds & Cirrus Deck (`src/clouds.ts`)

Inspired by **Horizon's Nubis / Nubis³**, **Hillaire's multi-scattering**, and **RDR2**:

### Zero-Download Procedural Volumes (Baked Once at Startup)
- **`64³` `RGBA8` `Data3DTexture` Base Shape:** `R` = Perlin-Worley (billowy cumulus shapes), `G/B` = medium/fine inverted Worley, `A` = Nubis³ **Alligator cellular ridge** noise (gives towering crisp edges).
- **`32³` `RGBA8` `Data3DTexture` Fine Erosion:** 3-octave Worley + Alligator wisps sampled at two world scales (`760 m` billows + `280 m` micro-cauliflower edges).
- **`256²` `RGBA8` Tileable Weather Map:** `R` = coverage, `G` = upper anvil, `B` = cloud type (stratus → cumulus), `A` = storm density.
- **`256²` `RG8` Cirrus Filament Map:** Domain-warped ice-crystal streaks rendered on an upper `7.5 km` deck behind the 3D cumulus layer (catching bright white midday sun and rose-gold/magenta sunset alpenglow!).

### Ray-Marcher & Energy-Conserving Multi-Scattering
- **Curved Earth Shell** (`R = 6371 km`, configurable base altitude `800–2400 m`), conservative scene-depth & below-horizon culling, coarse empty-space leaps (switching to fine steps on density hit), and `64×64` blue-noise ray-start jitter.
- **6-Tap Rising-Stride Sun Light Cone:** 5 local taps + 1 long-range `1.5 km` cloud-to-cloud self-shadow tap.
- **3-Octave Multi-Scattering Approximation:**
  $$\text{Scatter}(\tau, \theta) = \sum_{n=0}^{2} a^n \cdot e^{-b^n \tau} \cdot P(\cos\theta, c^n g)$$
  Combined with Nubis **Beer-Powder** (`1 - exp(-2τ)`) for crisp dark convective creases, silver-lining forward Mie scattering, and sky-matched cool slate-blue (noon) / twilight violet-indigo (sunset) undersides.
- **Performance Architecture (`~0.1–0.2 ms` GPU on Ultra!):**
  - Runs a **quarter-resolution checkerboard** march (`1/4` of pixels per frame) blended into a **half-res temporal reprojection** buffer with motion rejection, plus a low-frequency top-down **cloud shadow map** projected onto terrain and lake water.

---

## 3. Frustum-Aligned Froxel Volumetric Fog (`src/froxels.ts`)

### Portable Tiled-Atlas Layout (100% WebGPU + WebGL 2 Parity)
- Logical 3D grid: **`64 × 36 × 32`** (`X × Y × depth slices`), packed cleanly into a **`512 × 144`** (`8 × 4` tile) `RGBA16F` 2D render target.
- **Pass 1 (Injection `injectRT`):** Evaluates height-based basin mist, terrain height awareness (thickest in the valley/lake hollow), sun + 6 plaza lamps + campfire in-scattering, and **Cornette-Shanks** (or dual-lobe Henyey-Greenstein) phase function per froxel.
- **Pass 2 (Front-to-Back Accumulation `accumRT`):** Ray-marches slice `0 → 31` accumulating `(scatteredRGB, transmittance)` into each tile so the final scene composite takes just **2 bilinear fetches** (trilinear slice interpolation) per pixel!
- **Cost:** Only **`~0.03 ms` GPU** on Ultra — an order of magnitude cheaper than full-screen ray-marched fog!
- **Critical Safari/iPadOS Stability Pattern:** Call `froxelNode.render(renderer)` at **nesting depth 0** inside `post.update()` *before* `renderPipeline.render()` rather than inside a nested `TempNode.updateBefore()`.

---

## 4. Volumetric Light Shafts (`src/volumetric.ts`) & Campfire Smoke (`src/froxels.ts`)

### Volumetric Light Shafts (`VolShadow` + `VolumetricLightNode`)
- Draws a lightweight depth map from the sun (`VolShadow`, hiding small clutter via `volHide` and wrapped in `holdShadows(scene)`).
- Marches `16` blue-noise-jittered steps at half-res (or `40` at full-res), accumulated across frames via `TemporalHistory` (`src/history.ts`) and depth-upsampled.
- **Stacking Warning:** When both `FroxelFogNode` and `VolumetricLightNode` are active on Ultra, scale `VolumetricLightNode` contribution to `0.38×` (or move shaft shadowing into froxels) — otherwise they double-fog dusk scenes and waste `~1.1 ms` CPU+GPU.

### Tight-AABB Volumetric Campfire Smoke (Smolder / Uncharted 4)
- Instead of full-screen ray marching, render a **world-space bounding box** (`BackSide` mesh) around the campfire plume so fragments only run where smoke actually appears on screen.
- Marches wind-bent eroded 3D billows with blackbody ember glow at the base and selectable **Moment Shadowing** vs **Beer-Lambert** self-shadowing (`smokeShadows`).

---

## 5. Weather State Machine & Procedural Spatial Audio (`src/atmosphere.ts`, `src/audio.ts`)

- **Weather State Machine:** `Manual / Clear / Overcast / Rain / Storm / Snow / Dynamic cycle` smoothly interpolates cloud coverage, rain wetness, wind intensity, fog density, `uSnow` shader accumulation (terrain, stonework, roofs, distant mountain ring), and an **optical double rainbow** (`42°` primary + `51°` inverted secondary bow opposite the sun during sun+rain!).
- **Zero-Asset Web Audio (`src/audio.ts`):** Synthesizes filtered pink/brown noise wind gusts, rain patter, lapping lake water, and crackling campfire embers directly in Web Audio API, modulated live by the weather state and camera distance to the shore/fire.
