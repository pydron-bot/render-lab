/**
 * Offline KTX2 (Basis Universal UASTC + Zstandard supercompression) texture encoder for Render Lab.
 *
 * Pre-bakes all PBR albedo, Scharr tangent normal, HRA (height/micro-AO/roughness), foliage, decal, interior,
 * and Character Corner textures into hardware-compressed `.ktx2` files with full mipmaps.
 * At runtime, Three's `KTX2Loader` transcodes directly to native BC7 (desktop), ASTC 4×4 (iOS/iPadOS/Apple),
 * or ETC2 (Android) — cutting VRAM & texture bandwidth ~4–6× and eliminating startup JS map derivation.
 *
 * Usage (requires sharp & ktx2-encoder, e.g. NODE_PATH=/tmp/ktx2-tool/node_modules node scripts/encode-ktx2.mjs):
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const sharp = require('/tmp/ktx2-tool/node_modules/sharp');
const { encodeToKTX2 } = await import('/tmp/ktx2-tool/node_modules/ktx2-encoder/dist/node/index.js');

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const TEX_IN = path.join(ROOT, 'public/textures');
const TEX_OUT = path.join(ROOT, 'public/textures-ktx2');
const MODELS_DIR = path.join(ROOT, 'public/models');
fs.mkdirSync(TEX_OUT, { recursive: true });

const SPECS = {
  grass:      { file: 'terrain-grass.webp',    size: 512, normalStrength: 3.4, heightMode: 'grass',      roughRange: [0.78, 0.96] },
  alpine:     { file: 'terrain-alpine.webp',   size: 512, normalStrength: 3.2, heightMode: 'alpine',     roughRange: [0.80, 0.96] },
  sand:       { file: 'terrain-sand.webp',     size: 512, normalStrength: 3.6, heightMode: 'sand',       roughRange: [0.62, 0.88] },
  rock:       { file: 'terrain-rock.webp',     size: 512, normalStrength: 5.2, heightMode: 'rock',       roughRange: [0.70, 0.94] },
  cobble:     { file: 'plaza-cobble.webp',     size: 512, normalStrength: 7.2, heightMode: 'cobble',     roughRange: [0.54, 0.92] },
  travertine: { file: 'stone-travertine.webp', size: 512, normalStrength: 4.2, heightMode: 'travertine', roughRange: [0.52, 0.84] },
  bark:       { file: 'tree-bark.webp',        size: 512, normalStrength: 6.2, heightMode: 'bark',       roughRange: [0.80, 0.96] },
  conifer:    { file: 'leaf-conifer.webp',     size: 512, normalStrength: 4.6, heightMode: 'conifer',    roughRange: [0.68, 0.92] },
};

function periodicBoxBlur(src, size, radius) {
  const tmp = new Float32Array(size * size);
  const dst = new Float32Array(size * size);
  const inv = 1 / (radius * 2 + 1);
  for (let y = 0; y < size; y++) {
    const row = y * size;
    let sum = 0;
    for (let dx = -radius; dx <= radius; dx++) sum += src[row + ((dx + size) % size)];
    for (let x = 0; x < size; x++) {
      tmp[row + x] = sum * inv;
      sum += src[row + ((x + radius + 1) % size)] - src[row + ((x - radius + size) % size)];
    }
  }
  for (let x = 0; x < size; x++) {
    let sum = 0;
    for (let dy = -radius; dy <= radius; dy++) sum += tmp[((dy + size) % size) * size + x];
    for (let y = 0; y < size; y++) {
      dst[y * size + x] = sum * inv;
      sum += tmp[((y + radius + 1) % size) * size + x] - tmp[((y - radius + size) % size) * size + x];
    }
  }
  return dst;
}

async function decodeRgba(filePath, size) {
  const { data } = await sharp(filePath)
    .resize(size, size, { fit: 'fill' })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

function flipRows(src, size) {
  const dst = new Uint8Array(size * size * 4);
  const rowBytes = size * 4;
  for (let y = 0; y < size; y++) {
    const srcOff = (size - 1 - y) * rowBytes;
    dst.set(src.subarray(srcOff, srcOff + rowBytes), y * rowBytes);
  }
  return dst;
}

function derivePbrSet(src, spec) {
  const n = spec.size;
  const albData = new Uint8Array(n * n * 4);
  const nrmData = new Uint8Array(n * n * 4);
  const hraData = new Uint8Array(n * n * 4);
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
        const greenness = Math.max(0, gf - (rf * 0.65 + bf * 0.35));
        h = lum * 0.65 + greenness * 1.45;
      } else if (spec.heightMode === 'alpine') {
        h = lum * 0.85 + Math.max(0, rf - bf) * 0.25;
      } else if (spec.heightMode === 'sand') {
        h = lum * 0.88 + Math.abs(rf - bf) * 0.35;
      } else if (spec.heightMode === 'cobble') {
        const warmMortar = Math.max(0, (rf - bf) * 0.7 + (gf - bf) * 0.45);
        h = lum * 1.25 - warmMortar * 0.75;
      } else if (spec.heightMode === 'travertine') {
        h = lum;
      } else if (spec.heightMode === 'bark') {
        h = lum * 1.15;
      } else if (spec.heightMode === 'conifer') {
        h = lum * 0.72 + Math.max(0, gf - rf * 0.65) * 1.35;
      }
      rawH[dstRow + x] = h;
    }
  }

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
  const span = Math.max(1e-4, maxV - minV);
  const loCut = minV + span * 0.04;
  const hiCut = maxV - span * 0.04;
  const invSpan = 1 / Math.max(1e-4, hiCut - loCut);
  for (let i = 0; i < n * n; i++) {
    let t = Math.max(0, Math.min(1, (hField[i] - loCut) * invSpan));
    if (spec.heightMode === 'cobble') {
      t = t < 0.32 ? (t / 0.32) * 0.22 : 0.22 + Math.pow((t - 0.32) / 0.68, 0.72) * 0.78;
    } else if (spec.heightMode === 'travertine') {
      t = Math.pow(t, 0.78);
    }
    hField[i] = t;
  }

  const aoBlur = periodicBoxBlur(hField, n, Math.max(3, Math.round(n * 0.018)));
  const [rMin, rMax] = spec.roughRange;
  const str = spec.normalStrength;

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
      const nx = -dX * str, ny = -dY * str, nz = 1.0;
      const invLen = 1 / Math.hypot(nx, ny, nz);

      const di = (y0 + x) * 4;
      nrmData[di] = Math.round((nx * invLen * 0.5 + 0.5) * 255);
      nrmData[di + 1] = Math.round((ny * invLen * 0.5 + 0.5) * 255);
      nrmData[di + 2] = Math.round((nz * invLen * 0.5 + 0.5) * 255);
      nrmData[di + 3] = 255;

      const rel = mc - aoBlur[y0 + x];
      const ao = Math.max(0.18, Math.min(1.0, 0.58 + mc * 0.34 + rel * 1.15));
      const rough = rMax + (rMin - rMax) * mc;
      hraData[di] = Math.round(mc * 255);
      hraData[di + 1] = Math.round(ao * 255);
      hraData[di + 2] = Math.round(Math.max(0.05, Math.min(1, rough)) * 255);
      hraData[di + 3] = 255;
    }
  }
  return { albData, nrmData, hraData };
}

async function writeKtx2(outPath, rgba, size, { srgb, rdo = 2.0 }) {
  const ktxBytes = await encodeToKTX2(rgba, {
    isUASTC: true,
    isKTX2File: true,
    needSupercompression: true,
    enableRDO: true,
    rdoQualityLevel: rdo,
    uastcLDRQualityLevel: 2,
    generateMipmap: true,
    isSetKTX2SRGBTransferFunc: srgb,
    isPerceptual: srgb,
    isYFlip: false,
    imageDecoder: async (buf) => ({ width: size, height: size, data: buf }),
  });
  fs.writeFileSync(outPath, ktxBytes);
  return ktxBytes.byteLength;
}

let totalBytes = 0;
let count = 0;
for (const [name, spec] of Object.entries(SPECS)) {
  const raw = await decodeRgba(path.join(TEX_IN, spec.file), spec.size);
  const { albData, nrmData, hraData } = derivePbrSet(raw, spec);
  const b1 = await writeKtx2(path.join(TEX_OUT, `${name}-albedo.ktx2`), albData, spec.size, { srgb: true, rdo: 2.2 });
  const b2 = await writeKtx2(path.join(TEX_OUT, `${name}-normal.ktx2`), nrmData, spec.size, { srgb: false, rdo: 1.2 });
  const b3 = await writeKtx2(path.join(TEX_OUT, `${name}-hra.ktx2`), hraData, spec.size, { srgb: false, rdo: 2.0 });
  totalBytes += b1 + b2 + b3;
  count += 3;
  console.log(`${name.padEnd(11)} albedo=${(b1/1024).toFixed(0)}KB  normal=${(b2/1024).toFixed(0)}KB  hra=${(b3/1024).toFixed(0)}KB`);
}

for (const [file, outName, size, srgb, rdo] of [
  ['leaf-broadleaf.webp', 'leaf-broadleaf.ktx2', 512, true, 1.5],
  ['grass-blade.webp', 'grass-blade.ktx2', 512, true, 1.8],
  ['decal-moss.webp', 'decal-moss.ktx2', 512, true, 1.8],
  ['interior-tavern.webp', 'interior-tavern.ktx2', 1024, true, 2.2],
]) {
  const raw = flipRows(await decodeRgba(path.join(TEX_IN, file), size), size);
  const b = await writeKtx2(path.join(TEX_OUT, outName), raw, size, { srgb, rdo });
  totalBytes += b; count++;
  console.log(`${outName.padEnd(24)} ${(b/1024).toFixed(0)}KB`);
}

// Lee Perry-Smith head textures (pre-flipped vertically so KTX2 flipY=false matches TextureLoader flipY=true!)
for (const [file, outName, size, srgb, rdo] of [
  ['LeePerrySmith-col.jpg', 'LeePerrySmith-col.ktx2', 1024, true, 1.8],
  ['LeePerrySmith-norm.jpg', 'LeePerrySmith-norm.ktx2', 1024, false, 1.0],
]) {
  const raw = flipRows(await decodeRgba(path.join(MODELS_DIR, file), size), size);
  const b = await writeKtx2(path.join(MODELS_DIR, outName), raw, size, { srgb, rdo });
  totalBytes += b; count++;
  console.log(`${outName.padEnd(24)} ${(b/1024).toFixed(0)}KB`);
}

console.log(`\nEncoded ${count} KTX2 textures, total ${(totalBytes / 1024 / 1024).toFixed(2)} MB.`);
