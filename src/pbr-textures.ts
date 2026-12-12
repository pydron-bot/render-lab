/**
 * Photorealistic PBR texture loader & map deriver (Nature plan Batch D).
 *
 * Loads compact Nano Banana WebP albedo textures from `public/textures/` asynchronously while allocating
 * immutable-dimension `DataTexture`s upfront so WebGPU never has to recreate or rebind GPU textures mid-frame.
 * On load, each albedo automatically derives seamless tangent-space normals (3×3 Scharr), a multi-scale
 * height/reveal field, cavity micro-AO, and per-texel roughness on an offscreen 2D canvas.
 */
import * as THREE from 'three/webgpu';
import { KTX2Loader } from 'three/examples/jsm/loaders/KTX2Loader.js';
import { tileFbm } from './tex';

export interface PbrMaterialMaps {
  /** sRGB albedo map (seamlessly tiling, or clamped for decals/interior). */
  albedo: THREE.Texture;
  /** Linear tangent-space normal map derived from the height field. */
  normal: THREE.Texture;
  /** Linear packed utility map: R = height / reveal (0..1), G = cavity micro-AO (0..1), B = roughness (0..1). */
  hra: THREE.Texture;
}

export interface PbrArrayMaps {
  /** 512×512×4 DataArrayTexture or CompressedArrayTexture: layer 0=grass, 1=alpine, 2=sand, 3=rock (keeps terrain well under WebGPU's 16-texture limit). */
  albedo: THREE.DataArrayTexture | THREE.CompressedArrayTexture;
  normal: THREE.DataArrayTexture | THREE.CompressedArrayTexture;
  hra: THREE.DataArrayTexture | THREE.CompressedArrayTexture;
}

export interface PbrLibrary {
  grass: PbrMaterialMaps;
  alpine: PbrMaterialMaps;
  sand: PbrMaterialMaps;
  rock: PbrMaterialMaps;
  /** Packed 4-layer array textures for multi-layer terrain (Batch D2). */
  terrainArray: PbrArrayMaps;
  cobble: PbrMaterialMaps;
  travertine: PbrMaterialMaps;
  /** Seamless pine/birch tree bark PBR maps. */
  bark: PbrMaterialMaps;
  /** Seamless conifer spruce/pine bough needles PBR maps. */
  coniferBough: PbrMaterialMaps;
  /** Clamped RGBA mip-flooded birch/maple broadleaf cluster card texture. */
  broadleafCard: THREE.Texture;
  /** Seamless vertical meadow grass blade vein texture. */
  grassBlade: THREE.Texture;
  /** RGBA moss & lichen patch decal (alpha in A, clamped). */
  decalMoss: THREE.Texture;
  /** 1-point perspective candlelit tavern/study interior atlas (clamped). */
  interiorTavern: THREE.Texture;
  /** High-frequency 256² tileable micro-grain detail normal map (Batch D5). */
  microNormal: THREE.DataTexture;
  /** Every texture to wire into the anisotropy / mipmap controls. */
  allTextures: THREE.Texture[];
  /** True when GPU-compressed KTX2 (BC7 / ASTC / ETC2) textures are active. */
  compressed: boolean;
  /** Active GPU texture format label (e.g. 'KTX2 BC7', 'KTX2 ASTC', 'WebP RGBA8'). */
  formatLabel: string;
  /** Resolves once all texture assets have finished loading (or fallen back). */
  ready: Promise<void>;
}

interface LoadSpec {
  file: string;
  size: number;
  baseRgb: [number, number, number];
  baseRough: number;
  normalStrength: number;
  heightMode: 'grass' | 'alpine' | 'sand' | 'rock' | 'cobble' | 'travertine' | 'bark' | 'conifer';
  roughRange: [number, number];
}

