// Codificador MRC (Mixed Raster Content, modelo ITU-T T.44, parecido a DjVu).
// Port de PDFFacil/MRCEncoder.swift; ver ahí la descripción completa de cada paso.
import { type Raster, type Size, resize } from './image';
import type { EncodedImage, MRCPage } from './pdfbuild';

export type JPEGEncoder = (img: Raster, quality: number, chroma444: boolean) => Uint8Array | null;

const sauvolaK = 0.25;
const sauvolaR = 128;
const minContrast = 10;
const maxInkCoverage = 0.3;
const minInkCoverage = 0.0005;
const maxPhotoFraction = 0.5;
const photoFarPercent = 25;
const minInkContrast = 60;

/** Segmentación de una página a `maskDPI` (no depende de las capas): se calcula una vez y
 *  sirve para todas las variantes con esa resolución de máscara. */
export interface Segmentation {
  W: number;
  H: number;
  pageSize: Size;
  rgb: Uint8Array;
  luma: Uint8Array;
  mask: Uint8Array;
  halo: Uint8Array;
  bits: Uint8Array;
  /** Cobertura de tinta (0–255) ya reescalada, por tamaño pedido (para medir calidad). */
  coverage: Map<string, Uint8Array>;
}

/**
 * `reference`: la página en RGB a `maskDPI`, con fondo blanco. Devuelve null si la página no
 * tiene suficiente texto para que MRC ayude (p. ej. es casi toda foto) o si falla.
 */
export function segment(reference: Raster, pageSize: Size, maskDPI: number): Segmentation | null {
  const W = reference.width, H = reference.height;
  if (W < 16 || H < 16 || pageSize.width <= 0 || pageSize.height <= 0 || maskDPI <= 0 ||
      reference.components !== 3) return null;
  const n = W * H;
  const scale = maskDPI / 300;
  const rgb = reference.pixels;

  // Luminancia, solo interna (para segmentar; nunca se escribe al archivo).
  const luma = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const o = i * 3;
    luma[i] = (77 * rgb[o] + 150 * rgb[o + 1] + 29 * rgb[o + 2]) >> 8;
  }

  // Binarización de Sauvola → máscara (1 = tinta).
  const mask = new Uint8Array(n);
  let window = Math.round(maskDPI * 0.105);
  window = Math.min(63, Math.max(15, window)) | 1;
  sauvola(luma, W, H, window >> 1, mask);

  // Regiones de foto → fuera de la máscara (quedan en el fondo).
  const block = Math.max(8, Math.round(32 * scale));
  if (suppressPhotos(mask, luma, W, H, block) > maxPhotoFraction) return null;

  // Motas.
  const minArea = Math.max(2, Math.round(5 * scale * scale));
  const ink = removeSpecks(mask, W, H, minArea);
  const coverage = ink / n;
  if (coverage < minInkCoverage || coverage > maxInkCoverage) return null;

  const halo = dilate(mask, W, H, Math.max(1, Math.round(2 * scale)));
  return { W, H, pageSize, rgb, luma, mask, halo, bits: packMask(mask, W, H), coverage: new Map() };
}

/** Arma las capas de una variante a partir de la segmentación. */
export function layers(seg: Segmentation, backgroundDPI: number, foregroundDPI: number,
                       backgroundQuality: number, foregroundQuality: number, encode: JPEGEncoder): MRCPage | null {
  const { W, H, pageSize, rgb, luma, mask, halo } = seg;
  if (backgroundDPI <= 0 || foregroundDPI <= 0) return null;
  // Fondo: promedio de lo que no es tinta ni su halo.
  const [bgW, bgH] = layerSize(pageSize, backgroundDPI, W, H);
  const bg = downsample(rgb, halo, W, H, bgW, bgH);
  fillHoles(bg.pixels, bg.valid, bgW, bgH, 10_000);
  // Primer plano: color de la tinta ponderado por oscuridad, suavizado y extendido.
  const [fgW, fgH] = layerSize(pageSize, foregroundDPI, W, H);
  const fg = foreground(rgb, luma, mask, W, H, fgW, fgH);
  fillHoles(fg.pixels, fg.valid, fgW, fgH, 2);

  const bgJ = encode({ width: bgW, height: bgH, components: 3, pixels: bg.pixels }, clamp01(backgroundQuality), false);
  const fgJ = encode({ width: fgW, height: fgH, components: 3, pixels: fg.pixels }, clamp01(foregroundQuality), false);
  if (!bgJ || !fgJ) return null;
  const background: EncodedImage = { data: bgJ, width: bgW, height: bgH, components: 3 };
  const fgImage: EncodedImage = { data: fgJ, width: fgW, height: fgH, components: 3 };
  return { pageSize, background, foreground: fgImage, mask: { bits: seg.bits, width: W, height: H } };
}

