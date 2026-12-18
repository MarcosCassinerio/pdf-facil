import './style.css';
import { type CompressionResult, PDFFacilError, compress, countPages, merge, safetyMargin } from './engine/compressor';
import { openPDF } from './engine/renderer';

// ---- Formato ---------------------------------------------------------------------------

const numFmt = new Intl.NumberFormat('es-AR', { maximumFractionDigits: 2 });
const formatNum = (v: number) => numFmt.format(v);
const parseNum = (s: string) => {
  const v = Number(s.trim().replace(',', '.'));
  return Number.isFinite(v) ? v : null;
};
/** Como ByteCountFormatter (.file): 1 MB = 1.000.000 bytes. */
function formatBytes(n: number) {
  if (n < 1_000_000) return `${Math.max(1, Math.round(n / 1000))} KB`;
  return `${new Intl.NumberFormat('es-AR', { maximumFractionDigits: 1 }).format(n / 1_000_000)} MB`;
}
const sizeLabel = (mb: number) => (mb < 1 ? `${Math.round(mb * 1000)} KB` : `${formatNum(mb)} MB`);
const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const $ = <T extends HTMLElement = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector(sel) as T;

interface PDFFile {
  id: number;
  name: string;
  data: Uint8Array;
  pages: number;
}
let nextId = 0;

async function readFile(file: File): Promise<PDFFile> {
  const data = new Uint8Array(await file.arrayBuffer());
  return { id: ++nextId, name: file.name, data, pages: await countPages(data) };
}

/**
 * Botón "Elegir PDF": un <label> con un <input type=file> real dentro de la página. Safari de
 * iPhone no abre (o no avisa) un selector creado y "tocado" por código fuera de la página.
 */
function filePicker(id: string, icon: string, multiple: boolean) {
  return `<label class="link-btn picker" id="${id}">${icon} <span></span>
    <input type="file" accept="application/pdf,.pdf"${multiple ? ' multiple' : ''}></label>`;
}

/** Llama a `onFiles` con lo elegido y deja el selector listo para volver a elegir lo mismo. */
function onPick(id: string, onFiles: (files: File[]) => Promise<void>) {
  const input = $<HTMLInputElement>(`#${id} input`);
  input.addEventListener('change', async () => {
    const files = [...(input.files ?? [])];
    input.value = '';
    if (!files.length) return;
    loading.add(id);
    renderCompress(); renderMerge();
    try {
      await onFiles(files);
    } finally {
      loading.delete(id);
      renderCompress(); renderMerge();
    }
  });
}

/** Selectores que están leyendo archivos. */
const loading = new Set<string>();
function setPicker(id: string, text: string, disabled: boolean) {
  const label = $(`#${id}`);
  $('span', label).textContent = loading.has(id) ? 'Cargando PDF…' : text;
  label.classList.toggle('disabled', disabled || loading.has(id));
  $<HTMLInputElement>('input', label).disabled = disabled || loading.has(id);
}

function alertError(e: unknown) {
  alert(e instanceof PDFFacilError ? e.message : 'No se pudo abrir el archivo.');
  if (!(e instanceof PDFFacilError)) console.error(e);
}

const baseName = (name: string) => name.replace(/\.pdf$/i, '');

// ---- Mientras trabaja -----------------------------------------------------------------------
// La pantalla no se apaga (si se bloquea, iOS pausa la página) y se pide confirmación antes de
// cerrarla. Al volver a la pestaña se vuelve a pedir: el navegador suelta el bloqueo al ocultarla.

let busy = 0;
let wakeLock: { release(): Promise<void> } | null = null;
async function keepAwake() {
  try {
    if (busy > 0 && !wakeLock && document.visibilityState === 'visible') {
      wakeLock = await (navigator as unknown as { wakeLock: { request(t: string): Promise<{ release(): Promise<void>; addEventListener(e: string, f: () => void): void }> } })
        .wakeLock.request('screen');
      (wakeLock as unknown as { addEventListener(e: string, f: () => void): void }).addEventListener('release', () => { wakeLock = null; });
    }
  } catch { /* sin soporte: no pasa nada */ }
}
document.addEventListener('visibilitychange', keepAwake);
addEventListener('beforeunload', (e) => { if (busy > 0) e.preventDefault(); });
async function whileBusy<T>(work: () => Promise<T>): Promise<T> {
  busy++;
  void keepAwake();
  try {
    return await work();
  } finally {
    busy--;
    if (busy === 0) { void wakeLock?.release(); wakeLock = null; }
  }
}