function makeDataTex(
  data: Uint8Array,
  size: number,
  srgb: boolean,
  clamp = false,
): THREE.DataTexture {
  const t = new THREE.DataTexture(data, size, size);
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.wrapS = t.wrapT = clamp ? THREE.ClampToEdgeWrapping : THREE.RepeatWrapping;
  t.generateMipmaps = true;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.magFilter = THREE.LinearFilter;
  t.needsUpdate = true;
  return t;
}

interface DataPbrSet {
  albedo: THREE.DataTexture;
  normal: THREE.DataTexture;
  hra: THREE.DataTexture;
}
interface DataPbrArray {
  albedo: THREE.DataArrayTexture;
  normal: THREE.DataArrayTexture;
  hra: THREE.DataArrayTexture;
}

function fillPlaceholderSet(spec: LoadSpec): DataPbrSet {
  const n = spec.size;
  const pxCount = n * n;
  const alb = new Uint8Array(pxCount * 4);
  const nrm = new Uint8Array(pxCount * 4);
  const hra = new Uint8Array(pxCount * 4);
  const [br, bg, bb] = spec.baseRgb;
  const rByte = Math.round(spec.baseRough * 255);
  for (let i = 0; i < pxCount; i++) {
    const o = i * 4;
    alb[o] = br; alb[o + 1] = bg; alb[o + 2] = bb; alb[o + 3] = 255;
    nrm[o] = 128; nrm[o + 1] = 128; nrm[o + 2] = 255; nrm[o + 3] = 255;
    hra[o] = 128; hra[o + 1] = 220; hra[o + 2] = rByte; hra[o + 3] = 255;
  }
  return {
    albedo: makeDataTex(alb, n, true, false),
    normal: makeDataTex(nrm, n, false, false),
    hra: makeDataTex(hra, n, false, false),
  };
}

function makePlaceholderTex(size: number, rgba: [number, number, number, number], srgb: boolean, clamp: boolean): THREE.DataTexture {
  const buf = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    const o = i * 4;
    buf[o] = rgba[0]; buf[o + 1] = rgba[1]; buf[o + 2] = rgba[2]; buf[o + 3] = rgba[3];
  }
  return makeDataTex(buf, size, srgb, clamp);
}

/** Fast separable periodic box blur on a Float32Array (size×size) for multi-scale height & cavity AO. */
function periodicBoxBlur(src: Float32Array, size: number, radius: number): Float32Array {
  const tmp = new Float32Array(size * size);
  const dst = new Float32Array(size * size);
  const inv = 1 / (radius * 2 + 1);
  // Horizontal pass
  for (let y = 0; y < size; y++) {
    const row = y * size;
    let sum = 0;
    for (let dx = -radius; dx <= radius; dx++) sum += src[row + ((dx + size) % size)];
    for (let x = 0; x < size; x++) {
      tmp[row + x] = sum * inv;
      const oldX = (x - radius + size) % size;
      const newX = (x + radius + 1) % size;
      sum += src[row + newX] - src[row + oldX];
    }
  }
  // Vertical pass
  for (let x = 0; x < size; x++) {
    let sum = 0;
    for (let dy = -radius; dy <= radius; dy++) sum += tmp[((dy + size) % size) * size + x];
    for (let y = 0; y < size; y++) {
      dst[y * size + x] = sum * inv;
      const oldY = (y - radius + size) % size;
      const newY = (y + radius + 1) % size;
      sum += tmp[newY * size + x] - tmp[oldY * size + x];
    }
  }
  return dst;
}