export function encodeMRC(
  reference: Raster,
  pageSize: Size,
  maskDPI: number,
  backgroundDPI: number,
  foregroundDPI: number,
  backgroundQuality: number,
  foregroundQuality: number,
  encode: JPEGEncoder,
): MRCPage | null {
  const seg = segment(reference, pageSize, maskDPI);
  return seg && layers(seg, backgroundDPI, foregroundDPI, backgroundQuality, foregroundQuality, encode);
}

/**
 * Compone la página como se vería en el PDF, al tamaño dado, para medir la calidad.
 * `bg` y `fg` son las capas ya decodificadas.
 */
export function renderMRC(page: MRCPage, bg: Raster, fg: Raster, width: number, height: number,
                          seg?: Segmentation): Raster {
  const b = resize(bg, width, height).pixels;
  const f = resize(fg, width, height).pixels;
  const key = `${width}x${height}`;
  const a = seg?.coverage.get(key) ?? inkCoverage(page, width, height);
  seg?.coverage.set(key, a);
  const out = new Uint8Array(width * height * 3);
  for (let i = 0; i < width * height; i++) {
    const t = a[i] / 255;
    for (let c = 0; c < 3; c++) {
      const o = i * 3 + c;
      out[o] = Math.round(b[o] + (f[o] - b[o]) * t);
    }
  }
  return { width, height, components: 3, pixels: out };
}

function inkCoverage(page: MRCPage, width: number, height: number): Uint8Array {
  // Cobertura de tinta de la máscara (0–255) al tamaño final, interpolada como un visor.
  const { width: mw, height: mh, bits } = page.mask;
  const rowBytes = (mw + 7) >> 3;
  const ink = new Uint8Array(mw * mh);
  for (let y = 0; y < mh; y++) {
    for (let x = 0; x < mw; x++) {
      if ((bits[y * rowBytes + (x >> 3)] & (0x80 >> (x & 7))) === 0) ink[y * mw + x] = 255;
    }
  }
  return resize({ width: mw, height: mh, components: 1, pixels: ink }, width, height).pixels;
}

function clamp01(v: number) {
  return Math.max(0, Math.min(1, v));
}

function layerSize(pageSize: Size, dpi: number, maxW: number, maxH: number): [number, number] {
  return [
    Math.min(maxW, Math.max(1, Math.round((pageSize.width * dpi) / 72))),
    Math.min(maxH, Math.max(1, Math.round((pageSize.height * dpi) / 72))),
  ];
}

// ---- Segmentación ---------------------------------------------------------------

/** Sauvola: tinta si L < m·(1 + k·(s/R − 1)), con media y desvío en una ventana (2r+1)². */
function sauvola(L: Uint8Array, W: number, H: number, r: number, out: Uint8Array) {
  const colS = new Int32Array(W), colQ = new Int32Array(W);
  const preS = new Float64Array(W + 1), preQ = new Float64Array(W + 1);
  const addRow = (y: number, sign: number) => {
    const row = y * W;
    for (let x = 0; x < W; x++) {
      const v = L[row + x];
      colS[x] += sign * v;
      colQ[x] += sign * v * v;
    }
  };
  for (let y = 0; y <= Math.min(r, H - 1); y++) addRow(y, 1);
  const k = sauvolaK, invR = 1 / sauvolaR, minC = minContrast;
  for (let y = 0; y < H; y++) {
    if (y > 0) {
      if (y + r < H) addRow(y + r, 1);
      if (y - r - 1 >= 0) addRow(y - r - 1, -1);
    }
    const rows = Math.min(H - 1, y + r) - Math.max(0, y - r) + 1;
    preS[0] = 0; preQ[0] = 0;
    for (let x = 0; x < W; x++) {
      preS[x + 1] = preS[x] + colS[x];
      preQ[x + 1] = preQ[x] + colQ[x];
    }
    const row = y * W;
    for (let x = 0; x < W; x++) {
      const x0 = x - r < 0 ? 0 : x - r;
      const x1 = x + r >= W ? W - 1 : x + r;
      const cnt = (x1 - x0 + 1) * rows;
      const m = (preS[x1 + 1] - preS[x0]) / cnt;
      const l = L[row + x];
      if (l > m - minC) { out[row + x] = 0; continue; }
      const v = Math.max(0, (preQ[x1 + 1] - preQ[x0]) / cnt - m * m);
      const t = m * (1 + k * (Math.sqrt(v) * invR - 1));
      out[row + x] = l < t ? 1 : 0;
    }
  }
}