// ---- Estructura ------------------------------------------------------------------------

const presets = [0.5, 1, 2, 3, 5, 10];
const isStandalone = matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone;
const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

$('#app').innerHTML = `
<section class="screen active" id="compress">
  <div class="title-row"><h1>Comprimir PDF</h1><button class="icon-btn" id="info" aria-label="Información">ⓘ</button></div>
  ${!isStandalone && isIOS ? `<div class="card"><div class="row install-hint"><span class="file-icon">📲</span><div class="grow">Para tenerla como app: en Safari tocá <b>Compartir</b> y después <b>Agregar a inicio</b>. Funciona sin internet.</div></div></div>` : ''}
  <div class="section-header">1. Elegí el PDF</div>
  <div class="card"><div id="c-file"></div><div class="row">${filePicker('c-pick', '📁', false)}</div></div>
  <div class="section-header">2. ¿Cuánto puede pesar como máximo?</div>
  <div class="card">
    <div class="row"><div class="grow">Tamaño máximo</div>
      <div class="size-input"><input id="c-size" inputmode="decimal" autocomplete="off" /><span class="muted">MB</span></div></div>
    <div class="chips" id="c-chips"></div>
  </div>
  <div class="section-footer" id="c-footer"></div>
  <button class="primary" id="c-go"></button>
  <div class="section-footer" id="c-done-hint" hidden>Para comprimirlo de nuevo, elegí otro tamaño máximo.</div>
  <div class="progress" id="c-progress" hidden><progress max="1" value="0"></progress><div class="progress-text"></div>
    <div class="section-footer" style="margin:8px 0 0">Mientras tanto podés usar Unir u otra pestaña. Si cambiás de app o se bloquea el teléfono, iOS la pausa y sigue cuando volvés.</div></div>
  <div id="c-result"></div>
</section>

<section class="screen" id="merge">
  <div class="title-row"><h1>Unir PDFs</h1><button class="icon-btn" id="m-clear" hidden>Vaciar</button></div>
  <div class="section-header">1. PDFs en el orden en que se van a unir</div>
  <div class="card"><div id="m-list"></div><div class="row">${filePicker('m-pick', '➕', true)}</div></div>
  <div class="section-footer" id="m-hint"></div>
  <div id="m-step2" hidden>
    <div class="section-header">2. Nombre del archivo nuevo</div>
    <div class="card"><div class="row"><input class="text-input" id="m-name" placeholder="Unido" /></div></div>
    <button class="primary" id="m-go"></button>
  </div>
  <div id="m-result"></div>
</section>

<nav class="tabbar">
  <button class="on" data-tab="compress"><span class="ti">⇲</span>Comprimir</button>
  <button data-tab="merge"><span class="ti">⧉</span>Unir</button>
</nav>`;

document.querySelectorAll<HTMLButtonElement>('.tabbar button').forEach((b) =>
  b.addEventListener('click', () => showTab(b.dataset.tab!)));
/** Punto en la pestaña cuando terminó algo que no está a la vista. */
function markTab(tab: string) {
  document.querySelector(`.tabbar button[data-tab="${tab}"]`)?.classList.add('dot');
}
function showTab(tab: string) {
  document.querySelector(`.tabbar button[data-tab="${tab}"]`)?.classList.remove('dot');
  document.querySelectorAll('.tabbar button').forEach((x) => x.classList.toggle('on', (x as HTMLElement).dataset.tab === tab));
  document.querySelectorAll('.screen').forEach((s) => s.classList.toggle('active', s.id === tab));
  scrollTo(0, 0);
}

// ---- Comprimir ---------------------------------------------------------------------------

/** Una compresión hecha del archivo actual. */
interface Compression {
  result: CompressionResult;
  maxMB: number;
  at: Date;
}

const C = {
  input: null as PDFFile | null,
  maxMB: Number(localStorage.getItem('maxSizeMB')) || 3,
  running: false,
  /** Compresiones del archivo actual, la más nueva primero. Se vacía al cambiar de archivo. */
  history: [] as Compression[],
};
/** Ya se comprimió este archivo a este tamaño: el botón queda bloqueado hasta cambiarlo. */
const alreadyDone = () => C.history.some((h) => Math.abs(h.maxMB - C.maxMB) < 0.0005);
const sizeInput = $<HTMLInputElement>('#c-size');
sizeInput.value = formatNum(C.maxMB);
sizeInput.addEventListener('input', () => {
  const v = parseNum(sizeInput.value);
  if (v && v > 0) setMax(v, false);
});
sizeInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') sizeInput.blur(); });

