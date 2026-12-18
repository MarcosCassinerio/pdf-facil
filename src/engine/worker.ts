/// <reference lib="webworker" />
// Trabajo pesado fuera del hilo de la interfaz: jpegli y qpdf (WebAssembly), SSIM, MRC y la
// recompresión de imágenes. Port de RasterPlanner.analyze, MRC y NativeStages.swift.
import createPDFFacilModule from '../wasm/pdffacil.js';
import { type Raster, type Size, pixelSize, resize } from './image';
import { encodeMRC, layers, renderMRC, segment, type Segmentation } from './mrc';
import { buildPDF, measureOverhead, type EncodedImage, type MRCPage, type Payload } from './pdfbuild';
import type { DisplaySizes, MRCParams, Option } from './types';
import { sizeKey } from './types';

interface WasmImage {
  id: number; gen: number; width: number; height: number; bitsPerComponent: number;
  color: number; encoding: number; skip: boolean; streamLength: number; pageWidth: number; pageHeight: number;
}
interface QPDFDoc {
  ok(): boolean; encrypted(): boolean; pageCount(): number; images(): WasmImage[];
  rawStream(id: number, gen: number): Uint8Array | null;
  decodedSamples(id: number, gen: number): Uint8Array | null;
  replaceImage(id: number, gen: number, jpeg: Uint8Array, w: number, h: number): boolean;
  writeCompact(): Uint8Array | null;
  delete(): void;
}
interface RefPlanes {
  width(): number; height(): number;
  ssimJPEG(jpeg: Uint8Array): number;
  ssimRGB(rgb: Uint8Array, w: number, h: number): number;
  delete(): void;
}
interface Wasm {
  jpegEncode(px: Uint8Array, w: number, h: number, c: number, q: number, chroma444: boolean): Uint8Array | null;
  jpegDecode(jpeg: Uint8Array, gray: boolean): { width: number; height: number; components: number; pixels: Uint8Array } | null;
  qpdfPageCount(data: Uint8Array): number;
  QPDFDoc: new (data: Uint8Array) => QPDFDoc;
  RefPlanes: new (rgb: Uint8Array, w: number, h: number) => RefPlanes;
  resizeRGB(rgb: Uint8Array, w: number, h: number, w2: number, h2: number): Uint8Array | null;
}

const wasm: Promise<Wasm> = createPDFFacilModule() as Promise<Wasm>;
/** Tiempos acumulados (ms) por tipo de trabajo, para medir. */
const stats: Record<string, number> = {};
function timed<T>(key: string, f: () => T): T {
  const t = performance.now();
  try { return f(); } finally { stats[key] = (stats[key] ?? 0) + performance.now() - t; }
}
let M: Wasm;

// ---- RPC ------------------------------------------------------------------------------

let nextRender = 0;
const pendingRenders = new Map<number, (r: Raster | null) => void>();
let currentCall = 0;

/** La página dibujada a la resolución máxima (una por worker: la que está analizando). */
let master: { page: number; dpi: number; image: Raster } | null = null;

/** Tope de resolución de una página: 300 ppp o ~12 MP (las escaneadas a veces son enormes). */
function maxDPIFor(size: Size) {
  const inches = Math.max((size.width * size.height) / (72 * 72), 0.01);
  return Math.min(300, Math.sqrt(12_000_000 / inches));
}

/**
 * La página a los ppp pedidos. PDF.js dibuja cada página una sola vez, a la resolución
 * máxima, y las demás resoluciones salen de achicarla (promedio por área, en C++): dibujar
 * ~15 veces por página en el único hilo de la interfaz era el cuello de botella.
 */