/** Dilatación binaria con un cuadrado de lado 2r+1 (separable). */
function dilate(src: Uint8Array, W: number, H: number, r: number): Uint8Array {
  const tmp = new Uint8Array(W * H), dst = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    const row = y * W;
    for (let x = 0; x < W; x++) {
      let v = 0;
      for (let d = Math.max(0, x - r); d <= Math.min(W - 1, x + r) && !v; d++) v = src[row + d];
      tmp[row + x] = v;
    }
  }
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      let v = 0;
      for (let d = Math.max(0, y - r); d <= Math.min(H - 1, y + r) && !v; d++) v = tmp[d * W + x];
      dst[y * W + x] = v;
    }
  }
  return dst;
}

/** Saca de la máscara los bloques de foto (el papel de un texto es un tono plano; una foto se
 *  reparte en muchos). Devuelve la fracción de la página clasificada como foto. */
function suppressPhotos(mask: Uint8Array, luma: Uint8Array, W: number, H: number, block: number): number {
  const bw = Math.ceil(W / block), bh = Math.ceil(H / block), nb = bw * bh, bins = 32;
  const hist = new Int32Array(nb * bins), clean = new Int32Array(nb);
  const inkCount = new Int32Array(nb), inkSum = new Int32Array(nb);
  for (let y = 0; y < H; y++) {
    const by = Math.floor(y / block), rowOff = y * W;
    for (let x = 0; x < W; x++) {
      const b = by * bw + Math.floor(x / block), l = luma[rowOff + x];
      if (mask[rowOff + x] === 0) {
        clean[b]++;
        hist[b * bins + (l >> 3)]++;
      } else {
        inkCount[b]++;
        inkSum[b] += l;
      }
    }
  }
  // 0 = texto/papel, 1 = foto, 2 = no se sabe (casi sin píxeles limpios para juzgar).
  const state = new Uint8Array(nb);
  for (let b = 0; b < nb; b++) {
    const bx = b % bw, by = Math.floor(b / bw);
    const area = (Math.min(W, (bx + 1) * block) - bx * block) * (Math.min(H, (by + 1) * block) - by * block);
    const c = clean[b];
    if (c * 10 < area) { state[b] = 2; continue; }
    let acc = 0, median = 0;
    for (let i = 0; i < bins; i++) {
      acc += hist[b * bins + i];
      if (acc * 2 >= c) { median = i; break; }
    }
    let far = 0;
    for (let i = 0; i < bins; i++) if (Math.abs(i - median) >= 3) far += hist[b * bins + i];
    const ink = inkCount[b];
    const weakInk = ink * 100 >= area && median * 8 + 4 - Math.trunc(inkSum[b] / Math.max(ink, 1)) < minInkContrast;
    state[b] = far * 100 > c * photoFarPercent || weakInk ? 1 : 0;
  }
  const photoNeighbors = (bx: number, by: number) => {
    let cnt = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      if (dx === 0 && dy === 0) continue;
      const x = bx + dx, y = by + dy;
      if (x >= 0 && y >= 0 && x < bw && y < bh && state[y * bw + x] === 1) cnt++;
    }
    return cnt;
  };
  const photo = new Uint8Array(nb);
  for (let by = 0; by < bh; by++) for (let bx = 0; bx < bw; bx++) {
    const s = state[by * bw + bx];
    const nbs = s === 0 ? 0 : photoNeighbors(bx, by);
    photo[by * bw + bx] = (s === 1 && nbs >= 2) || (s === 2 && nbs >= 3) ? 1 : 0;
  }
  const grown = photo.slice();
  for (let by = 0; by < bh; by++) for (let bx = 0; bx < bw; bx++) {
    if (!photo[by * bw + bx]) continue;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const x = bx + dx, y = by + dy;
      if (x >= 0 && y >= 0 && x < bw && y < bh) grown[y * bw + x] = 1;
    }
  }
  let photoArea = 0;
  for (let by = 0; by < bh; by++) {
    const y0 = by * block, y1 = Math.min(H, y0 + block);
    for (let bx = 0; bx < bw; bx++) {
      if (!grown[by * bw + bx]) continue;
      const x0 = bx * block, x1 = Math.min(W, x0 + block);
      photoArea += (x1 - x0) * (y1 - y0);
      for (let y = y0; y < y1; y++) mask.fill(0, y * W + x0, y * W + x1);
    }
  }
  return photoArea / (W * H);
}

