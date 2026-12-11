# The Process of Creating Volumetric-based Materials in Uncharted 4

**Source:** Naughty Dog character shading artist, SIGGRAPH 2016 Advances in Real-Time Rendering in Games course. Slides with text (70 pages), no separate notes; the speaker's name isn't in the extracted text (Ke Xu's TAA talk refers to "[Yibing talk]" for hair transparency, so it is most likely **Yibing Jiang** — *inferred*). An artist's account of **fabric** and **hair** shading on PS4: micro-weave detail, cheap scattering, baked hair self-shadow, backlit scatter, and **shader packages**.

Related: [TLOU2 technical art](tlou2-technical-art-brinck-tang.md) is Naughty Dog's next step; [Frostbite strand hair](frostbite-strand-hair-tafuri.md) and [Indiana Jones hair](strand-hair-indiana-jones-kulikov.md) are the strand-based alternatives.

## Summary

**Early expectations vs reality.** The team treated the PS4 like a render farm (high-res maps, fully alpha-blended hair, MSAA, high-res shadows) and assumed implementing Disney's principled BRDF would make it look like a film. Neither held.

**Fabric.** Challenges: many fabric types and reflectance models, strong scattering, tileable micro-weave, volumetric self-shadow, imperfections. **Micro-weave** patterns modelled in Maya from twisted-tube rigs and baked to tileable maps rather than scanned (texture memory, clean mips, combinable). Layered: base colour + GGX → fabric BRDF → weave detail → aging → imperfections → small wrinkles, plus stitches and holes. **Reflectance:** for silk/velvet, anisotropic GGX vs Kajiya-Kay looked about the same under their lighting, so the cheaper Kajiya-Kay; for cotton/wool, a variant of Ready at Dawn's cloth model. **"Cheap SSS"** look: wrapped diffuse `diffuse = saturate(N·L + w)/(1 + w)` (0 < w < 1), then `scatterLight = saturate(scatterColor + saturate(N·L)) · diffuse`, `finalDiff = baseColor · scatterLight · shadow` — a tinted soft terminator.

**Hair** (cards, not strands — no time for tessellation). Fully alpha-blended high-res cards with MSAA and high-res shadows looked great but overdraw was too high, so most hair uses **dithered alpha + deferred + TAA** (ghosting when fast or far), with a **cutoff threshold** making strands thicker. Two reasons it looked like cards: vertex normals per card (fix: **unify normals** across the intersecting cards of a hairstyle, since high-res normal maps weren't affordable) and sharp sun shadows treating cards as opaque.
- **Self-shadow:** a precomputed self-shadow baked from 57 lights (tried 5 directional groups), shipped as one **non-directional baked shadow map** (512², second UV set). Can't replace in-game shadows (glows in the dark when other objects shadow it), so combine: in the **shadow pass set the alpha cutoff to 1** (thinner strands, softer cast shadow for free), and modify the baked shadow with light wrap `(|L·N| + w)/((1 + w)·(1 + w))` (w = 0.5) and an aperture from hair luminance (blond hair less shadowed).
- **Scatter between strands:** the same cheap-SSS term with `scatterColor = lerp((0.992, 0.808, 0.518), baseColor, 0.5)` — a reddish tint softens every hair colour.
- **Backlit scatter:** treat the hair as a sphere: `scatterFresnel = pow(cosθV, p)`, `scatterLight = pow(saturate(V·−L), p)·(1 − cosθV)·(1 − cosθL)`, `trans = scatterFresnel + lightScale·scatterLight` (p = 11 short, 9 long/puffy; higher lightScale for blond), with a variation mask so thickened strands stand out.
- **Reflectance:** Kajiya-Kay with one shared **specular variation mask** for all hair (unified card UVs). NPC and multiplayer hair use lower-memory versions.

**Shader packages.** Black-box materials built by a shader artist (fabric, fur, skin, eyes): users set a few inputs and get consistent quality; easy to update, quick to spot issues when the lighting model changes, faster during crunch — vs a static shader library that's easier to contribute to and cheaper when baked.

## Techniques

- Modelled tileable micro-weave maps layered with aging and imperfection details.
- Kajiya-Kay for sheen fabrics, Ready at Dawn-style cloth for cotton/wool.
- Wrapped diffuse + tinted scatter colour as cheap SSS for fabric and hair.
- Dithered-alpha hair with TAA; alpha cutoff 1 in the shadow pass.
- Baked non-directional hair self-shadow combined with in-game shadow via wrap and luminance aperture.
- Backlit hair scatter lobe; shared specular variation mask.
- Shader packages as artist-facing material presets.

## For Render Lab

- **G3 character corner (direct).** A **cloth swatch** with the layered micro-weave approach (procedural weave normal + aging mask) and a **Cloth BRDF: GGX / Kajiya-Kay / cloth (Ready at Dawn) / Charlie** select. The cheap-SSS term (wrapped, tinted terminator) as a fourth option on G4's selector, "wrap + scatter colour", to show how far a two-line hack gets against Burley.
- **G5 fur / hair cards (direct).** For a hair-card variant of the fur ball: dithered alpha + TAA, **alpha cutoff 1 in the shadow pass**, unified normals, the backlit scatter lobe and the reddish inter-strand scatter tint. Cheap baseline beside the strand version.
- **B2 foliage (direct).** The backlit-scatter formula and "cutoff 1 in the shadow pass" transfer directly to leaf cards and grass: thinner shadow casters soften the foliage shadows at no cost.
- **Shader packages ↔ Render Lab presets.** The fxpanel's per-feature presets are the same idea; a **Material: fabric / hair / skin** preset bundle for the character corner.

## Not applicable

- Maya rigging workflow, multiplayer memory budgets.