/** Derive albedo pixels, height/reveal, cavity micro-AO, roughness, and Scharr tangent normals from a decoded image. */
function populatePbrSet(img: HTMLImageElement, set: DataPbrSet, spec: LoadSpec): void {
  const n = spec.size;
  const c = document.createElement('canvas');
  c.width = c.height = n;
  const ctx = c.getContext('2d')!;
  ctx.drawImage(img, 0, 0, n, n);
  const src = ctx.getImageData(0, 0, n, n).data;

  const albData = set.albedo.image.data as Uint8Array;
  const nrmData = set.normal.image.data as Uint8Array;
  const hraData = set.hra.image.data as Uint8Array;

  // Flip Y so canvas top-left matches DataTexture bottom-left UV origin cleanly.
  const rawH = new Float32Array(n * n);
  for (let y = 0; y < n; y++) {
    const srcRow = (n - 1 - y) * n;
    const dstRow = y * n;
    for (let x = 0; x < n; x++) {
      const si = (srcRow + x) * 4;
      const di = (dstRow + x) * 4;
      const r = src[si], g = src[si + 1], b = src[si + 2];
      albData[di] = r; albData[di + 1] = g; albData[di + 2] = b; albData[di + 3] = 255;

      const rf = r / 255, gf = g / 255, bf = b / 255;
      const lum = rf * 0.299 + gf * 0.587 + bf * 0.114;
      let h = lum;
      if (spec.heightMode === 'grass') {
        // Green grass blades sit proud of dark brown soil crevices
        const greenness = Math.max(0, gf - (rf * 0.65 + bf * 0.35));
        h = lum * 0.65 + greenness * 1.45;
      } else if (spec.heightMode === 'alpine') {
        h = lum * 0.85 + Math.max(0, rf - bf) * 0.25;
      } else if (spec.heightMode === 'sand') {
        // Pebbles have higher contrast against the surrounding sand bed
        h = lum * 0.88 + Math.abs(rf - bf) * 0.35;
      } else if (spec.heightMode === 'cobble') {
        // Raised granite cobbles are lighter & cooler grey than dark warm-brown/mossy mortar joints
        const warmMortar = Math.max(0, (rf - bf) * 0.7 + (gf - bf) * 0.45);
        h = lum * 1.25 - warmMortar * 0.75;
      } else if (spec.heightMode === 'travertine') {
        // Ashlar blocks sit proud of recessed dark mortar joints and pores
        h = lum;
      } else if (spec.heightMode === 'bark') {
        // Bark ridges stand proud of dark vertical fissures
        h = lum * 1.15;
      } else if (spec.heightMode === 'conifer') {
        // Sunlit needle tips stand proud of dark inner bough shadows
        h = lum * 0.72 + Math.max(0, gf - rf * 0.65) * 1.35;
      }
      rawH[dstRow + x] = h;
    }
  }

  // Multi-scale contrast extraction: combine local relief (high-pass) + macro height, then percentile-normalize.
  const blurRadius = Math.max(4, Math.round(n * (spec.heightMode === 'cobble' ? 0.035 : 0.025)));
  const lowH = periodicBoxBlur(rawH, n, blurRadius);
  const hField = new Float32Array(n * n);
  let minV = 1e9, maxV = -1e9;
  const hiMix = spec.heightMode === 'cobble' ? 0.48 : 0.35;
  for (let i = 0; i < n * n; i++) {
    const v = rawH[i] * (1 - hiMix) + (rawH[i] - lowH[i] + 0.5) * hiMix;
    hField[i] = v;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }
  // Soft 2% percentile stretch so outliers don't flatten the height range
  const span = Math.max(1e-4, maxV - minV);
  const loCut = minV + span * 0.04;
  const hiCut = maxV - span * 0.04;
  const invSpan = 1 / Math.max(1e-4, hiCut - loCut);
  for (let i = 0; i < n * n; i++) {
    let t = Math.max(0, Math.min(1, (hField[i] - loCut) * invSpan));
    if (spec.heightMode === 'cobble') {
      // Sculpt crisp domed stone crowns and well-defined recessed mortar trenches for POM + puddles
      t = t < 0.32 ? (t / 0.32) * 0.22 : 0.22 + Math.pow((t - 0.32) / 0.68, 0.72) * 0.78;
    } else if (spec.heightMode === 'travertine') {
      t = Math.pow(t, 0.78);
    }
    hField[i] = t;
  }

  // Smooth cavity AO from local height relative to neighbourhood average
  const aoBlur = periodicBoxBlur(hField, n, Math.max(3, Math.round(n * 0.018)));
  const [rMin, rMax] = spec.roughRange;
  const str = spec.normalStrength;

  // Compute 3×3 Scharr tangent-space normals + pack HRA (R=height, G=micro-AO, B=roughness)
  for (let y = 0; y < n; y++) {
    const ym = ((y - 1 + n) % n) * n;
    const y0 = y * n;
    const yp = ((y + 1) % n) * n;
    for (let x = 0; x < n; x++) {
      const xm = (x - 1 + n) % n;
      const xp = (x + 1) % n;
      const tl = hField[ym + xm], tc = hField[ym + x], tr = hField[ym + xp];
      const ml = hField[y0 + xm], mc = hField[y0 + x], mr = hField[y0 + xp];
      const bl = hField[yp + xm], bc = hField[yp + x], br = hField[yp + xp];

      const dX = (3 * tr + 10 * mr + 3 * br - (3 * tl + 10 * ml + 3 * bl)) / 32;
      const dY = (3 * bl + 10 * bc + 3 * br - (3 * tl + 10 * tc + 3 * tr)) / 32;
      const nx = -dX * str;
      const ny = -dY * str;
      const nz = 1.0;
      const invLen = 1 / Math.hypot(nx, ny, nz);

      const di = (y0 + x) * 4;
      nrmData[di] = Math.round((nx * invLen * 0.5 + 0.5) * 255);
      nrmData[di + 1] = Math.round((ny * invLen * 0.5 + 0.5) * 255);
      nrmData[di + 2] = Math.round((nz * invLen * 0.5 + 0.5) * 255);
      nrmData[di + 3] = 255;

      // Cavity micro-AO: darker inside mortar joints / rock crevices (used by D5 interreflection AO & micro-shadowing)
      const rel = mc - aoBlur[y0 + x];
      const ao = Math.max(0.18, Math.min(1.0, 0.58 + mc * 0.34 + rel * 1.15));
      // Roughness: smoother on raised worn cobble/stone crowns, rougher in recessed mortar/soil
      const rough = rMax + (rMin - rMax) * mc;

      hraData[di] = Math.round(mc * 255);
      hraData[di + 1] = Math.round(ao * 255);
      hraData[di + 2] = Math.round(Math.max(0.05, Math.min(1, rough)) * 255);
      hraData[di + 3] = 255;
    }
  }

  set.albedo.needsUpdate = true;
  set.normal.needsUpdate = true;
  set.hra.needsUpdate = true;
}