/** Saca las componentes de tinta (8-conexas) de menos de `minArea` píxeles (union-find sobre
 *  tramos). Devuelve los píxeles de tinta que quedan. */
function removeSpecks(mask: Uint8Array, W: number, H: number, minArea: number): number {
  const start: number[] = [], end: number[] = [];
  const rowFirst = new Int32Array(H + 1);
  for (let y = 0; y < H; y++) {
    rowFirst[y] = start.length;
    const row = y * W;
    let x = 0;
    while (x < W) {
      if (mask[row + x] === 0) { x++; continue; }
      const s = x;
      while (x < W && mask[row + x] !== 0) x++;
      start.push(s); end.push(x - 1);
    }
  }
  rowFirst[H] = start.length;
  const runs = start.length;
  if (runs === 0) return 0;
  const p = new Int32Array(runs);
  for (let i = 0; i < runs; i++) p[i] = i;
  const find = (i: number) => {
    while (p[i] !== i) { p[i] = p[p[i]]; i = p[i]; }
    return i;
  };
  for (let y = 1; y < H; y++) {
    let i = rowFirst[y - 1];
    const aEnd = rowFirst[y];
    for (let j = rowFirst[y]; j < rowFirst[y + 1]; j++) {
      while (i < aEnd && end[i] + 1 < start[j]) i++;
      let t = i;
      while (t < aEnd && start[t] <= end[j] + 1) {
        const a = find(t), b = find(j);
        if (a !== b) p[Math.max(a, b)] = Math.min(a, b);
        t++;
      }
    }
  }
  const area = new Int32Array(runs);
  for (let r = 0; r < runs; r++) area[find(r)] += end[r] - start[r] + 1;
  let ink = 0;
  for (let y = 0; y < H; y++) {
    for (let r = rowFirst[y]; r < rowFirst[y + 1]; r++) {
      const len = end[r] - start[r] + 1;
      if (area[find(r)] < minArea) mask.fill(0, y * W + start[r], y * W + start[r] + len);
      else ink += len;
    }
  }
  return ink;
}

// ---- Capas --------------------------------------------------------------------------

interface Layer {
  pixels: Uint8Array; // RGB
  valid: Uint8Array;
}

/** Promedio por área de los píxeles con `select == 0` (la tinta y su halo se saltean). */
function downsample(rgb: Uint8Array, select: Uint8Array, W: number, H: number, outW: number, outH: number): Layer {
  const pixels = new Uint8Array(outW * outH * 3).fill(255);
  const valid = new Uint8Array(outW * outH);
  const xmap = new Int32Array(W);
  for (let x = 0; x < W; x++) xmap[x] = Math.floor((x * outW) / W);
  const acc = new Float64Array(outW * 4);
  let cy = 0;
  const flush = (row: number) => {
    for (let cx = 0; cx < outW; cx++) {
      const wsum = acc[cx * 4 + 3];
      if (wsum > 0) {
        const o = (row * outW + cx) * 3;
        for (let c = 0; c < 3; c++) pixels[o + c] = Math.min(255, Math.floor((acc[cx * 4 + c] + Math.floor(wsum / 2)) / wsum));
        valid[row * outW + cx] = 1;
      }
      acc[cx * 4] = 0; acc[cx * 4 + 1] = 0; acc[cx * 4 + 2] = 0; acc[cx * 4 + 3] = 0;
    }
  };
  for (let y = 0; y < H; y++) {
    const ny = Math.floor((y * outH) / H);
    if (ny !== cy) { flush(cy); cy = ny; }
    const rowOff = y * W;
    for (let x = 0; x < W; x++) {
      if (select[rowOff + x] !== 0) continue;
      const p = (rowOff + x) * 3, q = xmap[x] * 4;
      acc[q] += rgb[p]; acc[q + 1] += rgb[p + 1]; acc[q + 2] += rgb[p + 2]; acc[q + 3] += 1;
    }
  }
  flush(cy);
  return { pixels, valid };
}

/** Color de la tinta por celda: promedio ponderado por oscuridad², luego convolución 3×3
 *  normalizada que lo extiende una celda alrededor de la tinta. */
