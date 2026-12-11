# HypeHype Mobile Rendering Architecture

**Source:** Sebastian Aaltonen (HypeHype), SIGGRAPH 2023 (Los Angeles), *Advances in Real-Time Rendering in Games* course; 30 slides with speaker notes (46 PDF pages). The title is from slide 1. The deck links its references (e.g. the author's OffsetAllocator, https://github.com/sebbbi/OffsetAllocator, and SPIRV-Cross, https://github.com/KhronosGroup/SPIRV-Cross) but gives no link to itself. It covers the first milestone of HypeHype's renderer rewrite: a thin cross-platform graphics API and its Vulkan / Metal / WebGPU / GLES 3 / WebGL 2 backends, designed for low CPU cost per draw on mobile.

## Summary

HypeHype is a mobile game-creation platform (with web, PC and Mac clients) whose games load instantly from a TikTok-style feed. The new renderer aims for Xbox 360 / PS3 quality (PBR, HDR, post) at a **locked 60 fps on mid-tier phones without thermal throttling**. Aaltonen argues that mainstream phones resemble the Xbox 360: slow shared RAM (~20 GB/s on the slide), on-chip render-target storage (tile memory vs. EDRAM), and a fast path for uniform buffers. Because mobile GPUs still handle SSBO-heavy, compute-heavy GPU-driven rendering poorly, **fast traditional CPU draw-call code is still the right approach for mainstream mobile**.

The platform API wraps Vulkan, Metal 2 and WebGPU closely, with WebGL 2 / GLES 3 added because WebGPU coverage was too low. It is built on four rules: no user-land concepts (mesh, material) in the platform layer; zero overhead over hand-written DX12; all data changes kept out of the draw loop; and precreated PSOs and bind groups. Resources live in generational pools with 32-bit handles. Dynamic data is bump-allocated from 128 MB ring heaps (on WebGL 2: 8 MB CPU blocks uploaded with one `glBufferSubData` per render pass). Draws are encoded as a delta-compressed **draw stream**. With those changes, 10,000 draws that each switch mesh and material take 0.85 ms of CPU on an AMD 6800HS and 11–21 ms on $99–$149 Android phones and an iPhone 6s.

## Techniques

### Target hardware and the mobile memory model (slides 3, 5)
- Slide 3: the hardware ranges from ~40 GFLOP/s ($99 Android: PowerVR GE8320, Mali G31, Adreno 505) and ~120 GFLOP/s (common <$200 Android, iPhone 6s, "50% X360/PS3", 720p) up to ~2000 GFLOP/s (iPhone 14 Pro, Android flagships at 1440p, "thermal constrained"). That is a 15x spread on Apple (Metal 2.0) and 50x on Android (Vulkan 1.0). The "majority of mobile phones worldwide" sit at 120–500 GFLOP/s.
- Slide 5, shared rules: prefer uniform data, pack data tightly, **combine passes**, use VS+PS rather than compute. Mobile-specific rules: **minimise varyings** (many phones write VS→PS varyings to main memory), prefer ALU (fp16) over lookups, use (lossy) framebuffer compression, use ASTC.
- On tile memory, overdraw, Z and blending stay on chip. Every **render-target resolve to RAM costs bandwidth**, so the advice is to "minimise the amount of render passes. Doing multiple things at once is the key." Framebuffer compression helps but "doesn't fully solve the problem". Framebuffer fetch reads the previous pixel without a memory round trip.
- Still poor on mobile: SSBO loads compared with UBOs, and compute (no framebuffer compression for compute writes, no wave ops).

### Why not GPU-driven on phones (slide 6)
GPU-driven rendering (Haar & Aaltonen 2015) and Nanite need heavy SSBO loads in the pixel shader (V-buffer: 3 vertices, instance and material data, "over 20 non-uniform memory loads"). On mobile they also suffer from full-screen compute without framebuffer compression, no 64-bit atomics, SampleGrad at ⅛ rate or slower, and patchy wave intrinsics (groupshared memory is emulated on some low-end chips). Ray-tracing-capable phones should improve this.

### Abstraction level and backends (slides 7–9)
- Two milestones: (1) the low-level API and backends, run in parallel with the old code through an `#ifdef` wrapper (200 old files deleted so far); (2) the high-level renderer, which is still to come.
- Backends: Vulkan, Metal 2.0, WebGPU, OpenGL ES 3.0, WebGL 2.0. A single GLSL shader set is cross-compiled with SPIRV-Cross. MoltenVK is used only for debugging, because the **native Metal 2 backend is ~40% faster on the CPU**.
- Removed from the API: transform feedback, strips and fans, geometry shaders, hardware tessellation. Vertex buffers stay, because some mobile shader compilers generate better code with them, and because WebGL 2 needs them.

### Design process and rules (slides 10–14)
- Process: mock user code → hollow API → "performance check" (redesign any call that would need copies, hash lookups or allocations in a backend). Validation-layer errors serve as automated tests.
- **Pitfall:** copying the DX11 API means "emulating the DX11 driver", with fine-grained state, shadow state, PSO and state caching, and a slow software command buffer. The result runs slower than DX11 itself.
- **Right frequency** (slide 13): only culling and drawing are high-frequency. Changing material bindings, shaders or render state is rare. Colour and transform changes affect a small subset of objects. Pay for changes when they happen, not per draw.
- Slide 14: build all PSOs at startup (few variants; runtime builds stutter). Store PSO and material bind-group handles on each object (no hash lookups). Upload persistent data once, then delta-update it; batch-upload dynamic data once per pass, split by frequency. Render targets switch to writable at pass begin and back to sampled at pass end, with **no per-draw state tracking**.

### Resources: generational pools and descriptors (slides 15–19)
- No ref-counted smart pointers (small allocations, atomics, destructor races). Instead: one pool array per type with per-slot generation counters, an O(1) free-list, and **32-bit handles (16-bit index + 16-bit generation)**. Stale handles return null (weak references, no callbacks). Hot draw-loop fields and cold metadata go in separate arrays (SoA).
- Descriptors use C++20 designated initialisers with defaults: no heap allocation or copies.

### Memory: temp and persistent allocators (slide 20)
- **Temp:** a bump allocator over 128 MB heaps kept in a ring. Each heap has one backend buffer, so a "buffer" is just heap index + offset. The allocate call inlines into the caller (pointer bump plus a predictable `if offset >= 128MB` branch). **WebGL 2:** 8 MB CPU blocks, uploaded with **one `glBufferSubData` per render pass**.
- **Persistent:** a two-level segregated-fit (TLSF) offset allocator, O(1) with two `lzcnt`s, used for Vulkan and for Metal placement heaps. It is open-sourced (MIT).

### Bind groups in user land (slide 21)
- A backend that hashes loose bindings into bind groups is "SLOW!" (hashing, random memory access, possible mutexes). Instead users build **immutable bind groups ahead of time** (example: a material with 5 textures plus a value UBO).
- Three user slots ordered by frequency: **0 render-pass globals** (sun, camera, shadow maps), **1 material**, **2 shader-specific**. The fourth slot (Vulkan/WebGPU minimum is 4) holds **dynamic-offset buffers** for bump-allocated uniforms. Metal uses `setBuffer` + `setOffset` instead.
- "Push constants? Emulated on some mobile GPUs": bump-allocating uniforms and changing the offset is faster.

### Draw stream (slides 22–23)
- A draw is a 64-byte struct (one cache line) of 32-bit fields: PSO handle (all render state included), 3 bind groups, dynamic buffers, index buffer, 3 vertex buffers, index/vertex/instance offsets, instance count, 2 dynamic offsets, triangle count. It holds only handles to data that has already been uploaded.
- In sorted, binned rendering only **~4.5 fields (~18 bytes) change per draw on average**. The stream therefore stores a 32-bit dirty mask followed by the changed fields only. The user-land writer filters redundant state; the backend reads the mask and makes one API call per set bit, with **no state tracking in the backend**. Result: **~3x less bandwidth** than full structs. Streams can be written on worker threads, which helps where secondary command buffers are slow (some Qualcomm drivers disable optimisations when they are used). The slide title claims "10x+ faster" than a conventional software command buffer; the notes give no measurement for that.

### Draw-call cost ladder (slides 24–28)
| Step | API calls / draw | Measured CPU gain |
| --- | --- | --- |
| Baseline: map/unmap uniforms, bind set 3, bind VB+IB, (bind material), draw | 6–7 | — |
| Bump-allocated uniforms, set-3 dynamic offset only | 4–5 | **~3x** vs. the old WebGL/GLES backend ("no Vulkan results") |
| Pack meshes into 128 MB buffers, draw with baseVertex/baseIndex | 2–3 | **Nvidia 2.17x, AMD 1.75x, Adreno 1.29x, Mali 1.40x** |
| baseInstance into a 16 KB UBO window (offset changed once per 16 KB, ~100+ draws) | 1–2 | **FAILED** |

baseInstance would let shaders read per-draw data as a static offset (scalar/UBO fast path), where `gl_InstanceID` forces vector loads. It failed because WebGL, WebGPU and DX12 do not support it and mobile drivers generate poor code for it ("often slower for the GPU"). Aaltonen does not recommend it outside desktop. Uniform data per draw in the example: mat4x3 MVP, mat3x3 inverse-transpose, float3 colour, padded to a 96-byte stride.

### Results (slide 28)
10,000 draws, 10,000 unique meshes and materials, single thread, no instancing, no GPU-persistent scene data, **~90% of the time in the driver**:

| Device | CPU time |
| --- | --- |
| AMD RDNA2 iGPU + Ryzen 6800HS 4.7 GHz | 0.85 ms |
| Apple iPhone 6s (7 years old), 1.85 GHz | 11.27 ms |
| PowerVR GE8320 + A53 2.3 GHz ($99) | 20.93 ms |
| ARM Mali G57 MP1 + A75 1.6 GHz ($99) | 15.01 ms |
| Qualcomm Adreno 610 + Kryo 260 2 GHz ($149) | 13.69 ms |

The 10k target is what the Xbox 360 managed at 60 fps. The notes claim up to 1M draws at 60 fps with multithreading on modern AMD/Nvidia, without a measurement.

## For Render Lab

`WebGLRenderer` sets per-object uniforms on every draw (the talk's baseline pattern), and we cannot change that without forking three. Our levers are fewer draws, fewer passes and less bandwidth.

1. **CPU vs GPU frame time in the top bar.** Today `ms` is the smoothed rAF interval, not CPU time, and `t0` in `frame()` is computed and then discarded (`void t0`). Show **CPU ms** (`performance.now()` around update + `composer.render`: JS and WebGL encoding only, not the browser's GPU process or driver, which the ⓘ should say) and **GPU ms** (`EXT_disjoint_timer_query_webgl2`, usually missing on mobile and Safari, so "n/a" there). With draws next to them, this shows whether a setting is CPU-bound or GPU-bound. *New — infrastructure.* **Direct.**
2. **"Draw-call stress" demo.** A Show/Debug mode that adds N (1k / 10k) small props around the plaza in four modes: unique geometry + unique material; shared material; `BatchedMesh` (packed geometry in one buffer, three's equivalent of HypeHype's mesh packing; it uses `WEBGL_multi_draw` where present); `InstancedMesh`. Readout: draws and CPU ms. This is slide 28's experiment in the browser. It goes beyond the instancing toggle, whose pool of 1,500 tree meshes is each drawn about 3 times (shadow, depth pre-pass, main). *New — infrastructure; pairs with the GPU-instancing toggle.* **Direct.**
3. **Drop the separate depth pre-pass.** When fog, god rays or motion blur are on (fog is on in the Phone preset), `renderDepth` re-renders the whole scene with a depth-only override material. That doubles geometry draws and adds a full extra render pass on a tiler. Instead attach a `DepthTexture` to the composer's render targets and read the main pass's depth. Caveats: alpha-tested cards are excluded from the pre-pass today via `NO_DEPTH`, and MSAA targets need a resolve. *New — infrastructure (also benefits NATURE A1 SSR and A2 water, which need depth).* **Adapted.**
4. **Count and merge full-screen passes on Phone.** The Phone preset (with default grade "warm" and lens on) runs: depth pre-pass → hard shadow map → scene pass (RGBA16F) → NaN/clamp pass → fog → energy bloom (7 down + 6 up at ≤½ res, then a full-res mix) → `OutputPass` → grade → FXAA. That is **6 full-resolution full-screen passes** after the scene, each resolving to RAM. *Estimate (inference):* a 390×844 pt phone at DPR 2 × render scale 0.7 is ≈0.65 Mpx. Each RGBA16F pass reads and writes 16 B/px, so about 10 MB per pass, or ~60–80 MB/frame with the bloom chain and depth reads. That is ≈4–5 GB/s at 60 fps, a quarter of the ~20 GB/s on slide 5, before any scene texturing. Fold the clamp into fog (or into the scene shader), and fold bloom mix + tonemap (`OutputPass`) + grade into one "final" pass. That leaves 3 full-res passes (fog, final, FXAA). Show the pass count in the stats. *New — infrastructure, or with NATURE E auto exposure (the final pass is where exposure would go).* **Direct.**
5. **Tile load/store hygiene.** *Inference, to verify against three's code:* `EnergyBloomPass` sets `autoClear = false`, and composer ping-pong targets carry a depth buffer by default. On a tiler, drawing into a target without clearing makes the driver load its old contents from RAM, and unused depth is stored back. Fixes: clear (or `gl.invalidateFramebuffer`) before full-screen passes that overwrite everything, `depthBuffer: false` on post targets, and invalidate the scene depth after its last use. *New — infrastructure.* **Direct.**
6. **Smaller HDR format on phones.** Slide 5 credits "32-bit HDR render target formats". Try `R11F_G11F_B10F` for the composer targets on the Phone preset: half the bytes of RGBA16F, but no alpha and it needs float-render support. Check which passes use alpha. *New — infrastructure.* **Adapted.**
7. **Uniforms by frequency.** Put per-pass globals (camera, sun, fog: the talk's bind group 0) in one three `UniformsGroup` (WebGL 2 UBO) shared by our `ShaderMaterial`s, uploaded once per frame. The gain in three is probably modest (*inference*), so measure it with item 1 first. Keep static objects at `matrixAutoUpdate = false` and update instance buffers only on change. *New — infrastructure.* **Adapted.**
8. **Minimise varyings in custom vertex shaders** (grass wind, trees, water). Slide 5 says many phones write varyings to RAM. Audit the varyings in grass/foliage shaders when doing NATURE B3/B6. **Direct.**
9. **NATURE B7 (GPU-driven foliage): desktop only.** The talk says GPU-driven rendering is not yet fast on mainstream mobile, and HypeHype dropped transform feedback from its API. Keep CPU culling plus instancing on the Phone preset. **Adapted** (a planning note).
10. **WebGPU's CPU-side gain.** WebGPU's precreated bind groups, dynamic-offset uniform buffers and render bundles are the talk's design, but HypeHype still ships WebGL 2 on the web because WebGPU coverage is too low. *Inference:* how much a port gains depends on how three's `WebGPURenderer` manages bindings; measure with items 1–2. Add this to NATURE's WebGPU section as a CPU-side argument. **Needs WebGPU.**

## Not applicable

- Handle pools, TLSF allocator, draw stream, 128 MB heaps, designated-initialiser descriptors: engine internals below three.js. We could only use them by writing our own WebGL renderer.
- baseVertex/baseInstance: not in WebGL 2 (as the talk says); `BatchedMesh` is the closest analogue.
- Framebuffer fetch, push constants, Metal argument buffers and heaps, MoltenVK, SPIRV-Cross, multithreaded command generation (WebGL is single-context).
