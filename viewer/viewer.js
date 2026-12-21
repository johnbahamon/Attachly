// Attachly — página de la extensión (visor de PDF en ZIP) que se muestra sobre Gmail.
// Recibe el ZIP desde el script de contenido, lo descomprime y muestra el PDF con pdf.js.

import { listZip, readEntry, ZipError } from './zip.js';

const ALLOWED_PARENTS = ['https://mail.google.com'];
const LIB = new URL('../lib/pdfjs/', import.meta.url);
const SVG_NS = 'http://www.w3.org/2000/svg';

const $ = (id) => document.getElementById(id);
const parentOrigin = (location.ancestorOrigins && location.ancestorOrigins[0]) || '';
const embedded = window.parent !== window && ALLOWED_PARENTS.includes(parentOrigin);

const state = {
  zipName: '',
  zipBytes: null,
  files: [],
  current: null,
  pdf: null,
  task: null,
  pdfBytes: null,
  blobUrl: null,
};

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------
function h(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else node.setAttribute(key, value);
  }
  for (const child of [].concat(children)) if (child != null && child !== false) node.append(child);
  return node;
}

function svgUse(id, cls = 'ic') {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', cls);
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', '#' + id);
  svg.append(use);
  return svg;
}

function formatBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return Math.round(n / 1024) + ' KB';
  return (n / 1024 / 1024).toLocaleString('es-CO', { maximumFractionDigits: 1 }) + ' MB';
}

function mimeFor(ext) {
  return { pdf: 'application/pdf', xml: 'application/xml', zip: 'application/zip', txt: 'text/plain' }[ext] || 'application/octet-stream';
}

function postToParent(message) {
  if (embedded) window.parent.postMessage(message, parentOrigin);
}

function closeViewer() {
  postToParent({ type: 'gzp:close' });
}

function downloadBytes(bytes, name, type) {
  const url = URL.createObjectURL(new Blob([bytes], { type }));
  const a = h('a', { href: url, download: name || 'archivo' });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

async function downloadFile(file) {
  try {
    downloadBytes(await file.getBytes(), file.name, mimeFor(file.ext));
  } catch (err) {
    toast('No se pudo descargar: ' + ((err && err.message) || err));
  }
}

// ---------------------------------------------------------------------------
// Estado de la interfaz
// ---------------------------------------------------------------------------
function showStatus(text) {
  $('status-text').textContent = text || 'Cargando…';
  $('status').hidden = false;
}

function hideStatus() {
  $('status').hidden = true;
}

function showMessage({ title, text, detail = '', icon = 'i-alert', files = [] }) {
  hideStatus();
  $('message-icon').setAttribute('href', '#' + icon);
  $('message-title').textContent = title || '';
  $('message-text').textContent = text || '';
  $('message-detail').textContent = detail || '';
  $('message-detail').hidden = !detail;
  const list = $('message-files');
  list.replaceChildren(...files.map((f) => fileChip(f, true)));
  list.hidden = !files.length;
  $('message').hidden = false;
  $('message-close').focus();
}

function hideMessage() {
  $('message').hidden = true;
}

let toastTimer = 0;
function toast(text) {
  const node = $('toast');
  node.textContent = text;
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    node.hidden = true;
  }, 3500);
}

function setTitle(name) {
  $('title').textContent = name;
  $('title').title = name;
  document.title = name + ' — Attachly';
}

function setSubtitle(path, pages) {
  $('subtitle').textContent = pages ? `${path} · ${pages} ${pages === 1 ? 'página' : 'páginas'}` : path;
  $('subtitle').title = path;
}

function setToolbarEnabled(on) {
  for (const id of ['btn-zoom-out', 'btn-zoom-in', 'zoom-select', 'btn-rotate', 'btn-download', 'btn-print', 'btn-open']) {
    $(id).disabled = !on;
  }
}

// ---------------------------------------------------------------------------
// pdf.js (se carga en segundo plano para que el visor responda de inmediato)
// ---------------------------------------------------------------------------
let pdfjsLib = null;
let eventBus = null;
let linkService = null;
let pdfViewer = null;

