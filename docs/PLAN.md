# Plans

Index of Render Lab's feature plans. Each plan lists its source, what is done (with the version it shipped in) and what is next. Shipped changes are logged in [CHANGELOG.md](../CHANGELOG.md).

| Plan | Source | Status |
| --- | --- | --- |
| [RDR2](RDR2.md) | Red Dead Redemption 2 frame study | Batch 1 done (v0.3.0); batch 2 planned: reflection probe, top-down occlusion, energy-conserving bloom |
| [Nature](NATURE.md) | Water, foliage, clouds and texturing talks (HZD, Ghost of Tsushima, Crytek, Epic, Frostbite) | Planned: A water + boat + SSR fix, B foliage + smooth LOD, C volumetric clouds, D surface detail, E extras |

## Adding a plan

Make `docs/<NAME>.md` with a source link, a table of techniques against Render Lab's status (✅ shipped with version, ⏳ planned, 💡 candidate), batches, and what is not worth porting. Then add a row here.
