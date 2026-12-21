/*
 * Attachly (visor de PDF en ZIP para Gmail) — script de contenido.
 *
 * Detecta adjuntos .zip en Gmail y agrega botones para ver los PDF que contienen:
 *   - en la lista de correos (junto al chip del adjunto),
 *   - dentro del correo abierto (sobre la tarjeta del adjunto),
 *   - en el visor de adjuntos de Gmail (clic en el PDF de la lista del ZIP).
 *
 * El ZIP se descarga con la sesión de Gmail que ya está abierta y se abre en el
 * visor de la extensión. Nada se envía a servidores externos.
 *
 * Nota: Gmail exige Trusted Types, por eso aquí no se usa innerHTML.
 */
(() => {
  'use strict';
  if (window.__gzpContentLoaded) return;
  window.__gzpContentLoaded = true;

  const VIEWER_URL = chrome.runtime.getURL('viewer/viewer.html');
  const EXT_ORIGIN = new URL(VIEWER_URL).origin;
  const ZIP_RE = /\.zip$/i;
  const PDF_RE = /\.pdf$/i;
  const FILE_RE = /\.[a-z0-9]{2,5}$/i;
  const MAX_CANDIDATES = 15;
  const FETCH_TIMEOUT_MS = 60000; // sin datos durante 1 minuto = se cancela

  // ---------------------------------------------------------------------------
  // Utilidades de DOM
  // ---------------------------------------------------------------------------
  function el(tag, props = {}, children = []) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (value == null) continue;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = value;
      else node.setAttribute(key, value);
    }
    for (const child of [].concat(children)) if (child) node.append(child);
    return node;
  }

  const SVG_NS = 'http://www.w3.org/2000/svg';
  function icon(paths, size) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    for (const d of paths) {
      const p = document.createElementNS(SVG_NS, 'path');
      p.setAttribute('d', d);
      svg.append(p);
    }
    return svg;
  }
  const ICON_DOC = ['M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z', 'M14 3v5h5', 'M9 13h6', 'M9 17h4'];
  const ICON_EYE = ['M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z', 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z'];

  const isVisible = (node) => !!node && node.getClientRects().length > 0;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const baseName = (name) => String(name || '').split(/[\\/]/).pop().replace(/\.[^.]*$/, '').toLowerCase();

  function userError(message) {
    const err = new Error(message);
    err.userMessage = message;
    return err;
  }

  // Evita que Gmail reciba los clics de nuestros botones (abriría el correo o su visor).
  function guard(node, onActivate) {
    const stop = (e) => e.stopPropagation();
    for (const type of ['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'dblclick', 'touchstart', 'keydown', 'keyup']) {
      node.addEventListener(type, stop);
    }
    node.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      onActivate(e);
    });
  }

  function toast(text) {
    const node = el('div', { class: 'gzp-toast', role: 'status', text });
    (document.body || document.documentElement).append(node);
    setTimeout(() => node.classList.add('gzp-toast-hide'), 6000);
    setTimeout(() => node.remove(), 6600);
  }

  // ---------------------------------------------------------------------------
  // Identificadores de Gmail
  // ---------------------------------------------------------------------------
  function accountBase() {
    const m = location.pathname.match(/^(\/mail(?:\/b\/[^/]+)?(?:\/u\/\d+)?)(?:\/|$)/);
    return location.origin + (m ? m[1] : '/mail/u/0') + '/';
  }

  function hexToDec(hex) {
    if (!hex || !/^[0-9a-f]{1,20}$/i.test(hex)) return null;
    try {
      return BigInt('0x' + hex).toString(10);
    } catch {
      return null;
    }
  }

  // "application/zip:archivo.zip:https://mail.google.com/mail/u/0?ui=2&...&view=att&disp=safe"
  function parseDownloadUrl(value) {
    const m = /^([^:]*):([^:]*):(https?:\/\/.+)$/i.exec(value || '');
    return m ? { mime: m[1], name: m[2].trim(), url: m[3] } : null;
  }

  // Solo se aceptan URLs de adjuntos del mismo Gmail; se fuerza disp=safe (descarga directa).
  function attachmentUrl(raw) {
    let u;
    try {
      u = new URL(raw, location.href);
    } catch {
      return null;
    }
    if (u.origin !== location.origin) return null;
    if (u.searchParams.get('view') !== 'att' || !u.searchParams.get('attid')) return null;
    u.searchParams.set('disp', 'safe');
    return u.href;
  }

  // ---------------------------------------------------------------------------
  // Registro de adjuntos ZIP visibles
  // ---------------------------------------------------------------------------
  const registry = new Map(); // nombre del zip en minúsculas -> fuente
  const sourceOf = new WeakMap(); // elemento de Gmail -> fuente
  let lastActivated = null; // último adjunto ZIP en el que el usuario hizo clic

  function remember(node, src) {
    sourceOf.set(node, src);
    registry.set(src.name.toLowerCase(), src);
  }

  // ---------------------------------------------------------------------------
  // Correo abierto: tarjetas de adjuntos
  // ---------------------------------------------------------------------------
  function cardInfo(card) {
    const fromAttr = parseDownloadUrl(card.getAttribute('download_url'));
    if (fromAttr) return fromAttr;
    const link = card.querySelector('a[href*="view=att"]');
    if (!link) return null;
    const label = card.querySelector('.aV3') || card.querySelector('[title]');
    const name = ((label && (label.textContent || label.getAttribute('title'))) || '').trim();
    return name ? { mime: '', name, url: link.href } : null;
  }

  function scanCards() {
    const cards = new Set(document.querySelectorAll('[download_url]'));
    for (const card of document.querySelectorAll('span.aZo')) {
      if (!card.hasAttribute('download_url') && !card.querySelector('[download_url]')) cards.add(card);
    }
    for (const card of cards) {
      const info = cardInfo(card);
      const existing = card.querySelector(':scope > .gzp-card-btn');
      if (!info || !ZIP_RE.test(info.name)) {
        if (existing) existing.remove();
        continue;
      }
      const url = attachmentUrl(info.url);
      if (!url) continue;
      remember(card, { kind: 'url', name: info.name, url });
      if (!existing) addCardButton(card);
    }
  }

  function addCardButton(card) {
    if (getComputedStyle(card).position === 'static') card.style.position = 'relative';
    const btn = el('button', {
      type: 'button',
      class: 'gzp-card-btn',
      title: 'Ver el PDF que está dentro de este ZIP',
      'aria-label': 'Ver el PDF que está dentro de este ZIP',
    }, [icon(ICON_DOC, 14), el('span', { text: 'Ver PDF' })]);
    guard(btn, () => openViewer(sourceOf.get(card), null));
    card.append(btn);
  }

  // ---------------------------------------------------------------------------
  // Lista de correos: chips de adjuntos
  // ---------------------------------------------------------------------------
  function chipName(chip) {
    const title = (chip.getAttribute('title') || '').trim();
    if (title) return title;
    const label = chip.querySelector('.brg');
    return ((label && label.textContent) || chip.textContent || '').trim();
  }

  function scanChips() {
    const rows = new Map(); // fila -> chips .zip
    for (const chip of document.querySelectorAll('div.brc')) {
      const name = chipName(chip);
      const next = chip.nextElementSibling;
      const hasBtn = !!(next && next.classList.contains('gzp-chip-btn'));
      if (!ZIP_RE.test(name)) {
        if (hasBtn) next.remove();
        continue;
      }
      const row = chip.closest('tr');
      const idEl = row && row.querySelector('[data-thread-id]');
      if (!idEl) continue;
      const threadId = (idEl.getAttribute('data-thread-id') || '').split(':').pop();
      if (!/^\d+$/.test(threadId)) continue;
      const lastMsgId = hexToDec(idEl.getAttribute('data-legacy-last-message-id'));
      const index = parseInt(chip.getAttribute('data-index') || '0', 10) || 0;
      remember(chip, { kind: 'chip', name, threadId, lastMsgId, index });
      if (!hasBtn) addChipButton(chip);
      if (!rows.has(row)) rows.set(row, []);
      rows.get(row).push(chip);
    }
    // Limpia botones huérfanos (Gmail recicla filas).
    for (const btn of document.querySelectorAll('.gzp-chip-btn:not(.gzp-row-btn)')) {
      const prev = btn.previousElementSibling;
      if (!prev || !prev.matches('div.brc') || !ZIP_RE.test(chipName(prev))) btn.remove();
    }
    // Vista compacta (ventana angosta o densidad "Compacta"): Gmail oculta los chips;
    // el botón se muestra al inicio del resumen del correo.
    for (const btn of document.querySelectorAll('.gzp-row-btn')) {
      const row = btn.closest('tr');
      if (!row || !rows.has(row) || isVisible(rows.get(row)[0])) btn.remove();
    }
    for (const [row, chips] of rows) {
      if (!isVisible(row) || isVisible(chips[0])) continue;
      const host = [row.querySelector('span.y2'), row.querySelector('div.y6')].find(isVisible);
      if (!host) continue;
      const existing = [...row.querySelectorAll('.gzp-row-btn')];
      if (existing.length === chips.length && existing.every((b, i) => b.gzpChip === chips[i] && b.parentElement === host)) continue;
      existing.forEach((b) => b.remove());
      for (let i = chips.length - 1; i >= 0; i--) host.prepend(makeChipButton(chips[i], true, chips.length > 1 ? i + 1 : 0));
    }
  }

  function makeChipButton(chip, inRow, number) {
    const label = number ? 'PDF ' + number : 'PDF';
    const title = 'Ver el PDF que está dentro de ' + chipName(chip);
    const btn = el('button', {
      type: 'button',
      class: inRow ? 'gzp-chip-btn gzp-row-btn' : 'gzp-chip-btn',
      title,
      'aria-label': title,
    }, [icon(ICON_EYE, 13), el('span', { text: label })]);
    btn.gzpChip = chip;
    guard(btn, () => openViewer(sourceOf.get(chip), null));
    return btn;
  }

  function addChipButton(chip) {
    chip.after(makeChipButton(chip, false, 0));
  }

  // ---------------------------------------------------------------------------
  // Visor de adjuntos de Gmail (cuando muestra el contenido de un ZIP)
  // ---------------------------------------------------------------------------
  let viewerCtx = null; // { listbox, zipName }
  let fab = null;

  function optionName(option) {
    const nodes = [option, ...option.querySelectorAll('*')];
    for (const node of nodes) {
      if (node.childElementCount) continue;
      const text = (node.textContent || '').trim();
      if (FILE_RE.test(text)) return text;
    }
    const label = (option.getAttribute('aria-label') || '').trim();
    const m = /^\S+\s+(.+\.[a-z0-9]{2,5})$/i.exec(label);
    return m ? m[1] : '';
  }

  function findZipTitle(scope, exclude) {
    for (const node of scope.querySelectorAll('div, span, h1, h2, h3')) {
      if (node.childElementCount || exclude.contains(node)) continue;
      if (node.closest('tr, .aQH, .gzp-fab')) continue;
      const text = (node.textContent || '').trim();
      if (ZIP_RE.test(text) && text.length < 300) return text;
    }
    return '';
  }

  function scanGmailViewer() {
    let ctx = null;
    for (const listbox of document.querySelectorAll('[role="listbox"]')) {
      const dialog = listbox.closest('[role="dialog"]');
      if (!dialog || !isVisible(listbox)) continue;
      const options = [...listbox.querySelectorAll('[role="option"]')];
      if (!options.some((o) => FILE_RE.test(optionName(o)))) continue;
      let zipName = '';
      let scope = dialog;
      for (let i = 0; i < 4 && scope && scope !== document.body && !zipName; i++) {
        zipName = findZipTitle(scope, listbox);
        scope = scope.parentElement;
      }
      if (!zipName) continue;
      for (const option of options) option.classList.toggle('gzp-pdf-option', PDF_RE.test(optionName(option)));
      ctx = { listbox, zipName };
      break;
    }
    viewerCtx = ctx;
    if (ctx) showFab();
    else hideFab();
  }

  function showFab() {
    if (fab && fab.isConnected) return;
    fab = el('button', {
      type: 'button',
      class: 'gzp-fab',
      title: 'Abrir el PDF de este ZIP',
    }, [icon(ICON_DOC, 18), el('span', { text: 'Ver PDF del ZIP' })]);
    guard(fab, () => openFromGmailViewer(null));
    (document.body || document.documentElement).append(fab);
  }

  function hideFab() {
    if (fab) fab.remove();
    fab = null;
  }

  function openFromGmailViewer(pdfName) {
    const ctx = viewerCtx;
    if (!ctx) return;
    const key = ctx.zipName.toLowerCase();
    const src = lastActivated && lastActivated.name.toLowerCase() === key ? lastActivated : registry.get(key);
    if (!src) {
      toast('No pude identificar este adjunto. Cierra el visor de Gmail y usa el botón «PDF» junto al archivo .zip.');
      return;
    }
    openViewer(src, pdfName);
  }

  // Recuerda en qué adjunto ZIP hizo clic el usuario (para saber qué muestra el visor de Gmail).
  function trackActivation(e) {
    const target = e.target;
    if (!(target instanceof Element)) return;
    const holder = target.closest('div.brc, span.aZo, [download_url]');
    if (holder && sourceOf.has(holder)) lastActivated = sourceOf.get(holder);
  }
  document.addEventListener('mousedown', trackActivation, true);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') trackActivation(e);
  }, true);

  // Clic sobre un PDF dentro de la lista del ZIP en el visor de Gmail.
  document.addEventListener('click', (e) => {
    const target = e.target;
    if (!viewerCtx || !(target instanceof Element)) return;
    const option = target.closest('[role="option"]');
    if (!option || !viewerCtx.listbox.contains(option)) return;
    const name = optionName(option);
    if (!PDF_RE.test(name)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    openFromGmailViewer(name);
  }, true);

  // ---------------------------------------------------------------------------
  // Descarga del ZIP con la sesión de Gmail
  // ---------------------------------------------------------------------------
  const formatMB = (n) => (n / 1048576).toLocaleString('es-CO', { maximumFractionDigits: 1 }) + ' MB';

  // Descarga con la sesión de Gmail. Reintenta una vez sin caché; se cancela si deja de llegar
  // información durante FETCH_TIMEOUT_MS. onProgress(recibido, total) informa el avance.
  async function fetchBytes(url, onProgress) {
    let lastError = null;
    for (const cache of ['default', 'no-store']) {
      const controller = new AbortController();
      let timer = 0;
      const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
      };
      arm();
      try {
        const res = await fetch(url, { credentials: 'include', cache, signal: controller.signal });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const total = Number(res.headers.get('content-length')) || 0;
        if (!res.body) return new Uint8Array(await res.arrayBuffer());
        const reader = res.body.getReader();
        const chunks = [];
        let received = 0;
        let lastReport = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          arm();
          chunks.push(value);
          received += value.length;
          const now = Date.now();
          if (onProgress && received > 1048576 && now - lastReport > 300) {
            lastReport = now;
            onProgress(received, total);
          }
        }
        const out = new Uint8Array(received);
        let offset = 0;
        for (const c of chunks) {
          out.set(c, offset);
          offset += c.length;
        }
        return out;
      } catch (err) {
        lastError = err;
        await sleep(400);
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastError || new Error('fetch failed');
  }

  function progressReporter(onStatus) {
    if (!onStatus) return null;
    return (received, total) =>
      onStatus(`Descargando el ZIP desde Gmail… ${formatMB(received)}${total ? ' de ' + formatMB(total) : ''}`);
  }

  const isZipBytes = (b) => b && b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && (b[2] === 3 || b[2] === 5 || b[2] === 7);

  const SESSION_MESSAGE =
    'Gmail no entregó el archivo (puede que la sesión haya expirado). Recarga Gmail e inténtalo de nuevo.';

  function looksLikeHtml(bytes) {
    const head = new TextDecoder().decode(bytes.subarray(0, 400)).toLowerCase();
    return head.includes('<html') || head.includes('<!doctype');
  }

  function assertZip(bytes) {
    if (isZipBytes(bytes)) return;
    if (looksLikeHtml(bytes)) throw userError(SESSION_MESSAGE);
    throw userError('El adjunto no parece ser un archivo ZIP válido.');
  }

  // Nombres de los archivos dentro del ZIP (directorio central), para confirmar que es el correcto.
  function zipEntryNames(u8) {
    try {
      const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
      let eocd = -1;
      for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65557); i--) {
        if (dv.getUint32(i, true) === 0x06054b50) {
          eocd = i;
          break;
        }
      }
      if (eocd < 0) return [];
      const count = dv.getUint16(eocd + 10, true);
      let p = dv.getUint32(eocd + 16, true);
      const names = [];
      for (let i = 0; i < count && p + 46 <= u8.length; i++) {
        if (dv.getUint32(p, true) !== 0x02014b50) break;
        const nlen = dv.getUint16(p + 28, true);
        const elen = dv.getUint16(p + 30, true);
        const clen = dv.getUint16(p + 32, true);
        names.push(new TextDecoder().decode(u8.subarray(p + 46, p + 46 + nlen)));
        p += 46 + nlen + elen + clen;
      }
      return names;
    } catch {
      return [];
    }
  }

  // Lista de adjuntos de un mensaje: [["0.1",0,"..."], ...]
  async function fetchAttachmentIds(base, msgId) {
    const res = await fetch(`${base}?ui=2&view=av&permmsgid=msg-f:${msgId}`, { credentials: 'include' });
    if (!res.ok) return [];
    const text = await res.text();
    const start = text.indexOf('[');
    if (start < 0) return [];
    let data;
    try {
      data = JSON.parse(text.slice(start));
    } catch {
      return [];
    }
    const ids = [];
    const visit = (x) => {
      if (!Array.isArray(x)) return;
      if (typeof x[0] === 'string' && /^\d+(\.\d+)+$/.test(x[0])) ids.push(x[0]);
      else x.forEach(visit);
    };
    visit(Array.isArray(data) && data.length > 1 ? data[1] : data);
    return [...new Set(ids)];
  }

  // Desde la lista de correos solo se conoce el hilo: se busca el ZIP correcto entre sus adjuntos.
  async function resolveChip(src, onStatus) {
    const base = accountBase();
    const messages = [...new Set([src.threadId, src.lastMsgId].filter(Boolean))];
    const lists = [];
    for (const id of messages) {
      try {
        lists.push({ id, atts: await fetchAttachmentIds(base, id) });
      } catch {
        /* se intenta con el siguiente mensaje */
      }
    }
    const ordered = [];
    const push = (id, attid, byIndex) => {
      if (!ordered.some((c) => c.id === id && c.attid === attid)) ordered.push({ id, attid, byIndex });
    };
    for (const { id, atts } of lists) if (atts[src.index]) push(id, atts[src.index], true);
    for (const { id, atts } of lists) for (const attid of atts) push(id, attid, false);
    if (!ordered.length) for (const id of messages) push(id, '0.1', false);

    const wanted = baseName(src.name);
    let fallback = null;
    let sawLoginPage = false;
    let tried = 0;
    for (const c of ordered.slice(0, MAX_CANDIDATES)) {
      tried++;
      if (tried > 1 && onStatus) onStatus('Buscando el ZIP en el correo…');
      const url = `${base}?ui=2&attid=${encodeURIComponent(c.attid)}&permmsgid=msg-f:${c.id}&view=att&disp=safe`;
      let bytes;
      try {
        bytes = await fetchBytes(url, progressReporter(onStatus));
      } catch {
        continue;
      }
      if (!isZipBytes(bytes)) {
        if (looksLikeHtml(bytes)) sawLoginPage = true;
        continue;
      }
      if (zipEntryNames(bytes).some((n) => baseName(n) === wanted)) return bytes;
      // Correo de un solo mensaje: la posición del chip coincide con la del adjunto.
      if (c.byIndex && messages.length === 1) return bytes;
      if (!fallback) fallback = bytes;
      if (ordered.length === 1) break;
    }
    if (fallback) return fallback;
    if (sawLoginPage) throw userError(SESSION_MESSAGE);
    throw userError('No pude ubicar este ZIP desde la lista. Abre el correo y usa el botón «Ver PDF» del adjunto.');
  }

  async function loadSourceBytes(src, onStatus) {
    if (src.kind === 'url') {
      const bytes = await fetchBytes(src.url, progressReporter(onStatus));
      assertZip(bytes);
      return bytes;
    }
    if (src.kind === 'chip') return resolveChip(src, onStatus);
    throw userError('Adjunto no reconocido.');
  }

  // ---------------------------------------------------------------------------
  // Visor (iframe de la extensión a pantalla completa)
  // ---------------------------------------------------------------------------
  let overlay = null;
  let openSeq = 0;

  function openOverlay() {
    closeOverlay();
    const iframe = el('iframe', {
      src: VIEWER_URL,
      title: 'Attachly: visor de PDF en ZIP',
    });
    const wrap = el('div', { id: 'gzp-overlay' }, [iframe]);
    let resolveReady;
    const ready = new Promise((resolve) => {
      resolveReady = resolve;
    });
    overlay = { wrap, iframe, ready, resolveReady, previousFocus: document.activeElement };
    (document.body || document.documentElement).append(wrap);
    iframe.addEventListener('load', () => {
      try {
        iframe.focus();
      } catch {
        /* sin foco */
      }
    });
    return overlay;
  }

  function closeOverlay() {
    if (!overlay) return;
    const { wrap, previousFocus } = overlay;
    overlay = null;
    openSeq++;
    wrap.remove();
    if (previousFocus && previousFocus.isConnected && typeof previousFocus.focus === 'function') {
      try {
        previousFocus.focus({ preventScroll: true });
      } catch {
        /* sin foco */
      }
    }
  }

  function post(ov, message, transfer) {
    if (ov && overlay === ov && ov.iframe.contentWindow) {
      ov.iframe.contentWindow.postMessage(message, EXT_ORIGIN, transfer || []);
    }
  }

  window.addEventListener('message', (e) => {
    if (!overlay || e.source !== overlay.iframe.contentWindow || e.origin !== EXT_ORIGIN) return;
    const data = e.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'gzp:ready') overlay.resolveReady();
    else if (data.type === 'gzp:close') closeOverlay();
  });

  document.addEventListener('keydown', (e) => {
    if (overlay && e.key === 'Escape') {
      e.preventDefault();
      e.stopImmediatePropagation();
      closeOverlay();
    }
  }, true);

  async function openViewer(src, preferredPdf) {
    if (!src) {
      toast('No pude identificar este adjunto. Recarga Gmail e inténtalo de nuevo.');
      return;
    }
    const ov = openOverlay();
    const seq = ++openSeq;
    const live = () => overlay === ov && seq === openSeq;
    const ok = await Promise.race([ov.ready.then(() => true), sleep(12000).then(() => false)]);
    if (!live()) return;
    if (!ok) {
      closeOverlay();
      toast('No se pudo abrir el visor. Recarga Gmail e inténtalo de nuevo.');
      return;
    }
    post(ov, { type: 'gzp:status', zipName: src.name, text: 'Descargando el ZIP desde Gmail…' });
    try {
      const bytes = await loadSourceBytes(src, (text) => post(ov, { type: 'gzp:status', zipName: src.name, text }));
      if (!live()) return;
      const buffer = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? bytes.buffer : bytes.slice().buffer;
      post(ov, { type: 'gzp:file', zipName: src.name, preferred: preferredPdf || null, bytes: buffer }, [buffer]);
    } catch (err) {
      if (!live()) return;
      post(ov, {
        type: 'gzp:error',
        zipName: src.name,
        message: (err && err.userMessage) || 'No se pudo descargar el adjunto desde Gmail.',
        detail: err && err.userMessage ? '' : String((err && err.message) || err || ''),
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Escaneo del DOM (Gmail es una SPA: se observa cada cambio con un pequeño retardo)
  // ---------------------------------------------------------------------------
  function scanAll() {
    scanCards();
    scanChips();
    scanGmailViewer();
  }

  let scanTimer = 0;
  function scheduleScan() {
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = 0;
      try {
        scanAll();
      } catch (err) {
        console.debug('[Attachly]', err);
      }
    }, 250);
  }

  new MutationObserver(scheduleScan).observe(document.documentElement, { childList: true, subtree: true });
  window.addEventListener('resize', scheduleScan, { passive: true });
  scheduleScan();
})();
