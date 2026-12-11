/**
 * Unified wind field & local wind motors (Nature plan Batch B3, after God of War SIGGRAPH 2019):
 *
 *  - **Global scrolling 2D vector-noise texture** (`128×128` RGBA8, tileable): `.rg` = horizontal wind direction
 *    perturbation, `.b` = broad rolling gust envelope, `.a` = fine high-frequency turbulence.
 *  - **4 local wind motors** (`uMotors[4]` + `uMotorVels[4]`):
 *      0. Boat wake motor (pushes shoreline grass & saplings as the boat glides past),
 *      1. Camera wake motor (2-frame averaged camera velocity — flying low parts the grass),
 *      2. Interactive gust burst / swirling vortex (triggered by pressing `G` or Settings → Trigger gust),
 *      3. Ambient meadow vortex gently drifting beside the plaza.
 *  - Exports a single TSL helper `windAt(worldXZ)` shared by `src/grass.ts`, `src/trees.ts`, and `src/world.ts`
 *    particles so gusts roll coherently across the grass field, into the forest canopy, and through drifting pollen.
 */
import * as THREE from 'three/webgpu';
import {
  clamp, float, Fn, length, max, smoothstep, texture, uniform, vec2, vec3,
} from 'three/tsl';
import { tileFbm } from './tex';

/** TSL node graphs here mix many node types; typed loosely, checked by building them (both backends). */
type N = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export interface WindField {
  /** Sample the combined ambient + gust + local-motor wind at world XZ: returns `vec3(wx, wz, gust01)`. */
  windAt(worldXZ: N): N;
  /** Uniform nodes for shaders that also need raw time or scalar strength. */
  uTime: N;
  uStrength: N;
  /** Trigger an immediate radial gust wave at world `(x, z)` (G key or UI button). */
  triggerGust(x: number, z: number): void;
  /** Advance wind time, camera wake motor, gust pulse decay and ambient meadow vortex. */
  update(dt: number, time: number, strength: number, camera: THREE.Camera, boatMotor: THREE.Vector4): void;
  dispose(): void;
}