function setMax(mb: number, updateField = true) {
  C.maxMB = mb;
  localStorage.setItem('maxSizeMB', String(mb));
  if (updateField) sizeInput.value = formatNum(mb);
  renderCompress();
}
const maxBytes = () => safetyMargin(Math.trunc(C.maxMB * 1_000_000));

onPick('c-pick', async ([file]) => {
  try {
    setCompressInput(await readFile(file));
  } catch (e) { alertError(e); }
});
function setCompressInput(f: PDFFile) {
  if (C.running) {
    alert('Esperá a que termine de comprimir el PDF actual.');
    return false;
  }
  C.input = f;
  C.history = [];
  renderCompress();
  return true;
}

$('#c-go').addEventListener('click', async () => {
  if (!C.input || C.running || alreadyDone()) return;
  sizeInput.blur();
  C.running = true;
  renderCompress();
  const bar = $<HTMLProgressElement>('#c-progress progress');
  const text = $('#c-progress .progress-text');
  bar.value = 0;
  text.textContent = '';
  const input = C.input;
  const maxMB = C.maxMB;
  try {
    const result = await whileBusy(() => compress(input.data, safetyMargin(Math.trunc(maxMB * 1_000_000)), (t, v) => {
      bar.value = v;
      text.textContent = `Probando: ${t}`;
    }));
    if (C.input === input) C.history.unshift({ result, maxMB, at: new Date() });
    // Si el usuario estaba en Unir, que sepa que terminó.
    if (!$('#compress').classList.contains('active')) markTab('compress');
  } catch (e) {
    alertError(e);
  }
  C.running = false;
  renderCompress();
});

function renderCompress() {
  const f = C.input;
  $('#c-file').innerHTML = f ? fileRow(f.name, `${formatBytes(f.data.length)} · ${f.pages} pág.`) : '';
  setPicker('c-pick', f ? 'Elegir otro PDF' : 'Elegir PDF', C.running);
  $('#c-chips').innerHTML = presets
    .map((mb) => `<button class="chip ${Math.abs(C.maxMB - mb) < 0.001 ? 'on' : ''}" data-mb="${mb}">${sizeLabel(mb)}</button>`)
    .join('');
  $('#c-footer').textContent =
    `Se apunta a ${formatBytes(maxBytes())} (un poco menos, por seguridad) con la mejor calidad posible. Los colores siempre se conservan.`;
  const go = $<HTMLButtonElement>('#c-go');
  const done = !C.running && alreadyDone();
  go.disabled = !f || C.running || !(C.maxMB > 0) || done;
  go.innerHTML = C.running ? '<span class="spinner"></span>Comprimiendo…'
    : done ? `Ya está comprimido a ${sizeLabel(C.maxMB)}` : 'Comprimir';
  $('#c-done-hint').hidden = !done;
  $('#c-progress').hidden = !C.running;
  $('#c-result').innerHTML = historyHTML();
}
$('#c-chips').addEventListener('click', (e) => {
  const mb = (e.target as HTMLElement).closest<HTMLElement>('[data-mb]')?.dataset.mb;
  if (mb) setMax(Number(mb));
});

/** Hora de cada compresión; la fecha solo si hay compresiones de días distintos. */
function whenLabel(at: Date) {
  const days = new Set(C.history.map((h) => h.at.toDateString()));
  const time = at.toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  if (days.size < 2) return time;
  return `${at.toLocaleDateString('es-AR', { day: 'numeric', month: 'numeric' })} ${time}`;
}

function historyHTML() {
  if (!C.history.length) return '';
  const [latest, ...older] = C.history;
  return `<div class="section-header">Resultado · máx. ${sizeLabel(latest.maxMB)} · ${whenLabel(latest.at)}</div>
    ${resultHTML(latest, 0)}
    ${older.length ? `<div class="section-header">Compresiones anteriores de este archivo</div>
      <div class="card">${older.map((h, k) => olderHTML(h, k + 1)).join('')}</div>` : ''}`;
}

/** Una compresión anterior, resumida. */
function olderHTML(h: Compression, i: number) {
  const r = h.result;
  const what = !r.method ? 'No hizo falta comprimirlo' : r.method.name;
  return `<div class="row"><div class="stack grow" style="gap:8px">
    <div class="before-after">
      <span class="small muted">${whenLabel(h.at)} · máx. ${sizeLabel(h.maxMB)}</span>
      <span class="${r.fits ? 'ok' : 'warn'}">${formatBytes(r.originalBytes)} → ${formatBytes(r.bytes)}</span>
    </div>
    <div class="small muted">${esc(what)}</div>
    ${actionsHTML(i)}
  </div></div>`;
}

