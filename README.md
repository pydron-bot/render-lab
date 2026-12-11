# Render Lab

**Live:** https://deeek.org/render-lab/ (every push to `main` deploys via GitHub Actions).

An interactive three.js showcase of the real-time rendering techniques games use (shadows, AO, reflections, fog, volumetrics, LOD, instancing, anti-aliasing, post-processing and more). Every technique can be toggled in the settings panel, and each comes with an ⓘ explaining what it is, where games use it and what it costs.

## Run

```sh
npm install
npm run dev        # http://localhost:5179
npm run build      # static build in dist/ (relative paths, runs from any folder)
npm run typecheck
```

## Layout

| File | What |
| --- | --- |
| `src/features.ts` | Every control: label, explanation, "seen in", cost; defaults and presets |
| `src/world.ts` | The scene: sky, terrain, water, plaza, materials, lamps, particles, day/night |
| `src/trees.ts` | Forest: LOD, impostors, instancing |
| `src/grass.ts` | Chunked instanced grass with wind |
| `src/mud.ts` | Deformable mud (deformation map) |
| `src/bloom.ts` | Energy-conserving bloom (CoD:AW mip chain) |
| `src/probe.ts` | Scene reflection probe (baked / live one face a frame) |
| `src/topdown.ts` | Top-down world occlusion (height map from above) |
| `src/post.ts` | Post chain: GTAO, SSR, TAA/SMAA/FXAA, fog + volumetrics, god rays, motion blur, DoF, bloom, grade |
| `src/ui.ts` | Top bar and settings panel |
| `src/main.ts` | Renderer, settings → scene wiring, frame loop |

## Plans

Feature plans live in [docs/PLAN.md](docs/PLAN.md) (index), e.g. [docs/RDR2.md](docs/RDR2.md).

## Versions

See [CHANGELOG.md](CHANGELOG.md). The version in `package.json` shows in the top bar.
