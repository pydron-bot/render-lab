/**
 * The forest: ~4,000 conifers drawn three ways by distance (full model,
 * low-poly, impostor card), as instances, or (to show why not) one object
 * per tree.
 */
import * as THREE from 'three/webgpu';
import { cameraViewMatrix, mix, normalize, positionView, vec4 } from 'three/tsl';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { heightAt, LAKE, NO_DEPTH, PLAZA_HALF, streamInfoAt } from './world';
import { hash2 } from './tex';
import { TOPDOWN } from './topdown';
import { fx } from './shaderfx';

function coloured(g: THREE.BufferGeometry, col: THREE.Color, vary = 0): THREE.BufferGeometry {
  const n = g.attributes.position.count;
  const c = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const k = 1 + (hash2(i, n) - 0.5) * vary;
    c[i * 3] = col.r * k; c[i * 3 + 1] = col.g * k; c[i * 3 + 2] = col.b * k;
  }
  g.setAttribute('color', new THREE.BufferAttribute(c, 3));
  return g;
}

function conifer(detail: 0 | 1): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const bark = new THREE.Color(0x4a3426);
  const needles = [new THREE.Color(0x1f3d22), new THREE.Color(0x24482a), new THREE.Color(0x2b5330), new THREE.Color(0x335c35)];
  const trunk = new THREE.CylinderGeometry(0.12, 0.24, 2.4, detail === 0 ? 7 : 4, 1, true).toNonIndexed();
  trunk.translate(0, 1.2, 0);
  parts.push(coloured(trunk, bark, 0.2));
  const tiers = detail === 0 ? 4 : 2;
  for (let i = 0; i < tiers; i++) {
    const t = i / tiers;
    const r = 2.3 * (1 - t * 0.72), h = (detail === 0 ? 3.0 : 4.6) * (1 - t * 0.25);
    const cone = new THREE.ConeGeometry(r, h, detail === 0 ? 11 : 6, 1, true).toNonIndexed();
    cone.translate(0, 1.6 + i * (detail === 0 ? 1.75 : 3.0) + h / 2, 0);
    parts.push(coloured(cone, needles[detail === 0 ? i : i * 2 + 1], 0.25));
  }
  for (const p of parts) {
    p.deleteAttribute('uv');
  }
  const g = mergeGeometries(parts)!;
  g.computeVertexNormals();
  // Foliage normals tilted up: softer, sky-lit crowns (a common foliage trick).
  const nrm = g.attributes.normal as THREE.BufferAttribute;
  for (let i = 0; i < nrm.count; i++) {
    const v = new THREE.Vector3(nrm.getX(i), nrm.getY(i) + 0.8, nrm.getZ(i)).normalize();
    nrm.setXYZ(i, v.x, v.y, v.z);
  }
  return g;
}

export interface Forest {
  group: THREE.Group;
  materials: THREE.MeshStandardNodeMaterial[];
  impostorMat: THREE.MeshStandardNodeMaterial;
  update(camera: THREE.Camera, opts: { instancing: boolean; lod: boolean; impostors: boolean; lodColours: boolean; culling: boolean }): void;
}

