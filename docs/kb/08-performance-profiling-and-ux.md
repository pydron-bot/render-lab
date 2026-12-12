# 08 — Performance Engineering, Profiling, Visual QA & UX

> **Reference files:** [`src/timing.ts`](../../src/timing.ts), [`src/diagnostics.ts`](../../src/diagnostics.ts), [`src/benchmark.ts`](../../src/benchmark.ts), [`src/perf-h.ts`](../../src/perf-h.ts), [`src/tour.ts`](../../src/tour.ts), [`src/touch-controls.ts`](../../src/touch-controls.ts), [`src/ui.ts`](../../src/ui.ts)

A graphics feature isn't finished until it runs smoothly on real GPUs, degrades gracefully on mobile/iGPU hardware, and survives automated visual regression checks.

---

## 1. Real-Hardware Performance Case Studies

### Case Study A: Turning `WebGPURenderer` Ultra from 39 fps → 60 fps Locked
When Render Lab first migrated from WebGL to `WebGPURenderer`, **Ultra dropped from 60 fps to ~39 fps** (`23.5 ms` CPU, `~903` draws/frame) on a high-end desktop GPU. Profiling with `?diag` revealed three systemic causes that apply to **every** Three.js WebGPU game:

1. **Secondary cameras were silently re-rendering every shadow map!**
   - `ShadowNode.updateBefore` caches per `(camera, frameId)`, and `MeshBasicNodeMaterial` had `lights = true` by default — so `prePass`, `water mirror`, `VolShadow`, and `probe` were each triggering full shadow-map redraws.
   - **Fix:** `mat.lights = false` on unlit/depth overrides + `holdShadows(scene)` around every secondary camera render.
2. **Per-draw JS overhead in `WebGPURenderer` (~20–35 µs/draw):**
   - Every layer-0 mesh multiplies across 5–7 passes (`scene`, `prePass`, `mirror`, `VolShadow`, `CSM`, `probe`).
   - **Fix:** Merge static stonework (`mergeGeometries`), coarsen grass chunks from `8 m` (~150 draws) to `24 m` (~20 draws), instance the 12 PBR chart spheres into `2` `InstancedMesh`es, and hide decorative/small props (`flora`, `orrery`, `Character Corner`, `PBR chart`, `particles`) from `notInMirror`, `probe`, and `volHide`.
   - **Result:** Ultra draws dropped from **`903` → `~220–310`**, CPU dropped from **`23.5 ms` → `~10 ms`**, and `water mirror` draws dropped from **`68` → `30`**.
3. **Eliminating redundant full-res `RTTNode` copies & CPU probe stalls:**
   - Removed 2 full-res `RTTNode` copies (`RefinedSSRNode` + `LocalTonemapNode`), cached static Global-SDF sun visibility per probe hash, throttled settled GI probes to `2/frame`, and paced live reflection probe `PMREM` onto its own frame.

### Case Study B: Multi-Hardware Scaling (Blackwell vs Intel Xe-LPG vs iPhone / iPad)
- **Desktop Discrete (NVIDIA Blackwell, `3200×1735`):** `renderScale: 1.25 × dpr 1.25` pushed `5.55 MP`, making `main › scene pass` (`5.1 ms` GPU) the dominant cost — always watch effective `dpr × renderScale` supersampling!
- **Laptop iGPU (Intel Xe-LPG `1920×1200`):** Strongly fill-rate & bandwidth bound (`main › scene pass` `16.1 ms`, `EnergyBloomNode` `6.6 ms`, `normals pre-pass` `2.6 ms` on Medium). Lowering `renderScale` to `0.75–0.85` + FSR 1 and enabling **Mobile Bandwidth Mode** (dropping redundant depth pre-pass) is essential for iGPUs.
- **Mobile / iPadOS Safari (`WebGPU`):**
  - Keep `computeSwarm: false` on iOS/iPadOS WebGPU.
  - Execute offscreen pre-passes (`FroxelFogNode`, cascades, wakes) at **nesting depth 0** to avoid Safari's nested `GPUCommandEncoder.finish()` `RangeError`.
  - Default mobile/tablet benchmarks to `Phone` / `Medium` targets (never auto-launch `Ultra` benchmarks on mobile).

