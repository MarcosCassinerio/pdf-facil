// Renderizado de páginas con pdf.js (hilo principal) y tamaños con que se dibuja cada imagen.
import * as pdfjs from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { Raster, Size } from './image';
import { pixelSize } from './image';
import type { DisplaySizes } from './types';
import { sizeKey } from './types';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

export class LockedPDFError extends Error {}

export async function openPDF(data: Uint8Array): Promise<pdfjs.PDFDocumentProxy> {
  try {
    // pdf.js se queda con el buffer: se le pasa una copia.
    return await pdfjs.getDocument({ data: data.slice() }).promise;
  } catch (e) {
    if (e instanceof pdfjs.PasswordException) throw new LockedPDFError();
    throw e;
  }
}

/** Tamaño de la página en puntos, ya rotada (cropBox). */
export async function pageSizes(doc: pdfjs.PDFDocumentProxy): Promise<Size[]> {
  const out: Size[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const vp = (await doc.getPage(i)).getViewport({ scale: 1 });
    out.push({ width: vp.width, height: vp.height });
  }
  return out;
}

/** Renderiza en serie (una página a la vez): en el iPhone la memoria del lienzo es limitada. */
export class PageRenderer {
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private doc: pdfjs.PDFDocumentProxy) {}

  render(index: number, dpi: number): Promise<Raster | null> {
    const job = this.queue.then(() => this.renderNow(index, dpi));
    this.queue = job.catch(() => null);
    return job;
  }

  private async renderNow(index: number, dpi: number): Promise<Raster | null> {
    const page = await this.doc.getPage(index + 1);
    const vp = page.getViewport({ scale: dpi / 72 });
    const [w, h] = pixelSize({ width: vp.width / (dpi / 72), height: vp.height / (dpi / 72) }, dpi);
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    try {
      const ctx = canvas.getContext('2d', { willReadFrequently: true, alpha: false });
      if (!ctx) return null;
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, w, h);
      await page.render({
        canvas,
        canvasContext: ctx,
        viewport: vp,
        transform: [w / vp.width, 0, 0, h / vp.height, 0, 0],
        background: '#ffffff',
        // "print": PDF.js avanza sin requestAnimationFrame, que el navegador congela cuando la
        // pestaña no está a la vista. Así la compresión sigue aunque se cambie de pestaña.
        intent: 'print',
      }).promise;
      const rgba = ctx.getImageData(0, 0, w, h).data;
      const rgb = new Uint8Array(w * h * 3);
      for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
        rgb[j] = rgba[i];
        rgb[j + 1] = rgba[i + 1];
        rgb[j + 2] = rgba[i + 2];
      }
      return { width: w, height: h, components: 3, pixels: rgb };
    } catch {
      return null;
    } finally {
      // Safari libera la memoria del lienzo recién cuando su tamaño es 0.
      canvas.width = 0;
      canvas.height = 0;
      page.cleanup();
    }
  }
}

/**
 * Tamaño (en puntos) con que se dibuja cada imagen, siguiendo q/Q/cm/Do del contenido.
 * Clave: "ancho x alto" en píxeles de la imagen; valor: el mayor tamaño en que aparece.
 */
export async function displaySizes(doc: pdfjs.PDFDocumentProxy): Promise<DisplaySizes> {
  const { OPS } = pdfjs;
  const result: DisplaySizes = {};
  type M = [number, number, number, number, number, number];
  const mul = (m: M, n: M): M => [
    m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3],
    m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3],
    m[4] * n[0] + m[5] * n[2] + n[4], m[4] * n[1] + m[5] * n[3] + n[5],
  ];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const [x0, y0, x1, y1] = page.view;
    const pageArea = Math.max(Math.abs((x1 - x0) * (y1 - y0)), 1);
    const ops = await page.getOperatorList();
    const stack: M[] = [[1, 0, 0, 1, 0, 0]];
    const top = () => stack[stack.length - 1];
    for (let i = 0; i < ops.fnArray.length; i++) {
      const fn = ops.fnArray[i];
      const args = ops.argsArray[i] as unknown[];
      if (fn === OPS.save) stack.push(top());
      else if (fn === OPS.restore) { if (stack.length > 1) stack.pop(); }
      else if (fn === OPS.transform) stack[stack.length - 1] = mul(args as M, top());
      else if (fn === OPS.paintFormXObjectBegin) {
        stack.push(top());
        const m = args?.[0];
        if (Array.isArray(m) && m.length === 6) stack[stack.length - 1] = mul(m as M, top());
      } else if (fn === OPS.paintFormXObjectEnd) { if (stack.length > 1) stack.pop(); }
      else if (fn === OPS.paintImageXObject || fn === OPS.paintImageXObjectRepeat) {
        const w = Number(args?.[1]), h = Number(args?.[2]);
        if (!(w > 0 && h > 0)) continue;
        const t = top();
        const sw = Math.hypot(t[0], t[1]), sh = Math.hypot(t[2], t[3]);
        const k = sizeKey(w, h);
        const u = result[k] ?? { width: 0, height: 0, pageCoverage: 0 };
        u.width = Math.max(u.width, sw);
        u.height = Math.max(u.height, sh);
        u.pageCoverage = Math.max(u.pageCoverage, (sw * sh) / pageArea);
        result[k] = u;
      }
    }
    page.cleanup();
  }
  return result;
}