export function buildForest(renderer: THREE.WebGPURenderer): Forest {
  const lod0 = conifer(0), lod1 = conifer(1);
  // Impostor: the full tree rendered unlit from the side into a texture once, on two crossed cards.
  const rt = new THREE.RenderTarget(256, 512, { samples: 4 });
  const iScene = new THREE.Scene();
  iScene.add(new THREE.Mesh(lod0, new THREE.MeshBasicNodeMaterial({ vertexColors: true })));
  const iCam = new THREE.OrthographicCamera(-2.6, 2.6, 10.6, 0, 0.1, 20);
  iCam.position.set(0, 0, 10);
  // Drawn on the first update (in the frame loop): drawn here, during start-up, the node renderer left it empty.
  let baked = false;
  const bake = () => {
    baked = true;
    const prevTarget = renderer.getRenderTarget();
    const prevClear = renderer.getClearColor(new THREE.Color());
    const prevAlpha = renderer.getClearAlpha();
    renderer.setRenderTarget(rt);
    renderer.setClearColor(0x1f3d22, 0);
    renderer.clear();
    renderer.render(iScene, iCam);
    renderer.setRenderTarget(prevTarget);
    renderer.setClearColor(prevClear, prevAlpha);
  };
  rt.texture.colorSpace = THREE.LinearSRGBColorSpace;
  const quad = (rot: number) => {
    const g = new THREE.PlaneGeometry(5.2, 10.6);
    g.translate(0, 5.3, 0);
    g.rotateY(rot);
    const n = g.attributes.normal as THREE.BufferAttribute;
    for (let i = 0; i < n.count; i++) n.setXYZ(i, 0, 1, 0);
    // The node renderer addresses a render target's texture top-down (v = 0 at the top) on both backends, where
    // WebGLRenderer had v = 0 at the bottom; flip v or the trees stand on their heads.
    const t = g.attributes.uv as THREE.BufferAttribute;
    for (let i = 0; i < t.count; i++) t.setY(i, 1 - t.getY(i));
    return g;
  };
  const card = mergeGeometries([quad(0), quad(Math.PI / 2)])!;
  const impostorMat = new THREE.MeshStandardNodeMaterial({ map: rt.texture, alphaTest: 0.5, side: THREE.DoubleSide, roughness: 0.95 });
  // Light the card like the side of a tree that faces the viewer (half up, half toward the camera), whichever side
  // of the card is showing: a flat up-normal glares at noon, and DoubleSide flips it to face down from behind.
  impostorMat.name = 'tree impostor';
  fx(impostorMat).add({
    id: 'impostor-light',
    slots: { normal: () => normalize(mix(normalize(cameraViewMatrix.mul(vec4(0, 1, 0, 0)).xyz), normalize(positionView.negate()), 0.6)) },
  });
  const mat0 = new THREE.MeshStandardNodeMaterial({ vertexColors: true, roughness: 0.9, side: THREE.DoubleSide });
  const mat1 = new THREE.MeshStandardNodeMaterial({ vertexColors: true, roughness: 0.9, side: THREE.DoubleSide });

  // Placement: thick to the north and on the hills, none on the plaza, the beach or the lake.
  const spots: THREE.Matrix4[] = [];
  const pos: THREE.Vector3[] = [];
  let k = 0;
  while (spots.length < 4200 && k < 60000) {
    k++;
    const x = (hash2(k, 1) - 0.5) * 520, z = (hash2(k, 2) - 0.5) * 520;
    const r = Math.hypot(x, z);
    if (r > 250 || Math.max(Math.abs(x), Math.abs(z)) < PLAZA_HALF + 14) continue;
    if (Math.hypot(x - LAKE.x, (z - LAKE.z) * 0.8) < LAKE.r + 10) continue;
    if (x > 8 && x < 68 && z > -4 && z < 52 && streamInfoAt(x, z).dist < 4.5) continue;
    if (Math.abs(r - 205) < 10) continue;
    const h = heightAt(x, z);
    if (h < 0.2) continue;
    const dense = z < 0 ? 0.85 : 0.35;
    if (hash2(k, 3) > dense) continue;
    const s = 0.7 + hash2(k, 4) * 0.7;
    const m = new THREE.Matrix4().compose(new THREE.Vector3(x, h - 0.1, z), new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), hash2(k, 5) * 6.28), new THREE.Vector3(s, s * (0.85 + hash2(k, 6) * 0.4), s));
    spots.push(m);
    pos.push(new THREE.Vector3(x, h, z));
  }
  const N = spots.length;
  const group = new THREE.Group();
  const meshes = [lod0, lod1, card].map((g, i) => {
    const m = new THREE.InstancedMesh(g, [mat0, mat1, impostorMat][i], N);
    m.castShadow = true;
    m.receiveShadow = i < 2;
    m.count = 0;
    // Rewritten as the camera moves. Dynamic usage makes the node renderer re-upload it every frame: a large instance
    // array goes through an interleaved copy whose later updates (three r186) otherwise never reach the GPU, which
    // left every tree at the origin.
    m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    // The cards' quads would write their whole rectangle into the depth pre-pass (it ignores alpha): leave them out.
    if (i === 2) m.layers.set(NO_DEPTH);
    group.add(m);
    return m;
  });
  // Every tree as a solid low-poly model, seen only by the top-down occlusion map (the far ones are cards otherwise).
  const occluder = new THREE.InstancedMesh(lod1, mat1, N);
  spots.forEach((m, i) => occluder.setMatrixAt(i, m));
  occluder.layers.set(TOPDOWN);
  occluder.frustumCulled = false;
  group.add(occluder);
  // One-object-per-tree mode: a pool of plain meshes (nearest trees only, it gets slow fast).
  const POOL = 1500;
  const pool: THREE.Mesh[] = [];
  const poolGroup = new THREE.Group();
  group.add(poolGroup);

  const lastCam = new THREE.Vector3(1e9, 0, 0);
  let lastKey = '';
  const order = new Int32Array(N);
  const d2 = new Float32Array(N);

  return {
    group,
    materials: [mat0, mat1, impostorMat],
    impostorMat,
    update(camera, o) {
      if (!baked) bake();
      const key = `${o.instancing}${o.lod}${o.impostors}${o.lodColours}${o.culling}`;
      const cp = camera.position;
      if (key === lastKey && cp.distanceToSquared(lastCam) < 4) return;
      lastKey = key;
      lastCam.copy(cp);
      const near = o.lod ? 45 : 1e9, mid = o.impostors ? 120 : 1e9;
      mat0.color.set(o.lodColours ? 0x66ff66 : 0xffffff);
      mat1.color.set(o.lodColours ? 0xffee44 : 0xffffff);
      impostorMat.color.set(o.lodColours ? 0xff5544 : 0xb0b0b0);
      for (const m of meshes) m.frustumCulled = false;
      if (o.instancing) {
        poolGroup.visible = false;
        const counts = [0, 0, 0];
        for (let i = 0; i < N; i++) {
          const d = Math.sqrt(pos[i].distanceToSquared(cp));
          const lv = d < near ? 0 : d < mid ? 1 : 2;
          meshes[lv].setMatrixAt(counts[lv]++, spots[i]);
        }
        meshes.forEach((m, i) => {
          m.visible = true;
          m.count = counts[i];
          m.instanceMatrix.needsUpdate = true;
        });
        return;
      }
      // Separate objects: each tree its own draw call (the nearest POOL of them, so the page stays usable).
      for (const m of meshes) m.visible = false;
      poolGroup.visible = true;
      for (let i = 0; i < N; i++) { order[i] = i; d2[i] = pos[i].distanceToSquared(cp); }
      const sorted = Array.from(order).sort((a, b) => d2[a] - d2[b]).slice(0, POOL);
      sorted.forEach((idx, j) => {
        let m = pool[j];
        if (!m) {
          m = new THREE.Mesh(lod0, mat0);
          m.matrixAutoUpdate = false;
          m.castShadow = true;
          m.receiveShadow = true;
          pool.push(m);
          poolGroup.add(m);
        }
        const d = Math.sqrt(d2[idx]);
        const lv = d < near ? 0 : d < mid ? 1 : 2;
        m.geometry = [lod0, lod1, card][lv];
        m.material = [mat0, mat1, impostorMat][lv];
        m.matrix.copy(spots[idx]);
        m.matrixWorldNeedsUpdate = true;
        m.frustumCulled = o.culling;
        m.visible = true;
      });
    },
  };
}
