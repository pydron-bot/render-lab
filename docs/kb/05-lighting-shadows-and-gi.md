# 05 — Lighting, Shadows, Reflections & Global Illumination

> **Reference files:** [`src/lights-e.ts`](../../src/lights-e.ts), [`src/probe.ts`](../../src/probe.ts), [`src/hiz.ts`](../../src/hiz.ts), [`src/ssr.ts`](../../src/ssr.ts), [`src/gi.ts`](../../src/gi.ts), [`src/topdown.ts`](../../src/topdown.ts), [`src/main.ts`](../../src/main.ts)
> **Key papers:** [LTC Area Lights](../papers/ltc-area-lights-production-hill-heitz.md) · [Decima Area Lights](../papers/decima-area-lights-fog-aa-de-carpentier-ishiyama.md) · [MegaLights](../papers/megalights-stochastic-lighting-narkowicz-costa.md) · [Lumen GI](../papers/lumen-real-time-gi-wright.md) · [CoD Hemispherical Lighting](../papers/cod-hemispherical-lighting.md) · [CoD VRRT](../papers/cod-variable-rate-ray-tracing-olejnik.md) · [Treyarch Volumetric GI](../papers/volumetric-gi-treyarch-hooker.md) · [Ghost of Tsushima](../papers/ghost-of-tsushima-lighting-patry.md)

Real-time lighting in games is an exercise in **layering cheap approximations at different spatial scales** — contact shadows at centimetres, SSGI/SSR at metres, CSM & SH probes across tens of metres, and horizon heightfield shadows + top-down world AO across kilometres.

---

## 1. Multi-Scale Shadow Architecture (`src/main.ts`, `src/froxels.ts`, `src/post.ts`)

1. **4-Cascade Directional CSM + Staggered Far Cascades:**
   - Cascades `0–1` update every frame for razor-sharp foreground shadows; cascades `2–3` refresh every **4th frame** on alternating frames (`cascadeStagger`), halving far-shadow CPU/GPU cost with zero visible lag.
   - **Shared-UBO Patch (`src/gpu-leaks.ts`):** Patch `CSMShadowNode.setup()` so all materials share a single cascade uniform buffer name — without this, Three r186 compiles a separate shader variant per material (~95 redundant pipelines per rebuild!).
2. **Point-Light Shadow Tiers (`off / one live / all baked / all live` + `shadowLod`):**
   - Static architectural lamps (`all baked`) render their shadow cubemaps **once** (`shadow.autoUpdate = false`) and cost `0` draw calls thereafter.
   - Dynamic lamps use **fixed `512²`** shadow maps (never mutate `shadow.mapSize` at runtime on WebGPU!) and throttle update cadence by distance (`1 / 4 / 12` frames).
   - Always cap active point shadows against `min(maxSampledTextures, maxSamplers)` so materials never exceed WebGPU's 16-sampler ceiling.
3. **Long-Range Terrain Horizon Shadow Map (`src/froxels.ts`):**
   - `256²` top-down shadow map marched through the valley heightfield toward the sun — updates only when the sun moves `> 0.5°`, casting soft mountain shadows kilometres beyond CSM range at ~`0 ms/frame`.
4. **Half-Res Screen-Space Contact Shadows (`ContactShadowsNode` in `src/post.ts`):**
   - Short 10-step depth ray-march toward the sun inside a dedicated half-res `TempNode`, restoring crisp micro-shadows on cobblestones, grass roots, and bust details where shadow-map bias detaches them.

---

## 2. Analytic Area Lights & Many-Light Clustering (`src/lights-e.ts`)

Both techniques run in **screen-space post** (`0` extra samplers on lit scene meshes!):

- **LTC Area Lights + Decima `N·H` Newton Sphere Specular:**
  - Evaluates the candlelit pavilion window (`RectAreaLight`) and glowing plaza neon ring using analytic horizon-clipped Linearly Transformed Cosines (LTC) with multiscattering GGX compensation, plus Decima's 2-iteration Newton `N·H` closest-point sphere highlight polish.