function resultHTML(h: Compression, i: number) {
  const r = h.result;
  const label = sizeLabel(h.maxMB);
  let status;
  if (!r.method) status = `<div class="ok">✅ Ya pesa menos de ${label}. No hizo falta comprimirlo.</div>`;
  else if (r.fits) status = `<div class="ok">✅ Listo: pesa menos de ${label}, con margen</div>`;
  else status = `<div class="warn">⚠️ Es imposible llegar a ${label}: ni con la calidad al mínimo entra. Lo más chico posible es ${formatBytes(r.bytes)}.</div>`;
  let method = '';
  if (r.method) {
    const m = r.method;
    const note = m.lowQuality
      ? `<div class="small warn">⚠️ Para que entre en ${label} hubo que bajar mucho la calidad. Tocá Ver para revisar que se lea bien.</div>`
      : !m.keepsText ? '<div class="small muted">El texto quedó como imagen: se lee igual, pero no se puede copiar ni buscar.</div>' : '';
    method = `<div class="row"><div class="stack"><div>Método: ${esc(m.name)}</div><div class="small muted">${esc(m.detail)}</div>${note}</div></div>`;
  }
  const attempts = r.attempts.length
    ? `<div class="row"><details class="grow"><summary>Detalle de lo que se probó</summary>${r.attempts
        .map((a) => `<div class="attempt"><span>${esc(a.name)}</span><span class="${a.fits ? 'ok' : 'muted'}">${formatBytes(a.bytes)}</span></div>`)
        .join('')}</details></div>`
    : '';
  return `<div class="card">
    <div class="row">${status}</div>
    <div class="row"><div class="before-after">
      <div class="stack"><span class="small muted">Antes</span><span class="big">${formatBytes(r.originalBytes)}</span></div>
      <span class="muted">→</span>
      <div class="stack" style="align-items:flex-end"><span class="small muted">Ahora</span><span class="big ${r.fits ? 'ok' : 'warn'}">${formatBytes(r.bytes)}</span></div>
    </div></div>
    ${method}
    <div class="row">${actionsHTML(i)}</div>
    ${attempts}
  </div>`;
}

function compressedName(h: Compression) {
  return h.result.method ? `${baseName(C.input!.name)} (comprimido).pdf` : C.input!.name;
}
$('#c-result').addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>('[data-act]');
  const h = b && C.history[Number(b.dataset.i)];
  if (b && h) resultAction(b.dataset.act!, h.result.data, compressedName(h));
});

// ---- Unir -------------------------------------------------------------------------------

const Mg = { items: [] as PDFFile[], running: false, result: null as PDFFile | null };
const nameInput = $<HTMLInputElement>('#m-name');

