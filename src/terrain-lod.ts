/**
 * D7: Quadtree Terrain LOD with continuous CDLOD vertex geomorphing, frustum culling, and anti-crack skirts.
 *
 * Also bakes the shared `512×512` valley height+normal (`HalfFloatType`) and biome (`RGBA8`) textures once at
 * startup from `heightAt()` so both Quadtree Terrain (vertex stage) and Terrain Virtual Texturing (D6 page baker)
 * read the exact same landscape fields without duplicating CPU evaluation.
 */
import * as THREE from 'three/webgpu';
import {
  abs, attribute, clamp, float, floor, Fn, fract, max, min, mix, normalize,
  positionGeometry, select, smoothstep, texture, uniform, varying, vec2, vec3, vec4,
} from 'three/tsl';
import { fx } from './shaderfx';
import { heightAt, LAKE, MUD, PLAZA_HALF, streamInfoAt } from './world';
import { tileFbm } from './tex';

type N = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export const TERRAIN_SIZE = 1400;
export const TERRAIN_HALF = TERRAIN_SIZE * 0.5;
const MAP_RES = 512;
const TILE_SEGS = 16; // 16×16 cells per quadtree leaf + 4 edge skirts
const MAX_DEPTH = 6;  // root 1400 m → depth 6 leaf 21.875 m (1.37 m vertex spacing!)
const MAX_LEAVES = 320;

const smooth = (a: number, b: number, x: number) => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** Compute the exact 4 terrain biome weights [alpine, sand, rock, mud] at world (x, z). */
export function evalTerrainBiome(x: number, z: number, h: number, slope: number): [number, number, number, number] {
  const n = tileFbm(x / 300 + 0.5, z / 300 + 0.5, 4, 3, 30);
  const alpineW = Math.min(1, Math.max(0, (n - 0.36) * 1.55));
  const lakeD = Math.hypot(x - LAKE.x, (z - LAKE.z) * 0.8);
  let sandW = 0;
  let mudW = 0;
  if (lakeD < LAKE.r + 14) {
    const shore = smooth(1.6, -0.5, h);
    sandW = Math.max(sandW, shore * 0.92);
    mudW = Math.max(mudW, smooth(-0.7, -3.2, h) * 0.9);
  }
  if (x > 10 && x < 68 && z > -2 && z < 50) {
    const st = streamInfoAt(x, z);
    if (st.dist < st.halfW + 3.2) {
      const bank = 1 - smooth(st.halfW * 0.65, st.halfW + 3.0, st.dist);
      sandW = Math.max(sandW, bank * 0.72);
      mudW = Math.max(mudW, bank * (1 - smooth(0, st.halfW, st.dist)) * 0.75);
    }
  }
  // Keep mud patch under deformable mud dark & organic
  if (Math.abs(x - MUD.x) < MUD.half + 0.8 && Math.abs(z - MUD.z) < MUD.half + 0.8) {
    mudW = Math.max(mudW, 0.85);
  }
  const rockW = Math.min(1, Math.max(smooth(1.05, 2.35, slope), smooth(54, 92, h)));
  return [alpineW, sandW, rockW, mudW];
}

export interface TerrainMaps {
  /** 512×512 RGBA16F: R = height (m), G = nx, B = ny, A = nz. */
  heightNormalTex: THREE.DataTexture;
  /** 512×512 RGBA8: R = alpine, G = sand, B = rock, A = mud. */
  biomeTex: THREE.DataTexture;
  dispose(): void;
}