- **Clustered vs Stochastic 96-Bulb Festoon String Lights:**
  - `96` Edison bulbs hang along catenary cables (`1` merged cable draw + `1` instanced bulb draw).
  - Each frame, CPU projects and bins active bulbs into a **`16×9` screen-space tile grid** (`festoonGridTex`) ranked by `power / dist²`.
  - **`clustered` mode:** Evaluates the top lights per screen tile cleanly.
  - **`stochastic` mode (MegaLights-inspired):** Picks a blue-noise weighted reservoir sample per pixel for `O(1)` per-pixel cost even with hundreds of bulbs, paired with `Show → lights per cell` heat map.

---

## 3. Reflection Stack: PMREM, Live Probes, Hi-Z & Refined SSR

### Sky IBL, Cheap Hemisphere Fallback & 1-Face/Frame Live Camera Probe (`src/probe.ts`, `src/skylight.ts`)
- **Non-PBR / Ultra-Cheap Mobile Fallback (`src/skylight.ts`):** When full PMREM IBL is disabled (or on simple Lambert/Phong node materials), a custom sky-irradiance environment node supplies cheap analytical zenith/horizon hemisphere ambient lighting without sampling a cubemap.
- **Baked / Live Reflection Probe:** Renders a `128²` scene cubemap (`hide` strips grass/particles/sprites/small exhibits) and prefilters it with `PMREMGenerator.fromCubemap()`.
- **Live Pacing:** Draws **1 cube face per frame**, holds stationary probes for `550 ms` once settled, and runs `PMREM.fromCubemap()` on its own dedicated frame every 2 ticks so `pre › PMREM.cubeUv` doesn't spike frame times.
- **Mandatory Full-Float → Clamp-Copy Pattern:** Draw cubemap faces in `FloatType` and copy/clamp (`≤ 32`) to `HalfFloatType` *before* PMREM prefiltering! Otherwise a direct sun specular glint overflows `FP16` (`Infinity`) and PMREM spreads it into blinding white squares and black `NaN` holes across the whole scene.

### 5-Level Hi-Z Depth Pyramid (`src/hiz.ts`) & Refined SSR (`src/ssr.ts`)
- **`HiZNode`:** Builds a 5-level half-float linear `(minZ, maxZ)` depth pyramid (`~0.1 ms` GPU) for conservative hierarchical ray marching.
- **`RefinedSSRNode`:**
  - **Samples `scenePass` colour directly** (eliminating a full-res `RTTNode` copy!) with a NaN/Inf guard + firefly clamp.
  - **Early-out:** Immediately skips dry/non-reflective pixels (`metalness <= 0` and wet mask `== 0`) — never add a non-zero floor to dry surfaces!
  - **VRRT (CoD Variable-Rate Ray Tracing):** Shortens trace length and coarsens mip level dynamically as surface roughness rises, falling back smoothly to the baked **top-down scene colour/height map** on screen-edge misses instead of hard cutoffs.
  - **DFG Demodulation:** Properly weights specular Fresnel/envBRDF so reflections conserve energy without double-counting IBL.

---

## 4. Global Illumination & Macro Occlusion (`src/gi.ts`, `src/topdown.ts`)

### Analytic Global SDF + 192-Probe SH Irradiance Grid (`src/gi.ts`)
1. **Analytic Global SDF (`F8`):** Encodes the plaza, colonnade pillars/architrave, pavilion, hero knot, pedestals, and terrain as a compact signed distance field — enabling fast multi-bounce sky/sun visibility and ray misses with zero scene-mesh BVH overhead.
2. **`8×3×8` (192-Probe) Irradiance Volume (`F1`):**
   - Each probe stores `16` Fibonacci surfel captures relit dynamically against the Global SDF (sun bounce, sky visibility, lamps, neon ring, campfire, and 2nd-bounce propagation).
   - Supports live comparison of **SH L2 (with Sloan/IW de-ringing)** vs **Treyarch Ambient Cube** encoding, and **relit capture** vs **Ghost of Tsushima sky visibility**.
3. **Leak Prevention (`F2`):**
   - Combines **Chebyshev visibility moments** (`meanDist`, `meanDist²`), normal-facing weighting, and artist **convex interior volumes** (under colonnade & inside pavilion) so sunlit outdoor probes never bleed through stone walls.
