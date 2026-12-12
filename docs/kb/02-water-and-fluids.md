# 02 — Water, Fluids & Underwater Optics

> **Reference files:** [`src/water.ts`](../../src/water.ts), [`src/boat.ts`](../../src/boat.ts), [`src/stream.ts`](../../src/stream.ts), [`src/ripples.ts`](../../src/ripples.ts), [`src/mud.ts`](../../src/mud.ts), [`src/water-mesh.ts`](../../src/water-mesh.ts)
> **Key papers:** [Crest 2017](../papers/crest-ocean-2017-bowles.md) · [Crest 2019](../papers/crest-multires-water-bowles.md) · [Horizon FW Water](../papers/horizon-fw-water-malan.md) · [Uncharted 4 Rapids](../papers/rapids-uncharted4-gonzalez-ochoa.md) · [Doom Eternal](../papers/doom-eternal-rendering-geffroy-gneiting-wang.md) · [RDR2 Study](../RDR2.md)

Render Lab implements a complete three-tier water architecture (`cheap` → `planar reflection` → `waves (Crest)`) plus interactive boats, mountain rapids, analytic rain ripples, deformable mud, and physically grounded underwater rendering.

---

## 1. Crest-Style Multi-Resolution Lake Water (`src/water.ts`)

### Architecture
Instead of evaluating 28 Gerstner waves per pixel or tessellating an entire lake densely, wave simulation is decoupled into **4 camera-focused displacement cascades** + a **CDClipmap** surface mesh:

1. **4 Wave Cascades (`256²` `RGBA16F`, extents `16 / 32 / 64 / 128 m`):**
   - Each cascade tracks the camera (clamped over the lake basin) and **snaps to whole texel increments** so waves never shimmer when the camera moves.
   - `28` fetch-limited Gerstner waves are sorted by wavelength (`7` per cascade) with shallow-water dispersion (`ω = √(g·k·tanh(k·d))`), crest-pinching horizontal offset, and shoreline damping via the baked lake-depth map.
   - Combined coarse-to-fine in 4 tiny fullscreen passes (`~0.02 ms` total GPU!), storing `(dx, dy, dz)` in `RGB` and a wavelength-normalised scatter/foam mask (`|D_xz| / λ`) in `A`.
2. **CDClipmap Surface Mesh (1 draw call, ~26k tris):**
   - 4 concentric LOD rings snapped to the coarsest grid stride so vertices never swim.
   - Outer `25%` of every ring smoothly **geomorphs** both vertex grid spacing and cascade displacement weights into the next coarser ring — eliminating visible rectangular LOD seams!
3. **Baked Lake-Depth Texture (`256²` `RGBA8`, baked once at startup from `heightAt()`):**
   - Drives shallow-water wave damping, Beer-Lambert depth absorption (`exp(-depth · σ_rgb)`), shore refraction fade, wet sand darkening, and animated lapping shoreline foam.
4. **Shading & Foam:**
   - Normals via central differences of the blended cascade displacement + dual-layer scrolling micro-detail normal maps.
   - Crest whitecaps driven by the **Jacobian determinant** of horizontal wave displacement (`J < threshold`), layered with cellular froth detail so crests break organically rather than forming flat white stripes.
   - Reflections blend sky/probe Fresnel + planar mirror (or SSR) with subsurface turquoise forward-scatter glow through thin backlit wave crests.

### Geometric Refracted Caustics (Doom Eternal)
- A `96×96` subdivided grid placed over the water surface displaces each vertex along `refract(-sunDir, N_water)` down to the lakebed depth, then renders **additively** into a `512²` `HalfFloat` texture.
- Brightness per fragment equals the **area-compression ratio** `oldArea / newArea` (computed via `length(cross(dFdx(pos), dFdy(pos)))`), with slight R/G/B dispersion offsets for subtle prismatic edges.
- Projected onto the lakebed (and optional wet shoreline rocks) via a `shaderfx` feature slot (`~0.05 ms` GPU).

---

## 2. Boat Buoyancy, Hull Masking & Ping-Pong Wake (`src/boat.ts`)

1. **4-Point CPU Buoyancy:**
   - Samples `evalWaterHeight(x, z, t)` (matching the GPU cascade waves) at bow, stern, port, and starboard to compute smooth heave, pitch, and roll — no physics engine required for convincing floating craft!
2. **Depth-Only Hull Water Mask:**
   - Hollow boats sitting inside a displaced water surface would normally have water clip through the floor.
   - Solution: render a curved interior deck cap with `colorWrite: false, depthWrite: true, renderOrder: 1` right before transparent water (`renderOrder: 2`). The water shader fails the depth test inside the hull cleanly.
3. **256² Ping-Pong Wave-Equation Wake:**
   - `48 m` boat-centred `RGBA16F` simulation (`R = h(t)`, `G = h(t-1)`, `B = decaying foam`), alternating between two render targets every frame.
   - Uses Doom Eternal's **texel-snapped UV reprojection** when the boat moves so the Kelvin-wedge wake trails smoothly behind the hull without sliding.
   - Stamp impulses at the bow + stern; `water.ts` reads the wake texture for displacement, normal perturbation, foam trail, and caustics modulation.

---

## 3. Mountain Stream & Rapids (`src/stream.ts`, Uncharted 4)

Carving a sloped creek that feeds seamlessly into a flat lake has three classic traps — here is how Render Lab solves all three:

1. **Flush Terrain-Matched Creek Bed (1 draw call):**
   - Carve the valley gully directly in `heightAt()` so terrain triangles drop cleanly, then line the trough with a smooth concave pebble bed whose outer edges match the exact terrain height and vertex biome colours (zero floating ribbon, zero raised berm).