/** Bake shared 512×512 height+normal and biome maps once at startup (~6 ms). */
export function buildTerrainMaps(): TerrainMaps {
  const count = MAP_RES * MAP_RES;
  const hnData = new Uint16Array(count * 4);
  const bioData = new Uint8Array(count * 4);
  const step = TERRAIN_SIZE / (MAP_RES - 1);

  for (let iy = 0; iy < MAP_RES; iy++) {
    const z = -TERRAIN_HALF + iy * step;
    for (let ix = 0; ix < MAP_RES; ix++) {
      const x = -TERRAIN_HALF + ix * step;
      const h = heightAt(x, z);
      const hx1 = heightAt(x + 1.5, z), hx0 = heightAt(x - 1.5, z);
      const hz1 = heightAt(x, z + 1.5), hz0 = heightAt(x, z - 1.5);
      const dx = (hx1 - hx0) / 3.0;
      const dz = (hz1 - hz0) / 3.0;
      const invLen = 1 / Math.hypot(dx, 1, dz);
      const nx = -dx * invLen;
      const ny = invLen;
      const nz = -dz * invLen;
      const slope = Math.hypot(dx, dz) * 3.0;

      const o = (iy * MAP_RES + ix) * 4;
      hnData[o] = THREE.DataUtils.toHalfFloat(h);
      hnData[o + 1] = THREE.DataUtils.toHalfFloat(nx);
      hnData[o + 2] = THREE.DataUtils.toHalfFloat(ny);
      hnData[o + 3] = THREE.DataUtils.toHalfFloat(nz);

      const [a, s, r, m] = evalTerrainBiome(x, z, h, slope);
      bioData[o] = Math.round(a * 255);
      bioData[o + 1] = Math.round(s * 255);
      bioData[o + 2] = Math.round(r * 255);
      bioData[o + 3] = Math.round(m * 255);
    }
  }

  const heightNormalTex = new THREE.DataTexture(hnData, MAP_RES, MAP_RES, THREE.RGBAFormat, THREE.HalfFloatType);
  heightNormalTex.wrapS = heightNormalTex.wrapT = THREE.ClampToEdgeWrapping;
  heightNormalTex.minFilter = heightNormalTex.magFilter = THREE.LinearFilter;
  heightNormalTex.generateMipmaps = false;
  heightNormalTex.needsUpdate = true;
  heightNormalTex.name = 'terrain: height+normal 512';

  const biomeTex = new THREE.DataTexture(bioData, MAP_RES, MAP_RES, THREE.RGBAFormat, THREE.UnsignedByteType);
  biomeTex.wrapS = biomeTex.wrapT = THREE.ClampToEdgeWrapping;
  biomeTex.minFilter = biomeTex.magFilter = THREE.LinearFilter;
  biomeTex.generateMipmaps = false;
  biomeTex.needsUpdate = true;
  biomeTex.name = 'terrain: biome 512';

  return {
    heightNormalTex,
    biomeTex,
    dispose() {
      heightNormalTex.dispose();
      biomeTex.dispose();
    },
  };
}

/** Build a single unit [0..1]² tile mesh with 16×16 cells + 4 edge skirts to hide any T-junctions across LOD levels. */
function buildTileGeometry(): THREE.BufferGeometry {
  const Nv = TILE_SEGS + 1;
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  // Main grid vertices: position = (u ∈ [0,1], skirtFlag = 0, v ∈ [0,1])
  for (let iz = 0; iz <= TILE_SEGS; iz++) {
    for (let ix = 0; ix <= TILE_SEGS; ix++) {
      const u = ix / TILE_SEGS;
      const v = iz / TILE_SEGS;
      positions.push(u, 0, v);
      uvs.push(u, v);
    }
  }
  for (let iz = 0; iz < TILE_SEGS; iz++) {
    for (let ix = 0; ix < TILE_SEGS; ix++) {
      const a = iz * Nv + ix;
      const b = a + 1;
      const c = a + Nv;
      const d = c + 1;
      // Right-handed +Y up winding (matches PlaneGeometry rotated -PI/2 around X)
      indices.push(a, c, b, b, c, d);
    }
  }

  // Add 4 outer skirts (skirtFlag = 1 in position.y) so adjacent LOD levels never show horizon pinholes.
  const addSkirt = (edgeIndices: number[], flip: boolean) => {
    const base = positions.length / 3;
    for (let i = 0; i < edgeIndices.length; i++) {
      const src = edgeIndices[i];
      positions.push(positions[src * 3], 1, positions[src * 3 + 2]);
      uvs.push(uvs[src * 2], uvs[src * 2 + 1]);
    }
    for (let i = 0; i < edgeIndices.length - 1; i++) {
      const t0 = edgeIndices[i], t1 = edgeIndices[i + 1];
      const b0 = base + i, b1 = base + i + 1;
      if (flip) indices.push(t0, b0, t1, t1, b0, b1);
      else indices.push(t0, t1, b0, t1, b1, b0);
    }
  };
  const topEdge: number[] = [], botEdge: number[] = [], leftEdge: number[] = [], rightEdge: number[] = [];
  for (let i = 0; i <= TILE_SEGS; i++) {
    topEdge.push(i);
    botEdge.push(TILE_SEGS * Nv + i);
    leftEdge.push(i * Nv);
    rightEdge.push(i * Nv + TILE_SEGS);
  }
  addSkirt(topEdge, false);
  addSkirt(botEdge, true);
  addSkirt(leftEdge, true);
  addSkirt(rightEdge, false);

  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  g.setIndex(indices);
  g.computeVertexNormals();
  return g;
}

