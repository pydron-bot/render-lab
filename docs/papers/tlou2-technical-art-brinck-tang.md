# The Technical Art of The Last of Us Part II

**Source:** Waylon Brinck (Technical Art Director) and Qingzhou "Steven" Tang (Technical Artist), Naughty Dog, SIGGRAPH 2020 Advances in Real-Time Rendering in Games course. Slides only (114 pages), **no speaker notes**, and most slides are screenshots, tool UIs or videos with a title. Code is on a handful of slides (several labelled "hack — do not steal"). This summary rests on the code, titles and images; anything beyond that is *inferred*. Topics: the layered **uber shader**, **heightmap** blending and derivative normals, **wetness** (with caustics), **eyes**, **glass** (fake interiors, rain on glass, thin film, blurry refraction) and **snow** (particle-driven deformation with POM depth output).

## Summary

**Uber shader.** Every material is a stack of layers (concrete → linoleum with border blend → wetness → dirt → moss → leaves) authored in an in-engine layer UI. Each layer has the standard channels (colour, roughness, specular, metallic, AO, normal, height, translucency, fuzz — shown on a sphere chart) and optional **shader packages** that swap the BRDF (character skin, eyes, cloth, etc.). Layers are combined by **blend masks** driven by height maps, vertex colour and texture; **UV streams** per layer (scroll speed, flow, slope-dependent speed, world/object/UV projection, motion vectors for flow). A **border blend** adds an edge band where one layer meets another (peeled paint showing a lighter rim). **G-buffer decals** stack on top as "virtual decal layers" in the same UI.

**Heightmaps.** Layers blend by height so pebbles poke through mud; height also drives **POM**. Screen-space effects (SSAO at height-blended edges) see it. **Derivative normals:** in a blend region, compute a normal from the height field with screen-space derivatives of the displaced world position (`cross(ddy(p), ddx(p))`), then remove the faceting by subtracting the same derivative normal at height 0 and adding the smooth vertex normal: `n = n_faceted(h) − n_faceted(0) + n_vertex`. That gives per-pixel normals for blend transitions without authored normal maps.

**Wetness** extends Uncharted 4's: a wetness mask per pixel (rain exposure, puddles, characters), a separate **specular normal** for the water film (diffuse keeps the underlying normal), animated drips on characters (flow maps / drip masks over time), and **caustics** inside the BRDF from the droplet model "given only the normal and height":
```
caustic = 0.8 + 0.2·N·L + 7·(1 − Nspec·L)^8          // refractive brightening/darkening
caustic *= saturate(1.05 − (1 − Nspec·L_unclamped)^5) + 0.05   // refractive shadowing
```
"Artistically tuned against reference" (and, on the next slide, "GIANT HACK… get a programmer to help").

**Eyes.** Shadows and IBL occlusion on the eyeball, **iris caustics** (a focal spot moved opposite the light in tangent space, brightness ∝ 1/radius², masked by N·L), a **limbus** darkening ring that moves with N·L to fake refraction, a tear line, and **retro-reflective eyes** (animal/infected eye shine): a GGX lobe evaluated with N = L (so it peaks toward the light), tinted, with thin-film interference, masked by the pupil.

**Glass.** Premultiplied alpha, screen refraction, **blurry refraction** (multi-layered via blurred scene mips), **deferred fake interiors**: **cubemap interiors** by intersecting the view ray with a box behind the window (back, side and top planes chosen by `sign(V·T)`, `sign(V·B)`; nearest intersection; transform to cube space; depth for sorting). **Rain on glass**: droplets as ID-masked flipbook/texture tiles whose time is warped by a **monotonic** noise so drops stutter but never move backwards:
```
noisedTime = (6.4t + 1.4 sin(2.5(t+o)) + 0.205 sin(7.3(t+o)) + 0.081 sin(12.3(t+o))) · 0.167
time' = lerp(t, noisedTime, speedRandomness)
```
**Fake thickness** for glass from 4 texture samples + simple math. **Thin film interference** ("SeemsLegitThinFilm"): per RGB wavelength (700/510/440 nm), phase from film thickness / N·L with an optional half-wave shift, amplitude `|cos(π·phase)|`, faded by a coherence length of ~1500 nm, lerped in by film strength × N·L.

