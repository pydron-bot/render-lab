/**
 * Every texture is made here at startup (no downloads): cobblestones with a
 * height field for parallax, tiling noise for the terrain's detail, water
 * normals and soft glow sprites.
 */
import * as THREE from 'three';

function hash2(x: number, y: number): number {
  let h = (x * 374761393 + y * 668265263) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

/** Value noise that tiles every `period` lattice cells. */
function tileNoise(x: number, y: number, period: number, seed = 0): number {
  const xi = Math.floor(x), yi = Math.floor(y);
  const fx = x - xi, fy = y - yi;
  const sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy);
  const w = (v: number) => ((v % period) + period) % period;
  const a = hash2(w(xi) + seed * 131, w(yi));
  const b = hash2(w(xi + 1) + seed * 131, w(yi));
  const c = hash2(w(xi) + seed * 131, w(yi + 1));
  const d = hash2(w(xi + 1) + seed * 131, w(yi + 1));
  return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
}

function tileFbm(u: number, v: number, base: number, octaves: number, seed = 0): number {
  let s = 0, amp = 0.5, f = base;
  for (let o = 0; o < octaves; o++) {
    s += amp * tileNoise(u * f, v * f, f, seed + o);
    amp *= 0.5;
    f *= 2;
  }
  return s;
}

/** A tangent-space normal map from a tiling height field (h: size×size, 0..1). */
function normalsFrom(h: Float32Array, size: number, strength: number): THREE.DataTexture {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const l = h[y * size + ((x - 1 + size) % size)], r = h[y * size + ((x + 1) % size)];
      const d = h[((y - 1 + size) % size) * size + x], u = h[((y + 1) % size) * size + x];
      const nx = (l - r) * strength, ny = (d - u) * strength, nz = 1;
      const len = Math.hypot(nx, ny, nz);
      const i = (y * size + x) * 4;
      data[i] = ((nx / len) * 0.5 + 0.5) * 255;
      data[i + 1] = ((ny / len) * 0.5 + 0.5) * 255;
      data[i + 2] = ((nz / len) * 0.5 + 0.5) * 255;
      data[i + 3] = 255;
    }
  }
  const t = new THREE.DataTexture(data, size, size);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.generateMipmaps = true;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.magFilter = THREE.LinearFilter;
  t.needsUpdate = true;
  return t;
}

export interface Cobble {
  albedo: THREE.DataTexture;
  normal: THREE.DataTexture;
  /** R height (1 = stone top), G puddle mask (1 = where water pools), B per-stone random. */
  hpr: THREE.DataTexture;
}

/** Cobblestones: a tiling jittered Voronoi, stones domed, mortar sunk, low spots that hold rain. */
export function makeCobble(size = 512, cells = 8): Cobble {
  const pts: [number, number][] = [];
  for (let j = 0; j < cells; j++) for (let i = 0; i < cells; i++) pts.push([i + 0.15 + 0.7 * hash2(i, j + 99), j + 0.15 + 0.7 * hash2(i + 57, j)]);
  const h = new Float32Array(size * size);
  const alb = new Uint8Array(size * size * 4);
  const hpr = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = (x / size) * cells, v = (y / size) * cells;
      const ci = Math.floor(u), cj = Math.floor(v);
      let f1 = 9, f2 = 9, id = 0;
      for (let dj = -1; dj <= 1; dj++) {
        for (let di = -1; di <= 1; di++) {
          const ii = ci + di, jj = cj + dj;
          const wi = ((ii % cells) + cells) % cells, wj = ((jj % cells) + cells) % cells;
          const p = pts[wj * cells + wi];
          const px = p[0] + (ii - wi), py = p[1] + (jj - wj);
          const d = Math.hypot(u - px, v - py);
          if (d < f1) { f2 = f1; f1 = d; id = wj * cells + wi; } else if (d < f2) f2 = d;
        }
      }
      const r = hash2(id, 7);
      const edge = f2 - f1;
      const grain = tileFbm(x / size, y / size, 32, 3, 5);
      const dome = Math.pow(Math.min(1, edge * 5), 0.6) * (0.82 + 0.18 * r) * (1 - 0.25 * f1) + (grain - 0.5) * 0.06;
      const hh = Math.max(0, Math.min(1, dome));
      h[y * size + x] = hh;
      const puddle = tileFbm(x / size, y / size, 2, 3, 11);
      const i = (y * size + x) * 4;
      const mortar = edge < 0.06;
      const tone = mortar ? 0.25 : 0.42 + 0.22 * r + (grain - 0.5) * 0.25;
      alb[i] = Math.min(255, tone * 255 * (1.04 + 0.08 * hash2(id, 3)));
      alb[i + 1] = Math.min(255, tone * 255 * 0.98);
      alb[i + 2] = Math.min(255, tone * 255 * (0.9 + 0.06 * hash2(id, 4)));
      alb[i + 3] = 255;
      hpr[i] = hh * 255;
      hpr[i + 1] = Math.max(0, Math.min(1, (puddle - 0.45) * 3.5)) * 255;
      hpr[i + 2] = r * 255;
      hpr[i + 3] = 255;
    }
  }
  const albedo = new THREE.DataTexture(alb, size, size);
  albedo.colorSpace = THREE.SRGBColorSpace;
  for (const t of [albedo]) {
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.generateMipmaps = true;
    t.minFilter = THREE.LinearMipmapLinearFilter;
    t.needsUpdate = true;
  }
  const hprT = new THREE.DataTexture(hpr, size, size);
  hprT.wrapS = hprT.wrapT = THREE.RepeatWrapping;
  hprT.generateMipmaps = true;
  hprT.minFilter = THREE.LinearMipmapLinearFilter;
  hprT.needsUpdate = true;
  return { albedo, normal: normalsFrom(h, size, 6), hpr: hprT };
}

