/**
 * Mountain stream & rapids feeding the lake (Nature plan Batch A5, after Uncharted 4 SIGGRAPH 2016):
 *
 *  - **Sculpted creek-bed & mossy bank mesh** (`1` draw call): conforms to `heightAt` along its outer skirt and
 *    carves a 0.42 m-deep pebbled gully beneath the water so the creek sits naturally inside earthen/rocky banks
 *    regardless of the main terrain's 5 m grid spacing.
 *  - **Baked 128² tileable Yuksel wave-particle texture** (height in `.r`, analytic gradients in `.gb`, crest strain
 *    in `.a`), advected along the winding creek via two half-period cross-faded flow phases on a single subdivided
 *    water ribbon (`1` draw call) that feathers smoothly into the lake shoreline.
 *  - **Clear refractive creek shading:** `viewportSharedTexture` refracting the pebbled bed underneath, Beer-Lambert
 *    shallow tint, crisp sunset-sky/sun specular sparkle, and lacy whitewater rapids foam concentrated around drops
 *    and mid-stream boulders.
 *  - **Merged mossy granite boulder clusters** (`1` draw call) framing the spring, bends, cascades and beach mouth.
 *  - **Sloped-water SSR (A1 follow-up):** placed on layer `TRANSMISSIVE` with `userData.reflectivity` and
 *    `userData.ssrRoughness` so Refined SSR traces across the sloped creek while probes and mirrors skip it.
 */
import * as THREE from 'three/webgpu';
import {
  abs, attribute, cameraPosition, clamp, dot, exp, float, Fn, fract, length, max, mix, normalize, positionLocal,
  positionWorld, pow, screenUV, smoothstep, texture, uniform, uv, varyingProperty, vec2, vec3, vec4,
  viewportSharedTexture,
} from 'three/tsl';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { fxNoise } from './shaderfx';
import { hash2 } from './tex';
import { heightAt, STREAM_PTS, TRANSMISSIVE, WATER_Y } from './world';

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

/** Smoothly sample the stream centreline Catmull-Rom spline at `t ∈ [0, 1]`. */
function sampleSpline(t: number): { x: number; z: number; y: number; w: number; tx: number; tz: number; slope: number } {
  const n = STREAM_PTS.length - 1;
  const f = Math.max(0, Math.min(n - 1e-5, t * n));
  const i = Math.floor(f);
  const u = f - i;
  const p = (idx: number) => STREAM_PTS[Math.max(0, Math.min(n, idx))];
  const p0 = p(i - 1), p1 = p(i), p2 = p(i + 1), p3 = p(i + 2);
  const cr = (k: number) => {
    const a = p0[k], b = p1[k], c = p2[k], d = p3[k];
    return 0.5 * ((2 * b) + (-a + c) * u + (2 * a - 5 * b + 4 * c - d) * u * u + (-a + 3 * b - 3 * c + d) * u * u * u);
  };
  const dcr = (k: number) => {
    const a = p0[k], b = p1[k], c = p2[k], d = p3[k];
    return 0.5 * ((-a + c) + 2 * (2 * a - 5 * b + 4 * c - d) * u + 3 * (-a + 3 * b - 3 * c + d) * u * u);
  };
  const x = cr(0), z = cr(1), y = cr(2), w = cr(3);
  const dx = dcr(0), dz = dcr(1), dy = dcr(2);
  const len = Math.max(1e-4, Math.hypot(dx, dz));
  return { x, z, y, w, tx: dx / len, tz: dz / len, slope: Math.max(0, -dy / len) };
}

