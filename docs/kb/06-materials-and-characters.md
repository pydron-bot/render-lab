# 06 — Materials, Characters & Special Surfaces

> **Reference files:** [`src/materials-g.ts`](../../src/materials-g.ts), [`src/interior.ts`](../../src/interior.ts), [`src/pbr-textures.ts`](../../src/pbr-textures.ts), [`src/perf-h.ts`](../../src/perf-h.ts), [`src/surface.ts`](../../src/surface.ts), [`src/post.ts`](../../src/post.ts)
> **Key papers:** [Multiscattering BRDF](../papers/multiscattering-brdf-area-lights-mcauley.md) · [UE Substrate](../papers/ue-substrate-materials.md) · [Callisto Protocol Characters](../papers/callisto-protocol-characters-jimenez.md) · [Screen-Space Burley SSS](../papers/burley-sss-screen-space-golubev.md) · [Frostbite Strand Hair](../papers/frostbite-strand-hair-tafuri.md) · [CoD WWII Materials](../papers/cod-wwii-materials-chan.md) · [Adaptive Voxel OIT](../papers/adaptive-voxel-oit-drobot.md) · [DOOM 2016](../papers/doom-2016-idtech6-sousa-geffroy.md)

---

## 1. Energy-Conserving PBR & Multiscattering GGX (`src/materials-g.ts`)

Standard single-scattering microfacet GGX loses up to **40% of energy** on rough metals (`roughness > 0.6`), making rough gold and iron look dark and muddy.

- **Multiscattering Compensation (`HDRP` / `WWII` / `off`):**
  - Approximates the missing directional albedo `1 - E(μ, α)` and rescales specular reflectance by `1 + F_0 · (1 - E) / E`, keeping rough metals bright and saturated.
- **White Furnace Test (`whiteFurnace`):**
  - Replaces environment lighting with a uniform constant white dome (`rgb = 1.0`) over 6 white metallic spheres (`roughness 0.0 → 1.0`). A truly energy-conserving BRDF becomes completely invisible against the white background — the single fastest way to verify a new game engine's PBR math!
- **Physical Diffuse Albedo Chart (Ghost of Tsushima):**
  - Placing calibrated real-world reflectance swatches (fresh snow `0.85`, chalk `0.78`, weathered travertine `0.45`, wet soil `0.06`, charcoal `0.03`) in your lighting test scene prevents artists from authoring impossible `0.95` whites or `0.00` blacks that break exposure and GI bounce.

---

## 2. UE5 Substrate Layered Materials (`src/materials-g.ts`)

Instead of hardcoding separate "wet metal", "dusty stone", and "mossy bronze" shaders, model materials as **composable optical slabs**:

- **Base Slab:** F82-tinted metallic substrate (preserving realistic grazing tint on copper/gold/bronze).
- **Top Slabs (Water, Dust, Moss):** Parameterized by physical **`layerCoverage`** and **`layerThickness`**, attenuating light transmitted to the base slab via Beer-Lambert absorption and modifying effective roughness.
- **Dual-Lobe Specular & Thin-Film Iridescence (Belcour-Barla):** Combines a sharp clearcoat/water top lobe with a hazy underlying lobe, plus optical-path-difference RGB spectral interference (`thinFilmIridescence(opd)`) for oil slicks and soap/moisture films.
- **Slab Collapse (`layerCollapse`):** Demonstrates Substrate's compile-time optimization of collapsing multi-slab parameters into a single effective lobe on lower LODs / mobile tiers.

---

## 3. Photorealistic Characters: Skin, SSS, Eyes, Cloth & Fur (`src/materials-g.ts`, `src/post.ts`)

### Scanned Head, Callisto Skin BRDF & 21-Tap Burley SSS
- **Real Topology Matters:** Procedural primitive heads immediately hit the uncanny valley. Render Lab uses the 17.7k-tri laser-scanned **Lee Perry-Smith / Infinite-Realities** head (`public/models/LeePerrySmith.glb` + albedo + tangent-space normal maps; note Three.js `flipY = true` alignment for glTF-paired external textures!).
- **Callisto Skin BRDF:** Blends diffuse Fresnel softening, smooth shadow terminator wrap, and subtle grazing retroreflection.
- **Subsurface Scattering Tiers (`off / wrap / pre-integrated / screen-space (Burley)`):**
  - **Mobile / Budget:** Use `wrap` or `pre-integrated` skin LUT (zero extra post passes).
  - **High / Ultra:** **21-tap Screen-Space Burley Diffusion** (`BurleySssNode` in `src/post.ts`) using Christensen-Burley normalized diffusion profiles (`R(r)` with per-channel RGB mean free paths — red scatters farthest, giving warm backlit ears/nostrils!).
  - **Critical Sharpness Rule:** Weight every Burley tap with a **tight depth-edge bilateral weight** and sample `scenePass.getTextureNode('output')` directly (`0` extra `RTTNode` copies, also fixing a WebGL 2 `GLSLNodeBuilder` stack error!) so pores, eyelids, and lips stay razor sharp instead of Vaseline-blurred.

