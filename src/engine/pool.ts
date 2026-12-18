// Pool de workers: cada uno atiende una llamada a la vez; los pedidos de render van al
// PageRenderer del hilo principal.
import type { Raster } from './image';
import type { WorkerAPI } from './worker';

type Fn = (...a: never[]) => unknown;
type Method = keyof WorkerAPI;
type Args<K extends Method> = WorkerAPI[K] extends Fn ? Parameters<WorkerAPI[K]> : never;
type Ret<K extends Method> = WorkerAPI[K] extends Fn ? Awaited<ReturnType<WorkerAPI[K]>> : never;

export type RenderFn = (page: number, dpi: number) => Promise<Raster | null>;
export type ProgressFn = (text: string, value: number) => void;

interface Slot {
  worker: Worker;
  busy: boolean;
}

let nextCall = 0;

export class WorkerPool {
  private slots: Slot[] = [];
  private waiting: ((s: Slot) => void)[] = [];
  private calls = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; progress?: ProgressFn }>();
  render: RenderFn = async () => null;

  constructor(size: number) {
    for (let i = 0; i < size; i++) {
      const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
      worker.onmessage = (e) => this.onMessage(worker, e.data);
      this.slots.push({ worker, busy: false });
    }
  }

  get size() {
    return this.slots.length;
  }

  private async onMessage(worker: Worker, msg: { type: string; [k: string]: unknown }) {
    if (msg.type === 'render') {
      const raster = await this.render(msg.page as number, msg.dpi as number);
      worker.postMessage({ type: 'rendered', id: msg.id, raster }, raster ? [raster.pixels.buffer] : []);
    } else if (msg.type === 'progress') {
      this.calls.get(msg.call as number)?.progress?.(msg.text as string, msg.value as number);
    } else if (msg.type === 'result') {
      const c = this.calls.get(msg.id as number);
      this.calls.delete(msg.id as number);
      if (msg.error) c?.reject(new Error(msg.error as string));
      else c?.resolve(msg.result);
    }
  }

  private acquire(): Promise<Slot> {
    const free = this.slots.find((s) => !s.busy);
    if (free) {
      free.busy = true;
      return Promise.resolve(free);
    }
    return new Promise((resolve) => this.waiting.push(resolve));
  }

  private release(slot: Slot) {
    const next = this.waiting.shift();
    if (next) next(slot);
    else slot.busy = false;
  }

  async call<K extends Method>(method: K, args: Args<K>, progress?: ProgressFn, transfer: Transferable[] = []): Promise<Ret<K>> {
    const slot = await this.acquire();
    try {
      const id = ++nextCall;
      return await new Promise<Ret<K>>((resolve, reject) => {
        this.calls.set(id, { resolve: resolve as (v: unknown) => void, reject, progress });
        slot.worker.postMessage({ type: 'call', id, method, args }, transfer);
      });
    } finally {
      this.release(slot);
    }
  }

  terminate() {
    this.slots.forEach((s) => s.worker.terminate());
  }
}

/** Cantidad de workers: como la app (hasta 4, dejando un núcleo libre). */
export function poolSize(pages: number) {
  const cores = navigator.hardwareConcurrency || 2;
  return Math.max(1, Math.min(4, cores - 1, pages));
}