interface QNode {
  x0: number;
  z0: number;
  size: number;
  depth: number;
  minY: number;
  maxY: number;
  box: THREE.Box3;
  children: QNode[] | null;
}

function buildQuadtreeHierarchy(x0: number, z0: number, size: number, depth: number): QNode {
  let minY = Infinity, maxY = -Infinity;
  const samples = depth <= 2 ? 5 : 3;
  for (let iz = 0; iz <= samples; iz++) {
    for (let ix = 0; ix <= samples; ix++) {
      const h = heightAt(x0 + (ix / samples) * size, z0 + (iz / samples) * size);
      if (h < minY) minY = h;
      if (h > maxY) maxY = h;
    }
  }
  // Extra vertical padding covers peaks between sparse samples + skirts
  minY -= 4;
  maxY += 6;
  const node: QNode = {
    x0, z0, size, depth, minY, maxY,
    box: new THREE.Box3(new THREE.Vector3(x0, minY, z0), new THREE.Vector3(x0 + size, maxY, z0 + size)),
    children: null,
  };
  if (depth < MAX_DEPTH) {
    const hs = size * 0.5;
    node.children = [
      buildQuadtreeHierarchy(x0, z0, hs, depth + 1),
      buildQuadtreeHierarchy(x0 + hs, z0, hs, depth + 1),
      buildQuadtreeHierarchy(x0, z0 + hs, hs, depth + 1),
      buildQuadtreeHierarchy(x0 + hs, z0 + hs, hs, depth + 1),
    ];
  }
  return node;
}

export interface QuadtreeTerrain {
  mesh: THREE.InstancedMesh;
  material: THREE.MeshStandardNodeMaterial;
  /** Biome varying evaluated in the vertex shader (for `attachTerrainSurface`). */
  vBiome: THREE.Node<'vec4'>;
  /** World geometric normal varying evaluated from heightNormalTex in vertex shader. */
  vWorldNormal: THREE.Node<'vec3'>;
  /** Toggle `Show → terrain LOD` colour overlay (depth levels + geomorph bands + tile borders). */
  uLodDebug: N & { value: number };
  /** Active leaf count drawn this frame (for diagnostics). */
  leafCount: number;
  update(camera: THREE.Camera, opts: { enabled: boolean; culling: boolean; lodDebug: boolean }): void;
  dispose(): void;
}

/**
 * Create the D7 Quadtree Terrain LOD system (1 instanced draw call).
 * Call `attachTerrainSurface(qt.material, pbr, surface, { biomeNode: qt.vBiome, geomNormalNode: qt.vWorldNormal, ... })`
 * to share the exact PBR multi-layer & virtual-texture surface shader.
 */