onPick('m-pick', async (files) => {
  for (const file of files) {
    try {
      Mg.items.push(await readFile(file));
    } catch (e) { alertError(e); }
  }
  Mg.result = null;
  renderMerge();
});
$('#m-clear').addEventListener('click', () => { Mg.items = []; Mg.result = null; renderMerge(); });
$('#m-list').addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>('[data-op]');
  if (!b) return;
  const i = Number(b.dataset.i);
  const items = Mg.items;
  if (b.dataset.op === 'up' && i > 0) [items[i - 1], items[i]] = [items[i], items[i - 1]];
  if (b.dataset.op === 'down' && i < items.length - 1) [items[i + 1], items[i]] = [items[i], items[i + 1]];
  if (b.dataset.op === 'del') items.splice(i, 1);
  Mg.result = null;
  renderMerge();
});
$('#m-go').addEventListener('click', async () => {
  if (Mg.running) return;
  Mg.running = true;
  renderMerge();
  try {
    const data = await whileBusy(() => merge(Mg.items.map((x) => x.data)));
    const clean = nameInput.value.trim().replace(/\//g, '-');
    Mg.result = { id: ++nextId, name: `${clean || 'Unido'}.pdf`, data, pages: await countPages(data) };
  } catch (e) {
    alertError(e);
  }
  Mg.running = false;
  renderMerge();
});
$('#m-result').addEventListener('click', (e) => {
  const act = (e.target as HTMLElement).closest<HTMLElement>('[data-act]')?.dataset.act;
  if (!act || !Mg.result) return;
  if (act === 'compress') {
    if (setCompressInput({ ...Mg.result, id: ++nextId })) showTab('compress');
  } else resultAction(act, Mg.result.data, Mg.result.name);
});

function renderMerge() {
  const n = Mg.items.length;
  $('#m-list').innerHTML = Mg.items
    .map((it, i) => `<div class="row"><span class="num">${i + 1}</span>
      ${fileRowInner(it.name, `${it.pages} pág. · ${formatBytes(it.data.length)}`)}
      <span class="order-btns">
        <button data-op="up" data-i="${i}" ${i === 0 ? 'disabled' : ''} aria-label="Subir">↑</button>
        <button data-op="down" data-i="${i}" ${i === n - 1 ? 'disabled' : ''} aria-label="Bajar">↓</button>
        <button data-op="del" data-i="${i}" class="del" aria-label="Sacar">✕</button>
      </span></div>`)
    .join('');
  setPicker('m-pick', n ? 'Agregar más PDFs' : 'Elegir PDFs', Mg.running);
  $('#m-clear').hidden = n === 0;
  $('#m-hint').textContent = n > 1 ? 'Para cambiar el orden, usá las flechas ↑ ↓. Para sacar uno, tocá ✕.' : '';
  $('#m-step2').hidden = n < 2;
  const go = $<HTMLButtonElement>('#m-go');
  go.disabled = Mg.running;
  go.innerHTML = Mg.running ? '<span class="spinner"></span>Uniendo…' : `Unir ${n} PDFs`;
  const r = Mg.result;
  $('#m-result').innerHTML = r
    ? `<div class="section-header">Resultado</div><div class="card">
        ${fileRow(r.name, `${r.pages} pág. · ${formatBytes(r.data.length)}`)}
        <div class="row">${actionsHTML()}</div>
        <div class="row"><button class="link-btn" data-act="compress">⇲ Comprimir este PDF</button></div></div>`
    : '';
}

// ---- Compartido ---------------------------------------------------------------------------

function fileRowInner(name: string, detail: string) {
  return `<span class="file-icon">📄</span><div class="grow"><div class="file-name">${esc(name)}</div><div class="file-detail">${esc(detail)}</div></div>`;
}
const fileRow = (name: string, detail: string) => `<div class="row">${fileRowInner(name, detail)}</div>`;

function actionsHTML(i = 0) {
  return `<div class="stack grow" style="gap:10px">
    <div class="btn-row">
      <button class="secondary-btn" data-act="view" data-i="${i}">👁 Ver</button>
      <button class="secondary-btn" data-act="share" data-i="${i}">⇪ Compartir</button>
    </div>
    <button class="secondary-btn filled" data-act="save" data-i="${i}">📁 Guardar</button>
  </div>`;
}

async function resultAction(act: string, data: Uint8Array, name: string) {
  const file = new File([data as BlobPart], name, { type: 'application/pdf' });
  if (act === 'view') return viewPDF(data, name);
  if (act === 'share' && navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file] });
    } catch { /* cancelado */ }
    return;
  }
  // Guardar (o compartir no disponible): descarga. En el iPhone queda en Archivos → Descargas.
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function modal(title: string): { body: HTMLElement; close: () => void } {
  const el = document.createElement('div');
  el.className = 'modal';
  el.innerHTML = `<div class="modal-bar"><span class="t">${esc(title)}</span><button class="icon-btn" style="font-weight:600">Listo</button></div><div class="modal-body"></div>`;
  document.body.append(el);
  document.body.style.overflow = 'hidden';
  const close = () => { el.remove(); document.body.style.overflow = ''; };
  $('button', el).addEventListener('click', close);
  return { body: $('.modal-body', el), close };
}

async function viewPDF(data: Uint8Array, name: string) {
  const { body } = modal(name);
  let closed = false;
  const observer = new MutationObserver(() => { if (!body.isConnected) closed = true; });
  observer.observe(document.body, { childList: true });
  try {
    const doc = await openPDF(data);
    const width = Math.min(body.clientWidth - 24, 900);
    const ratio = Math.min(devicePixelRatio || 1, 2);
    for (let i = 1; i <= doc.numPages && !closed; i++) {
      const page = await doc.getPage(i);
      const vp1 = page.getViewport({ scale: 1 });
      const vp = page.getViewport({ scale: (width / vp1.width) * ratio });
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(vp.width);
      canvas.height = Math.round(vp.height);
      canvas.style.maxWidth = `${width}px`;
      body.append(canvas);
      await page.render({ canvas, viewport: vp, background: '#ffffff' }).promise;
      page.cleanup();
    }
    void doc.loadingTask.destroy();
  } catch {
    body.textContent = 'No se pudo mostrar el PDF.';
  }
  observer.disconnect();
}

