# Plans

Index of Render Lab's feature plans. Each plan lists its source, what is done (with the version it shipped in) and what is next. Shipped changes are logged in [CHANGELOG.md](../CHANGELOG.md).

| Plan | Source | Status |
| --- | --- | --- |
| [RDR2](RDR2.md) | Red Dead Redemption 2 frame study | Batches 1 (v0.3.0) and 2 (v0.4.0) done; three candidates unscheduled |
| [WebGPU](WEBGPU.md) | Port to `WebGPURenderer` + TSL (WebGL 2 fallback built in) | ✅ Done (v0.6.0) — all 5 stages shipped, legacy GLSL removed, benchmark mode & perf pass included |
| [Nature](NATURE.md) | 29 SIGGRAPH talks summarised in [papers](papers/README.md), plus HZD, Ghost of Tsushima, Crytek | 0 foundations done (v0.5.0); ✅ Batch A complete (v0.7.0–v0.9.1); ✅ Batch B foliage, wind, octahedral impostors, smooth LOD & hero cluster-LOD cliff complete (v0.10.0); ✅ Batch C volumetric clouds complete (v0.11.0); ✅ Batch D complete (v0.12.0–v0.13.0); ✅ Batch E complete (v0.14.0); ✅ Batch G materials, multiscattering, Substrate layers, Character Corner, Burley SSS, Marschner fur & Specular AA complete (v0.15.0; next: Batch F indirect light or Batch H/I). Batches: A water + boat + SSR fix, B foliage + smooth LOD, C volumetric clouds, D surface detail, E atmosphere and lights, F indirect light, G materials, H performance |

## WebGPU / TSL performance guardrails

Lessons from the v0.6.0 port and real-GPU profiling (before tuning, Ultra was CPU-bound at 39 fps / 23.5 ms CPU / ~903 draws; after fixing these traps, 60 fps locked / 10.4 ms CPU / 219 draws / 6.6 ms GPU). Follow these rules on every new batch:

1. **Treat draw calls as a hard budget.** `WebGPURenderer` carries higher per-draw JS cost (~20–35 µs/draw in lit passes) than `WebGLRenderer`, and every layer-0 mesh is multiplied across 5–7 passes (scene, pre-pass, water mirror, volumetric sun map, CSM cascades, probe).
   - Merge static meshes sharing a material (`mergeGeometries`).
   - Keep `InstancedMesh` chunking coarse (e.g. grass uses 24 m chunks → ~18–20 meshes, not 8 m → ~150).
   - Hide secondary-pass clutter (grass, particles, sprites, small props) in `world.notInMirror`, `VolShadow` (`volHide`), and `probe` (`hide`).
2. **Hold shadows on every secondary camera — and watch `MeshBasicNodeMaterial`.**
   - Three's `ShadowNode.updateBefore` caches per `(camera, frameId)`. Any render using a different camera (`prePass`, `WaterMesh` mirror, `VolShadow`, `probe`, or any new reflection/caustics pass) will re-render every live shadow map unless wrapped in `holdShadows(scene)` from `src/world.ts`.
   - **Three r186 trap:** `MeshBasicNodeMaterial` sets `this.lights = true` by default, which attaches `lightsNode` and triggers live shadow passes even when used as a depth-only `overrideMaterial`. Always set `mat.lights = false` on depth/override materials **and** wrap the pass in `holdShadows(scene)`.
   - Reuse `holdShadows(scene)` instead of calling `scene.traverse()` every frame.
