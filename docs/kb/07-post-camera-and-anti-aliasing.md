# 07 — Post-Processing, Camera Optics & Anti-Aliasing

> **Reference files:** [`src/post.ts`](../../src/post.ts), [`src/history.ts`](../../src/history.ts), [`src/bluenoise.ts`](../../src/bluenoise.ts), [`src/bloom.ts`](../../src/bloom.ts), [`src/camera-i.ts`](../../src/camera-i.ts), [`src/perf-h.ts`](../../src/perf-h.ts)
> **Key papers:** [CoD:AW Bloom](../RDR2.md) · [Uncharted 4 TAA](../papers/temporal-aa-uncharted4-xu.md) · [UE4 Bokeh DoF](../papers/ue4-bokeh-dof-abadie.md) · [FSR 1](../papers/fsr1-upscaling-unity-lottes-garcia.md) · [Drobot Software VRS](../papers/software-vrs-cod-drobot.md) · [Ghost of Tsushima](../papers/ghost-of-tsushima-lighting-patry.md)

Post-processing is where render budgets are most easily wasted through accidental full-resolution copies (`RTTNode` / `convertToTexture`). Render Lab's `src/post.ts` shows how to keep a 15-stage AAA post pipeline fast, leak-free, and rock-solid on both WebGPU and WebGL 2.

---

## 1. Master `RenderPipeline` Topology & RTT Budgeting (`src/post.ts`)

### Execution Order
```text
[Depth-0 Pre-Passes before RenderPipeline.render()]
  Water cascades (4×256²) → Wake ping-pong (256²) → Caustics (512²) →
  Cloud shadow map → Froxel Fog injectRT + accumRT (512×144) →
  Probe face (1/frame) + PMREM (paced) → VolShadow depth map

[Main RenderPipeline]
  1. prePass (normals + depth; or depth-only; SKIPPED on Phone/Low Mobile Bandwidth Mode!)
  2. Hi-Z 5-level depth pyramid (when SSR or SSGI active)
  3. scenePass (MRT { output, velocity } when TAA/MotionBlur active; MSAA 4× when selected)
  4. Screen-space lighting & AO:
       • GTAONode + BilateralAoNode (NaN-guarded, 30–60 m fade, lakebed mask)
       • ScreenSpaceGiNode (half-res SSGI + SDF/probe fallback + bilateral denoise)
       • RefinedSSRNode (reads sceneColor directly — 0 extra RTT copy!)
       • ContactShadowsNode (isolated half-res TempNode)
       • Area lights + 96-bulb Festoon clustering + Long-range terrain shadows
  5. Volumetric & Atmosphere Composite:
       • VolumetricCloudsNode (quarter-res checkerboard + half-res temporal reprojection)
       • FroxelFogNode (2-tap trilinear atlas sample) + VolumetricLightNode (0.38× when froxels on)
       • GodRaysNode (isolated half-res radial blur) + Underwater optics
  6. Character SSS:
       • BurleySssNode (21-tap depth-edge bilateral, samples scenePass output directly!)
  7. Anti-Aliasing & Reconstruction:
       • TRAANode (temporal AA using MRT velocity) | SoftwareVrsNode
  8. Physical Camera & Bloom:
       • Motion blur → Cinematic Bokeh DoF → EnergyBloomNode (7-mip CoD:AW)
  9. Colour & Display:
       • LocalTonemapNode (reuses EnergyBloomNode's source texture — 0 extra RTT copy!)
       • Working colour space + Bradford White Balance + Tone Map (AgX / ACES / Reinhard)
       • Grade + Lens (vignette, grain, chromatic aberration) → SMAA / FXAA → FSR 1 (EASU + RCAS)
```

### Four Golden Rules for Post Chains
1. **Hunt Down Every `convertToTexture` (`RTTNode`):** Each unintended full-res copy costs `0.5–2.0 ms` GPU on 4K/ultrawide displays. Let `RefinedSSRNode` and `BurleySssNode` read `scenePass` directly, and let `LocalTonemapNode` reuse `EnergyBloomNode.getSourceTextureNode()`.
2. **Never Feed an Un-Baked Expression to Two Consumers:** Writing `add(color, bloom(color))` where `color` is an un-baked fog+lighting node tree forces TSL to run the entire lighting+fog shader **twice** per pixel!
3. **Isolate Multi-Tap Depth Marches into Half-Res `TempNode`s:** Never put a `Loop` sampling `depthOf().sample(uv)` directly inside the final post output shader (`GodRaysNode`, `ContactShadowsNode`, `VolumetricCloudsNode` each own their own half-res `RenderTarget`).
4. **Never Call `rebuildPost()` on Window Resize or Dynamic Resolution Steps:** Three's `PassNode`s auto-resize to `getDrawingBufferSize()`; batch multi-setting changes (`applyAll()`) into one rebuild and register every RT/material/node with `own(...)` for clean disposal.

---

## 2. Shared Temporal Infrastructure (`src/history.ts`, `src/bluenoise.ts`)

- **`64×64` Blue Noise (`src/bluenoise.ts`):** Pre-generated via void-and-cluster (`scripts/bluenoise.mjs`). Offsetting ray-march starts (clouds, volumetrics, SSGI, GTAO) with blue noise + golden-ratio frame offset (`fract(bn + frame * 0.6180339)`) pushes noise into high frequencies that temporal accumulation erases in 2–4 frames.
- **`TemporalHistory` (`src/history.ts`):**
  - Reprojects previous-frame world positions using `prevViewProj`, computes a `3×3` neighbourhood colour AABB (`μ ± γ·σ`), clamps history via **variance clipping** to kill ghosting, and blends with exponential hysteresis (`α ≈ 0.08–0.15`).
  - Pairs with a shared **4-tap depth-aware bilateral upsampler** so half-res volumetrics, clouds, and GI composite cleanly across sharp silhouettes without edge halos.

