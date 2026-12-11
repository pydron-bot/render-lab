# Changelog

Every change to the demo bumps the version in `package.json` (shown in the top bar) and gets an entry here, newest first. Docs-only changes (plans, README) don't bump the version.
Versions follow semver loosely: **minor** for new techniques or features, **patch** for fixes and tuning.
Each released version is also a git tag (`v0.3.0`).

## 0.3.0 — 2026-12-10
RDR2 batch 1, from the [RDR2 frame study](https://imgeself.github.io/posts/2020-06-19-graphics-study-rdr2/).
- **Deformable mud**: a deformation-map patch west of the plaza; a rolling cart wheel leaves ruts with pushed-up ridges, drag on the mud to draw your own, rain pools in deep ruts.
- **Volumetric light**: the fog pass ray-marches the air against its own sun-view depth map, so light shafts work with the sun off screen. On in Ultra.
- **Point-light shadows** is now off / one lamp live / all lamps baked / all lamps live (baked = drawn once, RDR2-style).
- **Shadow detail by distance** (lamp shadow maps 1024 → 512 → 256 px) and **Stagger far cascades** (far CSM cascades every 4th frame).
- High and Ultra presets use the new shadow savers.

## 0.2.2 — 2026-12-10
Lighting fixes from real-GPU screenshots.
- Sky lighting (IBL) is captured without the sun disc and halo, which had been washing out every shadow.
- Sun path peaks at 46° so midday shadows land beside their casters.
- Stone albedo is realistic, daytime bloom only on truly hot pixels, fog thinner.
- Distant impostor trees lit as a viewer-facing tree side (no noon glare, no dark back faces).

## 0.2.1 — 2026-12-10
- SSR uses per-surface reflectivity (strong in puddles, faint on wet stone) instead of turning the plaza into a mirror.
- GTAO and SSR no longer treat impostor cards as solid rectangles.
- Switching shadow type rebuilds every light's shadow map (fixes blotchy VSM after cascaded shadows).
- Impostor trees a little lighter.

## 0.2.0 — 2026-12-10
- "Reset everything to defaults" button in the settings panel.
- Dev server accepts the `hive1` / tailnet host names.

## 0.1.0 — 2026-12-10
First version: a three.js lakeside plaza with ~45 toggleable real-time rendering techniques, each with an explanation, where games use it and what it costs. Presets Phone → Ultra.
