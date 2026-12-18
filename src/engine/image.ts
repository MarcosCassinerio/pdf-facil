// Imágenes en memoria, reescalado y medida de calidad (SSIM).
// Port de PDFFacil/ImageCodec.swift.

/** Imagen con 1 (gris) o 3 (RGB) bytes por píxel, filas contiguas, fila 0 = arriba. */
export interface Raster {
  width: number;
  height: number;
  components: 1 | 3;
  pixels: Uint8Array;
}

export interface Size {
  width: number;
  height: number;
}

/** Tamaño en píxeles de una página (en puntos) a los ppp pedidos. */
export function pixelSize(page: Size, dpi: number): [number, number] {
  return [
    Math.max(1, Math.round((page.width * dpi) / 72)),
    Math.max(1, Math.round((page.height * dpi) / 72)),
  ];
}

/**
 * Reescala con calidad alta: promedio por área al achicar (sin aliasing) y bilineal al
 * agrandar, por eje.
 */
export function resize(src: Raster, width: number, height: number): Raster {
  if (src.width === width && src.height === height) return src;
  const c = src.components;
  const horiz = resampleAxis(src.pixels, src.width, src.height, c, width, true);
  const out = resampleAxis(horiz, width, src.height, c, height, false);
  return { width, height, components: c, pixels: out };
}

interface AxisWeights {
  starts: Int32Array;
  counts: Int32Array;
  offsets: Int32Array;
  weights: Float32Array;
}

/** Pesos de cada píxel de salida sobre los de entrada para un eje (len → n): promedio por
 *  área al achicar, bilineal con centros alineados al agrandar. */
function axisWeights(len: number, n: number): AxisWeights {
  const starts = new Int32Array(n), counts = new Int32Array(n), offsets = new Int32Array(n);
  const weights: number[] = [];
  const s = len / n;
  for (let i = 0; i < n; i++) {
    offsets[i] = weights.length;
    if (n < len) {
      const a = i * s, b = (i + 1) * s;
      const i0 = Math.floor(a), i1 = Math.min(len, Math.ceil(b));
      starts[i] = i0;
      counts[i] = i1 - i0;
      for (let k = i0; k < i1; k++) weights.push((Math.min(b, k + 1) - Math.max(a, k)) / s);
    } else {
      let x = (i + 0.5) * s - 0.5;
      if (x < 0) x = 0;
      if (x > len - 1) x = len - 1;
      const i0 = Math.floor(x), i1 = Math.min(len - 1, i0 + 1), f = x - i0;
      starts[i] = i0;
      if (i1 === i0) { counts[i] = 1; weights.push(1); } else { counts[i] = 2; weights.push(1 - f, f); }
    }
  }
  return { starts, counts, offsets, weights: Float32Array.from(weights) };
}

/** Reescala un eje. `horizontal`: cambia el ancho (w → n); si no, el alto (h → n).
 *  Siempre recorre la memoria por filas (lo rápido en JavaScript). */
function resampleAxis(src: Uint8Array, w: number, h: number, c: number, n: number, horizontal: boolean): Uint8Array {
  if ((horizontal ? w : h) === n) return src;
  const { starts, counts, offsets, weights } = axisWeights(horizontal ? w : h, n);
  if (horizontal) {
    const out = new Uint8Array(n * h * c);
    for (let y = 0; y < h; y++) {
      const rowIn = y * w * c, rowOut = y * n * c;
      for (let i = 0; i < n; i++) {
        const s0 = starts[i], cnt = counts[i], off = offsets[i];
        if (c === 3) {
          let r = 0.5, g = 0.5, b = 0.5;
          for (let k = 0; k < cnt; k++) {
            const wt = weights[off + k], p = rowIn + (s0 + k) * 3;
            r += src[p] * wt; g += src[p + 1] * wt; b += src[p + 2] * wt;
          }
          const o = rowOut + i * 3;
          out[o] = r > 255 ? 255 : r; out[o + 1] = g > 255 ? 255 : g; out[o + 2] = b > 255 ? 255 : b;
        } else {
          let v = 0.5;
          for (let k = 0; k < cnt; k++) v += src[rowIn + s0 + k] * weights[off + k];
          out[rowOut + i] = v > 255 ? 255 : v;
        }
      }
    }
    return out;
  }
  const rowLen = w * c;
  const out = new Uint8Array(rowLen * n);
  const acc = new Float32Array(rowLen);
  for (let i = 0; i < n; i++) {
    acc.fill(0.5);
    const s0 = starts[i], cnt = counts[i], off = offsets[i];
    for (let k = 0; k < cnt; k++) {
      const wt = weights[off + k], rowIn = (s0 + k) * rowLen;
      for (let j = 0; j < rowLen; j++) acc[j] += src[rowIn + j] * wt;
    }
    const rowOut = i * rowLen;
    for (let j = 0; j < rowLen; j++) { const v = acc[j]; out[rowOut + j] = v > 255 ? 255 : v; }
  }
  return out;
}

