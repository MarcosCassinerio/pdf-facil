// Motor de compresión: port de PDFFacil/Compressor.swift y RasterPlanner.swift.
// Busca el archivo de mayor calidad que entre en `maxBytes`, de lo menos a lo más invasivo:
// 1. Si el original ya entra, se devuelve tal cual.
// 2. Optimización sin pérdida (qpdf).
// 3. Recompresión solo de las imágenes (el texto queda como texto).
// 4. Páginas como imagen a color, repartiendo el tamaño entre páginas según cuánto gana cada
//    una (SSIM), llenando el techo lo más posible y verificando el PDF final.
// El techo es obligatorio: solo si es físicamente imposible devuelve el más chico con fits = false.
import { PDFDocument } from 'pdf-lib';
import type { Size } from './image';
import { buildPDF, type PageItem, type Payload } from './pdfbuild';
import { WorkerPool, poolSize } from './pool';
import { LockedPDFError, PageRenderer, displaySizes, openPDF, pageSizes } from './renderer';
import type { Option, PagePlan, Progress } from './types';

export interface CompressionMethod {
  name: string;
  detail: string;
  /** El texto sigue siendo texto (se puede seleccionar y buscar). */
  keepsText: boolean;
  /** Hubo que bajar mucho la calidad para respetar el techo. */
  lowQuality: boolean;
}

export interface CompressionAttempt {
  name: string;
  bytes: number;
  fits: boolean;
}

export interface CompressionResult {
  data: Uint8Array;
  bytes: number;
  originalBytes: number;
  /** null = el original ya cumplía y no se tocó. */
  method: CompressionMethod | null;
  fits: boolean;
  attempts: CompressionAttempt[];
}

export class PDFFacilError extends Error {}

export const errors = {
  unreadable: 'No se pudo abrir el PDF.',
  locked: 'El PDF está protegido con contraseña.',
  empty: 'El PDF no tiene páginas.',
};

/** Techo real: 0,1 MB menos que lo pedido; con 0,2 MB o menos, 20 % menos. */
export function safetyMargin(requested: number) {
  return requested > 200_000 ? requested - 100_000 : Math.trunc(requested * 0.8);
}

export async function compress(original: Uint8Array, maxBytes: number, progress: Progress): Promise<CompressionResult> {
  const originalBytes = original.length;
  if (originalBytes <= maxBytes) {
    return { data: original, bytes: originalBytes, originalBytes, method: null, fits: true, attempts: [] };
  }

  let doc;
  try {
    doc = await openPDF(original);
  } catch (e) {
    throw new PDFFacilError(e instanceof LockedPDFError ? errors.locked : errors.unreadable);
  }
  if (doc.numPages === 0) throw new PDFFacilError(errors.empty);

  const pool = new WorkerPool(poolSize(doc.numPages));
  try {
    const attempts: CompressionAttempt[] = [];
    let smallest: [CompressionMethod, Uint8Array] | null = null;
    const record = (method: CompressionMethod, data: Uint8Array) => {
      const fits = data.length <= maxBytes;
      attempts.push({ name: method.name, bytes: data.length, fits });
      if (!smallest || data.length < smallest[1].length) smallest = [method, data];
      return fits;
    };
    const finish = (method: CompressionMethod, data: Uint8Array, fits: boolean): CompressionResult => {
      progress('Listo', 1);
      return { data, bytes: data.length, originalBytes, method, fits, attempts: [...attempts].sort((a, b) => b.bytes - a.bytes) };
    };

    // 2. Sin pérdida.
    progress('Optimizando sin pérdida', 0.02);
    const lossless: CompressionMethod = {
      name: 'Sin pérdida', detail: 'Se reorganizó el archivo sin tocar el contenido.', keepsText: true, lowQuality: false,
    };
    let base = original;
    const optimized = await pool.call('lossless', [original]);
    if (optimized) {
      if (record(lossless, optimized)) return finish(lossless, optimized, true);
      if (optimized.length < base.length) base = optimized;
    }

    // 3. Solo las imágenes; el texto queda intacto.
    progress('Recomprimiendo las imágenes', 0.04);
    const usage = await displaySizes(doc);
    const images = await pool.call('imagesOnly', [base, maxBytes, usage], progress);
    if (images && images.data.length <= maxBytes) {
      const m: CompressionMethod = { name: 'Imágenes recomprimidas', detail: images.detail, keepsText: true, lowQuality: false };
      record(m, images.data);
      return finish(m, images.data, true);
    }

    // 4. Páginas como imagen con reparto por página.
    const renderer = new PageRenderer(doc);
    pool.render = (page, dpi) => renderer.render(page, dpi);
    const plan = await new RasterPlanner(pool, await pageSizes(doc), maxBytes, progress).run();
    if (!plan) {
      if (smallest) return finish(smallest[0], smallest[1], false);
      throw new PDFFacilError(errors.unreadable);
    }
    const lowQuality = plan.minDPI < 100 || plan.minQuality < 0.4;
    const dpiText = plan.minDPI === plan.maxDPI ? `${Math.trunc(plan.minDPI)} ppp`
      : `entre ${Math.trunc(plan.minDPI)} y ${Math.trunc(plan.maxDPI)} ppp`;
    const raster: CompressionMethod = {
      name: 'Páginas como imagen, calidad ajustada página por página',
      detail: `${dpiText} · similitud con el original ${Math.round(plan.meanSSIM * 100)} %`
        + (plan.mrcPages > 0 ? ` · ${plan.mrcPages} pág. con el texto separado del fondo (MRC)` : ''),
      keepsText: false, lowQuality,
    };
    const fits = record(raster, plan.data) && plan.fits;
    const s = smallest as [CompressionMethod, Uint8Array] | null;
    if (!fits && s && s[1].length < plan.data.length) return finish(s[0], s[1], false);
    return finish(raster, plan.data, fits);
  } finally {
    pool.terminate();
    void doc.loadingTask.destroy();
  }
}

