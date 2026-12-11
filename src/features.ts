/**
 * The catalogue: every control in the panel, what the technique is, where
 * you've seen it, and what it costs. Settings live in one flat object.
 */

export type Kind = 'toggle' | 'select' | 'slider';

export interface Control {
  key: string;
  label: string;
  kind: Kind;
  options?: string[];
  min?: number;
  max?: number;
  step?: number;
  /** What it is, in a sentence or two. */
  what: string;
  /** Where games use it. */
  seen?: string;
  /** Rough GPU cost and why. */
  cost?: 'free' | 'low' | 'medium' | 'high' | 'very high';
  costWhy?: string;
}

export interface Group {
  name: string;
  controls: Control[];
}

export const GROUPS: Group[] = [
  {
    name: 'Scene',
    controls: [
      { key: 'hour', label: 'Time of day', kind: 'slider', min: 0, max: 24, step: 0.05,
        what: 'Moves the sun (and the moon-dark night). Everything that follows the sun updates live: sky, sun light, reflections, fog colour, the lamps and the fireflies.',
        seen: 'Dynamic time of day: GTA V, Red Dead Redemption 2, Zelda: Breath of the Wild.', cost: 'low',
        costWhy: 'Cheap per frame; the sky reflection capture is redone only when the sun moves a degree.' },
      { key: 'timeFlow', label: 'Time flows', kind: 'toggle', what: 'Let the day pass by itself (a minute is about an hour).' },
      { key: 'rain', label: 'Wetness (rain)', kind: 'slider', min: 0, max: 1, step: 0.01,
        what: 'Wet surfaces: the cobbles darken and turn glossy, and puddles fill the low spots, flat and mirror-like. No new geometry: the material\'s roughness, colour and normals are changed by a wetness value.',
        seen: 'RDR2 and GTA V after rain; most open-world games.', cost: 'low',
        costWhy: 'A few extra instructions in the surface shader. The reflections in the puddles come from the reflection techniques (sky reflections, SSR).' },
      { key: 'wind', label: 'Wind', kind: 'slider', min: 0, max: 2, step: 0.01,
        what: 'How hard the grass sways (see Vertex animation).' },
      { key: 'autoRotate', label: 'Slow orbit', kind: 'toggle', what: 'The camera circles the plaza by itself. Drag to look around, scroll or pinch to zoom, right-drag or two fingers to pan.' },
    ],
  },
  {
    name: 'Lighting & shadows',
    controls: [
      { key: 'pbr', label: 'Physically based shading', kind: 'toggle',
        what: 'PBR: materials described by real-world properties (base colour, metalness, roughness) and lit with energy-conserving maths, so the same material looks right under any light. Off falls back to the older Lambert/Blinn-Phong style shading.',
        seen: 'The standard since ~2013: GTA V, RDR2, Unreal, Unity.', cost: 'medium',
        costWhy: 'More maths per pixel than Lambert, but it\'s the baseline of every modern engine.' },
      { key: 'ibl', label: 'Sky reflections (IBL)', kind: 'toggle',
        what: 'Image-based lighting: the sky is captured into an environment map and pre-blurred by roughness (a "split-sum" prefilter), so every surface picks up soft ambient light and reflections of the sky. Off, a flat hemisphere fill light stands in.',
        seen: 'Reflection probes: GTA V, RDR2 and every PBR engine.', cost: 'low',
        costWhy: 'One lookup per pixel; the capture is redone only when the sky changes.' },
      { key: 'probe', label: 'Reflection probe', kind: 'select', options: ['sky only', 'scene, baked', 'scene, live (1 face/frame)'],
        what: 'What the sky reflections (IBL) capture. "Sky only": just the sky, so metal and wet stone reflect a blue sky even under the colonnade. A scene probe renders the plaza itself into a small cube map (128 px a face, no grass or particles) and prefilters it the same way, so the metal spheres and the knot reflect the pillars, trees and hills. "Baked" draws it once at the plaza centre (again when the sun moves). "Live" follows the camera and draws one face per frame, so the whole cube refreshes every 6 frames.',
        seen: 'RDR2 renders a cube map from the camera every frame (static, opaque, low-detail objects only) and prefilters it for all its reflections. Most games bake probes per area (GTA V, Unreal\'s reflection captures) and blend between them.', cost: 'medium',
        costWhy: 'Baked: nothing after the capture. Live: one extra low-resolution scene render a frame, plus the prefilter every 6th frame.' },
      { key: 'shadows', label: 'Shadow maps', kind: 'select', options: ['off', 'hard', 'soft (PCF)', 'VSM'],
        what: 'The scene is drawn from the sun into a depth texture; a pixel is in shadow if something nearer the sun is recorded there. "Hard" takes one sample (jagged), PCF averages several (soft edges), VSM stores depth statistics so it can be blurred (very soft, but light can leak).',
        seen: 'Everywhere. GTA V on PC also offers NVIDIA PCSS and AMD CHS: contact-hardening shadows that sharpen near the caster.', cost: 'medium',
        costWhy: 'A second render of the scene from the sun every frame, plus the filtering.' },
      { key: 'csm', label: 'Cascaded shadows', kind: 'toggle',
        what: 'Cascaded shadow maps: several shadow maps, each covering a bigger slice of the view, so nearby shadows stay sharp while distant ones still exist. Watch the far hills\' trees get shadows when on.',
        seen: 'GTA V (four cascades) and nearly every open world.', cost: 'high',
        costWhy: 'The scene is rendered once per cascade (here 4) into the shadow maps.' },
      { key: 'ao', label: 'Ambient occlusion (GTAO)', kind: 'toggle',
        what: 'Darkens creases, corners and contact points where ambient light can\'t reach, worked out from the depth buffer each frame (ground-truth AO). Grounds objects; without it things look pasted on.',
        seen: 'SSAO / HDAO / HBAO+ in GTA V, RDR2; GTAO in many modern games.', cost: 'high',
        costWhy: 'Many depth samples per pixel plus a denoise blur.' },
      { key: 'worldAo', label: 'Top-down world occlusion', kind: 'toggle',
        what: 'Large-scale ambient occlusion from a height map of the world drawn once from straight above. Each ground pixel checks whether something is overhead (a tree crown, the colonnade\'s beam) and how high the world rises around it, and dims its sky light to match. The forest floor and the strip under the colonnade darken, which screen-space AO cannot do: it only sees a metre or so, and only what is on screen. Try Show → world occlusion.',
        seen: 'RDR2 combines baked large-scale AO and a top-down world map with its screen-space AO. Far Cry, Ghost Recon and Horizon keep top-down height or occlusion maps of the world around the player for the same reason.', cost: 'low',
        costWhy: 'One depth render from above, done once (the world is static), then ~30 texture reads per ground pixel.' },
      { key: 'lamps', label: 'Dynamic lights', kind: 'toggle',
        what: 'Six real point lights in the plaza\'s lamps (they come on at dusk). Each real light costs shader work on every pixel it might touch.',
        seen: 'Street lights, muzzle flashes, car headlights.', cost: 'medium',
        costWhy: 'Forward rendering pays per light per pixel; deferred engines (GTA V) make many lights cheap.' },
      { key: 'lampShadows', label: 'Point-light shadows', kind: 'select', options: ['off', 'one lamp, live', 'all lamps, baked', 'all lamps, live'],
        what: 'A point light shines every way, so its shadow map is a cube: six renders of the scene per lamp. "Live" redraws them every frame; "baked" draws them once and reuses them, which is right for lights and objects that never move (the image is identical, watch the draw count).',
        seen: 'RDR2 bakes the shadows of most static lamps and renders live ones only for lights near the player (campfires, Arthur\'s lantern). GTA V does much the same.', cost: 'very high',
        costWhy: 'Live: six extra scene renders a frame per lamp. Baked: nothing after the first frame, but anything that moves casts no updated shadow.' },
      { key: 'shadowLod', label: 'Shadow detail by distance', kind: 'toggle',
        what: 'Lamp shadow maps get smaller as the lamp gets farther from the camera (1024 → 512 → 256 px), since a distant shadow covers few pixels anyway.',
        seen: 'RDR2 keeps three pools of light shadow maps (512, 1024, 2048 px) and picks by distance. Common in open-world games.', cost: 'low',
        costWhy: 'Saves memory and fill rate on far lights; swapping tiers costs a re-render when you cross a boundary.' },
      { key: 'cascadeStagger', label: 'Stagger far cascades', kind: 'toggle',
        what: 'With cascaded shadows on, the two far cascades re-render every 4th frame (on different frames) instead of every frame. Far shadows change slowly, so it is hard to notice.',
        seen: 'GTA V and RDR2 (and most CSM games) update distant cascades less often to spread the cost over frames.', cost: 'low',
        costWhy: 'Cuts shadow rendering roughly in half; the far shadows can lag a few frames when the camera moves fast.' },
      { key: 'lodLights', label: 'Distant lights as sprites', kind: 'toggle',
        what: 'Hundreds of lamps along the distant highway drawn as glowing sprites instead of real lights. From far away you can\'t tell, and it costs almost nothing. Best seen at night.',
        seen: 'GTA V\'s "LOD lights" are why its city glows to the horizon at night.', cost: 'low',
        costWhy: 'One draw call of tiny sprites; no lighting maths.' },
    ],
  },
  {
    name: 'Sky & atmosphere',
    controls: [
      { key: 'sky', label: 'Physical sky', kind: 'toggle',
        what: 'The sky\'s colour comes from a scattering model (Rayleigh for the blue, Mie for the haze round the sun), so sunsets redden by themselves. Off: a flat gradient.',
        seen: 'Preetham/Hosek and Bruneton-style skies in most open worlds.', cost: 'low',
        costWhy: 'One shader on the sky dome.' },
      { key: 'clouds', label: 'Cloud layer', kind: 'toggle',
        what: 'Drifting clouds from layered noise on a high plane, lit by the sun\'s colour. The cheap version: RDR2 raymarches true volumetric clouds, which costs far more.',
        seen: 'Flat layers in older games, volumetric in RDR2, Horizon Zero Dawn and Flight Simulator.', cost: 'low',
        costWhy: 'A few noise lookups per sky pixel.' },
      { key: 'fog', label: 'Height fog + sun glow', kind: 'toggle',
        what: 'Fog that is thicker low down and thins with height, worked out for each pixel from its distance and height, with the fog lit brighter toward the sun (in-scattering). Gives the valley depth.',
        seen: 'Exponential height fog: Unreal, RDR2\'s valleys and mornings.', cost: 'low',
        costWhy: 'A full-screen pass reading the depth buffer.' },
      { key: 'godrays', label: 'God rays', kind: 'toggle',
        what: 'Light shafts: from each pixel the shader steps toward the sun and checks the depth buffer for open sky; blocked steps cast streaks. Look toward a low sun through the colonnade or the trees.',
        seen: 'Screen-space light shafts in countless games; RDR2 uses volumetric lighting for the same effect.', cost: 'medium',
        costWhy: 'Dozens of depth samples per pixel, full screen.' },
      { key: 'volumetric', label: 'Volumetric light', kind: 'toggle',
        what: 'Real light shafts. For every pixel the shader walks 40 steps through the first 60 m of air and asks, at each step, whether the sun can see that point (using a depth map drawn from the sun, like a shadow map for the air). Lit air scatters light toward you, mostly when you face the sun. Unlike screen-space god rays, it works with the sun off screen and casts the colonnade\'s and trees\' shadows through the haze. Raise Wetness for thicker air.',
        seen: 'RDR2 (its froxel volumetric fog and light shafts are a signature look), Assassin\'s Creed, Frostbite games, Unreal\'s volumetric fog.', cost: 'high',
        costWhy: '40 depth lookups per pixel plus one extra depth render of the scene from the sun. Games march a low-res 3D grid of the view ("froxels") instead and reuse it over frames.' },
      { key: 'volQuality', label: 'Volumetric light quality', kind: 'select', options: ['half res + history', 'full res, every frame'],
        what: 'How the volumetric light is marched. "Full res, every frame": 40 steps for every pixel, started at a blue-noise offset, so each frame is noisy on its own. "Half res + history": a quarter of the pixels march 16 steps, and each frame is blended with the previous ones, looked up where the same point of the world was last frame (through the depth buffer and last frame\'s camera). History is dropped where something new comes into view or the light changed, so it smooths the noise without smearing. The result is upsampled by depth so shafts stay sharp at pillar edges. Show → history length paints how many frames each pixel has gathered.',
        seen: 'Temporal accumulation under almost every modern effect: RDR2\'s fog and clouds, Unreal\'s volumetric fog and Lumen, Call of Duty\'s ray tracing, Horizon\'s clouds.', cost: 'medium',
        costWhy: 'Half res + history marches about a tenth as much (a quarter of the pixels, 16 steps instead of 40), plus one blend pass and one upsample. History is what makes so few steps hold up.' },
      { key: 'flare', label: 'Lens flare', kind: 'toggle',
        what: 'The ghosts and glare a camera lens makes when looking at a bright light, hidden when the sun is blocked.',
        seen: 'GTA V\'s sun, every racing game.', cost: 'low' },
    ],
  },
  {
    name: 'Surfaces & materials',
    controls: [
      { key: 'mud', label: 'Deformable mud', kind: 'toggle',
        what: 'The muddy patch west of the plaza keeps every track pressed into it. Whatever touches the ground (the rolling cart wheel, or you: drag across the mud) is drawn into a "deformation map" texture, and the ground shader reads it to sink the surface, push up ridges beside the rut, re-light the walls and pool rain water in the deep parts. Flip it off and on to smooth the mud.',
        seen: 'RDR2 (horse hooves, boots and wagon wheels in mud and snow; a 2048² height map read with parallax occlusion mapping), Death Stranding, Spider-Man\'s snow, Horizon\'s snow.', cost: 'low',
        costWhy: 'One tiny draw into a texture per frame plus a texture read in the ground shader. The map\'s memory limits how big an area can deform, so games scroll it with the player.' },
      { key: 'normalMaps', label: 'Normal maps', kind: 'toggle',
        what: 'A texture that bends the surface\'s normal per pixel, so flat polygons light as if they had bumps, grooves and grain. Turn it off and look at the cobbles and the hills.',
        seen: 'On nearly every surface in every modern game.', cost: 'low' },
      { key: 'pom', label: 'Parallax occlusion', kind: 'toggle',
        what: 'Parallax occlusion mapping: the shader marches through a height map along the view ray, so stones appear to stick up and hide the mortar behind them, on one flat polygon. Look at the plaza from a low angle.',
        seen: 'RDR2 on PC has a quality setting for it; many games\' brick, cobble and ground.', cost: 'medium',
        costWhy: 'Up to ~32 texture samples per pixel on the surfaces that use it.' },
      { key: 'clearcoat', label: 'Clear coat (car paint)', kind: 'toggle',
        what: 'A second, glossy reflective layer over a rougher coloured one: the look of car paint and lacquer. On the red knot.',
        seen: 'Car paint in GTA V, Forza, Gran Turismo.', cost: 'low' },
      { key: 'transmission', label: 'Glass refraction', kind: 'toggle',
        what: 'Real refraction through the glass sphere: the scene behind is rendered to a texture and bent through it. Off, it\'s plain see-through.',
        seen: 'Windows, bottles and water in modern engines.', cost: 'high',
        costWhy: 'An extra render of the scene behind the glass every frame.' },
      { key: 'sheen', label: 'Sheen & iridescence', kind: 'toggle',
        what: 'Sheen is the soft rim glow of cloth and velvet (the cushion); iridescence is the rainbow of soap bubbles and oil films (the bubble).',
        seen: 'Cloth in cut-scenes, puddles with oil, beetles.', cost: 'low' },
      { key: 'aniso', label: 'Anisotropic filtering', kind: 'select', options: ['off', '4×', 'max'],
        what: 'Keeps textures sharp when seen at a steep angle (the plaza and terrain toward the horizon). Off, they blur into mush.',
        seen: 'A settings-menu staple, usually 16×.', cost: 'low', costWhy: 'More texture samples, almost free on modern GPUs.' },
      { key: 'mipmaps', label: 'Mipmaps', kind: 'toggle',
        what: 'Pre-shrunk copies of each texture used in the distance. Off, distant textures shimmer and sparkle as you move (aliasing) and cost more memory bandwidth.',
        seen: 'Always on in shipped games; here so you can see why.', cost: 'free', costWhy: 'Saves work; +33% texture memory.' },
    ],
  },
  {
    name: 'World & scale',
    controls: [
      { key: 'instancing', label: 'GPU instancing', kind: 'toggle',
        what: 'Thousands of trees in a handful of draw calls: one mesh, a list of positions, drawn in one go. Off, each nearby tree becomes its own object, and watch the draw calls (and frame time) climb.',
        seen: 'Forests, grass, crowds and rocks in every open world.', cost: 'free',
        costWhy: 'It\'s a saving: the CPU cost of a draw call is the bottleneck it removes.' },
      { key: 'lod', label: 'Level of detail (LOD)', kind: 'toggle',
        what: 'Far trees swap to simpler models: full detail near, a low-poly version further out, then a flat picture (below). Off, every tree is full detail.',
        seen: 'Everywhere; GTA V streams several LODs per building and tree.', cost: 'free', costWhy: 'A saving: far fewer triangles.' },
      { key: 'impostors', label: 'Impostors (billboards)', kind: 'toggle',
        what: 'The farthest trees are two crossed flat cards showing a picture of the tree rendered at startup. Cheap and convincing at a distance.',
        seen: 'Distant trees in GTA V, RDR2, SpeedTree games.', cost: 'free' },
      { key: 'lodColours', label: 'Show LOD colours', kind: 'toggle',
        what: 'Tints trees by LOD: green full, yellow low-poly, red impostor.' },
      { key: 'grass', label: 'Grass density', kind: 'slider', min: 0, max: 1, step: 0.05,
        what: 'Instanced grass blades in chunks around the plaza (up to ~150,000).', cost: 'medium',
        costWhy: 'Lots of tiny triangles; grass is a classic GPU hog.' },
      { key: 'grassLod', label: 'Grass thins with distance', kind: 'toggle',
        what: 'Far chunks draw fewer blades (the terrain\'s colour fills in). A big saving with little visible change.',
        seen: 'RDR2, Ghost of Tsushima, every grass system.', cost: 'free' },
      { key: 'culling', label: 'Frustum culling', kind: 'toggle',
        what: 'Skip anything outside the camera\'s view. The grass is in chunks so whole chunks behind you are skipped. Off, everything is drawn whether you can see it or not.',
        seen: 'Every engine; plus occlusion culling (skipping what\'s hidden behind walls).', cost: 'free' },
      { key: 'windAnim', label: 'Vertex animation (wind)', kind: 'toggle',
        what: 'The grass sways in the vertex shader: each blade\'s tip is pushed by a moving wave, on the GPU, no CPU work per blade.',
        seen: 'Foliage, flags, cloth and water in every game.', cost: 'low' },
      { key: 'water', label: 'Water', kind: 'select', options: ['planar reflection', 'cheap'],
        what: 'Planar reflection: the scene is rendered a second time, mirrored under the water, for true reflections, and moving normal maps make the waves. Cheap: only the sky\'s reflection on the same waves.',
        seen: 'Mirrors and calm water in many games.', cost: 'high',
        costWhy: 'A whole second render of the scene.' },
      { key: 'particles', label: 'GPU particles', kind: 'toggle',
        what: 'Fireflies at night, drifting pollen by day: thousands of points animated entirely in the shader.',
        seen: 'Dust, sparks, rain, snow, magic.', cost: 'low' },
    ],
  },
  {
    name: 'Camera & post-processing',
    controls: [
      { key: 'toneMap', label: 'HDR tone mapping', kind: 'select', options: ['none', 'Reinhard', 'ACES', 'AgX', 'Neutral'],
        what: 'The scene is lit in high dynamic range (the sun thousands of times brighter than shade) and squeezed to the screen\'s range by a filmic curve, like a camera exposure. "None" just clips: blown-out sky, flat colour.',
        seen: 'Every modern game; ACES is the film-industry curve, AgX is newer.', cost: 'free' },
      { key: 'exposure', label: 'Exposure', kind: 'slider', min: 0.2, max: 3, step: 0.01, what: 'Like a camera\'s exposure. Games adjust it automatically (eye adaptation).' },
      { key: 'bloom', label: 'Bloom', kind: 'select', options: ['off', 'threshold', 'energy-conserving'],
        what: 'Bright parts glow and bleed into their surroundings, as in a real lens and eye: the lamps, the neon ring, the sun on the water. "Threshold" (three.js\'s Unreal bloom) blurs only pixels brighter than a cut-off, which here has to change between day and night. "Energy-conserving" has no cut-off: the whole frame is shrunk through 7 half-size levels (13-tap filter) and grown back (3×3 tent), and the result is mixed in at 6%. Bright things glow because they are bright, nothing is added to the image\'s energy, and the same settings work at noon and midnight.',
        seen: 'Every game since ~2005. The energy-conserving chain is Call of Duty: Advanced Warfare\'s (SIGGRAPH 2014), and RDR2 uses it: no threshold, 7 levels, mixed through a bloom-intensity mask.', cost: 'medium',
        costWhy: 'A chain of ever smaller copies of the frame: about 1.3× one full-screen pass in total, whichever kind.' },
      { key: 'ssr', label: 'Screen-space reflections', kind: 'toggle',
        what: 'Reflections traced through the depth buffer: the wet plaza reflects the pillars and the knot. Only what\'s on screen can be reflected, so reflections fade at the edges.',
        seen: 'Wet streets in RDR2 and Cyberpunk 2077.', cost: 'very high',
        costWhy: 'Ray-marching the depth buffer per reflective pixel (the slowest effect here).' },
      { key: 'dof', label: 'Depth of field', kind: 'toggle',
        what: 'Blurs what\'s out of focus, like a real lens: focus on the plaza and the hills soften.',
        seen: 'Bokeh DoF in GTA V\'s cutscenes and photo modes.', cost: 'medium' },
      { key: 'motionBlur', label: 'Motion blur', kind: 'toggle',
        what: 'Camera motion blur: each pixel\'s movement since last frame is worked out from depth and the two cameras, and the image is smeared along it. Orbit fast to see it.',
        seen: 'Racing games, GTA V, RDR2.', cost: 'medium' },
      { key: 'grade', label: 'Colour grading', kind: 'select', options: ['off', 'warm', 'cool', 'cinematic', 'bleach'],
        what: 'A final colour pass (lift, gamma, gain, saturation, contrast) to give the image a mood, like grading a film.',
        seen: 'Every game has a "look"; RDR2\'s warm painterly tone.', cost: 'free' },
      { key: 'lens', label: 'Vignette, aberration & grain', kind: 'toggle',
        what: 'Camera imperfections added back: darker corners, colour fringes at the edges, film grain. Subtle cues that sell "camera".',
        seen: 'Horror games, GTA V\'s Director Mode, Alien Isolation.', cost: 'free' },
    ],
  },
  {
    name: 'Anti-aliasing & resolution',
    controls: [
      { key: 'aa', label: 'Anti-aliasing', kind: 'select', options: ['off', 'FXAA', 'SMAA', 'MSAA 4×', 'TAA'],
        what: 'Smoothing the jagged stair-step edges. FXAA blurs edges it finds in the final image (cheap, soft). SMAA finds edge shapes more precisely. MSAA samples every edge several times (sharp, pricier). TAA jitters the camera a little every frame and blends frames together; it\'s the cleanest when still (watch the grass and thin poles), and is what most modern games use.',
        seen: 'GTA V offers FXAA, MSAA and TXAA; RDR2 uses TAA.', cost: 'low',
        costWhy: 'FXAA/SMAA low; MSAA medium (more memory); TAA here re-renders while you move.' },
      { key: 'renderScale', label: 'Render scale', kind: 'slider', min: 0.25, max: 1.5, step: 0.05,
        what: 'Draws the 3D scene at a fraction (or a multiple) of the screen\'s pixels, then stretches it. Under 1 is how consoles and phones hold frame rate; over 1 is supersampling.',
        seen: 'Resolution scaling, DLSS/FSR/XeSS (which add smart upscaling).', cost: 'free' },
      { key: 'dynRes', label: 'Dynamic resolution', kind: 'toggle',
        what: 'Lowers the render scale when frames take too long and raises it when there\'s room, aiming at 60 fps.',
        seen: 'Most console games today.', cost: 'free' },
    ],
  },
  {
    name: 'Debug views',
    controls: [
      { key: 'view', label: 'Show', kind: 'select', options: ['final', 'wireframe', 'normals', 'depth', 'AO only', 'world occlusion', 'history length', 'shader features'],
        what: 'Look behind the curtain: the triangles, the surface normals the lighting uses, the depth buffer many effects read, or the ambient occlusion alone. "World occlusion" paints the ground with the top-down occlusion (white open, black covered). "History length" paints how many frames the volumetric light has accumulated per pixel (needs Volumetric light at half res + history): black where it was just reset, white where it is full. "Shader features" lists every material whose built-in three.js shader Render Lab extends (wind, parallax, wetness, occlusion, mud, impostor lighting), the features each one has and the node slots (colour, normal, position…) each fills, with a link that logs the WGSL or GLSL three built from them: how an engine composes shaders from parts instead of writing one per combination.',
        seen: 'Frostbite\'s Serac, Unreal\'s material graph and Unity\'s shader keywords all build shaders from features.' },
    ],
  },
];