// ---- Licencias ------------------------------------------------------------------------------

const licenses = [
  ['qpdf 12.4.2', 'Apache License 2.0 — © Jay Berkenbilt y colaboradores', ['qpdf-LICENSE.txt', 'qpdf-NOTICE.md']],
  ['jpegli', 'BSD 3-Clause — © the JPEG XL Project Authors', ['jpegli-LICENSE.txt', 'jpegli-PATENTS.txt']],
  ['Highway', 'Apache License 2.0 o BSD 3-Clause — © Google LLC', ['highway-LICENSE.txt']],
  ['libjpeg-turbo (encabezados)', 'IJG + BSD 3-Clause', ['libjpeg-turbo-LICENSE.md', 'libjpeg-turbo-README.ijg.txt']],
  ['zlib', 'zlib License — © Jean-loup Gailly y Mark Adler', ['zlib-LICENSE.txt']],
  ['PDF.js', 'Apache License 2.0 — © Mozilla Foundation', ['pdfjs-LICENSE.txt']],
  ['pdf-lib', 'MIT — © Andrew Dillon', ['pdf-lib-LICENSE.md']],
  ['pako', 'MIT + zlib — © Vitaly Puzrin y Andrei Tuputcyn', ['pako-LICENSE.txt']],
] as const;

$('#info').addEventListener('click', () => {
  const { body } = modal('Acerca de PDF Fácil');
  body.innerHTML = `<p class="small">Todo se procesa en este dispositivo: los PDF no se suben a ningún lado.</p>
    <p class="small">Este software se basa en parte en el trabajo del Independent JPEG Group.</p>
    ${licenses.map(([name, summary, files]) => `<div class="section-header">${esc(name)}</div><div class="card">
      <div class="row small">${esc(summary)}</div>
      ${files.map((f) => `<div class="row"><button class="link-btn" data-lic="${f}">${f}</button></div>`).join('')}</div>`).join('')}`;
  body.addEventListener('click', async (e) => {
    const f = (e.target as HTMLElement).closest<HTMLElement>('[data-lic]')?.dataset.lic;
    if (!f) return;
    const { body: b } = modal(f);
    b.innerHTML = `<pre>${esc(await fetch(`${import.meta.env.BASE_URL}licenses/${f}`).then((r) => r.text(), () => 'No disponible.'))}</pre>`;
  });
});

renderCompress();
renderMerge();

// Prueba automática (solo en desarrollo): abrir con #selftest.
if (import.meta.env.DEV && location.hash === '#selftest') {
  (async () => {
    const out = document.createElement('pre');
    out.id = 'selftest';
    out.style.cssText = 'position:fixed;inset:0;z-index:99;background:#fff;color:#000;padding:60px 12px;font-size:13px;white-space:pre-wrap';
    document.body.append(out);
    const log = (s: string) => { out.textContent += s + '\n'; };
    log(`UA: ${navigator.userAgent}\nnúcleos: ${navigator.hardwareConcurrency}`);
    const data = new Uint8Array(await (await fetch('/testdata/escaneo-4pag.pdf')).arrayBuffer());
    for (const mb of [3, 0.5]) {
      const t0 = performance.now();
      try {
        let last = '';
        const r = await compress(data, safetyMargin(mb * 1_000_000), (t) => {
          if (t !== last) { last = t; out.dataset.step = t; }
        });
        log(`${mb} MB → ${r.bytes} bytes, entra: ${r.fits}, ${((performance.now() - t0) / 1000).toFixed(1)} s\n  ${r.method?.name}: ${r.method?.detail}`);
      } catch (e) {
        log(`${mb} MB → ERROR ${(e as Error)?.stack ?? e}`);
      }
    }
    log('FIN');
  })();
}

// Solo en desarrollo: cargar un PDF de prueba en la interfaz (para probar los botones reales).
if (import.meta.env.DEV) {
  (window as unknown as Record<string, unknown>).__dev = { C, renderCompress };
  (window as unknown as Record<string, unknown>).__devLoad = async (name: string) => {
    const data = new Uint8Array(await (await fetch(`/testdata/${name}`)).arrayBuffer());
    return setCompressInput({ id: ++nextId, name, data, pages: await countPages(data) });
  };
}