**Snow.** A **particle render target** (Artem Kovalovs): footprints, horse hooves, bodies and blood are particles rendered into a top-down deformation/material target around the player (the debug view shows trails as red strokes). **POM with depth output** (Vincent Marxen): snow is parallax-mapped from that target and writes depth, so feet sink in, contact shadows and other effects line up. Blood soaks into the deformed snow. "It's all systemic, so we get things like this for free."

Closing lessons: recreate physical phenomena, write good code, elevate the team, be a bridge between art and engineering.

## Techniques

- Layered uber material with per-layer channels, BRDF "shader packages", height/vertex/texture blend masks, border blend, per-layer UV streams; decals as virtual layers.
- Height-based layer blending + POM; **derivative normals** from height with de-faceting.
- Wetness mask, separate specular (film) normal, animated drips, **caustic term in the BRDF**.
- Eye shading hacks: iris caustics, moving limbus, tear line, **retro-reflection via GGX with N = L** + thin film.
- **Cubemap interior mapping** (box intersection in tangent space), blurry refraction, premultiplied glass.
- **Rain on glass** with monotonic randomised time; fake thickness.
- **Thin-film interference** approximation on specular.
- **Particle-driven deformation render target** + **POM with depth output** for snow.

## For Render Lab

1. **A4 wet stone: TLOU2's caustic term and specular normal.** A4 already plans dual normals (diffuse = stone, specular = water layer); add the caustic modulation (bright fringes and refractive shadowing under drops) as a toggle. Cheap, a few ALU. **Feasibility: direct.**
2. **D2/D4 derivative normals for blend transitions.** Where terrain layers, moss or mud blend by height, derive a normal from the height with `dFdx/dFdy` of the displaced position and the de-faceting trick, instead of needing a normal map per blend. Also useful for the mud map (`mud.ts`) edges. **Feasibility: direct** (`dFdx/dFdy` on world position; note 2×2-quad faceting, which the trick removes).
3. **D4 border blend** for moss/dirt decals and the terrain layers: an edge band at the transition (rim colour/roughness), driven by the same height-blend mask. **Feasibility: direct.**
4. **New snow mode extension (E10): particle-driven deformation.** E10 plans snow accumulation; TLOU2's systemic version is the existing **mud map** idea applied to snow: footprints, the boat's bow at the shore, the A3 wake and bodies stamp into a camera-centred top-down target (`mud.ts` already stamps a deformation map with max blending), and the snow surface reads it with **POM that writes depth** (`gl_FragDepth`) so the camera, trees and shadows meet the deformed surface. Show: deformation target. **Feasibility: direct** (POM depth output works in WebGL 2 at the cost of early-Z on those pixels).
5. **Cubemap interior mapping** for the plaza's shop windows (E6's `RectAreaLight` shop window): a fake room behind the glass by box intersection, with TLOU2's code as the reference. Cheap and very effective at a distance. **Feasibility: direct.**
6. **Rain on glass** for a lantern or a window pane in the rain preset, with the monotonic randomised droplet time. **Feasibility: direct.**
7. **Thin-film interference** as an option on G2's layered material (oil on the wet plaza, soap-bubble or beetle sheen) — the cheap RGB-wavelength version as a comparison to Substrate's thin-film. **Feasibility: direct.**
8. **G3 eye extras:** iris caustics and moving limbus for the character corner, and a **retro-reflective eye-shine** demo (a deer or cat at the forest edge at night, lit by the camera flashlight) with N = L GGX. **Feasibility: direct.**
9. **Layer authoring view** for G2: the TLOU2 sphere chart (each channel 0 → 1 per row) is a useful reference panel next to the PBR chart. **Feasibility: direct.**

## Not applicable

- The art pipeline itself (layer UI, shader packages, virtual decal layers in Naughty Dog's tools) — Render Lab has no material editor; the ideas map onto the Batch 0 feature layer.
- Character-specific wetness animation on skinned meshes (no characters beyond G3's bust).
- PS4 details and costs: none were given.
