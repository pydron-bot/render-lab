/**
 * Deformable mud, the way RDR2 does its trails: a "deformation map" texture
 * covering a patch of ground. Every frame, whatever touches the ground (a
 * rolling cart wheel, your finger or mouse) is drawn INTO that texture: red =
 * how deep it was pressed (max-blended, so tracks accumulate), green = the
 * ridge of mud pushed up beside it. The ground's shader reads the texture to
 * sink its vertices, rebuild per-pixel normals and pool rain water in the ruts.
 */
import * as THREE from 'three';
import { MUD } from './world';

const RES = 1024;            // texels across the patch (RDR2: 2048² R16 for its whole mud area)
const SIZE = MUD.half * 2;   // metres
const DEPTH = 0.09;          // deepest rut, m
const RIM = 0.025;           // pushed-up ridge, m
const WHEEL_R = 0.45;

export interface Mud {
  mesh: THREE.Mesh;
  wheel: THREE.Group;
  material: THREE.MeshStandardMaterial;
  setEnabled(on: boolean): void;
  update(dt: number, wet: number): void;
}

export function buildMud(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera, controls: { enabled: boolean }): Mud {
  // ---- the deformation map, and the pass that stamps into it
  const rt = new THREE.WebGLRenderTarget(RES, RES, { type: THREE.UnsignedByteType, depthBuffer: false });
  rt.texture.minFilter = rt.texture.magFilter = THREE.LinearFilter;
  rt.texture.generateMipmaps = false;
  const stampCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const stampMat = new THREE.ShaderMaterial({
    uniforms: { uA: { value: new THREE.Vector2() }, uB: { value: new THREE.Vector2() }, uW: { value: 0.12 }, uBox: { value: new THREE.Vector4() } },
    // A quad over the segment's bounding box, in the map's UV space (x = u, y = v).
    vertexShader: `uniform vec4 uBox; varying vec2 vUv;
      void main() { vUv = mix(uBox.xy, uBox.zw, position.xy + 0.5); gl_Position = vec4(vUv * 2.0 - 1.0, 0.0, 1.0); }`,
    fragmentShader: `uniform vec2 uA, uB; uniform float uW; varying vec2 vUv;
      void main() {
        // Distance (in metres) from this texel to the segment the tyre or foot swept this frame.
        vec2 p = vUv * ${SIZE.toFixed(1)}, a = uA * ${SIZE.toFixed(1)}, b = uB * ${SIZE.toFixed(1)};
        vec2 ab = b - a;
        float t = clamp(dot(p - a, ab) / max(dot(ab, ab), 1e-6), 0.0, 1.0);
        float d = length(p - a - ab * t);
        float press = smoothstep(uW, uW * 0.45, d);
        float rim = smoothstep(uW * 2.3, uW * 1.35, d) * (1.0 - smoothstep(uW * 1.25, uW * 0.95, d));
        gl_FragColor = vec4(press, rim * 0.9, 0.0, 1.0);
      }`,
    // MAX blending: a texel keeps the deepest press and highest ridge it has ever had.
    blending: THREE.CustomBlending,
    blendEquation: THREE.MaxEquation,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneFactor,
    depthTest: false,
    depthWrite: false,
  });
  const stampQuad = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), stampMat);
  stampQuad.frustumCulled = false;
  const stampScene = new THREE.Scene();
  stampScene.add(stampQuad);
  const queue: [THREE.Vector2, THREE.Vector2, number][] = [];
  const toUv = (x: number, z: number) => new THREE.Vector2((x - (MUD.x - MUD.half)) / SIZE, (z - (MUD.z - MUD.half)) / SIZE);

  function clear(): void {
    const prev = renderer.getRenderTarget();
    renderer.setRenderTarget(rt);
    renderer.setClearColor(0x000000, 0);
    renderer.clear(true, false, false);
    renderer.setRenderTarget(prev);
  }

  function flush(): void {
    if (!queue.length) return;
    const prev = renderer.getRenderTarget();
    const prevAuto = renderer.autoClear;
    renderer.autoClear = false;
    renderer.setRenderTarget(rt);
    for (const [a, b, w] of queue) {
      const pad = (w * 2.5) / SIZE;
      stampMat.uniforms.uA.value.copy(a);
      stampMat.uniforms.uB.value.copy(b);
      stampMat.uniforms.uW.value = w;
      stampMat.uniforms.uBox.value.set(Math.min(a.x, b.x) - pad, Math.min(a.y, b.y) - pad, Math.max(a.x, b.x) + pad, Math.max(a.y, b.y) + pad);
      renderer.render(stampScene, stampCam);
    }
    renderer.setRenderTarget(prev);
    renderer.autoClear = prevAuto;
    queue.length = 0;
  }

  // ---- the ground: a dense patch whose vertices and normals come from the map
  const geo = new THREE.PlaneGeometry(SIZE, SIZE, 256, 256);
  geo.rotateX(-Math.PI / 2);
  const uniforms = { uDeform: { value: rt.texture }, uWet: { value: 0.35 } };
  const material = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.9 });
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
        uniform sampler2D uDeform; varying vec2 vMudUv; varying vec3 vMudW;`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        vMudUv = vec2(position.x / ${SIZE.toFixed(1)} + 0.5, position.z / ${SIZE.toFixed(1)} + 0.5);
        vec4 dm = texture2D(uDeform, vMudUv);
        transformed.y += -dm.r * ${DEPTH} + dm.g * ${RIM} * (1.0 - dm.r);
        vMudW = (modelMatrix * vec4(transformed, 1.0)).xyz;`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
        uniform sampler2D uDeform; uniform float uWet; varying vec2 vMudUv; varying vec3 vMudW;
        float mHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
        float mNoise(vec2 p) {
          vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
          return mix(mix(mHash(i), mHash(i + vec2(1, 0)), f.x), mix(mHash(i + vec2(0, 1)), mHash(i + vec2(1, 1)), f.x), f.y);
        }
        float mudH(vec2 uv) { vec4 d = texture2D(uDeform, uv); return -d.r * ${DEPTH} + d.g * ${RIM} * (1.0 - d.r); }`)
      .replace('#include <clipping_planes_fragment>', `#include <clipping_planes_fragment>
        // A ragged edge so the patch blends into the grass instead of ending in a square.
        float edge = min(min(vMudUv.x, 1.0 - vMudUv.x), min(vMudUv.y, 1.0 - vMudUv.y)) * ${SIZE.toFixed(1)};
        if (edge < 0.15 + 0.9 * mNoise(vMudW.xz * 1.7)) discard;`)
      .replace('#include <color_fragment>', `#include <color_fragment>
        float press = texture2D(uDeform, vMudUv).r;
        float n = mNoise(vMudW.xz * 3.0) * 0.6 + mNoise(vMudW.xz * 11.0) * 0.4;
        vec3 mud = mix(vec3(0.13, 0.075, 0.036), vec3(0.21, 0.135, 0.07), n);
        // Wet mud darkens; deep ruts fill with water when it rains.
        float wetAll = clamp(uWet * 1.2, 0.0, 1.0);
        float pool = smoothstep(0.45, 0.85, press) * smoothstep(0.15, 0.6, uWet);
        mud *= 1.0 - 0.4 * wetAll - 0.3 * press;
        diffuseColor.rgb = mix(mud, vec3(0.02, 0.022, 0.024), pool * 0.8);`)
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
        roughnessFactor = mix(0.93 - 0.28 * wetAll, 0.06, pool);`)
      .replace('#include <normal_fragment_begin>', `#include <normal_fragment_begin>
        // Per-pixel normal from the deformation map's slope: the ruts' walls catch the light.
        {
          float tx = 1.5 / ${RES}.0, tm = tx * ${SIZE.toFixed(1)} * 2.0;
          float hx = mudH(vMudUv + vec2(tx, 0.0)) - mudH(vMudUv - vec2(tx, 0.0));
          float hz = mudH(vMudUv + vec2(0.0, tx)) - mudH(vMudUv - vec2(0.0, tx));
          float grain = (mNoise(vMudW.xz * 23.0) - 0.5) * 0.08 * (1.0 - pool);
          vec3 nw = normalize(vec3(-hx / tm + grain, 1.0, -hz / tm + grain));
          normal = normalize((viewMatrix * vec4(nw, 0.0)).xyz);
        }`);
  };
  material.customProgramCacheKey = () => 'mud';
  const mesh = new THREE.Mesh(geo, material);
  mesh.position.set(MUD.x, MUD.y, MUD.z);
  mesh.receiveShadow = true;
  scene.add(mesh);

  // ---- a cart wheel that rolls a figure-eight through the patch
  const wood = new THREE.MeshStandardMaterial({ color: 0x5a3b22, roughness: 0.8 });
  const iron = new THREE.MeshStandardMaterial({ color: 0x2a2a2c, metalness: 0.7, roughness: 0.5 });
  const wheel = new THREE.Group();
  const spin = new THREE.Group();
  wheel.add(spin);
  const rimMesh = new THREE.Mesh(new THREE.TorusGeometry(WHEEL_R - 0.03, 0.035, 8, 40), iron);
  spin.add(rimMesh);
  const felloe = new THREE.Mesh(new THREE.TorusGeometry(WHEEL_R - 0.08, 0.04, 6, 40), wood);
  spin.add(felloe);
  for (let i = 0; i < 6; i++) {
    const spoke = new THREE.Mesh(new THREE.CylinderGeometry(0.018, 0.022, WHEEL_R * 2 - 0.15, 6), wood);
    spoke.rotation.z = (i / 6) * Math.PI;
    spin.add(spoke);
  }
  const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.07, 0.16, 12), wood);
  hub.rotation.x = Math.PI / 2;
  spin.add(hub);
  wheel.traverse((o) => { if ((o as THREE.Mesh).isMesh) o.castShadow = true; });
  scene.add(wheel);

  let t = 0, rolled = 0;
  const prev = new THREE.Vector2(), cur = new THREE.Vector2();
  const pathAt = (tt: number, out: THREE.Vector2) => out.set(MUD.x + 4.3 * Math.sin(tt), MUD.z + 3.6 * Math.sin(2 * tt));
  pathAt(0, prev);

  // ---- drawing with the pointer: drag on the mud to leave tracks (the camera holds still meanwhile)
  const ray = new THREE.Raycaster();
  const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -MUD.y);
  const hit = new THREE.Vector3();
  let painting = false, enabled = true;
  const lastPaint = new THREE.Vector2();
  const el = renderer.domElement;
  const pick = (e: PointerEvent): THREE.Vector2 | null => {
    const r = el.getBoundingClientRect();
    ray.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1), camera);
    if (!ray.ray.intersectPlane(plane, hit)) return null;
    if (Math.abs(hit.x - MUD.x) > MUD.half - 0.4 || Math.abs(hit.z - MUD.z) > MUD.half - 0.4) return null;
    return toUv(hit.x, hit.z);
  };
  el.addEventListener('pointerdown', (e) => {
    if (!enabled || !mesh.visible) return;
    const p = pick(e);
    if (!p) return;
    painting = true;
    controls.enabled = false;
    el.setPointerCapture(e.pointerId);
    lastPaint.copy(p);
    queue.push([p.clone(), p.clone(), 0.14]);
  }, { capture: true });
  el.addEventListener('pointermove', (e) => {
    if (!painting) return;
    const p = pick(e);
    if (!p) return;
    queue.push([lastPaint.clone(), p.clone(), 0.14]);
    lastPaint.copy(p);
  });
  const stop = () => { if (painting) { painting = false; controls.enabled = true; } };
  el.addEventListener('pointerup', stop);
  el.addEventListener('pointercancel', stop);

  clear();
  return {
    mesh, wheel, material,
    setEnabled(on) {
      enabled = on;
      mesh.visible = wheel.visible = on;
      if (on) clear(); // flipping the toggle off and on smooths the mud again
    },
    update(dt, wet) {
      uniforms.uWet.value = wet;
      if (!enabled) return;
      // Roll at a walking pace (~1.4 m/s along the curve).
      const speed = 1.4 / Math.hypot(4.3 * Math.cos(t), 7.2 * Math.cos(2 * t));
      t += dt * speed;
      pathAt(t, cur);
      const step = cur.distanceTo(prev);
      if (step > 1e-4) {
        queue.push([toUv(prev.x, prev.y), toUv(cur.x, cur.y), 0.11]);
        rolled += step;
        // The wheel's plane is its local XY; turn local +X onto the direction of travel.
        wheel.rotation.y = Math.atan2(-(cur.y - prev.y), cur.x - prev.x);
      }
      // The wheel sits down into its own rut.
      wheel.position.set(cur.x, MUD.y + WHEEL_R - DEPTH * 0.85, cur.y);
      spin.rotation.z = -rolled / WHEEL_R;
      prev.copy(cur);
      flush();
    },
  };
}