async function render(page: number, dpi: number, size?: Size): Promise<Raster | null> {
  if (!size) return renderDirect(page, dpi);
  const top = maxDPIFor(size);
  if (!master || master.page !== page) {
    master = null;
    const img = await renderDirect(page, top);
    if (!img) return null;
    master = { page, dpi: top, image: img };
  }
  const [w, h] = pixelSize(size, dpi);
  const m = master.image;
  if (w === m.width && h === m.height) return m;
  if (w > m.width || h > m.height) return renderDirect(page, dpi);
  const px = timed('resize', () => M.resizeRGB(m.pixels, m.width, m.height, w, h));
  return px ? { width: w, height: h, components: 3, pixels: px } : null;
}

/** Pide al hilo principal la página renderizada (pdf.js) a los ppp dados. */
function renderDirect(page: number, dpi: number): Promise<Raster | null> {
  const id = ++nextRender;
  const t = performance.now();
  return new Promise((resolve) => {
    pendingRenders.set(id, (r) => { stats.render = (stats.render ?? 0) + performance.now() - t; resolve(r); });
    postMessage({ type: 'render', id, page, dpi });
  });
}

function progress(text: string, value: number) {
  postMessage({ type: 'progress', call: currentCall, text, value });
}

self.onmessage = async (e: MessageEvent) => {
  const msg = e.data;
  if (msg.type === 'rendered') {
    pendingRenders.get(msg.id)?.(msg.raster);
    pendingRenders.delete(msg.id);
    return;
  }
  if (msg.type !== 'call') return;
  try {
    M = await wasm;
    currentCall = msg.id;
    const fn = (api as Record<string, (...a: unknown[]) => Promise<unknown>>)[msg.method];
    const result = await fn(...msg.args);
    postMessage({ type: 'result', id: msg.id, result }, transferables(result));
  } catch (err) {
    postMessage({ type: 'result', id: msg.id, error: String((err as Error)?.stack ?? err) });
  }
};

function transferables(v: unknown, out: Transferable[] = [], seen = new Set<ArrayBuffer>()): Transferable[] {
  if (v instanceof Uint8Array) {
    if (!seen.has(v.buffer as ArrayBuffer) && v.byteOffset === 0 && v.byteLength === v.buffer.byteLength) {
      seen.add(v.buffer as ArrayBuffer);
      out.push(v.buffer as ArrayBuffer);
    }
  } else if (Array.isArray(v)) v.forEach((x) => transferables(x, out, seen));
  else if (v && typeof v === 'object') Object.values(v).forEach((x) => transferables(x, out, seen));
  return out;
}

// ---- JPEG -----------------------------------------------------------------------------

function encodeJPEG(img: Raster, quality: number, chroma444: boolean): Uint8Array | null {
  return timed('encode', () => M.jpegEncode(img.pixels, img.width, img.height, img.components, quality, chroma444));
}

function encoded(img: Raster, quality: number, chroma444: boolean): EncodedImage | null {
  const data = encodeJPEG(img, quality, chroma444);
  return data ? { data, width: img.width, height: img.height, components: img.components } : null;
}

function decodeJPEG(data: Uint8Array, gray = false): Raster | null {
  const d = timed('decode', () => M.jpegDecode(data, gray));
  if (!d) return null;
  return { width: d.width, height: d.height, components: d.components as 1 | 3, pixels: d.pixels };
}

// ---- Análisis de una página -----------------------------------------------------------

const dpiLadder = [300, 250, 210, 180, 150, 130, 115, 100, 88, 76, 66, 57, 50, 43, 37, 32, 27, 23, 19, 16, 13, 11, 9, 7, 6];
const qualities = [0.9, 0.76, 0.62, 0.48, 0.36, 0.26];
const lowQualities = [0.16, 0.08];
const mrcVariants: MRCParams[] = [
  { maskDPI: 300, backgroundDPI: 100, foregroundDPI: 50, backgroundQuality: 0.6, foregroundQuality: 0.6 },
  { maskDPI: 300, backgroundDPI: 75, foregroundDPI: 40, backgroundQuality: 0.5, foregroundQuality: 0.5 },
  { maskDPI: 250, backgroundDPI: 60, foregroundDPI: 30, backgroundQuality: 0.4, foregroundQuality: 0.45 },
  { maskDPI: 200, backgroundDPI: 45, foregroundDPI: 25, backgroundQuality: 0.3, foregroundQuality: 0.4 },
  { maskDPI: 150, backgroundDPI: 36, foregroundDPI: 20, backgroundQuality: 0.25, foregroundQuality: 0.35 },
  { maskDPI: 120, backgroundDPI: 30, foregroundDPI: 15, backgroundQuality: 0.2, foregroundQuality: 0.3 },
];

