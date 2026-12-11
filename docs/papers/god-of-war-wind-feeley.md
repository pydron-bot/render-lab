# Interactive Wind and Vegetation in God of War

**Source:** Feeley (Santa Monica Studio, @TheRealBigFeel; the deck gives no first name), *Wind and Vegetation* / "Interactive Wind and Vegetation in God of War", SIGGRAPH 2019 course **Advances in Real-Time Rendering in Games** (the slides carry the SIGGRAPH 2019 Los Angeles banner). 128 slides, no speaker notes. The only link in the deck is `bit.ly/windsimGOW`, pointing to Rupert Renard's companion talk *Wind Simulation in God of War* (GDC 2019). It covers a player-centred wind fluid volume, wind "motors", the receivers (audio, cloth, particles, meshes), the per-mesh wind model and its noise, authoring, card-cluster LODs and character/vegetation collision trails.

> **Reading note.** The PDF has slide text and images only. Many slides are a title, a few bullets and a video frame. The internals of the fluid solver (advection, diffusion, pressure) are **not on the slides**: they cite Stam's *Real-Time Fluid Dynamics for Games* (GDC 2003) and defer to Renard's GDC talk. Anything below marked *(inferred)* is my reading of a diagram or bullet, not a stated fact.

## Summary

God of War replaces "global wind direction + scrolling noise + wiggle" with three layers:

1. **Wind field.** A small **3D fluid grid that follows the player**: 1 m cells, 32 × 32 m wide and 16 m tall, placed 25 % behind and 75 % in front of the player. It is solved Stam-style. It is fed by **motors**: shaped emitters (sphere, cylinder, cone) that blow in one direction, outwards (omni) or round in a vortex. There are also **wake motors**, which turn a moving object's own motion into wind. On top of that sits **ambient wind**: a global scrolling 2D vector-noise texture added to the volume.
2. **Receivers.** Anything can sample the field. Audio emitters read it as a Wwise parameter. Particles get drag towards the wind velocity. Cloth was prototyped but did not ship. **Meshes** are the main receiver, with 500+ models authored. Each mesh has per-vertex data (a wind mask = length from the root, and a pivot position), ~12 artist parameters, and a **per-instance state** that a **compute shader** steps every frame (springs and noise coordinates). The vertex shader then reads that state.
3. **Collision trails.** Characters flatten vegetation through a top-down **"dual heightfield"** map. It stores each texel's lowest contact height twice. One copy fades back up, so the difference between the two copies gives the **age of the contact**. Plants lean along the height gradient and spring back over time with a damped overshoot.

Also: noise **flow-mapped by the local wind** and reset after a set *distance travelled*, in **logarithmic speed bins**; authoring advice (lighting analogies, five named wind speeds, "trees made of small trees"); and a **card-cluster** LOD generator (8,882 → ~28 triangles).

## Techniques

### Goals
Visible player interaction, visible wind direction, visible variation over time and space; good motion for one plant and for a group; **believable over realistic**.

### Wind simulation volume
- **Grid:** 3D, **one metre resolution**, **32 m × 32 m × 16 m** (32 × 32 × 16 = 16,384 cells). Slide 17 shows the player inside the box with **25 % / 75 %** marked along one horizontal axis. So the box is offset ahead of the player, *(inferred)* along the camera or player facing direction, so most of the simulated air is where you look.
- **Solver:** the slides name it only as a "wind fluid simulation" and cite Stam 2003. Step counts, advection scheme, pressure-solve iterations, boundary handling, storage format and update rate are **not given** in this deck. They are in Renard's GDC 2019 talk. *(Inferred from the Stam citation: semi-Lagrangian advection, diffusion and a pressure projection.)*
- **Debug view:** the volume's slices as a row of velocity-coloured tiles across the top of the screen.
- **Ambient wind** = a global **scrolling 2D noise texture of wind vectors** (colour = direction) **plus** the volume. The ambient part covers the world everywhere. The volume adds the local, interactive part.
- Artist analogy (slide 85): volume ≈ shadow cascades, motors ≈ point/spot lights, ambient ≈ directional/ambient light, receivers ≈ materials.

