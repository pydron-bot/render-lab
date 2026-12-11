# Paper summaries

Summaries of talks, mostly from the SIGGRAPH *Advances in Real-Time Rendering in Games* course, written while planning Render Lab. Each follows the same layout: **Source**, **Summary**, **Techniques**, **For Render Lab** (ideas tagged direct / adapted / needs WebGPU / not feasible, with the plan item they fit) and **Not applicable**. Where a deck had no speaker notes or left a detail out, the summary says so and marks guesses as inferences.

The ideas are folded into [NATURE.md](../NATURE.md) (batches 0, A–I), which cites these files item by item.

| Talk | Speakers | Year | Main topics | Plan |
| --- | --- | --- | --- | --- |
| [Real-Time Area Lighting: a Journey from Research to Production](ltc-area-lights-production-hill-heitz.md) | Hill, Heitz | 2016 | LTC implementation, horizon clipping, textured lights | E6 |
| [The Devil is in the Details: idTech 666](doom-2016-idtech6-sousa-geffroy.md) | Sousa, Geffroy (inferred) | 2016 | Clustered forward, decals, shadow atlas, particle lighting | D4, D8, E5, E7, H6 |
| [The Process of Creating Volumetric-based Materials in Uncharted 4](uncharted4-volumetric-materials-jiang.md) | Jiang (inferred) | 2016 | Fabric and hair-card shading | B2, G3, G4, G5 |
| [Volumetric Global Illumination at Treyarch](volumetric-gi-treyarch-hooker.md) | Hooker | 2016 | Probe-reprojected GI volumes, ambient cube, convex volumes | F1, F2, F6 |
| [Temporal Antialiasing in Uncharted 4](temporal-aa-uncharted4-xu.md) | Xu | 2016 | TAA, motion vectors, ghosting, amortised RSM | F4, I5 |
| [Deferred Lighting in Uncharted 4](deferred-lighting-uncharted4-el-garawany.md) | El Garawany | 2016 | Tile classification, cone-intersection specular occlusion | F5, H4 |
| [Rendering Rapids in Uncharted 4](rapids-uncharted4-gonzalez-ochoa.md) | Gonzalez-Ochoa | 2016 | Flow-advected wave particles, CDLOD water | A3, A5 |
| [Aggregate G-Buffer Anti-Aliasing in UE4](agaa-ue4-nvidia.md) | NVIDIA | 2016 | Pre-filtered shading aggregates, curvature specular AA | G6, I4 |
| [Crest: Novel Ocean Rendering Techniques (2017)](crest-ocean-2017-bowles.md) | Bowles et al. | 2017 | CDClipmaps, shape pipeline, Jacobian foam | A2 |
| [Nubis: Authoring Real-Time Volumetric Cloudscapes](nubis-2017-cloudscapes-schneider.md) | Schneider, Vos | 2017 | Cloud density, weather authoring, lighting, march costs | C1, C2, C3, C5, E10 |
| [Precomputed Lighting in Call of Duty: Infinite Warfare](precomputed-lighting-cod-iw-iwanicki-sloan.md) | Iwanicki, Sloan | 2017 | Decoupled cone visibility, light grid, AHD, SH de-ringing | F1, F5 |
| [Decima Engine: Advances in Lighting and AA](decima-area-lights-fog-aa-de-carpentier-ishiyama.md) | de Carpentier, Ishiyama (inferred) | 2017 | Sphere-light GGX, analytic height fog, 2-frame TAA, checkerboard | E1, E6, I4, I5 |
| [Efficient Screen-Space SSS Using Burley's Normalized Diffusion](burley-sss-screen-space-golubev.md) | Golubev | 2018 | Disk-sampled Burley SSS, transmission | B2, G4 |
| [A Life of a Bokeh](ue4-bokeh-dof-abadie.md) | Abadie | 2018 | Cinematic depth of field | I1 |
| [The Challenges of Rendering an Open World in Far Cry 5](far-cry-5-open-world-mcauley.md) | McAuley | 2018 | Water in SSR, time of day, exposure, local tonemapping | A1, D2, E8, I2 |
| [Material Advances in Call of Duty: WWII](cod-wwii-materials-chan.md) | Chan | 2018 | Specular AA, microshadowing, multiscattering diffuse | D5, F5, F6, G1, G6 |
| [Real-Time Ray Tracing of Correct* Soft Shadows](ratio-estimator-soft-shadows-heitz-hill-mcguire.md) | Heitz, Hill, McGuire | 2018 | Ratio estimator, total variation, LTC-driven MIS | 0, E6 |
| [Adopting Lessons from Offline Ray Tracing](offline-lessons-realtime-ray-tracing-pharr.md) | Pharr | 2018 | Importance sampling, sample patterns, fireflies | 0, A1, E6, E7, F4 |
| [The Road Toward Unified Rendering with Unity's HDRP](unity-hdrp-unified-rendering-lagarde-golubev.md) | Lagarde, Golubev (inferred) | 2018 | Light lists, decals, surface gradients, froxel fog | 0, D4, E2, E7 |
| [Multi-Resolution Water Rendering in Crest](crest-multires-water-bowles.md) | Bowles, Read Cutting | 2019 | Wave cascades, wave sim, foam | A2, A3 |
| [Interactive Wind and Vegetation in God of War](god-of-war-wind-feeley.md) | Feeley | 2019 | Wind field, fluid volume, motors | B3 |
| [Creating the Atmospheric World of Red Dead Redemption 2](rdr2-atmosphere-bauer.md) | Bauer | 2019 | Clouds, fog, phase function, cloud shadows | C, E |
| [Strand-based Hair Rendering in Frostbite](frostbite-strand-hair-tafuri.md) | Tafuri | 2019 | Strand shading, thin-geometry AA | B2, B5, G5 |
| [A Journey Through Implementing Multiscattering BRDFs & Area Lights](multiscattering-brdf-area-lights-mcauley.md) | McAuley | 2019 | Energy compensation, LTC area lights | E6, G1 |
| [Leveraging Real-Time Ray Tracing To Build A Hybrid Game Engine](unity-dxr-benyoub.md) | Benyoub | 2019 | Hybrid RT, denoising, blue noise | 0, A1, E6 |
| [Mesh Shading: Towards Greater Efficiency in Geometry Processing](mesh-shading-2019.md) | Uralsky | 2019 | Meshlets, cluster culling | B5, B7, B8 |
| [From Ray to Path Tracing: Navigating through Dimensions](qmc-sampling-path-tracing-turquin.md) | Turquin | 2020 | QMC sampling, dimension budgets | 0, G1 |
| [Software-Based Variable Rate Shading in CoD: Modern Warfare](software-vrs-cod-drobot.md) | Drobot | 2020 | Software VRS, rate classifier | H3 |
| [The Technical Art of The Last of Us Part II](tlou2-technical-art-brinck-tang.md) | Brinck, Tang | 2020 | Caustics, snow, interior mapping, glass | A4, D2, D8, E10, G3 |
| [Rendering the Hellscape of Doom Eternal](doom-eternal-rendering-geffroy-gneiting-wang.md) | Geffroy, Gneiting, Wang | 2020 | Water caustics, light lists, geometry decals | A2, A3, B7, D2, D4, E7 |
| [Precomputed Lighting Advances in CoD: Modern Warfare](precomputed-lighting-cod-mw-sloan-silvennoinen.md) | Sloan, Silvennoinen | 2020 | SH storage and reconstruction, light sets, probe normalisation | E7, F1, F2, F6 |
| [Real-Time Samurai Cinema (Ghost of Tsushima)](ghost-of-tsushima-lighting-patry.md) | Patry | 2021 | Sky visibility SH, atmosphere, exposure, tonemapping | C2, E1, E2, E8, F1, F2, F6, I2, I3 |
| [Bisection Based Triangulation of Catmull Clark Subdivision](cbt-catmull-clark-dupuy-deliot.md) | Dupuy, Deliot | 2021 | Adaptive subdivision surfaces with CBTs | D3 |
| [Large-Scale Terrain Rendering with Concurrent Binary Trees](cbt-terrain-tessellation-unity-yao-deliot.md) | Yao, Deliot | 2021 | GPU longest-edge bisection terrain | B5, D7 |
| [Nanite: A Deep Dive](nanite-deep-dive-karis.md) | Karis, Stubbe, Wihlidal | 2021 | Cluster DAG LOD, SW raster, VBuffer, virtual shadow maps | B4, B7, B8, E5, H4 |
| [Radiance Caching for Real-Time Global Illumination](radiance-caching-lumen-final-gather-wright.md) | Wright | 2021 | Screen probes, world radiance cache | F1, F3, F4, F5 |
| [Global Illumination Based on Surfels](frostbite-surfel-gi-2021-halen-hayward.md) | Halén, Hayward | 2021 | Surfel GI, ray guiding, many lights, probe clipmaps | E7, F1, F2, F3, F4 |
| [AMD FidelityFX Super Resolution 1.0 in Unity HDRP](fsr1-upscaling-unity-lottes-garcia.md) | Lottes, Garcia | 2021 | Spatial upscaling, mip bias | I4 |
| [Rendering Water in Horizon Forbidden West](horizon-fw-water-malan.md) | Malan | 2022 | Breaking waves, baked deformations | A2, A3 |
| [Lumen: Real-time Global Illumination in UE5](lumen-real-time-gi-wright.md) | Wright, Narkowicz, Kelly | 2022 | SDF tracing, surface cache, final gather | A1, E2, F4, F8 |
| [Ray Tracing Open Worlds in Unreal Engine 5](ue5-ray-tracing-open-worlds-netzel-costa.md) | Netzel, Costa | 2022 | Far-field fallback, HLOD | A1, B5 |
| [The Rendering of The Callisto Protocol](callisto-protocol-characters-jimenez.md) | Jimenez, Petersen | 2023 | Skin and eye BRDF, dual normals | A4, D5, G3 |
| [Large Scale Terrain Rendering in Call of Duty](cod-large-scale-terrain-etienne.md) | Etienne | 2023 | Terrain layers, virtual texture, quadtree | D1, D2, D6, D7 |
| [Nubis³: Voxel-Based Clouds](nubis-cubed-voxel-clouds-schneider.md) | Schneider | 2023 | Voxel clouds, SDF march, light volumes | C |
| [Unreal Engine Substrate](ue-substrate-materials.md) | Hillaire, de Rousiers | 2023 | Layered materials | A4, G2 |
| [HypeHype Mobile Rendering Architecture](hypehype-mobile-renderer-aaltonen.md) | Aaltonen | 2023 | Draw-call cost, mobile bandwidth | 0, H1, H2 |
| [Hemispherical Lighting Insights from Call of Duty](cod-hemispherical-lighting.md) | Roughton et al. | 2024 | SH ambient, hemisphere occlusion | B6, F1, F5 |
| [Neural Light Grid](neural-light-grid.md) | Iwanicki et al. | 2024 | Probe weighting functions | F2 |
| [Flexible and Extensible Shader Authoring in Frostbite with Serac](frostbite-serac-shader-authoring-taylor.md) | Taylor | 2024 | Shader composition | 0 |
| [Shipping Dynamic GI (surfels, 2024 update)](frostbite-surfel-gi-apers.md) | Apers | 2024 | Probe grid, surfel GI | F |
| [Variable Rate Shading with Visibility Buffer Rendering](visibility-buffer-vrs-hable.md) | Hable | 2024 | Visibility buffer, reduced-rate shading | B5, D4, H3, H4 |
| [Seamless Rendering on Mobile: Adaptive LOD Pipeline](nanomesh-mobile-tencent.md) | Cao | 2024 | Cluster LOD, LOD metric | B5, B8 |
| [Achieving Scalable Performances with CBTs](concurrent-binary-trees-large-scale.md) | Benyoub, Dupuy | 2024 | Longest-edge bisection terrain and water | A2, D7 |
| [Fast as Hell: idTech 8 Global Illumination](idtech8-global-illumination-sousa.md) | Sousa | 2025 | Probe grid, SSGI | F |
| [Ray tracing the world of Assassin's Creed Shadows](assassins-creed-shadows-ray-tracing.md) | Leblanc, Conte | 2025 | GI and reflection fallbacks, seasons | A1, B1, F |
| [MegaLights: Stochastic Direct Lighting in UE5](megalights-stochastic-lighting-narkowicz-costa.md) | Narkowicz, Costa | 2025 | Many lights, stochastic sampling | 0, E7 |
| [Strand-based hair and fur in Indiana Jones and the Great Circle](strand-hair-indiana-jones-kulikov.md) | Kulikov | 2025 | Strand LOD, width compensation | B5, B6, G5 |
| [Real-Time SSS via ReSTIR Path Tracing and Diffusion](realtime-sss-restir-diffusion-zhang-deon.md) | Zhang, d'Eon | 2025 | Subsurface scattering | B2, G4 |
| [Adaptive Voxel-Based Order Independent Transparency](adaptive-voxel-oit-drobot.md) | Drobot et al. | 2025 | OIT | H5 |
| [Variable Rate Ray Tracing in CoD: Modern Warfare 4](cod-variable-rate-ray-tracing-olejnik.md) | Olejnik | 2026 | Temporal history, variable rate | 0, A1, C3, H3 |
| [Adaptive Tessellation and Subdivision](adaptive-tessellation-subdivision-hable.md) | Hable | 2026 | Tessellation without a tessellator | D3 |
| [Smolder: Real-Time Volumetric Effect Rendering](smolder-volumetrics-mueller.md) | Mueller | 2026 | Smoke volumes, moment shadow maps | E3, E4 |

## Adding a summary

Name the file `<topic>-<speaker>.md`, keep the layout above, add a row here (by year) and cite it in the plan item it feeds.
