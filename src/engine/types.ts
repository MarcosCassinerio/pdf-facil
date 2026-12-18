import type { Size } from './image';
import type { Payload } from './pdfbuild';

/** Parámetros de una variante MRC (texto nítido en máscara + fondo y color a baja resolución). */
export interface MRCParams {
  maskDPI: number;
  backgroundDPI: number;
  foregroundDPI: number;
  backgroundQuality: number;
  foregroundQuality: number;
}

export interface Option {
  label: string;
  dpi: number;
  quality: number;
  bytes: number;
  distortion: number;
  payload?: Payload;
  mrc?: MRCParams;
}

export interface PagePlan {
  index: number;
  size: Size;
  /** Frontera de Pareto ordenada de menos a más bytes (y de más a menos distorsión). */
  options: Option[];
  chosen: number;
}

/** Tamaño con que se dibuja cada imagen ("ancho x alto" en píxeles → mayor tamaño en puntos). */
export type DisplaySizes = Record<string, { width: number; height: number; pageCoverage: number }>;

export const sizeKey = (w: number, h: number) => `${w}x${h}`;

export type Progress = (text: string, value: number) => void;