### Wind motors (what injects wind)
- **Shapes:** sphere, cylinder, cone.
- **Emission:** **directional** (one direction throughout the shape), **omni** (radially outward from the centre), **vortex** (swirling around an axis; slide 20 shows tangential arrows on the sphere).
- **Wake motor:** "motion as wind … with some spread". A moving object (Kratos, enemies, a thrown axe) injects its own velocity into the cells it overlaps, with some spread. The velocity is the **two-frame average of its motion**, to avoid single-frame spikes.
- Gameplay frames show the axe throw/recall and a troll's attack blowing waves through the grass. Explosions are not named. *(Inferred: an omni sphere motor fired for a few frames.)*

### Receivers other than meshes
- **Audio:** emitters sample the wind at their position and pass it to Wwise as a custom attribute.
- **Cloth:** **did not ship**. The prototype took one wind sample per cloth, applied less force at glancing angles (force ∝ facing; *(inferred)* dot of the face normal with the wind), and added scrolling noise. The legacy cloth system was the limit. Suggested alternatives are pre-simulated cloth, or treating cloth as a mesh wind receiver.
- **Particles:** wind sampled per particle; "drag, but in a moving frame", i.e. drag relative to the air, so the particle tends to the wind velocity; ambient and dynamic wind combined. Called "could be better". Next steps: separate ambient and dynamic controls, and scale turbulence by wind speed.

### Mesh receivers: data flow
Five components (slide 43). The artist side supplies **vertex data** and **model parameters**. The tech side has an **instance state** (persistent per placed instance), a **compute shader** that reads the parameters and wind and writes the instance state, and the **vertex shader** that reads vertex data, parameters and instance state.

**Vertex data** (slide 45):
- **Wind mask ("length")**: greyscale, 0 at the root and rising with distance along the plant towards the tips.
- **Pivot**: the position of the vertex's root or pivot, stored per vertex (shown as RGB). Each blade or frond knows where it attaches.

**Model parameters** (slide 47), each shown as a low/high video comparison:
- **Density**, **Movement Scale**: overall response *(how they differ is not stated; inferred inertia vs amplitude)*.
- **Bend**: curvature along the length. Fur uses "Bend = 1.0" and beards a "high bend exponent", so Bend is **an exponent on the mask**: bend = mask^Bend.
- **Stretch**: slide 54 marks `‖p_vert − p_root‖` on a blade rotating about its root. Low Stretch preserves that length (rotation); high lets the blade lengthen and translate.
- **Stiffness**: resistance to bending.
- **Sway Spring** and **Sway Dampen**: a **damped spring** in the instance state. The displacement chases the wind force and overshoots and settles at a rate set by these two. *(Inferred from the names and the compute/state diagram.)*
- **Tree Mode** (on/off) layers a trunk-level sway over the per-branch motion, with **Tree Bend** and **Tree Movement Scale** as its exponent and amplitude, and **Tree Leaf Lag** making branches and leaves trail the trunk *(inferred: a delayed copy of the trunk state)*.

### Noise
- **Fractal noise function** (slides 62–65): octaves summed with falling weights (the orange curve). The key note is `sample_noise(location, scale) ≠ sample_noise(location * scale, 1.0)`: the noise is a **function of scale**, not one pattern zoomed. *(Inferred: the octave weights depend on scale, and zooming one texture would show visible tiling, which slide 65 shows as repeating noise.)*
- **Logarithmic binning** (slide 66): scales or speeds are grouped into power-of-two bins **1/16, 1/8, 1/4, 1/2, 1, 2, 4, 8, 16**. A sample value (examples marked 1.3 and 3.8) gets a **tent weight across neighbouring bins**: the drawn tent covers bins ½, 1, 2 and 4 around 1.3. Each bin has its own noise layer, so any continuous speed is a blend of a few fixed layers.