3. **Use half-res for ray-marches, pre-bake static maps, and guard expensive branches properly.**
   - Screen-space/ray-marched effects (`SSRNode`, `GTAONode`, volumetrics, clouds, GI) should run at `resolutionScale = 0.5` (or lower) with bilateral/depth-aware upsampling or denoising.
   - Preserve early-outs (e.g. `SSRNode` discards when `metalness <= 0.0` — never put a non-zero floor on dry surfaces).
   - **Never use `select()` to skip expensive TSL work** — WGSL/GLSL evaluates both arguments. Use `If(...)` for feature toggles and distance cutoffs, and keep implicit-derivative `texture()` calls outside non-uniform `If` blocks **and never after `Discard(...)` in another slot** (e.g. `colorNode` calling `Discard` before `normalNode` samples a texture fails WGSL static uniformity — use `.level(0)` or `.grad(gx, gy)` on colour textures, or `texture3DLevel(..., float(0))` on 3D textures). **WebGL 2 trap:** never call `.level(float(0))` on a `DepthTexture` (`PassTextureNode` for `'depth'`) — `GLSLNodeBuilder` emits `textureLod` (`vec4`) into a `float` variable and fails shader compile; sample depth as `depthTex.sample(uv).r` in uniform control flow instead.
   - **Dynamic per-instance TSL attributes:** attach `InstancedBufferAttribute` to the geometry (`geo.setAttribute('aFoo', attr)`) and read it with `attribute('aFoo', 'vec4')`, NOT `instancedBufferAttribute(attr, 'vec4')` — Three r186's `instancedBufferAttribute` wraps the array in a private `StaticDrawUsage` `InterleavedBuffer` that ignores per-frame `attr.needsUpdate = true`.
   - **WebGPU 16-sampler / 16-texture baseline limit & `DataArrayTexture`s:** WebGPU defaults to `16` for both `maxSampledTexturesPerShaderStage` and `maxSamplersPerShaderStage` (and NVIDIA Vulkan/D3D12 caps `maxSamplersPerShaderStage` at `16` even when `maxSampledTexturesPerShaderStage` is `32–48`!). `main.ts` requests up to 32 from `adapter.limits` via `requiredLimits` and caps simultaneous shadow-casting point lamps based on `min(maxSampledTextures, maxSamplers)`. Always pack multi-layer materials into `THREE.DataArrayTexture`s sampled via `texture(arr, uv).depth(int(layer)).grad(dx, dy)` so `terrain` and `plaza` stay under 16 total samplers with CSM active.
   - **TSL `normalWorld` recursion & WGSL `NaN` traps:** inside custom `colorNode` / `normalNode` / triplanar helpers, always use `normalWorldGeometry` (the raw vertex normal), NEVER `normalWorld` (which pulls `material.normalNode` on demand — if read inside an `If`, Three emits `normalView` and shared vars *inside* that branch, leaving them uninitialized `0` outside!). Keep all `If`/`Else`/`Loop` and `.assign()` strictly inside `Fn(() => ...)` returning a single node; never pass `edge0 >= edge1` to `smoothstep()` or a negative base to `pow(x, n)` (both produce `NaN` in WGSL).
   - **Sub-tile `RenderTarget` rendering:** Three r186 `WebGPURenderer` reads sub-tile viewport/scissor from `rt.viewport` / `rt.scissor` / `rt.scissorTest` (top-down on both WebGPU and WebGL 2), not `renderer.setViewport()`. Never pass `RenderTargetTexture`s through `anisotropy`/`mipmaps` `needsUpdate` loops.
   - Pre-bake static multi-tap lookups into a 2D map once at startup (like `src/topdown.ts`: 29 taps → 1 tap/pixel) and dispose temporary bake targets asynchronously (`setTimeout`) after the GPU submit finishes so WebGPU doesn't report a destroyed texture in use.
4. **Keep the post pipeline lean and leak-free.**
   - Never call `rebuildPost()` on `resize()` or dynamic resolution steps (`PassNode` and display nodes auto-resize via `getDrawingBufferSize()`); batch multi-setting updates (`applyAll`) into a single rebuild.
   - Avoid duplicate full-res copies (`convertToTexture`) and never feed an un-baked multi-step TSL expression into two consumers (e.g. `bloom(color)` + `color.add(bloom)` would run fog + god rays twice). If a `TempNode` skips a copy by reading an upstream `PassTextureNode` directly, sample that `PassTextureNode` inside its first `quad.render()` in `updateBefore()` so three runs the upstream pass first.
   - Keep `prePass` on an unlit depth-only `overrideMaterial` whenever neither normals nor SSR are needed.
   - Register every render target, material and node created in `buildPost()` with `own(...)` so `dispose()` and `dropRenderObjects()` free them cleanly; keep `src/gpu-leaks.ts` imported.
5. **Verify every batch across all 5 presets (errors + visual inspection) with Diagnostics and Benchmark mode before shipping.**
   - Before committing/tagging any new version, exercise **all 5 quality presets** (`Phone`, `Low`, `Medium`, `High`, `Ultra`) on hardware WebGPU (plus WebGL 2 fallback parity), capture a screenshot of each preset (plus close-up shots of any newly changed features), **visually inspect every screenshot**, and confirm **0 console / WebGPU validation errors**, no visual regressions, and no dropped pipelines (especially `Ultra` with `csm` + `all lamps, baked`/`live`).
   - Check `?diag` on real hardware (CPU vs GPU split, per-pass draw counts, and `pipelines (+0)` steady state — watch for surprise shadow passes or unintended `RTTNode` copies).
   - Run `?bench` (desktop, `?bench=Phone` on mobile, `?backend=webgl&bench` for fallback parity) and use **Save baseline** before/after to track `Δ fps`, `Δ cpu`, `Δ gpu`, and `Δ draws`.

## Adding a plan

Make `docs/<NAME>.md` with a source link, a table of techniques against Render Lab's status (✅ shipped with version, ⏳ planned, 💡 candidate), batches, and what is not worth porting. Then add a row here.