const libReady = (async () => {
  pdfjsLib = await import(new URL('build/pdf.min.mjs', LIB).href);
  pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('build/pdf.worker.min.mjs', LIB).href;
  const { EventBus, PDFLinkService, PDFViewer, LinkTarget } = await import(new URL('web/pdf_viewer.mjs', LIB).href);
  eventBus = new EventBus();
  linkService = new PDFLinkService({
    eventBus,
    externalLinkTarget: LinkTarget.BLANK,
    externalLinkRel: 'noopener noreferrer nofollow',
  });
  pdfViewer = new PDFViewer({
    container: $('viewerContainer'),
    viewer: $('viewer'),
    eventBus,
    linkService,
    textLayerMode: 1,
    annotationMode: pdfjsLib.AnnotationMode.ENABLE,
  });
  linkService.setViewer(pdfViewer);
  eventBus.on('pagesinit', () => {
    pdfViewer.currentScaleValue = 'auto';
  });
  eventBus.on('scalechanging', updateZoomUi);
  eventBus.on('pagechanging', updatePager);
  eventBus.on('pagesloaded', updatePager);
})();

function updateZoomUi() {
  if (!pdfViewer) return;
  const select = $('zoom-select');
  const custom = $('zoom-custom');
  const value = String(pdfViewer.currentScaleValue);
  const preset = [...select.options].find((o) => o !== custom && (o.value === value || Math.abs(Number(o.value) - Number(value)) < 0.001));
  if (preset) {
    custom.hidden = true;
    select.value = preset.value;
  } else {
    custom.hidden = false;
    custom.textContent = Math.round(pdfViewer.currentScale * 100) + ' %';
    select.value = 'custom';
  }
}

function updatePager() {
  if (!pdfViewer || !state.pdf) {
    $('pager').hidden = true;
    return;
  }
  const count = pdfViewer.pagesCount;
  $('page-num').textContent = String(pdfViewer.currentPageNumber);
  $('page-count').textContent = String(count);
  $('pager').hidden = count <= 1;
}

// ---------------------------------------------------------------------------
// ZIP
// ---------------------------------------------------------------------------
function zipAsFile() {
  return {
    name: state.zipName || 'archivo.zip',
    path: state.zipName || 'archivo.zip',
    ext: 'zip',
    size: state.zipBytes ? state.zipBytes.length : 0,
    encrypted: false,
    getBytes: async () => state.zipBytes,
  };
}

async function extractFiles(u8, prefix = '', depth = 0) {
  const out = [];
  for (const entry of listZip(u8)) {
    if (entry.isDir) continue;
    const parts = entry.name.split(/[\\/]/);
    const name = parts.pop();
    if (!name || name.startsWith('._') || parts[0] === '__MACOSX' || name === '.DS_Store' || name === 'Thumbs.db') continue;
    const ext = ((/\.([a-z0-9]+)$/i.exec(name) || [])[1] || '').toLowerCase();
    let cached = null;
    const file = {
      name,
      ext,
      path: prefix + entry.name,
      size: entry.usize,
      encrypted: entry.encrypted,
      getBytes: () => (cached ||= readEntry(u8, entry)),
    };
    if (ext === 'zip' && depth < 2 && !entry.encrypted) {
      try {
        const nested = await extractFiles(await file.getBytes(), prefix + entry.name + ' › ', depth + 1);
        if (nested.length) {
          out.push(...nested);
          continue;
        }
      } catch (err) {
        console.warn('[Attachly] ZIP interno', err);
      }
    }
    out.push(file);
  }
  return out;
}

