/**
 * The scene: hills round a lake at dusk, a cobbled plaza on the shore with a
 * colonnade, a row of material samples, lamps, a ring highway far off, and
 * the sky, sun and moon that drive it all.
 */
import * as THREE from 'three';
import { Sky } from 'three/examples/jsm/objects/Sky.js';
import { Water } from 'three/examples/jsm/objects/Water.js';
import { Lensflare, LensflareElement } from 'three/examples/jsm/objects/Lensflare.js';
import { makeCobble, makeDetail, makeGlow, makeRing, makeWaterNormals, tileFbm } from './tex';

/** Layer 1: drawn, but left out of the depth pre-pass (sky, sprites, water). */
export const NO_DEPTH = 1;

export const LAKE = { x: 0, z: 78, r: 58 };
export const PLAZA_HALF = 12;
export const PLAZA_TOP = 0.25;
/** The lake's surface, m (the land round the plaza sits a little above it). */
export const WATER_Y = -0.8;
/** The deformable mud patch (see mud.ts): centre, half-size, surface height. */
export const MUD = { x: -20, z: 2, half: 6, y: 0.08 };
const HIGHWAY_R = 205;

// ---------------------------------------------------------------- terrain height

function smooth(a: number, b: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

/** Ground height at (x, z), m: flat round the plaza, a lake basin, rolling hills, mountains far off. */
export function heightAt(x: number, z: number): number {
  const r = Math.hypot(x, z);
  const n = tileFbm(x / 1600 + 0.5, z / 1600 + 0.5, 6, 5, 3);
  let h = (n - 0.42) * 26 * smooth(18, 90, r);
  h += smooth(150, 420, r) * (40 + 70 * tileFbm(x / 2400 + 0.5, z / 2400 + 0.5, 5, 4, 9));
  h = Math.max(h, 0.15 * smooth(30, 60, r));
  // Flat round the plaza.
  h *= smooth(16, 34, Math.max(Math.abs(x), Math.abs(z)));
  h += 0.08;
  // Flat (and a touch lower, so the mud sits on top) under the mud patch.
  const dm = Math.max(Math.abs(x - MUD.x), Math.abs(z - MUD.z));
  h += (MUD.y - 0.05 - h) * smooth(MUD.half + 3, MUD.half - 0.5, dm);
  // The lake's basin, a beach round it.
  const dl = Math.hypot(x - LAKE.x, (z - LAKE.z) * 0.8);
  const basin = 1 - smooth(LAKE.r - 14, LAKE.r + 6, dl);
  h = h * (1 - basin) + -4.4 * basin * smooth(0, LAKE.r - 6, LAKE.r + 2 - dl + 6);
  // The highway's shelf.
  const dh = Math.abs(r - HIGHWAY_R);
  if (dh < 14) {
    const ring = smooth(14, 6, dh);
    h = h * (1 - ring) + (Math.max(h, 2) * 0.6 + 4) * ring;
  }
  return h;
}

/** Sun direction for an hour (0..24): sets toward +z (over the lake), noon high to the +x side. */
export function sunFor(hour: number, out = new THREE.Vector3()): THREE.Vector3 {
  const t = ((hour - 12) / 12) * Math.PI;
  // Peaks at 46°: a high summer sun hides every shadow under its caster, so the demo keeps it lower (games often do).
  const el = THREE.MathUtils.degToRad(42 * Math.cos(t) + 4);
  return out.set(Math.cos(t) * Math.cos(el), Math.sin(el), Math.sin(t) * Math.cos(el)).normalize();
}

// ---------------------------------------------------------------- the world

export interface World {
  scene: THREE.Scene;
  sun: THREE.DirectionalLight;
  hemi: THREE.HemisphereLight;
  sky: Sky;
  flatSky: THREE.Mesh;
  stars: THREE.Points;
  sunDir: THREE.Vector3;
  /** 0 day … 1 full night. */
  night: number;
  water: Water;
  cheapWater: THREE.Mesh;
  /** Materials that cascaded shadows can take over (no custom vertex work of their own). */
  csmMaterials: THREE.Material[];
  /** Plain-vs-PBR swaps: [mesh, pbr, legacy]. */
  dual: [THREE.Mesh, THREE.Material, THREE.Material][];
  plazaUniforms: { uPom: { value: number }; uWet: { value: number } };
  plazaMat: THREE.MeshStandardMaterial;
  normalMapped: [THREE.MeshStandardMaterial, THREE.Texture][];
  textures: THREE.Texture[];
  showcase: { knot: THREE.Mesh; knotMat: THREE.MeshPhysicalMaterial; glass: THREE.MeshPhysicalMaterial; cushion: THREE.MeshPhysicalMaterial; bubble: THREE.MeshPhysicalMaterial; bubbleMesh: THREE.Mesh };
  lamps: THREE.PointLight[];
  lampHeads: THREE.MeshStandardMaterial;
  lodLights: THREE.Points;
  particles: THREE.Points;
  particleUniforms: { uTime: { value: number }; uNight: { value: number }; uScale: { value: number } };
  flare: Lensflare;
  flareAnchor: THREE.Object3D;
  /** Reflective things for SSR. */
  ssrSelects: THREE.Mesh[];
  update(dt: number, time: number, camera: THREE.Camera, hour: number, opts: { flowClouds: boolean }): void;
  /** Re-capture the sky for image-based lighting. */
  captureEnv(renderer: THREE.WebGLRenderer): void;
}

export function buildWorld(): World {
  const scene = new THREE.Scene();
  const csmMaterials: THREE.Material[] = [];
  const dual: World['dual'] = [];
  const normalMapped: World['normalMapped'] = [];
  const textures: THREE.Texture[] = [];
  const ssrSelects: THREE.Mesh[] = [];

  // ---- sky, sun, moon, stars
  const sky = new Sky();
  sky.scale.setScalar(4500);
  sky.layers.set(NO_DEPTH);
  const su = sky.material.uniforms;
  su.turbidity.value = 4;
  su.rayleigh.value = 1.6;
  su.mieCoefficient.value = 0.006;
  su.mieDirectionalG.value = 0.82;
  su.cloudCoverage.value = 0.38;
  su.cloudDensity.value = 0.45;
  scene.add(sky);

  const flatSky = new THREE.Mesh(
    new THREE.SphereGeometry(4400, 32, 16),
    new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      uniforms: { uTop: { value: new THREE.Color() }, uHorizon: { value: new THREE.Color() } },
      vertexShader: 'varying vec3 vP; void main(){ vP = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); gl_Position.z = gl_Position.w; }',
      fragmentShader: 'uniform vec3 uTop; uniform vec3 uHorizon; varying vec3 vP; void main(){ float t = clamp(normalize(vP).y, 0.0, 1.0); gl_FragColor = vec4(mix(uHorizon, uTop, pow(t, 0.6)), 1.0); }',
    }),
  );
  flatSky.layers.set(NO_DEPTH);
  flatSky.visible = false;
  scene.add(flatSky);

  const starGeo = new THREE.BufferGeometry();
  const sp: number[] = [];
  for (let i = 0; i < 1800; i++) {
    const u = Math.random() * Math.PI * 2, v = Math.acos(Math.random() * 0.95);
    sp.push(Math.sin(v) * Math.cos(u) * 4000, Math.cos(v) * 4000, Math.sin(v) * Math.sin(u) * 4000);
  }
  starGeo.setAttribute('position', new THREE.Float32BufferAttribute(sp, 3));
  const stars = new THREE.Points(starGeo, new THREE.PointsMaterial({ color: 0xffffff, size: 1.6, sizeAttenuation: false, transparent: true, depthWrite: false, fog: false }));
  stars.layers.set(NO_DEPTH);
  scene.add(stars);

  const sun = new THREE.DirectionalLight(0xffffff, 3);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  const sc = sun.shadow.camera;
  sc.left = -45; sc.right = 45; sc.top = 45; sc.bottom = -45; sc.near = 1; sc.far = 400;
  sun.shadow.bias = -0.0004;
  sun.shadow.normalBias = 0.03;
  sun.shadow.radius = 3;
  sun.shadow.blurSamples = 12;
  scene.add(sun, sun.target);
  const hemi = new THREE.HemisphereLight(0xbdd6ff, 0x4a4030, 0.6);
  scene.add(hemi);

  // ---- terrain
  const detail = makeDetail();
  textures.push(detail.map, detail.normal);
  const tGeo = new THREE.PlaneGeometry(1400, 1400, 280, 280);
  tGeo.rotateX(-Math.PI / 2);
  const tp = tGeo.attributes.position as THREE.BufferAttribute;
  const cols: number[] = [];
  const grass = new THREE.Color(0x4f6b2c), dry = new THREE.Color(0x8a8450), sand = new THREE.Color(0xa89a74), rock = new THREE.Color(0x6e6a64), mud = new THREE.Color(0x3d3a2c);
  const c = new THREE.Color();
  for (let i = 0; i < tp.count; i++) {
    const x = tp.getX(i), z = tp.getZ(i);
    const h = heightAt(x, z);
    tp.setY(i, h);
    const slope = Math.abs(heightAt(x + 2, z) - h) + Math.abs(heightAt(x, z + 2) - h);
    const n = tileFbm(x / 300 + 0.5, z / 300 + 0.5, 4, 3, 30);
    c.copy(grass).lerp(dry, Math.max(0, n - 0.4) * 1.6);
    if (h < -0.25) c.lerp(sand, smooth(-0.25, -0.75, h));
    if (h < -1.2) c.lerp(mud, smooth(-1.2, -2.4, h));
    c.lerp(rock, smooth(1.2, 2.6, slope));
    c.lerp(rock, smooth(60, 95, h));
    cols.push(c.r, c.g, c.b);
  }
  tGeo.setAttribute('color', new THREE.Float32BufferAttribute(cols, 3));
  tGeo.computeVertexNormals();
  // Detail UVs: the plane's uv × 280 (a tile every 5 m).
  const uv = tGeo.attributes.uv as THREE.BufferAttribute;
  for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * 280, uv.getY(i) * 280);
  const terrainMat = new THREE.MeshStandardMaterial({ vertexColors: true, map: detail.map, normalMap: detail.normal, normalScale: new THREE.Vector2(0.8, 0.8), roughness: 0.92 });
  normalMapped.push([terrainMat, detail.normal]);
  const terrain = new THREE.Mesh(tGeo, terrainMat);
  terrain.receiveShadow = true;
  terrain.name = 'terrain';
  scene.add(terrain);
  csmMaterials.push(terrainMat);
  dual.push([terrain, terrainMat, new THREE.MeshLambertMaterial({ vertexColors: true, map: detail.map })]);

  // ---- water
  const wn = makeWaterNormals();
  textures.push(wn);
  const water = new Water(new THREE.PlaneGeometry(420, 360), {
    textureWidth: 512, textureHeight: 512, waterNormals: wn, sunDirection: new THREE.Vector3(), sunColor: 0xffffff,
    waterColor: 0x0c2b33, distortionScale: 2.2, fog: false,
  });
  water.rotation.x = -Math.PI / 2;
  water.position.set(LAKE.x, WATER_Y, LAKE.z + 40);
  water.layers.set(NO_DEPTH);
  scene.add(water);
  const cheapWater = new THREE.Mesh(
    new THREE.PlaneGeometry(420, 360),
    new THREE.MeshStandardMaterial({ color: 0x0c2b33, roughness: 0.04, metalness: 0.0, normalMap: wn, normalScale: new THREE.Vector2(0.35, 0.35) }),
  );
  cheapWater.rotation.x = -Math.PI / 2;
  cheapWater.position.copy(water.position);
  cheapWater.layers.set(NO_DEPTH);
  (cheapWater.material as THREE.MeshStandardMaterial).normalMap!.repeat.set(30, 30);
  cheapWater.visible = false;
  scene.add(cheapWater);

  // ---- the plaza: one flat quad, the cobbles' depth by parallax, wet in the rain
  const cob = makeCobble();
  textures.push(cob.albedo, cob.normal, cob.hpr);
  const plazaUniforms = { uPom: { value: 1 }, uWet: { value: 0.35 }, uHpr: { value: cob.hpr as THREE.Texture } };
  const plazaMat = new THREE.MeshStandardMaterial({ map: cob.albedo, normalMap: cob.normal, roughness: 0.78 });
  normalMapped.push([plazaMat, cob.normal]);
  plazaMat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, plazaUniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vPomW;')
      .replace('#include <worldpos_vertex>', '#include <worldpos_vertex>\nvPomW = (modelMatrix * vec4(transformed, 1.0)).xyz;');
    const [head, body] = shader.fragmentShader.split('void main() {');
    let b = body.replaceAll('vMapUv', 'pomUv').replaceAll('vNormalMapUv', 'pomUv');
    b = b.replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
      roughnessFactor = mix(roughnessFactor, 0.2, wet * 0.75);
      roughnessFactor = mix(roughnessFactor, 0.03, puddle);`);
    b = b.replace('#include <map_fragment>', `#include <map_fragment>
      diffuseColor.rgb *= mix(1.0, 0.55, wet);
      diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * 0.45 + vec3(0.004, 0.006, 0.008), puddle);`);
    b = b.replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
      normal = normalize(mix(normal, nonPerturbedNormal, puddle));`);
    shader.fragmentShader = `${head}
      uniform float uPom;
      uniform float uWet;
      uniform sampler2D uHpr;
      varying vec3 vPomW;
      float pHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
      float pNoise(vec2 p) {
        vec2 i = floor(p), f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        return mix(mix(pHash(i), pHash(i + vec2(1, 0)), f.x), mix(pHash(i + vec2(0, 1)), pHash(i + vec2(1, 1)), f.x), f.y);
      }
      void main() {
        vec2 pomUv = vMapUv;
        vec2 gx = dFdx(vMapUv), gy = dFdy(vMapUv);
        if (uPom > 0.5) {
          // Parallax occlusion: step down through the height field along the view ray (tangent space: u = +x, v = -z, up = +y).
          vec3 V = normalize(cameraPosition - vPomW);
          vec3 vt = vec3(V.x, -V.z, V.y);
          float n = mix(32.0, 8.0, clamp(vt.z, 0.0, 1.0));
          float layer = 1.0 / n;
          vec2 d = vt.xy / max(vt.z, 0.08) * 0.022 * layer;
          vec2 uv = vMapUv;
          float cur = 0.0;
          float depth = 1.0 - textureGrad(uHpr, uv, gx, gy).r;
          for (int i = 0; i < 32; i++) {
            if (cur >= depth) break;
            uv -= d;
            depth = 1.0 - textureGrad(uHpr, uv, gx, gy).r;
            cur += layer;
          }
          vec2 prev = uv + d;
          float after = depth - cur;
          float before = (1.0 - textureGrad(uHpr, prev, gx, gy).r) - cur + layer;
          pomUv = mix(uv, prev, after / (after - before + 1e-5));
        }
        vec4 hpr = textureGrad(uHpr, pomUv, gx, gy);
        float wet = clamp(uWet * 1.3, 0.0, 1.0);
        // Where water pools: low-frequency noise over the plaza (world space, so it never repeats) plus the mortar's low spots.
        float pm = pNoise(vPomW.xz * 0.33) * 0.6 + pNoise(vPomW.xz * 1.3 + 17.0) * 0.4;
        float puddle = smoothstep(0.0, 0.1, uWet * 1.15 - (1.0 - pm) * 0.95 - hpr.r * 0.18);
        ${b}`;
  };
  plazaMat.customProgramCacheKey = () => 'plaza-pom';
  const pGeo = new THREE.PlaneGeometry(PLAZA_HALF * 2, PLAZA_HALF * 2);
  pGeo.rotateX(-Math.PI / 2);
  const puv = pGeo.attributes.uv as THREE.BufferAttribute;
  for (let i = 0; i < puv.count; i++) puv.setXY(i, puv.getX(i) * 12, puv.getY(i) * 12);
  const plaza = new THREE.Mesh(pGeo, plazaMat);
  plaza.position.y = PLAZA_TOP;
  plaza.receiveShadow = true;
  plaza.name = 'plaza';
  scene.add(plaza);
  csmMaterials.push(plazaMat);
  ssrSelects.push(plaza);
  // How much screen-space reflection each plaza pixel gets: mirror-like in the puddles (same noise as the shader above),
  // a faint sheen on wet stone, nothing when dry. Read by the SSR pass in place of its all-or-nothing mask.
  plaza.userData.ssrMask = new THREE.ShaderMaterial({
    uniforms: { uWet: plazaUniforms.uWet },
    vertexShader: 'varying vec3 vW; void main() { vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz; gl_Position = projectionMatrix * viewMatrix * w; }',
    fragmentShader: `uniform float uWet; varying vec3 vW;
      float pHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
      float pNoise(vec2 p) {
        vec2 i = floor(p), f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        return mix(mix(pHash(i), pHash(i + vec2(1, 0)), f.x), mix(pHash(i + vec2(0, 1)), pHash(i + vec2(1, 1)), f.x), f.y);
      }
      void main() {
        float pm = pNoise(vW.xz * 0.33) * 0.6 + pNoise(vW.xz * 1.3 + 17.0) * 0.4;
        float puddle = smoothstep(0.0, 0.1, uWet * 1.15 - (1.0 - pm) * 0.95 - 0.09);
        float m = mix(0.06 * clamp(uWet * 1.3, 0.0, 1.0), 0.75, puddle);
        gl_FragColor = vec4(vec3(max(m, 0.004)), 1.0);
      }`,
  });

  const stone = new THREE.MeshStandardMaterial({ color: 0xaaa293, roughness: 0.7 });
  const stoneLegacy = new THREE.MeshPhongMaterial({ color: 0xaaa293, shininess: 8 });
  csmMaterials.push(stone);
  const addStone = (geo: THREE.BufferGeometry, x: number, y: number, z: number) => {
    const m = new THREE.Mesh(geo, stone);
    m.position.set(x, y, z);
    m.castShadow = m.receiveShadow = true;
    scene.add(m);
    dual.push([m, stone, stoneLegacy]);
    return m;
  };
  // The plaza's kerb (its top just under the cobbles).
  addStone(new THREE.BoxGeometry(PLAZA_HALF * 2 + 0.6, 0.6, PLAZA_HALF * 2 + 0.6), 0, PLAZA_TOP - 0.31, 0);

  // ---- the colonnade on the lake side: pillars to throw shadows and break the sun into rays
  const pillar = new THREE.CylinderGeometry(0.32, 0.38, 4.2, 14);
  const base = new THREE.BoxGeometry(0.95, 0.35, 0.95);
  for (let i = 0; i < 8; i++) {
    const x = -10.5 + i * 3;
    addStone(base, x, PLAZA_TOP + 0.175, 10.5);
    addStone(pillar, x, PLAZA_TOP + 0.35 + 2.1, 10.5);
    addStone(base, x, PLAZA_TOP + 4.55 + 0.175, 10.5);
  }
  addStone(new THREE.BoxGeometry(22.2, 0.7, 1.2), 0, PLAZA_TOP + 5.08, 10.5);
  // Benches (things for AO to darken under).
  for (const [x, z] of [[-6, -6], [6, -6], [-6, 5.5], [6, 5.5]]) {
    addStone(new THREE.BoxGeometry(2.2, 0.12, 0.6), x, PLAZA_TOP + 0.48, z);
    addStone(new THREE.BoxGeometry(0.3, 0.42, 0.5), x - 0.85, PLAZA_TOP + 0.21, z);
    addStone(new THREE.BoxGeometry(0.3, 0.42, 0.5), x + 0.85, PLAZA_TOP + 0.21, z);
  }

  // ---- material samples: a PBR chart, car paint, glass, velvet, a bubble, neon
  const plinth = addStone(new THREE.BoxGeometry(5.4, 0.5, 1.8), -7, PLAZA_TOP + 0.25, -1);
  plinth.name = 'plinth';
  const sphere = new THREE.SphereGeometry(0.34, 40, 24);
  for (let i = 0; i < 6; i++) {
    for (let row = 0; row < 2; row++) {
      const rough = 0.05 + i * 0.18;
      const m = row === 0
        ? new THREE.MeshStandardMaterial({ color: 0xffc46b, metalness: 1, roughness: rough })
        : new THREE.MeshStandardMaterial({ color: 0xb02a22, metalness: 0, roughness: rough });
      const legacy = new THREE.MeshPhongMaterial({ color: m.color, shininess: Math.max(2, 120 * (1 - rough) ** 2), specular: row === 0 ? 0xffc46b : 0x333333 });
      const s = new THREE.Mesh(sphere, m);
      s.position.set(-9.2 + i * 0.88, PLAZA_TOP + 0.84, -1.45 + row * 0.9);
      s.castShadow = s.receiveShadow = true;
      scene.add(s);
      csmMaterials.push(m);
      dual.push([s, m, legacy]);
    }
  }
  const pedestal = (x: number, z: number, h: number) => addStone(new THREE.CylinderGeometry(0.7, 0.8, h, 24), x, PLAZA_TOP + h / 2, z);
  pedestal(0, 2, 0.8);
  const knotMat = new THREE.MeshPhysicalMaterial({ color: 0x9a0c0c, metalness: 0.55, roughness: 0.45, clearcoat: 1, clearcoatRoughness: 0.04 });
  const knot = new THREE.Mesh(new THREE.TorusKnotGeometry(0.62, 0.2, 220, 28), knotMat);
  knot.position.set(0, PLAZA_TOP + 2.0, 2);
  knot.castShadow = knot.receiveShadow = true;
  scene.add(knot);
  csmMaterials.push(knotMat);
  dual.push([knot, knotMat, new THREE.MeshPhongMaterial({ color: 0x9a0c0c, shininess: 60 })]);
  ssrSelects.push(knot);
  knot.userData.ssrMask = new THREE.MeshBasicMaterial({ color: new THREE.Color(0.35, 0.35, 0.35) });

  pedestal(4, -1.5, 0.6);
  const glass = new THREE.MeshPhysicalMaterial({ color: 0xffffff, metalness: 0, roughness: 0.02, transmission: 1, thickness: 1.2, ior: 1.5, attenuationColor: new THREE.Color(0xbfe8ff), attenuationDistance: 3 });
  const glassMesh = new THREE.Mesh(new THREE.SphereGeometry(0.85, 64, 32), glass);
  glassMesh.position.set(4, PLAZA_TOP + 0.6 + 0.85, -1.5);
  glassMesh.castShadow = true;
  scene.add(glassMesh);

  const cushion = new THREE.MeshPhysicalMaterial({ color: 0x2a1650, roughness: 0.85, sheen: 1, sheenRoughness: 0.35, sheenColor: new THREE.Color(0xd9a6ff) });
  const cushionMesh = new THREE.Mesh(new THREE.SphereGeometry(0.5, 40, 20), cushion);
  cushionMesh.scale.set(1.5, 0.45, 0.9);
  cushionMesh.position.set(-6, PLAZA_TOP + 0.75, -6);
  cushionMesh.castShadow = cushionMesh.receiveShadow = true;
  scene.add(cushionMesh);
  csmMaterials.push(cushion);

  const bubble = new THREE.MeshPhysicalMaterial({ color: 0xffffff, metalness: 0, roughness: 0, transmission: 1, thickness: 0.01, ior: 1.33, iridescence: 1, iridescenceIOR: 1.3, iridescenceThicknessRange: [180, 620] });
  const bubbleMesh = new THREE.Mesh(new THREE.SphereGeometry(0.55, 48, 24), bubble);
  bubbleMesh.position.set(5.5, PLAZA_TOP + 2.6, 4);
  scene.add(bubbleMesh);

  const neon = new THREE.Mesh(new THREE.TorusGeometry(1.1, 0.06, 12, 80), new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0xff2bd6, emissiveIntensity: 24 }));
  neon.position.set(-5, PLAZA_TOP + 1.9, 6.2);
  scene.add(neon);

  // ---- lamps round the plaza (real lights) and their heads
  const lampHeads = new THREE.MeshStandardMaterial({ color: 0x222222, emissive: 0xffc27a, emissiveIntensity: 0 });
  const poleMat = new THREE.MeshStandardMaterial({ color: 0x1c1d20, metalness: 0.8, roughness: 0.4 });
  csmMaterials.push(poleMat);
  const lamps: THREE.PointLight[] = [];
  const lampSpots = [[-11, -11], [11, -11], [-11, 0], [11, 0], [-11.5, 8.5], [11.5, 8.5]];
  for (const [x, z] of lampSpots) {
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.09, 4, 8), poleMat);
    pole.position.set(x, PLAZA_TOP + 2, z);
    pole.castShadow = true;
    scene.add(pole);
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.22, 16, 10), lampHeads);
    head.position.set(x, PLAZA_TOP + 4.1, z);
    scene.add(head);
    const l = new THREE.PointLight(0xffb469, 0, 22, 2);
    l.position.set(x, PLAZA_TOP + 3.85, z);
    l.shadow.mapSize.set(512, 512);
    l.shadow.bias = -0.002;
    scene.add(l);
    lamps.push(l);
  }

  // ---- the ring highway, far off, and its lamps as sprites ("LOD lights")
  const roadPts: number[] = [];
  const roadIdx: number[] = [];
  const SEG = 360;
  for (let i = 0; i <= SEG; i++) {
    const a = (i / SEG) * Math.PI * 2;
    for (const off of [-4, 4]) {
      const x = Math.cos(a) * (HIGHWAY_R + off), z = Math.sin(a) * (HIGHWAY_R + off);
      roadPts.push(x, heightAt(Math.cos(a) * HIGHWAY_R, Math.sin(a) * HIGHWAY_R) + 0.25, z);
    }
    if (i < SEG) roadIdx.push(i * 2, i * 2 + 2, i * 2 + 1, i * 2 + 1, i * 2 + 2, i * 2 + 3);
  }
  const roadGeo = new THREE.BufferGeometry();
  roadGeo.setAttribute('position', new THREE.Float32BufferAttribute(roadPts, 3));
  roadGeo.setIndex(roadIdx);
  roadGeo.computeVertexNormals();
  const roadMat = new THREE.MeshStandardMaterial({ color: 0x2a2a2c, roughness: 0.85, side: THREE.DoubleSide });
  const road = new THREE.Mesh(roadGeo, roadMat);
  road.receiveShadow = true;
  scene.add(road);
  csmMaterials.push(roadMat);
  const glowTex = makeGlow(64);
  textures.push(glowTex);
  const llp: number[] = [];
  for (let i = 0; i < 400; i++) {
    const a = (i / 400) * Math.PI * 2;
    for (const off of [-5.5, 5.5]) {
      if ((i + (off > 0 ? 1 : 0)) % 2) continue;
      llp.push(Math.cos(a) * (HIGHWAY_R + off), heightAt(Math.cos(a) * HIGHWAY_R, Math.sin(a) * HIGHWAY_R) + 6.5, Math.sin(a) * (HIGHWAY_R + off));
    }
  }
  const llGeo = new THREE.BufferGeometry();
  llGeo.setAttribute('position', new THREE.Float32BufferAttribute(llp, 3));
  const lodLights = new THREE.Points(llGeo, new THREE.PointsMaterial({ map: glowTex, color: new THREE.Color(1.0, 0.7, 0.4).multiplyScalar(6), size: 4.5, sizeAttenuation: true, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending }));
  lodLights.layers.set(NO_DEPTH);
  scene.add(lodLights);

  // ---- particles: pollen by day, fireflies by night, all moved in the shader
  const N = 2400;
  const pp = new Float32Array(N * 3), seed = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    const a = Math.random() * Math.PI * 2, r = 6 + Math.random() * 40;
    const x = Math.cos(a) * r, z = Math.sin(a) * r * 0.9 - 6;
    pp[i * 3] = x; pp[i * 3 + 1] = Math.max(heightAt(x, z), 0.2) + 0.3 + Math.random() * 3.5; pp[i * 3 + 2] = z;
    seed[i] = Math.random();
  }
  const pGeom = new THREE.BufferGeometry();
  pGeom.setAttribute('position', new THREE.BufferAttribute(pp, 3));
  pGeom.setAttribute('aSeed', new THREE.BufferAttribute(seed, 1));
  const particleUniforms = { uTime: { value: 0 }, uNight: { value: 0 }, uScale: { value: 400 }, uTex: { value: glowTex } };
  const particles = new THREE.Points(pGeom, new THREE.ShaderMaterial({
    uniforms: particleUniforms,
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    vertexShader: `
      uniform float uTime; uniform float uNight; uniform float uScale;
      attribute float aSeed;
      varying float vA;
      void main() {
        float t = uTime * mix(0.25, 0.6, uNight);
        vec3 p = position + vec3(sin(t + aSeed * 40.0) * 1.6, sin(t * 1.3 + aSeed * 17.0) * 0.7, cos(t * 0.8 + aSeed * 29.0) * 1.6);
        vec4 mv = modelViewMatrix * vec4(p, 1.0);
        gl_Position = projectionMatrix * mv;
        float blink = 0.5 + 0.5 * sin(uTime * 2.6 + aSeed * 60.0);
        vA = mix(0.22, smoothstep(0.35, 1.0, blink), uNight) * step(fract(aSeed * 7.31), mix(0.6, 0.35, uNight));
        gl_PointSize = mix(0.05, 0.16, uNight) * uScale / -mv.z;
      }`,
    fragmentShader: `
      uniform float uNight; uniform sampler2D uTex;
      varying float vA;
      void main() {
        float a = texture2D(uTex, gl_PointCoord).a * vA;
        vec3 col = mix(vec3(1.0, 0.95, 0.85) * 1.2, vec3(0.75, 1.0, 0.3) * 7.0, uNight);
        gl_FragColor = vec4(col * a, a);
      }`,
  }));
  particles.layers.set(NO_DEPTH);
  particles.frustumCulled = false;
  scene.add(particles);

  // ---- lens flare on the sun
  const flare = new Lensflare();
  const ring = makeRing();
  textures.push(ring);
  flare.addElement(new LensflareElement(makeGlow(256, 0.08), 520, 0, new THREE.Color(1, 0.9, 0.75)));
  flare.addElement(new LensflareElement(ring, 70, 0.55, new THREE.Color(0.6, 0.8, 1)));
  flare.addElement(new LensflareElement(glowTex, 50, 0.7, new THREE.Color(0.8, 0.6, 1)));
  flare.addElement(new LensflareElement(ring, 130, 0.9, new THREE.Color(1, 0.8, 0.5)));
  flare.addElement(new LensflareElement(glowTex, 80, 1.0, new THREE.Color(0.5, 1, 0.7)));
  const flareAnchor = new THREE.Object3D();
  flareAnchor.add(flare);
  flare.layers.set(NO_DEPTH);
  scene.add(flareAnchor);

  // ---- env capture: the sky (and its clouds) rendered into a cube map and prefiltered
  const envScene = new THREE.Scene();
  const envSky = new Sky();
  envSky.material = sky.material;
  envSky.scale.setScalar(4500);
  envScene.add(envSky);
  let pmrem: THREE.PMREMGenerator | null = null;
  let envRT: THREE.WebGLRenderTarget | null = null;

  const sunDir = new THREE.Vector3();
  const tmp = new THREE.Vector3();
  const dayLight = new THREE.Color(), sunCol = new THREE.Color();

  const w: World = {
    scene, sun, hemi, sky, flatSky, stars, sunDir, night: 0, water, cheapWater, csmMaterials, dual, plazaUniforms, plazaMat,
    normalMapped, textures,
    showcase: { knot, knotMat, glass, cushion, bubble, bubbleMesh },
    lamps, lampHeads, lodLights, particles, particleUniforms, flare, flareAnchor, ssrSelects,
    captureEnv(renderer) {
      pmrem ??= new THREE.PMREMGenerator(renderer);
      envRT?.dispose();
      // Capture the sky WITHOUT the sun disc and with a weaker sun halo: the sun's own light comes from the
      // shadow-casting directional light. Left in, its energy lands in the (unshadowed) sky fill and washes shadows out.
      const disc = su.showSunDisc.value, mie = su.mieCoefficient.value;
      su.showSunDisc.value = 0;
      su.mieCoefficient.value = mie * 0.25;
      envRT = pmrem.fromScene(envScene, 0, 0.1, 5000);
      su.showSunDisc.value = disc;
      su.mieCoefficient.value = mie;
      scene.environment = envRT.texture;
    },
    update(dt, time, camera, hour) {
      sunFor(hour, sunDir);
      const el = sunDir.y;
      // Night: the sun under the horizon; the moon (a dim blue key light from the other side) takes over.
      w.night = smooth(0.02, -0.14, el);
      su.sunPosition.value.copy(sunDir).multiplyScalar(1000);
      su.time.value = time;
      su.showSunDisc.value = el > -0.03 ? 1 : 0;
      const moonDir = tmp.set(-sunDir.x, Math.max(0.35, -sunDir.y), -sunDir.z).normalize();
      const keyDir = w.night > 0.5 ? moonDir : sunDir;
      // Sun colour: white high, orange low, red at the horizon.
      sunCol.setRGB(1, 0.55 + 0.45 * smooth(0.0, 0.5, el), 0.25 + 0.75 * smooth(0.02, 0.6, el));
      const sunI = 3.0 * smooth(-0.04, 0.12, el);
      scene.environmentIntensity = 0.85;
      if (w.night > 0.5) {
        sun.color.setRGB(0.55, 0.65, 1.0);
        sun.intensity = 0.22 * smooth(0.5, 1, w.night);
      } else {
        sun.color.copy(sunCol);
        sun.intensity = sunI;
      }
      const ctr = (camera as THREE.PerspectiveCamera).position;
      // The shadow camera follows the view's focus (snapped to shadow-map texels so shadows don't crawl).
      const focus = tmp.set(ctr.x * 0.3, 0, ctr.z * 0.3 + 2);
      const texel = 90 / 2048;
      focus.x = Math.round(focus.x / texel) * texel;
      focus.z = Math.round(focus.z / texel) * texel;
      sun.target.position.copy(focus);
      sun.position.copy(focus).addScaledVector(keyDir, 200);
      // Fill light when IBL is off: sky blue over warm ground, dark at night.
      dayLight.setRGB(0.7, 0.8, 1.0).multiplyScalar(1 - 0.92 * w.night);
      hemi.color.copy(dayLight);
      hemi.groundColor.setRGB(0.3, 0.26, 0.2).multiplyScalar(1 - 0.92 * w.night);
      // Flat sky colours.
      const fu = (flatSky.material as THREE.ShaderMaterial).uniforms;
      fu.uTop.value.setRGB(0.12, 0.3, 0.75).multiplyScalar(0.03 + 0.97 * (1 - w.night));
      fu.uHorizon.value.setRGB(0.75, 0.62, 0.5).lerp(new THREE.Color(0.7, 0.8, 0.95), smooth(0.05, 0.4, el)).multiplyScalar(0.03 + 0.97 * (1 - w.night));
      (stars.material as THREE.PointsMaterial).opacity = smooth(0.3, 0.9, w.night);
      stars.visible = w.night > 0.3;
      stars.position.copy(ctr);
      // Water follows the sun.
      const wu = water.material.uniforms;
      wu.sunDirection.value.copy(sunDir);
      wu.sunColor.value.copy(sunCol).multiplyScalar(w.night > 0.5 ? 0.15 : 1);
      wu.time.value = time * 0.6;
      const wn2 = (cheapWater.material as THREE.MeshStandardMaterial).normalMap!;
      wn2.offset.set(time * 0.01, time * 0.006);
      // Lamps on at dusk.
      const lampOn = smooth(0.02, 0.4, w.night + smooth(0.12, -0.02, el) * 0.5);
      for (const l of lamps) l.intensity = 28 * lampOn;
      lampHeads.emissiveIntensity = 40 * lampOn; // bright, as a real bulb is next to a lit wall (no-threshold bloom relies on it)
      (lodLights.material as THREE.PointsMaterial).opacity = lampOn;
      particleUniforms.uTime.value = time;
      particleUniforms.uNight.value = w.night;
      // The knot turns; the bubble bobs.
      knot.rotation.y += dt * 0.3;
      bubbleMesh.position.y = PLAZA_TOP + 2.6 + Math.sin(time * 0.8) * 0.25;
      // The flare's anchor: far along the sun's direction.
      flareAnchor.position.copy(ctr).addScaledVector(sunDir, 3000);
      flare.visible = el > -0.02 && w.night < 0.5;
    },
  };
  return w;
}
