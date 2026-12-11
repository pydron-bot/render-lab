# Plans

Index of Render Lab's feature plans. Each plan lists its source, what is done (with the version it shipped in) and what is next. Shipped changes are logged in [CHANGELOG.md](../CHANGELOG.md).

| Plan | Source | Status |
| --- | --- | --- |
| [RDR2](RDR2.md) | Red Dead Redemption 2 frame study | Batches 1 (v0.3.0) and 2 (v0.4.0) done; three candidates unscheduled |
| [WebGPU](WEBGPU.md) | Port to `WebGPURenderer` + TSL (WebGL 2 fallback built in) | Stages 1–4 of 5 done (renderer and scene, feature layer, post chain, our own effects); ships as 0.6.0 |
| [Nature](NATURE.md) | 29 SIGGRAPH talks summarised in [papers](papers/README.md), plus HZD, Ghost of Tsushima, Crytek | 0 foundations done (v0.5.0); paused for the WebGPU port; planned: A water + boat + SSR fix, B foliage + smooth LOD, C volumetric clouds, D surface detail, E atmosphere and lights, F indirect light, G materials, H performance |

## Adding a plan

Make `docs/<NAME>.md` with a source link, a table of techniques against Render Lab's status (✅ shipped with version, ⏳ planned, 💡 candidate), batches, and what is not worth porting. Then add a row here.
