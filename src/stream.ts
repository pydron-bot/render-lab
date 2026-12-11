/**
 * Mountain stream & rapids feeding the lake (Nature plan Batch A5, after Uncharted 4 SIGGRAPH 2016):
 *
 *  - **Flush terrain-matched pebbled creek bed** (`1` draw call): lines the carved hillside gully with a smooth
 *    concave gravel trough whose outer banks match the 5 m terrain triangles, world-space `detail` texture & normal
 *    map, and grass/sand vertex colours seamlessly (zero raised berm, zero beach end-stump).
 *  - **Baked 128² tileable Yuksel wave-particle texture** (height in `.r`, analytic gradients in `.gb`, crest strain
 *    in `.a`), advected along the winding creek via two half-period cross-faded flow phases on a single subdivided
 *    water ribbon (`1` draw call) that widens and feathers invisibly into the lake shoreline.
 *  - **Clear creek shading:** zero-copy premultiplied-alpha Beer-Lambert water absorption over the live pebbled bed,
 *    matched HDR dusk/day sky Fresnel reflection and sun glints that transition seamlessly into the lake, and lacy
 *    whitewater rapids foam around drops, mid-stream boulders, and the outflowing mouth current.
 *  - **Smooth weathered granite boulder clusters** (`1` draw call): indexed high-detail displaced stones with smooth
 *    vertex normals and rocky detail normal mapping framing the spring, bends, cascades and beach mouth.
 *  - **Sloped-water SSR (A1 follow-up):** placed on layer `TRANSMISSIVE` with `userData.reflectivity` and
 *    `userData.ssrRoughness` so Refined SSR traces across the sloped creek while probes and mirrors skip it.
 */
import * as THREE from 'three/webgpu';
import {
  abs, attribute, cameraPosition, clamp, dot, exp, float, Fn, fract, length, max, mix, normalize, positionLocal,
  positionWorld, pow, reflect, smoothstep, texture, uniform, uv, varyingProperty, vec2, vec3, vec4,
} from 'three/tsl';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { fxNoise } from './shaderfx';
import { hash2, tileFbm } from './tex';
import { heightAt, sampleStreamSpline, STREAM_PTS, TRANSMISSIVE, WATER_Y } from './world';

/** TSL node graphs here mix many node types; typed loosely, checked by building them (both backends). */
type N = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export interface Stream {
  group: THREE.Group;
  mesh: THREE.Mesh;
  bed: THREE.Mesh;
  rocks: THREE.Mesh;
  setEnabled(on: boolean): void;
  update(time: number, wind: number, sunDir: THREE.Vector3, sunColor: THREE.Color, night: number): void;
  dispose(): void;
}