async function handleZip(zipName, buffer, preferred) {
  state.zipName = zipName || 'archivo.zip';
  setTitle(state.zipName);
  hideMessage();
  showStatus('Descomprimiendo…');
  if (!(buffer instanceof ArrayBuffer)) throw new Error('No llegaron los datos del ZIP.');
  const u8 = new Uint8Array(buffer);
  state.zipBytes = u8;

  let files;
  try {
    files = await extractFiles(u8);
  } catch (err) {
    showMessage({
      title: 'No se pudo leer el ZIP',
      text: err instanceof ZipError ? err.message : 'El archivo ZIP está dañado o no es compatible.',
      detail: err instanceof ZipError ? '' : String((err && err.message) || err),
      files: [zipAsFile()],
    });
    return;
  }
  state.files = files;
  renderFiles();

  const pdfs = files.filter((f) => f.ext === 'pdf' && !f.encrypted);
  if (!pdfs.length) {
    const locked = files.some((f) => f.encrypted);
    showMessage(
      locked
        ? {
            title: 'ZIP protegido con contraseña',
            text: 'Los archivos de este ZIP tienen contraseña. Descárgalo y ábrelo en tu computador.',
            icon: 'i-lock',
            files: [zipAsFile()],
          }
        : {
            title: 'Este ZIP no contiene archivos PDF',
            text: files.length ? 'Puedes descargar los archivos que contiene:' : 'El ZIP está vacío.',
            icon: 'i-file',
            files,
          },
    );
    return;
  }
  const wanted = preferred ? String(preferred).toLowerCase() : '';
  const first = (wanted && pdfs.find((f) => f.name.toLowerCase() === wanted)) || pdfs[0];
  await openPdf(first);
}

// ---------------------------------------------------------------------------
// PDF
// ---------------------------------------------------------------------------
let openToken = 0;

async function closeDocument() {
  const task = state.task;
  state.task = null;
  if (state.pdf && pdfViewer) {
    pdfViewer.setDocument(null);
    linkService.setDocument(null, null);
  }
  state.pdf = null;
  updatePager();
  if (task) {
    try {
      await task.destroy();
    } catch {
      /* ya cerrado */
    }
  }
  state.blobUrl = null; // las URL blob se liberan al cerrar el visor
}

async function openPdf(file) {
  const token = ++openToken;
  hideMessage();
  state.current = file;
  markActive();
  setSubtitle(file.path);
  if (file.encrypted) {
    showMessage({
      title: 'PDF protegido',
      text: 'Este PDF está dentro de un ZIP con contraseña. Descarga el ZIP y ábrelo en tu computador.',
      icon: 'i-lock',
      files: [zipAsFile()],
    });
    return;
  }
  showStatus('Abriendo ' + file.name + '…');
  let bytes;
  try {
    bytes = await file.getBytes();
    await libReady;
  } catch (err) {
    if (token !== openToken) return;
    showMessage({
      title: 'No se pudo abrir el PDF',
      text: (err && err.message) || 'Error al descomprimir el archivo.',
      files: [zipAsFile()],
    });
    return;
  }
  if (token !== openToken) return;
  setToolbarEnabled(false);
  await closeDocument();
  if (token !== openToken) return;
  state.pdfBytes = bytes;

  const task = pdfjsLib.getDocument({
    data: bytes.slice(),
    cMapUrl: new URL('cmaps/', LIB).href,
    cMapPacked: true,
    standardFontDataUrl: new URL('standard_fonts/', LIB).href,
    wasmUrl: new URL('wasm/', LIB).href,
    iccUrl: new URL('iccs/', LIB).href,
    enableXfa: false,
  });
  state.task = task;
  task.onPassword = (update, reason) => {
    askPassword(reason === pdfjsLib.PasswordResponses.INCORRECT_PASSWORD).then((password) => {
      if (password == null) task.destroy();
      else update(password);
    });
  };

  let pdf;
  try {
    pdf = await task.promise;
  } catch (err) {
    if (token !== openToken) return;
    const isPassword = err && (err.name === 'PasswordException' || /abort/i.test(err.message || ''));
    showMessage({
      title: isPassword ? 'PDF protegido con contraseña' : 'No se pudo abrir el PDF',
      text: isPassword
        ? 'Sin la contraseña no se puede mostrar. Puedes descargarlo:'
        : 'El archivo parece dañado o no es compatible. Puedes descargarlo:',
      detail: isPassword ? '' : String((err && err.message) || err),
      files: [file],
    });
    return;
  }
  if (token !== openToken) {
    pdf.destroy();
    return;
  }
  state.pdf = pdf;
  pdfViewer.setDocument(pdf);
  linkService.setDocument(pdf, null);
  setSubtitle(file.path, pdf.numPages);
  setToolbarEnabled(true);
  hideStatus();
  updatePager();
  $('viewerContainer').focus({ preventScroll: true });
}

// ---------------------------------------------------------------------------
// Contraseña del PDF
// ---------------------------------------------------------------------------
let passwordResolve = null;