// ---- Páginas como imagen ------------------------------------------------------------------

interface PlanResult {
  data: Uint8Array;
  fits: boolean;
  minDPI: number;
  maxDPI: number;
  minQuality: number;
  meanSSIM: number;
  mrcPages: number;
}

class RasterPlanner {
  constructor(private pool: WorkerPool, private sizes: Size[], private budget: number, private progress: Progress) {}

  async run(): Promise<PlanResult | null> {
    const count = this.sizes.length;
    const overhead = await this.pool.call('overhead', [count]);
    const target = Math.max(1, Math.trunc(this.budget * 0.995) - overhead);
    const share = Math.max(1, Math.trunc(target / count));

    // 1. Analizar páginas en paralelo.
    let done = 0;
    const analyzed = await Promise.all(this.sizes.map(async (size, index) => {
      const options = await this.pool.call('analyzePage', [index, size, share]);
      done++;
      this.progress(`Analizando página ${done} de ${count}`, 0.05 + (0.75 * done) / count);
      return options ? ({ index, size, options, chosen: 0 } as PagePlan) : null;
    }));
    if (analyzed.some((p) => !p)) return null;
    const pages = analyzed as PagePlan[];

    // 2. Reparto.
    this.progress('Repartiendo el tamaño entre páginas', 0.82);
    const feasible = allocate(pages, target);

    // 3. Armado y verificación.
    this.progress('Armando el PDF', 0.88);
    let data = await this.assemble(pages);
    if (!data) return null;
    while (data.length > this.budget) {
      if (!stepDown(pages)) break;
      data = await this.assemble(pages);
      if (!data) return null;
    }
    // Con pocas páginas, afinar la calidad para aprovechar lo que sobra.
    if (count <= 4 && data.length <= this.budget) {
      this.progress('Afinando la calidad', 0.94);
      data = await this.refine(pages, data);
    }
    // Verificación: el PDF tiene que abrir con todas las páginas.
    const check = await PDFDocument.load(data, { updateMetadata: false }).then((d) => d.getPageCount(), () => -1);
    if (check !== count) return null;

    const chosen = pages.map((p) => p.options[p.chosen]);
    const jpegQ = chosen.filter((o) => !o.mrc).map((o) => o.quality);
    return {
      data,
      fits: feasible && data.length <= this.budget,
      minDPI: Math.min(...chosen.map((o) => o.dpi)),
      maxDPI: Math.max(...chosen.map((o) => o.dpi)),
      minQuality: jpegQ.length ? Math.min(...jpegQ) : 1,
      meanSSIM: 1 - chosen.reduce((s, o) => s + o.distortion, 0) / Math.max(pages.length, 1),
      mrcPages: chosen.filter((o) => o.mrc).length,
    };
  }

  private async payload(p: PagePlan): Promise<Payload | null> {
    const o = p.options[p.chosen];
    if (o.payload) return o.payload;
    const pl = await this.pool.call('encodeOption', [p.index, p.size, { ...o, payload: undefined }]);
    if (pl) o.payload = pl;
    return pl;
  }

  private async assemble(pages: PagePlan[]): Promise<Uint8Array | null> {
    const payloads = await Promise.all(pages.map((p) => this.payload(p)));
    if (payloads.some((x) => !x)) return null;
    return buildPDF(pages.map((p, i) => ({ size: p.size, payload: payloads[i]! })));
  }

