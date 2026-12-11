/**
 * Mountain stream & rapids feeding the lake (Nature plan Batch A5, after Uncharted 4 SIGGRAPH 2016):
 *
 *  - **Baked 128² tileable wave-particle texture** (Yuksel radial wave-particle kernels: height in `.r`, analytic
 *    normal gradients in `.gb`, local crest strain in `.a`).
 *  - **Single subdivided stream strip** (`1` draw call, ~3.2k tris) following the carved creek channel from the
 *    eastern hillside spring down into the lake shore, carrying per-vertex `(flowSpeed, rapidsAmplitude, bankFade)`
 *    derived from spline slope and boulder proximity.
 *  - **Two-phase flow-map advection** (`phase0 = fract(t)`, `phase1 = fract(t + 0.5)`, triangle-wave cross-fade) in
 *    both vertex displacement and dual-scale fragment normals, with `viewportSharedTexture` bed refraction,
 *    Beer-Lambert creek tint, churning whitewater rapids foam, and Fresnel sky/sun reflection.
 *  - **14 mossy granite boulders** along banks & mid-stream drops (merged into `1` draw call).
 *  - **SSR on sloped water (A1 follow-up):** placed on layer `TRANSMISSIVE` with `userData.reflectivity` so the
 *    normals/reflectivity pre-pass includes the sloped stream for Refined SSR while probes, shadow maps and the
 *    lake's mirror skip it cleanly.
 */
import * as THREE from 'three/webgpu';
import {
  abs, attribute, cameraPosition, clamp, dot, exp, float, Fn, fract, length, max, mix, normalize, positionLocal,
  positionWorld, pow, screenUV, smoothstep, texture, uniform, uv, varyingProperty, vec2, vec3, vec4,
  viewportSharedTexture,
} from 'three/tsl';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { hash2 } from './tex';
import { STREAM_PTS, TRANSMISSIVE, WATER_Y } from './world';