/** Convierte a RGB (los grises se replican). */
export function toRGB(r: Raster): Raster {
  if (r.components === 3) return r;
  const n = r.width * r.height;
  const out = new Uint8Array(n * 3);
  for (let i = 0; i < n; i++) {
    const v = r.pixels[i];
    out[i * 3] = v;
    out[i * 3 + 1] = v;
    out[i * 3 + 2] = v;
  }
  return { width: r.width, height: r.height, components: 3, pixels: out };
}

// ---- Calidad (SSIM) ---------------------------------------------------------------

/** Planos Y, Cb, Cr (solo para medir; nunca se escriben al archivo). Croma a media resolución. */
export interface Planes {
  width: number;
  height: number;
  y: Uint8Array;
  cb: Uint8Array;
  cr: Uint8Array;
  cw: number;
  ch: number;
}

export function planes(image: Raster, width: number, height: number): Planes {
  const img = toRGB(resize(image, width, height));
  const p = img.pixels;
  const y = new Uint8Array(width * height);
  const cw = Math.max(1, width >> 1), ch = Math.max(1, height >> 1);
  const cbAcc = new Int32Array(cw * ch), crAcc = new Int32Array(cw * ch), cnt = new Int32Array(cw * ch);
  for (let j = 0; j < height; j++) {
    const cj = Math.min(j >> 1, ch - 1);
    for (let i = 0; i < width; i++) {
      const o = (j * width + i) * 3;
      const r = p[o], g = p[o + 1], b = p[o + 2];
      y[j * width + i] = (77 * r + 150 * g + 29 * b) >> 8;
      const ci = cj * cw + Math.min(i >> 1, cw - 1);
      cbAcc[ci] += 128 + ((-43 * r - 85 * g + 128 * b) >> 8);
      crAcc[ci] += 128 + ((128 * r - 107 * g - 21 * b) >> 8);
      cnt[ci]++;
    }
  }
  const cb = new Uint8Array(cw * ch), cr = new Uint8Array(cw * ch);
  for (let i = 0; i < cw * ch; i++) {
    const d = Math.max(cnt[i], 1);
    cb[i] = Math.max(0, Math.min(255, Math.trunc(cbAcc[i] / d)));
    cr[i] = Math.max(0, Math.min(255, Math.trunc(crAcc[i] / d)));
  }
  return { width, height, y, cb, cr, cw, ch };
}

/** SSIM combinado: 80 % luminancia + 10 % cada canal de color (penaliza perder color). */
export function ssimPlanes(a: Planes, b: Planes): number {
  const sy = ssim(a.y, b.y, a.width, a.height);
  const scb = ssim(a.cb, b.cb, a.cw, a.ch);
  const scr = ssim(a.cr, b.cr, a.cw, a.ch);
  return 0.8 * sy + 0.1 * scb + 0.1 * scr;
}

/** SSIM de un canal con ventanas de 8×8 y paso 4 (sumas por celdas de 4×4). */
export function ssim(x: Uint8Array, y: Uint8Array, width: number, height: number): number {
  const cwN = Math.floor(width / 4), chN = Math.floor(height / 4);
  if (cwN < 2 || chN < 2) {
    if (x.length !== y.length) return 0;
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return 0;
    return 1;
  }
  const cells = cwN * chN;
  const sx = new Float32Array(cells), sy = new Float32Array(cells);
  const sxx = new Float32Array(cells), syy = new Float32Array(cells), sxy = new Float32Array(cells);
  for (let cj = 0; cj < chN; cj++) {
    for (let ci = 0; ci < cwN; ci++) {
      let a = 0, b = 0, aa = 0, bb = 0, ab = 0;
      for (let j = cj * 4; j < cj * 4 + 4; j++) {
        const row = j * width;
        for (let i = ci * 4; i < ci * 4 + 4; i++) {
          const u = x[row + i], v = y[row + i];
          a += u; b += v; aa += u * u; bb += v * v; ab += u * v;
        }
      }
      const k = cj * cwN + ci;
      sx[k] = a; sy[k] = b; sxx[k] = aa; syy[k] = bb; sxy[k] = ab;
    }
  }
  const c1 = 6.5025, c2 = 58.5225, n = 64;
  let total = 0, count = 0;
  for (let cj = 0; cj < chN - 1; cj++) {
    for (let ci = 0; ci < cwN - 1; ci++) {
      const k = cj * cwN + ci, k2 = k + cwN;
      const a = sx[k] + sx[k + 1] + sx[k2] + sx[k2 + 1];
      const b = sy[k] + sy[k + 1] + sy[k2] + sy[k2 + 1];
      const aa = sxx[k] + sxx[k + 1] + sxx[k2] + sxx[k2 + 1];
      const bb = syy[k] + syy[k + 1] + syy[k2] + syy[k2 + 1];
      const ab = sxy[k] + sxy[k + 1] + sxy[k2] + sxy[k2 + 1];
      const mx = a / n, my = b / n;
      const vx = Math.max(0, aa / n - mx * mx), vy = Math.max(0, bb / n - my * my), cov = ab / n - mx * my;
      total += ((2 * mx * my + c1) * (2 * cov + c2)) / ((mx * mx + my * my + c1) * (vx + vy + c2));
      count++;
    }
  }
  return total / Math.max(count, 1);
}