/** Build a sculpted pebbled creek bed & mossy bank rim that sits naturally inside the surrounding terrain. */
function buildStreamBed(): { mesh: THREE.Mesh; mat: THREE.MeshStandardNodeMaterial } {
  const SEG_S = 84;
  const SEG_W = 20;
  const positions: number[] = [];
  const colors: number[] = [];
  const indices: number[] = [];

  const pebbleDark = new THREE.Color(0x282620);
  const wetGravel = new THREE.Color(0x494437);
  const wetBank = new THREE.Color(0x4f4938);
  const grassBank = new THREE.Color(0x4e642d);
  const beachSand = new THREE.Color(0x8e8362);
  const col = new THREE.Color();

  for (let is = 0; is <= SEG_S; is++) {
    // End the sculpted earthen bed cleanly at the dry shoreline (t = 0.78) so no rectangular apron sticks into the lake.
    const uS = is / SEG_S;
    const t = uS * 0.78;
    const s = sampleSpline(t);
    const rx = -s.tz, rz = s.tx;
    // Skirt extends past the water width (2.25× halfWidth) to meet the hillside seamlessly.
    const totalHalfW = s.w * 2.25;
    for (let iw = 0; iw <= SEG_W; iw++) {
      const u = iw / SEG_W;
      const across = (u - 0.5) * 2; // -1..+1 across total bank-to-bank skirt
      const a = Math.abs(across);
      const wx = s.x + rx * across * totalHalfW;
      const wz = s.z + rz * across * totalHalfW;
      const terrY = heightAt(wx, wz);

      // Wide pebbled trough (|a| < 0.56) so bed edges stay cleanly outside the water ribbon;
      // berms taper away before the beach (uS > 0.75) and tuck deep underground at the shoreline.
      const inWater = Math.max(0, Math.min(1, (0.58 - a) / 0.16));
      const inRim = Math.max(0, Math.min(1, (0.88 - a) / 0.28));
      const bermFade = uS > 0.72 ? Math.max(0, 1 - (uS - 0.72) / 0.28) : 1;
      const wobble = (hash2(is * 3 + 7, iw * 5 + 11) - 0.5) * 0.04;
      const bedY = s.y - 0.34 * inWater + 0.12 * bermFade * (1 - inWater) * inRim + wobble;
      const mouthBlend = uS > 0.80 ? Math.min(1, (uS - 0.80) / 0.20) : 0;
      const headBlend = uS < 0.05 ? 1 - uS / 0.05 : 0;
      const edgeTuck = a > 0.80 ? (a - 0.80) / 0.20 : 0;
      const blendToTerr = Math.min(1, Math.max(edgeTuck, mouthBlend, headBlend));
      const wy = bedY * (1 - blendToTerr) + (terrY - 0.14 * edgeTuck - 0.55 * mouthBlend) * blendToTerr;

      positions.push(wx, wy, wz);
      const speck = 0.84 + 0.32 * hash2(Math.round(wx * 4), Math.round(wz * 4));
      if (a < 0.48) col.copy(pebbleDark).lerp(wetGravel, (a / 0.48) * 0.65);
      else if (a < 0.74) col.copy(wetGravel).lerp(wetBank, (a - 0.48) / 0.26);
      else col.copy(wetBank).lerp(grassBank, Math.min(1, (a - 0.74) / 0.22));
      if (uS > 0.70) col.lerp(beachSand, Math.min(1, (uS - 0.70) / 0.30));
      colors.push(col.r * speck, col.g * speck, col.b * speck);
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
  geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();

  const mat = new THREE.MeshStandardNodeMaterial({ vertexColors: true, roughness: 0.85, metalness: 0.02 });
  mat.name = 'stream bed';
  const mesh = new THREE.Mesh(geo, mat);
  mesh.receiveShadow = true;
  mesh.name = 'stream bed';
  return { mesh, mat };
}

/** Build mossy granite boulder clusters along the spring, banks and mid-stream drops (merged into 1 draw call). */
function buildStreamBoulders(): { mesh: THREE.Mesh; midRocks: { x: number; z: number; r: number }[]; mat: THREE.MeshStandardNodeMaterial } {
  const parts: THREE.BufferGeometry[] = [];
  const midRocks: { x: number; z: number; r: number }[] = [];
  const baseGeo = new THREE.IcosahedronGeometry(1, 2);
  const granite = new THREE.Color(0x5a5750);
  const moss = new THREE.Color(0x3f542d);

  // [spline t, across fraction (-1..1), radius, heightScale]
  const placements: [number, number, number, number][] = [
    // Spring head boulder cluster (hides the stream's upper source naturally)
    [0.01, 0.0, 1.35, 0.85],
    [0.03, -0.88, 1.15, 0.75],
    [0.04, 0.85, 1.05, 0.72],
    // Mid-stream cascade boulders (drive whitewater rapids foam)
    [0.20, 0.14, 0.62, 0.56],
    [0.42, -0.18, 0.74, 0.54],
    [0.64, 0.16, 0.66, 0.50],
    [0.78, -0.22, 0.58, 0.46],
    // Organic bank clusters along bends & beach mouth
    [0.14, -1.02, 0.88, 0.60],
    [0.26, 0.96, 1.08, 0.66],
    [0.29, 1.18, 0.62, 0.50],
    [0.46, -1.04, 0.96, 0.62],
    [0.52, 1.02, 0.92, 0.58],
    [0.68, -0.98, 0.84, 0.54],
    [0.74, 1.06, 0.90, 0.56],
    [0.85, -1.08, 0.76, 0.48],
    [0.87, 1.02, 0.72, 0.46],
  ];

  placements.forEach(([t, across, rad, hScale], idx) => {
    const s = sampleSpline(t);
    const rx = -s.tz, rz = s.tx;
    const bx = s.x + rx * across * s.w;
    const bz = s.z + rz * across * s.w;
    // Embed rocks solidly into the creek bed / bank so none ever hover.
    const by = s.y - (Math.abs(across) < 0.5 ? 0.24 : 0.08);
    if (Math.abs(across) < 0.5 && t > 0.06) midRocks.push({ x: bx, z: bz, r: rad });

    const g = baseGeo.index ? baseGeo.toNonIndexed() : baseGeo.clone();
    const pos = g.attributes.position as THREE.BufferAttribute;
    const col = new Float32Array(pos.count * 3);
    const c = new THREE.Color();
    for (let i = 0; i < pos.count; i++) {
      let vx = pos.getX(i), vy = pos.getY(i), vz = pos.getZ(i);
      const n = 0.80 + 0.36 * hash2(Math.round(vx * 5 + idx * 17), Math.round(vz * 5 + vy * 7));
      vx *= rad * n * (0.88 + 0.28 * hash2(idx, 3));
      vy *= rad * hScale * n;
      vz *= rad * n * (0.88 + 0.28 * hash2(idx, 7));
      pos.setXYZ(i, bx + vx, by + vy, bz + vz);
      const mossMix = Math.max(0, Math.min(1, (vy / (rad * hScale) - 0.15) * 1.4));
      c.copy(granite).lerp(moss, mossMix * 0.65);
      // Darken wet stone band near & below the water surface.
      const wetDark = by + vy < s.y + 0.14 ? 0.52 : 1.0;
      col[i * 3] = c.r * wetDark;
      col[i * 3 + 1] = c.g * wetDark;
      col[i * 3 + 2] = c.b * wetDark;
    }
    g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    g.deleteAttribute('uv');
    g.computeVertexNormals();
    parts.push(g);
  });
  baseGeo.dispose();

  const merged = mergeGeometries(parts)!;
  for (const g of parts) g.dispose();
  const mat = new THREE.MeshStandardNodeMaterial({ vertexColors: true, roughness: 0.72, metalness: 0.02 });
  mat.name = 'stream boulders';
  const mesh = new THREE.Mesh(merged, mat);
  mesh.castShadow = mesh.receiveShadow = true;
  mesh.name = 'stream boulders';
  return { mesh, midRocks, mat };
}

export function buildStream(
  scene: THREE.Scene,
  waterNormalsTex: THREE.Texture,
  notInMirror: THREE.Object3D[],
  csmMaterials: THREE.Material[],
): Stream {
  const waveTex = bakeWaveParticles();
  const waveNode = texture(waveTex);
  const waterNormals = texture(waterNormalsTex);
  const { mesh: bed, mat: bedMat } = buildStreamBed();
  const { mesh: rocks, midRocks, mat: rockMat } = buildStreamBoulders();
  csmMaterials.push(bedMat, rockMat);

  // ---- Subdivided stream ribbon (88 lengthwise × 20 crosswise, 1 draw call)
  const SEG_S = 88;
  const SEG_W = 20;
  const positions: number[] = [];
  const uvs: number[] = [];
  const flows: number[] = []; // (flowSpeed, rapidsAmplitude, bankFade)
  const indices: number[] = [];

  let arcLen = 0;
  let prevX = STREAM_PTS[0][0], prevZ = STREAM_PTS[0][1];

  for (let is = 0; is <= SEG_S; is++) {
    const t = is / SEG_S;
    const s = sampleSpline(t);
    if (is > 0) arcLen += Math.hypot(s.x - prevX, s.z - prevZ);
    prevX = s.x; prevZ = s.z;
    const rx = -s.tz, rz = s.tx;
    // Feather out smoothly over the final 16% at the beach mouth so there is NEVER a hard rectangular edge in the lake.
    const mouthFade = t > 0.82 ? Math.max(0, 1 - (t - 0.82) / 0.18) : 1;
    const headFade = t < 0.06 ? t / 0.06 : 1;
    const baseSpeed = 0.85 + Math.min(1.5, s.slope * 15.0);

    for (let iw = 0; iw <= SEG_W; iw++) {
      const u = iw / SEG_W;
      const across = (u - 0.5) * 2; // -1..+1
      const wx = s.x + rx * across * s.w * 1.05;
      const wz = s.z + rz * across * s.w * 1.05;
      // Keep water surface safely above terrain & carved bed everywhere along the slope.
      const wy = Math.max(WATER_Y + 0.01, s.y + 0.05 - across * across * across * across * 0.04);

      const bankFade = Math.max(0, 1 - Math.pow(Math.abs(across), 2.4)) * mouthFade * headFade;
      // Rapids amplitude spikes strictly near steep drops and mid-stream boulders.
      let rockAmp = 0;
      for (const rk of midRocks) {
        const d = Math.hypot(wx - rk.x, wz - rk.z);
        if (d < rk.r + 1.9) {
          rockAmp = Math.max(rockAmp, Math.pow(1 - Math.max(0, (d - rk.r * 0.5) / 1.9), 1.4));
        }
      }
      const rapidsAmp = Math.min(1.25, 0.14 + Math.max(0, s.slope - 0.05) * 6.5 + rockAmp * 1.05) * mouthFade;
      const speed = baseSpeed * (0.65 + 0.35 * (1 - across * across));

      positions.push(wx, wy, wz);
      // Isotropic metric UVs (so wave particles stay round, not stretched into wood grain).
      uvs.push(across * s.w * 0.42, arcLen * 0.42);
      flows.push(speed, rapidsAmp, bankFade);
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
  geo.setAttribute('aFlow', new THREE.Float32BufferAttribute(flows, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();

  // ---- Clear flow-advected wave-particle TSL material (Uncharted 4 SIGGRAPH 2016)
  const uTime = uniform(0);
  const uWind = uniform(1);
  const uSunDir = uniform(new THREE.Vector3(0.5, 0.5, 0.5));
  const uSunCol = uniform(new THREE.Color(1, 0.9, 0.8));
  const uSkyCol = uniform(new THREE.Color(0.32, 0.46, 0.68));
  const uNight = uniform(0);

  const aFlow = attribute<'vec3'>('aFlow', 'vec3');
  const vFlow = varyingProperty('vec3', 'vStreamFlow');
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
  material.name = 'stream water';
  // Expose reflectivity & smoothness so Refined SSR reflects off the sloped stream surface (A1 follow-up).
  material.userData.reflectivity = float(0.55);
  material.userData.ssrRoughness = 0.08;

  material.positionNode = Fn(() => {
    const p = positionLocal.toVar();
    const st = uv().toVar();
    const fl = aFlow.toVar();
    const wp = sampleFlowParticles(st, fl.x, 0.85);
    const disp = wp.r.sub(0.5).mul(0.11).mul(fl.y).mul(fl.z);
    vFlow.assign(fl);
    vUv.assign(st);
    vWaveH.assign(disp);
    return vec3(p.x, p.y.add(disp), p.z);
  })();

  material.colorNode = Fn(() => {
    const fl = vFlow;
    const speed = fl.x;
    const rapids = fl.y;
    const bankFade = fl.z;
    const st = vUv;

    // Dual-scale isotropic flow-advected wave-particle gradients + scrolling fine water ripples.
    const pCoarse = sampleFlowParticles(st, speed, 0.95).toVar();
    const pFine = sampleFlowParticles(st.mul(1.75).add(vec2(0.23, 0.67)), speed.mul(1.22), 1.4).toVar();
    const gC = pCoarse.gb.mul(2).sub(1);
    const gF = pFine.gb.mul(2).sub(1);
    const detScroll = vec2(st.x.mul(1.1), st.y.mul(1.1).sub(uTime.mul(speed).mul(0.8)));
    const detN = waterNormals.sample(detScroll).xy.mul(2).sub(1);

    const slopeScale = float(0.32).add(rapids.mul(0.38));
    const Nn = normalize(vec3(
      gC.x.mul(0.42).add(gF.x.mul(0.26)).add(detN.x.mul(0.28)).mul(slopeScale),
      float(1),
      gC.y.mul(0.42).add(gF.y.mul(0.26)).add(detN.y.mul(0.28)).mul(slopeScale),
    )).toVar();

    const toEye = cameraPosition.sub(positionWorld);
    const viewDist = length(toEye).toVar();
    const V = toEye.div(max(viewDist, 1e-4)).toVar();
    const NdotV = max(dot(Nn, V), 0.001).toVar();

    // Clear refractive creek water matching the lake's rich emerald-teal palette over the dark pebbled bed.
    const refrUv = clamp(screenUV.add(Nn.xz.mul(0.018).mul(bankFade)), 0.002, 0.998);
    const behind = viewportSharedTexture(refrUv).rgb.toVar();
    const creekDepth = float(0.65).add(bankFade.mul(0.95));
    const absorb = exp(creekDepth.negate().mul(vec3(1.55, 0.62, 0.38)));
    const creekTint = mix(vec3(0.012, 0.058, 0.072), vec3(0.002, 0.009, 0.015), uNight);
    const under = mix(creekTint, behind.mul(0.55), absorb).toVar();

    // Fresnel dusk-sky reflection + tight sparkling wavelet sun glints.
    const fresnel = clamp(float(0.02).add(float(0.45).mul(pow(float(1).sub(NdotV), 4.5))), 0, 1).toVar();
    const skyRefl = mix(uSkyCol.mul(0.24), uSkyCol.mul(0.52).add(uSunCol.mul(0.10)), clamp(Nn.y, 0, 1));
    const H = normalize(uSunDir.add(V));
    const NdotH = max(dot(Nn, H), 0);
    const sunSpec = uSunCol.mul(pow(NdotH, 280.0).mul(3.8).add(pow(NdotH, 110.0).mul(0.10))).mul(smoothstep(-0.03, 0.08, uSunDir.y));
    const waterRgb = mix(under, skyRefl, clamp(fresnel.mul(bankFade), 0, 1)).add(sunSpec.mul(bankFade)).toVar();

    // Lacy whitewater rapids foam strictly around boulders & drops (leaving clear dark water between ripples).
    const strain = pCoarse.a.mul(0.55).add(pFine.a.mul(0.55));
    const fNoise = fxNoise(vec2(st.x.mul(4.8), st.y.mul(4.8).sub(uTime.mul(speed).mul(2.4))));
    const rapidsEnergy = strain.mul(rapids.mul(1.05)).add(fNoise.mul(0.32)).add(max(vWaveH, 0).mul(3.0));
    const foamMask = smoothstep(0.78, 1.22, rapidsEnergy)
      .mul(smoothstep(0.28, 0.78, rapids))
      .mul(bankFade);
    const foamCol = mix(vec3(0.78, 0.85, 0.88).mul(uSunCol.mul(0.42).add(uSkyCol.mul(0.45))), vec3(0.07, 0.11, 0.15), uNight);
    return mix(waterRgb, foamCol, clamp(foamMask.mul(0.78).mul(float(0.88).add(uWind.mul(0.12))), 0, 1));
  })();

  material.opacityNode = Fn(() => smoothstep(0.0, 0.28, vFlow.z))();

  const mesh = new THREE.Mesh(geo, material);
  mesh.layers.set(TRANSMISSIVE);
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
      uSkyCol.value.setRGB(0.30, 0.44, 0.65).multiplyScalar(1 - 0.85 * night);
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
