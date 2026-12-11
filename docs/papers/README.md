# Paper summaries

Summaries of talks, mostly from the SIGGRAPH *Advances in Real-Time Rendering in Games* course, written while planning Render Lab. Each follows the same layout: **Source**, **Summary**, **Techniques**, **For Render Lab** (ideas tagged direct / adapted / needs WebGPU / not feasible, with the plan item they fit) and **Not applicable**. Where a deck had no speaker notes or left a detail out, the summary says so and marks guesses as inferences.

The ideas are folded into [NATURE.md](../NATURE.md) (batches 0, A–H), which cites these files item by item.

| Talk | Speakers | Year | Main topics | Plan |
| --- | --- | --- | --- | --- |
| [Multi-Resolution Water Rendering in Crest](crest-multires-water-bowles.md) | Bowles, Read Cutting | 2019 | Wave cascades, wave sim, foam | A2, A3 |
| [Interactive Wind and Vegetation in God of War](god-of-war-wind-feeley.md) | Feeley | 2019 | Wind field, fluid volume, motors | B3 |
| [Creating the Atmospheric World of Red Dead Redemption 2](rdr2-atmosphere-bauer.md) | Bauer | 2019 | Clouds, fog, phase function, cloud shadows | C, E |
| [Strand-based Hair Rendering in Frostbite](frostbite-strand-hair-tafuri.md) | Tafuri | 2019 | Strand shading, thin-geometry AA | B2, B5, G5 |
| [A Journey Through Implementing Multiscattering BRDFs & Area Lights](multiscattering-brdf-area-lights-mcauley.md) | McAuley | 2019 | Energy compensation, LTC area lights | E6, G1 |
| [Leveraging Real-Time Ray Tracing To Build A Hybrid Game Engine](unity-dxr-benyoub.md) | Benyoub | 2019 | Hybrid RT, denoising, blue noise | 0, A1, E6 |
| [Mesh Shading: Towards Greater Efficiency in Geometry Processing](mesh-shading-2019.md) | Uralsky | 2019 | Meshlets, cluster culling | B5, B7, B8 |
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