function askPassword(incorrect) {
  return new Promise((resolve) => {
    passwordResolve = resolve;
    $('pw-text').textContent = incorrect
      ? 'Contraseña incorrecta. Inténtalo de nuevo.'
      : 'Este PDF tiene contraseña. Escríbela para abrirlo.';
    $('pw-input').value = '';
    hideStatus();
    $('pw-dialog').hidden = false;
    $('pw-input').focus();
  });
}

function finishPassword(value) {
  $('pw-dialog').hidden = true;
  const resolve = passwordResolve;
  passwordResolve = null;
  if (value != null) showStatus('Abriendo…');
  if (resolve) resolve(value);
}

// ---------------------------------------------------------------------------
// Lista de archivos
// ---------------------------------------------------------------------------
function fileChip(file, forDownload) {
  const isPdf = file.ext === 'pdf' && !forDownload;
  const chip = h(
    'button',
    {
      type: 'button',
      class: 'file-chip' + (file.ext === 'pdf' ? ' pdf' : ''),
      title: (isPdf ? 'Ver ' : 'Descargar ') + file.path,
    },
    [
      svgUse(file.encrypted ? 'i-lock' : file.ext === 'pdf' ? 'i-pdf' : 'i-file'),
      h('span', { text: file.name }),
      file.size ? h('span', { class: 'size', text: formatBytes(file.size) }) : null,
      isPdf ? null : svgUse('i-download'),
    ],
  );
  chip.gzpFile = file;
  chip.addEventListener('click', () => {
    if (isPdf) openPdf(file);
    else downloadFile(file);
  });
  return chip;
}

function renderFiles() {
  const bar = $('filesbar');
  bar.replaceChildren();
  if (state.files.length <= 1) {
    bar.hidden = true;
    return;
  }
  bar.append(h('span', { class: 'files-label', text: 'En el ZIP:' }));
  for (const file of state.files) bar.append(fileChip(file, false));
  bar.hidden = false;
  markActive();
}

function markActive() {
  for (const chip of document.querySelectorAll('#filesbar .file-chip')) {
    chip.classList.toggle('active', chip.gzpFile === state.current);
  }
}

// ---------------------------------------------------------------------------
// Acciones de la barra
// ---------------------------------------------------------------------------
function downloadCurrent() {
  if (state.pdfBytes && state.current) downloadBytes(state.pdfBytes, state.current.name, 'application/pdf');
}

function openInTab() {
  if (!state.pdfBytes) return;
  if (!state.blobUrl) state.blobUrl = URL.createObjectURL(new Blob([state.pdfBytes], { type: 'application/pdf' }));
  const win = window.open(state.blobUrl, '_blank');
  if (!win) toast('Chrome bloqueó la pestaña nueva. Usa «Descargar».');
}

let printing = false;
async function printPdf() {
  if (!state.pdf || printing) return;
  printing = true;
  const pdf = state.pdf;
  const container = $('print-container');
  const urls = [];
  try {
    showStatus('Preparando la impresión…');
    container.replaceChildren();
    const first = await pdf.getPage(1);
    const vp = first.getViewport({ scale: 1 });
    let style = $('print-page-size');
    if (!style) {
      style = h('style', { id: 'print-page-size' });
      document.head.append(style);
    }
    style.textContent = `@page { size: ${vp.width}pt ${vp.height}pt; margin: 0; }`;
    for (let i = 1; i <= pdf.numPages; i++) {
      $('status-text').textContent = `Preparando la impresión… (${i} de ${pdf.numPages})`;
      const page = await pdf.getPage(i);
      const viewport = page.getViewport({ scale: 2 });
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      await page.render({ canvas, viewport, intent: 'print' }).promise;
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
      const url = URL.createObjectURL(blob);
      urls.push(url);
      const img = h('img', { src: url, alt: 'Página ' + i });
      try {
        await img.decode();
      } catch {
        /* se imprime igual */
      }
      container.append(h('div', { class: 'print-page' }, [img]));
      canvas.width = 0;
      canvas.height = 0;
    }
    hideStatus();
    await new Promise((resolve) => requestAnimationFrame(() => resolve()));
    window.print();
  } catch (err) {
    console.warn('[Attachly] impresión', err);
    hideStatus();
    toast('No se pudo preparar la impresión. Usa «Abrir en una pestaña nueva» e imprime desde allí.');
  } finally {
    setTimeout(() => {
      container.replaceChildren();
      for (const url of urls) URL.revokeObjectURL(url);
    }, 1500);
    printing = false;
  }
}

