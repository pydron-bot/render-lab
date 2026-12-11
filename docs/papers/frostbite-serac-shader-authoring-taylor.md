# Flexible and Extensible Shader Authoring in Frostbite with Serac

**Source:** Simon Taylor (Frostbite, EA), *Advances in Real-Time Rendering in Games* course, SIGGRAPH 2024 (56-page PDF of slides, **no speaker notes**; no URL for the talk itself; references link Spire at graphics.cs.cmu.edu/projects/spire/ and TFX at advances.realtimerendering.com/destiny/gdc_2017/). Serac, Frostbite's HLSL-based shader language: components, interfaces with component replacement, externs bound by "domain", automatic interpolation, node-graph exposure, and what went well and badly in shipping it.

## Summary

Frostbite ships many very different games (slides 4–10: Battlefield 2042, Dead Space, Madden 24, UFC 5, NFS Unbound, Dragon Age: The Veilguard, EA Sports FC). Its shaders were plain HLSL plus C++ code that **generated HLSL by string streaming** (slides 12–13 show `builder.getStream() << "\tdata.baseColor = " << builder.buildExpression(...)` and long `if (instancingMethod == ...)` chains emitting different world-matrix code). The talk lists the problems of "HLSL at scale": everything global, definitions centralised, no link between shader and dispatch code, no extensibility.

Serac borrows from **Spire** (He et al.: per-rate annotations and interfaces) and **TFX** (Bungie/Destiny: a wrapper language around embedded HLSL blocks). A Serac **component** is a struct-like unit containing `extern` inputs tagged with a **domain** (per-vertex, per-instance, per-view, per-dispatch), member components, and methods written in HLSL between `#hlsl`/`#endhlsl`. A **technique** instantiates components and `export`s values to pipeline outputs (SV_Position, SV_Target0). The compiler parses the HLSL with DXC/Clang, builds a DAG of who uses what, assigns each node to the vertex or pixel stage, inserts interpolators automatically, and binds only externs actually reached. **Interfaces** plus **component replacement** let one shader say `IPosition p;` and be compiled against `MeshPosition`, terrain, particle, skinned or crowd implementations. Components can also appear as nodes in the artist shader graph, and interfaces (e.g. `IMaterial`) can be implemented by a graph.

Status: limited use in Battlefield 2042; the entire engine is now ported and it will ship in upcoming titles. Engineers like it (write code directly, live edit), component replacement is used everywhere, and it suits both TAs and engineers. Pitfalls: components are not classes, "virtual" calls are not really virtual, auto-interpolation is "a blessing and a curse", and generated code is verbose.

**Scope note:** the brief asked about generics, permutation management and compile-time evaluation. The slides do not describe any of these explicitly. Permutations are only implied (component replacement and graph-implemented interfaces produce distinct shaders), and the closest thing to compile-time evaluation is the usage analysis and culling in the bonus slides. Anything below about those topics is marked as inference.

## Techniques