function populatePlainTex(img: HTMLImageElement, tex: THREE.DataTexture, size: number): void {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const ctx = c.getContext('2d')!;
  ctx.drawImage(img, 0, 0, size, size);
  const src = ctx.getImageData(0, 0, size, size).data;
  const dst = tex.image.data as Uint8Array;
  for (let y = 0; y < size; y++) {
    const srcRow = (size - 1 - y) * size * 4;
    const dstRow = y * size * 4;
    dst.set(src.subarray(srcRow, srcRow + size * 4), dstRow);
  }
  tex.needsUpdate = true;
}

/** Generate a 256² tileable high-frequency mineral grain detail normal map (Batch D5). */
function makeMicroDetailNormal(size = 256): THREE.DataTexture {
  const h = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = x / size, v = y / size;
      // Crisp crystalline mineral pitting + fine sedimentary grain
      const f1 = tileFbm(u, v, 16, 4, 71);
      const f2 = tileFbm(u + 0.37, v + 0.61, 48, 2, 113);
      const ridge = 1 - Math.abs(f2 * 2 - 1);
      h[y * size + x] = f1 * 0.62 + ridge * 0.38;
    }
  }
  const data = new Uint8Array(size * size * 4);
  const str = 5.5;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const l = h[y * size + ((x - 1 + size) % size)];
      const r = h[y * size + ((x + 1) % size)];
      const d = h[((y - 1 + size) % size) * size + x];
      const u = h[((y + 1) % size) * size + x];
      const nx = (l - r) * str, ny = (d - u) * str, nz = 1;
      const inv = 1 / Math.hypot(nx, ny, nz);
      const i = (y * size + x) * 4;
      data[i] = Math.round((nx * inv * 0.5 + 0.5) * 255);
      data[i + 1] = Math.round((ny * inv * 0.5 + 0.5) * 255);
      data[i + 2] = Math.round((nz * inv * 0.5 + 0.5) * 255);
      data[i + 3] = 255;
    }
  }
  return makeDataTex(data, size, false, false);
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Failed to load texture ${url}`));
    img.src = url;
  });
}

function texUrl(file: string): string {
  // Respect Vite relative base (`./`) on both localhost and subpath static hosts (e.g. GitHub Pages).
  return new URL(`textures/${file}`, document.baseURI).href;
}

const SPECS: Record<'grass' | 'alpine' | 'sand' | 'rock' | 'cobble' | 'travertine' | 'bark' | 'conifer', LoadSpec> = {
  grass:      { file: 'terrain-grass.webp',    size: 512, baseRgb: [72, 102, 42],   baseRough: 0.88, normalStrength: 3.4, heightMode: 'grass',      roughRange: [0.78, 0.96] },
  alpine:     { file: 'terrain-alpine.webp',   size: 512, baseRgb: [118, 108, 66],  baseRough: 0.90, normalStrength: 3.2, heightMode: 'alpine',     roughRange: [0.80, 0.96] },
  sand:       { file: 'terrain-sand.webp',     size: 512, baseRgb: [164, 146, 114], baseRough: 0.78, normalStrength: 3.6, heightMode: 'sand',       roughRange: [0.62, 0.88] },
  rock:       { file: 'terrain-rock.webp',     size: 512, baseRgb: [116, 110, 102], baseRough: 0.84, normalStrength: 5.2, heightMode: 'rock',       roughRange: [0.70, 0.94] },
  cobble:     { file: 'plaza-cobble.webp',     size: 512, baseRgb: [122, 120, 116], baseRough: 0.72, normalStrength: 7.2, heightMode: 'cobble',     roughRange: [0.54, 0.92] },
  travertine: { file: 'stone-travertine.webp', size: 512, baseRgb: [198, 186, 162], baseRough: 0.66, normalStrength: 4.2, heightMode: 'travertine', roughRange: [0.52, 0.84] },
  bark:       { file: 'tree-bark.webp',        size: 512, baseRgb: [92, 72, 56],    baseRough: 0.90, normalStrength: 6.2, heightMode: 'bark',       roughRange: [0.80, 0.96] },
  conifer:    { file: 'leaf-conifer.webp',     size: 512, baseRgb: [46, 78, 38],    baseRough: 0.82, normalStrength: 4.6, heightMode: 'conifer',    roughRange: [0.68, 0.92] },
};

function makeDataArrayTex(
  data: Uint8Array,
  size: number,
  layers: number,
  srgb: boolean,
): THREE.DataArrayTexture {
  const t = new THREE.DataArrayTexture(data, size, size, layers);
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.generateMipmaps = true;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.magFilter = THREE.LinearFilter;
  t.needsUpdate = true;
  return t;
}

function copyIntoArrayLayer(arr: DataPbrArray, layer: number, set: DataPbrSet): void {
  const layerBytes = 512 * 512 * 4;
  const off = layer * layerBytes;
  (arr.albedo.image.data as Uint8Array).set(set.albedo.image.data as Uint8Array, off);
  (arr.normal.image.data as Uint8Array).set(set.normal.image.data as Uint8Array, off);
  (arr.hra.image.data as Uint8Array).set(set.hra.image.data as Uint8Array, off);
  arr.albedo.needsUpdate = true;
  arr.normal.needsUpdate = true;
  arr.hra.needsUpdate = true;
}

/** Create the shared PBR texture library immediately with placeholders and hydrate asynchronously from WebP files. */
export function buildPbrLibrary(): PbrLibrary {
  const grass = fillPlaceholderSet(SPECS.grass);
  const alpine = fillPlaceholderSet(SPECS.alpine);
  const sand = fillPlaceholderSet(SPECS.sand);
  const rock = fillPlaceholderSet(SPECS.rock);
  const cobble = fillPlaceholderSet(SPECS.cobble);
  const travertine = fillPlaceholderSet(SPECS.travertine);
  const bark = fillPlaceholderSet(SPECS.bark);
  const coniferBough = fillPlaceholderSet(SPECS.conifer);

  // Pack the 4 terrain layers into 3 DataArrayTextures (grass=0, alpine=1, sand=2, rock=3)
  const arrBytes = 512 * 512 * 4 * 4;
  const terrainArray: DataPbrArray = {
    albedo: makeDataArrayTex(new Uint8Array(arrBytes), 512, 4, true),
    normal: makeDataArrayTex(new Uint8Array(arrBytes), 512, 4, false),
    hra: makeDataArrayTex(new Uint8Array(arrBytes), 512, 4, false),
  };
  copyIntoArrayLayer(terrainArray, 0, grass);
  copyIntoArrayLayer(terrainArray, 1, alpine);
  copyIntoArrayLayer(terrainArray, 2, sand);
  copyIntoArrayLayer(terrainArray, 3, rock);

  const broadleafCard = makePlaceholderTex(512, [92, 134, 54, 255], true, true);
  // Seed broadleafCard placeholder with a soft circular leaf blob so initial frame before WebP loads isn't square
  {
    const d = broadleafCard.image.data as Uint8Array;
    for (let y = 0; y < 512; y++) {
      for (let x = 0; x < 512; x++) {
        const r = Math.hypot((x + 0.5) / 512 - 0.5, (y + 0.5) / 512 - 0.5);
        d[(y * 512 + x) * 4 + 3] = r < 0.42 ? 255 : 0;
      }
    }
    broadleafCard.needsUpdate = true;
  }
  const grassBlade = makePlaceholderTex(512, [96, 136, 52, 255], true, false);
  const decalMoss = makePlaceholderTex(512, [48, 72, 30, 0], true, true);
  const interiorTavern = makePlaceholderTex(1024, [96, 62, 34, 255], true, true);
  const microNormal = makeMicroDetailNormal(256);

  const entries: [DataPbrSet, LoadSpec, number][] = [
    [grass, SPECS.grass, 0],
    [alpine, SPECS.alpine, 1],
    [sand, SPECS.sand, 2],
    [rock, SPECS.rock, 3],
    [cobble, SPECS.cobble, -1],
    [travertine, SPECS.travertine, -1],
    [bark, SPECS.bark, -1],
    [coniferBough, SPECS.conifer, -1],
  ];

  const tasks: Promise<void>[] = entries.map(([set, spec, arrLayer]) =>
    loadImage(texUrl(spec.file))
      .then((img) => {
        populatePbrSet(img, set, spec);
        if (arrLayer >= 0) copyIntoArrayLayer(terrainArray, arrLayer, set);
      })
      .catch((e) => console.warn('[pbr-textures]', e)),
  );
  tasks.push(
    loadImage(texUrl('leaf-broadleaf.webp'))
      .then((img) => populatePlainTex(img, broadleafCard, 512))
      .catch((e) => console.warn('[pbr-textures]', e)),
    loadImage(texUrl('grass-blade.webp'))
      .then((img) => populatePlainTex(img, grassBlade, 512))
      .catch((e) => console.warn('[pbr-textures]', e)),
    loadImage(texUrl('decal-moss.webp'))
      .then((img) => populatePlainTex(img, decalMoss, 512))
      .catch((e) => console.warn('[pbr-textures]', e)),
    loadImage(texUrl('interior-tavern.webp'))
      .then((img) => populatePlainTex(img, interiorTavern, 1024))
      .catch((e) => console.warn('[pbr-textures]', e)),
  );

  const allTextures: THREE.Texture[] = [
    grass.albedo, grass.normal, grass.hra,
    alpine.albedo, alpine.normal, alpine.hra,
    sand.albedo, sand.normal, sand.hra,
    rock.albedo, rock.normal, rock.hra,
    terrainArray.albedo, terrainArray.normal, terrainArray.hra,
    cobble.albedo, cobble.normal, cobble.hra,
    travertine.albedo, travertine.normal, travertine.hra,
    bark.albedo, bark.normal, bark.hra,
    coniferBough.albedo, coniferBough.normal, coniferBough.hra,
    broadleafCard, grassBlade, decalMoss, interiorTavern, microNormal,
  ];

  return {
    grass, alpine, sand, rock, terrainArray, cobble, travertine,
    bark, coniferBough, broadleafCard, grassBlade,
    decalMoss, interiorTavern, microNormal,
    allTextures,
    compressed: false,
    formatLabel: 'WebP RGBA8',
    ready: Promise.all(tasks).then(() => undefined),
  };
}

function ktx2Url(file: string): string {
  return new URL(`textures-ktx2/${file}`, document.baseURI).href;
}

/** Combine 4 identical-format CompressedTextures into one 4-layer CompressedArrayTexture (BC7 / ASTC / ETC2). */
function packCompressedArray(layers: THREE.CompressedTexture[], srgb: boolean): THREE.CompressedArrayTexture {
  const ref = layers[0];
  const depth = layers.length;
  const mipCount = ref.mipmaps.length;
  const combinedMips: THREE.CompressedTextureMipmap[] = [];
  for (let m = 0; m < mipCount; m++) {
    const w = ref.mipmaps[m].width;
    const h = ref.mipmaps[m].height;
    const layerLen = ref.mipmaps[m].data.byteLength;
    const buf = new Uint8Array(layerLen * depth);
    for (let l = 0; l < depth; l++) {
      const src = layers[l].mipmaps[m].data;
      buf.set(new Uint8Array(src.buffer, src.byteOffset, src.byteLength), l * layerLen);
    }
    combinedMips.push({ data: buf, width: w, height: h });
  }
  const arr = new THREE.CompressedArrayTexture(combinedMips, ref.image.width, ref.image.height, depth, ref.format as THREE.CompressedPixelFormat, ref.type);
  arr.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  arr.wrapS = arr.wrapT = THREE.RepeatWrapping;
  arr.minFilter = THREE.LinearMipmapLinearFilter;
  arr.magFilter = THREE.LinearFilter;
  arr.generateMipmaps = false;
  arr.needsUpdate = true;
  return arr;
}

/**
 * Load GPU-compressed Basis Universal KTX2 textures (hardware BC7 on desktop, ASTC on Apple/iOS, ETC2 on Android)
 * cutting texture VRAM & bandwidth ~4–6× and skipping JS Scharr/blur map derivation. Falls back seamlessly to WebP.
 */
export async function buildPbrLibraryAsync(
  renderer: THREE.WebGPURenderer,
): Promise<{ pbr: PbrLibrary; ktx2: KTX2Loader | null }> {
  const ktx2 = new KTX2Loader();
  ktx2.setTranscoderPath(new URL('basis/', document.baseURI).href);
  ktx2.setWorkerLimit(4);
  ktx2.detectSupport(renderer);

  const cfg = (ktx2 as unknown as {
    workerConfig?: { bptcSupported?: boolean; astcSupported?: boolean; etc2Supported?: boolean; dxtSupported?: boolean };
  }).workerConfig;
  const formatLabel = cfg?.bptcSupported ? 'KTX2 BC7'
    : cfg?.astcSupported ? 'KTX2 ASTC'
    : cfg?.etc2Supported ? 'KTX2 ETC2'
    : cfg?.dxtSupported ? 'KTX2 DXT' : '';

  if (!formatLabel) {
    ktx2.dispose();
    return { pbr: buildPbrLibrary(), ktx2: null };
  }

  const loadTex = async (file: string, srgb: boolean, clamp = false): Promise<THREE.CompressedTexture> => {
    const t = await ktx2.loadAsync(ktx2Url(file));
    t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    t.wrapS = t.wrapT = clamp ? THREE.ClampToEdgeWrapping : THREE.RepeatWrapping;
    t.minFilter = THREE.LinearMipmapLinearFilter;
    t.magFilter = THREE.LinearFilter;
    t.generateMipmaps = false;
    t.needsUpdate = true;
    return t;
  };

  const loadSet = async (name: string): Promise<{ albedo: THREE.CompressedTexture; normal: THREE.CompressedTexture; hra: THREE.CompressedTexture }> => {
    const [albedo, normal, hra] = await Promise.all([
      loadTex(`${name}-albedo.ktx2`, true, false),
      loadTex(`${name}-normal.ktx2`, false, false),
      loadTex(`${name}-hra.ktx2`, false, false),
    ]);
    return { albedo, normal, hra };
  };

  try {
    const [
      grass, alpine, sand, rock, cobble, travertine, bark, coniferBough,
      broadleafCard, grassBlade, decalMoss, interiorTavern,
    ] = await Promise.all([
      loadSet('grass'),
      loadSet('alpine'),
      loadSet('sand'),
      loadSet('rock'),
      loadSet('cobble'),
      loadSet('travertine'),
      loadSet('bark'),
      loadSet('conifer'),
      loadTex('leaf-broadleaf.ktx2', true, true),
      loadTex('grass-blade.ktx2', true, false),
      loadTex('decal-moss.ktx2', true, true),
      loadTex('interior-tavern.ktx2', true, true),
    ]);

    const terrainArray: PbrArrayMaps = {
      albedo: packCompressedArray([grass.albedo, alpine.albedo, sand.albedo, rock.albedo], true),
      normal: packCompressedArray([grass.normal, alpine.normal, sand.normal, rock.normal], false),
      hra: packCompressedArray([grass.hra, alpine.hra, sand.hra, rock.hra], false),
    };
    const microNormal = makeMicroDetailNormal(256);

    const allTextures: THREE.Texture[] = [
      grass.albedo, grass.normal, grass.hra,
      alpine.albedo, alpine.normal, alpine.hra,
      sand.albedo, sand.normal, sand.hra,
      rock.albedo, rock.normal, rock.hra,
      terrainArray.albedo, terrainArray.normal, terrainArray.hra,
      cobble.albedo, cobble.normal, cobble.hra,
      travertine.albedo, travertine.normal, travertine.hra,
      bark.albedo, bark.normal, bark.hra,
      coniferBough.albedo, coniferBough.normal, coniferBough.hra,
      broadleafCard, grassBlade, decalMoss, interiorTavern, microNormal,
    ];

    return {
      pbr: {
        grass, alpine, sand, rock, terrainArray, cobble, travertine,
        bark, coniferBough, broadleafCard, grassBlade,
        decalMoss, interiorTavern, microNormal,
        allTextures,
        compressed: true,
        formatLabel,
        ready: Promise.resolve(),
      },
      ktx2,
    };
  } catch (e) {
    console.warn('[pbr-textures] KTX2 load failed, falling back to WebP:', e);
    ktx2.dispose();
    return { pbr: buildPbrLibrary(), ktx2: null };
  }
}