// ---------------------------------------------------------------------------
// Eventos
// ---------------------------------------------------------------------------
function wireUi() {
  $('btn-close').addEventListener('click', closeViewer);
  $('message-close').addEventListener('click', closeViewer);
  $('btn-download').addEventListener('click', downloadCurrent);
  $('btn-print').addEventListener('click', printPdf);
  $('btn-open').addEventListener('click', openInTab);
  $('btn-zoom-in').addEventListener('click', () => pdfViewer && pdfViewer.increaseScale());
  $('btn-zoom-out').addEventListener('click', () => pdfViewer && pdfViewer.decreaseScale());
  $('btn-rotate').addEventListener('click', () => {
    if (pdfViewer && state.pdf) pdfViewer.pagesRotation = (pdfViewer.pagesRotation + 90) % 360;
  });
  $('zoom-select').addEventListener('change', (e) => {
    const value = e.target.value;
    if (pdfViewer && value !== 'custom') pdfViewer.currentScaleValue = value;
  });
  $('pw-form').addEventListener('submit', (e) => {
    e.preventDefault();
    finishPassword($('pw-input').value);
  });
  $('pw-cancel').addEventListener('click', () => finishPassword(null));

  $('viewerContainer').addEventListener(
    'wheel',
    (e) => {
      if (!(e.ctrlKey || e.metaKey) || !state.pdf) return;
      e.preventDefault();
      if (e.deltaY < 0) pdfViewer.increaseScale();
      else pdfViewer.decreaseScale();
    },
    { passive: false },
  );

  document.addEventListener('keydown', (e) => {
    if (!$('pw-dialog').hidden) {
      if (e.key === 'Escape') {
        e.preventDefault();
        finishPassword(null);
      }
      return;
    }
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();
    if (e.key === 'Escape') {
      e.preventDefault();
      closeViewer();
    } else if (mod && key === 'p') {
      e.preventDefault();
      printPdf();
    } else if (mod && key === 's') {
      e.preventDefault();
      downloadCurrent();
    } else if (state.pdf && !e.altKey && !(e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement)) {
      if (key === '+' || key === '=') {
        e.preventDefault();
        pdfViewer.increaseScale();
      } else if (key === '-' || key === '_') {
        e.preventDefault();
        pdfViewer.decreaseScale();
      } else if (key === '0' && mod) {
        e.preventDefault();
        pdfViewer.currentScaleValue = 'auto';
      }
    }
  });

  window.addEventListener('message', (e) => {
    if (!embedded || e.source !== window.parent || e.origin !== parentOrigin) return;
    const data = e.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'gzp:status') {
      if (data.zipName) setTitle(data.zipName);
      hideMessage();
      showStatus(data.text);
    } else if (data.type === 'gzp:file') {
      handleZip(data.zipName, data.bytes, data.preferred).catch((err) => {
        console.error('[Attachly]', err);
        showMessage({ title: 'No se pudo abrir el adjunto', text: 'Ocurrió un error inesperado.', detail: String((err && err.message) || err) });
      });
    } else if (data.type === 'gzp:error') {
      if (data.zipName) setTitle(data.zipName);
      showMessage({ title: 'No se pudo abrir el adjunto', text: data.message, detail: data.detail });
    }
  });
}

function init() {
  wireUi();
  if (!embedded) {
    showMessage({
      title: 'Attachly',
      text: 'Este visor se abre desde Gmail con el botón «PDF» que aparece junto a los adjuntos .zip.',
      icon: 'i-zip',
    });
    $('message-close').hidden = true;
    return;
  }
  showStatus('Cargando…');
  postToParent({ type: 'gzp:ready' });
  libReady.catch((err) => {
    console.error('[Attachly] pdf.js', err);
    showMessage({
      title: 'No se pudo iniciar el visor de PDF',
      text: 'Recarga Gmail e inténtalo de nuevo.',
      detail: String((err && err.message) || err),
    });
  });
}

init();