let overheadCache: [number, number] | null = null;
async function overhead(pages: number): Promise<number> {
  if (!overheadCache) {
    const tiny = encoded({ width: 8, height: 8, components: 3, pixels: new Uint8Array(192).fill(255) }, 0.5, false);
    overheadCache = tiny ? await measureOverhead(tiny) : [2000, 1500];
  }
  return overheadCache[0] + overheadCache[1] * pages;
}

/** Frontera de Pareto de (bytes, distorsión): se descartan solo las opciones dominadas. */
function paretoFrontier(options: Option[]): Option[] {
  const sorted = [...options].sort((a, b) => (a.bytes === b.bytes ? a.distortion - b.distortion : a.bytes - b.bytes));
  const frontier: Option[] = [];
  for (const o of sorted) {
    const last = frontier[frontier.length - 1];
    if (!last || o.distortion < last.distortion) frontier.push(o);
  }
  return frontier;
}

async function analyzePage(index: number, size: Size, share: number): Promise<Option[] | null> {
  const maxDPI = maxDPIFor(size);
  const metricDPI = Math.min(150, maxDPI);
  const ref = await render(index, metricDPI, size);
  if (!ref) return null;
  // Planos de referencia en WebAssembly (SSIM en C++: es lo que más tiempo lleva).
  const refPlanes = new M.RefPlanes(ref.pixels, ref.width, ref.height);
  try {
    return await analyzeWith(index, size, share, maxDPI, metricDPI, ref, refPlanes);
  } finally {
    refPlanes.delete();
  }
}