function foreground(rgb: Uint8Array, luma: Uint8Array, mask: Uint8Array, W: number, H: number,
                    outW: number, outH: number): Layer {
  const cells = outW * outH;
  const acc = new Float32Array(cells * 4);
  const xmap = new Int32Array(W);
  for (let x = 0; x < W; x++) xmap[x] = Math.floor((x * outW) / W);
  for (let y = 0; y < H; y++) {
    const rowOff = y * W, cellRow = Math.floor((y * outH) / H) * outW;
    for (let x = 0; x < W; x++) {
      if (mask[rowOff + x] === 0) continue;
      const p = (rowOff + x) * 3, q = (cellRow + xmap[x]) * 4;
      const d = 256 - luma[rowOff + x], w = d * d;
      acc[q] += rgb[p] * w; acc[q + 1] += rgb[p + 1] * w; acc[q + 2] += rgb[p + 2] * w; acc[q + 3] += w;
    }
  }
  const pixels = new Uint8Array(cells * 3).fill(255);
  const valid = new Uint8Array(cells);
  for (let cy = 0; cy < outH; cy++) {
    for (let cx = 0; cx < outW; cx++) {
      let r = 0, g = 0, b = 0, w = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = cy + dy;
        if (yy < 0 || yy >= outH) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = cx + dx;
          if (xx < 0 || xx >= outW) continue;
          const q = (yy * outW + xx) * 4;
          const k = dx === 0 && dy === 0 ? 2 : 1;
          r += acc[q] * k; g += acc[q + 1] * k; b += acc[q + 2] * k; w += acc[q + 3] * k;
        }
      }
      if (w <= 0) continue;
      const o = (cy * outW + cx) * 3;
      pixels[o] = Math.min(255, Math.round(r / w));
      pixels[o + 1] = Math.min(255, Math.round(g / w));
      pixels[o + 2] = Math.min(255, Math.round(b / w));
      valid[cy * outW + cx] = 1;
    }
  }
  return { pixels, valid };
}

/** Rellena las celdas inválidas con el promedio de sus vecinas válidas, anillo por anillo; lo
 *  que quede, con el promedio de todas las válidas. */
function fillHoles(px: Uint8Array, valid: Uint8Array, w: number, h: number, maxPasses: number) {
  let todo: number[] = [];
  const sum = [0, 0, 0];
  let cnt = 0;
  for (let i = 0; i < w * h; i++) {
    if (valid[i]) { sum[0] += px[i * 3]; sum[1] += px[i * 3 + 1]; sum[2] += px[i * 3 + 2]; cnt++; }
    else todo.push(i);
  }
  if (todo.length === 0) return;
  let pass = 0;
  while (todo.length > 0 && pass < maxPasses) {
    pass++;
    const filled: number[] = [];
    const rest: number[] = [];
    for (const i of todo) {
      const x = i % w, y = Math.floor(i / w);
      let r = 0, g = 0, b = 0, n = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= w) continue;
          const j = yy * w + xx;
          if (valid[j]) { r += px[j * 3]; g += px[j * 3 + 1]; b += px[j * 3 + 2]; n++; }
        }
      }
      if (n > 0) {
        filled.push(i, Math.floor((r + (n >> 1)) / n), Math.floor((g + (n >> 1)) / n), Math.floor((b + (n >> 1)) / n));
      } else rest.push(i);
    }
    if (filled.length === 0) break;
    for (let k = 0; k < filled.length; k += 4) {
      const i = filled[k];
      px[i * 3] = filled[k + 1]; px[i * 3 + 1] = filled[k + 2]; px[i * 3 + 2] = filled[k + 3];
      valid[i] = 1;
    }
    todo = rest;
  }
  const mean = cnt > 0 ? sum.map((s) => Math.floor((s + (cnt >> 1)) / cnt)) : [255, 255, 255];
  for (const i of todo) { px[i * 3] = mean[0]; px[i * 3 + 1] = mean[1]; px[i * 3 + 2] = mean[2]; }
}

/** Empaqueta la máscara en 1 bit por píxel: bit 0 = tinta (se pinta), 1 = papel. */
function packMask(mask: Uint8Array, W: number, H: number): Uint8Array {
  const rowBytes = (W + 7) >> 3;
  const bits = new Uint8Array(rowBytes * H).fill(0xff);
  for (let y = 0; y < H; y++) {
    const row = y * W, out = y * rowBytes;
    for (let x = 0; x < W; x++) {
      if (mask[row + x] !== 0) bits[out + (x >> 3)] &= ~(0x80 >> (x & 7));
    }
  }
  return bits;
}