  /** Sube la calidad de a poco (búsqueda binaria) en la página que más lo necesita mientras el
   *  PDF siga entrando en el techo. */
  private async refine(pages: PagePlan[], current: Uint8Array): Promise<Uint8Array> {
    let data = current;
    const order = [...pages.keys()].sort((a, b) =>
      pages[b].options[pages[b].chosen].distortion - pages[a].options[pages[a].chosen].distortion);
    for (const p of order) {
      const o = pages[p].options[pages[p].chosen];
      if (o.mrc) continue; // en MRC el texto ya va nítido
      let lo = o.quality, hi = 0.95;
      let best: Payload | null = null;
      for (let i = 0; i < 6 && hi - lo > 0.01; i++) {
        const mid = (lo + hi) / 2;
        const img = await this.pool.call('encodeAt', [pages[p].index, pages[p].size, o.dpi, mid]);
        if (!img) break;
        const trial: Payload = { kind: 'jpeg', image: img };
        const items: PageItem[] = pages.map((pg, k) => ({
          size: pg.size, payload: k === p ? trial : pg.options[pg.chosen].payload!,
        }));
        if ((await buildPDF(items)).length <= this.budget) { lo = mid; best = trial; } else hi = mid;
      }
      if (best && best.kind === 'jpeg') {
        pages[p].options[pages[p].chosen] = {
          label: `${Math.trunc(o.dpi)} ppp · ${Math.trunc(lo * 100)} %`, dpi: o.dpi, quality: lo,
          bytes: best.image.data.length, distortion: o.distortion, payload: best,
        };
        data = await buildPDF(pages.map((pg) => ({ size: pg.size, payload: pg.options[pg.chosen].payload! })));
      }
    }
    return data;
  }
}

/** Reparto con multiplicador de Lagrange + relleno greedy. false si ni con la opción mínima en
 *  todas las páginas se llega al objetivo. */
function allocate(pages: PagePlan[], target: number): boolean {
  const pick = (lambda: number) => {
    let total = 0;
    for (const p of pages) {
      let best = 0, bestCost = Infinity;
      p.options.forEach((o, j) => {
        const cost = o.distortion + lambda * o.bytes;
        if (cost < bestCost) { bestCost = cost; best = j; }
      });
      p.chosen = best;
      total += p.options[best].bytes;
    }
    return total;
  };
  if (pick(0) <= target) return true;
  let hi = 1e-3;
  while (pick(hi) > target && hi < 1e3) hi *= 4;
  if (pick(hi) > target) {
    for (const p of pages) p.chosen = 0;
    return false;
  }
  let lo = 0;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (pick(mid) > target) lo = mid; else hi = mid;
  }
  let total = pick(hi);
  // Relleno: con lo que sobra, subir la página que más gana por byte.
  for (;;) {
    let bestPage = -1, bestRatio = -Infinity;
    pages.forEach((p, i) => {
      const c = p.chosen;
      if (c + 1 >= p.options.length) return;
      const up = p.options[c + 1], cur = p.options[c];
      const db = up.bytes - cur.bytes;
      if (db <= 0 || total + db > target) return;
      const ratio = (cur.distortion - up.distortion) / db;
      if (ratio > bestRatio) { bestRatio = ratio; bestPage = i; }
    });
    if (bestPage < 0) break;
    const p = pages[bestPage];
    total += p.options[p.chosen + 1].bytes - p.options[p.chosen].bytes;
    p.chosen++;
  }
  return true;
}

/** Baja un escalón la página que menos calidad pierde por byte ahorrado. */
function stepDown(pages: PagePlan[]): boolean {
  let bestPage = -1, bestRatio = Infinity;
  pages.forEach((p, i) => {
    if (p.chosen <= 0) return;
    const cur = p.options[p.chosen], down = p.options[p.chosen - 1];
    const saved = Math.max(1, cur.bytes - down.bytes);
    const ratio = (down.distortion - cur.distortion) / saved;
    if (ratio < bestRatio) { bestRatio = ratio; bestPage = i; }
  });
  if (bestPage < 0) return false;
  pages[bestPage].chosen--;
  return true;
}

export type { Option };

// ---- Unir -------------------------------------------------------------------------------

export async function merge(files: Uint8Array[]): Promise<Uint8Array> {
  const merged = await PDFDocument.create();
  for (const bytes of files) {
    let src;
    try {
      src = await PDFDocument.load(bytes);
    } catch (e) {
      if (String(e).includes('encrypted')) throw new PDFFacilError(errors.locked);
      throw new PDFFacilError(errors.unreadable);
    }
    const pages = await merged.copyPages(src, src.getPageIndices());
    pages.forEach((p) => merged.addPage(p));
  }
  if (merged.getPageCount() === 0) throw new PDFFacilError(errors.empty);
  return merged.save({ useObjectStreams: true });
}

/** Cantidad de páginas (0 si no se puede leer). */
export async function countPages(data: Uint8Array): Promise<number> {
  try {
    const doc = await openPDF(data);
    const n = doc.numPages;
    void doc.loadingTask.destroy();
    return n;
  } catch {
    return 0;
  }
}
