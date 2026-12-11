/**
 * Rowing boat, 4-point Gerstner buoyancy, hull water masking & 256² ping-pong wave-equation wake
 * (Nature plan Batch A3, after Crest, Doom Eternal & God of War wind motors):
 *
 *  - **Procedural rowing boat** (merged into 2 draw calls: planked oak hull/thwarts/oars + dark iron trim) with an
 *    auto-sail loop across the near lake and live WASD / arrow-key steering with soft shoreline repulsion.
 *  - **4-point CPU buoyancy:** queries `evalWaterHeight()` at bow, stern, port and starboard to compute smooth
 *    heave, pitch and roll over the live Gerstner waves.
 *  - **Hull masking:** a curved interior deck mask (`colorWrite: false, depthWrite: true, renderOrder: 1`) drawn just
 *    before the transparent water (`renderOrder: 2`) keeps water out of the hollow boat interior.
 *  - **256² ping-pong wave-equation wake:** camera/boat-centred `48 m` RGBA16F height+foam simulation (`r = h(t)`,
 *    `g = h(t-1)`, `b = decaying foam`), snapped to whole texels with Doom Eternal UV reprojection when the centre
 *    shifts. Read by `src/water.ts` for Kelvin-wedge displacement, normals, caustics and foam trail.
 *  - **Wind motor:** exports the boat's world position & radius so `src/grass.ts` bends shoreline grass away from it.
 */
import * as THREE from 'three/webgpu';
import {
  abs, clamp, dot, exp, float, Fn, length, max, min, select, smoothstep, texture, uniform, uv, vec2, vec3, vec4,
} from 'three/tsl';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { evalWaterHeight } from './water';
import { heightAt, LAKE, NO_DEPTH, WATER_Y } from './world';

/** TSL node graphs here mix many node types; typed loosely, checked by building them (both backends). */
type N = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const WAKE_RES = 256;
export const WAKE_SPAN = 48; // metres covered around the boat (~0.1875 m texels)

export type BoatMode = 'auto sail' | 'WASD steer' | 'off';

export interface WakeField {
  /** Texture node always pointing to the latest ping-pong wake output (`r = height`, `b = foam`). */
  textureNode: N;
  /** World XZ centre of the wake grid (snapped to texels). */
  centerUniform: N;
  /** 1 when boat & wake are active, 0 when off. */
  activeUniform: N;
  /** World-space span of the wake grid (m). */
  span: number;
}

export interface Boat {
  group: THREE.Group;
  /** Depth-only interior mask (hidden from mirrors/probes). */
  hullMask: THREE.Mesh;
  /** Wake simulation textures & uniforms consumed by `src/water.ts`. */
  wake: WakeField;
  /** World position `(x, y, z, radius)` acting as a wind motor for shoreline grass. */
  motor: THREE.Vector4;
  setMode(mode: BoatMode): void;
  /** Step boat physics & buoyancy (call in scene logic). */
  step(dt: number, time: number, wind: number): void;
  /** Step the 256² ping-pong wave-equation wake (call once per frame in `pre`, before `crestWater.update`). */
  updateWake(renderer: THREE.WebGPURenderer): void;
  dispose(): void;
}

/** Boat half-width at normalized longitudinal station `t ∈ [-1, 1]` (-1 = stern, +1 = bow). */
function hullHalfBeam(t: number): number {
  const s = Math.max(0, 1 - t * t);
  // Pointed bow (+1), slightly fuller transom-tapered stern (-1).
  const taper = t > 0 ? Math.pow(s, 0.72) : Math.pow(s, 0.52) * 0.92;
  return 0.76 * taper;
}

/** Boat gunwale sheer height above hull origin at station `t ∈ [-1, 1]`. */
function hullSheerY(t: number): number {
  return 0.34 + 0.14 * t * t + (t > 0 ? 0.05 * t * t : 0);
}

