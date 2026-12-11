/**
 * Deformable mud, the way RDR2 does its trails: a "deformation map" texture
 * covering a patch of ground. Every frame, whatever touches the ground (a
 * rolling cart wheel, your finger or mouse) is drawn INTO that texture: red =
 * how deep it was pressed (max-blended, so tracks accumulate), green = the
 * ridge of mud pushed up beside it. The ground's shader reads the texture to
 * sink its vertices, rebuild per-pixel normals and pool rain water in the ruts.
 */
import * as THREE from 'three/webgpu';
import { Discard, Fn, If, cameraViewMatrix, clamp, float, length, max, min, mix, normalize, positionGeometry, positionWorld, smoothstep, texture, uniform, varying, vec2, vec3, vec4 } from 'three/tsl';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { fx, fxNoise } from './shaderfx';
import { MUD } from './world';

const RES = 1024;            // texels across the patch (RDR2: 2048² R16 for its whole mud area)
const SIZE = MUD.half * 2;   // metres
const DEPTH = 0.09;          // deepest rut, m
const RIM = 0.025;           // pushed-up ridge, m
const WHEEL_R = 0.45;

export interface Mud {
  mesh: THREE.Mesh;
  wheel: THREE.Group;
  material: THREE.MeshStandardNodeMaterial;
  /** The deformation map (r = pressed, g = pushed-up ridge). */
  deform: THREE.RenderTarget;
  setEnabled(on: boolean): void;
  update(dt: number, wet: number): void;
}