2. **Flow-Advected Yuksel Wave Particles (`128²` baked tileable texture):**
   - Pre-bake a tileable `128²` wave-particle field (`R = height`, `GB = analytic gradients`, `A = crest strain`).
   - Advect along the spline UV in **two half-period cross-faded flow phases** (`fract(t)` and `fract(t + 0.5)` weighted by a triangle wave) so water flows continuously downhill without stretching or pulsing.
3. **Seamless Pond Mouth Blend & Sloped SSR:**
   - Widen the stream ribbon at the shoreline and feather its premultiplied-alpha Beer-Lambert absorption + Fresnel reflection into the lake surface, while matching the lake's dusk/day sky reflection curve so there is no rectangular seam where stream meets pond.
   - Place the stream on layer `TRANSMISSIVE` with `userData.reflectivity` so Refined SSR traces reflections across the sloped surface while planar water mirror and reflection probes skip it.

---

## 4. Underwater Rendering & Snell's Window (`src/water.ts`, `src/post.ts`)

Looking up from beneath water is immediately betrayed if you forget physical refraction physics:

- **Snell's Window (`θ_c = arcsin(1 / 1.333) ≈ 48.6°`):**
  - When looking up from underwater, only rays within `~48.6°` of straight up (`dir.y > 0.66`) refract out into the sky and trees above.
  - Beyond `θ_c`, **Total Internal Reflection (TIR)** reflects the underwater depth/caustics instead of the sky!
- **Critical Compositing Pitfall:**
  - Because `crestWater` renders on `NO_DEPTH` (so depth pre-pass sees the lakebed), `VolumetricCloudsNode` sees `depth == 1.0` across the upper screen and will happily paint crisp above-water clouds right over your TIR underwater ceiling!
  - **Fix:** Pass `uUnderwater` into cloud/sky compositing and strictly mask clouds to Snell's Window (`dir.y > 0.60`), keep the underwater water backface continuous all the way to the shoreline (no `shoreFade` cutout from below), and blend grazing TIR angles into deep pelagic horizon fog.
- **Underwater Post Atmosphere (`src/post.ts`):**
  - Exponential Beer-Lambert colour absorption (red drops first, then green, leaving blue-teal), suspended plankton/mote particulates, sun-aligned underwater volumetric shafts, and subtle chromatic wave distortion when submerged.

---

## 5. Analytic Rain Ripples (`src/ripples.ts`) & Deformable Mud (`src/mud.ts`)

### Lagarde Analytic Rain Ripples (Zero Textures!)
- Two staggered world-space tile octaves of expanding concentric wavelets (`sin(r·freq - t)` × radial Gaussian envelope × quadratic lifetime fade).
- Shared by **both** the Crest lake surface and wet puddles on the stone plaza.
- Guarded with `If(rain.greaterThan(0.05), ...)` so dry frames pay **0 ALU**.

### RDR2 Deformable Mud (`src/mud.ts`)
- `1024²` deformation texture covering the mud yard (`R = press depth`, `G = pushed-up side ridge`, both `MaxEquation`-blended so cart wheel ruts and pointer-drawn tracks accumulate permanently).
- Ground shader displaces vertices downward along `R`, pushes up berms along `G`, rebuilds per-pixel normals via finite differences of the map, and pools reflective puddles (`roughness → 0.04`) inside deep ruts when rain increases.

---

## Porting & Budgeting Notes

- **Mobile / Budget Games:** Keep the baked `256²` lake-depth texture (costs almost nothing!) + Beer-Lambert refraction + Lagarde rain ripples + `cheap` single-plane water. Skip planar mirror (`water mirror` costs `~1 ms` CPU + `~0.9 ms` GPU on Ultra) and caustics on phones.
- **Mirror Reflection Pruning (`src/water-mesh.ts`):** When using planar reflections, maintain a dedicated `notInMirror` list (grass, particles, small plaza exhibits, flowers, sprites) and wrap the mirror camera render in `holdShadows(scene)` — this cut Render Lab's water-mirror draws from `68 → 30`.
- **Single-Pass Rule:** Always run wake ping-pong, wave cascades, and caustics at **depth 0** before the main pipeline pass (keeps iPadOS/Safari WebGPU rock solid).

---

## 6. 3D Compute Stam Navier-Stokes Fluid Wind & Vorticity Smoke (`src/fluid3d.ts`, `src/froxels.ts`)

- **What it solves:** Static noise-scrolled smoke looks repetitive and ignores interactive forces; a real 3D Eulerian fluid simulation produces curling buoyant plumes and reactive wind-vortex gusts.
- **Architecture (`24×28×24 = 16,128` voxels, ~`0.12 ms` GPU):**
  1. `kAdvect`: Semi-Lagrangian velocity, density & fuel/temperature advection with thermal buoyancy (`+y` lift proportional to heat) and **3D curl vorticity confinement** ($\mathbf{f}_{\text{vort}} = \epsilon (\mathbf{N} \times \boldsymbol{\omega})$) to preserve crisp curling eddies on coarse grids.
  2. `kDiv`: Computes velocity divergence `∇·u` across the 3D grid.
  3. `kJacA` / `kJacB`: 4-iteration ping-pong Jacobi pressure projection solving $\nabla^2 p = \nabla \cdot \mathbf{u}$.
  4. `kProject`: Subtracts pressure gradient (`u -= ∇p`) and packs all 24 Z-slices into a `192×84` `StorageTexture` 2D atlas (`8×3` tiles) sampled cleanly by `campfireSmokeMarch` in `src/froxels.ts` (plus `Show → fluid velocity` debug view and `G`-key gust vortex injection).
- **Portability:** Automatic CPU Stam solver fallback on WebGL 2 and iOS/iPadOS Safari with identical `192×84` atlas layout.