### The previous system: HLSL plus C++ string generation (slides 11–13)
- **Global everything:** no private/protected; any function or resource is visible to all code.
- **Centralised definitions:** shared structs and bindings sit in central files that every feature has to edit.
- **No link between shader and dispatch code:** resources bound by string name or register, so CPU and GPU sides can drift apart without the compiler noticing.
- **No extensibility mechanisms.** Adding a new vertex source or instancing mode means another branch in the generator (slide 13's `ShaderInstancingMethod_ObjectTransform4x3Half || ...InstanceData4x1Half || ...` chains).
- **(Node graphs)** are listed in parentheses: they had to coexist with the graph tool too.
- The generator is C++ emitting HLSL text, so the shader logic is split between two languages and can only be read by running it. (Inference: this is the same failure mode as building GLSL by string replacement.)

### Influences: Spire and TFX (slides 14–16)
Spire annotates each value with the rate it is computed at (`@MeshVertex`, `@ModelInstance`, `@CoarseVertex`, `@Fragment`), and the compiler decides where code runs. It also has interfaces with defaults (`IMaterial { albedo = vec3(1); normal = (0,0,1); shadow(l) { return 1; } }`). TFX embeds raw HLSL in `#hlsl ... #end` blocks inside a wrapper that declares techniques and imports. Serac takes both ideas: annotations from Spire, embedded native HLSL from TFX, so engineers keep writing ordinary HLSL.

### Components, externs, domains (slides 18–23, 34–35)
```
component PixelShader {
    [Domain("PerDispatch")] extern Texture2D<float4> MyTex;
    UvSource source;               // member component
#hlsl
    float4 load() { return MyTex.Load(source.texelPos()); }
#endhlsl
}
```
- `extern` declares an input whose provider is outside the component. The `Domain` says at what frequency it changes: `PerVertex` (with `[VertexElement("Position")]` naming the vertex stream), `PerDispatch`, `PerView` (e.g. `StructuredBuffer<Light> Lights`), `PerInstance`.
- Member components (`UvSource source`) give scoped composition in place of globals. Method bodies are plain HLSL that call members (`source.texelPos()`).
- Inference: the domain is what lets the engine generate binding and update code per frequency, fixing the "no link between shader and dispatch" problem.

### Techniques and exports (slides 24–25)
A `technique` instantiates components and declares outputs: `[Domain("Vs")] [Semantic("SV_Position")] export float4 Position = vt.pos();` and `[Domain("Ps")] [Semantic("SV_Target0")] export float4 Colour = ps.colour();`. The technique is the composition root. Components do not know which stage they run in.

### DAGs, domains and automatic interpolation (slides 26–27, 36–39)
The technique forms a DAG: VertexPos + LocalToWorld → VertexTransform → Position; UV0 → UvSource → PixelShader → Colour. The colour-coded version (slide 27; no legend, so this reading is inference) shows inputs by frequency (per-vertex dark blue, per-instance light blue), vertex-stage nodes green and pixel-stage nodes red. Where an edge crosses from vertex to pixel (UvSource → PixelShader, circled on slide 38), Serac inserts the interpolator itself, replacing hand-written pass-through code like `out_uv0 = in_uv0; out_uv1 = in_uv1;` (slide 37). `[AllowedDomains("Vs")]` forces a component to be computed in the vertex shader.
**Pitfall (slide 48):** auto-interpolation is "a blessing and a curse". Inference: it is easy to interpolate something by accident, or to have the compiler pick a stage you did not expect.

### HLSL parsing with DXC (slides 28, 31–32, 56)
Serac feeds component HLSL to DXC (Clang-based; slide 51 thanks Microsoft for open-sourcing it) and works on the AST. A component becomes a `CXXRecordDecl` struct, externs and members become fields, methods stay methods. **Usage analysis** (slide 56) walks the AST to find which externs and member components each method actually reaches (`a()` uses nothing, `b()` reads extern `B`, `c()` calls `oc.c()`). Inference: that is how Serac binds and interpolates only what a technique really uses.

### Interfaces and component replacement (slides 29–33)
`interface IPosition { float3 position(); }`. `MeshPosition : IPosition` reads a per-vertex extern. A consumer holds `IPosition p;`. When compiling, the interface-typed member is **replaced by the concrete component type** in the generated struct (`IPosition p` → `MeshPosition p`), so dispatch is static, with no runtime virtual call. Shipped replacement points (slide 33):
- **Vertex data:** Mesh, Terrain, Particles
- **Mesh transform:** Rigid, Skinned, Crowd
- **GI sample:** Probes, Surfels, Lightmaps (Directional, SH)
- **Texture sample:** Manual Gradients

This is how material, vertex and lighting features are combined: each axis is an interface, and a variant is one choice per axis. Inference: every combination used becomes a separately compiled shader, so this is where permutations come from, but the talk gives no counts or management strategy.

### Node graph integration (slides 40–44)
A method tagged `[Contexts("ShaderEditor")] [Name("Add 2 Things")] [Description(...)]` with an `@{ ... @}` body shows up as a graph node, its parameters becoming input pins and its return value the `Out` pin. Interfaces can be **implemented by graphs**: `IMaterial { baseColor(); normal(); metalMask(); smoothness(); }` maps to the graph's "Lit Root" node. So artist graphs and engineer code meet at one typed contract.

### Culling (slide 55, bonus)
`ZOnly` holds an `ISurface surface` (which has `colour()` and `alpha()`) but only calls `clip(surface.alpha() - 0.5)`. Inference from the title "Culling": the unused `colour()` path, its externs and interpolators are dropped, so one surface definition feeds both the full pass and the depth-only/alpha-test pass.

### Pitfalls (slides 48, 54)
- **Components are not classes.** The semantics are not obvious to C++ programmers.
- **Fake virtual calls:** slide 54's `SelfCaller` declares `getVector()` and calls it from `getNormalisedVector()`. Inference: replacement substitutes member types, so a component cannot override its *own* method the way a virtual method would.
- Auto-interpolation (above), and verbose generated code (hard to read and debug).
- Future work: more flexible replacement, mesh shaders, usability. The talk closes by saying Serac solves Frostbite's problems rather than being a general answer, and that shader languages need more software-engineering research.

## For Render Lab

Render Lab's equivalent of Frostbite's string generator is `onBeforeCompile` with `String.replace` on three's chunk anchors. Today's sites:
- the plaza POM/wet hook (`src/world.ts`)
- grass wind (`src/grass.ts`)
- mud (`src/mud.ts`)
- impostor normal (`src/trees.ts`)
- world occlusion `addTo` (`src/topdown.ts`), which chains onto the previous hook and key
- the CSM wrapper (`src/main.ts` `setCsm`), which wraps whatever hook is there and restores it on toggle-off
- the SSR pass patch (`src/post.ts`)

**What is fragile today:**
- **A missing anchor is silent.** `replace` does nothing when the anchor isn't there, so the feature just disappears.
- **Some hooks consume the anchors they replace.** Grass replaces `#include <project_vertex>` outright, and the plaza `replaceAll`s `vMapUv` in the whole `main` body after splitting on the literal `'void main() {'`. A later feature that targets either one breaks.
- **Feature order is implicit.** It depends on call order in `main.ts` lines 80–82 and on the CSM wrap time. `setCsm(false)` restores the hook saved *when CSM was turned on*, so any `addTo` applied while CSM is on would be lost when CSM is switched off.
- **Cache keys are hand-built strings.** The CSM comment explains why: three keys programs by hook source text, which a shared wrapper defeats.
- **Duplicated code.** The same `hash`/value-noise is copied as `pHash` (plaza), `mHash` (mud) and again in the SSR mask shader (Serac's "centralised definitions / no sharing" problem in reverse). `vPomW`, `vMudW` and `vWaoW` are three separately written world-position varyings.
- **Uniform names share one namespace.** `uWet` exists in both plaza and mud, and `Object.assign(shader.uniforms, …)` merges silently.

### 1. Shader feature layer with named injection points
**What:** `src/shaderfeature.ts`. A `ShaderFeature` is `{ id, uniforms, defines, requires: string[], vertex: { [point]: glsl }, fragment: { [point]: glsl }, key?() }`. `applyFeatures(material, features)` installs **one** `onBeforeCompile` that applies features in dependency order. Points are named after semantics (`vertex.header`, `vertex.afterTransform`, `fragment.header`, `fragment.albedo`, `fragment.roughness`, `fragment.normal`, `fragment.indirect`, `fragment.output`), and a table maps each to a three chunk anchor (insert after). In dev it **throws when an anchor is missing**. `customProgramCacheKey` = material type + sorted feature ids + each `key()`. Features are added and removed by id (`material.features.add('csm')`) instead of wrapping and unwrapping, so toggling CSM can't drop WAO. Uniforms are namespaced per feature, with a collision check.
**Where:** new — infrastructure. Do it before Batch A item 2 (water) and B2/B3 (foliage lighting, wind), which would otherwise add more chained hooks.
**Feasibility:** **direct**.

### 2. Shared GLSL library ("components")
**What:** `src/glsl/` modules (`noise.glsl.ts`, `worldpos`, `wind`) that features list in `requires`, emitted once per program. The plaza and its SSR mask then share one puddle function, so the mask can't drift from the shader (it is a hand copy today).
**Where:** new — infrastructure; pays off in B3 (one wind field for grass and trees) and D1/D2 (tiling and noise everywhere).
**Feasibility:** **direct**.

### 3. Provided values instead of duplicate varyings (Serac auto-interpolation, simplified)
**What:** a feature declares `provides: ['worldPos']` / `uses: ['worldPos']`. The layer emits one `vWorldPos` varying, written once after the final vertex position (after wind or mud displacement, as topdown already insists), only when some fragment feature uses it. Explicit, not automatic, to avoid the "curse" the talk warns of.
**Where:** new — infrastructure.
**Feasibility:** **direct**.

### 4. One vertex feature, every pass (the `ZOnly` idea)
**What:** vertex features (wind, mud displacement) are also applied to an auto-built `customDepthMaterial` / `customDistanceMaterial`, so shadows move with the geometry. Today grass doesn't cast shadows so nothing is visibly wrong. B3's hierarchical tree wind would show static shadows under swaying trees without this.
**Where:** Batch B3 (and B1 alpha-tested leaves: the alpha-test feature must reach the depth material too).
**Feasibility:** **direct**.

### 5. Interfaces per axis: replaceable vertex source and GI sample
**What:** treat "vertex transform" (static / instanced / wind / mud) and "indirect light" (hemi / probe / probe × WAO) as slots with one implementation chosen per material. These are the two axes Frostbite found worth abstracting (slide 33). This is a naming discipline on top of item 1, not a language.
**Where:** new — infrastructure.
**Feasibility:** **adapted** (no compiler, just slot conventions).

### 6. Debug view: features per material
**What:** a "Show: shader features" panel listing each material's features, cache key and program count, plus a "copy final GLSL" button. It makes the infrastructure itself a teachable technique (Frostbite's verbose generated code is a pitfall; seeing ours is cheap).
**Where:** new — infrastructure / UI.
**Feasibility:** **direct**.

### 7. Bearing on a TSL / WebGPU port
TSL already is roughly what Serac builds, and this comes from three.js, not the talk. Node materials expose semantic slots (`positionNode`, `colorNode`, `normalNode`, `roughnessNode`, `aoNode`, `outputNode`) that play the part of interfaces like `IPosition`/`IMaterial`. Uniforms are nodes bound automatically, which covers externs. `varying()`/vertex-stage nodes cover interpolation, and the node builder handles dead-code removal and program caching. So:
- If item 1's injection points are named after **those semantic slots** rather than after GLSL chunks, each feature becomes a unit of porting. A feature's GLSL body is rewritten as a TSL `Fn` behind the same id and point, and materials keep listing features unchanged.
- The port can then go feature by feature, behind the "WebGPU track" NATURE.md describes, rather than as one rewrite of every hook.
- Things that don't map cleanly: plaza POM, which rewrites every UV read in three's main body, and the CSM chunk patch. Both have TSL-native equivalents (`uv()` override; `CSMShadowNode` in recent three) rather than ports.
- **Feasibility:** slot naming now is **adapted**; the TSL features themselves **need WebGPU** (or `WebGPURenderer`'s WebGL 2 fallback).
- Recommendation: build items 1–3 now regardless. They lower the cost of the port and fix real fragility on WebGL.

## Not applicable

- **Writing a shader language/compiler** (DXC parsing, AST usage analysis, component-to-struct lowering): far beyond a demo's needs. three's chunk system, plus TSL later, fill that role.
- **Graph-implemented interfaces / artist node editor:** no artists, no editor. (TSL is itself node-based if ever wanted.)
- **Domain-driven binding generation** (per-view/per-instance buffers, register allocation): three binds uniforms by name, and WebGL 2 has no bindless or structured buffers.
- **Mesh-shader future work:** no mesh shaders in WebGL or WebGPU.
- **Permutation-scale management:** Render Lab has about a dozen custom programs. Feature-sorted cache keys (item 1) are all the permutation control it needs.