async function analyzeWith(index: number, size: Size, share: number, maxDPI: number, metricDPI: number,
                           ref: Raster, refPlanes: RefPlanes): Promise<Option[] | null> {

  // Franja útil de ppp: se MIDE el tamaño real a calidad media en cada escalón.
  const probeQ = 0.52;
  const ladder = dpiLadder.filter((d) => d <= maxDPI + 0.5);
  const probes = new Map<number, number>();
  // Sin caché (salvo la de referencia): en el iPhone la memoria es lo que más escasea.
  const imageAt = (dpi: number) => (dpi === metricDPI ? Promise.resolve(ref) : render(index, dpi, size));
  const measure = async (dpi: number) => {
    const cached = probes.get(dpi);
    if (cached !== undefined) return cached;
    const img = await imageAt(dpi);
    const b = img ? (encodeJPEG(img, probeQ, false)?.length ?? Infinity) : Infinity;
    probes.set(dpi, b);
    return b;
  };
  const high = share * 5, low = share / 14;
  const b1 = await measure(metricDPI);
  const half = ladder.reduce((a, b) => (Math.abs(b - metricDPI / 2) < Math.abs(a - metricDPI / 2) ? b : a), ladder[0] ?? metricDPI / 2);
  const k = Math.min(3.5, Math.max(0.8, Math.log(b1 / Math.max(await measure(half), 1)) / Math.log(metricDPI / half)));
  const guess = metricDPI * Math.pow(share / b1, 1 / k);
  let idx = ladder.findIndex((d) => d <= guess);
  if (idx < 0) idx = ladder.length - 1;
  while (idx < ladder.length - 1 && (await measure(ladder[idx])) > high) idx++;
  while (idx > 0 && (await measure(ladder[idx - 1])) <= high) idx--;
  const dpis: number[] = [];
  let j = idx;
  while (j < ladder.length && dpis.length < 6) {
    dpis.push(ladder[j]);
    if ((await measure(ladder[j])) < low) break;
    j++;
  }
  // Siempre algo por debajo, para poder forzar el techo si hace falta.
  dpis.push(...ladder.slice(Math.min(j + 1, ladder.length), Math.min(j + 3, ladder.length)));

  const options: Option[] = [];
  const lowDPIs = new Set(dpis.slice(-2));
  for (const dpi of dpis) {
    const image = await imageAt(dpi);
    if (!image) continue;
    const qs = lowDPIs.has(dpi) ? [...qualities, ...lowQualities] : qualities;
    for (const q of qs) {
      const jpeg = encodeJPEG(image, q, q >= 0.7);
      if (!jpeg) continue;
      const s = timed('ssim', () => refPlanes.ssimJPEG(jpeg));
      if (s < 0) continue;
      // Pequeña preferencia por más ppp a igual SSIM (se ve mejor al hacer zoom).
      const distortion = Math.max(0, 1 - s) + (0.0005 * (300 - dpi)) / 300;
      options.push({
        label: `${Math.trunc(dpi)} ppp · ${Math.trunc(q * 100)} %`,
        dpi, quality: q, bytes: jpeg.length, distortion,
        payload: jpeg.length <= share * 6
          ? { kind: 'jpeg', image: { data: jpeg, width: image.width, height: image.height, components: 3 } }
          : undefined,
      });
    }
  }
  // MRC: si con JPEG la página queda justa (SSIM < 0,97 dentro de lo que le toca), probar
  // separar el texto en una máscara nítida a color.
  const within = options.filter((o) => o.bytes <= share).map((o) => 1 - o.distortion);
  const bestWithinShare = within.length ? Math.max(...within) : 0;
  if (bestWithinShare < 0.97) options.push(...(await mrcOptions(index, size, maxDPI, refPlanes, share)));
  const frontier = paretoFrontier(options);
  return frontier.length ? frontier : null;
}

async function mrcOptions(index: number, size: Size, maxDPI: number, refPlanes: RefPlanes, share: number): Promise<Option[]> {
  const out: Option[] = [];
  let reference = null as { dpi: number; seg: Segmentation | null } | null;
  const perPage = await overhead(1);
  // De la más liviana a la más pesada; se corta cuando ya no tiene sentido para el presupuesto.
  for (const v of [...mrcVariants].reverse()) {
    const maskDPI = Math.min(v.maskDPI, maxDPI);
    if (reference?.dpi !== maskDPI) {
      const img = await render(index, maskDPI, size);
      if (!img) return out;
      // La segmentación solo depende de la resolución de la máscara: una vez por resolución.
      reference = { dpi: maskDPI, seg: timed('mrcSegment', () => segment(img, size, maskDPI)) };
    }
    const seg = reference.seg;
    const mrc = seg && timed('mrc', () => layers(seg, v.backgroundDPI, v.foregroundDPI,
      v.backgroundQuality, v.foregroundQuality, encodeJPEG));
    if (!mrc || !seg) break; // página tipo foto o en blanco: MRC no ayuda
    const bytes = Math.max(1, (await buildPDF([{ size, payload: { kind: 'mrc', page: mrc } }])).length - perPage);
    const shown = timed('mrcRender', () => mrcRender(mrc, refPlanes.width(), refPlanes.height(), seg));
    if (!shown) continue;
    const ssim = timed('ssim', () => refPlanes.ssimRGB(shown.pixels, shown.width, shown.height));
    if (ssim < 0) continue;
    const distortion = Math.max(0, 1 - ssim);
    const params: MRCParams = { ...v, maskDPI };
    out.push({
      label: `MRC ${Math.trunc(maskDPI)} ppp texto · fondo ${Math.trunc(v.backgroundDPI)} ppp`,
      dpi: maskDPI, quality: v.backgroundQuality, bytes, distortion,
      payload: bytes <= share * 6 ? { kind: 'mrc', page: mrc } : undefined, mrc: params,
    });
    if (bytes > share * 5) break;
  }
  return out;
}

