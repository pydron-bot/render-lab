# Strand-based hair and fur in "Indiana Jones and the Great Circle"

**Source:** Sergei Kulikov (MachineGames), SIGGRAPH 2025 *Advances in Real-Time Rendering in Games* course, 87 slides with speaker notes (post-conference version). The document gives no URL. It covers the shipped strand hair pipeline at 60 fps on Xbox Series X|S, PS5 and PC: LOD, culling, a compute software rasteriser into a tiled visibility buffer, per-vertex Marschner shading, baked self-shadowing, and how hair is composited with other transparent geometry. Simulation and path tracing are explicitly out of scope ("we don't have enough time").

## Summary

MachineGames replaced hair cards with strands almost everywhere: all character grooms and facial hair, fur trim on clothes, hair on Indy's hands, and some animals (spiders, monkeys). Dogs and two corpses still use cards. The engine (MOTOR, from idTech 7) is clustered forward with ray-traced diffuse GI, statically sized GPU buffers and no artist shader graphs. The goals in priority order: 60 fps everywhere with about **2 ms GPU** for hair in the worst case (around a dozen characters, some close up), no extra artist work (no card fallback), then the best quality affordable, physical correctness negotiable.

The pipeline: CPU picks a strand count per model; GPU does optional PBD simulation (graphics queue), skinning to parent triangles into a post-transform cache, culling (frustum, occlusion, "Fedora" hat culling), **software rasterisation of segments as trapezoids into a 3-layer + coverage visibility atlas** (async compute), **per-vertex strand-space shading**, and finally one camera-facing quad per groom drawn back to front with the rest of the transparent geometry. Self-shadowing is **baked offline** as an L1 SH of scatter-event counts per vertex; hair-on-skin shadows are raymarched through the simulation's density voxel grid; hair-on-world shadows use an artist-made proxy mesh.

The starting prototype took 8.4 ms to cull and rasterise plus 2.6 ms to shade and compose for 2 hair models on Series X. Shipped totals (async compute disabled, "average shot"): Series S 2.39 ms, Series X 1.94 ms, PS5 1.95 ms, PS5 Pro 1.64 ms; async compute hides about 0.5 ms. The key lesson stated in the conclusion: "having an upper bound on everything is the key to scalable hair", and a software rasteriser was the right choice.

## Techniques

### Authoring and data

Grooms are styled as splines in xGen Interactive Groom (Houdini or xGen also possible), exported to the engine, and materials tweaked there. This drops the card steps (atlas, placement, normal tweaking); the workflows differ too much to derive one from the other, hence no card fallback.

Numbers given: maximum **65k strands per model** on PC High / Series X / PS5, **32k** on PC Low / Series S / Steam Deck. Per-groom segment counts per strand are not given. A single LOD0 hair asset is **~10–30 MB**; no geometry streaming for hair.

### LOD by strand reduction with width compensation

Strand order is randomised at import [Taillandier20, Frostbite], so any prefix of the buffer is a uniform subsample of the groom. LOD is just "draw the first N strands" and **scale thickness to compensate** so the shape and apparent density hold. The exact scale formula is not given (inference: width × count ≈ constant keeps the projected area). Three phases:

1. **Load time:** cap strands per model by quality setting (65k / 32k). Small models are not reduced (cheap anyway, reduction more visible).
2. **Per frame, per model:** cap segments per screen area: **2,000 segments per 64×64 pixel tile** of the model's screen bounding box, on all platforms.
3. **Per frame, global:** cap all models together at **2 million segments**; if over, reduce every model's strand count proportionally.

