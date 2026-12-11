# Hemispherical Lighting Insights from the Call of Duty Production Lessons

**Source:** Thomas Roughton (presenter, Activision Central Tech), with paper co-authors Peter-Pike Sloan, Ari Silvennoinen and Peter Shirley. SIGGRAPH 2024, *Advances in Real-Time Rendering in Games* course. The talk is based on the Activision technical memo *Hemispherical Lighting Insights* (ATVI-TR-24-01, May 2024, https://research.activision.com/). Code for HLSH, the oriented hemisphere multiply and the HHD solve: https://www.shadertoy.com/view/lcVSDh. It covers how Call of Duty encodes and evaluates baked secondary (indirect) diffuse lighting: lightmap encodings, a new "hemisphere + highlight direction" model, cheap hemisphere and cone occlusion of SH probe lighting, and turning runtime AO into a visibility cone.

## Summary

Call of Duty bakes nearly all secondary diffuse lighting (bounce, sky, emissives, static and "residual" lights) into three stores: **lightmaps** for simple static meshes, **surface light probes** (a local volume of probes) for static meshes that are hard to unwrap, and a **light grid** of probes that dynamic objects resample. Probes are quadratic spherical harmonics (SH, 9 coefficients); lightmaps use the IrradZ encoding of an ambient-plus-direction model. The talk's thread is that this lighting lives on a **hemisphere** (the half-space above the surface), and treating it as a full sphere wastes accuracy and makes normal-mapped surfaces "glow" with light from behind them.

Four contributions follow from that. (1) Fit lightmap parameters by least squares **over the hemisphere** (hemispherical Gram matrix) and **search** for the highlight direction instead of taking SH's "optimal linear direction"; this more than halves error in their example. (2) Replace the ambient term of AHD by a **hemisphere light**, giving **HHD**, which can encode constant ambient plus one directional light exactly and, unlike AHD, can be solved cheaply from linear SH at runtime, so blended light sets look right. (3) A cheap **quadratic-SH-to-linear hemisphere multiply** done in world space (no SH rotation), and a 4-term hemispherical basis **HLSH** that keeps irradiance along the vertex normal exact; this removes light leaking onto normal-mapped details lit by probes. (4) The same multiply generalised to a **cone**, so runtime AO (visibility + average unoccluded direction) becomes a cone of visibility that occludes the SH lighting directionally, which grounds objects far better than multiplying irradiance by the AO scalar.

## Techniques

### Least-squares projection and SH basics (the talk's toolkit)

- Approximate a signal by coefficients `a` over basis functions `A(ω)`: `f(ω) ≈ Σ aᵢ Aᵢ(ω)`. Squared error `E = ∫Ω (a·A(ω) − f(ω))² dω`; setting `dE/da = 2∫Ω A(ω)(a·A(ω) − f(ω)) dω = 0` gives `∫Ω A(ω) f(ω) dω = (∫Ω A(ω)Aᵀ(ω) dω) a`, i.e. **moments = Gram matrix G × coefficients**, so `a = G⁻¹ ∫Ω A(ω) f(ω) dω`. Works for any linear basis; G may be badly conditioned depending on basis and domain.
- SH is orthonormal **over the sphere**, so `G = I` and least-squares coefficients are just the projections; Monte Carlo: `a = (1/N) Σ f(ωᵢ) Y(ωᵢ)`. This is optimal only for error over the whole sphere.
- Bands: L0 constant; L1 (linear SH, 4 coefficients) is a rearranged direction `[−y, z, −x]`; L2 (quadratic SH, 9 coefficients total) is `xy, −yz, 3z²−1, −xz, x²−y²` (unnormalised). Linear → blending/interpolation is well behaved; rotationally invariant.
- Convolution with a radially symmetric kernel is a per-band scale (zonal harmonics). Radiance → irradiance (normalised cosine lobe): `i = [r₀, ⅔ r₁, ¼ r₂, 0, −1/24 r₄, …]`.

### Directional lightmaps and AHD

- Scalar lightmaps store `∫Ω+ R(ω) cos θ / π dω` (times albedo at runtime); they lose variation over the hemisphere so normal maps go flat. Directional models fix that: SH, ambient cube, H-basis, AHD, Ambient Dice, spherical Gaussians (the latter cited as higher quality, incl. specular, but too big for CoD's scalability range down to mobile).
- **AHD** (Ambient + Highlight Direction): `I(n) = Ca + max(n·d, 0) Cd`. Used from Quake III to The Last of Us and many Activision titles. Problem: nonlinear, so storing `Ca, Cd, d` in a texture and filtering overshoots: the irradiance along the hemisphere normal ("IrradZ") between two texels can exceed both endpoints.

### IrradZ encoding (Sloan & Silvennoinen 2018, recap)

- Store **scalar irradiance along the vertex normal `Iz`**, an **ambient weight `wa`** (luminance only) and the **highlight direction `d`** (octahedral encoded); reconstruct `Ca = Iz·wa`, `Cd = Iz(1 − wa)/d_z` (d in tangent space, z = vertex normal). `Iz` interpolates linearly, so the value along the vertex normal is always exact and accuracy near it improves.
- With block compression: **2.5 bytes per texel**.

### HHD: Hemisphere and Highlight Direction

- Observation: the best AHD fit to **constant ambient radiance** is not `Ca = ambient, Cd = 0`. Because the surface itself blocks the lower hemisphere, irradiance falls off as the normal tilts away from the vertex normal `nv`; the exact answer is `Ca = Cd = ½·ambient, d = nv`, i.e. `ambient × (1 + n·nv)/2`, which is exactly a **hemisphere light**.
- Ambient 1 plus a directional light along +X (`R(ω) = 1 + max(n·[1,0,0], 0)`) has **no exact AHD solution**: the IrradZ-constrained optimum is `Ca = 0.1191, d = [0.3346, 0, 0.9424], Cd = (2 − Ca)/d_z`.
- **HHD** swaps the ambient term for a hemisphere light around the vertex normal:
  `I(n) = Ca (1 + nv·n)/2 + max(n·d, 0) Cd`, or in IrradZ terms
  `I(n) = Iz ( wa (1 + nv·n)/2 + (1 − wa) max(n·d, 0)/d_z )`.
  Same stored data as IrradZ (Iz, wa, d); ambient + one directional light is now exact.
- **Self-bounce** comes almost free: light blocked by the surface's own hemisphere is `1 − (1 + nv·n)/2`; reflected self-bounce `≈ α · Iz · (1 − nv·n)/2` (α = albedo). Visible on high-albedo materials (their example: a white cushion). Enlighten used the same trick.
- Quality vs AHD with the new solve is a wash (RMSE on five Bernhard Vogl probes: AHD 0.0865 / 0.0866 / 0.0102 / 0.0241 / 0.0857 vs HHD 0.0567 / 0.1003 / 0.0136 / 0.0205 / 0.0933). The reason to switch is blending (below).

### Fitting IrradZ/HHD from baked SH (offline)

The bake has radiance SH `r` (quadratic) per texel; irradiance `i = r × [1, ⅔, ¼]`. Minimise `E = ∫Ω+ (I(ω) − Y(ω)·i)² dω` **over the upper hemisphere only**. Three parameters, three strategies:

- `Iz`: sample it directly, `Iz = ∫Ω+ R(ω) cos θ/π dω = (2/√(3π)) r₁⁰` (tangent-space SH sampled over the hemisphere), or approximate by `Y(nv)·i` with world-space SH on curved surfaces.
- `wa`: linear, closed-form least squares
  `wa = (a − d)ᵀ G (i/Iz − d) / ((a − d)ᵀ G (a − d))`,
  with `a = SHConvCosine([√π, 0, √(3π)/2, 0])` (the hemisphere light's irradiance in SH) and `d = SHConvCosine((π/d_z) Y(d))` (the directional light's irradiance in SH).
- `d`: nonlinear; **golden-section search in θ** starting from the optimal linear direction, computing `wa` and the error at each step; optionally an outer loop over φ for a slight further gain.
- **Use the hemispherical Gram matrix** `G_Ω+ = ∫Ω+ Y(ω)Y(ω)ᵀ dω`, not the identity. For quadratic SH (index 0 = L0, 1–3 = L1 m = −1,0,1, 4–8 = L2 m = −2..2, tangent space): diagonal all ½, off-diagonals `G[0,2] = √3/4`, `G[1,5] = G[3,7] = 3√5/16`, `G[2,6] = √15/16` (symmetric), rest 0. Intuition from the notes: "if you're only looking up, the fact that the ground is green doesn't matter to you". Example: RMSE 0.0473 (spherical) → 0.0166 (hemispherical).
- **Why not the "optimal linear direction"** `d = [−l₁¹, −l₁⁻¹, l₁⁰]/‖…‖`: projecting HHD into linear SH gives `(√π/2)[2Ca + Cd, −√3 Cd d_y, √3(Ca + Cd d_z), −√3 Cd d_x]`, so that direction is `[Cd d_x, Cd d_y, Ca + Cd d_z]` normalised: **polluted by the hemisphere term**, pulled toward the normal, and it does not round-trip. Higher SH bands can also skew it. Searched direction + hemispherical error vs. optimal linear + spherical error: RGB RMSE 3.795/4.874/5.159 → 1.514/1.805/1.597 ("more than halves" the error); visibly brighter, correct sphere edges.

### Blending light sets through linear SH

- CoD blends several baked lightmaps at runtime (lights on/off, doors open/closed; see Sloan & Silvennoinen, Advances 2020) into one lightmap that is then sampled; lighting updates are decoupled from shading.
- Blending HHD parameters directly (even luminance-weighted `Ca` and `Cd d`) is far from the reference. Instead: **HHD → linear SH → blend → solve back to HHD**. Linear SH has the same number of free parameters, and because HHD is a valid hemispherical lighting setup the inverse is closed form:
  - `[b_c, b_x, b_y, b_z] = (2/√π) [l₀, −l₁¹/√3, −l₁⁻¹/√3, l₁⁰/√3]`
  - `Iz = [b_x, b_y, b_z]·n`
  - `Ca = ((2b_c − Iz) − √((2b_c − Iz)² − 3(b_c² − ‖b_xyz‖²))) / 3`
  - `Cd = ‖b_xyz − Ca n‖`, `d = (b_xyz − Ca n)/Cd`
  (n here is the hemisphere/vertex normal.) Cheap enough for the blend shaders; biggest win on steep normals, where energy moves from diverging directional lights into the hemisphere term and the highlight stays grazing.

### Hemisphere occlusion for SH probes (normal-mapped surfaces)

- Evaluating probe irradiance at the per-pixel normal ignores that the **geometric** surface blocks the lower hemisphere: light leaks onto normal-map details and probe-lit objects mismatch adjacent lightmapped ones.
- Correct operation: multiply radiance by the hemisphere around `nv` **before** convolving to irradiance, i.e. multiply by `G_Ω+` in tangent space. But the SH is world space and rotating quadratic SH costs ~57 multiplies/FMAs (Hable 2014).
- **Quadratic → linear multiply in world space** (no rotation): output linear SH `p` from input quadratic `l`, with `n_sh = [−n_y, n_z, −n_x]`:
  - `p₀ = l₀/2 + (√3/4)(n_sh·l₁)`
  - `p₁ = (√(3π)/2) Iz n_sh + ½(l₁ − (n_sh·l₁) n_sh) + (3√5/16) p₂`
  - `p₂` = a 3×5 matrix in the normal's components times `(l₂⁻², l₂⁻¹, l₂⁰, l₂¹, l₂²)`; row 1: `(2n_y²−1)n_x, −(2n_y²−1)n_z, √3 n_y n_z², −2n_x n_y n_z, (n_x²−n_y²+1)n_y`; row 2: `−2n_x n_y n_z, (2n_z²−1)n_y, √3(1−n_z²)n_z, (2n_z²−1)n_x, (n_y²−n_x²)n_x`; row 3: `(2n_x²−1)n_y, −2n_x n_y n_z, √3 n_x n_z², −(2n_z²−1)n_z, (n_x²−n_y²−1)n_x` (transcribed from the slide).
  - i.e. constant from L0 and the zonal L1 term; linear band = scaled IrradZ along the normal + half the non-zonal L1 + projected L2.
- **Low-end path (per vertex):** in the vertex shader sample the SH grid, hemisphere-multiply to linear SH, solve to (luminance) HHD, pass `Iz` and `Cd·d` (world space). Pixel shader: `Ca = Iz − max(Cd d·nv, 0)`, `I(n) = Ca (1 + n·nv)/2 + max(Cd d·n, 0)`. Keeps normal-map variation at low cost.
- **High-end path (per pixel): HLSH.** A hemispherical, IrradZ-constrained variant of linear SH: `I(n) = Iz n_z + Ca(1 − n_z) + c_x n_x + c_y n_y` (tangent frame), basis `[z, 1 − z, x, y]`; the z weight is always IrradZ, so the vertex-normal value is exact. Radiance quadratic SH → occluded HLSH:
  - `Ca = sh₀/(4√π) + 2203/(8192√(3π)) sh₂ − 7√5/(128√π) sh₆`
  - `c_x = −2573/(4096√(3π)) sh₃ − 11√15/(128√π) sh₇`
  - `c_y = −2573/(4096√(3π)) sh₁ − 11√15/(128√π) sh₅`
  (tangent-space indices), evaluated in world space with the same oriented-frame trick. Loses some of the skew full quadratic SH can have but rings less; close to the full hemisphere multiply. The HLSL `SH_ProjectToHLSHConeMultiplyRGB(sh[9], N, cosAlpha)` on the slide (and ShaderToy) is mostly folded constants.

### Cone occlusion from runtime AO

- GTAO-style runtime AO yields a **visibility cone**: average unoccluded direction `d_cone` (uniform weighted) and cosine-weighted visibility (they cite Jimenez et al.; the slide says [JWPJ20], the reference list has the 2016 memo *Practical Realtime Strategies for Accurate Indirect Occlusion*).
- A cone of radiance is a sphere light; its irradiance (cone above the horizon) is `sin²(α) cos(θ)` (Snyder 1996), θ = angle between cone axis and `nv`. The slide gives `cos α = √(1 − visibility) / cos θ`. *(Note, inferred: solving `visibility = sin²α cos θ` literally gives `cos α = √(1 − visibility/cos θ)`; check the memo before implementing.)*
- **Cone Gram matrix** `G_α = ∫₀^{2π}∫₀^{α} Y Yᵀ sin θ dθ dφ`: same sparsity as `G_Ω+`, entries are polynomials in `c = cos α`, e.g. `G₀₀ = (1−c)/2`, `G₀₂ = (√3/4)(1−c²)`, `G₁₁ = G₃₃ = ¼(2 − 3c + c³)`, `G₂₂ = ½(1 − c³)`, `G₀₆ = (√5/4)c(1−c²)`, `G₂₆ = (√15/16)(1 + 2c² − 3c⁴)`, `G₁₅ = G₃₇ = (3√5/16)(c²−1)²`, `G₄₄ = G₈₈ = (1/16)(1−c)³(8 + 3c(3+c))`, `G₅₅ = G₇₇ = ¼(2 − 5c³ + 3c⁵)`, `G₆₆ = ⅛(4 − 5c + 10c³ − 9c⁵)`. At c = 0 it reduces to `G_Ω+`. Swapping it in turns the hemisphere multiply into a cone multiply; HLSH's coefficients become polynomials in cos α (the code's `cosAlpha`; 0 = hemisphere).
- Pitfall/approximation: the multiply is taken about the normal as the cone centre; if the cone axis tilts away from the hemisphere normal it is less accurate, but HLSH degrades gracefully.
- Results (images): no occlusion → hemisphere occlusion (most leaks gone) → AO scalar multiply (leaks come back from the normal map, looks like corner darkening) → **AO cone occlusion** (directional, grounding shadows behind a monitor and crate, probe-lit objects integrate with lightmapped walls). Bent normals are named as the older, coarser alternative.

### Conclusions stated

Hemispherical occlusion matters (normal maps must not glow); linear bases and least squares are the tools; if the function lives on the hemisphere compute error on the hemisphere; blend in linear space; use the HLSH cone/hemisphere multiply.

Not covered: specular (the talk is diffuse only; spherical Gaussians are mentioned as the option that also gives specular), probe placement or leaking between probes, bake times or GPU timings (no ms figures are given).

## For Render Lab

Render Lab's indirect today: `scene.environment` = PMREM of the sky or of the `probe.ts` cube; three samples the PMREM's roughest level at the shading normal for diffuse; a `HemisphereLight` stands in when IBL is off; `topdown.ts` multiplies `indirectDiffuse` and `indirectSpecular` by a scalar; GTAO is three's `GTAOPass`, which multiplies the **whole frame** (sun included) after shading and outputs no bent normal. Ideas, most valuable first:

1. **SH9 ambient with hemisphere occlusion (HLSH).** Project the sky capture / probe cube to quadratic SH (three's `LightProbeGenerator.fromCubeRenderTarget`, or our own small reduction pass on the 128 px cube) and evaluate diffuse ambient in a patched `lights_fragment` with the HLSH projection from the ShaderToy, using the interpolated geometric normal as `nv` and the normal-mapped normal as `n`. Fixes light leaking on the POM cobbles, the terrain detail normals and future bark/detail normals; ships with a toggle "Ambient: PMREM / SH / SH + hemisphere occlusion" and a "Show: indirect diffuse" view. Fits **D5** (detail normal and micro-shadowing) or **new**. **Direct** (a GLSL port of ~60 lines; check `LightProbeGenerator` accepts our half-float cube, else read back the float `rawRT`).
2. **AO applied to indirect light only, as a cone.** Run GTAO before the lit pass (three's `GTAOPass` already draws its own depth/normal prepass; render it to a texture first and sample it in materials by screen UV, as three does for `aoMap`), extend the GTAO shader to also output the **bent normal** (it is computed per slice in the GTAO paper but three's `GTAOShader` discards it), convert visibility to `cos α`, and feed `(d_cone, cos α)` into `SH_ProjectToHLSHConeMultiplyRGB`. Bonus: sunlit surfaces stop being darkened by AO (a physical error of the current post multiply). Compare "AO: post multiply / indirect scalar / cone". Fits **new** (alongside E "Screen-space GI / bent normals"). **Adapted**: needs the AO pass reordered before shading and a modified GTAO shader; cost is one extra full-res RT read per pixel.
3. **Top-down occlusion as a visibility cone.** `worldOcclusion()` already marches 8 horizon directions; also accumulate the open-sky direction (directions weighted by their unblocked sky) into a large-scale bent direction and turn `cover`/`horizon` into a visibility, then into `cos α`. Combine with the GTAO cone (intersect: smaller cone, axis blend — inferred, not from the talk) and run one cone multiply on the sky SH. The forest floor then sees sky only through canopy gaps and valley walls lose sky light directionally rather than uniformly. Fits **new** (extends v0.4.0 top-down occlusion). **Adapted**: inferred combination rule; the talk only does a single AO cone.
4. **Per-vertex HHD for grass (and far trees).** In the grass vertex shader: sample the sky SH (later the probe grid), hemisphere-multiply around the terrain normal, solve to luminance HHD, send `Iz` and `Cd·d` to the fragment shader, which evaluates `I(n) = Ca(1 + n·nv)/2 + max(Cd d·n, 0)` with the rounded blade normal. Gives the blades sky-dependent, directional ambient for almost no fragment cost at 500k blades; the same with the crown-sphere normal as `nv` and the leaf/needle normal as `n` for foliage. Fits **B6** (grass upgrade) and **B2** (foliage lighting, generalising the "tilted up" normal trick). **Direct**.
5. **Self-bounce term.** Add `albedo · Iz · (1 − nv·n)/2` to indirect diffuse: the light a bright surface's own bumps reflect onto itself. Cheap and visible on the pale plaza stone, the colonnade and a future **snow mode** (E). **Direct** (needs `Iz` along `nv`, which items 1/4 produce).
6. **SH light-probe grid for indirect diffuse.** Replace "one plaza probe for the whole world" with a coarse grid over the 520 m area (e.g. 32×32 columns × 4–8 heights following the terrain), each probe a 16–32 px cube rendered at startup (low-detail scene, like `probe.ts`), reduced to SH9 and stored in 3D textures (`Data3DTexture`, e.g. 7 RGBA16F volumes or 3 for linear SH), trilinearly sampled and then hemisphere/cone-multiplied (items 1–2). Forest interiors get green-brown bounce, the plaza keeps its own, and the lake shore sees the lake. Keep PMREM for specular. Debug view: probe spheres. Fits **new** (a "Batch F: indirect lighting" or under E). **Adapted**: bake cost (a few thousand small cube renders; spread over frames or bake offline to a file), and leaking through thin walls is not addressed by the talk. A WebGPU compute reduction would speed the bake but is not required.
7. **Blend lighting in linear space for time of day and lamps.** Today the probe re-bakes and swaps when the sun moves, and the sky PMREM is replaced outright. With SH, keep two sets (previous and new bake) and cross-fade coefficients over a second or two; for night, bake a "lamps on" contribution as a separate SH set and add/blend it by the lamps' state, the analogue of CoD's light sets. If an HHD form is used anywhere, blend through linear SH and solve back (closed form above). Fits **E** (weather state machine) / **new**. **Direct**.
8. **Hemispherical least-squares when fitting anything to a surface.** Whenever we fit a compact model per surface (e.g. a terrain "ambient" map in item 9, or impostor lighting in **B4**), fit over the upper hemisphere with `G_Ω+` instead of plain SH projection. Bake-time maths only. **Direct**.
9. **Terrain directional lightmap in IrradZ/HHD form** (lower priority). The terrain is a height field covered by the same 520 m square as the top-down map; bake per texel (CPU or a GPU pass at startup) sky SH × top-down visibility into `Iz` (RGB), `wa` and octahedral `d` in two textures, and shade the terrain with HHD. This would bake the occlusion maths once instead of 29 height-map taps per pixel per frame. **Adapted** (no UV lightmapper needed thanks to the height-field parameterisation; dynamic sun means sky-only or a per-time-of-day re-bake).
10. **Specular occlusion from the same cone (not from the talk).** Use `d_cone` and `cos α` to attenuate `indirectSpecular` by the overlap of the visibility cone and the reflection lobe (Jimenez et al. 2016, which the talk cites for the cone), replacing the scalar `wao` on specular. Fits **B2** ("specular occlusion inside the crown") and the wet plaza. **Adapted** (needs item 2's cone; formula from the 2016 memo, not this talk).

## Not applicable

- **UV-unwrapped lightmaps with IrradZ block compression (2.5 B/texel):** Render Lab has no lightmap UVs or offline GI baker and a moving sun; only the height-field variant (item 9) fits.
- **Golden-section search for `d` and the full offline IrradZ solver:** only needed if we store AHD/HHD lightmaps; item 9 could use it, nothing else does.
- **Runtime blending of many baked lightmap sets** (doors, switchable lights): our scene has no such states beyond lamps on/off, covered by item 7 at probe level.
- **Surface light probe volumes for hard-to-unwrap static meshes:** a lightmap-pipeline concern; a probe grid (item 6) covers our case.
- **Quadratic SH rotation cost trade-offs and the mobile-to-PC scalability split:** relevant only insofar as the per-vertex path (item 4) is a cheap quality preset.