export type Settings = Record<string, number | boolean | string>;

export const DEFAULTS: Settings = {
  hour: 17.6, timeFlow: false, rain: 0.35, wind: 1, autoRotate: true,
  pbr: true, ibl: true, probe: 'scene, baked', shadows: 'soft (PCF)', csm: false, ao: true, worldAo: true, lamps: true, lampShadows: 'off', shadowLod: true, cascadeStagger: false, lodLights: true,
  sky: true, clouds: true, fog: true, volumetric: false, volQuality: 'half res + history', godrays: true, flare: true,
  normalMaps: true, pom: true, clearcoat: true, transmission: true, sheen: true, aniso: 'max', mipmaps: true,
  instancing: true, lod: true, impostors: true, lodColours: false, grass: 0.7, grassLod: true, culling: true, windAnim: true,
  water: 'planar reflection', particles: true, mud: true,
  toneMap: 'AgX', exposure: 1, bloom: 'energy-conserving', ssr: false, dof: false, motionBlur: false, grade: 'warm', lens: true,
  aa: 'SMAA', renderScale: 1, dynRes: false,
  view: 'final',
};

/** Quality presets (they set only these keys; the rest stay as they are). */
export const PRESETS: Record<string, Settings> = {
  Phone: { probe: 'sky only', volumetric: false, shadows: 'hard', csm: false, ao: false, lampShadows: 'off', godrays: false, pom: false, transmission: false,
    grass: 0.25, water: 'cheap', ssr: false, dof: false, motionBlur: false, bloom: 'energy-conserving', aa: 'FXAA', renderScale: 0.7, dynRes: true, clouds: true, fog: true },
  Low: { probe: 'sky only', volumetric: false, shadows: 'hard', csm: false, ao: false, lampShadows: 'off', godrays: false, pom: false, transmission: false,
    grass: 0.35, water: 'cheap', ssr: false, dof: false, motionBlur: false, aa: 'FXAA', renderScale: 0.85, dynRes: false },
  Medium: { probe: 'scene, baked', volumetric: false, shadows: 'soft (PCF)', csm: false, ao: false, godrays: true, pom: true, transmission: true,
    grass: 0.55, water: 'planar reflection', ssr: false, dof: false, aa: 'SMAA', renderScale: 1, dynRes: false },
  High: { probe: 'scene, baked', volumetric: false, shadows: 'soft (PCF)', csm: true, lampShadows: 'one lamp, live', cascadeStagger: true, ao: true, godrays: true, pom: true, transmission: true,
    grass: 0.8, water: 'planar reflection', ssr: false, dof: false, aa: 'SMAA', renderScale: 1, dynRes: false },
  Ultra: { probe: 'scene, live (1 face/frame)', volumetric: true, shadows: 'soft (PCF)', csm: true, ao: true, lampShadows: 'all lamps, baked', cascadeStagger: true, godrays: true, pom: true, transmission: true,
    grass: 1, water: 'planar reflection', ssr: true, dof: false, motionBlur: false, aa: 'TAA', renderScale: 1.25, dynRes: false },
};