/** Build the curved hollow rowing boat hull (outer + inner planking), benches, oars, ironwork, and depth mask. */
function buildBoatMeshes(): {
  woodMesh: THREE.Mesh;
  metalMesh: THREE.Mesh;
  hullMask: THREE.Mesh;
  csmMaterials: THREE.Material[];
} {
  const L = 1.95; // half-length (~3.9 m overall)
  const NX = 18; // longitudinal stations
  const NV = 10; // cross-section ribs from keel to gunwale

  const woodParts: THREE.BufferGeometry[] = [];
  const metalParts: THREE.BufferGeometry[] = [];

  // Helper to paint uniform vertex colour onto any part before mergeGeometries.
  const paint = (g: THREE.BufferGeometry, hex: number, jitter = 0): THREE.BufferGeometry => {
    const nonIdx = g.index ? g.toNonIndexed() : g;
    const pos = nonIdx.attributes.position as THREE.BufferAttribute;
    const col = new Float32Array(pos.count * 3);
    const c = new THREE.Color(hex);
    for (let i = 0; i < pos.count; i++) {
      const k = jitter ? 1 + (Math.sin(pos.getZ(i) * 7.3 + pos.getY(i) * 19.1) * 0.5) * jitter : 1;
      col[i * 3] = Math.min(1, c.r * k);
      col[i * 3 + 1] = Math.min(1, c.g * k);
      col[i * 3 + 2] = Math.min(1, c.b * k);
    }
    nonIdx.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    if (!nonIdx.attributes.normal) nonIdx.computeVertexNormals();
    // Strip UVs so all merged parts share the exact same attribute layout (position, normal, color).
    nonIdx.deleteAttribute('uv');
    return nonIdx;
  };

  // ---- Outer & inner hull shells (hollow clinker-style planking)
  const buildShell = (inset: number, flip: boolean, hex: number): THREE.BufferGeometry => {
    const pts: number[] = [];
    const idx: number[] = [];
    for (let ix = 0; ix <= NX; ix++) {
      const t = -1 + (ix / NX) * 2;
      const z = t * L;
      const beam = Math.max(0.015, hullHalfBeam(t) - inset);
      const sheer = hullSheerY(t);
      const keelY = -0.26 + 0.16 * Math.pow(Math.abs(t), 2.4) + inset * 0.7;
      for (let iv = -NV; iv <= NV; iv++) {
        const u = iv / NV; // -1 port gunwale, 0 keel, +1 starboard gunwale
        const au = Math.abs(u);
        const x = Math.sign(u) * beam * Math.pow(au, 0.72);
        const y = keelY + (sheer - keelY) * Math.pow(au, 1.55);
        pts.push(x, y, z);
      }
    }
    const stride = NV * 2 + 1;
    for (let ix = 0; ix < NX; ix++) {
      for (let iv = 0; iv < stride - 1; iv++) {
        const a = ix * stride + iv;
        const b = a + 1;
        const c = (ix + 1) * stride + iv;
        const d = c + 1;
        if (flip) idx.push(a, b, c, b, d, c);
        else idx.push(a, c, b, b, c, d);
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
    g.setIndex(idx);
    g.computeVertexNormals();
    return paint(g, hex, 0.14);
  };

  woodParts.push(buildShell(0, false, 0x6b4428));      // outer varnished oak planks
  woodParts.push(buildShell(0.055, true, 0x875d3b));  // inner warm cedar planking

  // ---- Gunwale rail cap connecting outer & inner shells smoothly
  {
    const pts: number[] = [];
    const idx: number[] = [];
    for (const side of [-1, 1]) {
      const base = pts.length / 3;
      for (let ix = 0; ix <= NX; ix++) {
        const t = -1 + (ix / NX) * 2;
        const z = t * L;
        const bo = Math.max(0.02, hullHalfBeam(t) + 0.02);
        const bi = Math.max(0.01, hullHalfBeam(t) - 0.06);
        const y = hullSheerY(t) + 0.015;
        pts.push(side * bo, y, z, side * bi, y, z);
      }
      for (let ix = 0; ix < NX; ix++) {
        const a = base + ix * 2, b = a + 1, c = a + 2, d = a + 3;
        if (side > 0) idx.push(a, b, c, b, d, c);
        else idx.push(a, c, b, b, c, d);
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
    g.setIndex(idx);
    g.computeVertexNormals();
    woodParts.push(paint(g, 0x4b2e19, 0.06));
  }

  // ---- 3 cross thwarts (benches) + slatted floorboard
  for (const [tz, wMul] of [[-0.58, 0.88], [0.02, 0.96], [0.56, 0.82]] as const) {
    const bw = hullHalfBeam(tz) * 2 * wMul;
    const bench = new THREE.BoxGeometry(bw, 0.045, 0.28);
    bench.translate(0, 0.16, tz * L);
    woodParts.push(paint(bench, 0x9c724c, 0.08));
  }
  const floor = new THREE.BoxGeometry(0.62, 0.035, 2.2);
  floor.translate(0, -0.14, -0.05);
  woodParts.push(paint(floor, 0x5c3d24, 0.1));

  // ---- Two resting wooden oars angled across the gunwales
  for (const side of [-1, 1]) {
    const shaft = new THREE.CylinderGeometry(0.022, 0.026, 2.25, 8);
    shaft.rotateX(Math.PI / 2);
    shaft.rotateY(side * 0.14);
    shaft.translate(side * 0.44, 0.37, -0.12);
    woodParts.push(paint(shaft, 0xb58d5e, 0.05));

    const blade = new THREE.BoxGeometry(0.14, 0.018, 0.56);
    blade.rotateY(side * 0.14);
    blade.translate(side * 0.59, 0.37, -1.25);
    woodParts.push(paint(blade, 0xc79e6b, 0.06));

    // Brass/iron oarlock on each gunwale
    const lock = new THREE.TorusGeometry(0.045, 0.012, 6, 12, Math.PI * 1.4);
    lock.rotateZ(-Math.PI * 0.2);
    lock.translate(side * 0.72, 0.41, 0.15);
    metalParts.push(paint(lock, 0x3a3228));
  }

  // ---- Iron keel strip & bow eye
  const keel = new THREE.BoxGeometry(0.05, 0.055, 2.9);
  keel.translate(0, -0.25, 0);
  metalParts.push(paint(keel, 0x26282b));
  const bowRing = new THREE.TorusGeometry(0.05, 0.012, 6, 12);
  bowRing.translate(0, 0.42, L - 0.04);
  metalParts.push(paint(bowRing, 0x3a3228));

  const woodGeo = mergeGeometries(woodParts)!;
  for (const g of woodParts) g.dispose();
  const metalGeo = mergeGeometries(metalParts)!;
  for (const g of metalParts) g.dispose();

  const woodMat = new THREE.MeshStandardNodeMaterial({ vertexColors: true, roughness: 0.58, metalness: 0.04 });
  woodMat.name = 'boat wood';
  const metalMat = new THREE.MeshStandardNodeMaterial({ vertexColors: true, roughness: 0.35, metalness: 0.85 });
  metalMat.name = 'boat ironwork';

  const woodMesh = new THREE.Mesh(woodGeo, woodMat);
  woodMesh.castShadow = woodMesh.receiveShadow = true;
  woodMesh.name = 'boat hull';

  const metalMesh = new THREE.Mesh(metalGeo, metalMat);
  metalMesh.castShadow = true;
  metalMesh.name = 'boat fittings';

  // ---- Curved depth-only hull water mask (matches interior gunwale outline so water never draws inside the hull)
  const maskPts: number[] = [];
  const maskIdx: number[] = [];
  for (let ix = 0; ix <= NX; ix++) {
    const t = -1 + (ix / NX) * 2;
    const z = t * L * 0.96;
    const b = Math.max(0.005, hullHalfBeam(t) - 0.04);
    const y = hullSheerY(t) - 0.02;
    maskPts.push(-b, y, z, b, y, z);
  }
  for (let ix = 0; ix < NX; ix++) {
    const a = ix * 2, b = a + 1, c = a + 2, d = a + 3;
    maskIdx.push(a, c, b, b, c, d);
  }
  const maskGeo = new THREE.BufferGeometry();
  maskGeo.setAttribute('position', new THREE.Float32BufferAttribute(maskPts, 3));
  maskGeo.setIndex(maskIdx);
  const maskMat = new THREE.MeshBasicNodeMaterial({ colorWrite: false, depthWrite: true, transparent: true, side: THREE.DoubleSide });
  maskMat.lights = false; // prevent MeshBasicNodeMaterial from triggering shadow passes
  const hullMask = new THREE.Mesh(maskGeo, maskMat);
  hullMask.layers.set(NO_DEPTH);
  hullMask.renderOrder = 1; // draws before crestWater (renderOrder = 2) in the transparent pass
  hullMask.name = 'boat hull mask';

  return { woodMesh, metalMesh, hullMask, csmMaterials: [woodMat, metalMat] };
}

export function buildBoat(scene: THREE.Scene, csmMaterials: THREE.Material[]): Boat {
  const { woodMesh, metalMesh, hullMask, csmMaterials: boatMats } = buildBoatMeshes();
  for (const m of boatMats) csmMaterials.push(m);

  const group = new THREE.Group();
  group.name = 'rowing boat';
  group.add(woodMesh, metalMesh, hullMask);
  scene.add(group);

  // ---- 256² RGBA16F ping-pong wave-equation wake simulation
  const makeWakeRT = (idx: number) => {
    const rt = new THREE.RenderTarget(WAKE_RES, WAKE_RES, { type: THREE.HalfFloatType, depthBuffer: false });
    rt.texture.minFilter = rt.texture.magFilter = THREE.LinearFilter;
    rt.texture.wrapS = rt.texture.wrapT = THREE.ClampToEdgeWrapping;
    rt.texture.generateMipmaps = false;
    rt.texture.name = `water: wake ${idx}`;
    return rt;
  };
  const wakeRTs = [makeWakeRT(0), makeWakeRT(1)];
  let cur = 0;
  let cleared = false;

  const prevWakeTex = texture(wakeRTs[0].texture);
  const outWakeTex = texture(wakeRTs[0].texture);
  const uWakeCenter = uniform(new THREE.Vector2(LAKE.x, LAKE.z - 22));
  const uWakeShift = uniform(new THREE.Vector2(0, 0));
  const uBoatUv = uniform(new THREE.Vector2(0.5, 0.5));
  const uBoatFwd = uniform(new THREE.Vector2(1, 0));
  const uBoatSpeed = uniform(0);
  const uWakeActive = uniform(1);

  const wakeMat = new THREE.NodeMaterial();
  wakeMat.lights = false;
  wakeMat.fragmentNode = Fn(() => {
    const p = uv().toVar();
    // Doom Eternal reprojection: shift previous-frame lookup by how far the snapped grid centre moved this frame.
    const prevP = p.add(uWakeShift).toVar();
    const dt = 1 / WAKE_RES;
    const samplePrev = (q: N) => {
      const ok = q.x.greaterThanEqual(0).and(q.y.greaterThanEqual(0)).and(q.x.lessThanEqual(1)).and(q.y.lessThanEqual(1));
      return select(ok, prevWakeTex.sample(clamp(q, 0, 1)).level(float(0)), vec4(0));
    };
    const c = samplePrev(prevP).toVar();
    const hL = samplePrev(prevP.sub(vec2(dt, 0))).r;
    const hR = samplePrev(prevP.add(vec2(dt, 0))).r;
    const hD = samplePrev(prevP.sub(vec2(0, dt))).r;
    const hU = samplePrev(prevP.add(vec2(0, dt))).r;

    // 2D discrete wave equation: h_next = (2*h - h_prev + c^2 * laplacian(h)) * damping
    const lap = hL.add(hR).add(hD).add(hU).sub(c.r.mul(4));
    const edge = min(min(p.x, float(1).sub(p.x)), min(p.y, float(1).sub(p.y)));
    const edgeDamp = smoothstep(0.0, 0.14, edge);
    const hNext = c.r.mul(2).sub(c.g).add(lap.mul(0.22)).mul(float(0.982).mul(edgeDamp)).toVar();

    // Boat disturbance stamps in wake-UV space (1 unit = WAKE_SPAN m): bow crest + stern trough + twin vortices.
    const relM = p.sub(uBoatUv).mul(WAKE_SPAN).toVar();
    const fwd = uBoatFwd;
    const right = vec2(fwd.y.negate(), fwd.x);
    const along = dot(relM, fwd).toVar();
    const across = dot(relM, right).toVar();

    const spd = clamp(uBoatSpeed.div(3.0), 0, 1.5).toVar();
    // Bow pushes water up and outward; stern leaves a trailing trough + foaming propeller/oar wash.
    const bowD = length(vec2(along.sub(1.55), across.mul(1.35)));
    const sternD = length(vec2(along.add(1.45), across.mul(1.25)));
    const sideL = length(vec2(along.sub(0.2), across.sub(0.75)));
    const sideR = length(vec2(along.sub(0.2), across.add(0.75)));

    const bowPulse = exp(bowD.mul(bowD).negate().mul(2.4)).mul(0.065).mul(spd.add(0.08));
    const sternTrough = exp(sternD.mul(sternD).negate().mul(2.0)).mul(-0.048).mul(spd);
    const sideWave = exp(sideL.mul(sideL).negate().mul(3.2)).add(exp(sideR.mul(sideR).negate().mul(3.2))).mul(0.025).mul(spd);
    hNext.addAssign(bowPulse.add(sternTrough).add(sideWave));
    hNext.assign(clamp(hNext, -0.45, 0.45));

    // Slowly decaying persistent foam trail in .b (stamped at bow splash & stern wash).
    const foamStamp = exp(bowD.mul(bowD).negate().mul(2.8)).mul(0.55)
      .add(exp(sternD.mul(sternD).negate().mul(1.8)).mul(0.65))
      .mul(smoothstep(0.05, 0.6, spd));
    const foamNext = clamp(max(c.b.mul(0.986).mul(edgeDamp), foamStamp), 0, 1);

    return vec4(hNext, c.r, foamNext, 1);
  })();
  const wakeQuad = new THREE.QuadMesh(wakeMat);

  // ---- Boat kinematics & WASD keyboard input
  let mode: BoatMode = 'auto sail';
  let posX = LAKE.x - 10;
  let posZ = LAKE.z - 22;
  let heading = 0.25; // radians (0 = +Z, +π/2 = +X)
  let speed = 2.4;
  let heave = WATER_Y;
  let pitch = 0;
  let roll = 0;
  let sailPhase = 0;
  const motor = new THREE.Vector4(posX, WATER_Y, posZ, 3.2);

  const keys = new Set<string>();
  const onKeyDown = (e: KeyboardEvent) => {
    const tag = (e.target as HTMLElement | null)?.tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
    const k = e.key.toLowerCase();
    if (k === 'w' || k === 'a' || k === 's' || k === 'd' || k === 'arrowup' || k === 'arrowdown' || k === 'arrowleft' || k === 'arrowright') {
      keys.add(k);
    }
  };
  const onKeyUp = (e: KeyboardEvent) => { keys.delete(e.key.toLowerCase()); };
  addEventListener('keydown', onKeyDown);
  addEventListener('keyup', onKeyUp);

  const prevCenter = new THREE.Vector2(posX, posZ);
  const texelM = WAKE_SPAN / WAKE_RES;
  const prevClear = new THREE.Color();

  return {
    group,
    hullMask,
    wake: { textureNode: outWakeTex, centerUniform: uWakeCenter, activeUniform: uWakeActive, span: WAKE_SPAN },
    motor,
    setMode(next) {
      mode = next;
      const visible = mode !== 'off';
      group.visible = visible;
      uWakeActive.value = visible ? 1 : 0;
      motor.w = visible ? 3.2 : 0;
      if (!visible) cleared = false;
    },
    step(dt, time, wind) {
      if (mode === 'off') return;
      const stepDt = Math.min(dt, 0.05);

      const userDrive = keys.has('w') || keys.has('s') || keys.has('a') || keys.has('d')
        || keys.has('arrowup') || keys.has('arrowdown') || keys.has('arrowleft') || keys.has('arrowright');

      if (mode === 'WASD steer' || userDrive) {
        const throttle = (keys.has('w') || keys.has('arrowup') ? 1 : 0) - (keys.has('s') || keys.has('arrowdown') ? 1 : 0);
        const steer = (keys.has('a') || keys.has('arrowleft') ? 1 : 0) - (keys.has('d') || keys.has('arrowright') ? 1 : 0);
        speed += (throttle * 4.2 - speed * 0.9) * stepDt * 2.2;
        heading += steer * (0.9 + 0.35 * Math.min(1, Math.abs(speed))) * stepDt;
        const fx = Math.sin(heading), fz = Math.cos(heading);
        const nx = posX + fx * speed * stepDt;
        const nz = posZ + fz * speed * stepDt;
        // Soft shoreline boundary: keep the hull in water deeper than 0.45 m.
        if (WATER_Y - heightAt(nx, nz) > 0.45) {
          posX = nx;
          posZ = nz;
        } else {
          // Gently steer back toward the lake centre if nudging the beach.
          const toCenter = Math.atan2(LAKE.x - posX, LAKE.z - posZ);
          let diff = toCenter - heading;
          while (diff > Math.PI) diff -= Math.PI * 2;
          while (diff < -Math.PI) diff += Math.PI * 2;
          heading += diff * stepDt * 2.5;
          speed *= 0.85;
        }
      } else {
        // Graceful auto-sail figure-8 loop in the near half of the lake (visible from the plaza & colonnade).
        sailPhase += stepDt * 0.125;
        const targetX = LAKE.x + Math.sin(sailPhase) * 24;
        const targetZ = LAKE.z - 22 + Math.sin(sailPhase * 2) * 11;
        const dx = targetX - posX;
        const dz = targetZ - posZ;
        const dist = Math.hypot(dx, dz);
        const desiredH = Math.atan2(dx, dz);
        let diff = desiredH - heading;
        while (diff > Math.PI) diff -= Math.PI * 2;
        while (diff < -Math.PI) diff += Math.PI * 2;
        heading += diff * Math.min(1, stepDt * 2.8);
        const desiredSpd = Math.min(3.1, Math.max(1.6, dist * 0.5));
        speed += (desiredSpd - speed) * Math.min(1, stepDt * 2.0);
        posX += Math.sin(heading) * speed * stepDt;
        posZ += Math.cos(heading) * speed * stepDt;
      }

      // ---- 4-point CPU Gerstner buoyancy (bow, stern, port, starboard)
      const fx = Math.sin(heading), fz = Math.cos(heading);
      const rx = fz, rz = -fx; // starboard (+X in boat local frame)
      const hBow = evalWaterHeight(posX + fx * 1.45, posZ + fz * 1.45, time, wind);
      const hStern = evalWaterHeight(posX - fx * 1.45, posZ - fz * 1.45, time, wind);
      const hStbd = evalWaterHeight(posX + rx * 0.65, posZ + rz * 0.65, time, wind);
      const hPort = evalWaterHeight(posX - rx * 0.65, posZ - rz * 0.65, time, wind);

      const targetY = (hBow + hStern + hStbd + hPort) * 0.25 + 0.03;
      const targetPitch = Math.atan2(hStern - hBow, 2.9);
      const targetRoll = Math.atan2(hStbd - hPort, 1.3);
      const k = Math.min(1, stepDt * 6.5);
      heave += (targetY - heave) * k;
      pitch += (targetPitch - pitch) * k;
      roll += (targetRoll - roll) * k;

      group.position.set(posX, heave, posZ);
      group.rotation.order = 'YXZ';
      group.rotation.set(pitch, heading, roll);
      motor.set(posX, heave, posZ, 3.2);
    },
    updateWake(renderer) {
      if (mode === 'off') return;
      const cx = Math.round(posX / texelM) * texelM;
      const cz = Math.round(posZ / texelM) * texelM;

      const prevTarget = renderer.getRenderTarget();
      const prevAuto = renderer.autoClear;
      const prevAlpha = renderer.getClearAlpha();
      renderer.getClearColor(prevClear);
      try {
        if (!cleared) {
          cleared = true;
          prevCenter.set(cx, cz);
          renderer.setClearColor(0x000000, 0);
          for (const rt of wakeRTs) {
            renderer.setRenderTarget(rt);
            renderer.clear(true, false, false);
          }
        }

        // Shift in UV space from new centre to previous centre (reprojects previous heights in world space).
        uWakeShift.value.set((cx - prevCenter.x) / WAKE_SPAN, (cz - prevCenter.y) / WAKE_SPAN);
        prevCenter.set(cx, cz);
        uWakeCenter.value.set(cx, cz);
        uBoatUv.value.set((posX - cx) / WAKE_SPAN + 0.5, (posZ - cz) / WAKE_SPAN + 0.5);
        uBoatFwd.value.set(Math.sin(heading), Math.cos(heading));
        uBoatSpeed.value = Math.abs(speed);

        const next = 1 - cur;
        prevWakeTex.value = wakeRTs[cur].texture;
        renderer.autoClear = true;
        renderer.setRenderTarget(wakeRTs[next]);
        wakeQuad.render(renderer);
        cur = next;
        outWakeTex.value = wakeRTs[cur].texture;
      } finally {
        renderer.setClearColor(prevClear, prevAlpha);
        renderer.autoClear = prevAuto;
        renderer.setRenderTarget(prevTarget);
      }
    },
    dispose() {
      removeEventListener('keydown', onKeyDown);
      removeEventListener('keyup', onKeyUp);
      woodMesh.geometry.dispose();
      (woodMesh.material as THREE.Material).dispose();
      metalMesh.geometry.dispose();
      (metalMesh.material as THREE.Material).dispose();
      hullMask.geometry.dispose();
      (hullMask.material as THREE.Material).dispose();
      for (const rt of wakeRTs) rt.dispose();
      wakeMat.dispose();
    },
  };
}