export function buildMud(renderer: THREE.WebGPURenderer, scene: THREE.Scene, camera: THREE.Camera, controls: { enabled: boolean }): Mud {
  // ---- the deformation map, and the pass that stamps into it
  const rt = new THREE.RenderTarget(RES, RES, { type: THREE.UnsignedByteType, depthBuffer: false });
  rt.texture.minFilter = rt.texture.magFilter = THREE.LinearFilter;
  rt.texture.generateMipmaps = false;
  const stampCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const uA = uniform(new THREE.Vector2()), uB = uniform(new THREE.Vector2()), uW = uniform(0.12), uBox = uniform(new THREE.Vector4());
  const stampMat = new THREE.NodeMaterial();
  // A quad over the segment's bounding box, in the map's UV space (x = u, y = v). A render target's texture is
  // addressed top-down, so v = 0 is drawn at the top (NDC y = +1): read back with the same u, v.
  const vUv = varying(mix(uBox.xy, uBox.zw, positionGeometry.xy.add(0.5)));
  stampMat.vertexNode = vec4(vUv.x.mul(2).sub(1), float(1).sub(vUv.y.mul(2)), 0, 1);
  stampMat.fragmentNode = Fn(() => {
    // Distance (in metres) from this texel to the segment the tyre or foot swept this frame.
    const p = vUv.mul(SIZE), a = uA.mul(SIZE), ab = uB.mul(SIZE).sub(a);
    const t = clamp(p.sub(a).dot(ab).div(max(ab.dot(ab), 1e-6)), 0, 1);
    const d = length(p.sub(a).sub(ab.mul(t)));
    const press = smoothstep(uW, uW.mul(0.45), d);
    const rim = smoothstep(uW.mul(2.3), uW.mul(1.35), d).mul(float(1).sub(smoothstep(uW.mul(1.25), uW.mul(0.95), d)));
    return vec4(press, rim.mul(0.9), 0, 1);
  })();
  // MAX blending: a texel keeps the deepest press and highest ridge it has ever had.
  Object.assign(stampMat, {
    blending: THREE.CustomBlending, blendEquation: THREE.MaxEquation, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor,
    // Flipping y (top-down addressing) reverses the quad's winding: without DoubleSide it is culled and never drawn.
    depthTest: false, depthWrite: false, side: THREE.DoubleSide,
  });
  const stampQuad = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), stampMat);
  stampQuad.frustumCulled = false;
  const stampScene = new THREE.Scene();
  stampScene.add(stampQuad);
  const queue: [THREE.Vector2, THREE.Vector2, number][] = [];
  const toUv = (x: number, z: number, out = new THREE.Vector2()) => out.set((x - (MUD.x - MUD.half)) / SIZE, (z - (MUD.z - MUD.half)) / SIZE);
  const wheelUvA = new THREE.Vector2(), wheelUvB = new THREE.Vector2();

  function clear(): void {
    const prev = renderer.getRenderTarget();
    const prevColor = renderer.getClearColor(new THREE.Color()), prevAlpha = renderer.getClearAlpha();
    renderer.setRenderTarget(rt);
    renderer.setClearColor(0x000000, 0);
    renderer.clear(true, false, false);
    renderer.setClearColor(prevColor, prevAlpha);
    cleared = true;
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
      uA.value.copy(a);
      uB.value.copy(b);
      uW.value = w;
      uBox.value.set(Math.min(a.x, b.x) - pad, Math.min(a.y, b.y) - pad, Math.max(a.x, b.x) + pad, Math.max(a.y, b.y) + pad);
      renderer.render(stampScene, stampCam);
    }
    renderer.setRenderTarget(prev);
    renderer.autoClear = prevAuto;
    queue.length = 0;
  }

  // ---- the ground: a dense patch whose vertices and normals come from the map (9.4 cm spacing; normals are per-pixel)
  const geo = new THREE.PlaneGeometry(SIZE, SIZE, 128, 128);
  geo.rotateX(-Math.PI / 2);
  const uWet = uniform(0.35);
  const material = new THREE.MeshStandardNodeMaterial({ color: 0xffffff, roughness: 0.9 });
  material.name = 'mud';
  const deform = rt.texture;
  const mudUv = vec2(positionGeometry.x.div(SIZE).add(0.5), positionGeometry.z.div(SIZE).add(0.5));
  const mudH = (at: THREE.Node<'vec2'>) => {
    const d = texture(deform, at).level(float(0));
    return d.r.mul(-DEPTH).add(d.g.mul(RIM).mul(float(1).sub(d.r)));
  };
  const press = texture(deform, mudUv).r;
  const wetAll = clamp(uWet.mul(1.2), 0, 1);
  // Deep ruts fill with water when it rains.
  const pool = smoothstep(0.45, 0.85, press).mul(smoothstep(0.15, 0.6, uWet)).toVar('mudPool');
  fx(material).add({
    id: 'mud',
    slots: {
      position: (p) => p.add(vec3(0, mudH(mudUv), 0)),
      color: () => Fn(() => {
        // A ragged edge so the patch blends into the grass instead of ending in a square; skip noise in the interior.
        const edge = min(min(mudUv.x, float(1).sub(mudUv.x)), min(mudUv.y, float(1).sub(mudUv.y))).mul(SIZE);
        If(edge.lessThan(1.06), () => {
          If(edge.lessThan(fxNoise(positionWorld.xz.mul(1.7)).mul(0.9).add(0.15)), () => { Discard(); });
        });
        const n = fxNoise(positionWorld.xz.mul(3)).mul(0.6).add(fxNoise(positionWorld.xz.mul(11)).mul(0.4));
        // Wet mud darkens, and darker still where pressed.
        const mud = mix(vec3(0.13, 0.075, 0.036), vec3(0.21, 0.135, 0.07), n).mul(float(1).sub(wetAll.mul(0.4)).sub(press.mul(0.3)));
        return vec4(mix(mud, vec3(0.02, 0.022, 0.024), pool.mul(0.8)), 1);
      })(),
      roughness: () => mix(float(0.93).sub(wetAll.mul(0.28)), 0.06, pool),
      // Per-pixel normal from the deformation map's slope: the ruts' walls catch the light.
      normal: () => {
        const tx = 1.5 / RES, tm = tx * SIZE * 2;
        const hx = mudH(mudUv.add(vec2(tx, 0))).sub(mudH(mudUv.sub(vec2(tx, 0))));
        const hz = mudH(mudUv.add(vec2(0, tx))).sub(mudH(mudUv.sub(vec2(0, tx))));
        const grain = fxNoise(positionWorld.xz.mul(23)).sub(0.5).mul(0.08).mul(float(1).sub(pool));
        const nw = normalize(vec3(hx.div(-tm).add(grain), 1, hz.div(-tm).add(grain)));
        return normalize(cameraViewMatrix.mul(vec4(nw, 0)).xyz);
      },
    },
  });
  const mesh = new THREE.Mesh(geo, material);
  mesh.position.set(MUD.x, MUD.y, MUD.z);
  mesh.receiveShadow = true;
  scene.add(mesh);

  // ---- a cart wheel that rolls a figure-eight through the patch
  const wood = new THREE.MeshStandardNodeMaterial({ color: 0x5a3b22, roughness: 0.8 });
  const iron = new THREE.MeshStandardNodeMaterial({ color: 0x2a2a2c, metalness: 0.7, roughness: 0.5 });
  const wheel = new THREE.Group();
  const spin = new THREE.Group();
  wheel.add(spin);
  const rimMesh = new THREE.Mesh(new THREE.TorusGeometry(WHEEL_R - 0.03, 0.035, 8, 40), iron);
  spin.add(rimMesh);
  // Merge the wooden parts (felloe, 6 spokes, hub) into one mesh so the wheel is 2 draw calls instead of 9.
  const woodParts: THREE.BufferGeometry[] = [new THREE.TorusGeometry(WHEEL_R - 0.08, 0.04, 6, 40)];
  for (let i = 0; i < 6; i++) {
    const spoke = new THREE.CylinderGeometry(0.018, 0.022, WHEEL_R * 2 - 0.15, 6);
    spoke.rotateZ((i / 6) * Math.PI);
    woodParts.push(spoke);
  }
  const hub = new THREE.CylinderGeometry(0.07, 0.07, 0.16, 12);
  hub.rotateX(Math.PI / 2);
  woodParts.push(hub);
  const woodMesh = new THREE.Mesh(mergeGeometries(woodParts)!, wood);
  for (const g of woodParts) g.dispose();
  spin.add(woodMesh);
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

  // Cleared on the first update, in the frame loop (a draw into a target during start-up can be lost).
  let cleared = false;
  return {
    mesh, wheel, material, deform: rt,
    setEnabled(on) {
      enabled = on;
      mesh.visible = wheel.visible = on;
      if (on) clear(); // flipping the toggle off and on smooths the mud again
    },
    update(dt, wet) {
      uWet.value = wet;
      if (!enabled) return;
      if (!cleared) clear();
      // Roll at a walking pace (~1.4 m/s along the curve).
      const speed = 1.4 / Math.hypot(4.3 * Math.cos(t), 7.2 * Math.cos(2 * t));
      t += dt * speed;
      pathAt(t, cur);
      const step = cur.distanceTo(prev);
      if (step > 1e-4) {
        queue.push([toUv(prev.x, prev.y, wheelUvA), toUv(cur.x, cur.y, wheelUvB), 0.11]);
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