---

## 2. Draw-Call Batching Takeaways (`src/perf-h.ts`, HypeHype Stress Test)

Toggle **Draw-call stress** (`1,000` meadow props) to measure the exact CPU gap in real time:
- **`1000 unique` (unique geometry + unique material):** Worst case — huge pipeline & bind-group churn.
- **`1000 shared mat`:** Eliminates shader switches, still pays 1,000 JS draw encodings (~20–35 ms on WebGPU!).
- **`1000 BatchedMesh`:** Packs heterogeneous geometries into **1 draw call** (ideal for varied architecture/props sharing a material!).
- **`1000 InstancedMesh`:** Best for identical repeated geometry (trees, grass, bulbs, wildflowers, PBR spheres).
- **Mobile Bandwidth Mode (`H2`):** On `Phone` and `Low` presets (where SSR/SSGI/normals aren't needed), skip the separate depth `prePass` entirely and share `scenePass` depth directly — saving ~25–35% of vertex/depth bandwidth on tile-based mobile GPUs!

---

## 3. Built-In Profiling & Benchmarking Toolkit

Every serious renderer should ship its own profiler from day one:

1. **GPU Timestamp Queries (`src/timing.ts`):**
   - Enables WebGPU `trackTimestamp` to break GPU milliseconds cleanly into `pre / main / env` sections without relying on wall-clock frame times (which lie whenever VSync caps you at `16.7 ms`!).
2. **Per-Pass Inspector & Single-Setting Sweep (`src/diagnostics.ts`, `?diag`):**
   - Hooks `renderer.inspector` to report per-pass `gpu ms`, `cpu ms`, `draws`, `tris`, `calls`, `cpuLogic` vs `cpuRender`, and `pipelines (+new)` (instantly catching shader-recompilation stutters or surprise shadow passes!).
   - Includes an automated **Single-Setting Sweep** that toggles each expensive feature off/on to measure its isolated `Δ ms` cost, plus one-click copyable plain-text + JSON reports.
3. **Deterministic Scripted Benchmark Suite (`src/benchmark.ts`, `?bench`):**
   - Runs locked camera poses and fixed time steps across **Target profiles**:
     - **`All` / `Desktop`:** `Phone · dusk`, `Low · dusk`, `Medium · dusk`, `High · dusk`, `Ultra · dusk (static)`, `Ultra · dusk (orbit)`, `Ultra · rain POM+SSR`, `Ultra · night lamps`.
     - **`Phone` / `Medium`:** Safe mobile/iPad subsets.
     - **`Features`:** 6 targeted stress scenarios (`clouds & sky`, `underwater`, `GI + Burley SSS`, `DoF + motion`, `Compute PathTr`, `VRS + 1k inst`).
   - Saves baselines to `localStorage` and prints `Δ fps`, `Δ cpu`, `Δ gpu`, `Δ draws` diffs after every optimization pass.

---

## 4. Automated Hardware WebGPU Visual QA Workflow

Console zero-error checks alone miss half of real graphics bugs (upside-down UVs, NaN black voids, pale impostors, sky/water seams, clipped mobile buttons). Render Lab uses an automated **hardware Vulkan WebGPU visual gate**:

```bash
# Headed Chromium on a virtual X display with real Vulkan GPU acceleration
xvfb-run --auto-servernum node verify_release.mjs
```

- **Launch flags:** `--enable-gpu`, `--ignore-gpu-blocklist`, `--enable-unsafe-webgpu`, `--use-angle=vulkan`, `--enable-features=Vulkan`, plus `VK_DRIVER_FILES=/usr/share/vulkan/icd.d/nvidia_icd.json` on Linux with NVIDIA GPUs.
- **Pre-Ship Gate (5 Checks):**
  1. Walk **all 5 presets** (`Phone → Low → Medium → High → Ultra`) in sequence in one session (testing live preset transitions, not just cold loads!).
  2. Capture `?backend=webgl&preset=Ultra` to verify **1:1 WebGL 2 fallback parity**.
  3. Capture close-up shots of every touched feature (bust, conifers, water/stream mouth, clouds, underwater, mobile `390×844` portrait layout).
  4. **Visually inspect every single screenshot.**
  5. Confirm **`0` console errors, `0` uncaught exceptions, and `0` WebGPU validation warnings**.

---

## 5. Camera Ergonomics, Guided Tour & Mobile Touch (`src/main.ts`, `src/tour.ts`, `src/touch-controls.ts`)

- **Cursor-Raycast Click-to-Orbit:** On left-drag, raycast under the mouse cursor onto the scene (terrain, plaza, exhibits) and orbit smoothly around that exact 3D hit point with zero camera snap — far more natural than orbiting a fixed world origin!
- **Unrestricted Exploration + Double-Click Focus:** Free WASD + Q/E flight across the entire 1.4 km valley (including underwater dives and cloud fly-throughs), with double-click to focus any landmark.
- **19-Stop → 22-Stop Curated Showcase Tour (`src/tour.ts`):** Distance-scaled smooth camera glides, `‹` / `›` prev/next controls, auto-scrolling stop pills, floating exhibit caption banner, dynamic target tracking (moving sailboat & patrolling IK character), and URL preset hooks — a great pattern for tech demos, portfolios, and in-game photo/codex tours.
- **Multi-Touch Isolated Mobile Controls (`src/touch-controls.ts`):** Tracks `pointerId` independently on a virtual movement joystick + vertical ascend/descend buttons + free look-drag on the canvas, positioned cleanly above the bottom tour bar on narrow screens.

---

## 6. Real-Hardware 2× Ultra Optimization Case Study (`v1.0.0 → v1.1.8+`)

Measured on NVIDIA Blackwell (`2048×1111`, `dpr 1.25`), iPhone 15 Pro (`dpr 3`), and M1 iPad Pro 11" (`dpr 2`):
- **Blackwell Desktop (`Ultra · dusk`):** **`52.9 → 105.8 fps` (2.00×!)**, `Ultra · orbit` **`49.4 → 97.0 fps`** (1% low `30.6 → 80.6 fps`), draws `446 → 247`, `cpuLogic` `1.63 → 0.26 ms` by combining:
  1. **TAAU (`0.9×` scenePass → `1.0×` temporal reconstruction)** cutting fill-rate load immediately,
  2. **KTX2 BC7/ASTC `CompressedArrayTexture`s** cutting terrain/plaza texture bandwidth `4×`,
  3. **GPU Compute Impostor Culling** eliminating per-frame CPU tree-cull overhead,
  4. **Half-rate water mirror** & **3-tier VT clipmap** keeping `scene pass` lean.
- **iPhone 15 Pro & M1 iPad Pro:** Raising high-DPR iPhone cap to `1.85×` (`Phone` `renderScale: 0.78` + `FSR 1` + `dynRes`) sharpens mobile output while holding locked `60 fps` (`~2.8 ms` CPU); starting M1 iPad on `Medium` with `renderScale: 0.82` + `FSR 1` + `dynRes` keeps tablet performance silky smooth without WebKit VRAM pressure.
- **360° Benchmark Pre-warm (`src/benchmark.ts`):** Sweeping the camera through 4 cardinal angles (`0°/90°/180°/270°`) when entering each preset tier compiles every off-axis GPU pipeline before timing starts, eliminating first-orbit shader compile spikes on Metal/WebGPU.