/** TSL node graphs here mix many node types; typed loosely, checked by building them (both backends). */
type N = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export interface Stream {
  group: THREE.Group;
  mesh: THREE.Mesh;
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

  // Superpose 96 deterministic radial wave-particle kernels with toroidal wrapping so it tiles seamlessly.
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
    // Crest strain: high crests + steep slopes foam first.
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

/** Build river boulders along the banks and mid-stream rapids (merged into 1 draw call). */
function buildStreamBoulders(): { mesh: THREE.Mesh; midRocks: { x: number; z: number; r: number }[]; mat: THREE.MeshStandardNodeMaterial } {
  const parts: THREE.BufferGeometry[] = [];
  const midRocks: { x: number; z: number; r: number }[] = [];
  const baseGeo = new THREE.IcosahedronGeometry(1, 2);
  const granite = new THREE.Color(0x5d5b56);
  const moss = new THREE.Color(0x435732);

  // 4 mid-stream boulders (create whitewater rapids wakes) + 10 bank rocks framing the creek.
  const placements: [number, number, number, number][] = [
    // [spline t, across fraction (-1..1), radius, heightScale]
    [0.18, 0.08, 0.72, 0.62],
    [0.42, -0.18, 0.85, 0.58],
    [0.64, 0.15, 0.78, 0.55],
    [0.80, -0.22, 0.68, 0.52],
    // Bank rocks
    [0.04, -0.95, 1.15, 0.75],
    [0.07, 0.92, 1.05, 0.70],
    [0.24, -1.08, 0.95, 0.65],
    [0.32, 1.05, 1.10, 0.68],
    [0.50, -1.05, 0.90, 0.62],
    [0.55, 1.12, 1.18, 0.72],
    [0.72, -1.02, 0.88, 0.58],
    [0.77, 1.04, 0.96, 0.64],
    [0.88, -1.08, 0.82, 0.55],
    [0.91, 1.05, 0.86, 0.52],
  ];

  placements.forEach(([t, across, rad, hScale], idx) => {
    const s = sampleSpline(t);
    const rx = -s.tz, rz = s.tx; // across-stream right vector
    const bx = s.x + rx * across * s.w;
    const bz = s.z + rz * across * s.w;
    const by = s.y - 0.18;
    if (Math.abs(across) < 0.5) midRocks.push({ x: bx, z: bz, r: rad });

    const g = baseGeo.clone().toNonIndexed();
    const pos = g.attributes.position as THREE.BufferAttribute;
    const col = new Float32Array(pos.count * 3);
    const c = new THREE.Color();
    for (let i = 0; i < pos.count; i++) {
      let vx = pos.getX(i), vy = pos.getY(i), vz = pos.getZ(i);
      // Organic angular rock displacement
      const n = 0.82 + 0.34 * hash2(Math.round(vx * 5 + idx * 17), Math.round(vz * 5 + vy * 7));
      vx *= rad * n * (0.9 + 0.25 * hash2(idx, 3));
      vy *= rad * hScale * n;
      vz *= rad * n * (0.9 + 0.25 * hash2(idx, 7));
      pos.setXYZ(i, bx + vx, by + vy, bz + vz);
      // Wet darkened stone near waterline, mossy top.
      const mossMix = Math.max(0, Math.min(1, (vy / (rad * hScale) - 0.15) * 1.4));
      c.copy(granite).lerp(moss, mossMix * 0.65);
      const wetDark = by + vy < s.y + 0.12 ? 0.62 : 1.0;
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
  const { mesh: rocks, midRocks, mat: rockMat } = buildStreamBoulders();
  csmMaterials.push(rockMat);

  // ---- Subdivided stream ribbon (80 lengthwise × 20 crosswise = 3,200 tris, 1 draw call)
  const SEG_S = 80;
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
    // Mouth fade into the lake surface over the last 10% so the stream meets WATER_Y seamlessly.
    const mouthFade = t > 0.9 ? 1 - (t - 0.9) / 0.1 : 1;
    const headFade = t < 0.06 ? t / 0.06 : 1;
    const baseSpeed = 0.75 + Math.min(1.6, s.slope * 18.0);

    for (let iw = 0; iw <= SEG_W; iw++) {
      const u = iw / SEG_W; // 0..1 across stream
      const across = (u - 0.5) * 2; // -1..+1
      const wx = s.x + rx * across * s.w;
      const wz = s.z + rz * across * s.w;
      // Tuck stream edges slightly below bank level so there is no floating water ribbon.
      const edgeDip = across * across * across * across * 0.08;
      const wy = Math.max(WATER_Y + 0.015, s.y - edgeDip);

      const bankFade = Math.max(0, 1 - Math.pow(Math.abs(across), 3.0)) * mouthFade * headFade;
      // Compute rapids amplitude from local slope + proximity to mid-stream boulders (Uncharted 4 amplitude map).
      let rockAmp = 0;
      for (const rk of midRocks) {
        const d = Math.hypot(wx - rk.x, wz - rk.z);
        if (d < rk.r + 2.6) {
          rockAmp = Math.max(rockAmp, 1 - Math.max(0, (d - rk.r * 0.6) / 2.6));
        }
      }
      const rapidsAmp = Math.min(1.35, 0.25 + s.slope * 9.0 + rockAmp * 0.95) * mouthFade;
      const speed = baseSpeed * (0.68 + 0.32 * (1 - across * across));

      positions.push(wx, wy, wz);
      uvs.push(u, arcLen * 0.32);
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

  // ---- Two-phase flow-advected wave-particle TSL material (Uncharted 4 SIGGRAPH 2016)
  const uTime = uniform(0);
  const uWind = uniform(1);
  const uSunDir = uniform(new THREE.Vector3(0.5, 0.5, 0.5));
  const uSunCol = uniform(new THREE.Color(1, 0.9, 0.8));
  const uSkyCol = uniform(new THREE.Color(0.45, 0.62, 0.85));
  const uNight = uniform(0);

  const aFlow = attribute<'vec3'>('aFlow', 'vec3');
  const vFlow = varyingProperty('vec3', 'vStreamFlow');
  const vUv = varyingProperty('vec2', 'vStreamUv');
  const vWaveH = varyingProperty('float', 'vStreamH');

  const sampleFlowParticles = (st: N, speed: N, scale: number) => {
    const t0 = fract(uTime.mul(speed).mul(0.36)).toVar();
    const t1 = fract(t0.add(0.5)).toVar();
    const blend = abs(t0.mul(2).sub(1));
    // Advect upstream coordinates along flow (-v) across two half-period phases and cross-fade.
    const uv0 = vec2(st.x.mul(scale), st.y.mul(scale).sub(t0.mul(2.2)));
    const uv1 = vec2(st.x.mul(scale).add(0.37), st.y.mul(scale).sub(t1.mul(2.2)).add(0.51));
    const s0 = waveNode.sample(uv0).level(float(0));
    const s1 = waveNode.sample(uv1).level(float(0));
    return mix(s0, s1, blend);
  };

  const material = new THREE.NodeMaterial();
  material.transparent = true;
  material.depthWrite = true;
  material.fog = false;
  material.name = 'stream water';
  // Expose reflectivity & smoothness so Refined SSR reflects off the sloped stream surface (A1 follow-up).
  material.userData.reflectivity = float(0.55);
  material.userData.ssrRoughness = 0.08;

  material.positionNode = Fn(() => {
    const p = positionLocal.toVar();
    const st = uv().toVar();
    const fl = aFlow.toVar();
    const wp = sampleFlowParticles(st, fl.x, 1.35);
    const disp = wp.r.sub(0.5).mul(0.14).mul(fl.y).mul(fl.z);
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

    // Two-scale flow-advected wave-particle gradients + scrolling fine normal map.
    const pCoarse = sampleFlowParticles(st, speed, 1.4).toVar();
    const pFine = sampleFlowParticles(st.mul(1.9).add(vec2(0.23, 0.67)), speed.mul(1.25), 1.8).toVar();
    const gC = pCoarse.gb.mul(2).sub(1);
    const gF = pFine.gb.mul(2).sub(1);
    const detScroll = vec2(st.x.mul(2.2), st.y.mul(1.6).sub(uTime.mul(speed).mul(0.75)));
    const detN = waterNormals.sample(detScroll).xy.mul(2).sub(1);

    const slopeScale = float(0.35).add(rapids.mul(0.45));
    const Nn = normalize(vec3(
      gC.x.mul(0.45).add(gF.x.mul(0.28)).add(detN.x.mul(0.22)).mul(slopeScale),
      float(1),
      gC.y.mul(0.45).add(gF.y.mul(0.28)).add(detN.y.mul(0.22)).mul(slopeScale),
    )).toVar();

    const toEye = cameraPosition.sub(positionWorld);
    const viewDist = length(toEye).toVar();
    const V = toEye.div(max(viewDist, 1e-4)).toVar();
    const NdotV = max(dot(Nn, V), 0.001).toVar();

    // Scene refraction + shallow creek Beer-Lambert tint.
    const refrUv = clamp(screenUV.add(Nn.xz.mul(0.028).mul(bankFade)), 0.002, 0.998);
    const behind = viewportSharedTexture(refrUv).rgb.toVar();
    const creekDepth = float(0.18).add(bankFade.mul(0.48));
    const absorb = exp(creekDepth.negate().mul(vec3(0.52, 0.22, 0.14)));
    const creekTint = mix(vec3(0.03, 0.11, 0.12), vec3(0.005, 0.015, 0.022), uNight);
    const under = mix(creekTint, behind, absorb).toVar();

    // Fresnel sky reflection + tight GGX-like sun sparkle on turbulent riffles.
    const fresnel = float(0.02).add(float(0.98).mul(pow(float(1).sub(NdotV), 5.0))).toVar();
    const skyRefl = mix(uSkyCol.mul(0.7), uSkyCol.mul(1.35), clamp(Nn.y, 0, 1));
    const H = normalize(uSunDir.add(V));
    const NdotH = max(dot(Nn, H), 0);
    const sunSpec = uSunCol.mul(pow(NdotH, 160.0).mul(3.2).add(pow(NdotH, 28.0).mul(0.22))).mul(smoothstep(-0.03, 0.12, uSunDir.y));
    const waterRgb = mix(under, skyRefl.add(sunSpec), clamp(fresnel.mul(bankFade), 0, 1)).toVar();

    // Churning whitewater rapids foam from wave-particle strain + rapids amplitude + boulder turbulence.
    const strain = pCoarse.a.mul(0.65).add(pFine.a.mul(0.55));
    const foamNoise = waterNormals.sample(vec2(st.x.mul(3.1), st.y.mul(2.4).sub(uTime.mul(speed).mul(0.95)))).r;
    const foamMask = smoothstep(0.42, 0.88, strain.mul(rapids.mul(0.95).add(0.25)).add(foamNoise.mul(0.32)).add(max(vWaveH, 0).mul(3.0)))
      .mul(smoothstep(0.15, 0.7, rapids))
      .mul(bankFade);
    const foamCol = mix(vec3(0.90, 0.94, 0.96).mul(uSunCol.mul(0.6).add(uSkyCol.mul(0.55))), vec3(0.10, 0.14, 0.19), uNight);
    return mix(waterRgb, foamCol, clamp(foamMask.mul(0.92).mul(float(0.85).add(uWind.mul(0.15))), 0, 1));
  })();

  material.opacityNode = Fn(() => smoothstep(0.0, 0.18, vFlow.z))();

  const mesh = new THREE.Mesh(geo, material);
  // Layer TRANSMISSIVE: drawn in scenePass & prePass (enabling SSR on sloped water!), skipped by probe/VolShadow/wao.
  mesh.layers.set(TRANSMISSIVE);
  mesh.name = 'stream water';
  notInMirror.push(mesh);

  const group = new THREE.Group();
  group.name = 'stream';
  group.add(mesh, rocks);
  scene.add(group);

  return {
    group,
    mesh,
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
      rocks.geometry.dispose();
      rockMat.dispose();
    },
  };
}
