/**
 * Grass: instanced blades in 8 m chunks (so whole chunks out of view are
 * skipped), swaying in the vertex shader, thinning with distance.
 */
import * as THREE from 'three';
import { heightAt, LAKE, MUD, PLAZA_HALF } from './world';
import { hash2 } from './tex';

const CHUNK = 8;
const PER_CHUNK = 1400;
const REACH = 60;

function bladeGeometry(): THREE.BufferGeometry {
  // A tapered, slightly bent blade: 3 segments, 7 verts, 5 triangles.
  const H = 0.62, W = 0.055;
  const pts: number[] = [], cols: number[] = [], nrm: number[] = [];
  const rows = [0, 0.35, 0.7, 1];
  rows.forEach((t, i) => {
    const w = W * (1 - t) ** 0.8;
    const bend = t * t * 0.12;
    if (i < 3) {
      pts.push(-w, t * H, bend, w, t * H, bend);
    } else pts.push(0, t * H, bend);
  });
  const nv = pts.length / 3;
  for (let i = 0; i < nv; i++) {
    const t = pts[i * 3 + 1] / H;
    const root = new THREE.Color(0x24401a), tip = new THREE.Color(0x8fb04a);
    const c = root.clone().lerp(tip, t);
    cols.push(c.r, c.g, c.b);
    nrm.push(0, 0.9, 0.44);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(cols, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  g.setIndex([0, 1, 3, 0, 3, 2, 2, 3, 5, 2, 5, 4, 4, 5, 6]);
  return g;
}

export interface Grass {
  group: THREE.Group;
  uniforms: { uTime: { value: number }; uWind: { value: number } };
  material: THREE.MeshLambertMaterial;
  update(camera: THREE.Camera, o: { density: number; distanceLod: boolean; culling: boolean; wind: boolean; windStrength: number; time: number }): void;
  total(): number;
}

export function buildGrass(): Grass {
  const blade = bladeGeometry();
  const uniforms = { uTime: { value: 0 }, uWind: { value: 1 } };
  const material = new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide });
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nuniform float uTime;\nuniform float uWind;')
      .replace('#include <project_vertex>', `
        vec4 mvPosition = vec4(transformed, 1.0);
        #ifdef USE_INSTANCING
          mvPosition = instanceMatrix * mvPosition;
          vec3 ip = vec3(instanceMatrix[3]);
        #else
          vec3 ip = vec3(0.0);
        #endif
        // Wind: a gust wave rolling across the field plus flutter, pushing the tips more than the roots.
        float tt = clamp(position.y / 0.62, 0.0, 1.0);
        float gust = sin(uTime * 1.3 - ip.x * 0.18 - ip.z * 0.11) * 0.5 + 0.5;
        float flutter = sin(uTime * 4.7 + ip.x * 2.1 + ip.z * 1.7);
        vec2 push = vec2(0.85, 0.5) * (0.06 + 0.22 * gust) + vec2(0.3, -0.5) * 0.04 * flutter;
        mvPosition.xz += push * uWind * tt * tt;
        mvPosition.y -= length(push) * uWind * tt * tt * 0.35;
        mvPosition = modelViewMatrix * mvPosition;
        gl_Position = projectionMatrix * mvPosition;`);
  };
  material.customProgramCacheKey = () => 'grass';

  const group = new THREE.Group();
  const chunks: { mesh: THREE.InstancedMesh; centre: THREE.Vector3; max: number }[] = [];
  const m = new THREE.Matrix4(), q = new THREE.Quaternion(), s = new THREE.Vector3(), p = new THREE.Vector3(), up = new THREE.Vector3(0, 1, 0);
  const col = new THREE.Color();
  let seed = 1;
  for (let cz = -REACH; cz < REACH; cz += CHUNK) {
    for (let cx = -REACH; cx < REACH; cx += CHUNK) {
      const mesh = new THREE.InstancedMesh(blade, material, PER_CHUNK);
      let n = 0;
      for (let i = 0; i < PER_CHUNK * 2 && n < PER_CHUNK; i++) {
        const x = cx + hash2(seed, i) * CHUNK, z = cz + hash2(i, seed + 3) * CHUNK;
        const r = Math.hypot(x, z);
        if (r > REACH) continue;
        if (Math.abs(x) < PLAZA_HALF + 0.6 && Math.abs(z) < PLAZA_HALF + 0.6) continue;
        if (Math.abs(x - MUD.x) < MUD.half - 0.3 && Math.abs(z - MUD.z) < MUD.half - 0.3) continue;
        const h = heightAt(x, z);
        if (h < -0.35 || Math.hypot(x - LAKE.x, (z - LAKE.z) * 0.8) < LAKE.r - 2) continue;
        // Clumps: thinner in patches.
        if (hash2(Math.floor(x * 0.7), Math.floor(z * 0.7)) < 0.18) continue;
        const sc = 0.6 + hash2(i, seed + 7) * 0.9;
        q.setFromAxisAngle(up, hash2(i, seed + 9) * Math.PI * 2);
        m.compose(p.set(x, h, z), q, s.set(sc, sc * (0.7 + hash2(i, seed + 11) * 0.7), sc));
        mesh.setMatrixAt(n, m);
        col.setHSL(0.21 + (hash2(i, seed + 13) - 0.5) * 0.06, 0.45, 0.45 + (hash2(i, seed + 15) - 0.5) * 0.2);
        mesh.setColorAt(n, col);
        n++;
      }
      seed++;
      if (n === 0) { mesh.dispose(); continue; }
      mesh.count = n;
      mesh.receiveShadow = true;
      mesh.computeBoundingSphere();
      // Room for the sway.
      if (mesh.boundingSphere) mesh.boundingSphere.radius += 0.6;
      group.add(mesh);
      chunks.push({ mesh, centre: new THREE.Vector3(cx + CHUNK / 2, 0, cz + CHUNK / 2), max: n });
    }
  }
  return {
    group,
    uniforms,
    material,
    total: () => chunks.reduce((a, c) => a + (c.mesh.visible ? c.mesh.count : 0), 0),
    update(camera, o) {
      uniforms.uTime.value = o.time;
      uniforms.uWind.value = o.wind ? o.windStrength : 0;
      const cp = camera.position;
      for (const c of chunks) {
        const d = Math.hypot(c.centre.x - cp.x, c.centre.z - cp.z);
        const lod = o.distanceLod ? Math.max(0.12, 1 - Math.max(0, d - 14) / 45) : 1;
        const n = Math.floor(c.max * o.density * lod);
        c.mesh.count = n;
        c.mesh.visible = n > 0;
        c.mesh.frustumCulled = o.culling;
      }
    },
  };
}