Extra: for far models, **skip every other vertex** of each strand in the shaders (no memory saved). It halves vertex shading but does **not** help rasterisation, which scales with covered pixels, not segment count. Without LODs only 7 hair models fit (two are Indy's hands); with LODs a whole crowd fits at the same segment count.

Pitfall: the 32k version looks darker than 65k, because the baked self-shadowing was computed with all strands (see below).

### Simulation (briefly)

Position-based dynamics after Müller et al. 2012, *Fast Simulation of Inextensible Hair and Fur* (follow-the-leader). Every strand and every vertex is simulated, before skinning, relative to the head joint only (no blend shapes). Head collision via **prebuilt SDFs, 0.25 MB per head**; no collision with the body (hair is short). Outputs local positions, velocities and a **density voxel grid** (used for hair collision and shadows). Optional per asset, but mandatory for hair shadows on skin. Costs 0.29–0.49 ms; simulation data is the largest memory block (69 MB on low spec). The conclusion says dynamic hair still forces a choice between performance and movement.

### Skinning to triangles

At import each strand root finds its closest triangle on the parent mesh. Stored per root per mesh LOD (16 bytes × 5 LODs = **80 bytes per strand**): triangle index, packed barycentrics (z reconstructed), triangle normal and tangent in octahedral encoding. All head meshes are pre-skinned, so hair reads the skinned triangles. "Usually not needed for main hair pieces", "absolutely necessary" for animals, facial hair and hand hair.

Results go to a **global post-transform cache** in clip space (before the divide): 32 MB for 2M vertices (1M on low spec; table lists 16 MB). Reused by rasterisation, shading, composition and next frame's motion vectors. 0.17 ms on Series S, bandwidth bound.

### Culling

- **Occlusion** of each segment against the depth buffer downscaled **16× per axis** (a full Hi-Z chain only needed if segments cover much of the screen).
- **"Fedora culling"**: an exclusion box removes segments above/inside the hat, with an **inclusion sphere** cut out of it to keep hair just under the brim. Fixed hair poking through the hat that Indy puts on and takes off.
- Visibility bit per segment via atomics, one atomic per wave using wave intrinsics. The pass also computes each model's true screen bounds to size its atlas allocation.

### Software rasteriser and visibility buffer

Why software: hardware raster is inefficient for sub-pixel primitives, it can run on async compute, and it makes perfectly anti-aliased lines easy. It is a **conservative** rasteriser (inspired by Frostbite) with **one lane per segment**, each segment rasterised as a **trapezoid** (width at each end), with analytic per-pixel coverage, a depth test against full-precision scene depth, and atomic writes. There is no hardware-rasterised path.

**Visibility buffer:** 3 depth-ordered front layers filled by a chain of `atomicMin` (after Resident Evil 4 [Ishihara23]) plus a 4th layer of additive coverage. With 64-bit payloads that was 56 MB at 1080p, so the payload was cut to **32 bits: 10-bit depth | 22-bit segment ID**. Depth is linearised and renormalised to the model's bounds, so 10 bits is enough for sorting (small z-fighting artifacts). 22 bits caps segments per model, and there is no room for a model ID, so models cannot share pixels.

**Tiled atlas:** 64×64 tiles allocated per model from its screen bounds (skipped if fully culled), so each tile holds one model and memory is independent of resolution. The atlas is fixed at **2 million pixels, 32 MB**. If tiles run out, every tile is **downscaled** until all fit, which also bounds raster cost. Downscaled tiles are resolved **stochastically with Poisson-disk samples** to hide pixelation. In practice only 2× is used, never 4×.

**Coverage layer:** a strand typically covers **20–25% of a pixel**, so 3 fragments cannot make hair opaque, and full OIT was too expensive. Each fragment `atomicAdd`s `coverage × 1024`. At composition the additive sum x is mapped to alpha-blended coverage by a polynomial fitted to a numerical experiment (draw random opaque lines of similar width, measure true coverage after each). A degree-5 fit is very accurate; they shipped the **quadratic** `total = saturate(x − 0.5·x·saturate(0.5·x))` because it is cheaper and looks fuller. Assumptions: similar screen-space thickness and similar BSDF for all strands in a pixel.

**Optimisations:**
- **Last-layer early cull:** non-atomic read of layer 3 before any atomics; skip if behind. "Grey area" of the spec (mixing atomic and plain access) but no issues seen; up to 50% faster on dense hair. Coverage is still added.
- **Loop flattening:** the nested x/y loop becomes one loop that steps to the next column, removing divergence from differing thickness/slope (active-lane divergence 55% → 45%).
- **Pixel request stacks in LDS:** divergent lanes push cheap requests; when a full wave's worth is queued, all lanes pop and do the expensive global memory op together. Two stacks shipped: one for the depth test, one for visibility writes; `waveSize × 2` entries per wave, wave-local so no group barriers. Divergence 45% → 20%; shader nearly 2× faster.
- **Spatial sorting for L2:** randomised strands scatter writes. A global counting sort into screen buckets (≈ tile size), populated in the culling pass, then a prefix sum: **<100 µs**. A further Morton-order sort per workgroup (groups of 256/512/1024, best size varies by GPU) gives a small extra gain. Shading needs the natural order back, done by a cheap wave-ordered compaction.

Raster cost: 0.45–0.61 ms.

### Shading model

**Per-vertex**, in strand space (one shading point per segment vertex written to a buffer), for smoother results and speed. **Marschner 2003** single scattering without glints: R, TT, TRT lobes using Karis 2016 (Unreal) for R and Tafuri 2019 (Frostbite) for the others, plus a **multiple-scattering approximation** (not detailed in the talk; the references list Zinke 2008 dual scattering, d'Eon 2011 and Chiang 2015), plus **non-PBR per-lobe scalers** for artists. The talk does not mention a longitudinal specular shift or other lobe parameters; it defers to the cited material. Shading costs 0.26–0.62 ms.

Pitfall stated: R and TT are very bright for most light directions, so **self-shadowing on every light is essential**, including lights that cast no shadows. Disabling TT for unshadowed lights is not enough; R still carries too much energy.

### Self-shadowing: what they tried

1. **Deep opacity maps** [Yuksel08]: good quality but rasterise hair twice per light plus multi-channel, high-res maps. Rejected (memory, raster cost).
2. **Raymarch the simulation density volume toward each light** [Jansson19]: no extra memory, but scales with light count, lacks high frequencies, and some grooms need **up to 256³** to avoid over-occlusion or leaking.
3. **Stochastic raymarch in all directions into SH/SG visibility probes** [Gerard23, Ciardi22]: light-count independent, 1 probe per 4 shading points looked like 1 per 1, but **~6 ms on Series S** for one groom and still soft/flat.

### Self-shadowing: shipped, baked per vertex

Observations: most grooms are short and fairly static, and self-shadowing depends mostly on each segment's near neighbourhood, which wind does not change much. So visibility is **ray traced offline per hair vertex** (against strands and the head mesh, so the head shadows the hair) and stored as **clamped L1 SH of the number of scattering events** per direction, not visibility directly (L1 cannot hold high-frequency visibility). One lookup serves all lights; "essentially free". Artifacts appear under strong wind; acceptable.

Fix for L1 leaking and energy loss at glancing angles: rays that hit nothing contribute a **negative count, −HAIR_MAX_SCATTER_EVENTS (shipped 5)**; at runtime `n = max(0, SH·L)`, `visibility = exp(−absorption · n)` (simplified on the slide). Without the bias backlit rim "glow" is lost.

Pitfall with LOD: the bake includes strands that LOD removes, so "ghost" strands still shadow, which is why low settings look darker. Baking per LOD would need one bake per strand count; fixed-step LODs would avoid this. At 90% reduction the difference was small enough to keep.

### Shadows from hair onto other things

- **On skin:** raymarch the 48³ density grid from each skin pixel: **6 steps per light, 1 ray**, plus AO with **1 ray of 2 steps**; per-asset intensity. **~0.3 ms on Series S** in cutscenes for AO and direct. Pros: no shadow-map raster, scales with resolution, diffuse look suits hair. Cons: needs the simulation grid (single head joint), so not usable on animals ("animals bend"), and no shadows on walls or floors.
- **On the world:** only mattered for the player character's silhouette. A **simple sculpted shadow proxy mesh with inverted faces** (avoids double shadowing on skin) is drawn into the shadow maps.

### Composition and coverage reconstruction

One camera-facing quad per groom, sorted back to front **with particles and glass**, outputting lighting, depth and motion. Sorting heuristics: big bias so facial hair draws before the main groom; hair biased by about 0.5 m so nearby soft particles draw after it; hair writes depth so soft particles work and some sort errors are hidden. A cockpit shot with smoke, two glass layers and two characters needed manual biases.

Lighting reconstruction per pixel from 3 front fragments (coverage C_i, lighting L_i) and the total coverage:
- C_front = 1 − (1−C1)(1−C2)(1−C3), front lighting by ordinary alpha blending;
- C_missing = C_total − C_front;
- L_missing = C_missing · Σ w_i L_i / Σ w_i with **w_i = C_i · 0.25^(3−i)**, favouring the farthest stored fragment as the best proxy for the hidden ones.

Close up 3 fragments suffice; at distance the reconstruction supplies the bulk. Composition costs ~0.4 ms.

### Motion vectors

The compressed post-transform cache becomes next frame's "previous positions": x and y as **clamped UNORM16**, enough with conservative raster. Vertices not transformed last frame (LOD change) are assumed static. The author recommends full precision if your raster is not conservative and you rely on TAA to resolve hair.

### Memory (Series S / low PC)

131 MB content-independent: simulation 69, visibility atlas 32, post-transform cache 16, shading points 4, previous positions 4, visible segment indices 4, sorting bins 2. High spec doubles strands: 90 MB render data instead of 62.

### Fur specifics

Animal fur was "not a complete success": strands shipped on spiders and monkeys, cards on dogs. Reasons given or implied: skinning to triangles is needed (animals deform), and the density-volume skin shadows depend on single-joint simulation, so they do not work on bendy animals. Fur trim on clothes and hand hair worked well.

## For Render Lab

Render Lab has no characters, so the hair system as such is new. Several ideas transfer straight to the grass (instanced thin geometry swaying in the vertex shader, `src/grass.ts`), which NATURE.md B5/B6 plan to upgrade.

1. **Randomised-order strand LOD with width compensation, for grass.** Shuffle each chunk's instance order at build time, then set `InstancedMesh.count` to a fraction f of the blades by distance (or screen area) and widen the survivors by about 1/f (clamped, e.g. ≤2×) in the vertex shader, fading the width over a band so there are no steps. This directly fixes "thinning visible as density steps" in NATURE.md's grass row and is a cheaper cousin of B5's grass geomorphing. Fits **B6** (with B5). **Direct.**
2. **Screen-area and global budgets.** Pick each chunk's blade count from its projected area (blades per 64×64 px, like 2,000 segments per tile) and scale all chunks down proportionally to a global cap (like 2M segments). A per-frame CPU pass over ~100 chunks. Makes the grass cost predictable when "More blades near the camera (~500k)" lands. Fits **B6 / B5 per-frame LOD choice**. **Direct.**
3. **Segment skipping for far blades.** Two index buffers for the blade (3 segments near, 1 segment far). The talk's caveat applies: it saves vertex work, not fill. Fits **B6**. **Direct.**
4. **Thin-geometry coverage AA (inference, not the talk's method).** The talk gets AA from analytic trapezoid coverage in a software rasteriser. The WebGL 2 analogue: expand each strand or blade tip in the vertex shader to at least ~1 pixel wide and output alpha = true width / drawn width, resolved with **alpha-to-coverage** under the existing 4× MSAA render target (`post.ts`), or blended. Stops thin far blades and hairs from sparkling and disappearing. Fits **B6** for grass and the fur demo. **Adapted.**
5. **Additive-coverage → opacity polynomial.** For a fur/hair demo drawn as blended ribbons: accumulate per-pixel coverage additively into a half-float target, then composite with `saturate(x − 0.5·x·saturate(0.5·x))`, colour from weighted-blended OIT or from a single front layer plus the paper's weighted reconstruction (3 front layers would need depth peeling, 3 passes). Good "OIT approximations" toggle. **New (fur demo).** **Adapted** (blending and MRT instead of atomics).
6. **Marschner R / TT / TRT per vertex, with per-lobe artist scalers.** Karis's approximations are a few dozen ALU ops and run fine in GLSL; per-vertex shading is a cheap toggle against per-pixel. Kajiya-Kay (not in the talk) as the comparison baseline. For grass, a TT-style backlit lobe is a principled form of B6's "translucency". **New (fur demo), part B6.** **Direct.**
7. **Baked self-shadowing as L1 SH of scatter counts with the miss bias.** For a procedurally grown fur ball or creature, ray-trace each strand vertex against the other strands (as capsules) and the body at load time on the CPU or in a worker, store 4 floats per vertex, and evaluate `exp(−a·max(0, SH·L))` for the sun and lamps. Show with and without the −5 miss bias and the "ghost strand" LOD darkening as teaching toggles. A cheaper grass analogue: bake per blade-vertex SH against neighbours in a template patch. **New.** **Adapted** (CPU bake at load instead of an offline ray tracer).
8. **Density-volume shadows and AO.** Splat the fur (or grass) into a 3D texture (48³ is the talk's skin-shadow size) and raymarch 6 steps toward the light from the body/ground, plus a 2-step AO ray. WebGL 2 has 3D textures; the splat can be done on the CPU for a static groom or by drawing points into slices. Gives soft fur shadows on the creature's skin and darkens the ground under dense grass. **New / B6.** **Adapted.**
9. **Shell + strand hybrid fur creature.** Not from the talk (MachineGames rejected card fallbacks), but the natural WebGL 2 demo: a small creature or fur ball with shells for the undercoat at distance and strand ribbons near, using ideas 1, 4–8 and a toggle per technique. Strands skinned to triangles with barycentric roots (the talk's 16-byte format) if the creature animates. **New item** ("Batch F: hair and fur" or Batch E). **Adapted.**
10. **PBD follow-the-leader simulation for a small fur ball.** A few thousand strands × 8 vertices in render-target ping-pong or on the CPU, with a sphere SDF for collision. **New.** **Adapted.**
11. **Analytic culling volumes ("Fedora culling").** Exclusion box minus inclusion sphere evaluated per blade: discard grass under the boat, rocks and plaza edges, or under a trample object. Fits **B6 interaction**. **Direct.**
12. **Motion vectors for swaying geometry.** The talk keeps previous positions so TAA and motion blur get exact motion. In Render Lab, evaluate the grass wind at the previous frame's time in the vertex shader if/when per-object velocity is wired into TAA and motion blur, so swaying grass does not ghost. **B6.** **Direct** (inference about Render Lab's velocity path, not checked).
13. **Compute software rasteriser into a 32-bit visibility atlas.** The 10-bit depth / 22-bit ID payload only needs 32-bit atomics, which WebGPU storage buffers have (the 64-bit original would not). A showcase for a WebGPU track only. **Needs WebGPU.**

## Not applicable

- **Software raster divergence work** (pixel request stacks in LDS, wave intrinsics, loop flattening, non-atomic last-layer cull, Morton sort within workgroups, counting-sort bucketing): needs compute, shared memory and subgroups. Needs WebGPU at minimum, and subgroups are still limited there.
- **Async compute overlap**, statically sized multi-MB caches, 131 MB of fixed hair memory: no equivalent or need at demo scale.
- **Post-transform vertex cache across passes**: WebGL 2 could use transform feedback, but with one forward draw per groom there is nothing to reuse it for.
- **Atlas tile downscaling with Poisson-disk stochastic resolve**: only meaningful with a fixed-size software visibility atlas.
- **Stochastic SH/SG visibility probes** (~6 ms on Series S): too costly, and the baked version is better.
- **Per-LOD-of-parent-mesh root skinning data, xGen authoring, head SDF baking pipeline, transparency sort biases for cutscenes with glass**: production pipeline concerns Render Lab does not have.