function mrcRender(mrc: MRCPage, width: number, height: number, seg?: Segmentation): Raster | null {
  const bg = decodeJPEG(mrc.background.data), fg = decodeJPEG(mrc.foreground.data);
  return bg && fg ? renderMRC(mrc, bg, fg, width, height, seg) : null;
}

// ---- Recompresión solo de imágenes (el texto queda intacto) -------------------------------

const riDPI = (t: number) => 72 * Math.pow(300 / 72, t);
const riQuality = (t: number) => 0.35 + 0.57 * t;

async function imagesOnly(data: Uint8Array, budget: number, usage: DisplaySizes): Promise<{ data: Uint8Array; detail: string } | null> {
  const probe = new M.QPDFDoc(data);
  try {
    if (!probe.ok()) return null;
    const pageCount = probe.pageCount();
    const eligible = probe.images().filter((i) => !i.skip);
    if (eligible.length === 0) return null;
    // Escaneos (una imagen que cubre casi toda cada página): si para entrar hay que bajar mucho,
    // conviene la etapa de páginas como imagen.
    const fullPage = eligible.filter((i) => (usage[sizeKey(i.width, i.height)]?.pageCoverage ?? 0) > 0.8);
    const minT = fullPage.length >= pageCount ? 0.6 : 0;

    let evaluations = 0;
    const build = (targetDPI: number, q: number): Uint8Array | null => {
      evaluations++;
      progress(`Recomprimiendo imágenes (${Math.trunc(targetDPI)} ppp, calidad ${Math.trunc(q * 100)} %)`,
        Math.min(0.04 + 0.02 * evaluations, 0.4));
      const doc = new M.QPDFDoc(data);
      try {
        if (!doc.ok()) return null;
        for (const info of doc.images()) {
          if (info.skip) continue;
          const image = decodeImage(doc, info);
          if (!image) continue;
          let w = info.width, h = info.height;
          const shown = usage[sizeKey(info.width, info.height)] ?? { width: info.pageWidth, height: info.pageHeight };
          if (shown.width > 1 && shown.height > 1) {
            const s = Math.max((shown.width / 72) * targetDPI / w, (shown.height / 72) * targetDPI / h);
            // Solo se achica si supera 1,5 × los ppp objetivo.
            if (s < 1 / 1.5) {
              w = Math.max(1, Math.round(w * s));
              h = Math.max(1, Math.round(h * s));
            }
          }
          const scaled = resize(image, w, h);
          const jpeg = encodeJPEG(scaled, q, q >= 0.7);
          if (jpeg && jpeg.length < info.streamLength) doc.replaceImage(info.id, info.gen, jpeg, w, h);
        }
        const out = doc.writeCompact();
        return out && M.qpdfPageCount(out) === pageCount ? out : null;
      } finally {
        doc.delete();
      }
    };
    const describe = (dpi: number, q: number) =>
      `Imágenes a ${Math.trunc(dpi)} ppp como máximo, calidad ${Math.round(q * 100)} %. El texto quedó intacto.`;

    const top = build(riDPI(1), riQuality(1));
    if (top && top.length <= budget) return { data: top, detail: describe(riDPI(1), riQuality(1)) };
    const bottom = build(riDPI(minT), riQuality(minT));
    if (!bottom || bottom.length > budget) return null;
    // 1. Resolución y calidad juntas: el t más alto que entra.
    let lo = minT, hi = 1;
    let best = { data: bottom, t: minT };
    for (let i = 0; i < 7 && hi - lo > 0.02; i++) {
      const mid = (lo + hi) / 2;
      const d = build(riDPI(mid), riQuality(mid));
      if (d && d.length <= budget) { lo = mid; best = { data: d, t: mid }; } else hi = mid;
    }
    // 2. Con esa resolución fija, subir la calidad hasta llenar el techo.
    const fixedDPI = riDPI(best.t);
    let qLo = riQuality(best.t), qHi = 0.95;
    let result = { data: best.data, q: qLo };
    for (let i = 0; i < 6 && qHi - qLo > 0.01; i++) {
      const mid = (qLo + qHi) / 2;
      const d = build(fixedDPI, mid);
      if (d && d.length <= budget) { qLo = mid; result = { data: d, q: mid }; } else qHi = mid;
    }
    return { data: result.data, detail: describe(fixedDPI, result.q) };
  } finally {
    probe.delete();
  }
}

