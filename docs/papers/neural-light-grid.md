# Neural Light Grid (or adventures in trying to get something useful out of ML in production)

**Source:** Michal Iwanicki (presenter, Activision Central Technology), with Peter-Pike Sloan, Ari Silvennoinen and Peter Shirley. SIGGRAPH 2024, *Advances in Real-Time Rendering in Games* course (98-page slide deck with speaker notes). The deck gives no URL. It covers several failed attempts to use neural networks for Call of Duty's precomputed lighting, then the system that shipped: an irradiance volume ("light grid") whose probes blend through **per-probe weighting functions** that respect geometry. Each weighting function is stored as a tiny MLP, and a hypernetwork produces those MLPs at bake time.

## Summary

CoD bakes indirect diffuse into lightmaps, a distant volumetric "skylight", and the **light grid**: an irradiance volume that dynamic objects, particles and volumetrics query anywhere. The old light grid (a tetrahedral probe mesh, Advances 2017) was memory-hungry, its anti-leak probe rejection was not C0-continuous, and it scaled poorly to large maps.

About half the talk covers what failed: (1) per-voxel MLPs encoding 1-inch-density radiance (good-looking, but 1–2 h bake + 16 h training for a scene that normally bakes in 20 s); (2) a GQN-style latent space with a shared decoder (decoder needed 3–10 ms per 4×4×4 brick and still looked bad); (3) a grid of tiny per-node MLPs (reconstruction excellent, but non-linear, which breaks CoD's linear light-set compositing). The lesson: small models cannot rebuild detailed signals from compressed codes, so target a low-frequency signal and keep the model tiny.

What shipped is a reformulated irradiance volume: reconstruction as a minimisation, `argmin_{L_p,Φ_p} ∫_S 𝓛(L(x), L̂(x))` with `L̂(x) = Σ_p Φ_p(x) L_p` ("the one slide to remember"), instead of trilinear blending plus visibility hacks. Each weighting function Φ is **generated** (visibility from the probe centre, then 2 diffusion passes), stored as a 3→8→8→1 LeakyReLU MLP (113 numbers), and those numbers are predicted at bake time by a 6×512 hypernetwork from a PCA projection of the function. Probe lighting is integrated over Φ's support rather than point-sampled. Results: ~33% less memory than the tetrahedral system, 3–4.5× less than DDGI; a few minutes' bake per map on a 64-core workstation; runtime is resampled into 3D textures (0.06–0.22 ms even at 64× the normal lookup count; 0.90 ms per-pixel at 1080p on an RTX 3090, 5.1 ms on PS4 Pro). A texture-based "product field" (ReLU field × sigmoid field) is shown as a faster alternative but did not ship.

## Techniques

### Failed 1: per-voxel radiance MLP, then a virtualized SH volume

- **What:** bake indirect light at ~1-inch density (impractical to store) and train one MLP per ~4×4×4 m voxel: input xyz in [−1,1] + direction (6 values), 128 → ReLU → 128 → ReLU → 3 RGB. Looked detailed and artifact-free, but per-pixel cost "lots of milliseconds" on PS4.
- **Then:** a camera-centred virtualized volume of 4×4×4-texel pages; a page miss queues a compute job that evaluates the network next frame. Outputs SH (normal unknown at fill time). 128 bricks/frame avoided popping at ~1 ms on PS4; per-pixel cost became a few fetches + SH eval.
- **Pitfalls:** regressing SH coefficients directly works poorly (bands correlated but varying at different rates): output diffuse RGB in **9 directions** and convert with a fixed matrix (a bijection). Plain L2 ignores dark areas: use a relative loss such as **SMAPE**. Seams at voxel boundaries; distant bricks forced cascades, which leaked through geometry and seamed; unconverged-training noise.
- **Why it died:** 1–2 h bake on a 32-core i9 plus ~16 h training on a Titan RTX (~500 voxels × ~2 min) for a scene that normally bakes in 20 s: more than two orders of magnitude off.

### Failed 2: latent space of radiance (GQN-style)

- **What:** following DeepMind's GQN (2018), a representation network encodes baked point sets into a **Gaussian** latent; observations are summed, and if variance is high more points are baked (an adaptive bake). Store the mean; one shared decoder rebuilds radiance anywhere.
- **Result:** encoder fine (free space needed one point set, complex geometry more); decoder "a big mess". 128–256-wide decoders far too weak; 6×512 took **3 ms per 4×4×4 brick** (>300 ms for 128 bricks) and barely resembled the target; 768–1024 wide ~**10 ms/brick**, still poor. Smaller voxels, conv/LSTM/transformer/normalizing-flow decoders, other activations and input encodings: anything promising was too costly in bake, runtime or memory.
- **Lesson:** generating detail from a compressed code needs models orders of magnitude beyond 60 Hz; even affordable super-resolution only does 2×.

### Failed 3: grid of per-node MLPs (worked, rejected)

- The light grid suited ML better: lookups are already asynchronous (tens of thousands per frame into 3D textures, for characters, particles, volumetrics) and the signal is low-frequency.
- Nodes on a grid, each a tiny MLP (slide: 6 → 16 → ReLU → 8 → ReLU → 3) of local position and direction; neighbouring nodes' outputs are interpolated (4 in the 2D figure; 8 in 3D inferred) to avoid seams. Reconstruction "really, really close" to reference, sharp at walls, no leaks.
- **Rejected** because CoD composes lighting linearly at runtime (UberBake, 2020); networks are non-linear.

### Shipped: irradiance volume with optimal weighting functions

- Minimise `∫_S 𝓛(L, L̂)` over probe values `L_p` *and* weights `Φ_p`. Classic volumes fix Φ = trilinear; the old CoD system and DDGI fold in visibility but do not minimise error. Ad-hoc fixes (visibility rejection, normal nudging, shown on Sponza) are error-prone.
- Runtime: find probes influencing x, evaluate their Φ at x, blend. Probes stay plain linear irradiance probes. **Probe basis/SH order is not stated**; the companion CoD hemispherical-lighting talk says light-grid probes are quadratic SH, and the memory numbers fit that (inferred). Renormalisation of weights is not stated.

### Solved weighting functions (reference)

Discretise each Φ with **8192 random points**, fit by gradient descent on L2. They act as hoped: interpolation kernel in free space, hard stop at walls, small obstacles ignored, smooth wrap around large ones. But it is a **global** solve (all Φ overlap), too slow for production.

### Generated weighting functions

- Points visible from the probe centre get their **trilinear weight**; then **2 diffusion passes** where unweighted points gather from *visible* nearest neighbours with a hand-tuned Gaussian falloff, creeping around edges. Close to the solved functions, not identical.
- **Visibility:** the same 8192-point pattern for every probe; links only to the **32 nearest** neighbours (262,144 links) in an 8-wide BVH (3 levels, 16 rays/leaf); BVH-vs-scene-BVH culling, survivors ray-tested. ~200k probes in **under a minute**.
- **Invalid points** (inside geometry) are dropped from the loss, which "helps a ton"; validity is a by-product of the light bake.
- **Probe inside geometry:** bake all support points, cluster in RGB, take the largest cluster's largest 3D connected component, seed with trilinear weights, diffuse. No nudging.
- **Dedup** merges identical functions (functions are 35–58% of probes in the table below).

### Prefiltered probe lighting

Probe values are not solved either: bake low-quality lighting at **256 of 8192 points** (chosen by k-means), propagate to visible neighbours, then sum Φ-weighted. Point-sampled probes (a cubemap at the centre) alias: a small probe move can change the whole reconstructed field; integrating over the support prefilters it.

### Weight MLP

- Local xyz → **8 → LeakyReLU → 8 → LeakyReLU → 1**: 113 parameters (3·8+8 + 8·8+8 + 8+1; the generator's 113-wide output confirms it). L2 over valid support points.
- Custom Adam + backprop: PyTorch CPU ~**100× slower**, PyTorch GPU only **15% faster** than the custom CPU code (5995WX + RTX 3090). Still only ~60–80 functions/s (about an hour per map).

### Generator network (hypernetwork)

- Maps a weighting function to its 113 coefficients in one pass. 6-layer, 512-wide MLP, LeakyReLU, skip connections; input = first **512 PCA coefficients** of the discretised function (basis from the training set). Architecture "not crucial"; bigger gave little.
- Training data ~**4 TB** of functions from several maps plus random shifts; ~**18 h** in PyTorch on GPU, once. Inference in custom SSE on the lighter's machine: ~**60k probes/s** vs 50–60/s for direct optimisation.
- Output is checked against the target; on high error or a detected leak, Adam continues from it (2–13% of functions refined).

### Adaptive hierarchy

Tree subdividing by 4 per axis (≤64 children), ≤3 levels; node payload a brick of 2³ (corners), 3³ (+centre) or 5³ probes, edge/corner probes shared between neighbours. A lookup descends and gathers **8 probes**, possibly from different brick sizes. Traversal is a large share of per-pixel cost; the talk says it could be much simpler.

### Results

- **Cornell 2×2×2:** NLG ~4 KB vs DDGI diffuse ~8.5 KB; similar L2 error magnitude, but NLG's error is smooth where DDGI's is discontinuous. **9×9×9:** visually equal, ~183 KB vs ~750 KB (DDGI stores ~1 KB of 2-channel depth per probe).
- **Bake and memory** (64-core 5995WX; memory NLG / tetrahedral / DDGI):

  | Scene | Probes | Functions | Visibility | Func. gen | Lighting | Generator | Refined | Memory (MB) |
  | --- | --- | --- | --- | --- | --- | --- | --- | --- |
  | A | 138,645 | 49,211 | 22 s | 7 s | 62 s | 1.8 s | 3,186 | 31.2 / 58.9 / 139 |
  | B | 193,162 | 98,721 | 46 s | 10 s | 84 s | 3.8 s | 4,070 | 57.0 / 81.3 / 195 |
  | C | 386,922 | 223,992 | 93 s | 20 s | 152 s | 8.5 s | 11,002 | 125 / 163 / 390 |
  | D | 33,815 | 19,071 | 7 s | 2 s | 17 s | 0.5 s | 2,562 | 10.6 / 15.5 / 34.1 |
  | E | 301,138 | 143,868 | 86 s | 16 s | 114 s | 5.3 s | 8,074 | 84.5 / 126 / 303 |

  Tetrahedral is 130–188% of NLG, DDGI 312–445%. Scene A is ~225 B/probe, consistent with fp32 MLP weights per function plus fp16 SH9 RGB per probe plus hierarchy (inferred). No explicit compression ratio or PSNR is given; quality is shown as L2 heat maps and images.
- **Runtime (MLP):** per-pixel 1080p (demo only) hierarchy + eval = total: PS4 Pro 1.75 + 3.35 = 5.10 ms; PS5 0.58 + 0.98 = 1.56 ms; RTX 3090 0.39 + 0.51 = 0.90 ms. Resampled at 64× the normal workload (~64–66k probes): 0.22 / 0.08 / 0.06 ms.

### Product field (alternative, not shipped)

- **ReLU fields** (Karnewar 2022): a scalar grid, trilinear lookup, then clamp; SDF-like, very fast, good at hard edges, but the gradient is always perpendicular to the discontinuity, so "sharp at the wall, smooth elsewhere" fails.
- **Product field:** ReLU field × sigmoid(second learned field) (sigmoid optional, it equalises learning rates). ReLU part models edges, sigmoid part the smooth falloff. Per-probe resolution 3³/5³/7³/9³ through the same code (UV scale); four hypernetworks, pick where the error curve flattens (sometimes disagrees with direct optimisation).
- Per-pixel eval 0.50 / 0.21 / 0.10 ms (PS4 Pro / PS5 / 3090) vs MLP 3.35 / 0.98 / 0.51; totals 2.25 / 0.79 / 0.49 ms, so traversal now dominates. A 7³ field gives a sharper wall edge than the MLP. Not shipped: with resampling the saving was unnoticeable and switching had a production cost.

### Drawbacks and conclusions

Still volumetric: sharper, but it can leak; acceptable because CoD resamples and never reconstructs on surfaces. Per-pixel use would need more precise functions and more refinement. ML is costly to train and run and relies on over-parametrised models; with a small budget "don't expect too much". Iwanicki expects ML in tools and some runtime systems, but in rendering only small targeted models (super-resolution/AA, some post).

## For Render Lab

Render Lab has no probe grid yet; the CoD hemispherical (item 6) and idTech 8 (items 1–2) summaries propose an SH grid in `Data3DTexture`s, trilinearly sampled. This talk is about **blending that grid without leaks**, so its ideas belong to that proposed **new "Batch F: indirect lighting"** (NATURE.md has no GI batch). The non-neural parts matter most.

1. **Generated weighting functions for the SH probe grid.** At startup (or offline to a file), per probe: a fixed pattern of support points (512–2048, our guess), seed with trilinear weight where visible from the centre, 2 diffusion passes over visible neighbours, store as a small weight brick (6³–8³ R8 covering ±1 cell) in one `Data3DTexture` atlas. Runtime: 8 probes' SH × 8 brick taps, `Σ w_p L_p / Σ w_p` (renormalisation is ours). Visibility: the `topdown.ts` height map for terrain; `THREE.Raycaster` on a simplified collider set for meshes (`three-mesh-bvh` would speed it; not a dependency today). Fixes leaks through the colonnade and terrain. Toggle "Probe blending: trilinear / visibility weights"; "Show: probe weight" plane debug view, as in the talk. **Adapted** (bake rays at startup; a brick tap per probe).
2. **Product-field weight storage.** Two fields per probe, `clamp(a,0,1) · sigmoid(b)`, two trilinear taps; keeps wall cut-offs sharp at 5³–7³. Fit by gradient descent offline (Node script) or in a Web Worker for a few hundred probes; variable resolution is a UV scale. **Adapted** (offline/worker fit; runtime cheap in WebGL 2).
3. **Curiosity toggle: the 113-parameter weight MLP in GLSL.** Pack each probe's 3→8→8→1 LeakyReLU net in 29 RGBA32F texels; per pixel run 8 tiny nets (~800 MADs). Train with a small hand-written TS Adam in a Worker (the talk's point: frameworks are slow for tiny nets) against item 1's generated functions, or ship pre-fitted weights. Toggle "Weights: trilinear / brick / product field / MLP" with a GPU-time readout makes the talk's thesis visible: the MLP is dearer and softer than the texture field. **Direct** (evaluation); training **adapted**.
4. **Resample into a camera-centred 3D texture.** As CoD does, run the expensive weighted blend only into a 64×32×64 SH clipmap (`WebGL3DRenderTarget`, a few slices per frame, toroidal scroll as in idTech summary item 3); materials do one trilinear lookup. Also feeds froxel fog and particles (NATURE E). **Adapted**.
5. **Prefiltered probe values.** Make each probe's SH the Φ-weighted average of 4–8 jittered small captures inside its free-space support, not one cube at the centre; removes "move the probe 20 cm and the room changes colour" aliasing. **Adapted** (4–8× capture cost, spread over frames).
6. **Probes inside geometry without nudging.** Mark support points invalid (height map / raycasts), seed from the largest connected valid component with similar lighting, diffuse. Probes keep grid positions. Part of item 1. **Direct** for terrain, **adapted** for meshes.
7. **SH fitting hygiene.** Fit RGB in 9 fixed directions and convert to SH9 with a constant 9×9 matrix; use a relative loss (SMAPE) so dark forest-floor probes count; mask invalid samples. Applies to item 3, any compressed probe store, and impostor-lighting fits in **B4**. **Direct**.
8. **Two-level adaptive density.** A coarse grid over the 520 m map plus a dense brick around plaza and colonnade, sharing boundary probes (no seams). The talk's numbers warn that traversal costs as much as weight evaluation, so keep it to an AABB test or one indirection texture. **Adapted**.

## Not applicable

- **Per-voxel radiance MLPs at 1-inch density** and the **GQN latent decoder:** abandoned by the talk itself; hours of bake/training per tiny scene or 3–10 ms per 64-texel brick. Not feasible.
- **Hypernetwork:** ~4 TB data, 18 h GPU training, PCA over many maps; pays off only at ~200k probes rebaked daily. Our few thousand probes fit directly (items 2–3).
- **Per-node radiance MLP grid:** non-linear, so no cross-fading for time of day or lamps (CoD summary item 7).
- **BVH-vs-BVH link culling and SSE inference:** production-scale bake engineering we do not need.
- **Virtualized volume with page-miss compute jobs:** needs GPU feedback/compute (WebGPU); item 4's clipmap avoids page faults.
- **UberBake-style linear compositing of many light sets:** the constraint behind the design, but Render Lab has only sun and lamps on/off.