function smooth(a: number, b: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

/** Exact interpolated Y of the 5 m terrain mesh (`PlaneGeometry(1400, 1400, 280, 280)` rotated -π/2 on X) at (x, z). */
function terrainMeshY(x: number, z: number): number {
  const gx = Math.floor(x / 5) * 5;
  const gz = Math.floor(z / 5) * 5;
  const fx = (x - gx) / 5;
  const fz = (z - gz) / 5;
  const h00 = heightAt(gx, gz);
  const h10 = heightAt(gx + 5, gz);
  const h01 = heightAt(gx, gz + 5);
  const h11 = heightAt(gx + 5, gz + 5);
  // Three's PlaneGeometry diagonal runs from (gx+5, gz) to (gx, gz+5) after -π/2 X rotation.
  if (fx + fz <= 1) return h00 + (h10 - h00) * fx + (h01 - h00) * fz;
  return h11 + (h01 - h11) * (1 - fx) + (h10 - h11) * (1 - fz);
}

/** Bake a 128² tileable Yuksel wave-particle displacement + gradient + strain texture once on CPU. */
function bakeWaveParticles(): THREE.DataTexture {
  const S = 128;
  const h = new Float32Array(S * S);
  const gx = new Float32Array(S * S);
  const gy = new Float32Array(S * S);

  const NUM = 96;
  for (let p = 0; p < NUM; p++) {
    const cx = hash2(p + 1, 13.7);
    const cy = hash2(p + 1, 41.3);
    const rad = 0.065 + hash2(p + 1, 79.1) * 0.085;
    const amp = (0.55 + hash2(p + 1, 97.3) * 0.75) * (p % 3 === 0 ? 1.0 : -0.65);
    const ir = Math.ceil(rad * S);
    const icx = Math.floor(cx * S), icy = Math.floor(cy * S);
    for (let dy = -ir; dy <= ir; dy++) {
      const iy = ((icy + dy) % S + S) % S;
      const dv = (iy + 0.5) / S - cy;
      const wdv = dv - Math.round(dv);
      for (let dx = -ir; dx <= ir; dx++) {
        const ix = ((icx + dx) % S + S) % S;
        const du = (ix + 0.5) / S - cx;
        const wdu = du - Math.round(du);
        const r = Math.hypot(wdu, wdv);
        if (r >= rad) continue;
        const q = (r / rad) * Math.PI;
        const w = 0.5 * (Math.cos(q) + 1.0);
        const idx = iy * S + ix;
        h[idx] += amp * w;
        if (r > 1e-5) {
          const dwdr = -0.5 * Math.sin(q) * (Math.PI / rad);
          gx[idx] += amp * dwdr * (wdu / r);
          gy[idx] += amp * dwdr * (wdv / r);
        }
      }
    }
  }

  let minH = Infinity, maxH = -Infinity, maxG = 1e-4;
  for (let i = 0; i < S * S; i++) {
    if (h[i] < minH) minH = h[i];
    if (h[i] > maxH) maxH = h[i];
    const g = Math.hypot(gx[i], gy[i]);
    if (g > maxG) maxG = g;
  }
  const spanH = Math.max(1e-4, maxH - minH);
  const data = new Uint8Array(S * S * 4);
  for (let i = 0; i < S * S; i++) {
    const hn = (h[i] - minH) / spanH;
    const nx = Math.max(0, Math.min(1, (gx[i] / maxG) * 0.5 + 0.5));
    const ny = Math.max(0, Math.min(1, (gy[i] / maxG) * 0.5 + 0.5));
    const steep = Math.min(1, Math.hypot(gx[i], gy[i]) / (maxG * 0.72));
    const strain = Math.max(0, Math.min(1, hn * 0.65 + steep * 0.55 - 0.25));
    data[i * 4] = Math.round(hn * 255);
    data[i * 4 + 1] = Math.round(nx * 255);
    data[i * 4 + 2] = Math.round(ny * 255);
    data[i * 4 + 3] = Math.round(strain * 255);
  }
  const tex = new THREE.DataTexture(data, S, S, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.minFilter = tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  tex.name = 'stream: wave particles';
  return tex;
}

/**
 * Build a flush pebbled creek bed that lines the hillside gully and blends seamlessly into the surrounding
 * terrain triangles using the exact same world-space `detail` map/normal and grass/sand vertex colour ramp.
 * Zero raised berm, zero beach end-stump.
 */
function buildStreamBed(detail: { map: THREE.Texture; normal: THREE.Texture }): { mesh: THREE.Mesh; mat: THREE.MeshStandardNodeMaterial } {
  const SEG_S = 96;
  const SEG_W = 24;
  const positions: number[] = [];
  const uvs: number[] = [];
  const colors: number[] = [];
  const indices: number[] = [];

  // Match terrain.ts palette so outer banks are visually continuous with the hillside grass and beach sand.
  const grass = new THREE.Color(0x4f6b2c);
  const dry = new THREE.Color(0x8a8450);
  const sand = new THREE.Color(0xa89a74);
  const pebbleDark = new THREE.Color(0x322f27);
  const wetGravel = new THREE.Color(0x5b523f);
  const wetEarth = new THREE.Color(0x564e3c);
  const terrainCol = new THREE.Color();
  const col = new THREE.Color();

  for (let is = 0; is <= SEG_S; is++) {
    // Taper cleanly beneath the sandy submerged lakebed (t = 0.88) so the pebbled trough merges seamlessly into the pond.
    const uS = is / SEG_S;
    const t = uS * 0.88;
    const s = sampleStreamSpline(t);
    const rx = -s.tz, rz = s.tx;
    // Outer skirt reaches 2.3× water half-width to stitch smoothly onto the 5 m terrain triangles.
    const totalHalfW = s.w * 2.3;
    const mouthTuck = smooth(0.66, 1.0, uS);
    const headTuck = 1 - smooth(0.0, 0.05, uS);

    for (let iw = 0; iw <= SEG_W; iw++) {
      const u = iw / SEG_W;
      const across = (u - 0.5) * 2; // -1..+1 across bank-to-bank skirt
      const a = Math.abs(across);
      const wx = s.x + rx * across * totalHalfW;
      const wz = s.z + rz * across * totalHalfW;
      const terrY = terrainMeshY(wx, wz);

      // Smooth concave pebbled channel under the water (|a| <= 0.44 = water half-width);
      // outer banks (a = 0.44..0.85) rise gently straight into `terrY` with NO artificial raised wall.
      const micro = (Math.sin(wx * 2.1 + wz * 1.7) * 0.5 + Math.cos(wx * 3.7 - wz * 2.9) * 0.5) * 0.025;
      const mouthDeep = smooth(0.68, 0.94, t) * 0.42;
      const troughDepth = Math.max(0, 1 - Math.pow(a / 0.48, 2)) * (0.36 + mouthDeep);
      const channelY = s.y - 0.06 - troughDepth + micro * (1 - smooth(0.45, 0.80, a));
      const bankToTerr = smooth(0.42, 0.86, a);
      const edgeTuck = smooth(0.84, 1.0, a);

      let wy = channelY * (1 - bankToTerr) + terrY * bankToTerr;
      // Tuck outer perimeter and mouth gently beneath the terrain triangles so no lip ever floats.
      const endBlend = Math.max(mouthTuck, headTuck);
      wy = wy * (1 - endBlend) + (terrY - 0.10 * mouthTuck - 0.06 * headTuck) * endBlend;
      wy -= 0.04 * edgeTuck;
      // Keep the bed flush with (never above) heightAt once it drops into the lake basin so crestWater's depthTex
      // and hardware depth match 1:1 (zero hard Z-clip edge across the stream mouth).
      if (a < 0.44) wy = Math.min(wy, Math.min(s.y - 0.12, terrY + 0.01));

      positions.push(wx, wy, wz);
      // World-space 5 m tiling UVs matching `terrain` in world.ts identically.
      uvs.push((wx + 700) / 5, (-wz + 700) / 5);

      // Compute exact surrounding terrain vertex colour at (wx, wz) so the outer edge blends invisibly.
      const fn = tileFbm(wx / 300 + 0.5, wz / 300 + 0.5, 4, 3, 30);
      terrainCol.copy(grass).lerp(dry, Math.max(0, fn - 0.4) * 1.6);
      if (terrY < -0.25) terrainCol.lerp(sand, smooth(-0.25, -0.75, terrY));

      const beachMix = smooth(0.36, 0.72, t);
      const bankEarth = col.copy(wetEarth).lerp(sand, beachMix * 0.90).clone();
      const speck = 0.88 + 0.24 * hash2(Math.round(wx * 3.5), Math.round(wz * 3.5));
      if (a < 0.40) {
        col.copy(pebbleDark).lerp(wetGravel, (a / 0.40) * 0.72).lerp(sand, beachMix * 0.88).multiplyScalar(speck);
      } else if (a < 0.58) {
        const k = (a - 0.40) / 0.18;
        col.copy(wetGravel).lerp(sand, beachMix * 0.88).lerp(bankEarth, k).multiplyScalar(speck);
      } else {
        const k = smooth(0.56, 0.84, a);
        col.copy(bankEarth).multiplyScalar(0.96).lerp(terrainCol, k);
      }
      if (mouthTuck > 0) col.lerp(terrainCol, mouthTuck);
      colors.push(col.r, col.g, col.b);
    }
  }
  const stride = SEG_W + 1;
  for (let is = 0; is < SEG_S; is++) {
    for (let iw = 0; iw < SEG_W; iw++) {
      const a = is * stride + iw, b = a + 1, c = (is + 1) * stride + iw, d = c + 1;
      indices.push(a, b, c, b, d, c);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();

  const mat = new THREE.MeshStandardNodeMaterial({
    vertexColors: true,
    map: detail.map,
    normalMap: detail.normal,
    normalScale: new THREE.Vector2(0.8, 0.8),
    roughness: 0.90,
    metalness: 0.01,
  });
  mat.name = 'stream bed';
  const mesh = new THREE.Mesh(geo, mat);
  mesh.receiveShadow = true;
  mesh.name = 'stream bed';
  return { mesh, mat };
}

/** Build smooth weathered mossy granite boulder clusters framing the spring, bends, cascades and beach mouth (1 draw call). */
function buildStreamBoulders(detail: { map: THREE.Texture; normal: THREE.Texture }): {
  mesh: THREE.Mesh;
  midRocks: { x: number; z: number; r: number }[];
  mat: THREE.MeshStandardNodeMaterial;
} {
  const parts: THREE.BufferGeometry[] = [];
  const midRocks: { x: number; z: number; r: number }[] = [];
  // Keep indexed high-subdivision icosahedron so vertex normals are smooth and natural, not flat-faceted.
  const baseGeo = new THREE.IcosahedronGeometry(1, 3);
  const granite = new THREE.Color(0x615d55);
  const warmStone = new THREE.Color(0x746d60);
  const moss = new THREE.Color(0x43592f);

  // [spline t, across fraction (-1..1), radius, heightScale]
  const placements: [number, number, number, number][] = [
    // Spring head boulder cluster (frames the upper source naturally)
    [0.01, 0.0, 1.35, 0.78],
    [0.03, -0.92, 1.12, 0.70],
    [0.04, 0.88, 1.04, 0.68],
    // Mid-stream cascade boulders (clearly break the surface to drive whitewater rapids foam)
    [0.21, 0.16, 0.62, 0.60],
    [0.44, -0.18, 0.72, 0.58],
    [0.58, 0.15, 0.58, 0.50],
    // Asymmetric bank clusters nestled into the natural waterline
    [0.14, -1.00, 0.84, 0.62],
    [0.27, 0.96, 0.98, 0.66],
    [0.30, 1.22, 0.58, 0.52],
    [0.48, -0.98, 0.90, 0.64],
    [0.54, 1.00, 0.86, 0.58],
    // Low weathered stones flanking the widened mouth inlet banks naturally
    [0.66, -1.04, 0.76, 0.50],
    [0.69, 1.02, 0.74, 0.48],
    [0.77, -1.08, 0.60, 0.42],
  ];

  placements.forEach(([t, across, rad, hScale], idx) => {
    const s = sampleStreamSpline(t);
    const rx = -s.tz, rz = s.tx;
    const bx = s.x + rx * across * s.w;
    const bz = s.z + rz * across * s.w;
    // Seat boulders firmly into the creek bed / waterline so their mossy tops stand naturally above water.
    const isMid = Math.abs(across) < 0.5;
    const by = isMid ? s.y - 0.10 : Math.max(s.y - 0.04, terrainMeshY(bx, bz) - 0.04);
    if (isMid && t > 0.06) midRocks.push({ x: bx, z: bz, r: rad });

    const g = baseGeo.clone();
    const pos = g.attributes.position as THREE.BufferAttribute;
    const uvAttr = new Float32Array(pos.count * 2);
    const col = new Float32Array(pos.count * 3);
    const c = new THREE.Color();

    const p1 = idx * 2.17 + 0.4;
    const p2 = idx * 3.71 + 1.9;
    const sx = 0.86 + 0.30 * hash2(idx + 1, 3.1);
    const sz = 0.86 + 0.30 * hash2(idx + 1, 7.7);

    for (let i = 0; i < pos.count; i++) {
      let vx = pos.getX(i), vy = pos.getY(i), vz = pos.getZ(i);
      // Smooth multi-frequency 3D organic sculpting (water-worn river granite, no jagged hash steps).
      const d1 = Math.sin(vx * 2.4 + p1) * Math.cos(vz * 2.2 - p2) * 0.14;
      const d2 = Math.cos(vy * 3.6 + vx * 2.8 + p2) * Math.sin(vz * 3.1 - p1) * 0.08;
      const d3 = Math.sin((vx + vy - vz) * 5.2 + p1) * 0.035;
      const radial = 0.92 + d1 + d2 + d3;
      // Gently flatten underside so stones sit naturally in gravel.
      const yFlat = vy < 0 ? vy * 0.62 : vy * (0.94 - 0.10 * vy);
      vx *= rad * radial * sx;
      vy = yFlat * rad * hScale * radial;
      vz *= rad * radial * sz;
      const wx = bx + vx, wy = by + vy, wz = bz + vz;
      pos.setXYZ(i, wx, wy, wz);
      uvAttr[i * 2] = (wx + wy) * 0.55;
      uvAttr[i * 2 + 1] = (wz + wy) * 0.55;

      const topFactor = Math.max(0, Math.min(1, (vy / Math.max(0.05, rad * hScale) - 0.18) * 1.45));
      const tone = 0.5 + 0.5 * Math.sin(wx * 1.7 + wz * 1.3 + idx);
      c.copy(granite).lerp(warmStone, tone * 0.35).lerp(moss, topFactor * 0.52);
      // Darken wet stone band near & below the water surface.
      const wetBand = smooth(s.y + 0.22, s.y - 0.02, wy);
      const wetDark = 1 - 0.46 * wetBand;
      col[i * 3] = c.r * wetDark;
      col[i * 3 + 1] = c.g * wetDark;
      col[i * 3 + 2] = c.b * wetDark;
    }
    g.setAttribute('uv', new THREE.Float32BufferAttribute(uvAttr, 2));
    g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    g.computeVertexNormals();
    parts.push(g);
  });
  baseGeo.dispose();

  const merged = mergeGeometries(parts)!;
  for (const g of parts) g.dispose();
  const mat = new THREE.MeshStandardNodeMaterial({
    vertexColors: true,
    map: detail.map,
    normalMap: detail.normal,
    normalScale: new THREE.Vector2(1.1, 1.1),
    roughness: 0.74,
    metalness: 0.02,
  });
  mat.name = 'stream boulders';
  const mesh = new THREE.Mesh(merged, mat);
  mesh.castShadow = mesh.receiveShadow = true;
  mesh.name = 'stream boulders';
  return { mesh, midRocks, mat };
}

export function buildStream(
  scene: THREE.Scene,
  waterNormalsTex: THREE.Texture,
  detail: { map: THREE.Texture; normal: THREE.Texture },
  notInMirror: THREE.Object3D[],
  csmMaterials: THREE.Material[],
): Stream {
  const waveTex = bakeWaveParticles();
  const waveNode = texture(waveTex);
  const waterNormals = texture(waterNormalsTex);
  const { mesh: bed, mat: bedMat } = buildStreamBed(detail);
  const { mesh: rocks, midRocks, mat: rockMat } = buildStreamBoulders(detail);
  csmMaterials.push(bedMat, rockMat);

  // ---- Subdivided stream ribbon (96 lengthwise × 24 crosswise, 1 draw call)
  const SEG_S = 96;
  const SEG_W = 24;
  const positions: number[] = [];
  const uvs: number[] = [];
  const flows: number[] = []; // vec4(flowSpeed, rapidsAmplitude, bankFade, mouthMix)
  const indices: number[] = [];

  let arcLen = 0;
  let prevX = STREAM_PTS[0][0], prevZ = STREAM_PTS[0][1];

  for (let is = 0; is <= SEG_S; is++) {
    const t = is / SEG_S;
    const s = sampleStreamSpline(t);
    if (is > 0) arcLen += Math.hypot(s.x - prevX, s.z - prevZ);
    prevX = s.x; prevZ = s.z;
    const rx = -s.tz, rz = s.tx;
    // Generous feather across the widened inlet (t = 0.56..0.96) so stream water merges seamlessly into the lake.
    const mouthMix = smooth(0.56, 0.90, t);
    const mouthFade = 1 - smooth(0.68, 0.98, t);
    const headFade = smooth(0.0, 0.06, t);
    const baseSpeed = (0.90 + Math.min(1.4, s.slope * 14.0)) * (1 - 0.40 * mouthMix);

    for (let iw = 0; iw <= SEG_W; iw++) {
      const u = iw / SEG_W;
      const across = (u - 0.5) * 2; // -1..+1
      const wx = s.x + rx * across * s.w * 1.04;
      const wz = s.z + rz * across * s.w * 1.04;
      // Follow the spline down the gully and settle flush over the calmed lake inlet at WATER_Y.
      const edgeCrown = Math.pow(across, 4) * 0.025 * (1 - mouthMix);
      const mouthLift = 0.018 * (1 - 0.6 * mouthMix);
      const wy = Math.max(WATER_Y + mouthLift, s.y + 0.03 * (1 - mouthMix) - edgeCrown);

      const bankFade = Math.max(0, 1 - Math.pow(Math.abs(across), 2.1)) * mouthFade * headFade;
      // Rapids amplitude spikes strictly near steep drops and mid-stream boulders (clamped >= 0 so Math.pow never NaNs!).
      let rockAmp = 0;
      for (const rk of midRocks) {
        const d = Math.hypot(wx - rk.x, wz - rk.z);
        const reach = rk.r * 0.45 + 1.85;
        if (d < reach) {
          const falloff = Math.max(0, 1 - Math.max(0, d - rk.r * 0.45) / 1.85);
          rockAmp = Math.max(rockAmp, Math.pow(falloff, 1.45));
        }
      }
      const rapidsAmp = Math.min(1.25, 0.14 + Math.max(0, s.slope - 0.05) * 6.0 + rockAmp * 1.05) * (1 - 0.75 * mouthMix);
      const speed = baseSpeed * (0.68 + 0.32 * (1 - across * across));

      positions.push(wx, wy, wz);
      // Isotropic metric UVs (so wave particles stay round, not stretched into wood grain).
      uvs.push(across * s.w * 0.42, arcLen * 0.42);
      flows.push(speed, rapidsAmp, bankFade, mouthMix);
    }
  }
  const stride = SEG_W + 1;
  for (let is = 0; is < SEG_S; is++) {
    for (let iw = 0; iw < SEG_W; iw++) {
      const a = is * stride + iw, b = a + 1, c = (is + 1) * stride + iw, d = c + 1;
      indices.push(a, b, c, b, d, c);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setAttribute('aFlow', new THREE.Float32BufferAttribute(flows, 4));
  geo.setIndex(indices);
  geo.computeVertexNormals();

  // ---- Clear flow-advected wave-particle TSL material (Uncharted 4 SIGGRAPH 2016)
  const uTime = uniform(0);
  const uWind = uniform(1);
  const uSunDir = uniform(new THREE.Vector3(0.5, 0.5, 0.5));
  const uSunCol = uniform(new THREE.Color(1, 0.9, 0.8));
  const uSkyCol = uniform(new THREE.Color(0.32, 0.46, 0.68));
  const uNight = uniform(0);

  const aFlow = attribute<'vec4'>('aFlow', 'vec4');
  const vFlow = varyingProperty('vec4', 'vStreamFlow');
  const vUv = varyingProperty('vec2', 'vStreamUv');
  const vWaveH = varyingProperty('float', 'vStreamH');

  const sampleFlowParticles = (st: N, speed: N, scale: number) => {
    const t0 = fract(uTime.mul(speed).mul(0.32)).toVar();
    const t1 = fract(t0.add(0.5)).toVar();
    const blend = abs(t0.mul(2).sub(1));
    const uv0 = vec2(st.x.mul(scale), st.y.mul(scale).sub(t0.mul(2.0)));
    const uv1 = vec2(st.x.mul(scale).add(0.37), st.y.mul(scale).sub(t1.mul(2.0)).add(0.51));
    const s0 = waveNode.sample(uv0).level(float(0));
    const s1 = waveNode.sample(uv1).level(float(0));
    return mix(s0, s1, blend);
  };

  const material = new THREE.NodeMaterial();
  material.transparent = true;
  // Soft-feathered creek edges & lake mouth must not depth-reject crestWater underneath.
  material.depthWrite = false;
  material.fog = false;
  // Hardware premultiplied-alpha blending (`src.rgb + dst.rgb * (1 - src.a)`) — zero `viewportTexture` copy!
  material.blending = THREE.CustomBlending;
  material.blendEquation = THREE.AddEquation;
  material.blendSrc = THREE.OneFactor;
  material.blendDst = THREE.OneMinusSrcAlphaFactor;
  material.blendSrcAlpha = THREE.OneFactor;
  material.blendDstAlpha = THREE.OneMinusSrcAlphaFactor;
  material.name = 'stream water';
  // Expose reflectivity & smoothness so Refined SSR reflects off the sloped stream surface (A1 follow-up).
  material.userData.reflectivity = float(0.55);
  material.userData.ssrRoughness = 0.08;

  material.positionNode = Fn(() => {
    const p = positionLocal.toVar();
    const st = uv().toVar();
    const fl = aFlow.toVar();
    const wp = sampleFlowParticles(st, fl.x, 0.85);
    const disp = wp.r.sub(0.5).mul(0.085).mul(fl.y).mul(fl.z);
    vFlow.assign(fl);
    vUv.assign(st);
    vWaveH.assign(disp);
    return vec3(p.x, p.y.add(disp), p.z);
  })();

  material.outputNode = Fn(() => {
    const fl = vFlow;
    const speed = fl.x;
    const rapids = fl.y;
    const bankFade = fl.z;
    const mouthMix = fl.w;
    const st = vUv;
    const edgeMask = smoothstep(0.0, 0.34, bankFade).toVar();

    // Dual-scale isotropic flow-advected wave-particle gradients + scrolling fine water ripples.
    const pCoarse = sampleFlowParticles(st, speed, 0.95).toVar();
    const pFine = sampleFlowParticles(st.mul(1.75).add(vec2(0.23, 0.67)), speed.mul(1.22), 1.4).toVar();
    const gC = pCoarse.gb.mul(2).sub(1);
    const gF = pFine.gb.mul(2).sub(1);
    const detScroll = vec2(st.x.mul(1.15), st.y.mul(1.15).sub(uTime.mul(speed).mul(0.85)));
    const detN = waterNormals.sample(detScroll).xy.mul(2).sub(1);

    const slopeScale = float(0.24).add(rapids.mul(0.36)).mul(float(1).sub(mouthMix.mul(0.45)));
    const Nn = normalize(vec3(
      gC.x.mul(0.40).add(gF.x.mul(0.26)).add(detN.x.mul(0.30)).mul(slopeScale),
      float(1),
      gC.y.mul(0.40).add(gF.y.mul(0.26)).add(detN.y.mul(0.30)).mul(slopeScale),
    )).toVar();

    const toEye = cameraPosition.sub(positionWorld);
    const viewDist = length(toEye).toVar();
    const V = toEye.div(max(viewDist, 1e-4)).toVar();
    const NdotV = max(dot(Nn, V), 0.001).toVar();

    // Zero-copy shallow Beer-Lambert creek tint matched to crestWater's shallow cyan-teal, clearing smoothly at mouth.
    const creekDepth = float(0.16).add(bankFade.mul(0.44)).mul(float(1).sub(mouthMix.mul(0.85))).toVar();
    const absorb = exp(creekDepth.negate().mul(vec3(0.95, 0.38, 0.20)));
    const bedTrans = exp(creekDepth.negate().mul(0.54)).toVar();
    const creekTint = mix(vec3(0.025, 0.105, 0.122), vec3(0.004, 0.015, 0.024), uNight);
    const bodyAdd = creekTint.mul(vec3(1).sub(absorb)).toVar();

    // Physically-matched HDR dusk/day sky reflection & Fresnel curve (matches crestWater's bright sky mirror so there
    // is zero grey-to-blue seam at the pond junction) + crisp wavelet sun sparkle.
    const R = reflect(V.negate(), Nn).toVar();
    const sunUp = smoothstep(-0.04, 0.18, uSunDir.y).mul(float(1).sub(uNight));
    const horiz = float(1).sub(clamp(R.y.mul(2.2), 0, 1)).toVar();
    const sunAlign = max(dot(R, uSunDir), 0).toVar();
    const zenithCol = uSkyCol.mul(1.65);
    const horizonCol = uSkyCol.mul(2.75).add(uSunCol.mul(1.45).mul(sunUp));
    const sunGlow = uSunCol.mul(pow(sunAlign, 8.0).mul(1.25).add(pow(sunAlign, 44.0).mul(2.1))).mul(sunUp);
    const skyRefl = mix(zenithCol, horizonCol, pow(horiz, 1.4)).add(sunGlow).toVar();

    const fresnel = clamp(float(0.04).add(float(0.96).mul(pow(float(1).sub(NdotV), 4.2))), 0, 1).toVar();
    const H = normalize(uSunDir.add(V));
    const NdotH = max(dot(Nn, H), 0);
    const sunSpec = uSunCol.mul(pow(NdotH, 280.0).mul(5.0).add(pow(NdotH, 54.0).mul(0.28))).mul(smoothstep(-0.03, 0.08, uSunDir.y));
    // As mouthMix rises, crestWater underneath takes over planar reflection & absorption, so fade stream refl smoothly.
    const reflW = clamp(fresnel.mul(edgeMask).mul(float(1).sub(mouthMix.mul(0.75))), 0, 1).toVar();
    // Subtle animated shallow caustics shimmering across the sunlit creek bed so caustics don't abruptly start at the pond.
    const cw1 = fxNoise(vec2(st.x.mul(3.8), st.y.mul(3.8).sub(uTime.mul(speed).mul(1.6))));
    const cw2 = fxNoise(vec2(st.x.mul(5.4).add(1.3), st.y.mul(5.4).sub(uTime.mul(speed).mul(2.1))));
    const creekCaust = pow(float(1).sub(clamp(abs(cw1.sub(cw2)).mul(2.3), 0, 1)), 4.5)
      .mul(uSunCol).mul(sunUp).mul(0.16).mul(edgeMask).mul(float(1).sub(mouthMix.mul(0.85)));
    const waterAdd = bodyAdd.mul(float(1).sub(reflW)).add(skyRefl.mul(reflW)).add(creekCaust)
      .add(sunSpec.mul(edgeMask).mul(float(1).sub(mouthMix.mul(0.45)))).toVar();

    // Lacy whitewater rapids foam around boulders/drops + delicate outgoing current streaks fanning into the pond.
    const strain = pCoarse.a.mul(0.55).add(pFine.a.mul(0.55));
    const fNoise = fxNoise(vec2(st.x.mul(5.2), st.y.mul(5.2).sub(uTime.mul(speed).mul(2.5))));
    const rapidsEnergy = strain.mul(rapids.mul(1.05)).add(fNoise.mul(0.32)).add(max(vWaveH, 0).mul(3.2));
    const rapidsFoam = smoothstep(0.72, 1.15, rapidsEnergy)
      .mul(smoothstep(0.20, 0.68, rapids))
      .mul(edgeMask);
    // Subtle frothy outflow plume right where the creek meets the still pond (mouthMix 0.3..0.85).
    const plumeEnv = smoothstep(0.25, 0.58, mouthMix).mul(float(1).sub(smoothstep(0.65, 0.96, mouthMix))).mul(edgeMask);
    const plumeStreak = smoothstep(0.54, 0.84, fNoise.mul(0.65).add(strain.mul(0.45))).mul(plumeEnv).mul(0.42);
    const foam = clamp(max(rapidsFoam.mul(0.78), plumeStreak).mul(float(0.88).add(uWind.mul(0.12))), 0, 1).toVar();
    const foamNdotL = clamp(dot(Nn, uSunDir).mul(0.5).add(0.5), 0.25, 1.0);
    const foamCol = mix(
      vec3(0.92, 0.96, 0.98).mul(uSunCol.mul(foamNdotL.mul(0.68)).add(uSkyCol.mul(0.52)).add(vec3(0.14))),
      vec3(0.09, 0.13, 0.18),
      uNight,
    );

    const finalAdd = waterAdd.mul(float(1).sub(foam)).add(foamCol.mul(foam)).mul(edgeMask).toVar();
    const bedVis = bedTrans.mul(float(1).sub(reflW)).mul(float(1).sub(foam));
    const outAlpha = clamp(float(1).sub(bedVis), 0, 1).mul(edgeMask);
    return vec4(finalAdd, outAlpha);
  })();

  const mesh = new THREE.Mesh(geo, material);
  mesh.layers.set(TRANSMISSIVE);
  mesh.renderOrder = 3; // draws after crestWater (renderOrder = 2) so the feathered mouth blends smoothly over lake waves
  mesh.name = 'stream water';
  notInMirror.push(mesh);

  const group = new THREE.Group();
  group.name = 'stream';
  group.add(bed, mesh, rocks);
  scene.add(group);

  return {
    group,
    mesh,
    bed,
    rocks,
    setEnabled(on) {
      group.visible = on;
    },
    update(time, wind, sunDir, sunColor, night) {
      if (!group.visible) return;
      uTime.value = time;
      uWind.value = wind;
      uSunDir.value.copy(sunDir);
      uSunCol.value.copy(sunColor);
      uNight.value = night;
      uSkyCol.value.setRGB(0.45, 0.62, 0.85).multiplyScalar(1 - 0.85 * night);
    },
    dispose() {
      geo.dispose();
      material.dispose();
      waveTex.dispose();
      bed.geometry.dispose();
      bedMat.dispose();
      rocks.geometry.dispose();
      rockMat.dispose();
    },
  };
}