### Macro Anatomical Eye Study
- Built as a layered assembly: concave iris with radial stroma + **sun-aligned iris caustics** (light refracting across the anterior chamber illuminates the opposite side of the iris!), dark limbus ring, sclera with subtle red vein tint, and an outer glossy convex **cornea tear layer** (`IOR 1.376`, ultra-low roughness) with separate specular reflection.

### Cloth BRDFs & Strand Fur vs Hair Cards
- **Micro-Weave Cloth Swatch:** Compare `Charlie` (Sony Imageworks inverted-Gaussian grazing velvet sheen), `Kajiya-Kay`, `Ready at Dawn`, and `GGX` on the same draped fabric.
- **Marschner Strand Fur (`2,200` curved strands in 1 draw call):** Vertex-expanded instanced ribbon strands swayed by `wind.ts`, shaded with primary specular (`R`), backlit transmission (`TT`), and secondary internal-reflection coloured glint (`TRT`) — paired directly beside an **Uncharted 4 alpha-dithered hair-card baseline** to compare quality vs cost.

---

## 4. Specular Anti-Aliasing (`src/surface.ts`, `src/materials-g.ts`)

High-frequency normal maps and curved metallic edges shimmer badly under camera motion — even with TAA.

- **Toksvig Variance AA:** Derives roughness increase from the length of the filtered normal vector (`|N_avg| < 1`).
- **Kaplanyan Geometric Curvature AA:** Uses screen-space normal derivatives (`dot(dFdx(N), dFdx(N)) + dot(dFdy(N), dFdy(N))`) to clamp minimum microfacet variance `α² = clamp(α² + variance, 0, 1)`.
- **TSL Portability Rule:** Write `applySpecularAa()` **completely branchless** (multiply by mode uniforms `uToksvig` / `uKaplanyan` instead of `Fn`/`If`) so `GLSLNodeBuilder` on WebGL 2 never hits `addToStack` errors when composed inside material slots.

---

## 5. Cubemap / Ray-Box Interior Mapping & Rain-on-Glass (`src/interior.ts`)

Give buildings rich 3D rooms behind windows for **1 draw call and 2 triangles**:

- Cast a view ray in window tangent space against the 5 interior walls of a virtual room box (`t = (step(0, dir) - pos) / dir`), take `min(t.x, t.y, t.z)`, and map the hit point onto a pre-rendered room atlas (`interior-tavern.webp`) behind zero-parallax wrought-iron mullions.
- Layer **animated monotonic rain droplets**, gravity-sliding trails, frosted condensation blur, and droplet refraction on top driven by the live `rain` slider.

---

## 6. OIT Stained Glass & Decoupled Particle Lighting (`src/perf-h.ts`)

- **Weighted Blended OIT (McGuire & Bavoil):** Accumulates `sum(C_i · α_i · w(z_i))` and `∏(1 - α_i)` so overlapping ruby/sapphire/emerald stained-glass panes composite cleanly from **any camera angle** without per-frame CPU triangle sorting (`weighted blended OIT` vs `alpha sorted` vs `unsorted`).
- **DOOM 2016 Particle Light Atlas (`64×64`, `8×8` spatial grid):** Pre-evaluates sun, sky, 6 plaza lamps, campfire, and neon lighting into a tiny spatial atlas once per frame so thousands of translucent smoke/ember/rain particles take **1 texture tap** for full scene lighting instead of evaluating 10 lights per particle vertex!

---

## 7. Async PBR Texture Pipeline (`src/pbr-textures.ts`, `src/tex.ts`)