/** The terrain's detail: a tiling grain that's multiplied over the vertex colours, and its normals. */
export function makeDetail(size = 256): { map: THREE.DataTexture; normal: THREE.DataTexture } {
  const h = new Float32Array(size * size);
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const n = tileFbm(x / size, y / size, 8, 5, 21);
      const blades = tileNoise((x / size) * 96, (y / size) * 24, 96, 3);
      const hh = n * 0.7 + blades * 0.3;
      h[y * size + x] = hh;
      const v = 0.72 + 0.5 * (hh - 0.5);
      const i = (y * size + x) * 4;
      data[i] = data[i + 1] = data[i + 2] = Math.max(0, Math.min(255, v * 255));
      data[i + 3] = 255;
    }
  }
  const map = new THREE.DataTexture(data, size, size);
  map.colorSpace = THREE.SRGBColorSpace;
  map.wrapS = map.wrapT = THREE.RepeatWrapping;
  map.generateMipmaps = true;
  map.minFilter = THREE.LinearMipmapLinearFilter;
  map.needsUpdate = true;
  return { map, normal: normalsFrom(h, size, 3) };
}

/** Water: rolling swell plus chop, tiling, as normals. */
export function makeWaterNormals(size = 256): THREE.DataTexture {
  const h = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = x / size, v = y / size;
      let s = 0;
      for (let k = 0; k < 6; k++) {
        const a = hash2(k, 1) * Math.PI * 2;
        const fx = Math.round(Math.cos(a) * (2 + k * 2)), fy = Math.round(Math.sin(a) * (2 + k * 2));
        s += Math.sin((u * fx + v * fy) * Math.PI * 2 + hash2(k, 2) * 6) / (1 + k * 0.6);
      }
      h[y * size + x] = s * 0.12 + tileFbm(u, v, 16, 3, 40) * 0.5;
    }
  }
  return normalsFrom(h, size, 8);
}

/** A soft round glow (lamp halos, distant lights, fireflies, flares). */
export function makeGlow(size = 64, hard = 0.0): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d')!;
  const grad = g.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  grad.addColorStop(0, 'rgba(255,255,255,1)');
  grad.addColorStop(Math.max(0.05, hard), 'rgba(255,255,255,0.8)');
  grad.addColorStop(0.4, 'rgba(255,255,255,0.18)');
  grad.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, size, size);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

/** A flare ring (lens flare's ghosts). */
export function makeRing(size = 128): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d')!;
  const grad = g.createRadialGradient(size / 2, size / 2, size * 0.3, size / 2, size / 2, size / 2);
  grad.addColorStop(0, 'rgba(255,255,255,0)');
  grad.addColorStop(0.7, 'rgba(255,255,255,0.35)');
  grad.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, size, size);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

export { tileFbm, hash2 };