export function buildQuadtreeTerrain(maps: TerrainMaps): QuadtreeTerrain {
  const root = buildQuadtreeHierarchy(-TERRAIN_HALF, -TERRAIN_HALF, TERRAIN_SIZE, 0);
  const tileGeo = buildTileGeometry();
  // Dynamic per-leaf attribute: (originX, originZ, tileSize, depth + morph * 0.99)
  const nodeArr = new Float32Array(MAX_LEAVES * 4);
  const nodeAttr = new THREE.InstancedBufferAttribute(nodeArr, 4);
  nodeAttr.setUsage(THREE.DynamicDrawUsage);
  tileGeo.setAttribute('aQuadNode', nodeAttr);

  const uLodDebug = uniform(0);
  const aNode = attribute<'vec4'>('aQuadNode', 'vec4');
  const hnTex = maps.heightNormalTex;
  const bioTex = maps.biomeTex;

  // Compute morphed world XZ, vertex-stage height/normal/biome lookup, and pass to fragment stage via varyings.
  const morphPos = Fn(() => {
    const g = positionGeometry.xz.mul(TILE_SEGS).toVar(); // [0..16]
    const depth = floor(aNode.w);
    const morph = fract(aNode.w).div(0.99);
    // CDLOD geomorphing: odd vertices slide smoothly toward their even parent grid positions as morph → 1.
    const fracOdd = fract(g.mul(0.5)).mul(2.0); // 1 on odd grid lines, 0 on even grid lines
    const morphedGrid = g.sub(fracOdd.mul(morph)).div(TILE_SEGS);
    const wx = aNode.x.add(morphedGrid.x.mul(aNode.z));
    const wz = aNode.y.add(morphedGrid.y.mul(aNode.z));
    const mapUv = clamp(vec2(wx, wz).add(TERRAIN_HALF).div(TERRAIN_SIZE), 0.0, 1.0);
    const hn = texture(hnTex, mapUv).level(float(0));
    const skirtDrop = positionGeometry.y.mul(max(float(1.2), aNode.z.mul(0.035)));
    // Keep terrain cleanly tucked just under the stone plaza slab so Z-fighting never occurs
    const inPlaza = abs(wx).lessThan(PLAZA_HALF - 0.5).and(abs(wz).lessThan(PLAZA_HALF - 0.5));
    const wy = select(inPlaza, min(hn.x, float(-0.08)), hn.x).sub(skirtDrop);
    return vec4(wx, wy, wz, depth);
  })();

  const vBiome = varying(Fn(() => {
    const g = positionGeometry.xz.mul(TILE_SEGS);
    const morph = fract(aNode.w).div(0.99);
    const morphedGrid = g.sub(fract(g.mul(0.5)).mul(2.0).mul(morph)).div(TILE_SEGS);
    const wx = aNode.x.add(morphedGrid.x.mul(aNode.z));
    const wz = aNode.y.add(morphedGrid.y.mul(aNode.z));
    const mapUv = clamp(vec2(wx, wz).add(TERRAIN_HALF).div(TERRAIN_SIZE), 0.0, 1.0);
    return texture(bioTex, mapUv).level(float(0));
  })(), 'vQuadBiome') as THREE.Node<'vec4'>;

  const vWorldNormal = varying(Fn(() => {
    const g = positionGeometry.xz.mul(TILE_SEGS);
    const morph = fract(aNode.w).div(0.99);
    const morphedGrid = g.sub(fract(g.mul(0.5)).mul(2.0).mul(morph)).div(TILE_SEGS);
    const wx = aNode.x.add(morphedGrid.x.mul(aNode.z));
    const wz = aNode.y.add(morphedGrid.y.mul(aNode.z));
    const mapUv = clamp(vec2(wx, wz).add(TERRAIN_HALF).div(TERRAIN_SIZE), 0.0, 1.0);
    const hn = texture(hnTex, mapUv).level(float(0));
    return normalize(vec3(hn.y, max(hn.z, 0.05), hn.w));
  })(), 'vQuadNrm') as THREE.Node<'vec3'>;

  const vLodInfo = varying(vec4(positionGeometry.x, positionGeometry.z, floor(aNode.w), fract(aNode.w).div(0.99)), 'vQuadLod');

  const material = new THREE.MeshStandardNodeMaterial({ roughness: 0.90 });
  material.name = 'terrain (quadtree LOD)';
  fx(material).add({
    id: 'terrain-quadtree',
    slots: {
      position: () => morphPos.xyz,
      // Keep `Show → terrain LOD` overlay last so it cleanly tints any terrain surface mode.
      emissive: (prev) => Fn(() => {
        const uvTile = vLodInfo.xy;
        const depth = vLodInfo.z;
        const morph = vLodInfo.w;
        // Distinct palette for depths 0..6 (deep cobalt → cyan → emerald → gold → orange → crimson)
        const t = clamp(depth.div(float(MAX_DEPTH)), 0.0, 1.0);
        const colA = mix(vec3(0.10, 0.25, 0.85), vec3(0.10, 0.82, 0.45), clamp(t.mul(2.0), 0.0, 1.0));
        const colB = mix(colA, vec3(0.98, 0.42, 0.12), clamp(t.sub(0.5).mul(2.0), 0.0, 1.0));
        const edge = min(min(uvTile.x, float(1.0).sub(uvTile.x)), min(uvTile.y, float(1.0).sub(uvTile.y)));
        const border = float(1.0).sub(smoothstep(0.0, 0.025, edge));
        const dbgCol = mix(colB.mul(mix(0.65, 1.15, morph)), vec3(1.0, 1.0, 1.0), border.mul(0.8));
        return mix(prev, dbgCol.mul(0.85), uLodDebug);
      })(),
    },
  });

  const mesh = new THREE.InstancedMesh(tileGeo, material, MAX_LEAVES);
  mesh.receiveShadow = true;
  mesh.frustumCulled = false; // CPU quadtree handles per-node frustum culling directly
  mesh.name = 'terrain (quadtree LOD)';
  // Fill identity instance matrices once — all placement happens via `aQuadNode` in vertex shader!
  const idMat = new THREE.Matrix4();
  for (let i = 0; i < MAX_LEAVES; i++) mesh.setMatrixAt(i, idMat);
  mesh.instanceMatrix.needsUpdate = true;

  const frustum = new THREE.Frustum();
  const projScreen = new THREE.Matrix4();
  const closestPt = new THREE.Vector3();

  let leafCount = 0;

  function traverse(node: QNode, camPos: THREE.Vector3, doCull: boolean): void {
    if (leafCount >= MAX_LEAVES) return;
    if (doCull && !frustum.intersectsBox(node.box)) return;

    node.box.clampPoint(camPos, closestPt);
    const dist = camPos.distanceTo(closestPt);
    const splitDist = node.size * 2.05;

    if (node.children && dist < splitDist && leafCount + 4 <= MAX_LEAVES) {
      for (let i = 0; i < 4; i++) traverse(node.children[i], camPos, doCull);
      return;
    }

    // Continuous geomorph factor in [0, 1] across outer 35% of this node's range
    const parentSplit = node.size * 4.10;
    const morphStart = parentSplit * 0.62;
    const morph = node.depth > 0 ? Math.max(0, Math.min(1, (dist - morphStart) / Math.max(1, parentSplit - morphStart))) : 0;

    const o = leafCount * 4;
    nodeArr[o] = node.x0;
    nodeArr[o + 1] = node.z0;
    nodeArr[o + 2] = node.size;
    nodeArr[o + 3] = node.depth + morph * 0.99;
    leafCount++;
  }

  const qt: QuadtreeTerrain = {
    mesh,
    material,
    vBiome,
    vWorldNormal,
    uLodDebug,
    leafCount: 0,
    update(camera, opts) {
      mesh.visible = opts.enabled;
      uLodDebug.value = opts.lodDebug ? 1 : 0;
      if (!opts.enabled) return;

      projScreen.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      frustum.setFromProjectionMatrix(projScreen);
      leafCount = 0;
      traverse(root, camera.position, opts.culling);
      qt.leafCount = leafCount;
      mesh.count = leafCount;
      nodeAttr.needsUpdate = true;
    },
    dispose() {
      tileGeo.dispose();
      material.dispose();
    },
  };

  return qt;
}