/**
 * The WebGPU port (docs/WEBGPU.md), while it is under way: controls, or single options of a control, that are not
 * on WebGPURenderer yet, with the stage that brings them back. The panel greys them out and says so in their ⓘ;
 * the setting itself is kept (and saved) so it takes effect again once ported. Emptied by stage 5.
 */
export const PORT_PENDING: Record<string, { stage: number; options?: string[] }> = {
  // Stage 4: our own effects on the history module.
  volumetric: { stage: 4 }, volQuality: { stage: 4 },
  view: { stage: 4, options: ['history length'] },
};

/** Controls that work on WebGPURenderer but behave a little differently from v0.5.0; shown at the top of their ⓘ. */
export const PORT_NOTES: Record<string, string> = {
  timeFlow: 'On the WebGPU renderer the clouds and the water\'s waves move on the renderer\'s own clock, so pausing time stops the sun but not them.',
  clouds: 'Now three\'s node sky (SkyMesh): the same sky and cloud model, but the clouds drift on the renderer\'s clock and keep moving when time is paused.',
  water: 'Planar reflection is now three\'s node water (WaterMesh): the mirrored scene is rendered at half the screen\'s resolution rather than a fixed 512 × 512.',
  ssr: 'Now three\'s node SSR. It follows the reflectivity mask as intended: puddles are near mirrors, wet stone reflects a little, and dry stone hardly at all (v0.5.0 ignored the mask and reflected on dry stone too).',
  ao: 'Now three\'s node GTAO, followed by its denoise pass. The dust and stars no longer write depth, so they don\'t cast dark specks.',
  aa: 'TAA is now three\'s TRAA. It keeps accumulating while you move, where v0.5.0 re-rendered the still frame. MSAA, SMAA and FXAA are three\'s node versions.',
  dof: 'Now three\'s node bokeh depth of field, focused on the point you orbit around.',
  motionBlur: 'Now reads the renderer\'s velocity buffer, so moving objects blur too, not just the camera.',
  bloom: 'Threshold is now three\'s node bloom, at quarter resolution. The lamps glow as before, but the thin neon ring\'s halo is narrower. Energy-conserving is the same 7-level chain, written in TSL.',
  view: 'Normals now shows the normals the lighting really uses (normal maps, grass blades), not a separate pass. Wireframe now works with SSR on. Water, sky and impostors don\'t write depth, as before.',
};

/** The port stage an option of a control returns in (debug views come back with the effect they show). */
export function pendingStage(key: string, option?: string): number | null {
  const p = PORT_PENDING[key];
  if (!p) return null;
  if (!p.options) return p.stage;
  if (option === undefined || !p.options.includes(option)) return null;
  if (key === 'view') return option === 'world occlusion' || option === 'shader features' ? 2 : option === 'history length' ? 4 : 3;
  return p.stage;
}

/** Whether a setting's current value is still waiting for the port (its effect is then off). */
export function isPending(s: Settings, key: string): boolean {
  const p = PORT_PENDING[key];
  if (!p) return false;
  return p.options ? pendingStage(key, String(s[key])) !== null : true;
}
