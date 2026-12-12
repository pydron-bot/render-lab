# 01 — WebGPU, TSL & Cross-Backend Engine Architecture

> **Reference files:** [`src/shaderfx.ts`](../../src/shaderfx.ts), [`src/compute-gpu.ts`](../../src/compute-gpu.ts), [`src/gpu-leaks.ts`](../../src/gpu-leaks.ts), [`src/main.ts`](../../src/main.ts), [`src/post.ts`](../../src/post.ts)

Render Lab runs on Three.js `WebGPURenderer` + **TSL (Three Shading Language)** with a zero-fork automatic **WebGL 2 fallback** (`?backend=webgl`). Building a single shader codebase that compiles cleanly to both **WGSL** and **GLSL ES 3.00** — and survives desktop NVIDIA/AMD/Intel as well as iOS/iPadOS Safari — taught us a clear set of architectural patterns and hard rules.

---

## 1. Unified WebGPU + WebGL 2 Architecture

### Backend Selection & Feature Detection
- Initialize `new THREE.WebGPURenderer({ antialias: false, forceWebGL, requiredLimits })` and `await renderer.init()`.
- Always query actual hardware limits from `navigator.gpu.requestAdapter()` before creating the renderer:
  - Request up to `32` for `maxSampledTexturesPerShaderStage` and `maxSamplersPerShaderStage`, clamped to `adapter.limits` (WebGPU's unrequested default is `16`, and NVIDIA Vulkan/D3D12 hardware caps `maxSamplersPerShaderStage` at `16` even when sampled textures allow `32–48`).
  - Gate WebGPU-only compute passes on `const isWebGPU = !renderer.backend.isWebGLBackend` **and** disable heavy compute queues on iOS/iPadOS Safari WebGPU where storage-buffer + nested command-encoder edge cases are still brittle.
- **2D Tiled Atlases Beat 3D Render Targets for Portability:**
  - WebGL 2 cannot easily render to 3D texture slices through standard TSL `PassNode`s, whereas packing a `64×36×32` 3D froxel volume into a `512×144` (`8×4` tile) `RGBA16F` 2D render target works identically on both WebGPU and WebGL 2 with zero code forks (`src/froxels.ts`).
  - Read-only procedural 3D volumes (`64³` and `32³` `Data3DTexture` in `src/clouds.ts`) work cleanly on both backends.
- **NDC Depth Reconstruction:**
  - Never hardcode WebGL `[-1, 1]` vs WebGPU `[0, 1]` clip-space Z formulas in post shaders. Always use TSL's `getViewPosition(uv, depth, invProj)` — Three handles the backend Z convention automatically.

---

## 2. Composable Shader Feature Layer (`src/shaderfx.ts`)

Inspired by **Frostbite's Serac** (Taylor, SIGGRAPH 2024 — [paper notes](../papers/frostbite-serac-shader-authoring-taylor.md)).

### The Pattern
Instead of copy-pasting monolithic shaders or fragile `onBeforeCompile` string patches, every material owns an ordered list of composable **features**. Each feature transforms one or more standard node-material slots:

```text
positionNode → colorNode → normalNode → roughnessNode → metalnessNode → aoNode → emissiveNode → outputNode
```

Each slot is a pure reducer chain: `slot(prevNode, ctx) => nextNode`.
- Adding or removing a feature by `id` rebuilds the material's slots from its pristine base nodes, so toggling off wetness, mud deformation, caustics, snow cover, or world AO leaves **zero residual shader code**.
- Shared helpers (`fxNoise`, `fxHash`, world-space projections) are defined once in `src/shaderfx.ts` so every material emits identical noise/utility functions.
- **Live Shader Introspection & Data-Driven Presets (`src/fxpanel.ts`, `src/features.ts`):** `fxpanel.ts` lists every active slot on every material and dumps the generated WGSL/GLSL on demand (invaluable for debugging uniform bloat and sampler counts), while `features.ts` centralizes every toggle's metadata, preset defaults (`Phone` → `Ultra`), and cost notes in one schema so UI, URL switches, diagnostics, and benchmarks never drift out of sync.
- **Porting tip:** In any engine (Three TSL, Unity Shader Graph, Unreal Material Functions, Bevy WGSL), keep world-space environmental modifiers (wetness darkening, rain ripples, snow deposition, caustics, top-down world AO) as **orthogonal stackable layers** attached to materials via a registry rather than hardcoding them into every asset's material.

---

## 3. Solving the 16-Sampler WebGPU Hardware Wall

This is the #1 silent killer of complex PBR scenes on WebGPU (especially NVIDIA Vulkan/D3D12 where `maxSamplersPerShaderStage = 16` is a hard hardware ceiling):

- A single lit PBR material with 4-cascade CSM + baked point-light shadows + PMREM env map + detail/biome textures easily hits **18–22 samplers**, causing WebGPU to silently drop the render pipeline (whole terrain/plaza disappears!).

### Three Rules That Permanently Solve It
1. **Pack Multi-Layer Surface Textures into `THREE.DataArrayTexture`s:**
   - Terrain's 4 biomes (grass, alpine, sand, rock) pack into just **3 array textures** (`albedo`, `normal`, `HRA`) instead of 12 separate `DataTexture`s (`src/pbr-textures.ts`, `src/surface.ts`).
   - Sample array layers with explicit derivatives to stay WGSL-uniformity safe:
     ```ts
     texture(arrayTex, uv).depth(int(layer)).grad(dx, dy)
     ```
2. **Pack Utility Maps into Channels (`HRA`):**
   - Never spend 3 samplers on Height, AO, and Roughness separately. Pack `R = height/reveal`, `G = cavity micro-AO`, `B = roughness` into one linear RGBA texture.
3. **Evaluate Exotic Lights & Screen Effects in Post-Pass (Zero Samplers on Scene Meshes):**
   - Area lights (`LTC` pavilion window + neon ring), 96-bulb clustered/stochastic festoon lights, long-range terrain horizon shadows, contact shadows, and Burley SSS all run in `src/post.ts` over the G-buffer / scene colour + depth + normals.
   - Result: scene materials stay well under 16 samplers even on `Ultra` with 4-cascade CSM + baked point shadows.
4. **Cap Active Point-Light Shadows Dynamically:**
   - Compute available shadow budget from `Math.min(limits.maxSampledTexturesPerShaderStage, limits.maxSamplersPerShaderStage)` before enabling simultaneous live/baked point shadow maps.

---

## 4. WebGPU Compute Queue Patterns (`src/compute-gpu.ts`)

Render Lab uses `Fn(...).compute(count)` on WebGPU (with automatic silent skip on WebGL 2 and iOS/iPadOS Safari) for three production patterns:

1. **Compute Particle Simulation + GPU Frustum Culling (`ComputeSwarm`):**
   - `4,096` particles stored in `StorageInstancedBufferAttribute`s (`posAge`, `velMeta`, `renderPosScale`).
   - One compute dispatch advects every particle through the wind field + campfire updraft **and** tests each particle against the 6 camera frustum planes; culled particles write `scale = 0` so vertex shaders collapse them without CPU readback.
2. **Compute Probe Radiance Evaluation (`ComputeProbePass`):**
   - `Fn(...).compute(192)` evaluates the analytic Global SDF direct + bounce radiance across all `8×3×8` GI probes in parallel on the GPU compute queue.
3. **Progressive QMC Compute Path Tracer (`ComputePathTracer`):**
   - Writes an `RGBA16F` `StorageTexture` via `textureStore(tex, uvec2(x, y), rgba)` using Owen/R2 quasi-Monte Carlo progressive accumulation (resetting `frameIndex` on camera/sun change).
   - Serves as an in-engine **ground-truth reference oracle** (split-screen wipe against real-time PBR + white furnace verification!).

---

## 5. Hard-Won WebGPU / TSL / Three r186 Pitfalls Checklist

Copy this checklist into any Three.js WebGPU project — every single item below caused a real crash, black screen, or silent pipeline drop during Render Lab's development:

| Trap | What Breaks | Permanent Fix |
| --- | --- | --- |
| **Nested `TempNode.updateBefore()` render passes on iPadOS Safari** | 5–6 levels of nested `renderer.render()` inside `updateBefore()` triggers `RangeError: Range consisting of offset and length are out of bounds` in `GPUCommandEncoder.finish()`. | Call offscreen pre-pass renders (`froxelNode.render(renderer)`, wave cascades, wakes, caustics) at **nesting depth 0** in the frame loop *before* `renderPipeline.render()`. |
| **Resizing after `rebuildPost()`** | Switching presets that change `renderScale` then rebuilding post targets before `setSize()` leaves mismatched target dimensions. | Always call `renderer.setPixelRatio()` + `renderer.setSize()` **before** `rebuildPost()`. |
| **`MeshBasicNodeMaterial.lights` defaults to `true`** | Using `MeshBasicNodeMaterial` as a depth-only `overrideMaterial` attaches `lightsNode` and triggers live shadow-map re-renders! | Always set `mat.lights = false` on unlit/override materials **and** wrap every secondary camera pass (`prePass`, `mirror`, `probe`, `volShadow`) in `holdShadows(scene)`. |
| **Mutating `light.shadow.mapSize` at runtime** | Destroys the bound WebGPU `PointShadowDepthTexture` out from under cached render contexts → `Destroyed texture` validation error. | Keep fixed `512²` lamp shadow maps; use `shadowLod` for update cadence (`1 / 4 / 12` frames) instead of resizing. |
| **Switching `shadowMap.type` or toggling CSM** | `ShadowNode._reset()` frees old textures while secondary passes (`mirror`, `probe`) still hold cached `RenderObject` bind groups pointing to them. | Call `flushAllRenderObjects()` whenever `shadowMap.type` or CSM changes. |
| **Custom `NodeMaterial.fragmentNode` under TAA MRT** | Sky/background meshes using `fragmentNode` fail to emit `targets[1]` (`velocity`) → pipeline drop on Ultra. | Use `MeshBasicNodeMaterial` (`lights = false`, `colorNode = ...`) so Three auto-emits MRT `velocity`. |
| **WGSL `smoothstep(hi, lo, x)` & `pow(neg, n)`** | Valid in GLSL, produces `NaN` in WGSL! | Always enforce `edge0 < edge1` (invert via `float(1).sub(smoothstep(lo, hi, x))`) and `max(base, 0.0001)` before `pow`. |
| **WGSL static uniformity (`Discard` / `If` + `texture()`)** | Calling `Discard()` in `colorNode` before `normalNode` samples a texture with implicit derivatives fails WGSL compile. | Use `.level(0)` or `.grad(dFdx(uv), dFdy(uv))` on color textures after `Discard`, or `texture3DLevel(..., float(0))`. |
| **WebGL 2 `DepthTexture.level(0)`** | `GLSLNodeBuilder` emits `textureLod` (`vec4`) into a `float` variable → compile error on WebGL 2. | Sample depth as `depthTex.sample(uv).r` in uniform control flow, never `.level(0)`. |
| **`normalWorld` inside custom material `If` blocks** | `normalWorld` lazily pulls `material.normalNode` inside the branch, leaving shared `normalView` uninitialized outside. | Use `normalWorldGeometry` inside custom material slots; keep helper functions like `applySpecularAa()` **branchless** (also avoids WebGL 2 `GLSLNodeBuilder` `addToStack` crashes). |
| **`select(cond, expensiveA, cheapB)`** | Both WGSL and GLSL evaluate **both** arguments before selecting! | Use `If(cond, () => { ... })` inside `Fn(...)` to actually skip expensive ALU/loops. |
| **Dynamic per-instance attributes** | `instancedBufferAttribute(attr, 'vec4')` wraps the array in a static `InterleavedBuffer` that ignores per-frame `attr.needsUpdate = true`. | Attach `geo.setAttribute('aFoo', attr)` and read via `attribute('aFoo', 'vec4')`. |
| **Sub-tile `RenderTarget` rendering** | `renderer.setViewport()` is ignored by Three r186 `WebGPURenderer` during `render()` to a target. | Set `rt.viewport`, `rt.scissor`, and `rt.scissorTest = true` (top-down coordinates on both backends). |
| **Three r186 GPU & JS memory leaks (`src/gpu-leaks.ts`)** | `ViewportTextureNode` leaks screen-copy GPU textures per disposed RT; `PointShadowNode`'s `pointShadowFilter` captures the entire 2 MB `NodeBuilder` per material (~1.5 GB heap leak!); `CSMShadowNode` creates per-material UBO names preventing shader sharing (~95 wasted compiles per rebuild). | Import `src/gpu-leaks.ts` at startup and register every dynamically created RT/material/node in `buildPost()` with `own(...)` for deterministic disposal. |
| **Circular-import TDZ** | Modules imported by `world.ts` calling `heightAt()` or `PLAZA_TOP` at module top level crash with `ReferenceError` TDZ. | Compute world placements inside `build*()` functions, never at top level. |
| **WebGPU `loadOp: 'clear'` ignores scissor rects** | Calling `renderer.render()` with `autoClear = true` on a scissored sub-tile of a shared RenderTarget atlas (like VSM shadow pages) wipes the **entire** atlas! | Set `renderer.autoClear = false` and clear the scissored sub-tile by drawing a full-screen far-plane `clearQuad` (`depthFunc = AlwaysDepth`, `depthWrite = true`) before rendering the tile's geometry (`src/vsm-pages.ts`). |
| **TSL lazy `.toVar()` scoping inside `If` / `Loop`** | `const acc = float(0).toVar()` is lazily emitted at its *first use* — if first referenced inside a nested `If` or `Loop`, TSL can emit the `var` declaration inside that inner scope (resetting it every iteration or reading `0` outside!). | Always write an explicit top-level `acc.assign(0)` immediately after `.toVar()`, and never call `.toVar().addAssign()` on the return value of an inline `Fn()()` containing `If` blocks — use a pure expression (`a.add(b)`). |
| **WebGPU Compute `uint` arithmetic** | `instanceIndex` in compute kernels is `uint`; mixing bare JS numbers in division/subtraction/comparisons can miscompile or underflow in WGSL. | Use explicit `uint(floor(float(idx).div(N)))` and `uint(1)` for index arithmetic (`src/cloth.ts`). |
| **Three r186 `LensflareMesh` + sub-res TAAU RT crash** | `LensflareMesh.onBeforeRender` multiplies `getViewport()` by `pixelRatio` even when rendering into a `0.9×` TAAU offscreen RenderTarget, causing its `16×16` `CopyTextureToTexture` to exceed RT bounds when the sun nears the screen edge. | Wrap `flare.onBeforeRender` (`src/world.ts`) to check both top-origin and bottom-origin projected sun coordinates against `[2, rt.width - 18]` / `[2, rt.height - 18]` whenever `renderer.getRenderTarget()` is non-null. |

---

## 7. Stackless Preorder SAH Triangle BVH in WebGPU Compute (`src/bvh-rt.ts`, `src/compute-gpu.ts`)

- **What it solves:** Replaces analytic proxy spheres in the progressive Monte Carlo path tracer with real triangle-mesh ray tracing across the plaza colonnade, pedestals, benches, pavilion, clearcoat torus knot, emissive neon ring, and banners (~2,600 triangles, built in `< 6 ms` on CPU).
- **8-Bin SAH + Stackless Preorder DFS Layout:**
  - Each internal node stores `nodeMin.xyz`, `nodeMax.xyz`, `nodeMin.w = -1`, and `nodeMax.w = missNext` (the preorder subtree exit index).
  - Each leaf node stores `nodeMin.w = triStart` and `nodeMax.w = triCount` (`≤ 4` triangles).
  - During traversal (zero per-thread stack memory!), a bounding-box **hit** advances `curNode += 1` (descending left child or testing leaf triangles via Möller-Trumbore), while a **miss** jumps straight to `curNode = missNext`!
- **Dual-Backend Parity:** Uploads node & triangle arrays to `StorageBufferAttribute`s on WebGPU Compute (`147,456` threads/frame) and falls back automatically to `RGBA32F` `DataTexture`s (`texelFetch`) in WebGL 2 fragment mode — verified pixel-identical including `Show → BVH traversal` step-count heat maps.

---

## 8. GPU-Compressed KTX2 BC7 / ASTC / ETC2 Texture Arrays (`src/pbr-textures.ts`)

- **What it solves:** Uncompressed `RGBA8` `DataArrayTexture`s consume `4×` more VRAM and texture-cache bandwidth than native hardware block compression.
- **How it works:** Pre-transcode seamless `512²` PBR albedo & normal/roughness/AO atlases into `.ktx2` (`UASTC`), transcode at load time via `KTX2Loader` directly into GPU-native **BC7** (desktop), **ASTC 4×4** (Apple Silicon / iOS / Android), or **ETC2** into `THREE.CompressedArrayTexture`s, with seamless fallback to WebP + Scharr derivation if transcoder assets are absent.