- **Zero-Rebind Async Streaming:** Allocate immutable-dimension `512²` `DataTexture`s / `DataArrayTexture`s upfront with clean procedural fallback colours, then upload decoded WebP assets (`public/textures/`) in place via `tex.needsUpdate = true` — WebGPU never has to recreate or rebind `GPUTexture`s mid-frame!
- **Automatic Map Derivation:** From a single seamless `512²` albedo WebP, derive on an offscreen 2D canvas:
  1. Multi-scale luminance/edge height field (`R`),
  2. Seamless tangent-space normal map via **3×3 Scharr** convolution,
  3. Cavity micro-AO (`G`) and material-calibrated per-texel roughness (`B`).
- **Alpha-Cutout Edge Dilation:** Always dilate RGB colours outward into transparent pixels (`alpha == 0`) on foliage cards (`birch/maple`) so bilinear filtering and mipmaps never bleed black/grey fringes around leaves.

---

## 8. GPU Compute Verlet Cloth & Colonnade Banners (`src/cloth.ts`)

- **Architecture:** Three ceremonial velvet/silk banners (`858` particles merged into **1 single draw call** with Charlie sheen + procedural weave/heraldic trim) simulated by 3 WebGPU compute kernels:
  1. `kIntegrate`: Verlet integration with gravity, curl wind field, camera wake, `G` gusts, and cylindrical colonnade pillar collision.
  2. `kRelax` (×10 Jacobi passes): Structural, shear, and bend distance constraints (`0.95` damping, explicit `corr.assign(vec3(0))` / `wTot.assign(0)` init, explicit `uint(floor(float(idx).div(W)))` index math).
  3. `kNormals`: Computes smooth per-vertex normals directly in VRAM; vertex shader reads `posBuf`/`nrmBuf` by `vertexIndex` (**zero CPU vertex uploads**; automatic CPU Verlet fallback on WebGL 2 & iOS).

---

## 9. Intelligent Reactive IK Character & Interactive Verlet Ragdoll (`src/character-ik.ts`)

- **Ultra-Lean 5-Draw Articulated Rig:** 17 anatomical joints rendered with just `2` `InstancedMesh`es (limb capsules + titanium joints/grounded boots) + sculpted torso jacket, head/visor, and dynamic AI status collar (`< 0.05 ms` CPU).
- **Reactive Procedural IK:** Closed-loop patrol path with **analytic 2-bone leg & arm IK**, zero-slide ground-planted footholds on exact `heightAt`/plaza height, spring-damped head/upper-chest look-at toward the camera (or moving sailboat), friendly proximity greeting wave, rapid camera-swoop defensive flinch, and wind/gust bracing.
- **Interactive Ragdoll + Smooth Get-Up:** Clicking any limb, pressing `F`, or tapping `Push ragdoll (F)` transitions seamlessly from the exact live IK joint positions/velocities into a 17-particle Velocity-Verlet/PBD ragdoll (2 substeps × 9 iterations, structural ribcage cross-braces, anatomical knee/elbow hinge pole limits, Coulomb ground friction, and real pillar/pedestal/bench collisions). Switching back to `reactive IK` (or `Shift+F`) smoothly blends back to standing right where the pelvis landed.

---

## 10. Procedural Simple-Model Texturing Gallery & Metamaterial / Retroreflective Car (`src/car-showcase.ts`)

- **Procedural TSL Texturing Gallery (6 draws):** Demonstrates 5 zero-texture procedural PBR materials on clean primitives — 3D domain-warped Carrara marble, anisotropic lathe-brushed aluminum, 2×2 diagonal twill carbon fiber (warp/weft view-dependent sheen + clearcoat), curvature-driven oxidized verdigris patina copper with bare metal edge wear, and diamond-quilted saddle-stitched leather.
- **Photonic Metamaterial & Optical Retroreflection Sports Coupe (8 merged draws):**
  - **Structural-Color Chameleon Paint:** Angle-dependent thin-film Bragg color flop (`N·V` sweeping emerald-teal → electric cobalt → royal violet → copper-gold grazing rim) layered with 3D Voronoi/cell-hashed metallic micro-flake glints under `clearcoat: 1.0`.
  - **Corner-Cube / Glass-Microbead Retroreflection:** Custom TSL retroreflective BRDF combining tight solar opposition-surge return `pow(max(dot(V, L_sun), 0), 48)` with coaxial camera-headlamp return modulated by a diamond-prism micro-cell lattice on rally stripes, rear cat's-eye reflectors, license plates, and asphalt bay road studs — glowing dramatically at dusk and night!
