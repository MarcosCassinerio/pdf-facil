// Arma un PDF con una imagen por página (JPEG o MRC). Los bytes JPEG pasan tal cual al
// PDF (DCTDecode), sin recodificar.
import {
  PDFDocument,
  PDFName,
  concatTransformationMatrix,
  drawObject,
  popGraphicsState,
  pushGraphicsState,
} from 'pdf-lib';
import type { Size } from './image';

export interface EncodedImage {
  data: Uint8Array;
  width: number;
  height: number;
  components: 1 | 3;
}

/** Página MRC: fondo a color a baja resolución + máscara de texto nítida (1 bit) pintada con
 *  un primer plano de color a baja resolución. */
export interface MRCPage {
  pageSize: Size;
  background: EncodedImage;
  foreground: EncodedImage;
  /** 1 bit por píxel, filas alineadas a byte. Bit 0 = tinta (se pinta), 1 = papel. */
  mask: { bits: Uint8Array; width: number; height: number };
}

export type Payload = { kind: 'jpeg'; image: EncodedImage } | { kind: 'mrc'; page: MRCPage };

export interface PageItem {
  size: Size;
  payload: Payload;
}

export async function buildPDF(items: PageItem[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const ctx = doc.context;
  const jpegRef = (img: EncodedImage, extra: Record<string, unknown> = {}) =>
    ctx.register(
      ctx.stream(img.data, {
        Type: 'XObject',
        Subtype: 'Image',
        Width: img.width,
        Height: img.height,
        ColorSpace: img.components === 3 ? 'DeviceRGB' : 'DeviceGray',
        BitsPerComponent: 8,
        Filter: 'DCTDecode',
        ...extra,
      } as never),
    );
  for (const { size, payload } of items) {
    const page = doc.addPage([size.width, size.height]);
    const draw = (name: PDFName) =>
      page.pushOperators(
        pushGraphicsState(),
        concatTransformationMatrix(size.width, 0, 0, size.height, 0, 0),
        drawObject(name),
        popGraphicsState(),
      );
    if (payload.kind === 'jpeg') {
      draw(page.node.newXObject('Im', jpegRef(payload.image)));
    } else {
      const m = payload.page;
      draw(page.node.newXObject('Bg', jpegRef(m.background)));
      // Enmascarado explícito: la máscara (1 bit) puede tener otra resolución que la imagen.
      const maskRef = ctx.register(
        ctx.flateStream(m.mask.bits, {
          Type: 'XObject',
          Subtype: 'Image',
          Width: m.mask.width,
          Height: m.mask.height,
          ImageMask: true,
          BitsPerComponent: 1,
        } as never),
      );
      draw(page.node.newXObject('Fg', jpegRef(m.foreground, { Mask: maskRef })));
    }
  }
  return doc.save({ useObjectStreams: true });
}

/** Bytes que agrega el PDF además de las imágenes, medidos con un JPEG mínimo. */
export async function measureOverhead(tinyJpeg: EncodedImage): Promise<[number, number]> {
  const size = { width: 612, height: 792 };
  const item: PageItem = { size, payload: { kind: 'jpeg', image: tinyJpeg } };
  const one = (await buildPDF([item])).length;
  const three = (await buildPDF([item, item, item])).length;
  const n = tinyJpeg.data.length;
  const perPage = Math.max(0, Math.trunc((three - one) / 2) - n) + 64;
  const base = Math.max(0, one - n - perPage) + 256;
  return [base, perPage];
}