### Compute shader and instance state: flow-mapped noise
The problem and its fix, step by step (slides 68–82):
1. **Scrolling noise** gives every plant the same motion, delayed by position; it ignores a varying field.
2. Moving each instance's noise lookup with its **local** wind (**wind distortion**) makes neighbours drift apart in noise space (**diverging neighbours**): adjacent plants turn to uncorrelated static.
3. **Flow mapping:** each instance keeps a **UVW position in the noise volume**, advanced by the local wind in the compute shader and periodically **reset** (to a **random UVW**, so resets do not form patterns), with an offset second phase hiding the reset *(inferred from the flow-map analogy)*.
4. Revised principle: do not flip the flow after a fixed **time**. **Flip after a fixed amount of distortion, i.e. after a fixed UVW distance travelled.** Slow-wind areas then reset rarely and fast ones often, and the distortion stays bounded everywhere.
5. Because the reset depends on speed, plants in different speed ranges reset out of step. **Synchronisation:** speeds are binned logarithmically (example marks .1, .3, .7, .8, 1.3, 3.8, 9.4 m/s on the 1/16…16 scale). Slides 80–81 show two fill bars with a **25 % / 75 %** pair *(inferred: two phase counters half a cycle apart, cross-faded so one is always mid-cycle while the other resets, with the counters shared per speed bin so instances at similar speeds reset together)*.
- The result video shows coherent gusts that bend round the player and the motors. Neighbouring plants move together, and different areas still differ.

### Authoring and best practices
- **Lighting analogies** for artists (above).
- **Vertex colour tool** (Maya): select the meshes, select the roots, "Go!". It can merge unconnected pieces. Roots can be chosen explicitly or implicitly, by min/max on X, Y, Z, U or V, or as the vertices closest to a given surface or point. It bakes the mask and pivot.
- **Named wind speeds** (Beaufort-inspired): **Still 0.5 m/s, Calm 2, Breezy 5, Strong 9, Violent 15 m/s**; assets are tuned against these. "Blow on your screen" as the test of feel.
- **Trees as branches:** a big tree is made of small "trees". Each branch is its own pivot and mask unit, and Tree Mode adds the trunk motion. **Branch topology:** align vertices along the branch so they bend smoothly.
- **Hanging items** (banners, hanging moss) are trees upside down, with the pivot at the top.
- Hair, fur and beards reuse the model: pivot on the scalp, mask = distance to the scalp; fur cards Bend 1.0 with movement limited to the tip-to-skin distance; beards a high bend exponent.

### Card-cluster LOD
- Billboard clouds (Décoret 2003; Fuhrmann 2005 for forests) were rejected. Instead they build **card clusters** of a few intersecting textured planes per plant. Plant example: **8,882 tris original; 8 tris too few; 28 tris "just right"; 88 too much; 144 "okay, stop"**.
- **Building a card:** search plane direction + distance, with directions from a **geodesic hemisphere** and parallel planes tested in batches; flatten nearby faces onto each plane; the plane with the **largest total flattened triangle area** wins and claims those faces; repeat. Bake with **ortho cameras** fitted to each card, clip planes set by closeness.
- **Black edges:** **mip flooding** (un-multiply by alpha, mip down with alpha to 1 × 1, then composite each higher-resolution level over the one below) beats diffusion flooding: fast and compresses better.

### Character collisions (vegetation trails)
- **Basics:** characters carry sphere colliders that push vegetation outward and down. The grid diagram shows radial and downward push.
- Earlier tries, both direction-based: a **particle-ribbon trail** (with an age channel for settling) and a **footstep trail** (inefficient to author).
- **Dual heightfield trail** (shipped approach):
  - **Height-based**, so any shape works: colliders are drawn top-down as heights.
  - The **same height is stored twice**. The **held** channel keeps the contact height. The **faded** channel starts equal to it and **fades up** at a fixed rate each frame.
  - **Collision age = (faded − held) / fade rate.**
  - Plants **lean along the gradient of the held channel** (away from the contact centre, toward the rim), and their recovery is driven by age. The side-view slide plots a **damped oscillation** against age: pressed down, it overshoots upward past rest, then settles.
  - Update: **double-buffered**. Each new contact is **min-blended onto the faded channel**. If the min-blend wins (the contact is lower than the current faded value), the held value is replaced as well. A true read-modify-write is faked by reading the previous frame's buffer. **Negative ages are ignored.** **The fade rate is reduced near the player**, so the grass the player stands in stays down instead of springing up through them.
  - The shipped result shows trails behind Kratos and enemies, and arbitrary shapes such as a troll's club pressing grass flat.

