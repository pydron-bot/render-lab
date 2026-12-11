# Efficient Screen-Space Subsurface Scattering Using Burley's Normalized Diffusion in Real-Time

**Source:** Evgenii Golubev (Unity Technologies), SIGGRAPH 2018 Advances in Real-Time Rendering in Games course, part of Unity's HDRP session ("Hello again" — he spoke after a colleague). Slides with speaker notes (62 pages, the last five are the session's shared reference list). The talk is short by design ("due to time constraints, I will be brief") and describes how HDRP implements SSS: Burley's normalized diffusion profile, importance-sampled on a disk in screen space, renormalised as a bilateral filter, plus two cheaper models for back-lit translucency.

Related: [Real-Time SSS via ReSTIR Path Tracing and Diffusion](realtime-sss-restir-diffusion-zhang-deon.md) is the 2025 path-traced successor; this talk is the screen-space baseline it improves on. [Callisto](callisto-protocol-characters-jimenez.md) covers the skin BRDF around it.

## Summary

SSS is light entering a surface, scattering many times and leaving somewhere else. With isotropic multiple scattering it is modelled by a radially symmetric **diffusion profile** R(r). The first real-time approach (d'Eon) fitted measured profiles with a sum of four Gaussians: separable, and repeated small Gaussians add up to a big one. Games cut that to one or two Gaussians plus a Dirac (a lerp between blurred and sharp), done in screen space. Two problems: two Gaussians can't match single **and** multiple scattering together (the sharp peak and the long tail), and seven parameters with no physical meaning are hard for artists.

HDRP switched to **Burley's normalized diffusion** ("Disney SSS"):

`R(r) = A·s · (e^(−s·r) + e^(−s·r/3)) / (8π·r)`

Two parameters, both colours: volume albedo **A** and shape **s**, inversely proportional to the scattering distance (which is what the UI exposes). It fits Monte Carlo reference data including single scattering. It is **not separable** and not a Gaussian, but it is **normalised**, so it can be used directly as a PDF and the whole effect becomes an **energy-conserving blur** of a radiance buffer.

The pipeline:
- **Lighting pass:** compute incident light at the entry point, apply diffuse transmission into the surface, apply entry albedo according to the texturing mode, write to a subsurface radiance target.
- **SSS pass:** bilateral-filter that radiance with the profile around each exit point, apply exit albedo, apply diffuse transmission out toward the viewer.

It is a full-screen compute shader with LDS caching. On PS4, 21 samples per pixel, convolution plus merging the diffuse and specular buffers takes **1.16 ms** for the scene shown. Against Jimenez's latest Gaussian-mix model, Burley looks the same or better and is far easier to tune, and keeps **sharper normal-map detail** at the same scattering distance.

## Techniques

### Diffusion profile and texturing
- Volume albedo = surface albedo, so SSS and diffuse match.
- **Diffuse transmission** at the boundary uses the Disney diffuse BRDF's Fresnel-like formulation rather than Lambert, so that when the scattering distance falls inside one pixel, SSS and the plain diffuse BRDF look the same (consistent LOD with distance). No specular transmission; doesn't extend to low-albedo materials like glass.
- **Two albedo texturing modes:**
  - **Post-scatter:** albedo applied once at the exit point. For scans and photos whose albedo already contains colour bleed. Preserves detail.
  - **Pre- and post-scatter:** √albedo at entry and exit (the √ split is standard practice; the notes only say albedo is applied at both, *inferred*), which blurs albedo for a softer look.

### Disk sampling
- Samples precomputed offline and placed on a disk around the exit point; projecting disk samples onto the real surface is "basically SSS using photon mapping".
- **Importance sample radius** by the profile's PDF, using the colour channel with the **largest scattering distance** (red for skin) since it has the most variance.
- The CDF isn't analytically invertible; invert it numerically with **Halley's method** (Newton with a second derivative), converging to full float precision in 2–4 iterations. Done offline.
- **Angle** from the Fibonacci sequence (good disk/sphere coverage, also handy for probe filtering).
- Convolution = Monte Carlo sum = a dot product of samples and weights. Samples cluster near the centre where most energy is.

### Bilateral filtering
- Projected disk samples don't lie at their planned distance from the exit point. Correct the **profile value** with the real distance: `R(√(r² + d²))`, d the depth difference (ignoring perspective; Mikkelsen 2010 handles it properly).
- The **PDF** can't be corrected that way (it is ∝ 1/area per sample, and screen-space surface area is unknown — "try computing the surface area of an ear in screen space"). So **normalise the weights to sum to 1**: `I ≈ Σ wᵢ L(…) / Σ wᵢ`, `wᵢ = R(√(rᵢ²+dᵢ²)) / p(rᵢ)`. Energy conservation stands in for the missing area term, and depth-aware weights stop background and foreground bleeding into each other.
- **Disk orientation:** screen-parallel (0th order, a plain screen-space disk; poor at grazing angles but "performs quite well in practice") or the tangent plane (1st order; needs the interpolated vertex normal, which the G-buffer doesn't keep, and the shading normal can even face away). Future work: tangent plane from the depth buffer.

### Translucency (back lighting)
- **Thin objects** (foliage, ears) — Jimenez's model: assume a slab of constant thickness from an **artist thickness texture**, back normal = −front normal, uniformly lit back face. Front and back share **one shadow-map fetch**. The profile's contribution over the back face is integrated **analytically**; transmit twice and apply front albedo.
- **Thick objects:** the back face can shadow the front, so shadows can't be shared. Thickness from the shadow map's distance to the nearest occluder alone fails on fine features (shadow-map precision), so use **max(shadow-map thickness, baked thickness texture)**, letting artists paint over shadow-map problems. "Requires some tweaking".

### Making it fast
- One full-screen compute pass. 4 wavefronts per thread group, threads in **Z-order**, an LDS cache of radiance + linear depth with a **2-texel border**.
- Stencil tagged with material type in the G-buffer pass → hierarchical stencil → whole tiles skipped. The lighting pass also tags the SSS buffer so the SSS pass doesn't do per-pixel stencil tests.
- Both transmission events evaluated in the lighting pass ("conceptually wrong", visually close) so the SSS pass needn't read normals.
- **Sample LOD** by the filter's screen footprint: off for sub-pixel disks, **21** samples for medium, **55** for large. Transitions are invisible.
- **Random per-pixel rotation** of the sample pattern trades structured undersampling for noise, which TAA cleans up.

### Limitations
- The profile is importance-sampled but the lighting isn't, so high-contrast lighting (a hard checkerboard of lit/unlit) is noisy; TAA hides it.
- Huge kernels on screen scatter samples far apart and thrash the texture cache.
- Thick translucency's assumptions break on complex shapes. Future: shade the nearest back face and integrate it in another screen-space pass.

## For Render Lab

G4 already plans an SSS selector with "separable Burley-profile SSS". This talk says Burley is **not separable**; the practical form is a single disk-sampled pass. That changes G4, and the thin-slab model is a cheaper answer for B2's back-lit leaves.

1. **G4 screen-space mode = Golubev's disk filter, not a separable blur.** The forward pass writes diffuse irradiance (not × albedo) for SSS materials into an extra MRT target plus a material mask; one full-screen pass reads it with 21 or 55 precomputed disk samples (importance-sampled by the red channel's profile, Fibonacci angles, generated in JS at startup with Halley inversion), random per-pixel rotation from the Batch 0 blue noise, `R(√(r²+d²))/p(r)` weights normalised to 1, then multiplies exit albedo and adds specular back. **Post-scatter / pre+post** albedo toggle. Keep the Burley vs 2-Gaussian toggle as a comparison. **Feasibility: direct** as a fragment pass; on the WebGPU port a TSL compute pass with a workgroup-shared radiance/depth tile (the talk's LDS layout) is the faster version.
2. **Sample LOD by footprint** (off / 21 / 55) and skipping non-SSS pixels by the mask, so the character corner costs nothing when off screen. **Show: SSS samples** heat map. Where: G4. **Feasibility: direct.**
3. **Distance consistency:** use the Disney-diffuse transmission term so that when the scattering radius drops below a pixel SSS fades into the plain diffuse BRDF without a visible switch. Where: G3/G4. **Feasibility: direct.**
4. **Thin-slab translucency for foliage.** Thickness from vertex colour (or a texture), back normal = −front, one shared shadow lookup, an analytic Burley transmission term. Cheaper than B2's "thickness from the sun's shadow map" and avoids its precision problems on thin leaves; keep the shadow-map version for trunks and the bust, using **max(shadow-map, baked)** thickness as the talk does. Where: B2, G4. **Feasibility: direct.**
5. **Scattering distance as the exposed control** (a colour picker for mean free path, with A = albedo), not raw Gaussian widths. Where: G4's panel. **Feasibility: direct.**

## Not applicable

- Hierarchical stencil, wave/LDS scheduling details and Z-order thread layout: console compute tuning. Only the shared-memory tile idea survives the WebGPU port.
- Specular transmission and low-albedo media: out of the model's scope, and not needed in Render Lab.
- The PS4 timing (1.16 ms at 21 spp) is the only number given; it doesn't transfer to a browser.