4. **Adaptive Multi-Scale Variance Budgeting (`F3`):**
   - Tracks short-term vs long-term probe radiance variance to prioritize moving/changing probes (`32/frame` when lighting shifts, throttled to `2/frame` once settled; static Global-SDF sun visibility cached by sun hash).
5. **Half-Res Screen-Space GI (`ScreenSpaceGiNode`, `F4`):**
   - Shoots cosine-weighted, blue-noise-jittered screen-space rays through depth + colour to capture saturated local bounce (red torus knot onto stone, neon ring onto cobbles), falling back seamlessly to **Global SDF trace → SH Probe Grid → Sky** on misses, followed by depth+normal bilateral denoising.
6. **Hemispherical AO, Specular Occlusion & Probe Re-Fit (`F5`, `F6`):**
   - **CoD WWII Multi-Bounce Interreflection AO:** Boosts dark crevice albedo bounce via:
     $$A_{\text{multi}}(\rho, A) = \frac{A}{1 - \rho(1 - A)}$$
   - **Cone-Intersection Specular Occlusion:** Approximates the overlap of the reflection lobe cone and the bent-normal visibility cone to eliminate glowing metallic creases in dark corners.
   - **Reflection Probe Irradiance Re-Fit:** Multiplies the plaza reflection probe by `localIrradiance / probeIrradiance` so specular reflections darken naturally under the colonnade!

### Baked Top-Down World Occlusion (`src/topdown.ts`, RDR2 / Far Cry)
- Renders the `520 m` valley once from straight above (`2048²`, trees as solid low-poly crowns on a bake-only layer) into a height map, then **pre-bakes the 29-tap occlusion kernel (5 overhead cover + 8 directions × 3 horizon radii) into a single 2D occlusion texture once at startup**.
- Runtime shaders pay just **1 texture lookup per pixel** to darken forest floors, valleys, and colonnade strips — huge visual grounding even with GTAO turned off on mobile!

---

## 7. ReSTIR DI — Spatiotemporal Reservoir Resampling (`src/lights-e.ts`, `src/post.ts`)

- **What it solves:** Shading dozens or hundreds of dynamic point lights (96 catenary festoon bulbs) with per-pixel full evaluation blows fragment budgets, while 1-sample stochastic picking is noisy.
- **Bitterli (SIGGRAPH 2020) 2-Pass Half-Res Pipeline (~`0.15 ms` GPU):**
  1. **Pass 1 (RIS + Temporal Reuse):** Draws `M = 8` stratified candidate lights from all 96 bulbs weighted by target luminance $\hat{p}$, keeps 1 survivor in reservoir `(lightIdx, W, M, targetLum)`, then reprojects the previous frame's reservoir via screen-space `velocity` with depth/normal disocclusion rejection and caps history at `M ≤ 20`.
  2. **Pass 2 (Spatial Reuse + 1-Sample Final Shade):** Merges `4` depth/normal-bilateral neighbor reservoirs and evaluates **1 single light sample per pixel** (with Decima `N·H Newton` representative-point specular!), converging cleanly across all 96 bulbs. Inspect via `Show → ReSTIR reservoirs`.

---

## 8. Virtual Shadow Maps — UE5-Style Paged Clipmap Atlas (`src/vsm-pages.ts`, `src/post.ts`)

- **Architecture:** `4` nested clipmap tiers (`3.5 / 8.2 / 19 / 43 cm/texel`) × `2×2` pages = **16 cached `512×512` pages** packed into a single `2048×2048` HalfFloat RenderTarget atlas (`Shadow maps → virtual (paged)` + `Show → VSM shadow pages`).
- **Zero Steady-State Cost:** Pages are cached in light space and only re-rendered when the camera scrolls across a page boundary or the sun moves (`0` shadow draws/frame at steady state!).
- **Critical WebGPU Detail:** Because WebGPU `loadOp: 'clear'` ignores scissor rectangles, each dirty tile sets `renderer.autoClear = false`, enables `rt.scissorTest = true` on its `512×512` sub-tile, clears depth with a far-plane `clearQuad` (`AlwaysDepth`, `depthWrite = true`), and renders shadow casters into the tile using `positionWorld` in the depth material. Sampled in post with a rotated 5-tap Poisson PCF kernel.