---

## 3. Energy-Conserving Bloom (`src/bloom.ts`, CoD: Advanced Warfare)

- **Why threshold bloom looks dated:** Hard luminance thresholds (`lum > 1.0`) pop on/off as the camera moves and cause harsh shimmering around specular highlights.
- **7-Mip Dual-Filter Chain:**
  - **Downsample (`7` half-size levels):** 13-tap overlapping box filter. Level 0 uses **Karis averaging** (weighting each sub-quad by `1 / (1 + lum)`) to crush single-pixel HDR fireflies before they bloom into giant flickering blocks!
  - **Upsample:** `3×3` tent filter added progressively back up the pyramid, mixed into the final HDR image at `~6%`.
  - **HDR Range Rule:** Raise the pre-bloom HDR clamp from `3 → 60` so true emitters (lamp bulbs, neon, sun glints) carry 10–50× more energy than sunlit walls and bloom naturally with zero threshold!

---

## 4. Physical Camera, Local Tonemapping & Colour Pipeline (`src/camera-i.ts`, `src/atmosphere.ts`)

1. **Cinematic Physical Bokeh DoF (`CinematicDofNode`):**
   - Computes true physical **Circle of Confusion (CoC)** from focal length, f-stop, and focus distance (with live sailboat focus tracking!).
   - Separates near-field (foreground) and far-field (background) layers so in-focus objects never bleed onto distant blurred backgrounds, renders procedural **polygonal aperture blades (`5–8` sides or circular)**, and scatters bright specular highlights cleanly.
2. **Ghost of Tsushima Local Tonemapping (`LocalTonemapNode`):**
   - Decomposes log-luminance `I = log2(lum)` into a smooth **base layer** `B` (separable bilateral/Gaussian blur) and high-frequency **detail layer** `I - B`:
     $$I_{\text{out}} = c \cdot (B - M) + d \cdot (I - B) + M$$
   - Compresses macro contrast `c < 1` while preserving micro detail `d ≥ 1`, letting players see carved stone detail inside dark colonnade shadows *and* sunlit clouds simultaneously without washing out the image.
3. **Working Colour Space & Bradford White Balance:**
   - Supports tone mapping in `Rec.709`, `ACEScg` (wider primaries prevent bright oranges/reds from skewing yellow at high luminance), or `Ghost custom`, preceded by a physically accurate **Bradford Chromatic Adaptation Transform (CAT)** from `3200 K` (tungsten) to `10000 K` (shade).
4. **Tone Mappers & Eye Adaptation:**
   - **`AgX`** is the recommended default (smooth highlight desaturation toward white without hue shifts — vastly cleaner sunsets and neon than raw `ACESFilmic` or `Reinhard`).
   - Physical EV-in → EV-out auto-exposure smoothly adapts between sunlit plaza and shadowed night scenes.

---

## 5. Anti-Aliasing, FSR 1 Upscaling & Software VRS

| Technique | Best Use Case | Trade-offs & Pitfalls |
| --- | --- | --- |
| **FXAA** | Mobile / Phone / iGPU | Cheapest (`~0.1 ms`), zero ghosting; softens fine textures slightly. |
| **SMAA** | Crisp desktop (Medium/High) | Sharp edges, zero temporal ghosting (`3` tiny passes, `~0.1–0.3 ms`); misses sub-pixel specular flicker without Specular AA. |
| **MSAA 4×** | Geometric edges, non-deferred scenes | Crystal-clear geometry edges; **warning:** cannot sample `scenePass` `DepthTexture` in post when `samples = 4` (must use non-MSAA `prePass` depth). |
| **TAA (`TRAANode`) & TAAU (`TAAU (temporal)`)** | Photorealistic Ultra (foliage, specular, sub-pixel detail + 2× GPU fill-rate savings) | Best temporal stability; **TAAU** renders `scenePass` + `prePass` at `0.85–0.90×` (`resolutionScale`) while `TRAANode` accumulates and reconstructs at native `1.0×` canvas resolution via Halton jitter + velocity reprojection! Requires MRT `velocity` on every mesh (including sky!) and a sub-res RT bounds guard on `LensflareMesh`. |
| **FSR 1 (`Fsr1Node`)** | Running `0.70–0.85×` render scale on mobile/iGPU | **EASU** (directional Lanczos deringed upsample) + **RCAS** (5-tap contrast-adaptive sharpening) recovers surprising sharpness over bilinear upscaling at tiny cost. |
| **Software VRS (`SoftwareVrsNode`, `src/perf-h.ts`)** | Demonstrating Drobot's visibility/shading-rate decoupling | Classifies pixels via **Weber-Fechner contrast** + depth/normal edges into `1×1 / 2×1 / 1×2 / 2×2` rates with `edge search`, `deblock`, or `duplicate` reconstruction. |

### Hardening Three's `GTAONode` (Critical Fix!)
- Three's built-in `GTAONode.js` calls `acos(cosHorizons)` without clamping to `[-1, 1]`. At far/grazing depths (`> 50 m`), 24-bit depth quantization produces `cos > 1 → NaN → 0.0` (giant black void across hills and lake!).
- Always wrap `GTAONode` in a `BilateralAoNode` that applies a finite guard (`v == v`), a `[0.18, 1.0]` floor, a smooth `30–60 m` distance fade (handing macro occlusion to baked `worldAo`), and a water-surface mask below `WATER_Y`.