function decodeImage(doc: QPDFDoc, info: WasmImage): Raster | null {
  const gray = info.color === 1;
  if (info.encoding === 0) {
    const raw = doc.rawStream(info.id, info.gen);
    return raw ? decodeJPEG(raw, gray) : null;
  }
  if (info.encoding === 1) {
    const comps = gray ? 1 : 3;
    const samples = doc.decodedSamples(info.id, info.gen);
    if (!samples || samples.length < info.width * info.height * comps) return null;
    return { width: info.width, height: info.height, components: comps, pixels: samples.subarray(0, info.width * info.height * comps) };
  }
  return null;
}

// ---- API ------------------------------------------------------------------------------

const api = {
  async analyzePage(index: number, size: Size, share: number) {
    return analyzePage(index, size, share);
  },

  async stats() {
    return stats;
  },

  async overhead(pages: number) {
    return overhead(pages);
  },

  /** Genera los bytes de una opción elegida que no se guardó en el análisis. */
  async encodeOption(index: number, size: Size, option: Option): Promise<Payload | null> {
    const image = await render(index, option.dpi, size);
    if (!image) return null;
    if (option.mrc) {
      const v = option.mrc;
      const mrc = encodeMRC(image, size, v.maskDPI, v.backgroundDPI, v.foregroundDPI,
        v.backgroundQuality, v.foregroundQuality, encodeJPEG);
      return mrc ? { kind: 'mrc', page: mrc } : null;
    }
    const img = encoded(image, option.quality, option.quality >= 0.7);
    return img ? { kind: 'jpeg', image: img } : null;
  },

  /** JPEGs de una página a varios niveles de calidad (para el afinado). */
  async encodeQualities(index: number, size: Size, dpi: number, qs: number[]): Promise<(EncodedImage | null)[]> {
    const image = await render(index, dpi, size);
    if (!image) return qs.map(() => null);
    return qs.map((q) => encoded(image, q, q >= 0.7));
  },

  async encodeAt(index: number, size: Size, dpi: number, q: number): Promise<EncodedImage | null> {
    const image = await render(index, dpi, size);
    return image ? encoded(image, q, q >= 0.7) : null;
  },

  /** Optimización sin pérdida con qpdf. */
  async lossless(data: Uint8Array): Promise<Uint8Array | null> {
    const doc = new M.QPDFDoc(data);
    try {
      if (!doc.ok()) return null;
      const out = doc.writeCompact();
      return out && M.qpdfPageCount(out) === doc.pageCount() ? out : null;
    } finally {
      doc.delete();
    }
  },

  async imagesOnly(data: Uint8Array, budget: number, usage: DisplaySizes) {
    return imagesOnly(data, budget, usage);
  },

  async pageCount(data: Uint8Array): Promise<number> {
    return M.qpdfPageCount(data);
  },

  async encrypted(data: Uint8Array): Promise<boolean> {
    const doc = new M.QPDFDoc(data);
    try { return doc.encrypted(); } finally { doc.delete(); }
  },
};

export type WorkerAPI = typeof api;