/** Bake a 128² tileable 2D vector-noise wind texture once on CPU (RG = curl-ish wind XZ, B = gust, A = turbulence). */
function bakeWindTexture(): THREE.DataTexture {
  const S = 128;
  const data = new Uint8Array(S * S * 4);
  const eps = 1 / S;
  for (let y = 0; y < S; y++) {
    const v = y / S;
    for (let x = 0; x < S; x++) {
      const u = x / S;
      // Curl of scalar potential gives smooth, divergence-free swirling eddies.
      const pL = tileFbm((u - eps + 1) % 1, v, 4, 3, 71);
      const pR = tileFbm((u + eps) % 1, v, 4, 3, 71);
      const pD = tileFbm(u, (v - eps + 1) % 1, 4, 3, 71);
      const pU = tileFbm(u, (v + eps) % 1, 4, 3, 71);
      const wx = Math.max(-1, Math.min(1, (pU - pD) * 6.5));
      const wz = Math.max(-1, Math.min(1, -(pR - pL) * 6.5));
      const gust = tileFbm(u, v, 3, 3, 19);
      const turb = tileFbm(u, v, 10, 2, 53);
      const idx = (y * S + x) * 4;
      data[idx] = Math.round((wx * 0.5 + 0.5) * 255);
      data[idx + 1] = Math.round((wz * 0.5 + 0.5) * 255);
      data[idx + 2] = Math.round(gust * 255);
      data[idx + 3] = Math.round(turb * 255);
    }
  }
  const tex = new THREE.DataTexture(data, S, S, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.minFilter = tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  tex.name = 'wind: 2D vector noise';
  return tex;
}

export function buildWind(): WindField {
  const windTex = bakeWindTexture();
  const windNode = texture(windTex);

  const uTime = uniform(0);
  const uStrength = uniform(1);
  // Prevailing wind direction across the valley (matches lake fetch angle).
  const uDir = uniform(new THREE.Vector2(Math.cos(0.55), Math.sin(0.55)));
  // Local motors: (x, z, radius, strength)
  const uBoatMotor = uniform(new THREE.Vector4(0, 0, 0, 0));
  const uCamMotor = uniform(new THREE.Vector4(0, 0, 0, 0));
  const uCamVel = uniform(new THREE.Vector2(0, 0));
  const uGustMotor = uniform(new THREE.Vector4(0, 0, 0, 0)); // radial expanding gust pulse
  const uVortexMotor = uniform(new THREE.Vector4(-14, -14, 7.5, 0.35)); // gentle swirling meadow eddy

  /** Evaluate combined ambient + gust + local motor wind at world XZ -> vec3(wx, wz, gustMask). */
  const windAt = (worldXZ: N): N => Fn(() => {
    const p = worldXZ.toVar();
    // Scroll global 2D vector-noise field along prevailing breeze (60 m tile).
    const scroll = uDir.mul(uTime.mul(0.055).mul(uStrength.mul(0.6).add(0.4)));
    const uv1 = p.div(58.0).sub(scroll);
    const uv2 = p.div(22.0).sub(scroll.mul(1.85)).add(vec2(0.31, 0.73));
    const s1 = windNode.sample(uv1).level(float(0)).toVar();
    const s2 = windNode.sample(uv2).level(float(0)).toVar();

    const eddy = s1.rg.mul(2).sub(1).mul(0.55).add(s2.rg.mul(2).sub(1).mul(0.28));
    const gust = smoothstep(0.28, 0.85, s1.b.mul(0.7).add(s2.b.mul(0.3))).toVar();
    // Base directional breeze + gusts + eddies.
    const w = uDir.mul(float(0.42).add(gust.mul(0.88))).add(eddy).mul(uStrength).toVar();

    // Motor 0: Boat radial push (shoreline reeds/grass bend away from hull).
    const bDelta = p.sub(uBoatMotor.xy).toVar();
    const bDist = length(bDelta).toVar();
    const bFall = float(1).sub(smoothstep(float(0.5), max(uBoatMotor.z, 0.001), bDist)).mul(uBoatMotor.w);
    w.addAssign(bDelta.div(max(bDist, 1e-4)).mul(bFall));

    // Motor 1: Camera wake (directional velocity + gentle radial parting when low to the ground).
    const cDelta = p.sub(uCamMotor.xy).toVar();
    const cDist = length(cDelta).toVar();
    const cFall = float(1).sub(smoothstep(float(0.3), max(uCamMotor.z, 0.001), cDist)).mul(uCamMotor.w);
    w.addAssign(cDelta.div(max(cDist, 1e-4)).mul(cFall.mul(0.65)).add(uCamVel.mul(cFall)));

    // Motor 2: Interactive expanding radial gust pulse (G key / UI button).
    const gDelta = p.sub(uGustMotor.xy).toVar();
    const gDist = length(gDelta).toVar();
    const gRing = float(1).sub(smoothstep(float(0), float(7.0), gDist.sub(uGustMotor.z).abs())).mul(uGustMotor.w);
    w.addAssign(gDelta.div(max(gDist, 1e-4)).mul(gRing));
    gust.assign(clamp(gust.add(gRing.mul(0.45)), 0, 1));

    // Motor 3: Gentle swirling vortex eddy in the meadow.
    const vDelta = p.sub(uVortexMotor.xy).toVar();
    const vDist = length(vDelta).toVar();
    const vFall = smoothstep(float(0.4), float(2.2), vDist)
      .mul(float(1).sub(smoothstep(float(2.2), max(uVortexMotor.z, 0.01), vDist)))
      .mul(uVortexMotor.w)
      .mul(uStrength);
    const tangent = vec2(vDelta.y.negate(), vDelta.x).div(max(vDist, 1e-4));
    w.addAssign(tangent.mul(vFall));

    return vec3(w.x, w.y, gust);
  })();

  const prevCam = new THREE.Vector3();
  const avgCamVel = new THREE.Vector2();
  let camInit = false;
  let gustAge = 99;
  const gustOrigin = new THREE.Vector2(0, 0);

  return {
    windAt,
    uTime,
    uStrength,
    triggerGust(x, z) {
      gustOrigin.set(x, z);
      gustAge = 0;
    },
    update(dt, time, strength, camera, boatMotor) {
      uTime.value = time;
      uStrength.value = Math.max(0, strength);

      // Boat motor: (x, z, radius, strength)
      uBoatMotor.value.set(boatMotor.x, boatMotor.z, boatMotor.w, boatMotor.w > 0 ? 1.8 : 0);

      // Camera wake motor (two-frame smoothed velocity, active when camera flies low < 6 m).
      const cp = camera.position;
      if (!camInit) { prevCam.copy(cp); camInit = true; }
      const invDt = dt > 1e-4 ? 1 / dt : 0;
      const vx = Math.max(-12, Math.min(12, (cp.x - prevCam.x) * invDt));
      const vz = Math.max(-12, Math.min(12, (cp.z - prevCam.z) * invDt));
      prevCam.copy(cp);
      avgCamVel.lerp(new THREE.Vector2(vx, vz), 0.5);
      const low = Math.max(0, 1 - Math.max(0, cp.y - 1.5) / 5.0);
      uCamMotor.value.set(cp.x, cp.z, 3.8, low * 1.15);
      uCamVel.value.copy(avgCamVel).multiplyScalar(0.25);

      // Expanding radial gust pulse.
      if (gustAge < 4.5) {
        gustAge += dt;
        const radius = gustAge * 14.0;
        const power = Math.max(0, 1 - gustAge / 4.5) * 3.6;
        uGustMotor.value.set(gustOrigin.x, gustOrigin.y, radius, power);
      } else {
        uGustMotor.value.set(0, 0, 0, 0);
      }

      // Gently drifting meadow vortex (figures out around (-14, -14)).
      uVortexMotor.value.set(
        -16 + Math.sin(time * 0.17) * 9,
        -16 + Math.cos(time * 0.13) * 8,
        8.5,
        0.55,
      );
    },
    dispose() {
      windTex.dispose();
    },
  };
}
