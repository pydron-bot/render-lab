/**
 * Grass: instanced blades in 8 m chunks (so whole chunks out of view are
 * skipped), swaying in the vertex shader, thinning with distance.
 */
import * as THREE from 'three/webgpu';
import { skyLit } from './skylight';
import { attribute, clamp, float, length, max, positionGeometry, sin, smoothstep, uniform, vec2, vec3 } from 'three/tsl';
import { fx } from './shaderfx';
import { heightAt, LAKE, MUD, PLAZA_HALF, streamInfoAt } from './world';
import { hash2 } from './tex';

const CHUNK = 24;
const PER_CHUNK = 12600;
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
  const root = new THREE.Color(0x24401a), tip = new THREE.Color(0x8fb04a), c = new THREE.Color();
  for (let i = 0; i < nv; i++) {
    const t = pts[i * 3 + 1] / H;
    c.copy(root).lerp(tip, t);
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
  material: THREE.MeshLambertNodeMaterial;
  update(camera: THREE.Camera, o: { density: number; distanceLod: boolean; culling: boolean; wind: boolean; windStrength: number; time: number; motor?: THREE.Vector4 }): void;
  total(): number;
}

export function buildGrass(): Grass {
  const blade = bladeGeometry();
  const uTime = uniform(0), uWind = uniform(1);
  // A3 wind motor (boat / shore push): xyz = world position, w = influence radius (0 = inactive).
  const uMotor = uniform(new THREE.Vector4(0, 0, 0, 0));
  const material = skyLit(new THREE.MeshLambertNodeMaterial({ vertexColors: true, side: THREE.DoubleSide }));
  material.name = 'grass';
  // Wind: a gust wave rolling across the field plus flutter, pushing the tips more than the roots. The position slot
  // comes after instancing, so the push is in world directions; each blade's phase comes from its root position
  // (a per-instance attribute: the instance matrix itself is not reachable from the slot).
  const root = attribute<'vec3'>('grassRoot', 'vec3');
  fx(material).add({
    id: 'grass-wind',
    slots: {
      position: (p) => {
        const tt = clamp(positionGeometry.y.div(0.62), 0, 1);
        const gust = sin(uTime.mul(1.3).sub(root.x.mul(0.18)).sub(root.z.mul(0.11))).mul(0.5).add(0.5);
        const flutter = sin(uTime.mul(4.7).add(root.x.mul(2.1)).add(root.z.mul(1.7)));
        const push = vec2(0.85, 0.5).mul(gust.mul(0.22).add(0.06)).add(vec2(0.3, -0.5).mul(flutter.mul(0.04))).toVar();
        const k = uWind.mul(tt).mul(tt);
        // Wind motor repulsion: bend blades smoothly away from the boat / motor within its radius.
        const toBlade = root.xz.sub(uMotor.xz).toVar();
        const mDist = length(toBlade).toVar();
        const mRad = max(uMotor.w, 0.001);
        const mForce = float(1).sub(smoothstep(float(0.4), mRad, mDist)).mul(smoothstep(0.0, 0.1, uMotor.w)).mul(tt).mul(0.55);
        const mDir = toBlade.div(max(mDist, 1e-4));
        const dx = push.x.mul(k).add(mDir.x.mul(mForce));
        const dz = push.y.mul(k).add(mDir.y.mul(mForce));
        return p.add(vec3(dx, length(vec2(dx, dz)).mul(-0.35), dz));
      },
    },
  });

  const group = new THREE.Group();
  const chunks: { mesh: THREE.InstancedMesh; centre: THREE.Vector3; max: number }[] = [];
  const m = new THREE.Matrix4(), q = new THREE.Quaternion(), s = new THREE.Vector3(), p = new THREE.Vector3(), up = new THREE.Vector3(0, 1, 0);
  const col = new THREE.Color();
  let seed = 1;
  for (let cz = -REACH; cz < REACH; cz += CHUNK) {
    for (let cx = -REACH; cx < REACH; cx += CHUNK) {
      const roots = new Float32Array(PER_CHUNK * 3);
      // Each chunk its own copy of the 7-vertex blade, to carry its blades' root positions.
      const geo = blade.clone();
      geo.setAttribute('grassRoot', new THREE.InstancedBufferAttribute(roots, 3));
      const mesh = new THREE.InstancedMesh(geo, material, PER_CHUNK);
      let n = 0;
      for (let i = 0; i < PER_CHUNK * 2 && n < PER_CHUNK; i++) {
        const x = cx + hash2(seed, i) * CHUNK, z = cz + hash2(i, seed + 3) * CHUNK;
        const r = Math.hypot(x, z);
        if (r > REACH) continue;
        if (Math.abs(x) < PLAZA_HALF + 0.6 && Math.abs(z) < PLAZA_HALF + 0.6) continue;
        if (Math.abs(x - MUD.x) < MUD.half - 0.3 && Math.abs(z - MUD.z) < MUD.half - 0.3) continue;
        const h = heightAt(x, z);
        if (h < -0.35 || Math.hypot(x - LAKE.x, (z - LAKE.z) * 0.8) < LAKE.r - 2) continue;
        if (x > 10 && x < 66 && z > -2 && z < 50 && streamInfoAt(x, z).dist < 2.8) continue;
        // Clumps: thinner in patches.
        if (hash2(Math.floor(x * 0.7), Math.floor(z * 0.7)) < 0.18) continue;
        const sc = 0.6 + hash2(i, seed + 7) * 0.9;
        q.setFromAxisAngle(up, hash2(i, seed + 9) * Math.PI * 2);
        m.compose(p.set(x, h, z), q, s.set(sc, sc * (0.7 + hash2(i, seed + 11) * 0.7), sc));
        mesh.setMatrixAt(n, m);
        roots.set([x, h, z], n * 3);
        col.setHSL(0.21 + (hash2(i, seed + 13) - 0.5) * 0.06, 0.45, 0.45 + (hash2(i, seed + 15) - 0.5) * 0.2);
        mesh.setColorAt(n, col);
        n++;
      }
      seed++;
      if (n === 0) { mesh.dispose(); geo.dispose(); continue; }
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
    material,
    total: () => chunks.reduce((a, c) => a + (c.mesh.visible ? c.mesh.count : 0), 0),
    update(camera, o) {
      uTime.value = o.time;
      uWind.value = o.wind ? o.windStrength : 0;
      if (o.motor) uMotor.value.copy(o.motor);
      else uMotor.value.set(0, 0, 0, 0);
      const cp = camera.position;
      for (const c of chunks) {
        const d = Math.hypot(c.centre.x - cp.x, c.centre.z - cp.z);
        const lod = o.distanceLod ? Math.max(0.12, 1 - Math.max(0, d - 18) / 45) : 1;
        const n = Math.floor(c.max * o.density * lod);
        c.mesh.count = n;
        c.mesh.visible = n > 0;
        c.mesh.frustumCulled = o.culling;
      }
    },
  };
}