## For Render Lab

The current state: grass sways from `sin()` gusts in `src/grass.ts` (instance position only), trees in `src/trees.ts` do not move, and `src/mud.ts` already has the stamp-into-a-render-target machinery. GoW suggests changing B3 from "a scrolling noise texture" to a **layered wind field**, and changing B6's trampling from a "bending map" to the **dual-heightfield trail**.

### 1. Shared wind field: ambient layer first (B3, revised)
- **Build:** a `wind.ts` module owning a global **2D vector-noise texture** (RG = wind XZ, tileable, ~128², generated at startup) scrolled along a global wind direction × speed. Every receiver (grass, trees, particles, clouds' weather map) calls one GLSL function, `windAt(worldPos)`. Replace the `sin` gusts in grass with it. Expose a **named-speed** control (Still/Calm/Breezy/Strong/Violent = 0.5/2/5/9/15 m/s) instead of the bare strength slider, and tune assets against those.
- **Feasibility: direct.** One texture fetch in the vertex shader (WebGL 2 vertex texture fetch is fine).

### 2. Camera-following 3D wind volume with Stam solver (B3, new sub-item)
- **Build:** a **32 × 16 × 32 (x, y, z) grid at 1 m**, snapped to whole cells around the camera and offset 25 %/75 % toward the view direction. When it moves, shift the contents by whole cells so the simulation does not drift. Velocity in **RGBA16F**. Each frame:
  1. inject motors;
  2. semi-Lagrangian **advection**;
  3. optional diffusion (1–2 Jacobi steps, or just damping toward ambient);
  4. **divergence**;
  5. **pressure** (~10–20 Jacobi iterations; these step counts are mine, not GoW's);
  6. **gradient subtract**.

  Receivers sample `ambient(pos) + volume(pos)`, with the volume faded out near its borders.
- **Feasibility: adapted.** Either `WebGL3DRenderTarget` ping-pong with `renderer.setRenderTarget(rt, layer)` per slice (16 slices × ~25 passes ≈ 400 tiny draws), or (**recommended**) a **flattened 2D atlas** 32 × 512 where each pass is one quad and the shader does its own neighbour addressing and trilinear filtering (two bilinear taps + mix). Float targets need `EXT_color_buffer_float` (near-universal); fall back to ambient-only without it. Cost is negligible (16k cells).

### 3. Motors: camera, boat, mud wheel, clicks (B3/B6, new)
- **Build:** ≤ 16 motors as uniforms (shape sphere/cylinder/cone; emission directional/omni/vortex; strength, radius), injected in the volume's first pass. Motors: the **camera** (wake, two-frame-averaged velocity, ~1.5 m sphere: flying low parts the grass); the **boat** (A3: hull cylinder along its velocity, small vortex per oar stroke); the **mud cart wheel**; a **click "gust"** tool (omni burst for a few frames, the explosion case; shift-click = vortex), the best demo moment.
- **Feasibility: direct** once item 2 exists. Without it, motors can be summed analytically in `windAt()`, but gusts will not travel.

### 4. GoW mesh wind model for trees, replacing Crytek-only B3 (B3 + B1)
- **Build:** per-vertex **mask** (normalised length from the pivot) and **pivot** attributes. Today's cones: pivot = trunk base, mask = height. B1's trees: one pivot per branch ("trees made of small trees"); cards inherit their branch's pivot. The vertex shader rotates each vertex about its pivot towards the wind by `movementScale / stiffness · mask^bend`, keeping `‖p − pivot‖` unless `stretch` > 0 (rotation, not shear, so tops do not grow). **Tree Mode** adds a trunk bend about the base (Tree Bend, Tree Movement Scale) after the branch motion; **Leaf Lag** = branches use a delayed wind sample. Parameters per species as uniforms.
- **Feasibility: direct** for the vertex-shader part. Impostor cards (B4) get just the trunk-level bend (top vertices displaced by the wind at the instance), so far trees still sway.

### 5. Per-instance spring state and flow-mapped noise (B3, new)
- **Build:** a **state texture, one texel per tree instance** (4,000 trees → 64 × 64; two RGBA16F targets: spring displacement + velocity, and noise UVW for two phases). A fragment pass each frame samples `windAt()` at the instance, steps a **damped spring** (Sway Spring / Dampen), advances the UVW by the local wind and **resets it to random after a fixed distance travelled**, two phases half a cycle apart cross-faded. Trees look up their texel by `gl_InstanceID`. Grass is too dense per blade: use a **camera-centred 2D state map** (e.g. 128² at 0.5 m) read by world position, so neighbouring blades share coherent state.
- **Feasibility: adapted.** The "compute shader" becomes a full-screen fragment pass into a float render target. Transform feedback is the other option but is awkward in three.js. With WebGPU this becomes a real compute pass. Skip the log-bin synchronisation at first. Add it only if the resets visibly flicker.

### 6. Dual-heightfield trampling (B6 interaction, revised)
- **Build:** replace "trample a bending map" with GoW's trail:
  - A **camera-centred top-down map** (e.g. 256² over 32 m, RG16F, double-buffered): R = **held** height, G = **faded** height. It scrolls with the camera by whole texels.
  - Each frame a pass reads the previous buffer, raises G by `fadeRate · dt`, then applies contacts as heights (camera sphere near the ground, boat hull on shore reeds, mud wheel, click-to-stomp). Min-blend into G; where the contact is lower, write R too.
  - Grass reads `age = (G − R) / fadeRate`, leans along `∇R` and recovers by a **damped-oscillation curve of age** (e.g. `exp(−k·age)·cos(ω·age)`; GoW shows only the shape). Ignore negative age; slow the fade under the camera.
- **Feasibility: direct.** It is the `mud.ts` stamp technique plus a ping-pong read. MAX/MIN blend equations exist in WebGL 2, but the "replace held if min wins" logic is cleaner as a full-screen pass over the previous buffer with contacts passed as uniforms (≤ 8 spheres/capsules). The boat's water wake (A3) is separate. Only reeds and grass at the shore use this map.

### 7. Particles and other receivers (new, small)
- Particles get `v += (wind − v) · drag · dt` (drag relative to the air), with ambient and dynamic gains kept separate. Cloud weather-map drift (C1) uses the same global direction. **Direct** on the GPU; CPU particles use the analytic ambient function.

### 8. Card-cluster LOD and mip flooding (B4 / B1, optional)
- **Mip flooding** for every alpha-tested foliage atlas (B1 cards, B4 impostors): no dark fringes in mips. **Direct** (bake-time pass).
- **Card clusters** (GoW's sweet spot was ~28 triangles, i.e. roughly 14 quads, per plant) as a middle LOD between full trees and octahedral impostors. Unlike impostors, cards keep the wind (item 4). **Adapted:** an offline Node script over the generated meshes, baked with ortho cameras; an option to compare in B4.

### 9. Debug aids
- "Show wind" and "Show trail age" views; ⓘ text using GoW's lighting analogy. **Direct.**

## Not applicable

- **Audio** (no audio in Render Lab), **cloth** (did not ship in GoW; a banner would be a hanging mesh receiver, item 4), **hair/fur/beards** (no characters).
- **Maya vertex-colour tool and PIL packing:** B1's generator computes mask and pivot itself.
- **Ribbon and footstep trails:** superseded by the dual heightfield, even in GoW.
- **Fluid-solver specifics:** the deck does not give step counts, formats or update rates, so the numbers in item 2 are our choices, not GoW's. Read Renard's GDC 2019 talk before implementing if exact parity matters.
